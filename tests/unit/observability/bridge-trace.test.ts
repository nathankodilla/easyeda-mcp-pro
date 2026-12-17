import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvSchema } from '../../../src/config/env.js';
import {
  configureBridgeTraceFile,
  getGlobalMetricsCollector,
  isBridgeTraceEnabled,
  setBridgeTraceSink,
  splitBridgeTiming,
  startBridgeCallTrace,
  traceToolInvocation,
  type BridgeTraceRecord,
} from '../../../src/observability/index.js';

function memorySink() {
  const records: BridgeTraceRecord[] = [];
  setBridgeTraceSink({
    write(lines) {
      for (const line of lines) records.push(JSON.parse(line) as BridgeTraceRecord);
    },
  });
  return records;
}

const tempDirs: string[] = [];

afterEach(() => {
  setBridgeTraceSink(undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('bridge trace timing split', () => {
  it('derives transport time from the round trip minus the extension native time', () => {
    expect(splitBridgeTiming(25, { nativeMs: 7.25, durationMs: 7 })).toEqual({
      nativeMs: 7.25,
      transportMs: 17.75,
      nativeSource: 'extension',
    });
  });

  it('falls back to an older extension durationMs and tolerates no native timing at all', () => {
    expect(splitBridgeTiming(25, { durationMs: 7 })).toEqual({
      nativeMs: 7,
      transportMs: 18,
      nativeSource: 'durationMs',
    });
    expect(splitBridgeTiming(25, {})).toEqual({
      nativeMs: null,
      transportMs: null,
      nativeSource: null,
    });
    expect(splitBridgeTiming(25, { nativeMs: 'fast', durationMs: -1 })).toMatchObject({
      nativeMs: null,
    });
  });

  it('never reports negative transport when a ms-resolution native time exceeds the round trip', () => {
    expect(splitBridgeTiming(4.6, { durationMs: 5 }).transportMs).toBe(0);
  });
});

describe('bridge trace enablement', () => {
  it('does nothing and writes no file when BRIDGE_TRACE_FILE is unset', async () => {
    const config = EnvSchema.parse({ NODE_ENV: 'test' });
    expect(config.BRIDGE_TRACE_FILE).toBe('');
    configureBridgeTraceFile(config.BRIDGE_TRACE_FILE);
    expect(isBridgeTraceEnabled()).toBe(false);
    expect(startBridgeCallTrace('pcb.listComponents', '{}')).toBeUndefined();
    await expect(traceToolInvocation('easyeda_pcb_components', async () => 42)).resolves.toBe(42);
  });

  it('appends JSON lines to the configured file only once enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-trace-'));
    tempDirs.push(dir);
    const file = join(dir, 'trace.jsonl');
    const config = EnvSchema.parse({ NODE_ENV: 'test', BRIDGE_TRACE_FILE: file });
    configureBridgeTraceFile(config.BRIDGE_TRACE_FILE);
    expect(isBridgeTraceEnabled()).toBe(true);

    await getGlobalMetricsCollector().traceInvocation('easyeda_pcb_components', async () => {
      startBridgeCallTrace('pcb.listComponents', '{"x":1}')?.finish({
        outcome: 'ok',
        responseBytes: 90,
        nativeMs: 2,
      });
    });

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line).type)).toEqual(['bridge_call', 'tool_invocation']);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      method: 'pcb.listComponents',
      tool: 'easyeda_pcb_components',
      requestBytes: 7,
      responseBytes: 90,
      nativeMs: 2,
      outcome: 'ok',
    });
  });

  it('rejects a relative trace path at configuration time', () => {
    expect(EnvSchema.safeParse({ BRIDGE_TRACE_FILE: 'trace.jsonl' }).success).toBe(false);
    expect(existsSync('trace.jsonl')).toBe(false);
  });

  it('stops tracing instead of failing the call when the sink throws', async () => {
    setBridgeTraceSink({
      write() {
        throw new Error('disk full');
      },
    });
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      startBridgeCallTrace('system.getStatus', '{}')?.finish({ outcome: 'ok' });
    } finally {
      process.stderr.write = stderr;
    }
    expect(isBridgeTraceEnabled()).toBe(false);
  });
});

describe('per tool invocation aggregation', () => {
  it('attributes calls to the invoking tool and sums native and transport time', async () => {
    const records = memorySink();
    await traceToolInvocation('easyeda_pcb_modify_component', async () => {
      startBridgeCallTrace('pcb.listComponents', '{}')?.finish({ outcome: 'ok', nativeMs: 0 });
      // Nested tools stay attributed to the outermost invocation.
      await traceToolInvocation('inner_tool', async () => {
        startBridgeCallTrace('pcb.modifyComponent', '{}')?.finish({ outcome: 'ok', durationMs: 0 });
      });
      startBridgeCallTrace('pcb.listComponents', '{}')?.finish({ outcome: 'timeout' });
    });

    const calls = records.filter((record) => record.type === 'bridge_call');
    const [summary] = records.filter((record) => record.type === 'tool_invocation');
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((call) => call.tool))).toEqual(
      new Set(['easyeda_pcb_modify_component']),
    );
    expect(new Set(calls.map((call) => call.invocationId))).toEqual(
      new Set([summary?.invocationId]),
    );
    expect(calls.map((call) => call.outcome)).toEqual(['ok', 'ok', 'timeout']);
    const roundTrip = calls.reduce((sum, call) => sum + call.roundTripMs, 0);
    expect(summary).toMatchObject({
      tool: 'easyeda_pcb_modify_component',
      outcome: 'ok',
      bridgeCalls: 3,
      nativeMs: 0,
      callsWithoutNative: 1,
    });
    expect(summary?.type === 'tool_invocation' && summary.roundTripMs).toBeCloseTo(roundTrip, 2);
    expect(summary?.type === 'tool_invocation' && summary.transportMs).toBeCloseTo(
      (calls[0]?.transportMs ?? 0) + (calls[1]?.transportMs ?? 0),
      2,
    );
    // The summary line follows its calls.
    expect(records.at(-1)?.type).toBe('tool_invocation');
  });

  it('records a failed invocation and writes unattributed calls immediately', async () => {
    const records = memorySink();
    startBridgeCallTrace('system.getStatus', '{}')?.finish({ outcome: 'ok', nativeMs: 1 });
    expect(records).toEqual([expect.objectContaining({ tool: null, invocationId: null })]);

    let late: ReturnType<typeof startBridgeCallTrace>;
    await expect(
      traceToolInvocation('easyeda_failing_tool', async () => {
        late = startBridgeCallTrace('pcb.listTracks', '{}');
        startBridgeCallTrace('pcb.listVias', '{}')?.finish({ outcome: 'error', nativeMs: 1 });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(records.at(-1)).toMatchObject({
      type: 'tool_invocation',
      outcome: 'error',
      bridgeCalls: 1,
    });

    // A call that settles after its tool returned is still written, outside the summary.
    late?.finish({ outcome: 'ok', nativeMs: 1 });
    expect(records.at(-1)).toMatchObject({
      type: 'bridge_call',
      method: 'pcb.listTracks',
      tool: 'easyeda_failing_tool',
    });
  });
});
