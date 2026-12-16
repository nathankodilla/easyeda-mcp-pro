import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerPcbCommandGroupTools } from '../../../src/tools/L1_pcb_command_group.js';
import {
  PCB_COMMAND_GROUP_PATHS,
  PcbCommandGroupError,
  getOpenGroup,
  isPcbCommandGroupError,
  markDangling,
  recordBegin,
  recordClosed,
  reserveClose,
  resetPcbCommandGroupsForTests,
  runInPcbCommandGroup,
  ungroupedWriterCount,
} from '../../../src/tools/pcb-command-group.js';

const PCB = 'pcb-uuid-1';
const OPTS = { pcbUuid: PCB };

type NativeHandler = (args: unknown[], params: Record<string, unknown>) => unknown;

function coded(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

/** Fake bridge: api.call dispatches on params.path; returns the {result} envelope. */
function fakeContext(handlers: Partial<Record<string, NativeHandler>>) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe('api.call');
    const handler = handlers[params.path as string];
    if (!handler) throw coded(`no handler for ${String(params.path)}`, 'METHOD_NOT_FOUND');
    return { result: await handler(params.args as unknown[], params) };
  });
  const ctx = {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
  const paths = () => call.mock.calls.map(([, params]) => params.path as string);
  return { ctx, call, paths };
}

async function caught(promise: Promise<unknown>): Promise<PcbCommandGroupError> {
  try {
    await promise;
  } catch (err) {
    if (isPcbCommandGroupError(err)) return err;
    throw err;
  }
  throw new Error('expected rejection');
}

afterEach(() => resetPcbCommandGroupsForTests());

describe('command group tracking', () => {
  it('records, reads, marks dangling and closes groups per PCB uuid', () => {
    expect(getOpenGroup(PCB)).toBeUndefined();
    recordBegin(PCB, 'g1', 'batch', 'external', 5);
    expect(getOpenGroup(PCB)).toEqual({
      pcbUuid: PCB,
      groupId: 'g1',
      name: 'batch',
      owner: 'external',
      state: 'open',
      openedAt: 5,
    });
    expect(getOpenGroup('other')).toBeUndefined();
    expect(recordClosed(PCB, 'g2')).toBe(false);
    markDangling(PCB, 'timeout');
    expect(getOpenGroup(PCB)).toMatchObject({
      groupId: 'g1',
      state: 'dangling',
      danglingReason: 'timeout',
    });
    expect(recordClosed(PCB, 'g1')).toBe(true);
    expect(getOpenGroup(PCB)).toBeUndefined();
  });

  it('can mark an unknown-id group dangling and clear it without an id', () => {
    markDangling(PCB, 'begin timed out', { name: 'pour', owner: 'internal' });
    expect(getOpenGroup(PCB)).toMatchObject({ name: 'pour', state: 'dangling' });
    expect(getOpenGroup(PCB)?.groupId).toBeUndefined();
    expect(recordClosed(PCB)).toBe(true);
  });

  it('returns copies so callers cannot mutate tracked state', () => {
    recordBegin(PCB, 'g1', 'batch');
    const copy = getOpenGroup(PCB)!;
    copy.state = 'dangling';
    expect(getOpenGroup(PCB)?.state).toBe('open');
  });
});

