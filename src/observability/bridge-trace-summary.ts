import type { BridgeCallTraceRecord, ToolInvocationTraceRecord } from './bridge-trace.js';

/**
 * Pure summaries of a BRIDGE_TRACE_FILE trace, shared by scripts/summarize-bridge-trace.mts and
 * scripts/live-bridge-bench.mts so both print the same table.
 */

export interface ParsedBridgeTrace {
  calls: BridgeCallTraceRecord[];
  invocations: ToolInvocationTraceRecord[];
  invalidLines: number;
}

/** One measured run of a scenario (one tool invocation, or several summed). */
export interface RunSample {
  ok: boolean;
  bridgeCalls: number;
  totalMs: number;
  nativeMs: number;
  transportMs: number;
  callsWithoutNative: number;
}

export interface Quantiles {
  p50: number | null;
  p95: number | null;
}

export interface ScenarioSummary {
  label: string;
  runs: number;
  errors: number;
  bridgeCalls: Quantiles;
  totalMs: Quantiles;
  nativeMs: Quantiles;
  transportMs: Quantiles;
  callsWithoutNative: number;
}

export interface MethodSummary {
  method: string;
  calls: number;
  errors: number;
  timeouts: number;
  roundTripMs: Quantiles;
  nativeMs: Quantiles;
  transportMs: Quantiles;
  meanRequestBytes: number | null;
  meanResponseBytes: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCallRecord(value: Record<string, unknown>): boolean {
  return (
    value.type === 'bridge_call' &&
    typeof value.method === 'string' &&
    typeof value.roundTripMs === 'number'
  );
}

function isInvocationRecord(value: Record<string, unknown>): boolean {
  return (
    value.type === 'tool_invocation' &&
    typeof value.tool === 'string' &&
    typeof value.wallMs === 'number' &&
    typeof value.bridgeCalls === 'number'
  );
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Parse JSON Lines; blank lines are skipped and unrecognised lines counted, never thrown. */
export function parseBridgeTrace(text: string): ParsedBridgeTrace {
  const parsed: ParsedBridgeTrace = { calls: [], invocations: [], invalidLines: 0 };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const value = parseLine(line);
    if (isRecord(value) && isCallRecord(value)) {
      parsed.calls.push(value as unknown as BridgeCallTraceRecord);
    } else if (isRecord(value) && isInvocationRecord(value)) {
      parsed.invocations.push(value as unknown as ToolInvocationTraceRecord);
    } else {
      parsed.invalidLines += 1;
    }
  }
  return parsed;
}

/** Nearest-rank percentile (p in 0..100); null for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? null;
}

function quantiles(values: readonly number[]): Quantiles {
  return { p50: percentile(values, 50), p95: percentile(values, 95) };
}

export function summarizeRuns(label: string, samples: readonly RunSample[]): ScenarioSummary {
  return {
    label,
    runs: samples.length,
    errors: samples.filter((sample) => !sample.ok).length,
    bridgeCalls: quantiles(samples.map((sample) => sample.bridgeCalls)),
    totalMs: quantiles(samples.map((sample) => sample.totalMs)),
    nativeMs: quantiles(samples.map((sample) => sample.nativeMs)),
    transportMs: quantiles(samples.map((sample) => sample.transportMs)),
    callsWithoutNative: samples.reduce((sum, sample) => sum + sample.callsWithoutNative, 0),
  };
}

/** A tool invocation line as a run sample (its total is the server-side wall time). */
export function invocationSample(record: ToolInvocationTraceRecord): RunSample {
  return {
    ok: record.outcome === 'ok',
    bridgeCalls: record.bridgeCalls,
    totalMs: record.wallMs,
    nativeMs: record.nativeMs,
    transportMs: record.transportMs,
    callsWithoutNative: record.callsWithoutNative,
  };
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

export function summarizeInvocationsByTool(
  invocations: readonly ToolInvocationTraceRecord[],
): ScenarioSummary[] {
  return [...groupBy(invocations, (record) => record.tool)]
    .map(([tool, records]) => summarizeRuns(tool, records.map(invocationSample)))
    .sort((a, b) => b.runs - a.runs || a.label.localeCompare(b.label));
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;
}

function numbers(values: ReadonlyArray<number | null>): number[] {
  return values.filter((value): value is number => typeof value === 'number');
}

function summarizeMethod(method: string, calls: readonly BridgeCallTraceRecord[]): MethodSummary {
  return {
    method,
    calls: calls.length,
    errors: calls.filter((call) => call.outcome === 'error').length,
    timeouts: calls.filter((call) => call.outcome === 'timeout').length,
    roundTripMs: quantiles(calls.map((call) => call.roundTripMs)),
    nativeMs: quantiles(numbers(calls.map((call) => call.nativeMs))),
    transportMs: quantiles(numbers(calls.map((call) => call.transportMs))),
    meanRequestBytes: mean(numbers(calls.map((call) => call.requestBytes))),
    meanResponseBytes: mean(numbers(calls.map((call) => call.responseBytes))),
  };
}

export function summarizeCallsByMethod(calls: readonly BridgeCallTraceRecord[]): MethodSummary[] {
  return [...groupBy(calls, (call) => call.method)]
    .map(([method, records]) => summarizeMethod(method, records))
    .sort((a, b) => b.calls - a.calls || a.method.localeCompare(b.method));
}

function fmt(value: number | null): string {
  if (value === null) return '-';
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function pair(q: Quantiles): string {
  return `${fmt(q.p50)} / ${fmt(q.p95)}`;
}

/** Plain-text table: first column left-aligned, the rest right-aligned. */
export function formatTable(
  header: readonly string[],
  rows: ReadonlyArray<readonly string[]>,
): string {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const render = (cells: readonly string[]) =>
    cells
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0),
      )
      .join('  ')
      .trimEnd();
  const rule = widths.map((width) => '-'.repeat(width)).join('  ');
  return [render(header), rule, ...rows.map(render)].join('\n');
}

export function formatScenarioTable(
  summaries: readonly ScenarioSummary[],
  firstColumn = 'scenario',
): string {
  return formatTable(
    [
      firstColumn,
      'runs',
      'err',
      'bridge calls p50/p95',
      'total ms p50/p95',
      'native ms p50/p95',
      'transport ms p50/p95',
      'no-native',
    ],
    summaries.map((summary) => [
      summary.label,
      String(summary.runs),
      String(summary.errors),
      pair(summary.bridgeCalls),
      pair(summary.totalMs),
      pair(summary.nativeMs),
      pair(summary.transportMs),
      String(summary.callsWithoutNative),
    ]),
  );
}

export function formatMethodTable(summaries: readonly MethodSummary[]): string {
  return formatTable(
    [
      'bridge method',
      'calls',
      'err',
      'timeout',
      'round trip ms p50/p95',
      'native ms p50/p95',
      'transport ms p50/p95',
      'req B (mean)',
      'resp B (mean)',
    ],
    summaries.map((summary) => [
      summary.method,
      String(summary.calls),
      String(summary.errors),
      String(summary.timeouts),
      pair(summary.roundTripMs),
      pair(summary.nativeMs),
      pair(summary.transportMs),
      fmt(summary.meanRequestBytes === null ? null : Math.round(summary.meanRequestBytes)),
      fmt(summary.meanResponseBytes === null ? null : Math.round(summary.meanResponseBytes)),
    ]),
  );
}

/** The full text report printed by scripts/summarize-bridge-trace.mts. */
export function formatBridgeTraceReport(trace: ParsedBridgeTrace): string {
  const unattributed = trace.calls.filter((call) => call.tool === null).length;
  const sources = new Set(trace.calls.map((call) => call.nativeSource ?? 'none'));
  const lines = [
    `Bridge trace: ${trace.invocations.length} tool invocations, ${trace.calls.length} bridge calls ` +
      `(${unattributed} outside any tool), ${trace.invalidLines} unrecognised lines.`,
    `Native timing sources: ${[...sources].sort().join(', ') || 'none'} ` +
      '(extension = high-resolution nativeMs; durationMs = older extension, 1 ms resolution; ' +
      'none = no native timing, e.g. timeout or follower relay).',
    '',
    'Per tool invocation (total = server-side wall time of the tool):',
    trace.invocations.length > 0
      ? formatScenarioTable(summarizeInvocationsByTool(trace.invocations), 'tool')
      : '(no tool_invocation lines)',
    '',
    'Per bridge method:',
    trace.calls.length > 0
      ? formatMethodTable(summarizeCallsByMethod(trace.calls))
      : '(no bridge_call lines)',
  ];
  return `${lines.join('\n')}\n`;
}
