import { z } from 'zod';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeCallOptions,
  type NativeWriteEnvelopeInput,
  type WriteOutcome,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  type PinnedDocumentKind,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { outcomeUnknown, runAdmittedWrite, tryAdmitPcbWriter } from './pcb-command-group.js';
import type { ToolContext } from './types.js';

/**
 * Shared preview/apply runner for single-native-write round-2 tools (Stream F).
 * Every native call carries the pinned PCB / schematic page UUID; preview never writes;
 * apply reads back once and never retries.
 */

export const modeField = z
  .enum(['preview', 'apply'])
  .default('preview')
  .describe('preview reads state and validates only; apply writes and needs confirmWrite=true.');
export const confirmField = z
  .literal(true)
  .optional()
  .describe('Must be the literal boolean true to allow mode=apply.');

const plannedStepSchema = z.object({ path: z.string(), args: z.array(z.unknown()) });

export const nativeOpOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  action: z.string(),
  plan: z.array(plannedStepSchema).describe('Native calls this request maps to.'),
  preflight: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
  target: z
    .object({ uuid: z.string(), documentType: z.number().int(), source: z.string() })
    .optional()
    .describe('Pinned document every native call was guarded with.'),
  warnings: z.array(z.string()),
});
export type NativeOpOutput = z.infer<typeof nativeOpOutputSchema>;

export interface PlannedStep {
  path: string;
  args: unknown[];
}

export interface NativeOpWrite extends PlannedStep {
  /** True when the native return value counts as acknowledged (false/undefined never do). */
  accept: (result: unknown) => boolean;
  timeoutMs?: number;
}

