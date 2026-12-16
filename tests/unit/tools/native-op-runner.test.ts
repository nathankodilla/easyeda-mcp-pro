import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pinnedCall, runNativeOp, type NativeOp } from '../../../src/tools/native-op-runner.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';

const timeout = () =>
  Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });

/** api.call stand-in: focus is a PCB; `reads` answers each PCB_Layer.getAllLayers in turn. */
function contextWith(reads: Array<() => unknown>, write: () => unknown) {
  const paths: string[] = [];
  const call = vi.fn(async (method: string, params: { path?: string }) => {
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = params.path ?? '';
    paths.push(path);
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo')
      return { result: { uuid: 'pcb-1', documentType: 3 } };
    if (path === 'PCB_Layer.getAllLayers') {
      const next = reads.shift();
      if (!next) throw new Error('no more reads');
      return { result: next() };
    }
    if (path === 'PCB_Layer.lockLayer') return { result: write() };
    throw new Error(`unexpected ${path}`);
  });
  const ctx = {
    profile: 'full',
    bridge: { connected: true, call },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
  return { ctx, paths };
}

const lockOp = (): NativeOp<boolean> => ({
  action: 'lock',
  mode: 'apply',
  staticProblems: [],
  readState: async (ctx, pin) => (await pinnedCall(ctx, pin, 'PCB_Layer.getAllLayers')) === true,
  preflight: () => [],
  write: { path: 'PCB_Layer.lockLayer', args: [[1]], accept: (r) => r === true },
  check: (_before, after) => (after ? [] : ['layer 1 is not locked']),
  unchanged: (before, after) => before === after,
  summarize: (state) => ({ locked: state }),
});

describe('runNativeOp post-write verification (review R7 #18)', () => {
  beforeEach(() => resetPcbCommandGroupsForTests());

  it('keeps a timed-out verification read unknown and settles the admission', async () => {
    const { ctx, paths } = contextWith(
      [
        () => false,
        () => {
          throw timeout();
        },
      ],
      () => true,
    );

    const out = await runNativeOp(ctx, {}, 'pcb', lockOp());

    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(out.errors.join(' ')).toContain('BRIDGE_TIMEOUT');
    expect(paths.filter((path) => path === 'PCB_Layer.lockLayer')).toHaveLength(1);
    expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('keeps an acknowledged write with a non-timeout read failure applied but unverified', async () => {
    const { ctx } = contextWith(
      [
        () => false,
        () => {
          throw new Error('getter exploded');
        },
      ],
      () => true,
    );

    const out = await runNativeOp(ctx, {}, 'pcb', lockOp());

    expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
    expect(getOpenGroup('pcb-1')).toBeUndefined();
  });

  it('verifies an acknowledged write that reads back as requested', async () => {
    const { ctx } = contextWith([() => false, () => true], () => true);

    const out = await runNativeOp(ctx, {}, 'pcb', lockOp());

    expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
  });
});
