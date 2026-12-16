import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerPcbPanelizeTools } from '../../../src/tools/L1_pcb_panelize.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePanelPcb, PCB_UUID, panelContext, type Json } from './pcb-panelize-fake.js';

const NAME = 'easyeda_pcb_panelize';
const APPLY = { mode: 'apply', confirmWrite: true };
const CREATE = { action: 'create', params: { rows: 2, columns: 3, rowSpacing: 78.74 } };
const BASELINE = ['line-1', 'pad-1', 'comp-1'];

describe('easyeda_pcb_panelize', () => {
  let registry: ToolRegistry;
  let pcb: FakePanelPcb;
  let ctx: ToolContext;

  async function run(input: Json): Promise<Json> {
    const tool = registry.get(NAME);
    if (!tool) throw new Error('missing tool');
    const parsed = tool.inputSchema.safeParse(input);
    const result = await tool.handler(ctx, parsed.success ? parsed.data : input);
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  const errorsOf = (out: Json) => (out.errors as string[]).join('\n');
  const warningsOf = (out: Json) => (out.warnings as string[]).join('\n');
  const countPath = (path: string) => pcb.paths().filter((p) => p === path).length;

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbPanelizeTools(registry);
    pcb = new FakePanelPcb();
    ctx = panelContext(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('registration and schema', () => {
    it('registers one guarded full-profile pcb-write tool', () => {
      const tool = registry.get(NAME)!;
      expect(tool).toMatchObject({
        profile: 'full',
        risk: 'medium',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
        sideEffect: 'design-mutation',
        group: 'pcb-write',
        version: '1.0.0',
      });
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.description).toMatch(/alpha/);
      expect(tool.description).toMatch(/onlyOutline false copies the board contents/);
      expect(tool.description.length).toBeLessThanOrEqual(320);
      expect((tool.inputSchema as unknown as { shape: Json }).shape).toHaveProperty(
        'expectedPcbUuid',
      );
    });

    it('bounds rows, columns, lengths and enums', () => {
      const schema = registry.get(NAME)!.inputSchema;
      const ok = (params: Json) => schema.safeParse({ action: 'create', params }).success;
      expect(ok({ rows: 1, columns: 50 })).toBe(true);
      expect(ok({ rows: 0 })).toBe(false);
      expect(ok({ columns: 51 })).toBe(false);
      expect(ok({ rows: 1.5 })).toBe(false);
      expect(ok({ rowSpacing: -1 })).toBe(false);
      expect(ok({ borderHeight: 0 })).toBe(true);
      expect(ok({ stampHoleDiameter: 0 })).toBe(false);
      expect(ok({ connectType: 'vCutAndStampHole', stampHoleDirection: 'vertical' })).toBe(true);
      expect(ok({ connectType: 'laser' })).toBe(false);
      expect(ok({ markPosition: [[1, 1]] })).toBe(false);
      expect(
        ok({
          markPosition: [
            [1, 1],
            [2, 2],
            [3, 3],
            [4, 4],
          ],
        }),
      ).toBe(true);
      expect(ok({ row: 2 })).toBe(false);
    });

    it('refuses inconsistent requests before any bridge call', async () => {
      const cases: Json[] = [
        { action: 'create', renderPrimitiveId: 'render-1' },
        { action: 'modify', params: { rows: 2 } },
        { action: 'modify', renderPrimitiveId: 'render-1', params: {} },
        { action: 'create', params: { stampPerRow: 2, centerPercentRow: [50] } },
        { action: 'create', mode: 'apply' },
      ];
      for (const input of cases) {
        const out = await run(input);
        expect(out.writeOutcome, JSON.stringify(input)).toBe('not_attempted');
      }
      expect(pcb.calls).toEqual([]);
    });
  });

  describe('create', () => {
    it('previews without writes and echoes the normalized native params', async () => {
      const out = await run({ ...CREATE, params: { ...CREATE.params, onlyOutline: false } });
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        verified: false,
        targetPcbUuid: PCB_UUID,
        params: { row: 2, column: 3, rowSpacing: 78.74, onlyOutline: false },
        plan: [{ path: 'PCB_Document.createPanelize' }],
      });
      expect(out.params).not.toHaveProperty('rows');
      expect(warningsOf(out)).toContain('ONLY_OUTLINE_FALSE');
      expect(pcb.writes()).toEqual([]);
    });

    it('creates inside a command group and verifies fresh ids by read-back', async () => {
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        renderPrimitiveId: 'render-1',
        primitiveIdCount: 10,
        commandGroup: { mechanism: 'command-group', groupId: 'g1' },
        ownership: { baselineComplete: true, freshCount: 11, notFresh: [], unproven: [] },
        presence: { renderPrimitive: 'present', presentCount: 10, absent: [], unreadable: [] },
      });
      const create = pcb.calls.find((c) => c.path === 'PCB_Document.createPanelize')!;
      expect(create.args).toEqual([{ row: 2, column: 3, rowSpacing: 78.74 }]);
      expect(create.timeoutMs).toBe(120_000);
      expect(pcb.calls.slice(1).every((c) => c.params.expectedPcbUuid === PCB_UUID)).toBe(true);
      expect(pcb.paths()).toContain('PCB_Document.commitCommandGroup');
      expect(pcb.deletes()).toEqual([]);
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
    });

    it('stays unverified when the render primitive is not readable', async () => {
      pcb.renderReadable = false;
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(warningsOf(out)).toContain('RENDER_PRIMITIVE_UNCONFIRMED');
      expect(pcb.deletes()).toEqual([]);
    });

    it('stays unverified when the baseline inventory is incomplete', async () => {
      pcb.faults.set('PCB_PrimitiveObject.getAllPrimitiveId', 'unavailable');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: false,
        ownership: { baselineComplete: false, freshCount: 0 },
      });
      expect(warningsOf(out)).toContain('FRESHNESS_UNPROVEN');
    });

    it('rolls back an undefined result through the command group', async () => {
      pcb.faults.set('PCB_Document.createPanelize', 'undefined_after_write');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        verified: false,
        commandGroup: { mechanism: 'command-group', rollbackReason: expect.any(String) },
      });
      expect(errorsOf(out)).toContain('NATIVE_UNDEFINED');
      expect(pcb.paths()).toContain('PCB_Document.rollbackCommandGroup');
      expect([...pcb.primitives.keys()]).toEqual(BASELINE);
      expect(pcb.deletes()).toEqual([]);
    });

    it('reports not_applied for undefined without a group only after an unchanged read-back', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'undefined');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        commandGroup: { mechanism: 'none' },
      });
      expect(pcb.deletes()).toEqual([]);
    });

    it('never deletes unreturned ids after an undefined result without a group', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'undefined_after_write');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.readBack as Json).newPrimitiveIds).toHaveLength(10);
      expect(pcb.deletes()).toEqual([]);
    });

    it('rolls back a malformed result through the command group', async () => {
      pcb.faults.set('PCB_Document.createPanelize', 'malformed');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(errorsOf(out)).toContain('NATIVE_RESULT_INVALID');
      expect(pcb.deletes()).toEqual([]);
    });

    it('compensates a malformed result without a group by deleting only fresh returned ids', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'malformed');
      const out = await run({ ...APPLY, ...CREATE });
      // Real primitives are gone, but an unidentified render primitive may remain: never
      // not_applied, never fully compensated.
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'partial' });
      expect(errorsOf(out)).toContain('RENDER_PRIMITIVE_LEFT');
      expect(pcb.renders.size).toBe(1);
      expect([...pcb.primitives.keys()]).toEqual(BASELINE);
    });

    it('rolls back a non-fresh returned id through the group and never deletes it', async () => {
      pcb.faults.set('PCB_Document.createPanelize', 'stale');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        ownership: { notFresh: ['line-1'] },
      });
      expect(errorsOf(out)).toContain('RETURNED_ID_NOT_FRESH');
      expect(pcb.deletes()).toEqual([]);
      expect(pcb.primitives.has('line-1')).toBe(true);
    });

    it('compensates a non-fresh result without a group, per class, sparing the baseline id', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'stale');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'partial' });
      const deletes = pcb.deletes();
      expect(deletes.map((d) => d.path).sort()).toEqual([
        'PCB_PrimitiveLine.delete',
        'PCB_PrimitivePad.delete',
      ]);
      const deleted = deletes.flatMap((d) => d.ids);
      expect(deleted).not.toContain('line-1');
      expect(deleted).toHaveLength(10);
      expect(deletes.find((d) => d.path === 'PCB_PrimitiveLine.delete')!.ids).toEqual(
        expect.arrayContaining(['pl-1-0', 'pl-1-5']),
      );
      expect([...pcb.primitives.keys()]).toEqual(BASELINE);
      // The render primitive has no deletable class: it is reported as left, never targeted.
      expect(out.compensation).toMatchObject({ refused: ['render-1'], remaining: [] });
      expect(errorsOf(out)).toContain('RENDER_PRIMITIVE_LEFT');
    });

    it('refuses to delete fresh ids whose type is not exposed', async () => {
      pcb.groupSupported = false;
      pcb.typeExposed = false;
      pcb.faults.set('PCB_Document.createPanelize', 'stale');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect((out.compensation as Json).refused).toHaveLength(11);
      expect(pcb.deletes()).toEqual([]);
    });

    it('treats a returned id that does not read back as a failure and compensates', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'ghost');
      const out = await run({ ...APPLY, ...CREATE });
      expect(errorsOf(out)).toContain('READ_BACK_MISSING: returned primitive ghost-1');
      expect(out).toMatchObject({ presence: { absent: ['ghost-1'] } });
      expect([...pcb.primitives.keys()]).toEqual(BASELINE);
      expect(pcb.deletes().flatMap((d) => d.ids)).not.toContain('ghost-1');
    });

    it('reports unknown on a timeout, leaves the group dangling and never compensates', async () => {
      pcb.faults.set('PCB_Document.createPanelize', 'timeout');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.rollback ?? 'not_needed').toBe('not_needed');
      expect(errorsOf(out)).toContain('COMMAND_GROUP_DANGLING');
      expect(getOpenGroup(PCB_UUID)?.state).toBe('dangling');
      expect(countPath('PCB_Document.createPanelize')).toBe(1);
      expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
      expect(pcb.deletes()).toEqual([]);
      // At most one read-back sweep after the timeout.
      const after = pcb.paths().slice(pcb.paths().indexOf('PCB_Document.createPanelize') + 1);
      expect(after.every((p) => p.endsWith('.getAllPrimitiveId'))).toBe(true);
      expect(after.length).toBeLessThanOrEqual(13);
    });

    it('reports unknown on a timeout without a group and never compensates', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'timeout');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'unknown' });
      expect(errorsOf(out)).toContain('BRIDGE_TIMEOUT');
      expect(pcb.deletes()).toEqual([]);
      expect(countPath('PCB_Document.createPanelize')).toBe(1);
    });

    it('rolls back after a native throw and claims not_applied only on an unchanged read-back', async () => {
      pcb.faults.set('PCB_Document.createPanelize', 'throw');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(errorsOf(out)).toContain('COMMAND_GROUP_ROLLED_BACK');
    });

    it('refuses when the focused document is not a PCB', async () => {
      pcb.focused = { uuid: 'sch-1', documentType: 1 };
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(errorsOf(out)).toContain('TARGET_DOCUMENT_MISMATCH');
      expect(pcb.writes()).toEqual([]);
    });

    it('reports not_attempted when the pinned PCB guard refuses the write', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'guard');
      const out = await run({ ...APPLY, ...CREATE, expectedPcbUuid: 'pcb-x' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', targetPcbUuid: 'pcb-x' });
      expect(errorsOf(out)).toContain('TARGET_DOCUMENT_MISMATCH');
      expect(pcb.calls.every((c) => c.params.expectedPcbUuid === 'pcb-x')).toBe(true);
      expect(pcb.deletes()).toEqual([]);
    });

    it('reports a missing native API as not_attempted', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.createPanelize', 'unavailable');
      const out = await run({ ...APPLY, ...CREATE });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(errorsOf(out)).toContain('NATIVE_API_UNAVAILABLE');
    });
  });

  describe('modify', () => {
    let renderId: string;
    const modify = (params: Json) => ({ action: 'modify', renderPrimitiveId: renderId, params });

    beforeEach(async () => {
      await run({ ...APPLY, ...CREATE });
      renderId = 'render-1';
      pcb.calls = [];
    });

    it('previews with the before state and no writes', async () => {
      const out = await run(modify({ borderHeight: 200 }));
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        renderPrimitiveId: renderId,
        params: { borderHeight: 200 },
        plan: [{ path: 'PCB_Document.modifyPanelize', args: [renderId, { borderHeight: 200 }] }],
        readBack: { before: { Row: 2, Column: 3 } },
      });
      expect(warningsOf(out)).toContain('MODIFY_RENDER_ONLY');
      expect(pcb.writes()).toEqual([]);
    });

    it('verifies every requested field that reads back', async () => {
      const out = await run({ ...APPLY, ...modify({ columns: 4, borderHeight: 200 }) });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        comparison: [
          { property: 'column', verdict: 'match' },
          { property: 'borderHeight', verdict: 'match' },
        ],
        readBack: { before: { Column: 3 }, after: { Column: 4, BorderHeight: 200 } },
        commandGroup: { mechanism: 'command-group' },
      });
      const call = pcb.calls.find((c) => c.path === 'PCB_Document.modifyPanelize')!;
      expect(call.args).toEqual([renderId, { column: 4, borderHeight: 200 }]);
    });

    it('reports a true return without readable state as applied but unverified', async () => {
      pcb.renderReadable = false;
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: false,
        comparison: [{ property: 'column', verdict: 'unverifiable' }],
      });
      expect(warningsOf(out)).toContain('APPLIED_UNVERIFIED');
      expect(warningsOf(out)).toContain('RENDER_STATE_UNREADABLE');
    });

    it('reports false with an unchanged readable state as not_applied', async () => {
      pcb.faults.set('PCB_Document.modifyPanelize', 'false');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
      expect(errorsOf(out)).toContain('NATIVE_FALSE');
    });

    it('reports false without readable state as unknown', async () => {
      pcb.renderReadable = false;
      pcb.faults.set('PCB_Document.modifyPanelize', 'false');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('rolls back false with a changed state through the group', async () => {
      pcb.faults.set('PCB_Document.modifyPanelize', 'false_changed');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(errorsOf(out)).toContain('NATIVE_FALSE_STATE_CHANGED');
      expect(pcb.renders.get(renderId)?.Column).toBe(3);
    });

    it('rolls a read-back mismatch back through the group', async () => {
      pcb.faults.set('PCB_Document.modifyPanelize', 'noop');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        comparison: [{ property: 'column', verdict: 'mismatch' }],
      });
      expect(pcb.paths()).toContain('PCB_Document.rollbackCommandGroup');
    });

    it('reports a mismatch without a group as unknown and not restored', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_Document.modifyPanelize', 'noop');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(errorsOf(out)).toContain('NOT_RESTORED');
    });

    it('reports unknown on a timeout with one read-back and a dangling group', async () => {
      pcb.faults.set('PCB_Document.modifyPanelize', 'timeout');
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(getOpenGroup(PCB_UUID)?.state).toBe('dangling');
      const after = pcb.paths().slice(pcb.paths().indexOf('PCB_Document.modifyPanelize') + 1);
      expect(after).toEqual(['PCB_Primitive.getPrimitiveByPrimitiveId']);
      expect(countPath('PCB_Document.modifyPanelize')).toBe(1);
    });

    it('refuses when the focused document is not a PCB', async () => {
      pcb.focused = { uuid: 'sch-1', documentType: 1 };
      const out = await run({ ...APPLY, ...modify({ columns: 4 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(pcb.writes()).toEqual([]);
    });
  });
});
