import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolRegistry,
  getRequiredToolScopes,
  remoteRiskForTool,
  sideEffectForTool,
} from '../../../src/tools/registry.js';
import {
  drcVerdict,
  registerDrcDetailsTools,
  summarizeDrcResult,
} from '../../../src/tools/L1_drc_details.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;

const PCB = 'pcb-drc-1';

function violation(i: number): Json {
  return {
    ruleName: 'Safe Spacing',
    errorType: 'Track-Track',
    layerIds: [1],
    position: { x: 100 + i, y: 200 },
    obj1: `t${i}`,
    obj1Type: 'Track',
    obj2: `t${i + 1}`,
    obj2Type: 'Track',
    explanation: 'too close',
    minDistance: 6,
    clearance: 4,
    globalIndex: `g${i}`,
  };
}

class FakeDrc {
  focused: Json = { documentType: 3, uuid: PCB };
  last: unknown = { state: 'notChecked', totalCount: 0, failedItems: 0, violations: [] };
  detailed: unknown = { state: 'passed', totalCount: 0, failedItems: 0, violations: [] };
  detailedError: Error | undefined;
  calls: Array<{ path: string; args: unknown[]; params: Json; timeoutMs?: number }> = [];

  bridge(method: string, params: Json, opts?: { timeoutMs?: number }): unknown {
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = params.path as string;
    this.calls.push({ path, args: params.args as unknown[], params, timeoutMs: opts?.timeoutMs });
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') return { result: this.focused };
    if (params.expectedPcbUuid !== this.focused.uuid) {
      throw Object.assign(new Error('mismatch'), { code: 'TARGET_DOCUMENT_MISMATCH' });
    }
    if (path === 'PCB_Drc.getDrcResult') return { result: this.last };
    if (path === 'PCB_Drc.checkDetailed') {
      if (this.detailedError) throw this.detailedError;
      this.last = this.detailed;
      return { result: this.detailed };
    }
    throw new Error(`unexpected ${path}`);
  }
}

function contextFor(fake: FakeDrc): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown, opts?: { timeoutMs?: number }) =>
    fake.bridge(method, (params ?? {}) as Json, opts),
  );
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
}

