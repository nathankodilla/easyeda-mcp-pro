import { bridgeErrorCode, isBridgeTimeout, writeOutcomeForError } from './native-call.js';
import { isTargetDocumentError, pinTargetDocument } from './native-call-target.js';
import {
  admissionDanglingError,
  tryAdmitPcbWriter,
  type PcbWriterAdmission,
} from './pcb-command-group.js';
import type { ToolContext } from './types.js';

/**
 * Shared PCB writer admission for whole tool handlers (and inline PCB write sequences) that do
 * not take it around their own dispatch. The PCB is pinned first (input expectedPcbUuid, or
 * the focused PCB read once), then admitted (pcb-command-group.ts admitPcbWriter) before the
 * handler runs, and the admission is held until the handler returns, so through its read-back.
 * Every pcb.* / api.call request the handler makes is guarded with the pinned PCB, so a focus
 * change can never move a write to a PCB that was not admitted.
 *
 * An ambiguous outcome is settled before release: the handler's own verdict (isUnknown), a
 * write request that timed out (or whose relayed outcome is unknown), or any such failure
 * after a write was dispatched. A write request that failed in any other way after it may
 * have reached EasyEDA (anything but a pre-dispatch refusal: bridge not sent, native method
 * unavailable, target guard or INVALID_PARAMS) is uncertain too: unless the handler's returned
 * envelope establishes a verified outcome (isSettled: applied / not_applied after read-back
 * or verified compensation), it is settled as ambiguous, even when the handler caught the
 * error and returned a plain failure. A refusal (focus unreadable, not a PCB, or another
 * writer's group in flight) means nothing was sent: writeOutcome 'not_attempted'.
 *
 * The admission never waits: it is taken or refused synchronously, so it cannot deadlock with
 * the registry's document-focus lock, which is always acquired before any handler runs.
 */

export class PcbWriterRefusedError extends Error {
  readonly code: string;
  readonly writeOutcome = 'not_attempted' as const;

  constructor(code: string, message: string) {
    super(message.includes('No write attempted') ? message : `${message} No write attempted.`);
    this.name = 'PcbWriterRefusedError';
    this.code = code;
  }
}