describe('runInPcbCommandGroup', () => {
  it('begins, runs, commits and forwards the pinned PCB guard on every native call', async () => {
    const { ctx, call, paths } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: (args) => {
        expect(args).toEqual(['add pour']);
        return { groupId: 'g1' };
      },
      [PCB_COMMAND_GROUP_PATHS.commit]: (args) => {
        expect(args).toEqual(['g1']);
        expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g1', owner: 'internal' });
        return true;
      },
    });
    const fn = vi.fn(async () => 'created');
    const run = await runInPcbCommandGroup(ctx, 'add pour', { ...OPTS, timeoutMs: 9000 }, fn);
    expect(run).toEqual({
      result: 'created',
      mechanism: 'command-group',
      rollback: 'not_needed',
      groupId: 'g1',
    });
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({ mechanism: 'command-group', groupId: 'g1' }),
    );
    expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin, PCB_COMMAND_GROUP_PATHS.commit]);
    for (const [, params, opts] of call.mock.calls) {
      expect(params).toMatchObject({ expectedPcbUuid: PCB });
      expect(opts).toEqual({ timeoutMs: 9000 });
    }
    expect(getOpenGroup(PCB)).toBeUndefined();
  });

  it.each(['METHOD_NOT_FOUND', 'UNSUPPORTED_RUNTIME'])(
    'falls back to mechanism none when begin is unavailable (%s)',
    async (code) => {
      const { ctx, paths } = fakeContext({
        [PCB_COMMAND_GROUP_PATHS.begin]: () => {
          throw coded('missing', code);
        },
      });
      const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
        expect(handle.requestRollback('nope')).toBe(false);
        return 7;
      });
      expect(run).toEqual({ result: 7, mechanism: 'none', rollback: 'not_needed' });
      expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
      expect(getOpenGroup(PCB)).toBeUndefined();
    },
  );

  it.each([
    ['timeout', () => coded('Bridge method "api.call" timed out after 30000ms')],
    ['native throw', () => coded('a group is already open')],
  ])('reports COMMAND_GROUP_STATE_UNKNOWN when begin fails with no id (%s)', async (_l, make) => {
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => {
        throw make();
      },
    });
    const fn = vi.fn();
    const err = await caught(runInPcbCommandGroup(ctx, 'x', OPTS, fn));
    expect(err.code).toBe('COMMAND_GROUP_STATE_UNKNOWN');
    expect(err.writeOutcome).toBe('not_attempted');
    expect(err.dangling).toBe(true);
    expect(fn).not.toHaveBeenCalled();
    expect(getOpenGroup(PCB)).toMatchObject({ state: 'dangling' });
  });

  it('treats a begin result without groupId as state unknown', async () => {
    const { ctx } = fakeContext({ [PCB_COMMAND_GROUP_PATHS.begin]: () => null });
    const err = await caught(runInPcbCommandGroup(ctx, 'x', OPTS, vi.fn()));
    expect(err.code).toBe('COMMAND_GROUP_STATE_UNKNOWN');
  });

  it.each(['TARGET_DOCUMENT_MISMATCH', 'BRIDGE_NOT_CONNECTED'])(
    'rethrows %s from begin unchanged (nothing attempted, nothing tracked)',
    async (code) => {
      const { ctx } = fakeContext({
        [PCB_COMMAND_GROUP_PATHS.begin]: () => {
          throw coded('refused', code);
        },
      });
      await expect(runInPcbCommandGroup(ctx, 'x', OPTS, vi.fn())).rejects.toMatchObject({ code });
      expect(getOpenGroup(PCB)).toBeUndefined();
    },
  );

  it('rolls back when fn throws and reports compensated', async () => {
    const { ctx, paths } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.rollback]: () => true,
    });
    const err = await caught(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw coded('verify mismatch');
      }),
    );
    expect(err.code).toBe('COMMAND_GROUP_ROLLED_BACK');
    expect(err.rollback).toBe('compensated');
    expect(err.writeOutcome).toBe('unknown');
    expect((err.cause as Error).message).toBe('verify mismatch');
    expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin, PCB_COMMAND_GROUP_PATHS.rollback]);
    expect(getOpenGroup(PCB)).toBeUndefined();
  });

  it('treats native false from rollback as failure and leaves the group dangling', async () => {
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.rollback]: () => false,
    });
    const err = await caught(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw coded('boom');
      }),
    );
    expect(err.code).toBe('COMMAND_GROUP_ROLLBACK_FAILED');
    expect(err.rollback).toBe('failed');
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g1', state: 'dangling' });
  });

  it('never rolls back after a timeout inside the group', async () => {
    const rollback = vi.fn(() => true);
    const { ctx, paths } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.rollback]: rollback,
    });
    const err = await caught(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw coded('late', 'BRIDGE_TIMEOUT');
      }),
    );
    expect(err.code).toBe('COMMAND_GROUP_DANGLING');
    expect(err.writeOutcome).toBe('unknown');
    expect(rollback).not.toHaveBeenCalled();
    expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g1', state: 'dangling' });
  });

  it.each(['TARGET_DOCUMENT_MISMATCH', 'BRIDGE_NOT_CONNECTED'])(
    'leaves the group dangling without a doomed rollback after a %s refusal inside it',
    async (code) => {
      const rollback = vi.fn(() => true);
      const { ctx, paths } = fakeContext({
        [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
        [PCB_COMMAND_GROUP_PATHS.rollback]: rollback,
      });
      const err = await caught(
        runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
          throw coded('refused', code);
        }),
      );
      expect(err.code).toBe('COMMAND_GROUP_DANGLING');
      expect(err.writeOutcome).toBe('unknown');
      expect(err.rollback).toBe('not_needed');
      expect(err.dangling).toBe(true);
      expect((err.cause as Error).message).toBe('refused');
      expect(rollback).not.toHaveBeenCalled();
      expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
      expect(getOpenGroup(PCB)).toMatchObject({
        groupId: 'g1',
        state: 'dangling',
        danglingReason: 'focus changed or request not sent; group still open',
      });
    },
  );

  it.each([
    ['false', () => false],
    [
      'timeout',
      () => {
        throw coded('timed out', 'TIMEOUT');
      },
    ],
  ])('commit %s is a failure with unknown outcome and a dangling group', async (_l, commit) => {
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.commit]: commit,
    });
    const err = await caught(runInPcbCommandGroup(ctx, 'x', OPTS, async () => 'done'));
    expect(err.code).toBe('COMMAND_GROUP_COMMIT_FAILED');
    expect(err.writeOutcome).toBe('unknown');
    expect(getOpenGroup(PCB)).toMatchObject({ state: 'dangling' });
  });

  it('rolls back instead of committing when fn requests it', async () => {
    const commit = vi.fn(() => true);
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.commit]: commit,
      [PCB_COMMAND_GROUP_PATHS.rollback]: () => true,
    });
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      expect(handle.requestRollback('no copper')).toBe(true);
      return 'unfilled';
    });
    expect(run).toEqual({
      result: 'unfilled',
      mechanism: 'command-group',
      rollback: 'compensated',
      groupId: 'g1',
      rollbackReason: 'no copper',
    });
    expect(commit).not.toHaveBeenCalled();
  });

  it('reports a failed requested rollback without throwing', async () => {
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.rollback]: () => false,
    });
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      handle.requestRollback('no copper');
      return 1;
    });
    expect(run.rollback).toBe('failed');
    expect(getOpenGroup(PCB)).toMatchObject({ state: 'dangling' });
  });

  it('runs inside a user-opened external group without begin/commit', async () => {
    recordBegin(PCB, 'ext', 'user batch', 'external');
    const { ctx, call } = fakeContext({});
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      expect(handle.mechanism).toBe('external-group');
      expect(handle.requestRollback('x')).toBe(false);
      return 'ok';
    });
    expect(run).toEqual({
      result: 'ok',
      mechanism: 'external-group',
      rollback: 'not_needed',
      groupId: 'ext',
    });
    expect(call).not.toHaveBeenCalled();
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'ext', state: 'open' });
  });

  it('marks an external group dangling on timeout and rethrows the original error', async () => {
    recordBegin(PCB, 'ext', 'user batch', 'external');
    const { ctx } = fakeContext({});
    const timeout = coded('timed out', 'BRIDGE_TIMEOUT');
    await expect(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw timeout;
      }),
    ).rejects.toBe(timeout);
    expect(getOpenGroup(PCB)).toMatchObject({ state: 'dangling' });
  });

  it('reserves the PCB before awaiting begin so a concurrent writer is refused (F9)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const begin = vi.fn(async () => {
      await gate;
      return { groupId: 'g1' };
    });
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: begin,
      [PCB_COMMAND_GROUP_PATHS.commit]: () => true,
    });
    const first = runInPcbCommandGroup(ctx, 'first', OPTS, async () => 'one');
    const second = await caught(runInPcbCommandGroup(ctx, 'second', OPTS, vi.fn()));
    expect(second.code).toBe('COMMAND_GROUP_BUSY');
    expect(second.writeOutcome).toBe('not_attempted');
    release();
    await expect(first).resolves.toMatchObject({ result: 'one', groupId: 'g1' });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(getOpenGroup(PCB)).toBeUndefined();
  });

  it('refuses to run while a dangling group exists or another writer owns the group', async () => {
    const { ctx, call } = fakeContext({});
    markDangling(PCB, 'earlier timeout', { name: 'pour', owner: 'internal' });
    const dangling = await caught(runInPcbCommandGroup(ctx, 'x', OPTS, vi.fn()));
    expect(dangling.code).toBe('COMMAND_GROUP_DANGLING');
    expect(dangling.writeOutcome).toBe('not_attempted');
    recordClosed(PCB);
    recordBegin(PCB, 'g9', 'other writer', 'internal');
    const busy = await caught(runInPcbCommandGroup(ctx, 'x', OPTS, vi.fn()));
    expect(busy.code).toBe('COMMAND_GROUP_BUSY');
    expect(call).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await Promise.resolve();
  expect(check()).toBe(true);
}

describe('closing reservation (R3 #10)', () => {
  it('conditions every completion on the original reservation, never a later group', () => {
    recordBegin(PCB, 'g1', 'batch', 'external');
    const first = reserveClose(PCB, 'commit', 'g1', { name: 'batch', owner: 'external' })!;
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g1', closing: 'commit' });
    expect(reserveClose(PCB, 'rollback', 'g1', { name: 'batch', owner: 'external' })).toBe(
      undefined,
    );
    // Something replaced the record (e.g. a later group G2): stale transitions are no-ops.
    recordBegin(PCB, 'g2', 'later', 'external');
    expect(first.closed()).toBe(false);
    expect(first.dangling('late failure')).toBe(false);
    first.release();
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g2', state: 'open' });
    expect(getOpenGroup(PCB)?.closing).toBeUndefined();
  });

  it('refuses a close for a different open group or while a begin is in flight', () => {
    recordBegin(PCB, 'g1', 'batch', 'external');
    expect(reserveClose(PCB, 'commit', 'g9', { name: 'x', owner: 'external' })).toBeUndefined();
    recordClosed(PCB);
    markDangling(PCB, 'x');
    recordClosed(PCB);
    const untracked = reserveClose(PCB, 'rollback', 'g5', { name: 'x', owner: 'external' })!;
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g5', closing: 'rollback' });
    untracked.release();
    expect(getOpenGroup(PCB)).toBeUndefined();
  });

  describe('easyeda_pcb_command_group commit in flight', () => {
    const APPLY = { mode: 'apply', confirmWrite: true };

    function setup(commitReply: Promise<unknown>) {
      const registry = new ToolRegistry();
      registerPcbCommandGroupTools(registry);
      const tool = registry.get('easyeda_pcb_command_group')!;
      const harness = fakeContext({
        'DMT_SelectControl.getCurrentDocumentInfo': () => ({ uuid: PCB, documentType: 3 }),
        [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g2' }),
        [PCB_COMMAND_GROUP_PATHS.commit]: () => commitReply,
      });
      const run = async (input: Record<string, unknown>) =>
        (await tool.handler(harness.ctx, tool.inputSchema.parse(input))) as Record<string, unknown>;
      return { ...harness, run };
    }

    it('blocks forget, begin and joins until the reply, then clears only G1', async () => {
      recordBegin(PCB, 'g1', 'batch', 'external');
      const reply = deferred<unknown>();
      const { run, paths, ctx } = setup(reply.promise);
      const commit = run({ ...APPLY, action: 'commit' });
      await until(() => paths().includes(PCB_COMMAND_GROUP_PATHS.commit));
      expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'g1', closing: 'commit' });

      const forget = await run({ ...APPLY, action: 'forget' });
      expect(forget).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(String((forget.errors as string[])[0])).toContain('COMMAND_GROUP_BUSY');
      const begin = await run({ ...APPLY, action: 'begin' });
      expect(String((begin.errors as string[])[0])).toContain('COMMAND_GROUP_BUSY');
      const rollback = await run({ ...APPLY, action: 'rollback' });
      expect(String((rollback.errors as string[])[0])).toContain('COMMAND_GROUP_BUSY');
      const join = await caught(runInPcbCommandGroup(ctx, 'writer', OPTS, vi.fn()));
      expect(join.code).toBe('COMMAND_GROUP_BUSY');
      expect(paths().filter((p) => p.includes('CommandGroup'))).toEqual([
        PCB_COMMAND_GROUP_PATHS.commit,
      ]);

      reply.resolve(true);
      await expect(commit).resolves.toMatchObject({ writeOutcome: 'applied', trackedGroup: null });
      expect(getOpenGroup(PCB)).toBeUndefined();
    });

    it('a delayed failure marks only the original group dangling', async () => {
      recordBegin(PCB, 'g1', 'batch', 'external');
      const reply = deferred<unknown>();
      const { run, paths } = setup(reply.promise);
      const commit = run({ ...APPLY, action: 'commit' });
      await until(() => paths().includes(PCB_COMMAND_GROUP_PATHS.commit));
      reply.resolve(false);
      await expect(commit).resolves.toMatchObject({
        writeOutcome: 'unknown',
        trackedGroup: { groupId: 'g1', state: 'dangling' },
      });
      expect(getOpenGroup(PCB)?.closing).toBeUndefined();
    });
  });
});

