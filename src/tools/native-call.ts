import { z } from 'zod';
import type { ToolContext } from './types.js';

/** Native API contract the new authoring tools are written against. */
export const NATIVE_API_CONTRACT = 'pro-api-types@0.4.33' as const;

export interface NativeCallOptions {
  timeoutMs?: number;
  /** Forwarded to the extension focused-document guard (PCB tools). */
  expectedPcbUuid?: string;
  /** Forwarded to the extension focused-document guard (schematic tools). */
  expectedSchematicPageUuid?: string;
  /** Optional owning-project guard; only valid together with a document UUID. */
  expectedProjectUuid?: string;
  /** Result serialisation depth (extension default 5, max 16). */
  maxDepth?: number;
}

/** JSON turns undefined array holes into null, which native APIs read as an explicit
 * value. Drop trailing undefined so omitted optional arguments stay omitted. */
export function trimTrailingUndefined(args: readonly unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function guardParams(opts: NativeCallOptions): Record<string, unknown> {
  return {
    ...(opts.expectedPcbUuid !== undefined ? { expectedPcbUuid: opts.expectedPcbUuid } : {}),
    ...(opts.expectedSchematicPageUuid !== undefined
      ? { expectedSchematicPageUuid: opts.expectedSchematicPageUuid }
      : {}),
    ...(opts.expectedProjectUuid !== undefined
      ? { expectedProjectUuid: opts.expectedProjectUuid }
      : {}),
  };
}

/**
 * Call one DMT_/SCH_/PCB_/LIB_ `Class.method` through the `api.call` bridge method and
 * return the normalised native result (the `result` field of the api.call envelope).
 * A native `undefined` arrives as `null` (or a missing field, returned as `undefined`).
 * Errors (including timeouts) propagate unchanged; classify them with the helpers below.
 */
export async function callNative(
  ctx: ToolContext,
  path: string,
  args: readonly unknown[] = [],
  opts: NativeCallOptions = {},
): Promise<unknown> {
  const params = {
    path,
    args: trimTrailingUndefined(args),
    ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    ...guardParams(opts),
  };
  const reply = await ctx.bridge.call<Record<string, unknown>, unknown>(
    'api.call',
    params,
    opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
  );
  if (!isRecord(reply)) {
    throw Object.assign(new Error(`api.call ${path} returned an invalid envelope.`), {
      code: 'NATIVE_RESULT_INVALID',
    });
  }
  return reply.result;
}

/** The `state` record of a normalised native primitive (getState_* getters), if any. */
export function nativeState(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value.state) ? value.state : undefined;
}

/** A non-empty primitive id from a normalised native primitive, else undefined. */
export function nativePrimitiveId(value: unknown): string | undefined {
  const candidates = [
    nativeState(value)?.PrimitiveId,
    isRecord(value) ? value.primitiveId : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && candidate.trim() === candidate)
      return candidate;
  }
  return undefined;
}

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

function wellFormedCode(code: unknown): string | undefined {
  return typeof code === 'string' && CODE_PATTERN.test(code) ? code : undefined;
}

/**
 * The gateway failure a Remote Relay bridge call threw (registry.ts RemoteRelayRouteError,
 * matched structurally to avoid an import cycle): the extension's structured code is not
 * on `.code` but, when allowlisted, on `.failure.extensionErrorCode` (gateway.ts).
 */
function remoteRelayFailure(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof Error) || err.name !== 'RemoteRelayRouteError') return undefined;
  const failure = (err as Error & { failure?: unknown }).failure;
  return isRecord(failure) && failure.ok === false ? failure : undefined;
}

/** Structured bridge/extension error code, if present and well-formed. Over the Remote Relay
 * this is the extension code the gateway carried through (typed timeouts only). */