export function isPcbWriterRefusedError(err: unknown): err is PcbWriterRefusedError {
  return err instanceof PcbWriterRefusedError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Native getter / bridge read names: everything else on a PCB route counts as a write. */
const READ_METHOD = /^(get|is|has|list|search|query|check|find|export|read)/i;
const PCB_BRIDGE_READ = /^pcb\.(list|get|read|zonePreflight|check|find|export)/;

/** Whether a bridge request may mutate the PCB (pcb.* writes, api.call non-getters). */
export function isPcbWriteRequest(method: string, params: unknown): boolean {
  if (method === 'api.call') {
    const path = isRecord(params) && typeof params.path === 'string' ? params.path : '';
    const name = path.split('.').at(-1) ?? '';
    return name !== '' && !READ_METHOD.test(name);
  }
  return method.startsWith('pcb.') && !PCB_BRIDGE_READ.test(method);
}

/** A failed request whose native outcome is unknown: a bridge timeout or a relayed unknown. */
function outcomeUnknownFailure(err: unknown): boolean {
  if (isBridgeTimeout(err)) return true;
  const failure = err instanceof Error ? (err as Error & { failure?: unknown }).failure : undefined;
  return isRecord(failure) && failure.outcomeUnknown === true;
}

interface RequestTracker {
  writeDispatched: boolean;
  /** A timeout / relayed unknown: settled ambiguous, and no further write is sent. */
  ambiguous?: string;
  /** A write failed after it may have been dispatched: ambiguous unless the envelope settles it. */
  uncertain?: string;
}

/** Codes the extension raises before any native call (pcb-command-group.ts PRE_NATIVE_REFUSALS). */
const PRE_DISPATCH_CODES = new Set([
  'TARGET_DOCUMENT_MISMATCH',
  'TARGET_PROJECT_MISMATCH',
  'CONTEXT_UNAVAILABLE',
  'INVALID_PARAMS',
]);

/** A failed request that provably never reached a native method. writeOutcomeForError also
 * covers the extension write gate's TARGET_CONTEXT_CHANGED, but only with an explicit
 * `nativeWriteDispatched: false`; without it TARGET_CONTEXT_CHANGED stays dispatched. */
export function isPreDispatchRefusal(err: unknown): boolean {
  if (writeOutcomeForError(err) === 'not_attempted') return true;
  const code = bridgeErrorCode(err);
  return code !== undefined && PRE_DISPATCH_CODES.has(code);
}

function writeHalted(reason: string): Error {
  return Object.assign(
    new Error(
      `PCB_WRITE_HALTED: an earlier write in this call has an unknown outcome (${reason}); no further write was sent.`,
    ),
    { code: 'PCB_WRITE_HALTED' },
  );
}

/** pcb.* / api.call params with the pinned PCB guard (a schematic-guarded call is left alone). */
function pinnedParams(method: string, params: unknown, pcbUuid: string): unknown {
  if (method !== 'api.call' && !method.startsWith('pcb.')) return params;
  if (params !== undefined && !isRecord(params)) return params;
  if (params !== undefined && 'expectedSchematicPageUuid' in params) return params;
  return { ...(params ?? {}), expectedPcbUuid: pcbUuid };
}

/** Record what a failed request means for the admitted write's outcome. */
function noteFailure(tracker: RequestTracker, method: string, write: boolean, err: unknown): void {
  if (write && !isPreDispatchRefusal(err)) {
    tracker.writeDispatched = true;
    tracker.uncertain ??= `${method} failed after it may have been dispatched: ${errorText(err)}`;
  }
  if ((write || tracker.writeDispatched) && outcomeUnknownFailure(err)) {
    tracker.ambiguous ??= `${method} outcome unknown: ${errorText(err)}`;
  }
}

/**
 * ctx whose pcb.* / api.call requests carry the pinned PCB guard and are tracked. The bridge is
 * proxied (not copied) so its live getters (connected, mismatch flags) keep their semantics.
 */
function trackedContext(ctx: ToolContext, pcbUuid: string, tracker: RequestTracker): ToolContext {
  const bridge = ctx.bridge;
  const call = async <TParams, TResult>(
    method: string,
    params?: TParams,
    opts?: { timeoutMs?: number; traceparent?: string },
  ): Promise<TResult> => {
    const guarded = pinnedParams(method, params, pcbUuid);
    const write = isPcbWriteRequest(method, params);
    // After a write whose outcome is unknown, no further write is sent in this call.
    if (write && tracker.ambiguous !== undefined) throw writeHalted(tracker.ambiguous);
    try {
      const result =
        opts === undefined
          ? await bridge.call<unknown, TResult>(method, guarded)
          : await bridge.call<unknown, TResult>(method, guarded, opts);
      if (write) tracker.writeDispatched = true;
      return result;
    } catch (err) {
      noteFailure(tracker, method, write, err);
      throw err;
    }
  };
  const proxied = new Proxy(bridge, {
    get: (target, prop) => (prop === 'call' ? call : Reflect.get(target, prop, target)),
  });
  admittedPins.set(proxied, pcbUuid);
  return { ...ctx, bridge: proxied };
}

/** The PCB each admitted bridge is pinned to (keyed by bridge: tools spread ctx freely). */
const admittedPins = new WeakMap<object, string>();

/** The PCB an admitted context's writes are pinned to, or undefined outside an admission. */
export function admittedPcbUuid(ctx: ToolContext): string | undefined {
  return admittedPins.get(ctx.bridge);
}

/** Pin the PCB and take the admission; throws PcbWriterRefusedError (nothing sent). */
async function pinAndAdmit(
  ctx: ToolContext,
  input: unknown,
): Promise<{ pcbUuid: string; admission: PcbWriterAdmission }> {
  let pcbUuid: string;
  try {
    pcbUuid = (await pinTargetDocument(ctx, input, 'pcb')).uuid;
  } catch (err) {
    if (isTargetDocumentError(err)) throw new PcbWriterRefusedError(err.code, err.message);
    throw err;
  }
  const admission = tryAdmitPcbWriter(pcbUuid);
  if ('refusal' in admission) throw new PcbWriterRefusedError(admission.code, admission.refusal);
  return { pcbUuid, admission };
}

/** Append the dangling hint where the tool's output already carries free text. */
function withDanglingHint(out: unknown, hint: string): unknown {
  if (!isRecord(out)) return out;
  if (Array.isArray(out.errors)) return { ...out, errors: [...out.errors, hint] };
  if (typeof out.error === 'string') return { ...out, error: `${out.error} ${hint}` };
  if (Array.isArray(out.warnings)) return { ...out, warnings: [...out.warnings, hint] };
  return out;
}

const OUTCOME_KEYS = ['writeOutcome', 'write_outcome', 'outcome'] as const;

/** writeOutcome / write_outcome / outcome 'unknown' in a tool result. */
export function resultOutcomeUnknown(out: unknown): boolean {
  return isRecord(out) && OUTCOME_KEYS.some((key) => out[key] === 'unknown');
}

const VERIFIED_OUTCOMES: ReadonlySet<unknown> = new Set(['applied', 'not_applied']);

/**
 * The envelope states a verified outcome (writeOutcome / write_outcome / outcome 'applied' or
 * 'not_applied', and none 'unknown'): the handler read the result back or verified its
 * compensation. A plain failure ({ok:false} / {success:false}) settles nothing.
 */
export function resultOutcomeVerified(out: unknown): boolean {
  if (!isRecord(out) || resultOutcomeUnknown(out)) return false;
  return OUTCOME_KEYS.some((key) => VERIFIED_OUTCOMES.has(out[key]));
}

export interface PcbAdmissionOptions<T> {
  /** Name used in the dangling reason. */
  what: string;
  /** The handler's own verdict is ambiguous (default: writeOutcome/write_outcome 'unknown'). */
  isUnknown?: (out: T) => boolean;
  /**
   * After a write failed past dispatch, the envelope establishes the outcome (default:
   * resultOutcomeVerified). Otherwise that uncertainty is settled as ambiguous.
   */
  isSettled?: (out: T) => boolean;
}

/** Why a returned handler result leaves the admitted write ambiguous, or undefined. */
function returnedAmbiguity<T>(
  out: T,
  tracker: RequestTracker,
  options: PcbAdmissionOptions<T>,
): string | undefined {
  if ((options.isUnknown ?? resultOutcomeUnknown)(out)) return `${options.what} outcome unknown`;
  if (tracker.ambiguous !== undefined) return tracker.ambiguous;
  if (tracker.uncertain === undefined) return undefined;
  return (options.isSettled ?? resultOutcomeVerified)(out) ? undefined : tracker.uncertain;
}

/**
 * Pin, admit and run fn with a guarded, tracked context; settle any ambiguous outcome before
 * the admission is released. Throws PcbWriterRefusedError when refused (nothing was sent).
 */
export async function runWithPcbWriterAdmission<T>(
  ctx: ToolContext,
  input: unknown,
  options: PcbAdmissionOptions<T>,
  fn: (admittedCtx: ToolContext, pcbUuid: string) => Promise<T>,
): Promise<T> {
  const { pcbUuid, admission } = await pinAndAdmit(ctx, input);
  const tracker: RequestTracker = { writeDispatched: false };
  try {
    const out = await fn(trackedContext(ctx, pcbUuid, tracker), pcbUuid);
    const reason = returnedAmbiguity(out, tracker, options);
    if (reason === undefined || !admission.settleAmbiguous(reason)) return out;
    return withDanglingHint(out, admissionDanglingError(admission)) as T;
  } catch (err) {
    if (tracker.ambiguous !== undefined || tracker.writeDispatched) {
      const reason = tracker.ambiguous ?? tracker.uncertain;
      admission.settleAmbiguous(reason ?? `${options.what} failed: ${errorText(err)}`);
    }
    throw err;
  } finally {
    admission.release();
  }
}

export interface AdmittedHandlerOptions<TOut = unknown> extends PcbAdmissionOptions<TOut> {
  /** Whether this call may write the PCB (apply, not preview); otherwise no admission. */
  applies: (params: unknown) => boolean;
}

/** A tool handler that runs under runWithPcbWriterAdmission whenever options.applies. */
export function admittedPcbHandler<TIn, TOut>(
  handler: (ctx: ToolContext, params: TIn) => Promise<TOut>,
  options: AdmittedHandlerOptions<TOut>,
): (ctx: ToolContext, params: TIn) => Promise<TOut> {
  return async (ctx, params) => {
    if (!options.applies(params)) return handler(ctx, params);
    return runWithPcbWriterAdmission(ctx, params, options, (admitted) => handler(admitted, params));
  };
}

/**
 * A confirmed apply: confirmWrite true and not a preview. Without confirmWrite these handlers
 * refuse on their own (and the registry never runs them), so nothing is written.
 */
export function appliesUnlessPreview(params: unknown): boolean {
  return isRecord(params) && params.confirmWrite === true && params.mode !== 'preview';
}

/** A confirmed apply for a tool whose mode defaults to preview: mode must say 'apply'. */
export function appliesInApplyMode(params: unknown): boolean {
  return isRecord(params) && params.confirmWrite === true && params.mode === 'apply';
}
