import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

/**
 * Opt-in bridge latency trace (BRIDGE_TRACE_FILE). Each bridge call is split into the time
 * EasyEDA spent executing the dispatched method (`nativeMs`, measured by the extension) and
 * everything else on the round trip (`transportMs`: socket, serialization, parsing, queueing).
 * Disabled by default: every entry point returns after one branch when no sink is configured.
 */

export type BridgeCallOutcome = 'ok' | 'error' | 'timeout';
/** `extension`: the response's `nativeMs`; `durationMs`: an older extension's ms-resolution timer. */
export type NativeTimingSource = 'extension' | 'durationMs';

export interface BridgeCallTraceRecord {
  type: 'bridge_call';
  at: string;
  method: string;
  tool: string | null;
  invocationId: string | null;
  path: 'direct' | 'follower-relay';
  requestBytes: number | null;
  responseBytes: number | null;
  roundTripMs: number;
  nativeMs: number | null;
  transportMs: number | null;
  nativeSource: NativeTimingSource | null;
  outcome: BridgeCallOutcome;
}

export interface ToolInvocationTraceRecord {
  type: 'tool_invocation';
  at: string;
  invocationId: string;
  tool: string;
  outcome: 'ok' | 'error';
  wallMs: number;
  bridgeCalls: number;
  roundTripMs: number;
  nativeMs: number;
  transportMs: number;
  /** Calls whose response carried no native timing (timeouts, relay, very old extensions). */
  callsWithoutNative: number;
}

export type BridgeTraceRecord = BridgeCallTraceRecord | ToolInvocationTraceRecord;

export interface BridgeTraceSink {
  write(lines: string[]): void;
}

export interface BridgeCallFinish {
  outcome: BridgeCallOutcome;
  responseBytes?: number;
  /** The response envelope's `nativeMs` (new extensions). */
  nativeMs?: unknown;
  /** The response envelope's `durationMs` (every extension; ms resolution). */
  durationMs?: unknown;
}

export interface BridgeCallTrace {
  finish(result: BridgeCallFinish): void;
}

interface InvocationState {
  id: string;
  tool: string;
  startedAt: number;
  calls: number;
  roundTripMs: number;
  nativeMs: number;
  transportMs: number;
  callsWithoutNative: number;
  lines: string[];
  /** Set once the summary is written; a call settling later is written on its own. */
  closed: boolean;
}

let sink: BridgeTraceSink | undefined;
const invocationStorage = new AsyncLocalStorage<InvocationState>();

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function writeLines(lines: string[]): void {
  const target = sink;
  if (target === undefined || lines.length === 0) return;
  try {
    target.write(lines);
  } catch (error) {
    // Tracing must never fail a bridge call or a tool; stop tracing instead.
    sink = undefined;
    process.stderr.write(`[bridge-trace] disabled after write failure: ${String(error)}\n`);
  }
}

/** Append-only JSON Lines file sink (synchronous so lines survive an abrupt exit). */
export function createFileBridgeTraceSink(filePath: string): BridgeTraceSink {
  return {
    write(lines) {
      appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    },
  };
}

/** Install (or remove, with undefined) the trace sink. Tests inject an in-memory sink. */
export function setBridgeTraceSink(next: BridgeTraceSink | undefined): void {
  sink = next;
}

/** Enable file tracing for a non-empty BRIDGE_TRACE_FILE; an empty value leaves tracing as is. */
export function configureBridgeTraceFile(filePath: string | undefined): void {
  if (filePath) sink = createFileBridgeTraceSink(filePath);
}

export function isBridgeTraceEnabled(): boolean {
  return sink !== undefined;
}