export interface NativeOp<S> {
  action: string;
  mode: 'preview' | 'apply';
  /** Problems detectable without any bridge call. */
  staticProblems: string[];
  readState: (ctx: ToolContext, pin: PinnedTargetDocument) => Promise<S>;
  /**
   * Optional diagnostic read after a bridge timeout. It must issue exactly ONE native call;
   * without it a timed-out write gets no read-back at all (the outcome is unknown anyway).
   */
  timeoutReadState?: (ctx: ToolContext, pin: PinnedTargetDocument) => Promise<S>;
  preflight: (before: S) => string[];
  write: NativeOpWrite;
  /** Read-back mismatches against the request (empty = verified). */
  check: (before: S, after: S, result: unknown) => string[];
  /** True when the after-state equals the before-state (only then is not_applied honest). */
  unchanged: (before: S, after: S) => boolean;
  summarize: (state: S) => unknown;
  /** Optional collateral warnings from the before/after states. */
  warnings?: (before: S, after: S) => string[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Refusals raised by the extension guard or api.call validation before any native call. */
const REFUSED_BEFORE_NATIVE = new Set([
  'TARGET_DOCUMENT_MISMATCH',
  'TARGET_PROJECT_MISMATCH',
  'CONTEXT_UNAVAILABLE',
  'INVALID_PARAMS',
]);

/** The request definitely never reached the native write. */
export function refusedBeforeNative(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  return (
    isBridgeNotSent(err) ||
    isNativeUnavailable(err) ||
    isTargetDocumentError(err) ||
    (code !== undefined && REFUSED_BEFORE_NATIVE.has(code))
  );
}

/** Stable "CODE: message" text for a bridge/native failure. */
export function describeError(err: unknown, where: string): string {
  if (isTargetDocumentError(err)) return err.message;
  if (isNativeUnavailable(err)) {
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime. ${errorText(err)}`;
  }
  if (isBridgeNotSent(err))
    return `BRIDGE_NOT_SENT: ${errorText(err)} The request did not reach EasyEDA.`;
  if (isBridgeTimeout(err)) {
    return `BRIDGE_TIMEOUT: ${where} timed out; the native outcome is unknown. Read state back before any retry. It was not retried.`;
  }
  const code = bridgeErrorCode(err);
  return `${code ?? 'NATIVE_CALL_FAILED'}: ${where}: ${errorText(err)}`;
}

export function invalidResult(path: string): Error {
  return Object.assign(new Error(`${path} returned an unexpected shape.`), {
    code: 'NATIVE_RESULT_INVALID',
  });
}

export function applyGate(mode: 'preview' | 'apply', confirm: true | undefined): string[] {
  return mode === 'apply' && confirm !== true
    ? ['CONFIRM_WRITE_REQUIRED: mode=apply needs confirmWrite=true.']
    : [];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface OpFrame {
  action: string;
  mode: 'preview' | 'apply';
  plan: PlannedStep[];
  pin?: PinnedTargetDocument;
}

export function buildOpOutput(
  frame: OpFrame,
  problems: readonly string[],
  envelope: Omit<NativeWriteEnvelopeInput, 'mode'>,
  warnings: readonly string[] = [],
): NativeOpOutput {
  return {
    ...nativeWriteEnvelope({ ...envelope, mode: frame.mode }),
    action: frame.action,
    plan: frame.plan,
    preflight: { ok: problems.length === 0, problems: [...problems] },
    ...(frame.pin
      ? {
          target: {
            uuid: frame.pin.uuid,
            documentType: frame.pin.documentType,
            source: frame.pin.source,
          },
        }
      : {}),
    warnings: [...warnings],
  };
}

export function refuseOp(frame: OpFrame, problems: string[], readBack?: unknown): NativeOpOutput {
  return buildOpOutput(frame, problems, {
    writeOutcome: 'not_attempted',
    ...(readBack !== undefined ? { readBack } : {}),
    errors: problems,
  });
}

/** Pin the target document; a pin failure is returned as a not_attempted refusal. */
export async function pinOrRefuse(
  ctx: ToolContext,
  rawInput: unknown,
  kind: PinnedDocumentKind,
  frame: OpFrame,
): Promise<PinnedTargetDocument | NativeOpOutput> {
  try {
    return await pinTargetDocument(ctx, rawInput, kind);
  } catch (err) {
    return refuseOp(frame, [describeError(err, 'target document pin')]);
  }
}

export function isPinned(
  value: PinnedTargetDocument | NativeOpOutput,
): value is PinnedTargetDocument {
  return 'uuid' in value && 'documentType' in value && !('writeOutcome' in value);
}

/** callNative guarded by the pinned document. */
export function pinnedCall(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  path: string,
  args: readonly unknown[] = [],
  opts: NativeCallOptions = {},
): Promise<unknown> {
  return callNative(ctx, path, args, pinnedNativeOptions(pin, opts));
}

interface WriteRun {
  result?: unknown;
  error?: unknown;
  accepted: boolean;
}

async function runWrite<S>(
  ctx: ToolContext,
  op: NativeOp<S>,
  pin: PinnedTargetDocument,
): Promise<WriteRun> {
  try {
    const result = await pinnedCall(ctx, pin, op.write.path, op.write.args, {
      ...(op.write.timeoutMs !== undefined ? { timeoutMs: op.write.timeoutMs } : {}),
    });
    return { result, accepted: op.write.accept(result) };
  } catch (error) {
    return { error, accepted: false };
  }
}

type StateReader<S> = (ctx: ToolContext, pin: PinnedTargetDocument) => Promise<S>;

/** A post-write read: a timeout stays typed (timedOut) so it can never read as applied. */
export interface AfterRead<S> {
  state?: S;
  error?: string;
  timedOut?: boolean;
}

async function readAfter<S>(
  ctx: ToolContext,
  read: StateReader<S>,
  pin: PinnedTargetDocument,
): Promise<AfterRead<S>> {
  try {
    return { state: await read(ctx, pin) };
  } catch (error) {
    return {
      error: describeError(error, 'read-back'),
      ...(isBridgeTimeout(error) ? { timedOut: true } : {}),
    };
  }
}

export const TIMEOUT_READ_SKIPPED =
  'READ_BACK_SKIPPED: the write timed out, so no multi-call read-back was made; read the state before any retry.';

/** One read-back, never a retry; a timeout gets at most one single-call diagnostic read. */
function readAfterWrite<S>(
  ctx: ToolContext,
  op: NativeOp<S>,
  pin: PinnedTargetDocument,
  run: WriteRun,
): Promise<AfterRead<S>> {
  if (run.error === undefined) return readAfter(ctx, op.readState, pin);
  if (refusedBeforeNative(run.error)) return Promise.resolve({});
  if (!isBridgeTimeout(run.error)) return readAfter(ctx, op.readState, pin);
  return op.timeoutReadState
    ? readAfter(ctx, op.timeoutReadState, pin)
    : Promise.resolve({ error: TIMEOUT_READ_SKIPPED });
}

function failedOutcome<S>(
  op: NativeOp<S>,
  run: WriteRun,
  before: S,
  after: S | undefined,
): WriteOutcome {
  if (run.error !== undefined && refusedBeforeNative(run.error)) return 'not_attempted';
  if (run.error !== undefined || after === undefined) return 'unknown';
  return op.unchanged(before, after) ? 'not_applied' : 'unknown';
}

function failureText<S>(op: NativeOp<S>, run: WriteRun): string {
  if (run.error !== undefined) return describeError(run.error, op.write.path);
  return `NATIVE_REJECTED: ${op.write.path} returned ${JSON.stringify(run.result) ?? 'undefined'} instead of an acknowledgement.`;
}

function applyResult<S>(
  frame: OpFrame,
  op: NativeOp<S>,
  run: WriteRun,
  before: S,
  after: AfterRead<S>,
): NativeOpOutput {
  const readBack = {
    before: op.summarize(before),
    ...(after.state !== undefined ? { after: op.summarize(after.state) } : {}),
    result: run.result ?? null,
  };
  const warnings = after.state !== undefined && op.warnings ? op.warnings(before, after.state) : [];
  const readError = after.error ? [after.error] : [];
  if (!run.accepted) {
    return buildOpOutput(
      frame,
      [],
      {
        writeOutcome: failedOutcome(op, run, before, after.state),
        readBack,
        errors: [failureText(op, run), ...readError],
      },
      warnings,
    );
  }
  if (after.state === undefined) {
    // A timed-out verification read proves nothing and may still be followed by a late
    // native effect: unknown, so the admission is settled before it is released.
    return buildOpOutput(frame, [], {
      writeOutcome: after.timedOut === true ? 'unknown' : 'applied',
      verified: false,
      readBack,
      errors: [`READ_BACK_FAILED: ${after.error ?? 'no state'} Native acknowledged the write.`],
    });
  }
  const mismatches = op.check(before, after.state, run.result);
  return buildOpOutput(
    frame,
    [],
    {
      writeOutcome: mismatches.length === 0 ? 'applied' : 'unknown',
      verified: mismatches.length === 0,
      readBack,
      errors: mismatches.map((m) => `READ_BACK_MISMATCH: ${m}`),
    },
    warnings,
  );
}

/** Preview/apply one guarded native write with before/after state. */
export async function runNativeOp<S>(
  ctx: ToolContext,
  rawInput: unknown,
  kind: PinnedDocumentKind,
  op: NativeOp<S>,
): Promise<NativeOpOutput> {
  const frame: OpFrame = {
    action: op.action,
    mode: op.mode,
    plan: [{ path: op.write.path, args: op.write.args }],
  };
  if (op.staticProblems.length > 0) return refuseOp(frame, op.staticProblems);
  const pinned = await pinOrRefuse(ctx, rawInput, kind, frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  let before: S;
  try {
    before = await op.readState(ctx, pinned);
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'pre-write state read')]);
  }
  const problems = op.preflight(before);
  const summary = { before: op.summarize(before) };
  if (problems.length > 0) return refuseOp(frame, problems, summary);
  if (op.mode === 'preview') {
    return buildOpOutput(frame, [], { writeOutcome: 'not_attempted', readBack: summary });
  }
  const apply = async () => {
    const run = await runWrite(ctx, op, pinned);
    // A timeout or native error may follow a committed write: read back, never retry.
    const after = await readAfterWrite(ctx, op, pinned, run);
    return applyResult(frame, op, run, before, after);
  };
  if (kind !== 'pcb') return apply();
  // Shared PCB writer admission, taken immediately before the write and held through the
  // read-back; an unknown verdict is settled (dangling marker) before it is released.
  const admission = tryAdmitPcbWriter(pinned.uuid);
  if ('refusal' in admission) return refuseOp(frame, [admission.refusal], summary);
  return runAdmittedWrite(admission, op.write.path, outcomeUnknown, apply);
}
