import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { registerPcbEditTools } from '../../../src/tools/L1_pcb_edit.js';
import { registerPcbCommandGroupTools } from '../../../src/tools/L1_pcb_command_group.js';
import {
  activeWriterCount,
  getOpenGroup,
  markDangling,
  reserveClose,
  resetPcbCommandGroupsForTests,
  runInCommandGroupScope,
  runInPcbCommandGroup,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePcb, PCB_UUID, contextFor, type Json } from './pcb-edit-fake.js';

const APPLY = { mode: 'apply', confirmWrite: true };
const PAD = {
  ...APPLY,
  layer: 'top',
  padNumber: '1',
  x: 0,
  y: 0,
  shape: { type: 'ellipse', width: 60, height: 60 },
};
const LINE_EDIT = {
  ...APPLY,
  primitive: { kind: 'line', primitiveId: 'line-1', properties: { lineWidth: 12 } },
};

describe('PCB edit review R4 fixes', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json, context: ToolContext = ctx): Promise<Json> {
    const tool = registry.get(name)!;
    const result = await tool.handler(context, tool.inputSchema.parse(input));
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  /** Run hook after the native call at path returns (another writer, a later fault, ...). */
  function after(path: string, hook: (count: number) => void): void {
    const original = pcb.apiCall.bind(pcb);
    let count = 0;
    pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
      const result = original(params, opts);
      if (params.path === path) hook(++count);
      return result;
    };
  }

  /** Calls issued after the first call to path. */
  function pathsAfter(path: string): string[] {
    const paths = pcb.paths();
    return paths.slice(paths.indexOf(path) + 1);
  }

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbEditTools(registry);
    registerPcbCommandGroupTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('#5 rejected modify never overwrites another writer', () => {
    function rejectedWhileOtherWriterEdits(): void {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'undefined');
      after('PCB_PrimitiveLine.modify', () => {
        pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth = 15;
      });
    }

    for (const setup of ['internal', 'none', 'external'] as const) {
      it(`returns unknown with both observations and no restore (${setup})`, async () => {
        if (setup === 'none') pcb.groupSupported = false;
        if (setup === 'external') {
          await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
        }
        rejectedWhileOtherWriterEdits();
        const out = await run('easyeda_pcb_modify_primitive', LINE_EDIT);
        expect(out).toMatchObject({
          writeOutcome: 'unknown',
          verified: false,
          readBack: { before: { LineWidth: 10 }, after: { LineWidth: 15 } },
        });
        expect(out.rollback).toBeUndefined();
        expect((out.errors as string[]).join(' ')).toContain('RESTORE_SKIPPED');
        expect(pcb.paths().filter((p) => p === 'PCB_PrimitiveLine.modify')).toHaveLength(1);
        expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
        expect(pcb.state('PCB_PrimitiveLine', 'line-1')?.LineWidth).toBe(15);
      });
    }
  });

  describe('#8 verification timeouts stop native execution', () => {
    it('never commits after a pad read-back timeout and leaves the group dangling', async () => {
      pcb.faults.set('PCB_PrimitivePad.get', 'timeout');
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('BRIDGE_TIMEOUT');
      expect((out.errors as string[]).join(' ')).toContain('COMMAND_GROUP_DANGLING');
      expect(pathsAfter('PCB_PrimitivePad.get')).toEqual([]);
      expect(pcb.paths()).not.toContain('PCB_Document.commitCommandGroup');
      expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'dangling' });
    });

    it('never compensates after a read-back timeout without command groups', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitivePad.get', 'timeout');
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({ writeOutcome: 'unknown', commandGroup: { mechanism: 'none' } });
      expect(pathsAfter('PCB_PrimitivePad.get')).toEqual([]);
      expect(pcb.paths()).not.toContain('PCB_PrimitivePad.delete');
    });

    it('never commits after a modify read-back timeout', async () => {
      after('PCB_PrimitiveLine.modify', () => pcb.faults.set('PCB_PrimitiveLine.get', 'timeout'));
      const out = await run('easyeda_pcb_modify_primitive', LINE_EDIT);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(pcb.paths()).not.toContain('PCB_Document.commitCommandGroup');
      expect(pathsAfter('PCB_PrimitiveLine.modify')).toEqual(['PCB_PrimitiveLine.get']);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'dangling' });
    });

    it('never rolls back after an inventory read-back timeout for an id-less create', async () => {
      pcb.faults.set('PCB_PrimitivePad.create', 'undefined');
      after('PCB_PrimitivePad.create', () =>
        pcb.faults.set('PCB_PrimitivePad.getAllPrimitiveId', 'timeout'),
      );
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({ writeOutcome: 'unknown' });
      expect(pathsAfter('PCB_PrimitivePad.create')).toEqual(['PCB_PrimitivePad.getAllPrimitiveId']);
      expect(getOpenGroup(PCB_UUID)?.state).toBe('dangling');
    });
  });

  describe('#11 compensation timeouts surface to the group runner', () => {
    it('marks the joined user group dangling when the compensating delete times out', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      pcb.faults.set('PCB_PrimitivePad.delete', 'timeout');
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        rollback: 'failed',
        commandGroup: { mechanism: 'external-group', groupId: 'g1' },
      });
      expect((out.errors as string[])[0]).toContain('compensating delete timed out');
      expect(pathsAfter('PCB_PrimitivePad.delete')).toEqual([]);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'dangling' });
      expect(activeWriterCount(PCB_UUID, 'g1')).toBe(0);
    });

    it('marks the joined group dangling when the compensation read-back times out', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      after('PCB_PrimitivePad.delete', () =>
        pcb.faults.set('PCB_PrimitivePad.getAllPrimitiveId', 'timeout'),
      );
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'dangling' });
    });

    it('reports unknown without a further read when an ungrouped compensation times out', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      pcb.faults.set('PCB_PrimitivePad.delete', 'timeout');
      const out = await run('easyeda_pcb_add_pad', PAD);
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect(pathsAfter('PCB_PrimitivePad.delete')).toEqual([]);
    });
  });

  describe('#14 primitive delete needs full inventory equality for not_applied', () => {
    const del = { ...APPLY, kind: 'line', primitiveIds: ['line-1'], expectedCount: 1 };

    it('reports unknown when the target remains but an unrelated id vanished', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'false');
      after('PCB_PrimitiveLine.delete', () => pcb.store.get('PCB_PrimitiveLine')!.delete('line-3'));
      const out = await run('easyeda_pcb_delete_primitives', del);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        readBack: { inventoryConsistent: false, removedIds: ['line-3'], addedIds: [] },
      });
    });

    it('reports unknown when the target remains but a new id appeared', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'false');
      after('PCB_PrimitiveLine.delete', () =>
        pcb.put('PCB_PrimitiveLine', { PrimitiveId: 'line-9', Layer: 1 }),
      );
      const out = await run('easyeda_pcb_delete_primitives', del);
      expect(out).toMatchObject({ writeOutcome: 'unknown', readBack: { addedIds: ['line-9'] } });
    });

    it('still reports not_applied when the inventory is exactly unchanged', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'false');
      const out = await run('easyeda_pcb_delete_primitives', del);
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        readBack: { addedIds: [], removedIds: [] },
      });
    });
  });

  describe('#6 joined writers block close and forget of their group generation', () => {
    it('refuses commit, rollback and forget while a joined modify is awaiting native', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const base = ctx.bridge.call;
      const paused: ToolContext = {
        ...ctx,
        bridge: {
          ...ctx.bridge,
          call: (async (method: string, params?: Json, opts?: { timeoutMs?: number }) => {
            if (params?.path === 'PCB_PrimitiveLine.modify') await gate;
            return base(method, params, opts);
          }) as ToolContext['bridge']['call'],
        },
      };
      const modify = run('easyeda_pcb_modify_primitive', LINE_EDIT, paused);
      for (let i = 0; i < 100 && activeWriterCount(PCB_UUID, 'g1') === 0; i++) {
        await Promise.resolve();
      }
      expect(activeWriterCount(PCB_UUID, 'g1')).toBe(1);
      for (const action of ['commit', 'rollback']) {
        const refused = await run('easyeda_pcb_command_group', { ...APPLY, action });
        expect(refused).toMatchObject({ writeOutcome: 'not_attempted' });
        expect((refused.errors as string[])[0]).toContain('COMMAND_GROUP_BUSY');
      }
      markDangling(PCB_UUID, 'test');
      const forget = await run('easyeda_pcb_command_group', { ...APPLY, action: 'forget' });
      expect((forget.errors as string[])[0]).toContain('COMMAND_GROUP_BUSY');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1' });
      expect(pcb.paths()).not.toContain('PCB_Document.commitCommandGroup');
      resume();
      await expect(modify).resolves.toMatchObject({
        commandGroup: { mechanism: 'external-group', groupId: 'g1' },
      });
      expect(activeWriterCount(PCB_UUID, 'g1')).toBe(0);
      const forgot = await run('easyeda_pcb_command_group', { ...APPLY, action: 'forget' });
      expect(forgot).toMatchObject({ serverRecordCleared: true, trackedGroup: null });
    });

    it('releases the writer reservation when the joined writer throws', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
      await expect(
        runInPcbCommandGroup(ctx, 'w', { pcbUuid: PCB_UUID }, async () => {
          expect(
            reserveClose(PCB_UUID, 'commit', 'g1', { name: 'user', owner: 'external' }),
          ).toBeUndefined();
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(activeWriterCount(PCB_UUID, 'g1')).toBe(0);
      const committed = await run('easyeda_pcb_command_group', { ...APPLY, action: 'commit' });
      expect(committed).toMatchObject({ writeOutcome: 'applied', trackedGroup: null });
    });
  });

  describe('#9 command-group state is per session and forget needs a dangling record', () => {
    it('refuses to forget an open group', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'user' });
      const forget = await run('easyeda_pcb_command_group', { ...APPLY, action: 'forget' });
      expect(forget).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((forget.errors as string[])[0]).toContain('COMMAND_GROUP_NOT_DANGLING');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'open' });
    });

    it('keeps scopes apart: no status disclosure, join or forget across sessions', async () => {
      await runInCommandGroupScope('session-a', () =>
        run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'a-batch' }),
      );
      await runInCommandGroupScope('session-a', async () => {
        markDangling(PCB_UUID, 'test');
      });
      const status = await runInCommandGroupScope('session-b', () =>
        run('easyeda_pcb_command_group', { action: 'status' }),
      );
      expect(status.trackedGroup).toBeNull();
      const forget = await runInCommandGroupScope('session-b', () =>
        run('easyeda_pcb_command_group', { ...APPLY, action: 'forget' }),
      );
      expect((forget.errors as string[])[0]).toContain('NO_TRACKED_GROUP');
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
      expect(
        await runInCommandGroupScope('session-a', async () => getOpenGroup(PCB_UUID)),
      ).toMatchObject({ name: 'a-batch', state: 'dangling' });
    });

    it('namespaces remote-relay calls by the resolved relay session', async () => {
      const pcbs: Record<string, FakePcb> = { 'sess-a': pcb, 'sess-b': new FakePcb() };
      const gateway = {
        authorizeToolInvocation: vi.fn(async (req: { sessionId?: string }) => ({
          ok: true,
          sessionId: req.sessionId,
          grantId: `grant-${req.sessionId}`,
        })),
        revokeInvocationGrant: vi.fn(() => true),
        hasRoutableSession: vi.fn(() => true),
        resolveRoutableSession: (_identity: unknown, _risk: unknown, sessionId?: string) => ({
          ok: true as const,
          sessionId,
        }),
        routeToolRequest: vi.fn(
          async (req: { sessionId: string; toolName: string; input: Json }) => ({
            ok: true,
            sessionId: req.sessionId,
            toolName: req.toolName,
            durationMs: 0,
            result: pcbs[req.sessionId]!.apiCall(req.input),
          }),
        ),
      };
      const remote = {
        ...contextFor(pcb, { MCP_BRIDGE_BACKEND: 'remote_relay' }),
        remote: { gateway },
      } as unknown as ToolContext;
      const extra = {
        authInfo: { clientId: 'c', scopes: ['easyeda:destructive'], extra: { sub: 'u1' } },
      };
      const tool = registry.get('easyeda_pcb_command_group')!;
      const call = (sessionId: string, input: Json) =>
        handleRegisteredToolCall(tool, remote, { ...input, remoteSessionId: sessionId }, extra);
      const begun = await call('sess-a', { ...APPLY, action: 'begin', name: 'a-batch' });
      expect(begun.structuredContent).toMatchObject({
        writeOutcome: 'applied',
        trackedGroup: { groupId: 'g1', name: 'a-batch' },
      });
      const status = await call('sess-b', { action: 'status', mode: 'preview' });
      expect(status.structuredContent).toMatchObject({ trackedGroup: null });
      const forget = await call('sess-b', { ...APPLY, action: 'forget' });
      expect(JSON.stringify(forget.structuredContent)).toContain('NO_TRACKED_GROUP');
      const statusA = await call('sess-a', { action: 'status', mode: 'preview' });
      expect(statusA.structuredContent).toMatchObject({
        trackedGroup: { groupId: 'g1', state: 'open' },
      });
      // Local (unscoped) state is a separate namespace too.
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
    });
  });
});
