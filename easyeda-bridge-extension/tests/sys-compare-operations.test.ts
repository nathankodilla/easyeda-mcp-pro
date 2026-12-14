import { describe, expect, it, vi } from 'vitest';
import { createSysCompareOperations } from '../src/sys-compare-operations.js';

const bridgeError = (code: string, message: string, suggestion: string, data?: unknown) =>
  Object.assign(new Error(message), { code, suggestion, data });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function setup(result: unknown) {
  const callFirst = vi.fn(async () => result);
  const ops = createSysCompareOperations({
    callFirst,
    readFirstPath: () => undefined,
    createBridgeError: bridgeError,
    isRecord,
  });
  return { ops, callFirst };
}

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected rejection');
}

describe('sys.compare', () => {
  it('normalises netlist items (both field spellings) and caps at 500', async () => {
    const items = Array.from({ length: 501 }, (_, i) =>
      i === 0
        ? { type: 'Net', object: 'R1', net1: ['A'], net2: ['B'] }
        : { type: 'Component', object: `C${i}`, netlist1Name: ['X'], netlist2Name: [] },
    );
    const { ops, callFirst } = setup(items);
    const out = (await ops.compare({ kind: 'netlist', first: 'a', second: 'b' })) as Record<
      string,
      any
    >;
    expect(callFirst).toHaveBeenCalledWith(['SYS_Tool.netlistComparison'], 'a', 'b');
    expect(out).toMatchObject({ kind: 'netlist', total: 501, truncated: true });
    expect(out.differences).toHaveLength(500);
    expect(out.differences[0]).toEqual({
      type: 'Net',
      object: 'R1',
      netlist1Name: ['A'],
      netlist2Name: ['B'],
    });
  });

  it('reports an empty netlist diff as zero differences', async () => {
    const { ops } = setup([]);
    expect(await ops.compare({ kind: 'netlist', first: 'a', second: 'b' })).toEqual({
      kind: 'netlist',
      total: 0,
      truncated: false,
      differences: [],
    });
  });

  it('turns success:false and missing responses into COMPARE_FAILED', async () => {
    const failed = setup({ success: false, error: { code: 'SAME_SCH', message: 'same' } });
    const error = await errorOf(failed.ops.compare({ kind: 'schematic', first: 'a', second: 'a' }));
    expect(error.code).toBe('COMPARE_FAILED');
    expect(error.message).toContain('SAME_SCH');
    const empty = setup(undefined);
    expect((await errorOf(empty.ops.compare({ kind: 'pcb', first: 'a', second: 'b' }))).code).toBe(
      'COMPARE_FAILED',
    );
    const bad = setup({ not: 'a list' });
    expect(
      (await errorOf(bad.ops.compare({ kind: 'netlist', first: 'a', second: 'b' }))).code,
    ).toBe('COMPARE_FAILED');
  });

  it('passes other-project sources and pcb options, and caps nested arrays', async () => {
    const data = { added: Array.from({ length: 600 }, (_, i) => i), note: 'x' };
    const { ops, callFirst } = setup({ success: true, data });
    const first = { projectUuid: 'P', pcbUuid: 'B1', extra: 1 };
    const out = (await ops.compare({
      kind: 'pcb',
      first,
      second: 'B2',
      options: { valUnit: 'mm', deviation: 0.1 },
    })) as Record<string, any>;
    expect(callFirst).toHaveBeenCalledWith(
      ['SYS_Tool.pcbComparison'],
      { projectUuid: 'P', pcbUuid: 'B1' },
      'B2',
      { valUnit: 'mm', deviation: 0.1 },
    );
    expect(out.truncated).toBe(true);
    expect(out.data.added).toHaveLength(500);
  });

  it('rejects malformed sources and kinds before calling native', async () => {
    const { ops, callFirst } = setup([]);
    for (const params of [
      { kind: 'schematic', first: { projectUuid: 'P', documentUuid: 'D' }, second: 'b' },
      { kind: 'netlist', first: '', second: 'b' },
      { kind: 'bom', first: 'a', second: 'b' },
    ]) {
      expect((await errorOf(ops.compare(params))).code).toBe('INVALID_PARAMS');
    }
    expect(callFirst).not.toHaveBeenCalled();
  });
});