/** Native/transport split for one response. Exported for tests and the summarizer. */
export function splitBridgeTiming(
  roundTripMs: number,
  result: Pick<BridgeCallFinish, 'nativeMs' | 'durationMs'>,
): {
  nativeMs: number | null;
  transportMs: number | null;
  nativeSource: NativeTimingSource | null;
} {
  const extensionNative = nonNegative(result.nativeMs);
  const legacyNative = extensionNative === undefined ? nonNegative(result.durationMs) : undefined;
  const native = extensionNative ?? legacyNative;
  if (native === undefined) return { nativeMs: null, transportMs: null, nativeSource: null };
  return {
    nativeMs: round3(native),
    // Clock skew between ms-resolution timers can make native exceed the round trip by < 1 ms.
    transportMs: round3(Math.max(0, roundTripMs - native)),
    nativeSource: extensionNative === undefined ? 'durationMs' : 'extension',
  };
}

function addToInvocation(state: InvocationState, record: BridgeCallTraceRecord): void {
  state.calls += 1;
  state.roundTripMs += record.roundTripMs;
  if (record.nativeMs === null || record.transportMs === null) {
    state.callsWithoutNative += 1;
    return;
  }
  state.nativeMs += record.nativeMs;
  state.transportMs += record.transportMs;
}

/**
 * Start timing one bridge request. Returns undefined (no work, no allocation beyond the branch)
 * when tracing is disabled. The invocation context is captured now, at send time, because the
 * response arrives on the socket's async context, not the caller's.
 */
export function startBridgeCallTrace(
  method: string,
  requestPayload: string | undefined,
  path: BridgeCallTraceRecord['path'] = 'direct',
): BridgeCallTrace | undefined {
  if (sink === undefined) return undefined;
  const invocation = invocationStorage.getStore();
  const requestBytes =
    requestPayload === undefined ? null : Buffer.byteLength(requestPayload, 'utf8');
  const startedAt = performance.now();
  let finished = false;
  return {
    finish(result) {
      if (finished) return;
      finished = true;
      const roundTripMs = round3(performance.now() - startedAt);
      const record: BridgeCallTraceRecord = {
        type: 'bridge_call',
        at: new Date().toISOString(),
        method,
        tool: invocation?.tool ?? null,
        invocationId: invocation?.id ?? null,
        path,
        requestBytes,
        responseBytes: result.responseBytes ?? null,
        roundTripMs,
        ...splitBridgeTiming(roundTripMs, result),
        outcome: result.outcome,
      };
      const line = JSON.stringify(record);
      if (invocation === undefined || invocation.closed) {
        writeLines([line]);
        return;
      }
      addToInvocation(invocation, record);
      invocation.lines.push(line);
    },
  };
}

function invocationRecord(
  state: InvocationState,
  outcome: ToolInvocationTraceRecord['outcome'],
): ToolInvocationTraceRecord {
  return {
    type: 'tool_invocation',
    at: new Date().toISOString(),
    invocationId: state.id,
    tool: state.tool,
    outcome,
    wallMs: round3(performance.now() - state.startedAt),
    bridgeCalls: state.calls,
    roundTripMs: round3(state.roundTripMs),
    nativeMs: round3(state.nativeMs),
    transportMs: round3(state.transportMs),
    callsWithoutNative: state.callsWithoutNative,
  };
}

/**
 * Attribute every bridge call made while fn runs to one tool invocation, then write the
 * buffered per-call lines followed by one `tool_invocation` summary line. A nested invocation
 * (a tool calling another tool) stays attributed to the outermost tool.
 */
export async function traceToolInvocation<T>(tool: string, fn: () => Promise<T>): Promise<T> {
  if (sink === undefined || invocationStorage.getStore() !== undefined) return fn();
  const state: InvocationState = {
    id: randomUUID(),
    tool,
    startedAt: performance.now(),
    calls: 0,
    roundTripMs: 0,
    nativeMs: 0,
    transportMs: 0,
    callsWithoutNative: 0,
    lines: [],
    closed: false,
  };
  let outcome: ToolInvocationTraceRecord['outcome'] = 'error';
  try {
    const result = await invocationStorage.run(state, fn);
    outcome = 'ok';
    return result;
  } finally {
    state.closed = true;
    writeLines([...state.lines.splice(0), JSON.stringify(invocationRecord(state, outcome))]);
  }
}
