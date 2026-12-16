import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerPcbEditTools } from '../../../src/tools/L1_pcb_edit.js';
import { registerPcbCommandGroupTools } from '../../../src/tools/L1_pcb_command_group.js';
import {
  activeWriterCount,
  getOpenGroup,
  markDangling,
  recordBegin,
  reserveGroup,
  resetPcbCommandGroupsForTests,
  runInPcbCommandGroup,
  ungroupedWriterCount,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePcb, PCB_UUID, contextFor, type Json } from './pcb-edit-fake.js';

const APPLY = { mode: 'apply', confirmWrite: true };
const DELETE = {
  ...APPLY,
  kind: 'line',
  primitiveIds: ['line-2'],
  expectedCount: 1,
};

describe('PCB edit review R5 fixes', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json, context: ToolContext = ctx): Promise<Json> {
    const tool = registry.get(name)!;
    const result = await tool.handler(context, tool.inputSchema.parse(input));
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  /** Run hook after the native call at path returns. */
  function after(path: string, hook: (count: number) => void): void {
    const original = pcb.apiCall.bind(pcb);
    let count = 0;
    pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
      const result = original(params, opts);
      if (params.path === path) hook(++count);
      return result;
    };
  }

  /** Make the native call at path wait until the returned release() is called. */
  function hold(path: string): { release: () => void; reached: () => boolean } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = false;
    const original = ctx.bridge.call;
    ctx.bridge.call = (async (method: string, params?: unknown, opts?: unknown) => {
      if ((params as Json | undefined)?.path === path) {
        reached = true;
        await gate;
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(method, params, opts);
    }) as ToolContext['bridge']['call'];
    return { release, reached: () => reached };
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !check(); i++) await Promise.resolve();
    expect(check()).toBe(true);
  }

  function pathsAfter(path: string): string[] {
    const paths = pcb.paths();
    return paths.slice(paths.lastIndexOf(path) + 1);
  }

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbEditTools(registry);
    registerPcbCommandGroupTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('#7 primitive deletion keeps timeouts and readability', () => {
    it('aborts before the delete when the preflight get times out', async () => {
      pcb.faults.set('PCB_PrimitiveLine.get', 'timeout');
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(pcb.writes()).not.toContain('PCB_PrimitiveLine.delete');
    });

    it('returns unknown and stops after a post-delete getter timeout', async () => {
      after('PCB_PrimitiveLine.delete', () => pcb.faults.set('PCB_PrimitiveLine.get', 'timeout'));
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(pathsAfter('PCB_PrimitiveLine.get')).toEqual([]);
    });

    it('stops at a post-delete inventory timeout without the direct gets', async () => {
      after('PCB_PrimitiveLine.delete', () =>
        pcb.faults.set('PCB_PrimitiveLine.getAllPrimitiveId', 'timeout'),
      );
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('unknown');
      expect(pathsAfter('PCB_PrimitiveLine.delete')).toEqual([
        'PCB_PrimitiveLine.getAllPrimitiveId',
      ]);
    });

    it('never substitutes an empty map for an unreadable direct get', async () => {
      after('PCB_PrimitiveLine.delete', () => pcb.faults.set('PCB_PrimitiveLine.get', 'throw'));
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.deletion).toEqual({ 'line-2': 'unreadable' });
    });

    it('rejects a direct get returning an unrequested primitive', async () => {
      const original = pcb.apiCall.bind(pcb);
      let deleted = false;
      pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
        if (params.path === 'PCB_PrimitiveLine.delete') deleted = true;
        if (deleted && params.path === 'PCB_PrimitiveLine.get')
          return { result: [{ state: { PrimitiveId: 'line-3' } }] };
        return original(params, opts);
      };
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.deletion).toEqual({ 'line-2': 'unreadable' });
    });

    it('never verifies a delete from a post-inventory with duplicate ids', async () => {
      after('PCB_PrimitiveLine.delete', () => {
        const original = pcb.apiCall.bind(pcb);
        pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) =>
          params.path === 'PCB_PrimitiveLine.getAllPrimitiveId'
            ? { result: ['line-1', 'line-1', 'line-3'] }
            : original(params, opts);
      });
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('refuses a preflight inventory with blank ids', async () => {
      pcb.put('PCB_PrimitiveLine', { PrimitiveId: ' ', Layer: 1 });
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(pcb.writes()).toEqual([]);
    });
  });

  describe('read-back identity', () => {
    it('refuses a modify whose get returns a different primitive', async () => {
      const original = pcb.apiCall.bind(pcb);
      pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) =>
        params.path === 'PCB_PrimitiveLine.get'
          ? { result: { state: { ...pcb.state('PCB_PrimitiveLine', 'line-2') } } }
          : original(params, opts);
      const out = await run('easyeda_pcb_modify_primitive', {
        ...APPLY,
        primitive: { kind: 'line', primitiveId: 'line-1', properties: { lineWidth: 12 } },
      });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(out.errors.join(' ')).toMatch(/PRIMITIVE_IDENTITY_MISMATCH/);
      expect(pcb.writes()).toEqual([]);
    });
  });

  describe('verification timeouts of other writers', () => {
    it('reports an acknowledged netlist import unknown when its read-back times out', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-edit-r5-'));
      try {
        after('PCB_Net.setNetlist', () => pcb.faults.set('PCB_Net.getNetlist', 'timeout'));
        const out = await run(
          'easyeda_pcb_import_netlist',
          { ...APPLY, netlist: 'NETLIST v2\nVCC: R1.2\n', expectedNetNames: ['VCC'] },
          contextFor(pcb, { artifactDir: dir }),
        );
        expect(out.writeOutcome).toBe('unknown');
        expect(pathsAfter('PCB_Net.getNetlist')).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reports an acknowledged pad-pair write unknown when its read-back times out', async () => {
      after('PCB_Drc.createPadPairGroup', () =>
        pcb.faults.set('PCB_Drc.getAllPadPairGroups', 'timeout'),
      );
      const out = await run('easyeda_pcb_manage_pad_pair_group', {
        ...APPLY,
        action: 'create',
        name: 'DP',
        pairs: [['pad-a', 'pad-b']],
      });
      expect(out.writeOutcome).toBe('unknown');
    });
  });

  describe('#5 shared writer admission', () => {
    it('refuses a delete while another writer owns an internal group', async () => {
      const internal = reserveGroup(PCB_UUID, 'other writer', 'internal')!;
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(out.errors.join(' ')).toMatch(/COMMAND_GROUP_BUSY/);
      internal.release();
      markDangling(PCB_UUID, 'earlier timeout');
      const dangling = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(dangling.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(pcb.writes()).toEqual([]);
    });

    it('holds the joined user group during a delete and dangles it on a timeout', async () => {
      recordBegin(PCB_UUID, 'g-user', 'user batch', 'external');
      pcb.faults.set('PCB_PrimitiveLine.delete', 'timeout');
      const held = hold('PCB_PrimitiveLine.delete');
      const pending = run('easyeda_pcb_delete_primitives', DELETE);
      await until(held.reached);
      expect(activeWriterCount(PCB_UUID, 'g-user')).toBe(1);
      held.release();
      const out = await pending;
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        commandGroup: { mechanism: 'external-group', groupId: 'g-user' },
      });
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g-user', state: 'dangling' });
      expect(activeWriterCount(PCB_UUID, 'g-user')).toBe(0);
    });

    it('refuses a begin while an ungrouped delete is in flight', async () => {
      const held = hold('PCB_PrimitiveLine.delete');
      const pending = run('easyeda_pcb_delete_primitives', DELETE);
      await until(held.reached);
      expect(ungroupedWriterCount(PCB_UUID)).toBe(1);
      const begin = await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin' });
      expect(begin.writeOutcome).toBe('not_attempted');
      expect(begin.errors.join(' ')).toMatch(/ungrouped PCB write/);
      expect(pcb.paths()).not.toContain('PCB_Document.beginCommandGroup');
      held.release();
      expect((await pending).writeOutcome).toBe('applied');
      expect(ungroupedWriterCount(PCB_UUID)).toBe(0);
    });

    it('leaves an ungrouped-write marker after a timed-out delete: status shows it, begin refused', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'timeout');
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING.*forget/);
      const status = await run('easyeda_pcb_command_group', { action: 'status' });
      expect(status.trackedGroup).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
      const begin = await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin' });
      expect(begin.writeOutcome).toBe('not_attempted');
      expect(begin.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
      const commit = await run('easyeda_pcb_command_group', {
        ...APPLY,
        action: 'commit',
        groupId: 'g1',
      });
      expect(commit.errors.join(' ')).toMatch(/NOT_A_GROUP/);
      pcb.faults.delete('PCB_PrimitiveLine.delete');
      const next = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(next.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(pcb.paths()).not.toContain('PCB_Document.beginCommandGroup');
      expect(pcb.writes().filter((p) => p.endsWith('.delete'))).toHaveLength(1);
    });

    it('allows a begin again after forget clears the ungrouped-write marker', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'timeout');
      await run('easyeda_pcb_delete_primitives', DELETE);
      const forget = await run('easyeda_pcb_command_group', { ...APPLY, action: 'forget' });
      expect(forget.serverRecordCleared).toBe(true);
      const begin = await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin' });
      expect(begin).toMatchObject({ writeOutcome: 'applied', readBack: { groupId: 'g1' } });
    });

    it('marks a timed-out group-less modify through runInPcbCommandGroup', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitiveLine.modify', 'timeout');
      const out = await run('easyeda_pcb_modify_primitive', {
        ...APPLY,
        primitive: { kind: 'line', primitiveId: 'line-1', properties: { lineWidth: 12 } },
      });
      expect(out.writeOutcome).toBe('unknown');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('leaves no marker after a clean ungrouped write', async () => {
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('applied');
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
      const begin = await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin' });
      expect(begin.writeOutcome).toBe('applied');
    });

    it('refuses a begin while a group-less runInPcbCommandGroup writer runs', async () => {
      pcb.groupSupported = false;
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const pending = runInPcbCommandGroup(ctx, 'w', { pcbUuid: PCB_UUID }, () => gate);
      await until(() => ungroupedWriterCount(PCB_UUID) === 1);
      expect(reserveGroup(PCB_UUID, 'user batch', 'external')).toBeUndefined();
      finish();
      expect((await pending).mechanism).toBe('none');
      expect(ungroupedWriterCount(PCB_UUID)).toBe(0);
    });
  });
});
