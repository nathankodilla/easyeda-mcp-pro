import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerPcbEditTools } from '../../../src/tools/L1_pcb_edit.js';
import { resetPcbCommandGroupsForTests } from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePcb, contextFor, type Json } from './pcb-edit-fake.js';

const APPLY = { mode: 'apply', confirmWrite: true };
const MODIFY = {
  ...APPLY,
  primitive: { kind: 'line', primitiveId: 'line-1', properties: { lineWidth: 12 } },
};
const DELETE = { ...APPLY, kind: 'line', primitiveIds: ['line-2'], expectedCount: 1 };

describe('PCB edit review R6 fixes', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name)!;
    const result = await tool.handler(ctx, tool.inputSchema.parse(input));
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  /** Replace the native reply at path (after the real call ran, so side effects still happen). */
  function replyAt(path: string, reply: (original: unknown) => unknown): void {
    const original = pcb.apiCall.bind(pcb);
    pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
      const result = original(params, opts) as { result: unknown };
      return params.path === path ? { result: reply(result.result) } : result;
    };
  }

  const modifies = () => pcb.paths().filter((p) => p === 'PCB_PrimitiveLine.modify');

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbEditTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('#2 modify identity authorises attribution and restore', () => {
    it('never restores when native names another primitive and the target changed elsewhere', async () => {
      pcb.groupSupported = false;
      replyAt('PCB_PrimitiveLine.modify', () => {
        // An unrelated edit leaves line-1 at 30; native acknowledges another primitive.
        pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth = 30;
        return { state: { ...pcb.state('PCB_PrimitiveLine', 'line-2') } };
      });
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.errors.join(' ')).toMatch(/NATIVE_IDENTITY_MISMATCH.*line-2/);
      expect(out.errors.join(' ')).toMatch(/RESTORE_SKIPPED/);
      expect(modifies()).toHaveLength(1);
      expect(pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth).toBe(30);
    });

    it('requests no group rollback for a contradictory identity', async () => {
      replyAt('PCB_PrimitiveLine.modify', () => {
        pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth = 30;
        return { state: { ...pcb.state('PCB_PrimitiveLine', 'line-2') } };
      });
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out.writeOutcome).toBe('unknown');
      expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
      expect(pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth).toBe(30);
    });

    it('never reports applied when the reply carries no primitive id', async () => {
      replyAt('PCB_PrimitiveLine.modify', (reply) => {
        const state = { ...((reply as Json).state as Json) };
        delete state.PrimitiveId;
        return { state };
      });
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.errors.join(' ')).toMatch(
        /NATIVE_IDENTITY_MISMATCH: modify returned no primitive id/,
      );
    });

    it('still restores a mismatch the requested primitive acknowledged', async () => {
      pcb.groupSupported = false;
      let first = true;
      replyAt('PCB_PrimitiveLine.modify', (reply) => {
        if (!first) return reply;
        first = false;
        pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth = 17;
        return { state: { ...pcb.state('PCB_PrimitiveLine', 'line-1') } };
      });
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(modifies()).toHaveLength(2);
    });
  });

  describe('#17 unobservable modify fields never prove not_applied', () => {
    it('reports unknown when neither snapshot exposes the requested property', async () => {
      pcb.put('PCB_PrimitiveLine', { PrimitiveId: 'line-9', Layer: 1, Net: '' });
      pcb.faults.set('PCB_PrimitiveLine.modify', 'undefined');
      const out = await run('easyeda_pcb_modify_primitive', {
        ...MODIFY,
        primitive: { kind: 'line', primitiveId: 'line-9', properties: { lineWidth: 12 } },
      });
      expect(out.writeOutcome).toBe('unknown');
    });

    it('reports unknown when the getter failed in both snapshots', async () => {
      pcb.state('PCB_PrimitiveLine', 'line-1')!.LineWidth = 'ERROR: getter threw';
      pcb.faults.set('PCB_PrimitiveLine.modify', 'undefined');
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out.writeOutcome).toBe('unknown');
    });

    it('still proves not_applied from observed, unchanged values', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'undefined');
      const out = await run('easyeda_pcb_modify_primitive', MODIFY);
      expect(out.writeOutcome).toBe('not_applied');
    });
  });

  describe('#16 malformed direct deletion evidence', () => {
    let deleted: boolean;
    function directGet(reply: unknown): void {
      deleted = false;
      const original = pcb.apiCall.bind(pcb);
      pcb.apiCall = (params: Json, opts?: { timeoutMs?: number }) => {
        if (params.path === 'PCB_PrimitiveLine.delete') deleted = true;
        if (deleted && params.path === 'PCB_PrimitiveLine.get') return { result: reply };
        return original(params, opts);
      };
    }

    it('treats a null element as unreadable, never as absence', async () => {
      directGet([null]);
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.deletion).toEqual({ 'line-2': 'unreadable' });
    });

    it('treats an undefined element as unreadable', async () => {
      directGet([undefined]);
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.deletion).toEqual({ 'line-2': 'unreadable' });
    });

    it('treats an unidentified element as unreadable', async () => {
      directGet([{ state: { Layer: 3 } }]);
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out.deletion).toEqual({ 'line-2': 'unreadable' });
    });

    it('still verifies a deletion from a valid empty list', async () => {
      directGet([]);
      const out = await run('easyeda_pcb_delete_primitives', DELETE);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
    });
  });
});