describe('easyeda_drc_details', () => {
  let registry: ToolRegistry;
  let fake: FakeDrc;
  let ctx: ToolContext;

  async function run(input: Json): Promise<Json> {
    const tool = registry.get('easyeda_drc_details')!;
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }

  beforeEach(() => {
    registry = new ToolRegistry();
    registerDrcDetailsTools(registry);
    fake = new FakeDrc();
    ctx = contextFor(fake);
  });

  it('mirrors easyeda_drc_run metadata at low risk', () => {
    const tool = registry.get('easyeda_drc_details')!;
    expect(tool).toMatchObject({
      profile: 'full',
      risk: 'low',
      confirmWrite: false,
      group: 'drc-erc',
      version: '1.0.0',
    });
    expect(tool.sideEffect).toBeUndefined();
    expect(sideEffectForTool(tool)).toBe('read-only');
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(getRequiredToolScopes(tool)).toEqual(['checks:read']);
    expect(remoteRiskForTool(tool)).toBe('read');
  });

  it('runs a detailed check pinned to the PCB with a deeper result depth', async () => {
    fake.detailed = {
      state: 'failed',
      totalCount: 3,
      failedItems: 0,
      violations: [violation(0), violation(1), violation(2)],
      checkedAt: 1700,
      groups: [{ name: 'Spacing', count: 3 }],
    };
    const out = await run({ includeGroups: true, limit: 2 });
    expect(out).toMatchObject({
      source: 'run',
      pcbUuid: PCB,
      state: 'failed',
      complete: true,
      passed: false,
      totalCount: 3,
      returned: 2,
      hasMore: true,
      units: { position: 'mil', minDistance: 'unspecified', clearance: 'unspecified' },
      groups: [{ name: 'Spacing', count: 3 }],
    });
    expect((out.violations as Json[])[0]).toMatchObject({
      index: 0,
      ruleName: 'Safe Spacing',
      position: { x: 100, y: 200 },
      layerIds: [1],
    });
    const call = fake.calls.find((c) => c.path === 'PCB_Drc.checkDetailed')!;
    expect(call.args).toEqual([{ includeGroups: true }]);
    expect(call.params).toMatchObject({ expectedPcbUuid: PCB, maxDepth: 8 });
    expect(call.timeoutMs).toBeGreaterThan(15_000);
  });

  it('pages the last result with offset and never re-runs for source=last', async () => {
    fake.last = {
      state: 'failed',
      totalCount: 3,
      failedItems: 0,
      violations: [0, 1, 2].map(violation),
    };
    const out = await run({ source: 'last', offset: 2, limit: 5 });
    expect(out).toMatchObject({ returned: 1, hasMore: false, offset: 2 });
    expect((out.violations as Json[])[0]).toMatchObject({ index: 2 });
    expect(fake.calls.some((c) => c.path === 'PCB_Drc.checkDetailed')).toBe(false);
  });

  it('only passes a complete passed result', async () => {
    const out = await run({});
    expect(out).toMatchObject({
      state: 'passed',
      complete: true,
      passed: true,
      incompleteReasons: [],
    });
  });

  it.each([
    ['checking', { state: 'checking', totalCount: 0, failedItems: 0, violations: [] }],
    ['incomplete', { state: 'incomplete', totalCount: 0, failedItems: 0, violations: [] }],
    ['notChecked', { state: 'notChecked', totalCount: 0, failedItems: 0, violations: [] }],
    ['failed rules', { state: 'passed', totalCount: 0, failedItems: 2, violations: [] }],
    [
      'count mismatch',
      { state: 'passed', totalCount: 0, failedItems: 0, violations: [violation(0)] },
    ],
    [
      'truncated',
      { state: 'passed', totalCount: 0, failedItems: 0, violations: [], extra: '[MaxDepth]' },
    ],
    ['missing list', { state: 'passed', totalCount: 0, failedItems: 0 }],
  ])('never reports a pass for %s', async (_label, result) => {
    fake.last = result;
    const out = await run({ source: 'last' });
    expect(out.complete).toBe(false);
    expect(out.passed).not.toBe(true);
    expect((out.incompleteReasons as string[]).length).toBeGreaterThan(0);
  });

  it('reads the partial last result after INCOMPLETE_RESULT and marks it incomplete', async () => {
    fake.detailedError = Object.assign(new Error('rules failed'), { code: 'INCOMPLETE_RESULT' });
    fake.last = { state: 'passed', totalCount: 0, failedItems: 0, violations: [] };
    const out = await run({ source: 'run' });
    expect(out).toMatchObject({ complete: false, passed: null });
    expect((out.incompleteReasons as string[])[0]).toMatch(/^INCOMPLETE_RESULT/);
    expect((out.errors as string[])[0]).toMatch(/^INCOMPLETE_RESULT/);
  });

  it('reports timeouts and missing APIs without a result', async () => {
    fake.detailedError = Object.assign(new Error('Bridge request timed out'), {
      code: 'BRIDGE_TIMEOUT',
    });
    const timeout = await run({});
    expect(timeout).toMatchObject({ complete: false, passed: null, returned: 0, state: 'unknown' });
    expect((timeout.errors as string[])[0]).toMatch(/^BRIDGE_TIMEOUT/);
    fake.detailedError = Object.assign(new Error('No EasyEDA API implementation found'), {
      code: 'METHOD_NOT_FOUND',
    });
    expect(((await run({})).errors as string[])[0]).toMatch(/^NATIVE_API_UNAVAILABLE/);
  });

  it('refuses when the focused document is not a PCB', async () => {
    fake.focused = { documentType: 1, uuid: 'page' };
    const out = await run({});
    expect(out).toMatchObject({ complete: false, passed: null });
    expect(fake.calls.map((c) => c.path)).toEqual(['DMT_SelectControl.getCurrentDocumentInfo']);
  });

  it('summarizeDrcResult flags malformed entries and drcVerdict stays conservative', () => {
    const summary = summarizeDrcResult({
      state: 'failed',
      totalCount: 2,
      failedItems: 0,
      violations: [violation(0), 'x'],
    });
    expect(summary.violations).toHaveLength(1);
    expect(summary.incompleteReasons.join(' ')).toContain('MALFORMED_ENTRIES');
    expect(drcVerdict(summary)).toBe(false);
    expect(drcVerdict(summarizeDrcResult(null))).toBeNull();
  });
});
