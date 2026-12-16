import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { circuitSettle, registerPlaceCbbTools } from '../../../src/tools/L1_place_cbb.js';
import {
  markDangling,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import { ToolRegistry, getRequiredToolScopes } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;
type Call = { method: string; path?: string; args: unknown[]; params: Json; timeoutMs?: number };
type Handler = (args: unknown[], params: Json) => unknown;

const timeoutError = () =>
  Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

const CBB_ITEM = {
  uuid: 'cbb-1',
  libraryUuid: 'lib-1',
  name: 'Buck',
  boards: [
    {
      name: 'Board1',
      schematic: { uuid: 'sch-in', page: [{ uuid: 'pg-in' }], cbbSymbol: { uuid: 'sym-in' } },
      pcb: { uuid: 'pcb-in' },
    },
  ],
};

/** Stand-in for the pinned page / PCB behind api.call and schematic.placeCbbCircuit. */
class FakeDesign {
  focused: Json = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
  cbb: unknown = CBB_ITEM;
  sch: Record<string, string[]> = {
    SCH_PrimitiveComponent: ['c0'],
    SCH_PrimitiveWire: ['w0'],
    SCH_PrimitiveBus: [],
    SCH_PrimitiveText: [],
    SCH_PrimitiveRectangle: [],
    SCH_PrimitiveCircle: [],
    SCH_PrimitiveArc: [],
    SCH_PrimitivePolygon: [],
    SCH_PrimitiveGenericPort: [],
    SCH_PrimitiveAttribute: ['a0'],
  };
  states: Record<string, Json> = { c0: { X: 0, Y: 0, ComponentType: 'part' } };
  pcb: string[] = ['u0'];
  calls: Call[] = [];
  overrides = new Map<string, Handler>();
  /** Number of inventory reads to stay stale after a circuit placement. */
  staleReads = 0;
  pendingCircuit: Array<[string, string]> = [];

  readonly handlers: Record<string, Handler> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => this.focused,
    'LIB_Cbb.get': () => this.cbb,
    'PCB_PrimitiveComponent.getAllPrimitiveId': () => [...this.pcb],
    'PCB_PrimitiveComponent.placeCbbPcb': () => {
      this.pcb.push('u1', 'u2');
      return true;
    },
    'SCH_PrimitiveComponent.get': ([id]) => {
      const state = this.states[id as string];
      return state ? { state } : null;
    },
    'SCH_PrimitiveComponent.placeCbbSchematicPage': () => {
      this.sch.SCH_PrimitiveComponent!.push('pc1');
      this.sch.SCH_PrimitiveWire!.push('pw1');
      this.sch.SCH_PrimitiveAttribute!.push('pa1');
      return true;
    },
    'SCH_PrimitiveComponent.createCbbSymbol': ([, x, y, rotation, mirror]) => {
      this.sch.SCH_PrimitiveComponent!.push('s1');
      this.states.s1 = {
        PrimitiveId: 's1',
        X: x,
        Y: y,
        Rotation: rotation ?? 0,
        Mirror: mirror ?? false,
        ComponentType: 'block_symbol',
      };
      return { state: this.states.s1 };
    },
  };

  constructor() {
    for (const cls of Object.keys(this.sch)) {
      this.handlers[`${cls}.getAllPrimitiveId`] = () => this.listSch(cls);
      this.handlers[`${cls}.delete`] = ([ids]) => {
        this.sch[cls] = this.sch[cls]!.filter((id) => !(ids as string[]).includes(id));
        return true;
      };
    }
  }

  private listSch(cls: string): string[] {
    if (this.pendingCircuit.length > 0 && this.staleReads-- <= 0) {
      for (const [owner, id] of this.pendingCircuit) this.sch[owner]!.push(id);
      this.pendingCircuit = [];
    }
    return [...this.sch[cls]!];
  }

  placeCircuit: Handler = () => {
    this.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1'], ['SCH_PrimitiveWire', 'cw1']);
    return {
      placed: true,
      value: {
        primitiveIds: ['cc1', 'cw1'],
        groupId: 'g1',
        groupName: 'Buck_1',
        moduleName: 'Buck',
        cbbUuid: 'cbb-1',
        landingLibraryUuid: 'proj-1',
      },
      sourceIdentity: { schematicName: 'S', pageName: 'P' },
    };
  };

  call(method: string, params: Json): unknown {
    if (method === 'schematic.placeCbbCircuit') {
      const handler = this.overrides.get(method) ?? this.placeCircuit;
      return handler([], params);
    }
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = params.path as string;
    const args = (params.args as unknown[]) ?? [];
    const handler = this.overrides.get(path) ?? this.handlers[path];
    if (!handler)
      throw coded('METHOD_NOT_FOUND', `No EasyEDA API implementation found for ${path}`);
    return { result: handler(args, params) };
  }
}