export function bridgeErrorCode(err: unknown): string | undefined {
  const own = wellFormedCode(isRecord(err) ? err.code : undefined);
  return own ?? wellFormedCode(remoteRelayFailure(err)?.extensionErrorCode);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const TIMEOUT_CODES = new Set([
  'BRIDGE_TIMEOUT',
  'TIMEOUT',
  // Invocation-wide refusal after an earlier timeout (document-targeting.ts): not sent, but the
  // invocation's outcome stays unknown, so it is a timeout for every caller.
  'BRIDGE_TIMEOUT_LOCKED',
]);

/** True when the bridge gave up waiting: the native outcome is unknown, never retry. Covers
 * the extension's typed timeout relayed by the gateway, the gateway's own deadline and the
 * BRIDGE_TIMEOUT_LOCKED refusal that follows a timeout in the same invocation. */
export function isBridgeTimeout(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  if (code !== undefined && TIMEOUT_CODES.has(code)) return true;
  if (remoteRelayFailure(err)?.code === 'REMOTE_EXTENSION_TIMEOUT') return true;
  return /timed out/i.test(errorMessage(err));
}

const NATIVE_UNAVAILABLE_CODES = new Set(['METHOD_NOT_FOUND', 'UNSUPPORTED_RUNTIME']);

/** True when the native method (or the bridge method wrapping it) does not exist in this
 * runtime/extension build. Callers fail closed with NATIVE_API_UNAVAILABLE. Over the Remote
 * Relay the gateway folds METHOD_NOT_FOUND/METHOD_NOT_ALLOWED into REMOTE_TOOL_UNSUPPORTED,
 * which is likewise refused before any native call. */
export function isNativeUnavailable(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  if (code !== undefined && NATIVE_UNAVAILABLE_CODES.has(code)) return true;
  if (remoteRelayFailure(err)?.code === 'REMOTE_TOOL_UNSUPPORTED') return true;
  return /No EasyEDA API implementation found/i.test(errorMessage(err));
}

/** Alias kept for callers following the plan's naming. */
export const isMethodUnavailable = isNativeUnavailable;

const NOT_SENT_CODES = new Set([
  'BRIDGE_NOT_CONNECTED',
  'BRIDGE_NOT_READY',
  'REGISTRY_MISMATCH',
  'EXTENSION_VERSION_MISMATCH',
  'RPC_REQUEST_TOO_LARGE',
  // CDP backend: request validation failed before Runtime.evaluate was issued.
  'BRIDGE_REQUEST_INVALID',
  // Follower process refused a request the bridge owner cannot coordinate (registry.ts).
  'BRIDGE_FOLLOWER_UNCOORDINATED',
]);

/**
 * The extension's native write gate (document-target-guard.ts createNativeWriteGate) refused
 * because focus moved, and says no native write of this request was dispatched. Only an
 * explicit `nativeWriteDispatched: false` counts: true, absent or malformed stays unknown.
 * Locally the flag is on the error's `data`; over the Remote Relay the gateway carries it on
 * the failure (gateway.ts relayExtensionFailure).
 */
function gateRefusedBeforeDispatch(err: unknown): boolean {
  if (bridgeErrorCode(err) !== 'TARGET_CONTEXT_CHANGED') return false;
  const relayed = remoteRelayFailure(err);
  if (relayed) return relayed.nativeWriteDispatched === false;
  const data = isRecord(err) ? err.data : undefined;
  return isRecord(data) && data.nativeWriteDispatched === false;
}

/** True when nothing was sent to a native method: the server refused before the request
 * reached the extension, or the extension's write gate refused before any native write
 * (TARGET_CONTEXT_CHANGED with nativeWriteDispatched: false). Other Remote Relay failures are
 * deliberately not classified here: the gateway does not mark which of them preceded
 * dispatch, so they stay on the conservative (unknown) path. */
export function isBridgeNotSent(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  return (code !== undefined && NOT_SENT_CODES.has(code)) || gateRefusedBeforeDispatch(err);
}

const TARGET_GUARD_CODES = new Set(['TARGET_DOCUMENT_MISMATCH', 'TARGET_PROJECT_MISMATCH']);

/** True when the extension's focused-document guard (document-target-guard.ts) refused the
 * call before any native method ran: the pinned PCB/page is no longer the focused tab. */
export function isTargetGuardRefusal(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  return code !== undefined && TARGET_GUARD_CODES.has(code);
}

export const nativeWriteModeSchema = z.enum(['preview', 'apply']);
export const writeOutcomeSchema = z.enum(['not_attempted', 'applied', 'not_applied', 'unknown']);
export const rollbackStatusSchema = z.enum(['not_needed', 'compensated', 'partial', 'failed']);
export const nativeEvidenceSchema = z.object({
  contract: z.literal(NATIVE_API_CONTRACT),
  liveVerified: z.literal(false),
});

/** Shared output fields for honest native write results; spread into a tool's z.object. */
export const nativeWriteEnvelopeShape = {
  mode: nativeWriteModeSchema,
  writeOutcome: writeOutcomeSchema,
  verified: z.boolean(),
  readBack: z.unknown().optional(),
  rollback: rollbackStatusSchema.optional(),
  evidence: nativeEvidenceSchema,
  errors: z.array(z.string()),
};
export const nativeWriteEnvelopeSchema = z.object(nativeWriteEnvelopeShape);

export type NativeWriteMode = z.infer<typeof nativeWriteModeSchema>;
export type WriteOutcome = z.infer<typeof writeOutcomeSchema>;
export type RollbackStatus = z.infer<typeof rollbackStatusSchema>;
export type NativeWriteEnvelope = z.infer<typeof nativeWriteEnvelopeSchema>;

export interface NativeWriteEnvelopeInput {
  mode: NativeWriteMode;
  writeOutcome: WriteOutcome;
  verified?: boolean;
  readBack?: unknown;
  rollback?: RollbackStatus;
  errors?: readonly string[];
}

/** Build the envelope. `verified` can only be true for an applied write. */
export function nativeWriteEnvelope(input: NativeWriteEnvelopeInput): NativeWriteEnvelope {
  return {
    mode: input.mode,
    writeOutcome: input.writeOutcome,
    verified: input.writeOutcome === 'applied' && input.verified === true,
    ...(input.readBack !== undefined ? { readBack: input.readBack } : {}),
    ...(input.rollback !== undefined ? { rollback: input.rollback } : {}),
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors: [...(input.errors ?? [])],
  };
}

/** Outcome for a SINGLE native write call that threw: refused-before-send (including the
 * extension write gate's TARGET_CONTEXT_CHANGED with nativeWriteDispatched: false), refused
 * by the focused-document guard, or missing native means nothing ran; anything else (timeout,
 * native throw) is unknown until read back.
 * Multi-step operations must track their own partial progress instead of using this. */
export function writeOutcomeForError(err: unknown): WriteOutcome {
  return isBridgeNotSent(err) || isNativeUnavailable(err) || isTargetGuardRefusal(err)
    ? 'not_attempted'
    : 'unknown';
}