describe('ambiguous returned outcome (R6 #4)', () => {
  it('neither commits nor rolls back its own group and leaves it dangling', async () => {
    const commit = vi.fn(() => true);
    const rollback = vi.fn(() => true);
    const { ctx, paths } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.commit]: commit,
      [PCB_COMMAND_GROUP_PATHS.rollback]: rollback,
    });
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      handle.requestRollback('cleanup');
      handle.markAmbiguous('placement unknown');
      return 'unknown';
    });
    expect(run).toEqual({
      result: 'unknown',
      mechanism: 'command-group',
      rollback: 'not_needed',
      groupId: 'g1',
      ambiguous: { reason: 'placement unknown', dangling: true },
    });
    expect(paths()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
    expect(commit).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(getOpenGroup(PCB)).toMatchObject({
      groupId: 'g1',
      owner: 'internal',
      state: 'dangling',
    });
    const next = await caught(runInPcbCommandGroup(ctx, 'next', OPTS, vi.fn()));
    expect(next.code).toBe('COMMAND_GROUP_DANGLING');
  });

  it('marks exactly the joined external group dangling before releasing the writer', async () => {
    recordBegin(PCB, 'ext', 'user batch', 'external');
    const { ctx, call } = fakeContext({});
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      handle.markAmbiguous('placement unknown');
      return 'unknown';
    });
    expect(run).toMatchObject({
      mechanism: 'external-group',
      groupId: 'ext',
      ambiguous: { reason: 'placement unknown', dangling: true },
    });
    expect(call).not.toHaveBeenCalled();
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'ext', state: 'dangling' });
  });

  it('leaves an ungrouped-write marker without a group API, so no later begin absorbs it', async () => {
    const { ctx } = fakeContext({});
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async (handle) => {
      handle.markAmbiguous('placement unknown');
      return 'unknown';
    });
    expect(run).toMatchObject({
      mechanism: 'none',
      ambiguous: { reason: 'placement unknown', dangling: true },
    });
    expect(ungroupedWriterCount(PCB)).toBe(0);
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    const next = await caught(runInPcbCommandGroup(ctx, 'next', OPTS, vi.fn()));
    expect(next.code).toBe('COMMAND_GROUP_DANGLING');
  });

  it('settles a run marked ambiguous that then throws, before releasing the writer', async () => {
    const { ctx } = fakeContext({});
    const throwAfterMarking = async (handle: { markAmbiguous(reason: string): void }) => {
      handle.markAmbiguous('create threw after dispatch');
      throw new Error('native exploded');
    };
    await expect(runInPcbCommandGroup(ctx, 'x', OPTS, throwAfterMarking)).rejects.toThrow(
      'native exploded',
    );
    expect(ungroupedWriterCount(PCB)).toBe(0);
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });

    resetPcbCommandGroupsForTests();
    recordBegin(PCB, 'ext', 'user batch', 'external');
    await expect(runInPcbCommandGroup(ctx, 'x', OPTS, throwAfterMarking)).rejects.toThrow(
      'native exploded',
    );
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'ext', state: 'dangling' });
  });

  it('commits as before when nothing is marked ambiguous', async () => {
    const { ctx } = fakeContext({
      [PCB_COMMAND_GROUP_PATHS.begin]: () => ({ groupId: 'g1' }),
      [PCB_COMMAND_GROUP_PATHS.commit]: () => true,
    });
    const run = await runInPcbCommandGroup(ctx, 'x', OPTS, async () => 'ok');
    expect(run.ambiguous).toBeUndefined();
    expect(getOpenGroup(PCB)).toBeUndefined();
  });
});