function contextFor(design: FakeDesign): ToolContext {
  const call = vi.fn(async (method: string, params: Json, opts?: { timeoutMs?: number }) => {
    design.calls.push({
      method,
      path: params.path as string | undefined,
      args: (params.args as unknown[]) ?? [],
      params,
      timeoutMs: opts?.timeoutMs,
    });
    return design.call(method, params);
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
}

describe('easyeda_place_cbb', () => {
  let registry: ToolRegistry;
  let design: FakeDesign;
  let ctx: ToolContext;
  const apply = { mode: 'apply', confirmWrite: true } as const;
  const base = { cbbUuid: 'cbb-1', libraryUuid: 'lib-1', x: 100, y: 200 };

  async function run(input: Json): Promise<Json> {
    const tool = registry.get('easyeda_place_cbb')!;
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }
  const writes = () =>
    design.calls.filter(
      (c) =>
        c.method === 'schematic.placeCbbCircuit' ||
        /createCbbSymbol|placeCbbPcb|placeCbbSchematicPage|\.delete$/.test(c.path ?? ''),
    );
  const paths = (pattern: RegExp) => design.calls.filter((c) => pattern.test(c.path ?? ''));

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPlaceCbbTools(registry);
    design = new FakeDesign();
    ctx = contextFor(design);
    circuitSettle.delayMs = 0;
  });
  afterEach(() => {
    resetPcbCommandGroupsForTests();
    circuitSettle.delayMs = 300;
  });

  describe('metadata and preflight', () => {
    it('is a medium-risk, non-destructive apply-mode design mutation under project:write', () => {
      const tool = registry.get('easyeda_place_cbb')!;
      expect(tool).toMatchObject({
        profile: 'full',
        risk: 'medium',
        sideEffect: 'design-mutation',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
        group: 'project',
        version: '1.0.0',
      });
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.description).toMatch(/reimportWhenNameRepeated false/);
      expect(getRequiredToolScopes(tool)).toEqual(['project:write']);
    });

    it('refuses apply without confirmWrite before any bridge call', async () => {
      const out = await run({ ...base, target: 'pcb', mode: 'apply' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', preflight: { ok: false } });
      expect(design.calls).toHaveLength(0);
    });

    it('refuses fields that do not apply to the target', async () => {
      const out = await run({ ...base, target: 'pcb', rotation: 90, nameConflict: 'rename' });
      expect((out.errors as string[])[0]).toMatch(/UNSUPPORTED_FIELDS: rotation, nameConflict/);
      const page = await run({ ...base, target: 'schematic_symbol', expectedPcbUuid: 'pcb-x' });
      expect((page.errors as string[])[0]).toMatch(/expectedPcbUuid/);
      expect(design.calls).toHaveLength(0);
    });

    it('refuses an unknown CBB and an inner uuid the CBB does not list', async () => {
      design.cbb = null;
      const missing = await run({ ...base, target: 'schematic_symbol' });
      expect((missing.errors as string[])[0]).toMatch(/^CBB_NOT_FOUND/);
      design.cbb = CBB_ITEM;
      const wrong = await run({ ...base, target: 'pcb', innerUuid: 'other' });
      expect((wrong.errors as string[])[0]).toMatch(/^INNER_UUID_NOT_IN_CBB/);
      expect(writes()).toHaveLength(0);
    });

    it('refuses a PCB target when the CBB lists several PCBs and no innerUuid', async () => {
      design.cbb = {
        ...CBB_ITEM,
        boards: [...CBB_ITEM.boards, { name: 'B2', schematic: {}, pcb: { uuid: 'pcb-2' } }],
      };
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
      const out = await run({ ...base, target: 'pcb' });
      expect((out.errors as string[])[0]).toMatch(/^CBB_PCB_AMBIGUOUS/);
    });

    it.each(['schematic_symbol', 'schematic_page', 'schematic_circuit', 'pcb'] as const)(
      'previews %s: resolves the CBB and inner uuids without writing',
      async (target) => {
        if (target === 'pcb')
          design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
        const out = await run({ ...base, target });
        expect(out).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted', errors: [] });
        expect(out.cbb).toMatchObject({
          uuid: 'cbb-1',
          name: 'Buck',
          boards: [
            {
              schematicUuid: 'sch-in',
              pageUuids: ['pg-in'],
              symbolUuid: 'sym-in',
              pcbUuid: 'pcb-in',
            },
          ],
        });
        if (target === 'schematic_symbol') expect(out.innerUuid).toBe('sym-in');
        if (target === 'pcb') expect(out.innerUuid).toBe('pcb-in');
        if (target === 'schematic_page') expect(out.innerUuid).toBe('pg-in');
        expect(writes()).toHaveLength(0);
        expect(design.calls.some((c) => c.method !== 'api.call')).toBe(false);
        const lib = paths(/^LIB_Cbb\.get$/)[0]!;
        expect(lib.args).toEqual(['cbb-1', 'lib-1']);
        expect(lib.params.expectedSchematicPageUuid).toBeUndefined();
        expect(lib.params.expectedPcbUuid).toBeUndefined();
      },
    );
  });

  describe('schematic_symbol', () => {
    const symbol = { ...base, target: 'schematic_symbol', ...apply };

    it('creates the symbol on the pinned page and verifies the fresh id', async () => {
      const out = await run({ ...symbol, rotation: 90, mirror: true });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 's1',
        errors: [],
        pinnedDocument: { uuid: 'page-1', documentType: 1, source: 'focused' },
      });
      const create = paths(/createCbbSymbol/)[0]!;
      expect(create.args).toEqual([
        { libraryUuid: 'lib-1', cbbUuid: 'cbb-1', uuid: 'sym-in' },
        100,
        200,
        90,
        true,
      ]);
      const pinned = design.calls.filter((c) => /^SCH_/.test(c.path ?? ''));
      expect(pinned.every((c) => c.params.expectedSchematicPageUuid === 'page-1')).toBe(true);
      expect(pinned.every((c) => c.params.expectedProjectUuid === 'proj-1')).toBe(true);
    });

    it('never claims or deletes a returned id that existed before the call', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => ({
        state: { PrimitiveId: 'c0' },
      }));
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^RETURNED_ID_NOT_FRESH/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('compensates a read-back mismatch by deleting exactly the returned id', async () => {
      const create = design.handlers['SCH_PrimitiveComponent.createCbbSymbol']!;
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', (args, params) => {
        const result = create(args, params) as { state: Json };
        result.state.X = 999;
        return result;
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect((out.errors as string[])[0]).toMatch(/READ_BACK_MISMATCH: X is 999/);
      const deletes = paths(/\.delete$/);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.args).toEqual([['s1']]);
      expect(deletes[0]!.params.expectedSchematicPageUuid).toBe('page-1');
    });

    it('reports not_applied for a native undefined with an unchanged inventory', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => null);
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', candidateIds: [] });
    });

    it('reports unknown with candidates (never deleted) when undefined hides a new id', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => {
        design.sch.SCH_PrimitiveComponent!.push('ghost');
        return null;
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['ghost'] });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('treats a timeout as unknown with a single read-back and no retry', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => {
        throw timeoutError();
      });
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^BRIDGE_TIMEOUT/);
      const index = design.calls.findIndex((c) => /createCbbSymbol/.test(c.path ?? ''));
      expect(design.calls.slice(index + 1)).toHaveLength(1);
      expect(paths(/createCbbSymbol/)).toHaveLength(1);
    });

    it('maps a focused-document guard refusal to not_attempted', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => {
        throw coded('TARGET_DOCUMENT_MISMATCH', 'focus changed');
      });
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('not_attempted');
    });

    it('stays unverified when the read-back does not report a CBB symbol type', async () => {
      const create = design.handlers['SCH_PrimitiveComponent.createCbbSymbol']!;
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', (args, params) => {
        const result = create(args, params) as { state: Json };
        delete result.state.ComponentType;
        return result;
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });
  });

  describe('schematic_circuit', () => {
    const circuit = { ...base, target: 'schematic_circuit', ...apply };
    const placeCall = () => design.calls.find((c) => c.method === 'schematic.placeCbbCircuit')!;

    it('places through the extension method and verifies every returned id', async () => {
      const out = await run(circuit);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        placement: { primitiveIds: ['cc1', 'cw1'], groupId: 'g1', groupName: 'Buck_1' },
      });
      expect(placeCall().params).toMatchObject({
        cbbUuid: 'cbb-1',
        libraryUuid: 'lib-1',
        x: 100,
        y: 200,
        nameConflict: 'reject',
        expectedSchematicPageUuid: 'page-1',
        expectedProjectUuid: 'proj-1',
      });
      expect(placeCall().params.expectedPcbUuid).toBeUndefined();
      expect(design.calls.some((c) => /^(sys|library)\./.test(c.method))).toBe(false);
    });

    it('waits for the asynchronous source write to reach the editor inventory', async () => {
      design.staleReads = 9;
      const out = await run({ ...circuit, nameConflict: 'rename' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(placeCall().params.nameConflict).toBe('rename');
    });

    it.each([
      ['NOT_IMPLEMENTED', 'not_applied'],
      ['CBB_NAME_CONFLICT', 'not_applied'],
      ['CBB_FILE_INVALID', 'not_applied'],
      ['PARAM_CONFLICT', 'not_applied'],
      ['PERSIST_TIMEOUT', 'unknown'],
      ['CBB_IMPORT_FAILED', 'unknown'],
      ['SOMETHING_NEW', 'unknown'],
    ])('maps source error %s to %s', async (code, outcome) => {
      design.overrides.set('schematic.placeCbbCircuit', () => ({
        placed: false,
        sourceError: { code, message: 'native says no' },
      }));
      const out = await run(circuit);
      expect(out.writeOutcome).toBe(outcome);
      expect(out.sourceError).toMatchObject({ code, message: 'native says no' });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('keeps not_applied honest: a source error with a changed page is unknown', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.sch.SCH_PrimitiveWire!.push('stray');
        return { placed: false, sourceError: { code: 'NOT_IMPLEMENTED', message: '' } };
      });
      const out = await run(circuit);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['stray'] });
    });

    it.each([
      'CBB_FILE_UNAVAILABLE',
      'CBB_SOURCE_IDENTITY_UNAVAILABLE',
      'TARGET_DOCUMENT_MISMATCH',
    ])('maps extension refusal %s to not_attempted', async (code) => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        throw coded(code);
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('not_attempted');
    });

    it('treats a timeout as unknown with one single-call read-back', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        throw timeoutError();
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      const index = design.calls.findIndex((c) => c.method === 'schematic.placeCbbCircuit');
      expect(design.calls.slice(index + 1).map((c) => c.path)).toEqual([
        'SCH_PrimitiveComponent.getAllPrimitiveId',
      ]);
    });

    it('deletes only the fresh returned ids, per class, when a returned id is stale', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1'], ['SCH_PrimitiveWire', 'cw1']);
        return { placed: true, value: { primitiveIds: ['cc1', 'cw1', 'c0'], groupId: 'g1' } };
      });
      const out = await run(circuit);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect((out.errors as string[])[0]).toMatch(/RETURNED_ID_NOT_FRESH: c0/);
      const deletes = paths(/\.delete$/).map((c) => [c.path, c.args]);
      expect(deletes).toEqual([
        ['SCH_PrimitiveComponent.delete', [['cc1']]],
        ['SCH_PrimitiveWire.delete', [['cw1']]],
      ]);
      expect(design.sch.SCH_PrimitiveComponent).toEqual(['c0']);
    });

    it('reports unknown and deletes nothing when a returned id cannot be mapped', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1']);
        return { placed: true, value: { primitiveIds: ['cc1', 'ghost'], groupId: 'g1' } };
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/RETURNED_IDS_UNREADABLE: ghost/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('treats a malformed success envelope as unknown', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => ({ placed: true, value: {} }));
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^NATIVE_RESULT_INVALID/);
    });

    it('refuses before writing when the baseline inventory is unreadable', async () => {
      design.overrides.set('SCH_PrimitiveWire.getAllPrimitiveId', () => {
        throw timeoutError();
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^PRE_STATE_UNREADABLE/);
      expect(writes()).toHaveLength(0);
    });
  });

  describe('schematic_page', () => {
    const page = { ...base, target: 'schematic_page', ...apply };
    const placeIndex = () =>
      design.calls.findIndex((c) => /placeCbbSchematicPage/.test(c.path ?? ''));

    it('recommends schematic_page and marks the circuit as a native stub', () => {
      const tool = registry.get('easyeda_place_cbb')!;
      expect(tool.description).toMatch(/schematic page \(recommended/);
      expect(tool.description).toMatch(/Circuit is a stub/);
    });

    it('places the page pinned, reports per-class candidates and never deletes', async () => {
      const out = await run(page);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: false,
        innerUuid: 'pg-in',
        candidateIds: ['pc1', 'pw1', 'pa1'],
        readBack: {
          candidatesByClass: {
            SCH_PrimitiveComponent: ['pc1'],
            SCH_PrimitiveWire: ['pw1'],
            SCH_PrimitiveAttribute: ['pa1'],
          },
        },
      });
      expect((out.warnings as string[]).join()).toMatch(/OWNERSHIP_UNPROVEN/);
      const place = paths(/placeCbbSchematicPage/)[0]!;
      expect(place.args).toEqual([
        { libraryUuid: 'lib-1', cbbUuid: 'cbb-1', uuid: 'pg-in' },
        100,
        200,
        { reimportWhenNameRepeated: false },
      ]);
      expect(place.params).toMatchObject({
        expectedSchematicPageUuid: 'page-1',
        expectedProjectUuid: 'proj-1',
      });
      expect(paths(/\.delete$/)).toHaveLength(0);
      expect(design.calls.some((c) => c.method !== 'api.call')).toBe(false);
    });

    it('uses an explicit innerUuid only when the CBB lists that page', async () => {
      const wrong = await run({ ...page, innerUuid: 'nope' });
      expect((wrong.errors as string[])[0]).toMatch(/^INNER_UUID_NOT_IN_CBB: schematic page/);
      const ok = await run({
        ...page,
        mode: 'preview',
        confirmWrite: undefined,
        innerUuid: 'pg-in',
      });
      expect(ok).toMatchObject({ writeOutcome: 'not_attempted', innerUuid: 'pg-in' });
      expect(writes()).toHaveLength(0);
    });

    it('refuses a CBB that lists several pages without innerUuid', async () => {
      design.cbb = {
        ...CBB_ITEM,
        boards: [
          {
            ...CBB_ITEM.boards[0],
            schematic: { uuid: 's', page: [{ uuid: 'p1' }, { uuid: 'p2' }] },
          },
        ],
      };
      const out = await run(page);
      expect((out.errors as string[])[0]).toMatch(/^CBB_PAGE_AMBIGUOUS/);
      expect(writes()).toHaveLength(0);
    });

    it('reports not_applied for false with fully equal inventories', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => false);
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', candidateIds: [] });
    });

    it('reports unknown for false when any class changed, without deleting', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        design.sch.SCH_PrimitiveText!.push('t9');
        return false;
      });
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['t9'] });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('reports unknown for a native undefined that hides a new primitive', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        design.sch.SCH_PrimitiveComponent!.push('x1');
        return null;
      });
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['x1'] });
    });

    it('treats a timeout as unknown with exactly one read-back and no retry', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        throw timeoutError();
      });
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect(paths(/placeCbbSchematicPage/)).toHaveLength(1);
      expect(design.calls.slice(placeIndex() + 1)).toHaveLength(1);
    });

    it('reports unknown when the post-write inventory is unreadable', async () => {
      let reads = 0;
      design.overrides.set('SCH_PrimitiveWire.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw coded('NATIVE_CALL_FAILED', 'boom');
        return [...design.sch.SCH_PrimitiveWire!];
      });
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^INVENTORY_UNREADABLE/);
    });

    it('reports unknown when true arrives but nothing new appears', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => true);
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^NATIVE_TRUE_NO_NEW_PRIMITIVE/);
    });

    it('maps a guard refusal or a missing native API to not_attempted', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        throw coded('TARGET_DOCUMENT_MISMATCH', 'focus changed');
      });
      expect((await run(page)).writeOutcome).toBe('not_attempted');
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        throw coded('METHOD_NOT_FOUND', 'missing');
      });
      expect((await run(page)).writeOutcome).toBe('not_attempted');
    });

    it('refuses before writing when the baseline is unreadable or a PCB is focused', async () => {
      design.overrides.set('SCH_PrimitiveText.getAllPrimitiveId', () => {
        throw timeoutError();
      });
      expect((await run(page)).writeOutcome).toBe('not_attempted');
      design.overrides.delete('SCH_PrimitiveText.getAllPrimitiveId');
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
      expect((await run(page)).writeOutcome).toBe('not_attempted');
      expect(writes()).toHaveLength(0);
    });

    it('refuses fields that do not apply to a page', async () => {
      const out = await run({ ...page, rotation: 90, nameConflict: 'rename' });
      expect((out.errors as string[])[0]).toMatch(/UNSUPPORTED_FIELDS: rotation, nameConflict/);
      expect(design.calls).toHaveLength(0);
    });
  });

  describe('pcb', () => {
    const pcb = { ...base, target: 'pcb', ...apply };
    beforeEach(() => {
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
    });

    it('reports applied but unverified with candidate ids, never deleting by delta', async () => {
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: false,
        candidateIds: ['u1', 'u2'],
        innerUuid: 'pcb-in',
      });
      expect((out.warnings as string[]).join()).toMatch(/OWNERSHIP_UNPROVEN/);
      const place = paths(/placeCbbPcb/)[0]!;
      expect(place.args).toEqual([
        { libraryUuid: 'lib-1', cbbUuid: 'cbb-1', uuid: 'pcb-in' },
        100,
        200,
        { reimportWhenNameRepeated: false },
      ]);
      expect(place.params.expectedPcbUuid).toBe('board-1');
      expect(place.params.expectedSchematicPageUuid).toBeUndefined();
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('reports not_applied for false with an equal inventory', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => false);
      const out = await run(pcb);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', candidateIds: [] });
    });

    it('reports unknown for false with a changed inventory', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        design.pcb.push('u9');
        return false;
      });
      const out = await run(pcb);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['u9'] });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('reports unknown when the post-write inventory is unreadable', async () => {
      let reads = 0;
      design.overrides.set('PCB_PrimitiveComponent.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw coded('NATIVE_CALL_FAILED', 'boom');
        return [...design.pcb];
      });
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^INVENTORY_UNREADABLE/);
    });

    it('reports unknown when true arrives but no component appears', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => true);
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
    });

    it('treats a timeout as unknown with one read-back and no retry', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        throw timeoutError();
      });
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
      expect(paths(/placeCbbPcb/)).toHaveLength(1);
      const index = design.calls.findIndex((c) => /placeCbbPcb/.test(c.path ?? ''));
      expect(design.calls.slice(index + 1)).toHaveLength(1);
    });

    it('refuses before writing when the baseline is unreadable or a group dangles', async () => {
      design.overrides.set('PCB_PrimitiveComponent.getAllPrimitiveId', () => {
        throw timeoutError();
      });
      const unreadable = await run(pcb);
      expect(unreadable.writeOutcome).toBe('not_attempted');
      design.overrides.delete('PCB_PrimitiveComponent.getAllPrimitiveId');
      markDangling('board-1', 'test');
      const dangling = await run(pcb);
      expect((dangling.errors as string[])[0]).toMatch(/^COMMAND_GROUP_DANGLING/);
      expect(writes()).toHaveLength(0);
    });

    it('refuses a focused schematic page for a PCB target', async () => {
      design.focused = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(writes()).toHaveLength(0);
    });
  });
});
