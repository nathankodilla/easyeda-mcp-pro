import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatScenarioTable,
  parseBridgeTrace,
  percentile,
  summarizeCallsByMethod,
  summarizeInvocationsByTool,
  summarizeRuns,
} from '../../../src/observability/bridge-trace-summary.js';
import {
  parseSummarizeArgs,
  summarizeBridgeTraceFile,
} from '../../../scripts/summarize-bridge-trace.mts';

const FIXTURE = join(import.meta.dirname, '../../fixtures/bridge-trace/sample-trace.jsonl');

describe('bridge trace summary', () => {
  it('uses nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([4, 1, 3, 2], 50)).toBe(2);
    expect(
      percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 100], 95),
    ).toBe(19);
  });

  it('summarizes the fixture trace per tool and per bridge method', () => {
    const trace = parseBridgeTrace(readFileSync(FIXTURE, 'utf8'));
    expect(trace.calls).toHaveLength(6);
    expect(trace.invocations).toHaveLength(3);
    expect(trace.invalidLines).toBe(1);

    const [modify, list] = summarizeInvocationsByTool(trace.invocations);
    expect(modify).toMatchObject({
      label: 'easyeda_pcb_modify_component',
      runs: 2,
      errors: 1,
      bridgeCalls: { p50: 2, p95: 2 },
      totalMs: { p50: 55, p95: 15050 },
      nativeMs: { p50: 30, p95: 40 },
      transportMs: { p50: 10, p95: 10 },
      callsWithoutNative: 1,
    });
    expect(list).toMatchObject({ label: 'easyeda_pcb_components', runs: 1, errors: 0 });

    const methods = summarizeCallsByMethod(trace.calls);
    expect(methods.map((method) => [method.method, method.calls])).toEqual([
      ['pcb.listComponents', 3],
      ['pcb.modifyComponent', 2],
      ['system.getStatus', 1],
    ]);
    expect(methods[1]).toMatchObject({
      timeouts: 1,
      nativeMs: { p50: 25, p95: 25 },
      meanResponseBytes: 300,
    });
  });

  it('prints the same report from the summarize script', () => {
    const report = summarizeBridgeTraceFile(parseSummarizeArgs([FIXTURE]));
    expect(report).toContain(
      'Bridge trace: 3 tool invocations, 6 bridge calls (1 outside any tool), 1 unrecognised lines.',
    );
    expect(report).toContain('Native timing sources: durationMs, extension, none');
    const toolRow = report
      .split('\n')
      .find((line) => line.startsWith('easyeda_pcb_modify_component'));
    expect(toolRow?.split(/\s{2,}/)).toEqual([
      'easyeda_pcb_modify_component',
      '2',
      '1',
      '2 / 2',
      '55 / 15050',
      '30 / 40',
      '10 / 10',
      '1',
    ]);
    const methodRow = report.split('\n').find((line) => line.startsWith('pcb.listComponents'));
    expect(methodRow?.split(/\s{2,}/)).toEqual([
      'pcb.listComponents',
      '3',
      '0',
      '0',
      '20 / 40',
      '15 / 30',
      '5 / 10',
      '120',
      '5000',
    ]);

    const filtered = summarizeBridgeTraceFile(
      parseSummarizeArgs([FIXTURE, '--tool', 'easyeda_pcb_components']),
    );
    expect(filtered).toContain('Bridge trace: 1 tool invocations, 1 bridge calls');
    expect(() => parseSummarizeArgs([])).toThrow(/Usage/);
  });

  it('formats scenario tables with fractional values and empty samples', () => {
    const table = formatScenarioTable([
      summarizeRuns('reads', [
        {
          ok: true,
          bridgeCalls: 1,
          totalMs: 1.26,
          nativeMs: 0.5,
          transportMs: 0.75,
          callsWithoutNative: 0,
        },
      ]),
      summarizeRuns('none', []),
    ]);
    expect(table).toContain('1.3 / 1.3');
    expect(table.split('\n').at(-1)).toMatch(/^none\s+0\s+0\s+- \/ -/);
  });
});
