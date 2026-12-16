import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolRegistry,
  handleRegisteredToolCall,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import { registerPcbEditTools } from '../../../src/tools/L1_pcb_edit.js';
import { registerPcbCommandGroupTools } from '../../../src/tools/L1_pcb_command_group.js';
import {
  getOpenGroup,
  markDangling,
  recordBegin,
  resetPcbCommandGroupsForTests,
  runInPcbCommandGroup,
} from '../../../src/tools/pcb-command-group.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { FakePcb, PCB_UUID, contextFor, type Json } from './pcb-edit-fake.js';

const APPLY = { mode: 'apply', confirmWrite: true };

describe('PCB edit tools', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    const result = await tool.handler(ctx, tool.inputSchema.parse(input));
    // Every result must satisfy the declared output contract.
    expect(tool.outputSchema.safeParse(result).error).toBeUndefined();
    return result as Json;
  }

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbEditTools(registry);
    registerPcbCommandGroupTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  afterEach(() => resetPcbCommandGroupsForTests());

  describe('registration', () => {
    it('registers the stream C tools with guarded write metadata', () => {
      const expected: Record<string, { risk: string; destructive: boolean }> = {
        easyeda_pcb_modify_primitive: { risk: 'medium', destructive: false },
        easyeda_pcb_delete_primitives: { risk: 'high', destructive: true },
        easyeda_pcb_add_pad: { risk: 'medium', destructive: false },
        easyeda_pcb_add_fill: { risk: 'medium', destructive: false },
        easyeda_pcb_manage_pad_pair_group: { risk: 'medium', destructive: true },
        easyeda_pcb_import_netlist: { risk: 'high', destructive: true },
        easyeda_pcb_command_group: { risk: 'high', destructive: true },
      };
      for (const [name, meta] of Object.entries(expected)) {
        const tool = registry.get(name);
        expect(tool, name).toBeDefined();
        expect(tool?.profile).toBe('full');
        expect(tool?.risk).toBe(meta.risk);
        expect(tool?.confirmWrite).toBe(true);
        expect(tool?.confirmationPolicy).toBe('apply-mode');
        expect(tool?.sideEffect).toBe('design-mutation');
        expect(tool?.group).toBe('pcb-write');
        expect(tool?.version).toBe('1.0.0');
        expect(tool?.annotations.destructiveHint).toBe(meta.destructive);
        expect(tool?.description.length).toBeLessThanOrEqual(320);
        expect(tool?.description).not.toMatch(/live[- ]verified|verified live/i);
        expect((tool?.inputSchema as unknown as { shape: Json }).shape).toHaveProperty(
          'expectedPcbUuid',
        );
      }
    });

    it('classifies easyeda_pcb_command_group as remote destructive (rollback/undo discard edits)', () => {
      const tool = registry.get('easyeda_pcb_command_group')!;
      expect(tool.risk).toBe('high');
      expect(tool.annotations.destructiveHint).toBe(true);
      expect(tool.group).not.toBe('export');
      expect(tool.sideEffect).not.toBe('artifact-write');
      expect(remoteRiskForTool(tool)).toBe('destructive');
    });

    it('gates apply on confirmWrite through the registry and lets preview run', async () => {
      const tool = registry.get('easyeda_pcb_modify_primitive')!;
      const input = {
        mode: 'apply',
        primitive: { kind: 'line', primitiveId: 'line-1', properties: { lineWidth: 12 } },
      };
      const refused = await handleRegisteredToolCall(tool, ctx, input, undefined);
      expect(JSON.stringify(refused)).toContain('CONFIRM_WRITE_REQUIRED');
      expect(pcb.calls).toHaveLength(0);
      const preview = await handleRegisteredToolCall(
        tool,
        ctx,
        { ...input, mode: 'preview' },
        undefined,
      );
      expect(preview.structuredContent).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
      });
      expect(pcb.writes()).toEqual([]);
    });
  });

  describe('easyeda_pcb_modify_primitive', () => {
    const name = 'easyeda_pcb_modify_primitive';
    const lineEdit = (properties: Json) => ({
      primitive: { kind: 'line', primitiveId: 'line-1', properties },
    });

    it('rejects component geometry and empty property sets at the schema', () => {
      const schema = registry.get(name)!.inputSchema;
      expect(
        schema.safeParse({
          primitive: { kind: 'component', primitiveId: 'c', properties: { x: 1 } },
        }).success,
      ).toBe(false);
      expect(schema.safeParse(lineEdit({})).success).toBe(false);
      expect(
        schema.safeParse({
          primitive: { kind: 'component', primitiveId: 'c', properties: { designator: 'R9' } },
        }).success,
      ).toBe(true);
    });

    it('previews without writing and pins the focused PCB', async () => {
      const out = await run(name, lineEdit({ lineWidth: 12 }));
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        targetPcbUuid: PCB_UUID,
        plan: [{ path: 'PCB_PrimitiveLine.modify', args: ['line-1', { lineWidth: 12 }] }],
        readBack: { before: { PrimitiveId: 'line-1', LineWidth: 10 } },
      });
      expect(pcb.writes()).toEqual([]);
    });

    it('applies inside a command group, passes the pinned uuid on every call and verifies', async () => {
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12, startX: 5 }) });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        commandGroup: { mechanism: 'command-group', groupId: 'g1' },
        readBack: { after: { LineWidth: 12, StartX: 5 } },
      });
      expect(pcb.paths()).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
        'PCB_PrimitiveLine.get',
        'PCB_Document.beginCommandGroup',
        'PCB_PrimitiveLine.modify',
        'PCB_PrimitiveLine.get',
        'PCB_Document.commitCommandGroup',
      ]);
      for (const call of pcb.calls.slice(1)) expect(call.params.expectedPcbUuid).toBe(PCB_UUID);
      expect(getOpenGroup(PCB_UUID)).toBeUndefined();
    });

    it('uses a caller expectedPcbUuid without reading the focused document', async () => {
      await run(name, { ...lineEdit({ lineWidth: 12 }), expectedPcbUuid: 'pcb-x' });
      expect(pcb.paths()[0]).toBe('PCB_PrimitiveLine.get');
      expect(pcb.calls.every((c) => c.params.expectedPcbUuid === 'pcb-x')).toBe(true);
    });

    it('refuses when the focused document is not a PCB', async () => {
      pcb.focused = { uuid: 'sch-1', documentType: 1 };
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('TARGET_DOCUMENT_MISMATCH');
      expect(pcb.writes()).toEqual([]);
    });

    it('rolls a read-back mismatch back through the command group', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'distort');
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        verified: false,
      });
      expect((out.errors as string[])[0]).toContain('READ_BACK_MISMATCH');
      expect(pcb.paths()).toContain('PCB_Document.rollbackCommandGroup');
      expect(pcb.state('PCB_PrimitiveLine', 'line-1')?.LineWidth).toBe(10);
    });

    it('restores the snapshot when command groups are unavailable', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitiveLine.modify', 'distort');
      pcb.distort = (state) => {
        if (state.LineWidth === 12) state.LineWidth = 13;
      };
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        commandGroup: { mechanism: 'none' },
      });
      const modifies = pcb.calls.filter((c) => c.path === 'PCB_PrimitiveLine.modify');
      expect(modifies.map((c) => c.args[1])).toEqual([{ lineWidth: 12 }, { lineWidth: 10 }]);
      expect(pcb.state('PCB_PrimitiveLine', 'line-1')?.LineWidth).toBe(10);
    });

    it('reports not_applied only when native undefined leaves the state unchanged', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'undefined');
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
      expect((out.errors as string[])[0]).toContain('NATIVE_UNDEFINED');
    });

    it('leaves the group dangling when an unacknowledged modify changed the state', async () => {
      // Native returns no acknowledgement, yet the read-back shows the requested values.
      const fake = pcb as unknown as {
        modify: (cls: string, args: unknown[], fault: unknown) => unknown;
      };
      const modify = fake.modify.bind(pcb);
      fake.modify = (cls, args) => {
        modify(cls, args, undefined);
        return null;
      };
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(pcb.paths()).not.toContain('PCB_Document.commitCommandGroup');
      expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'internal', state: 'dangling' });
      expect((out.errors as string[]).join(' ')).toContain('COMMAND_GROUP_DANGLING');
    });

    it('leaves a timed-out group dangling, reads back once and never rolls back', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'timeout');
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('COMMAND_GROUP_DANGLING');
      expect(pcb.paths()).not.toContain('PCB_Document.rollbackCommandGroup');
      expect(pcb.paths().filter((p) => p === 'PCB_PrimitiveLine.modify')).toHaveLength(1);
      expect(pcb.paths().filter((p) => p === 'PCB_PrimitiveLine.get')).toHaveLength(2);
      expect(getOpenGroup(PCB_UUID)?.state).toBe('dangling');

      const next = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 14 }) });
      expect(next).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((next.errors as string[])[0]).toContain('COMMAND_GROUP_DANGLING');
    });

    it('treats a missing modify method as not attempted', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'unavailable');
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('rolls back after a native throw and reports not_applied from the read-back', async () => {
      pcb.faults.set('PCB_PrimitiveLine.modify', 'throw');
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect((out.errors as string[])[0]).toContain('COMMAND_GROUP_ROLLED_BACK');
    });

    it('refuses an unknown primitive id before any write', async () => {
      const out = await run(name, {
        ...APPLY,
        primitive: { kind: 'line', primitiveId: 'nope', properties: { lineWidth: 12 } },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('PRIMITIVE_NOT_FOUND');
      expect(pcb.writes()).toEqual([]);
    });

    it('marks a normalised polygon as unverified instead of rolling it back', async () => {
      pcb.faults.set('PCB_PrimitiveRegion.modify', 'distort');
      pcb.distort = (state) => {
        state.ComplexPolygon = { polygon: [0, 0, 'L', 20, 0, 20, 20, 0, 20] };
      };
      const out = await run(name, {
        ...APPLY,
        primitive: {
          kind: 'region',
          primitiveId: 'region-1',
          properties: { complexPolygon: ['R', 0, 0, 20, 20, 0, 0], ruleType: [7, 5] },
        },
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect((out.warnings as string[])[0]).toContain('UNVERIFIED_PROPERTY: complexPolygon');
      const modify = pcb.calls.find((c) => c.path === 'PCB_PrimitiveRegion.modify');
      expect(modify?.args[1]).toEqual({
        complexPolygon: { $polygon: ['R', 0, 0, 20, 20, 0, 0] },
        ruleType: [7, 5],
      });
    });

    it('modifies component identity fields', async () => {
      const out = await run(name, {
        ...APPLY,
        primitive: {
          kind: 'component',
          primitiveId: 'comp-1',
          properties: { designator: 'R7', manufacturer: 'ACME' },
        },
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(pcb.state('PCB_PrimitiveComponent', 'comp-1')).toMatchObject({
        Designator: 'R7',
        X: 100,
      });
    });

    it('marks the joined group dangling when its restore times out', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'batch' });
      pcb.faults.set('PCB_PrimitiveLine.modify', 'distort');
      pcb.distort = (state) => {
        state.LineWidth = 13;
        pcb.faults.set('PCB_PrimitiveLine.modify', 'timeout');
      };
      await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', state: 'dangling' });
    });

    it('never marks a later group dangling from a stale restore timeout', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'batch' });
      pcb.faults.set('PCB_PrimitiveLine.modify', 'distort');
      pcb.distort = (state) => {
        state.LineWidth = 13;
        pcb.faults.set('PCB_PrimitiveLine.modify', 'timeout');
        recordBegin(PCB_UUID, 'g2', 'later');
      };
      await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g2', state: 'open' });
    });

    it('joins a user-opened group without begin or commit', async () => {
      await run('easyeda_pcb_command_group', { ...APPLY, action: 'begin', name: 'batch' });
      const out = await run(name, { ...APPLY, ...lineEdit({ lineWidth: 12 }) });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        commandGroup: { mechanism: 'external-group', groupId: 'g1' },
      });
      expect(pcb.paths().filter((p) => p.includes('CommandGroup'))).toEqual([
        'PCB_Document.beginCommandGroup',
      ]);
    });
  });

  describe('easyeda_pcb_delete_primitives', () => {
    const name = 'easyeda_pcb_delete_primitives';
    const del = (ids: string[], expectedCount = ids.length) => ({
      kind: 'line',
      primitiveIds: ids,
      expectedCount,
    });

    it('rejects components and count mismatches before any bridge call', async () => {
      expect(
        registry.get(name)!.inputSchema.safeParse({ ...del(['c']), kind: 'component' }).success,
      ).toBe(false);
      const out = await run(name, { ...APPLY, ...del(['line-1'], 2) });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('EXPECTED_COUNT_MISMATCH');
      expect(pcb.calls).toHaveLength(0);
    });

    it('previews the resolved primitives and refuses unlisted ids', async () => {
      const preview = await run(name, del(['line-1', 'line-2']));
      expect(preview).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        readBack: {
          resolved: [{ primitiveId: 'line-1', layer: 1, net: 'GND' }, { primitiveId: 'line-2' }],
        },
      });
      const missing = await run(name, { ...APPLY, ...del(['line-1', 'ghost']) });
      expect(missing).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((missing.errors as string[])[0]).toContain('PRIMITIVE_NOT_FOUND: ghost');
      expect(pcb.writes()).toEqual([]);
    });

    it('deletes, re-reads every id and verifies', async () => {
      const out = await run(name, { ...APPLY, ...del(['line-1', 'line-2']) });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        deletion: { 'line-1': 'deleted', 'line-2': 'deleted' },
      });
      const deleteCall = pcb.calls.find((c) => c.path === 'PCB_PrimitiveLine.delete');
      expect(deleteCall?.args).toEqual([['line-1', 'line-2']]);
      expect(deleteCall?.params.expectedPcbUuid).toBe(PCB_UUID);
    });

    it('never reports deletion from an inconsistent inventory', async () => {
      pcb.emptyInventoryAfterDelete = true;
      const out = await run(name, { ...APPLY, ...del(['line-1']) });
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        verified: false,
        deletion: { 'line-1': 'unreadable' },
      });
      expect((out.errors as string[]).join(' ')).toContain('READ_BACK_UNPROVEN');
    });

    it('reports not_applied when native false leaves every id present', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'false');
      const out = await run(name, { ...APPLY, ...del(['line-1']) });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', deletion: { 'line-1': 'present' } });
    });

    it('treats a document-guard refusal of the delete as not attempted', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'guard');
      const out = await run(name, { ...APPLY, ...del(['line-1']) });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('TARGET_DOCUMENT_MISMATCH');
    });

    it('reports unknown after a timeout even when ids remain', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'timeout');
      const out = await run(name, { ...APPLY, ...del(['line-1']) });
      expect(out).toMatchObject({ writeOutcome: 'unknown' });
      expect(pcb.paths().filter((p) => p === 'PCB_PrimitiveLine.delete')).toHaveLength(1);
    });

    it('reads back exactly one inventory call after a delete timeout (F8)', async () => {
      pcb.faults.set('PCB_PrimitiveLine.delete', 'timeout');
      await run(name, { ...APPLY, ...del(['line-1']) });
      const paths = pcb.paths();
      const afterWrite = paths.slice(paths.indexOf('PCB_PrimitiveLine.delete') + 1);
      expect(afterWrite).toEqual(['PCB_PrimitiveLine.getAllPrimitiveId']);
    });
  });

  describe('easyeda_pcb_add_pad', () => {
    const name = 'easyeda_pcb_add_pad';

    it('requires a hole exactly for multi-layer pads', () => {
      const schema = registry.get(name)!.inputSchema;
      const base = {
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'ellipse', width: 60, height: 60 },
      };
      expect(schema.safeParse({ ...base, layer: 'multi' }).success).toBe(false);
      expect(
        schema.safeParse({ ...base, layer: 'top', hole: { type: 'round', diameter: 30 } }).success,
      ).toBe(false);
      expect(schema.safeParse({ ...base, layer: 'top' }).success).toBe(true);
    });

    it('creates an NPTH slot with the native argument order and verifies it', async () => {
      const out = await run(name, {
        ...APPLY,
        layer: 'multi',
        padNumber: 'H1',
        x: 500,
        y: 600,
        shape: { type: 'oval', width: 40, height: 100 },
        hole: { type: 'slot', width: 30, length: 90 },
        plated: false,
      });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 'pad-100',
      });
      const create = pcb.calls.find((c) => c.path === 'PCB_PrimitivePad.create');
      expect(create?.args).toEqual([
        12,
        'H1',
        500,
        600,
        0,
        ['OVAL', 40, 100],
        '',
        ['SLOT', 30, 90],
        0,
        0,
        0,
        false,
        0,
      ]);
    });

    it('passes the RECT corner as a ratio for SMD pads', async () => {
      await run(name, {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'rect', width: 60, height: 40, cornerRatio: 50 },
      });
      const create = pcb.calls.find((c) => c.path === 'PCB_PrimitivePad.create');
      expect(create?.args.slice(5, 8)).toEqual([['RECT', 60, 40, 50], '', null]);
      expect(create?.args[11]).toBe(false);
    });

    it('rolls back a mismatching pad through the command group', async () => {
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      const out = await run(name, {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'ellipse', width: 60, height: 60 },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect([...pcb.store.get('PCB_PrimitivePad')!.keys()]).toEqual([]);
    });

    it('deletes a mismatching pad when command groups are unavailable', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      const out = await run(name, {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'ellipse', width: 60, height: 60 },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(pcb.calls.find((c) => c.path === 'PCB_PrimitivePad.delete')?.args).toEqual([
        ['pad-100'],
      ]);
    });

    it('reports not_applied when create returns nothing and no id appears', async () => {
      pcb.faults.set('PCB_PrimitivePad.create', 'noop');
      const out = await run(name, {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'ellipse', width: 60, height: 60 },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied' });
    });

    it('rolls back an unidentified create when native returns no id', async () => {
      pcb.faults.set('PCB_PrimitivePad.create', 'undefined');
      const out = await run(name, {
        ...APPLY,
        layer: 'top',
        padNumber: '1',
        x: 0,
        y: 0,
        shape: { type: 'ellipse', width: 60, height: 60 },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect((out.errors as string[])[0]).toContain('NATIVE_UNDEFINED');
    });
  });

  describe('create ownership and baseline equality (R3 #3, #15)', () => {
    const name = 'easyeda_pcb_add_pad';
    const pad = {
      ...APPLY,
      layer: 'top',
      padNumber: '1',
      x: 0,
      y: 0,
      shape: { type: 'ellipse', width: 60, height: 60 },
    };
    const oldPad = { PrimitiveId: 'old', Layer: 2, PadNumber: '9', X: 900, Y: 900 };

    it('never deletes a pre-existing id returned by create', async () => {
      pcb.groupSupported = false;
      pcb.put('PCB_PrimitivePad', oldPad);
      pcb.createReturnsExisting = 'old';
      const out = await run(name, pad);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.rollback).toBeUndefined();
      expect((out.errors as string[]).join(' ')).toContain('RETURNED_ID_NOT_FRESH');
      expect(pcb.paths()).not.toContain('PCB_PrimitivePad.delete');
      expect(pcb.state('PCB_PrimitivePad', 'old')).toBeDefined();
    });

    it('does not report not_applied when no id appeared but a baseline id vanished', async () => {
      pcb.faults.set('PCB_PrimitivePad.create', 'noop');
      pcb.put('PCB_PrimitivePad', oldPad);
      pcb.onCreate = () => pcb.store.get('PCB_PrimitivePad')!.delete('old');
      const out = await run(name, pad);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).join(' ')).toContain('BASELINE_CHANGED');
      // An unknown create never commits its internal group: it is left dangling.
      expect(pcb.paths()).not.toContain('PCB_Document.commitCommandGroup');
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'internal', state: 'dangling' });
      expect((out.errors as string[]).join(' ')).toContain('COMMAND_GROUP_DANGLING');
    });

    it('does not claim compensation when a baseline id vanished during the create', async () => {
      pcb.groupSupported = false;
      pcb.faults.set('PCB_PrimitivePad.create', 'distort');
      pcb.put('PCB_PrimitivePad', oldPad);
      pcb.onCreate = () => pcb.store.get('PCB_PrimitivePad')!.delete('old');
      const out = await run(name, pad);
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect(pcb.calls.find((c) => c.path === 'PCB_PrimitivePad.delete')?.args).toEqual([
        ['pad-100'],
      ]);
    });
  });

  describe('dimension coordinate validation (R3 #19)', () => {
    const name = 'easyeda_pcb_modify_primitive';
    const dimEdit = (properties: Json) => ({
      ...APPLY,
      primitive: { kind: 'dimension', primitiveId: 'dim-1', properties },
    });

    beforeEach(() => {
      pcb.put('PCB_PrimitiveDimension', {
        PrimitiveId: 'dim-1',
        DimensionType: 'Radius Dimension',
        CoordinateSet: [0, 0, 10, 10, 20, 20],
        Layer: 13,
      });
    });

    it('rejects a coordinate count that does not fit the requested type at the schema', () => {
      const schema = registry.get(name)!.inputSchema;
      const eight = [0, 0, 1, 1, 2, 2, 3, 3];
      const six = [0, 0, 1, 1, 2, 2];
      const parse = (properties: Json) => schema.safeParse(dimEdit(properties)).success;
      expect(parse({ dimensionType: 'Length Dimension', coordinateSet: six })).toBe(false);
      expect(parse({ dimensionType: 'Radius Dimension', coordinateSet: eight })).toBe(false);
      expect(parse({ dimensionType: 'Length Dimension', coordinateSet: eight })).toBe(true);
      expect(parse({ dimensionType: 'Protractor Dimension', coordinateSet: six })).toBe(true);
    });

    it('checks an omitted type against the existing primitive before any write', async () => {
      const out = await run(name, dimEdit({ coordinateSet: [0, 0, 1, 1, 2, 2, 3, 3] }));
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^DIMENSION_COORDINATES_INVALID/);
      expect(pcb.writes()).toEqual([]);
    });

    it('checks a type change against the existing coordinate set', async () => {
      const out = await run(name, dimEdit({ dimensionType: 'Length Dimension' }));
      expect((out.errors as string[])[0]).toMatch(/^DIMENSION_COORDINATES_INVALID/);
      expect(pcb.writes()).toEqual([]);
      const ok = await run(name, dimEdit({ coordinateSet: [1, 1, 2, 2, 3, 3] }));
      expect(ok).toMatchObject({ writeOutcome: 'applied', verified: true });
    });
  });

  describe('easyeda_pcb_add_fill', () => {
    it('creates a solid fill with a tagged polygon and fillMode 0', async () => {
      const out = await run('easyeda_pcb_add_fill', {
        ...APPLY,
        layer: 1,
        polygon: ['R', 0, 0, 500, 300, 0, 0],
        net: 'GND',
        lineWidth: 8,
      });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 'fill-100',
      });
      expect(pcb.calls.find((c) => c.path === 'PCB_PrimitiveFill.create')?.args).toEqual([
        1,
        { $polygon: ['R', 0, 0, 500, 300, 0, 0] },
        'GND',
        0,
        8,
      ]);
    });

    it('rejects a nested multi-contour polygon at the schema (IPCB_Polygon only, F7)', () => {
      const schema = registry.get('easyeda_pcb_add_fill')!.inputSchema;
      const nested = [
        ['R', 0, 0, 10, 10, 0, 0],
        ['R', 2, -2, 2, 2, 0, 0],
      ];
      expect(schema.safeParse({ layer: 1, polygon: nested }).success).toBe(false);
    });

    it('rejects a non-fill layer at the schema', () => {
      const schema = registry.get('easyeda_pcb_add_fill')!.inputSchema;
      expect(schema.safeParse({ layer: 11, polygon: ['R', 0, 0, 1, 1, 0, 0] }).success).toBe(false);
    });
  });

  describe('easyeda_pcb_manage_pad_pair_group', () => {
    const name = 'easyeda_pcb_manage_pad_pair_group';

    it('creates a group and verifies it by read-back', async () => {
      const out = await run(name, {
        ...APPLY,
        action: 'create',
        name: 'usb',
        pairs: [['R1:1', 'e0']],
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(pcb.calls.find((c) => c.path === 'PCB_Drc.createPadPairGroup')?.args).toEqual([
        'usb',
        [['R1:1', 'e0']],
      ]);
    });

    it('refuses an existing name in preflight', async () => {
      pcb.padPairGroups = [{ name: 'usb', padPairs: [] }];
      const out = await run(name, { ...APPLY, action: 'create', name: 'usb' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(pcb.writes()).toEqual([]);
    });

    it('stays unverified without the native getter', async () => {
      pcb.padPairGroups = 'unavailable';
      const out = await run(name, { ...APPLY, action: 'create', name: 'usb' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(out.warnings).toEqual([expect.stringContaining('NO_GETTER')]);
    });

    it('reports not_applied when native false leaves groups unchanged', async () => {
      pcb.padPairGroups = [{ name: 'usb', padPairs: [] }];
      pcb.faults.set('PCB_Drc.modifyPadPairGroupName', 'false');
      const out = await run(name, { ...APPLY, action: 'rename', name: 'usb', newName: 'usb2' });
      expect(out).toMatchObject({ writeOutcome: 'not_applied' });
    });
  });

  describe('easyeda_pcb_import_netlist', () => {
    const name = 'easyeda_pcb_import_netlist';
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-edit-'));
      ctx = contextFor(pcb, { artifactDir: dir });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('refuses a netlist larger than the bridge frame budget', async () => {
      ctx = contextFor(pcb, { artifactDir: dir, BRIDGE_MAX_PAYLOAD_SIZE: 9 * 1024 });
      const out = await run(name, { ...APPLY, netlist: 'x'.repeat(2000) });
      expect((out.errors as string[])[0]).toContain('NETLIST_TOO_LARGE');
      expect(pcb.calls).toHaveLength(0);
    });

    it('previews without a backup file or write', async () => {
      const out = await run(name, { netlist: 'GND: R1.1\n' });
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        readBack: { beforeNetCount: 2 },
      });
      expect(fs.existsSync(path.join(dir, 'netlist-backups'))).toBe(false);
      expect(pcb.writes()).toEqual([]);
    });

    it('backs up the current netlist, imports and verifies the net names', async () => {
      const out = await run(name, {
        ...APPLY,
        netlist: 'GND: R1.1\nSIG: R1.2\n',
        expectedNetNames: ['GND', 'SIG'],
      });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        readBack: { netDiff: { added: ['SIG'], removed: ['VCC'] } },
      });
      const backup = out.backup as { filePath: string; sha256: string };
      const saved = fs.readFileSync(backup.filePath, 'utf8');
      expect(saved).toBe('NETLIST v1\nGND: R1.1\n');
      expect(backup.sha256).toBe(createHash('sha256').update(saved).digest('hex'));
      expect(pcb.calls.find((c) => c.path === 'PCB_Net.setNetlist')?.args[0]).toBe('EasyEDA');
    });

    it('refuses to import when the backup folder links outside ARTIFACT_DIR', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-edit-outside-'));
      try {
        fs.symlinkSync(outside, path.join(dir, 'netlist-backups'), 'junction');
        const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
        expect(out.writeOutcome).toBe('not_attempted');
        expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED/);
        expect(fs.readdirSync(outside)).toEqual([]);
        expect(pcb.writes()).toEqual([]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('never writes the backup through a folder swapped for a junction mid-write (R3 #14)', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-edit-race-'));
      const realpath = fs.realpathSync;
      let swapped = false;
      const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, o?: never) => {
        const resolved = realpath(p, o);
        if (!swapped && String(p).endsWith('netlist-backups')) {
          swapped = true;
          fs.renameSync(String(p), `${String(p)}-moved`);
          fs.symlinkSync(outside, String(p), 'junction');
        }
        return resolved;
      }) as typeof fs.realpathSync);
      try {
        const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
        expect(swapped).toBe(true);
        expect(out.writeOutcome).toBe('not_attempted');
        expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED/);
        expect(fs.readdirSync(outside)).toEqual([]);
        expect(pcb.writes()).toEqual([]);
      } finally {
        spy.mockRestore();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('falls back to an inline backup on a remote relay backend', async () => {
      ctx = contextFor(pcb, { artifactDir: dir, MCP_BRIDGE_BACKEND: 'remote_relay' });
      const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\nSIG: R1.2\n' });
      expect(out.writeOutcome).toBe('applied');
      const backup = out.backup as Json;
      expect(backup.content).toBe('NETLIST v1\nGND: R1.1\n');
      expect(backup.filePath).toBeUndefined();
      expect(backup.sha256).toBe(
        createHash('sha256').update('NETLIST v1\nGND: R1.1\n').digest('hex'),
      );
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it('refuses on a remote relay when the netlist exceeds the inline backup bound', async () => {
      ctx = contextFor(pcb, { artifactDir: dir, MCP_BRIDGE_BACKEND: 'remote_relay' });
      pcb.netlist = `GND: ${'x'.repeat(256 * 1024)}\n`;
      const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED: BACKUP_UNAVAILABLE/);
      expect(out.backup).toBeUndefined();
      expect(pcb.writes()).toEqual([]);
    });

    it('reports a net-name mismatch against expectedNetNames as unverified', async () => {
      const out = await run(name, {
        ...APPLY,
        netlist: 'GND: R1.1\n',
        expectedNetNames: ['GND', 'VCC'],
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect((out.errors as string[])[0]).toContain('READ_BACK_MISMATCH');
    });

    it('reports not_applied when native false leaves the netlist unchanged', async () => {
      pcb.faults.set('PCB_Net.setNetlist', 'false');
      const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
      expect(out).toMatchObject({ writeOutcome: 'not_applied' });
    });

    it('reports unknown after a timeout', async () => {
      pcb.faults.set('PCB_Net.setNetlist', 'timeout');
      const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
      expect(out).toMatchObject({ writeOutcome: 'unknown' });
    });

    it('reads back exactly one call after a setNetlist timeout (F8)', async () => {
      pcb.faults.set('PCB_Net.setNetlist', 'timeout');
      const out = await run(name, { ...APPLY, netlist: 'GND: R1.1\n' });
      const paths = pcb.paths();
      const afterWrite = paths.slice(paths.indexOf('PCB_Net.setNetlist') + 1);
      expect(afterWrite).toEqual(['PCB_Net.getAllNetsName']);
      expect(out.readBack).toMatchObject({ afterNetCount: expect.any(Number) });
    });
  });

  describe('easyeda_pcb_command_group', () => {
    const name = 'easyeda_pcb_command_group';

    it('reports status without native writes', async () => {
      const out = await run(name, { action: 'status' });
      expect(out).toMatchObject({
        action: 'status',
        writeOutcome: 'not_attempted',
        trackedGroup: null,
      });
      expect(pcb.writes()).toEqual([]);
    });

    it('previews begin without calling it', async () => {
      const out = await run(name, { action: 'begin', name: 'batch' });
      expect(out).toMatchObject({
        mode: 'preview',
        plan: [{ path: 'PCB_Document.beginCommandGroup', args: ['batch'] }],
      });
      expect(pcb.writes()).toEqual([]);
    });

    it('begins, refuses a second begin, then commits', async () => {
      const begun = await run(name, { ...APPLY, action: 'begin', name: 'batch' });
      expect(begun).toMatchObject({
        writeOutcome: 'applied',
        readBack: { groupId: 'g1' },
        trackedGroup: { groupId: 'g1', owner: 'external' },
      });
      const again = await run(name, { ...APPLY, action: 'begin' });
      expect((again.errors as string[])[0]).toContain('COMMAND_GROUP_OPEN');
      const committed = await run(name, { ...APPLY, action: 'commit' });
      expect(committed).toMatchObject({ writeOutcome: 'applied', trackedGroup: null });
      expect(pcb.calls.find((c) => c.path === 'PCB_Document.commitCommandGroup')?.args).toEqual([
        'g1',
      ]);
    });

    it('marks a group dangling when rollback returns false, and forget clears only server memory', async () => {
      await run(name, { ...APPLY, action: 'begin' });
      pcb.openGroup = undefined;
      const rolled = await run(name, { ...APPLY, action: 'rollback' });
      expect(rolled).toMatchObject({
        writeOutcome: 'unknown',
        trackedGroup: { state: 'dangling' },
      });
      const callsBefore = pcb.calls.length;
      const forgot = await run(name, { ...APPLY, action: 'forget' });
      expect(forgot).toMatchObject({
        writeOutcome: 'not_attempted',
        serverRecordCleared: true,
        trackedGroup: null,
      });
      expect((forgot.warnings as string[])[0]).toContain('no EasyEDA call was made');
      expect(pcb.calls.slice(callsBefore).map((c) => c.path)).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
      ]);
    });

    it('marks a timed-out begin dangling without a group id', async () => {
      pcb.faults.set('PCB_Document.beginCommandGroup', 'timeout');
      const out = await run(name, { ...APPLY, action: 'begin' });
      expect(out).toMatchObject({ writeOutcome: 'unknown', trackedGroup: { state: 'dangling' } });
      const commit = await run(name, { ...APPLY, action: 'commit' });
      expect((commit.errors as string[])[0]).toContain('NO_GROUP_ID');
    });

    it('reports a missing native API as not attempted', async () => {
      pcb.groupSupported = false;
      const out = await run(name, { ...APPLY, action: 'undo_last' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('undoes the last group and refuses undo while a group is tracked', async () => {
      const undone = await run(name, { ...APPLY, action: 'undo_last' });
      expect(undone).toMatchObject({ writeOutcome: 'applied', verified: false });
      markDangling(PCB_UUID, 'test');
      const refused = await run(name, { ...APPLY, action: 'redo_last' });
      expect((refused.errors as string[])[0]).toContain('COMMAND_GROUP_DANGLING');
    });

    it('reserves synchronously so concurrent begins issue one native begin (R2 F7)', async () => {
      const [a, b] = await Promise.all([
        run(name, { ...APPLY, action: 'begin', name: 'a' }),
        run(name, { ...APPLY, action: 'begin', name: 'b' }),
      ]);
      const begins = pcb.calls.filter((c) => c.path === 'PCB_Document.beginCommandGroup');
      expect(begins).toHaveLength(1);
      const outcomes = [a.writeOutcome, b.writeOutcome].sort();
      expect(outcomes).toEqual(['applied', 'not_attempted']);
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ groupId: 'g1', owner: 'external' });
    });

    it('refuses an internal grouped writer while an explicit begin is in flight', async () => {
      const begin = run(name, { ...APPLY, action: 'begin', name: 'explicit' });
      // Let the tool pass its pin reads and issue the native begin.
      for (let i = 0; i < 50 && !pcb.calls.some((c) => c.path.endsWith('beginCommandGroup')); i++)
        await Promise.resolve();
      expect(getOpenGroup(PCB_UUID)).toMatchObject({ owner: 'external', state: 'open' });
      const internal = runInPcbCommandGroup(ctx, 'writer', { pcbUuid: PCB_UUID }, async () => 1);
      await expect(internal).rejects.toMatchObject({ code: 'COMMAND_GROUP_BUSY' });
      await expect(begin).resolves.toMatchObject({ writeOutcome: 'applied' });
      expect(pcb.calls.filter((c) => c.path.endsWith('beginCommandGroup'))).toHaveLength(1);
    });

    it('releases the reservation when begin was not sent', async () => {
      pcb.faults.set('PCB_Document.beginCommandGroup', 'not_connected');
      const out = await run(name, { ...APPLY, action: 'begin' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', trackedGroup: null });
    });

    it('requires confirmWrite for apply', async () => {
      const out = await run(name, { mode: 'apply', action: 'commit', groupId: 'g9' });
      expect((out.errors as string[])[0]).toContain('CONFIRM_WRITE_REQUIRED');
      expect(pcb.calls).toHaveLength(0);
    });
  });
});
