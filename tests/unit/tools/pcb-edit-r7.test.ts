import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerPcbEditTools } from '../../../src/tools/L1_pcb_edit.js';
import {
  activeWriterCount,
  getOpenGroup,
  recordBegin,
  resetPcbCommandGroupsForTests,
  ungroupedWriterCount,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePcb, PCB_UUID, contextFor, type Json } from './pcb-edit-fake.js';

const APPLY = { mode: 'apply', confirmWrite: true };
const LINE = 'PCB_PrimitiveLine';

function modifyLine(properties: Json): Json {
  return { ...APPLY, primitive: { kind: 'line', primitiveId: 'line-1', properties } };
}

describe('PCB edit review R7 fixes', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name)!;
    const result = await tool.handler(ctx, tool.inputSchema.parse(input));
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  /** Run the real native call at path (its side effect lands), then throw. */
  function throwAfter(path: string, onRead?: () => void): void {
    const original = pcb.apiCall.bind(pcb);
    pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
      const result = original(params, opts);
      if (params.path === `${LINE}.get`) onRead?.();
      if (params.path === path) {
        throw Object.assign(new Error('native write failed'), { code: 'EASYEDA_API_ERROR' });
      }
      return result;
    };
  }

  const lineModifies = () =>
    pcb.calls.filter((c) => c.path === `${LINE}.modify`).map((c) => c.args[1] as Json);

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbEditTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('#11 nullability per class; restore never manufactures a value', () => {
    it('never grades a rejected line-net edit not_applied from a null net in both snapshots', async () => {
      pcb.state(LINE, 'line-1')!.Net = null;
      pcb.faults.set(`${LINE}.modify`, 'undefined');
      const out = await run('easyeda_pcb_modify_primitive', modifyLine({ net: 'VCC' }));
      expect(out.writeOutcome).toBe('unknown');
      expect(out.writeOutcome).not.toBe('not_applied');
    });

    it('skips restoring an unreadable line net instead of sending net ""', async () => {
      pcb.groupSupported = false;
      pcb.state(LINE, 'line-1')!.Net = null;
      pcb.faults.set(`${LINE}.modify`, 'distort');
      const out = await run(
        'easyeda_pcb_modify_primitive',
        modifyLine({ net: 'VCC', lineWidth: 30 }),
      );
      expect(out.writeOutcome).toBe('unknown');
      expect(out.rollback).toBe('failed');
      expect((out.errors as string[]).join(' ')).toMatch(/RESTORE_SKIPPED.*net/);
      // Only the requested write: no restoration call (old code sent {net:'', lineWidth:10}).
      expect(lineModifies()).toEqual([{ net: 'VCC', lineWidth: 30 }]);
      expect(pcb.state(LINE, 'line-1')!.Net).toBe('VCC');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    });

    it('still restores when every compensated field was observed', async () => {
      pcb.groupSupported = false;
      pcb.faults.set(`${LINE}.modify`, 'distort');
      const original = pcb.apiCall.bind(pcb);
      pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
        const result = original(params, opts);
        if (params.path === `${LINE}.modify`) pcb.faults.delete(`${LINE}.modify`);
        return result;
      };
      const out = await run(
        'easyeda_pcb_modify_primitive',
        modifyLine({ net: 'VCC', lineWidth: 30 }),
      );
      expect(lineModifies()[1]).toEqual({ net: 'GND', lineWidth: 10 });
      expect(out.rollback).toBe('compensated');
    });
  });

  describe('#12 a possibly dispatched write that throws is settled before release', () => {
    it('marks the joined external group dangling after width 10 -> 30 then EASYEDA_API_ERROR', async () => {
      recordBegin(PCB_UUID, 'g-user', 'user batch', 'external');
      const writersDuringRead: number[] = [];
      throwAfter(`${LINE}.modify`, () =>
        writersDuringRead.push(activeWriterCount(PCB_UUID, 'g-user')),
      );
      const out = await run('easyeda_pcb_modify_primitive', modifyLine({ lineWidth: 30 }));
      expect(pcb.state(LINE, 'line-1')!.LineWidth).toBe(30);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).join(' ')).toMatch(/EASYEDA_API_ERROR/);
      expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(out.commandGroup).toMatchObject({ mechanism: 'external-group', groupId: 'g-user' });
      // Pre-read + exactly one diagnostic read, the latter while the writer reservation is held.
      expect(writersDuringRead).toEqual([0, 1]);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g-user', state: 'dangling' });
      expect(activeWriterCount(PCB_UUID, 'g-user')).toBe(0);
    });

    it('leaves an ungrouped-write marker when the ungrouped write throws after landing', async () => {
      pcb.groupSupported = false;
      const ungroupedDuringRead: number[] = [];
      throwAfter(`${LINE}.modify`, () => ungroupedDuringRead.push(ungroupedWriterCount(PCB_UUID)));
      const out = await run('easyeda_pcb_modify_primitive', modifyLine({ lineWidth: 30 }));
      expect(out.writeOutcome).toBe('unknown');
      expect(ungroupedDuringRead).toEqual([0, 1]);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    });

    it('grades not_applied and leaves the external group usable when the read proves the pre-state', async () => {
      recordBegin(PCB_UUID, 'g-user', 'user batch', 'external');
      pcb.faults.set(`${LINE}.modify`, 'throw');
      const out = await run('easyeda_pcb_modify_primitive', modifyLine({ lineWidth: 30 }));
      expect(out.writeOutcome).toBe('not_applied');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g-user', state: 'open' });
    });

    it('settles a create that throws after landing inside an external group', async () => {
      recordBegin(PCB_UUID, 'g-user', 'user batch', 'external');
      throwAfter('PCB_PrimitivePad.create');
      const out = await run('easyeda_pcb_add_pad', {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'rect', width: 10, height: 10 },
      });
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g-user', state: 'dangling' });
    });

    it('still rolls back its own command group on a thrown write', async () => {
      throwAfter(`${LINE}.modify`);
      const out = await run('easyeda_pcb_modify_primitive', modifyLine({ lineWidth: 30 }));
      expect(pcb.paths()).toContain('PCB_Document.rollbackCommandGroup');
      expect(pcb.state(LINE, 'line-1')!.LineWidth).toBe(10);
      expect(out.writeOutcome).toBe('not_applied');
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
    });
  });
});