describe('ungrouped writers block closes and history (R6 #5)', () => {
  const APPLY = { mode: 'apply', confirmWrite: true };
  const timeout = () => coded('timed out', 'BRIDGE_TIMEOUT');

  function setup(handlers: Partial<Record<string, NativeHandler>> = {}) {
    const registry = new ToolRegistry();
    registerPcbCommandGroupTools(registry);
    const tool = registry.get('easyeda_pcb_command_group')!;
    const harness = fakeContext({
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ uuid: PCB, documentType: 3 }),
      [PCB_COMMAND_GROUP_PATHS.rollback]: () => true,
      [PCB_COMMAND_GROUP_PATHS.undoLast]: () => true,
      [PCB_COMMAND_GROUP_PATHS.redoLast]: () => true,
      ...handlers,
    });
    const run = async (input: Record<string, unknown>) =>
      (await tool.handler(harness.ctx, tool.inputSchema.parse(input))) as Record<string, unknown>;
    const groupCalls = () => harness.paths().filter((p) => p.startsWith('PCB_Document.'));
    return { ...harness, run, groupCalls };
  }

  /** An ungrouped writer (no group API) held open until `gate` resolves, then timing out. */
  async function outstandingWriter(ctx: ToolContext) {
    const gate = deferred<void>();
    const writer = runInPcbCommandGroup(ctx, 'w', OPTS, async () => {
      await gate.promise;
      throw timeout();
    });
    await until(() => ungroupedWriterCount(PCB) === 1);
    return { gate, writer };
  }

  it('refuses an explicit-id close, so the writer timeout marker survives', async () => {
    const { ctx, run, groupCalls } = setup();
    const { gate, writer } = await outstandingWriter(ctx);
    expect(reserveClose(PCB, 'rollback', 'g7', { name: 'x', owner: 'external' })).toBeUndefined();
    const rollback = await run({ ...APPLY, action: 'rollback', groupId: 'g7' });
    expect(rollback.writeOutcome).toBe('not_attempted');
    expect(String((rollback.errors as string[])[0])).toContain('ungrouped PCB write');
    expect(getOpenGroup(PCB)).toBeUndefined();
    gate.resolve();
    await expect(writer).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT' });
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    const begin = await run({ ...APPLY, action: 'begin' });
    expect(begin.writeOutcome).toBe('not_attempted');
    expect(groupCalls()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
  });

  it('refuses closing an ungrouped-write marker even with an explicit group id', () => {
    markDangling(PCB, 'unknown write', { name: 'ungrouped PCB write', owner: 'ungrouped-write' });
    expect(reserveClose(PCB, 'commit', 'g7', { name: 'x', owner: 'external' })).toBeUndefined();
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
  });

  it.each(['undo_last', 'redo_last'])(
    'refuses %s while an ungrouped writer runs',
    async (action) => {
      const { ctx, run, groupCalls } = setup();
      const { gate, writer } = await outstandingWriter(ctx);
      const out = await run({ ...APPLY, action });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(String((out.errors as string[])[0])).toContain('ungrouped PCB write');
      gate.resolve();
      await expect(writer).rejects.toBeDefined();
      expect(groupCalls()).toEqual([PCB_COMMAND_GROUP_PATHS.begin]);
    },
  );

  it('reserves an undo in flight and keeps its unknown outcome as a marker', async () => {
    const reply = deferred<void>();
    const { ctx, run, groupCalls } = setup({
      [PCB_COMMAND_GROUP_PATHS.undoLast]: async () => {
        await reply.promise;
        throw timeout();
      },
    });
    const undo = run({ ...APPLY, action: 'undo_last' });
    await until(() => groupCalls().includes(PCB_COMMAND_GROUP_PATHS.undoLast));
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'open' });
    const begin = await run({ ...APPLY, action: 'begin' });
    expect(String((begin.errors as string[])[0])).toContain('COMMAND_GROUP_BUSY');
    const redo = await run({ ...APPLY, action: 'redo_last' });
    expect(String((redo.errors as string[])[0])).toContain('COMMAND_GROUP_BUSY');
    const forget = await run({ ...APPLY, action: 'forget' });
    expect(forget.writeOutcome).toBe('not_attempted');
    const writer = await caught(runInPcbCommandGroup(ctx, 'w', OPTS, vi.fn()));
    expect(writer.code).toBe('COMMAND_GROUP_BUSY');
    reply.resolve();
    await expect(undo).resolves.toMatchObject({
      writeOutcome: 'unknown',
      trackedGroup: { owner: 'ungrouped-write', state: 'dangling' },
    });
    expect(groupCalls()).toEqual([PCB_COMMAND_GROUP_PATHS.undoLast]);
  });

  it('leaves a marker when undo returns false, and releases after true', async () => {
    const { run } = setup({ [PCB_COMMAND_GROUP_PATHS.undoLast]: () => false });
    const out = await run({ ...APPLY, action: 'undo_last' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', trackedGroup: { state: 'dangling' } });
    resetPcbCommandGroupsForTests();
    const ok = setup();
    await expect(ok.run({ ...APPLY, action: 'redo_last' })).resolves.toMatchObject({
      writeOutcome: 'applied',
      trackedGroup: null,
    });
  });
});

describe('ordinary exceptions after a possible dispatch (R7 #12)', () => {
  const apiError = () => coded('native write failed', 'EASYEDA_API_ERROR');

  it('marks a joined external group dangling for a non-timeout error before release', async () => {
    recordBegin(PCB, 'ext', 'user batch', 'external');
    const { ctx } = fakeContext({});
    const err = apiError();
    await expect(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(getOpenGroup(PCB)).toMatchObject({
      groupId: 'ext',
      state: 'dangling',
      danglingReason: expect.stringContaining('possibly dispatched'),
    });
  });

  it('leaves an ungrouped-write marker for a non-timeout error without a group API', async () => {
    const { ctx } = fakeContext({});
    await expect(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw apiError();
      }),
    ).rejects.toThrow('native write failed');
    expect(ungroupedWriterCount(PCB)).toBe(0);
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
  });

  it('settles nothing when the thrown error proves the write was never sent', async () => {
    recordBegin(PCB, 'ext', 'user batch', 'external');
    const { ctx } = fakeContext({});
    const notSent = coded('Bridge not connected', 'BRIDGE_NOT_CONNECTED');
    await expect(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw notSent;
      }),
    ).rejects.toBe(notSent);
    expect(getOpenGroup(PCB)).toMatchObject({ groupId: 'ext', state: 'open' });

    resetPcbCommandGroupsForTests();
    await expect(
      runInPcbCommandGroup(ctx, 'x', OPTS, async () => {
        throw notSent;
      }),
    ).rejects.toBe(notSent);
    expect(getOpenGroup(PCB)).toBeUndefined();
  });
});
