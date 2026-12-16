import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { circuitSettle, registerPlaceCbbTools } from '../../../src/tools/L1_place_cbb.js';
import {
  getOpenGroup,
  markDangling,
  recordBegin,
  reserveGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import {
  ErrorCodes,
  ToolRegistry,
  getRequiredToolScopes,
  handleRegisteredToolCall,
} from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;
type Call = { method: string; path?: string; args: unknown[]; params: Json; timeoutMs?: number };
type Handler = (args: unknown[], params: Json) => unknown;

const timeoutError = () =>
  Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

const SCHEMATIC_TOOL = 'easyeda_schematic_place_cbb';
const PCB_TOOL = 'easyeda_pcb_place_cbb';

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

const SCH_CLASSES = [
  'SCH_PrimitiveComponent',
  'SCH_PrimitiveWire',
  'SCH_PrimitiveBus',
  'SCH_PrimitiveText',
  'SCH_PrimitiveRectangle',
  'SCH_PrimitiveCircle',
  'SCH_PrimitiveArc',
  'SCH_PrimitivePolygon',
  'SCH_PrimitiveGenericPort',
  'SCH_PrimitiveAttribute',
  'SCH_PrimitiveObject',
];

const PCB_CLASSES = [
  'PCB_PrimitiveComponent',
  'PCB_PrimitiveLine',
  'PCB_PrimitiveArc',
  'PCB_PrimitivePolyline',
  'PCB_PrimitiveVia',
  'PCB_PrimitivePad',
  'PCB_PrimitiveFill',
  'PCB_PrimitiveRegion',
  'PCB_PrimitivePour',
  'PCB_PrimitivePoured',
  'PCB_PrimitiveString',
  'PCB_PrimitiveAttribute',
  'PCB_PrimitiveDimension',
  'PCB_PrimitiveImage',
  'PCB_PrimitiveObject',
];

/** A CBB symbol read-back: identity plus the Cbb / CbbSymbol references (d.ts ~45973-46079). */
function symbolState(id: string, x: unknown, y: unknown, extra: Json = {}): Json {
  return {
    PrimitiveId: id,
    X: x,
    Y: y,
    Rotation: 0,
    Mirror: false,
    ComponentType: 'block_symbol',
    Cbb: { libraryUuid: 'lib-1', uuid: 'cbb-1' },
    CbbSymbol: { libraryUuid: 'lib-1', cbbUuid: 'cbb-1', uuid: 'sym-in', name: 'Buck' },
    ...extra,
  };
}

/**
 * Stand-in for the pinned page / PCB behind api.call and schematic.placeCbbCircuit, including
 * the extension's focused-document guard.
 */
class FakeDesign {
  focused: Json = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
  cbb: unknown = CBB_ITEM;
  sch: Record<string, string[]> = Object.fromEntries(SCH_CLASSES.map((cls) => [cls, []]));
  pcbInv: Record<string, string[]> = Object.fromEntries(PCB_CLASSES.map((cls) => [cls, []]));
  states: Record<string, Json> = { c0: { PrimitiveId: 'c0', X: 0, Y: 0, ComponentType: 'part' } };
  calls: Call[] = [];
  overrides = new Map<string, Handler>();
  /** Number of inventory reads to stay stale after a circuit placement. */
  staleReads = 0;
  pendingCircuit: Array<[string, string]> = [];

  readonly handlers: Record<string, Handler> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => this.focused,
    'LIB_Cbb.get': () => this.cbb,
    'PCB_PrimitiveComponent.placeCbbPcb': () => {
      this.pcbInv.PCB_PrimitiveComponent!.push('u1', 'u2');
      this.pcbInv.PCB_PrimitiveLine!.push('t1');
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
      this.states.s1 = symbolState('s1', x, y, {
        Rotation: rotation ?? 0,
        Mirror: mirror ?? false,
      });
      return { state: this.states.s1 };
    },
  };

  constructor() {
    this.sch.SCH_PrimitiveComponent = ['c0'];
    this.sch.SCH_PrimitiveWire = ['w0'];
    this.sch.SCH_PrimitiveAttribute = ['a0'];
    this.pcbInv.PCB_PrimitiveComponent = ['u0'];
    this.pcbInv.PCB_PrimitiveLine = ['t0'];
    for (const cls of SCH_CLASSES) {
      this.handlers[`${cls}.getAllPrimitiveId`] = () => this.listSch(cls);
      this.handlers[`${cls}.delete`] = ([ids]) => {
        this.sch[cls] = this.sch[cls]!.filter((id) => !(ids as string[]).includes(id));
        return true;
      };
    }
    for (const cls of PCB_CLASSES) {
      this.handlers[`${cls}.getAllPrimitiveId`] = () => [...this.pcbInv[cls]!];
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

  /** The extension guard: a pinned document that is no longer focused is refused. */
  private guard(params: Json): void {
    const expected = params.expectedSchematicPageUuid ?? params.expectedPcbUuid;
    if (expected !== undefined && expected !== this.focused.uuid) {
      throw coded('TARGET_DOCUMENT_MISMATCH', 'focus changed');
    }
  }

  call(method: string, params: Json): unknown {
    this.guard(params);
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

function contextFor(design: FakeDesign, scopes?: string): ToolContext {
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
    config: scopes === undefined ? {} : { TOOL_SCOPES: scopes },
    vendors: {},
  } as unknown as ToolContext;
}

describe('CBB placement tools', () => {
  let registry: ToolRegistry;
  let design: FakeDesign;
  let ctx: ToolContext;
  const apply = { mode: 'apply', confirmWrite: true } as const;
  const base = { cbbUuid: 'cbb-1', libraryUuid: 'lib-1', x: 100, y: 200 };

  /** Route by target: pcb goes to the PCB tool (which has no target field). */
  async function run(input: Json): Promise<Json> {
    const { target, ...rest } = input;
    const name = target === 'pcb' ? PCB_TOOL : SCHEMATIC_TOOL;
    const tool = registry.get(name)!;
    const args = target === 'pcb' ? rest : input;
    return (await tool.handler(ctx, tool.inputSchema.parse(args))) as Json;
  }
  const writes = () =>
    design.calls.filter(
      (c) =>
        c.method === 'schematic.placeCbbCircuit' ||
        /createCbbSymbol|placeCbbPcb|placeCbbSchematicPage|\.delete$/.test(c.path ?? ''),
    );
  const paths = (pattern: RegExp) => design.calls.filter((c) => pattern.test(c.path ?? ''));
  const after = (pattern: RegExp) => {
    const index = design.calls.findIndex(
      (c) => pattern.test(c.path ?? '') || pattern.test(c.method),
    );
    return design.calls.slice(index + 1);
  };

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

  describe('metadata and authorization', () => {
    it('splits placement into a schematic tool and a PCB tool with domain write scopes', () => {
      expect(registry.get('easyeda_place_cbb')).toBeUndefined();
      const common = {
        profile: 'full',
        risk: 'medium',
        sideEffect: 'design-mutation',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
        version: '1.0.0',
      };
      const schematic = registry.get(SCHEMATIC_TOOL)!;
      const pcb = registry.get(PCB_TOOL)!;
      expect(schematic).toMatchObject({ ...common, group: 'schematic' });
      expect(pcb).toMatchObject({ ...common, group: 'pcb-write' });
      expect(schematic.annotations.destructiveHint).toBe(false);
      expect(pcb.annotations.destructiveHint).toBe(false);
      expect(getRequiredToolScopes(schematic)).toEqual(['schematic:write']);
      expect(getRequiredToolScopes(pcb)).toEqual(['pcb:write']);
      expect(schematic.description).toMatch(/reimportWhenNameRepeated false/);
      expect(pcb.description).toMatch(/reimportWhenNameRepeated false/);
    });

    it('keeps each tool to its own targets and fields', async () => {
      const schematic = registry.get(SCHEMATIC_TOOL)!;
      const pcb = registry.get(PCB_TOOL)!;
      expect(schematic.inputSchema.safeParse({ ...base, target: 'pcb' }).success).toBe(false);
      expect(pcb.inputSchema.safeParse({ ...base, rotation: 90 }).success).toBe(false);
      expect(pcb.inputSchema.safeParse({ ...base, target: 'schematic_page' }).success).toBe(false);
      // The registry adds both guard controls to design writers; the other domain's guard is
      // still refused by the tool before any bridge call.
      await expect(
        schematic.handler(ctx, { ...base, target: 'schematic_page', expectedPcbUuid: 'b' }),
      ).rejects.toThrow(/expectedPcbUuid/);
      await expect(pcb.handler(ctx, { ...base, expectedSchematicPageUuid: 'p' })).rejects.toThrow(
        /expectedSchematicPageUuid/,
      );
      expect(design.calls).toHaveLength(0);
    });

    async function callRegistered(name: string, scopes: string, input: Json) {
      const scoped = contextFor(design, scopes);
      return handleRegisteredToolCall(registry.get(name)!, scoped, input, undefined);
    }
    const errorCode = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as Json | undefined)?.errorCode;

    it.each([
      [SCHEMATIC_TOOL, { ...base, target: 'schematic_page' }],
      [PCB_TOOL, base],
    ])('denies %s to a client holding only project:write', async (name, input) => {
      const result = await callRegistered(name, 'project:write', input);
      expect(errorCode(result)).toBe(ErrorCodes.FORBIDDEN_SCOPE);
      expect(design.calls).toHaveLength(0);
    });

    it('denies the PCB tool to schematic:write and the schematic tool to pcb:write', async () => {
      const pcb = await callRegistered(PCB_TOOL, 'schematic:write', base);
      expect(errorCode(pcb)).toBe(ErrorCodes.FORBIDDEN_SCOPE);
      const schematic = await callRegistered(SCHEMATIC_TOOL, 'pcb:write', {
        ...base,
        target: 'schematic_page',
      });
      expect(errorCode(schematic)).toBe(ErrorCodes.FORBIDDEN_SCOPE);
      expect(design.calls).toHaveLength(0);
    });

    it('allows the schematic tool with schematic:write', async () => {
      const result = await callRegistered(SCHEMATIC_TOOL, 'schematic:write', {
        ...base,
        target: 'schematic_page',
      });
      expect(errorCode(result)).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(paths(/^LIB_Cbb\.get$/)).toHaveLength(1);
    });

    it('allows the PCB tool with pcb:write', async () => {
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
      const result = await callRegistered(PCB_TOOL, 'pcb:write', base);
      expect(errorCode(result)).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        target: 'pcb',
        writeOutcome: 'not_attempted',
      });
      expect(paths(/^LIB_Cbb\.get$/)).toHaveLength(1);
    });
  });

  describe('preflight', () => {
    it('refuses apply without confirmWrite before any bridge call', async () => {
      const out = await run({ ...base, target: 'pcb', mode: 'apply' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', preflight: { ok: false } });
      expect(design.calls).toHaveLength(0);
    });

    it('refuses schematic fields that do not apply to the target', async () => {
      const page = await run({ ...base, target: 'schematic_page', rotation: 90 });
      expect((page.errors as string[])[0]).toMatch(/UNSUPPORTED_FIELDS: rotation/);
      const symbol = await run({ ...base, target: 'schematic_symbol', nameConflict: 'rename' });
      expect((symbol.errors as string[])[0]).toMatch(/UNSUPPORTED_FIELDS: nameConflict/);
      expect(design.calls).toHaveLength(0);
    });

    it('refuses an unknown CBB and an inner uuid the CBB does not list', async () => {
      design.cbb = null;
      const missing = await run({ ...base, target: 'schematic_symbol' });
      expect((missing.errors as string[])[0]).toMatch(/^CBB_NOT_FOUND/);
      design.cbb = CBB_ITEM;
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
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
      'previews %s: pins, resolves the CBB and inner uuids without writing',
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

  describe('document pin (pin before library resolution, held throughout)', () => {
    it('pins the focused page before LIB_Cbb.get', async () => {
      await run({ ...base, target: 'schematic_page' });
      expect(design.calls.map((c) => c.path).slice(0, 2)).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
        'LIB_Cbb.get',
      ]);
    });

    it.each(['schematic_symbol', 'schematic_page', 'schematic_circuit'] as const)(
      'never retargets %s when focus moves while the CBB resolves',
      async (target) => {
        design.overrides.set('LIB_Cbb.get', () => {
          design.focused = { uuid: 'page-2', documentType: 1, parentProjectUuid: 'proj-1' };
          return CBB_ITEM;
        });
        const out = await run({ ...base, target, ...apply });
        expect(out.writeOutcome).toBe('not_attempted');
        expect(out.pinnedDocument).toMatchObject({ uuid: 'page-1' });
        expect(writes()).toHaveLength(0);
      },
    );

    it('never retargets the PCB placement when focus moves while the CBB resolves', async () => {
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
      design.overrides.set('LIB_Cbb.get', () => {
        design.focused = { uuid: 'board-2', documentType: 3, parentProjectUuid: 'proj-1' };
        return CBB_ITEM;
      });
      const out = await run({ ...base, target: 'pcb', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(out.pinnedDocument).toMatchObject({ uuid: 'board-1' });
      expect(writes()).toHaveLength(0);
    });
  });

  describe('schematic_symbol', () => {
    const symbol = { ...base, target: 'schematic_symbol', ...apply };
    const createWith = (patch: (state: Json) => void) => {
      const create = design.handlers['SCH_PrimitiveComponent.createCbbSymbol']!;
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', (args, params) => {
        const result = create(args, params) as { state: Json };
        patch(result.state);
        return result;
      });
    };

    it('creates the symbol on the pinned page and verifies identity and references', async () => {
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
      createWith((state) => {
        state.X = 999;
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect((out.errors as string[])[0]).toMatch(/READ_BACK_MISMATCH: X is 999/);
      const deletes = paths(/\.delete$/);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.args).toEqual([['s1']]);
      expect(deletes[0]!.params.expectedSchematicPageUuid).toBe('page-1');
    });

    it('rejects a read-back that is another primitive of another CBB at the same place', async () => {
      createWith(() => undefined);
      design.overrides.set('SCH_PrimitiveComponent.get', () => ({
        state: symbolState('other', 100, 200, {
          Cbb: { libraryUuid: 'lib-1', uuid: 'cbb-9' },
          CbbSymbol: { libraryUuid: 'lib-1', cbbUuid: 'cbb-9', uuid: 'sym-9' },
        }),
      }));
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false, primitiveId: 's1' });
      expect((out.errors as string[])[0]).toMatch(
        /^READ_BACK_IDENTITY_MISMATCH: .*PrimitiveId is "other".*Cbb\.uuid is "cbb-9"/,
      );
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('never compensates on contradictory identity, even with mismatched coordinates', async () => {
      createWith(() => undefined);
      design.overrides.set('SCH_PrimitiveComponent.get', () => ({
        state: symbolState('s1', 999, 200, {
          CbbSymbol: { libraryUuid: 'lib-1', cbbUuid: 'cbb-1', uuid: 'sym-other' },
        }),
      }));
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/CbbSymbol\.uuid is "sym-other"/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('never compensates when the references are unavailable', async () => {
      createWith(() => undefined);
      design.overrides.set('SCH_PrimitiveComponent.get', () => ({
        state: { PrimitiveId: 's1', X: 999, Y: 200, ComponentType: 'block_symbol' },
      }));
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).join()).toMatch(/OWNERSHIP_UNPROVEN: Cbb was not reported/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('stays unverified when references are unavailable but the placement matches', async () => {
      createWith(() => undefined);
      design.overrides.set('SCH_PrimitiveComponent.get', () => ({
        state: { PrimitiveId: 's1', X: 100, Y: 200, ComponentType: 'block_symbol' },
      }));
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect((out.warnings as string[]).join()).toMatch(
        /READ_BACK_UNVERIFIED: Cbb was not reported/,
      );
    });

    it('treats a read-back getter timeout as unknown and stops', async () => {
      design.overrides.set('SCH_PrimitiveComponent.get', () => {
        throw timeoutError();
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false, primitiveId: 's1' });
      expect((out.errors as string[]).at(-1)).toMatch(
        /^BRIDGE_TIMEOUT: SCH_PrimitiveComponent\.get/,
      );
      expect(after(/SCH_PrimitiveComponent\.get$/)).toHaveLength(0);
    });

    it('stops after a compensating delete timeout', async () => {
      createWith((state) => {
        state.X = 999;
      });
      design.overrides.set('SCH_PrimitiveComponent.delete', () => {
        throw timeoutError();
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect(after(/SCH_PrimitiveComponent\.delete$/)).toHaveLength(0);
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
      expect(after(/createCbbSymbol/)).toHaveLength(1);
      expect(paths(/createCbbSymbol/)).toHaveLength(1);
    });

    it('refuses before writing when the baseline lists a duplicate id', async () => {
      design.sch.SCH_PrimitiveComponent = ['c0', 'c0'];
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^PRE_STATE_UNREADABLE: .*c0 twice/);
      expect(writes()).toHaveLength(0);
    });

    it('maps a focused-document guard refusal to not_attempted', async () => {
      design.overrides.set('SCH_PrimitiveComponent.createCbbSymbol', () => {
        throw coded('TARGET_DOCUMENT_MISMATCH', 'focus changed');
      });
      const out = await run(symbol);
      expect(out.writeOutcome).toBe('not_attempted');
    });

    it.each([
      [
        'contradictory',
        { ComponentType: 'part' },
        /READ_BACK_IDENTITY_MISMATCH: .*ComponentType is "part"/,
      ],
      [
        'missing',
        { ComponentType: undefined },
        /OWNERSHIP_UNPROVEN: ComponentType was not reported/,
      ],
      [
        'unobservable',
        { ComponentType: 'ERROR: getter threw' },
        /OWNERSHIP_UNPROVEN: ComponentType was not reported/,
      ],
    ])(
      'never compensates a coordinate mismatch when ComponentType is %s (R6 #9)',
      async (_label, extra, pattern) => {
        createWith(() => undefined);
        design.overrides.set('SCH_PrimitiveComponent.get', () => ({
          state: symbolState('s1', 999, 200, extra),
        }));
        const out = await run(symbol);
        expect(out.writeOutcome).toBe('unknown');
        expect((out.errors as string[]).join(' ')).toMatch(pattern);
        expect(paths(/\.delete$/)).toHaveLength(0);
      },
    );

    it('never compensates on an unobservable coordinate getter', async () => {
      createWith(() => undefined);
      design.overrides.set('SCH_PrimitiveComponent.get', () => ({
        state: symbolState('s1', 'ERROR: getter threw', 200),
      }));
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect((out.warnings as string[]).join()).toMatch(/READ_BACK_UNVERIFIED: X was not reported/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    it('stays unverified when the read-back does not report a CBB symbol type', async () => {
      createWith((state) => {
        delete state.ComponentType;
      });
      const out = await run(symbol);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(paths(/\.delete$/)).toHaveLength(0);
    });
  });

  describe('schematic_circuit', () => {
    const circuit = { ...base, target: 'schematic_circuit', ...apply };
    const placeCall = () => design.calls.find((c) => c.method === 'schematic.placeCbbCircuit')!;
    const placed = (value: Json) => () => ({ placed: true, value });
    const fullValue = {
      groupId: 'g1',
      groupName: 'Buck_1',
      moduleName: 'Buck',
      cbbUuid: 'cbb-1',
      landingLibraryUuid: 'proj-1',
    };

    it('places through the extension method and verifies every returned id', async () => {
      const out = await run(circuit);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        placement: { primitiveIds: ['cc1', 'cw1'], groupId: 'g1', groupName: 'Buck_1' },
        readBack: {
          idsVerified: true,
          groupVerified: false,
          mapped: { SCH_PrimitiveComponent: ['cc1'] },
        },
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

    it('never claims the native-reported group as verified', async () => {
      const out = await run(circuit);
      expect(out.verified).toBe(false);
      expect((out.warnings as string[]).join()).toMatch(/GROUP_UNVERIFIED/);
    });

    it('waits for the asynchronous source write to reach the editor inventory', async () => {
      design.staleReads = 12;
      const out = await run({ ...circuit, nameConflict: 'rename' });
      expect(out).toMatchObject({ writeOutcome: 'applied', readBack: { idsVerified: true } });
      expect(placeCall().params.nameConflict).toBe('rename');
    });

    it('reports a module landing outside the pinned project as unknown and deletes nothing', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1']);
        return {
          placed: true,
          value: { ...fullValue, primitiveIds: ['cc1', 'c0'], landingLibraryUuid: 'proj-9' },
        };
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[])[0]).toMatch(/^LANDING_LIBRARY_MISMATCH/);
      expect(paths(/\.delete$/)).toHaveLength(0);
    });

    describe('explicit page pin without expectedProjectUuid (R6 #19)', () => {
      const pinnedCircuit = { ...circuit, expectedSchematicPageUuid: 'page-1' };
      const reply = (value: Json, extra: Json = {}) => {
        design.overrides.set('schematic.placeCbbCircuit', () => {
          design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1']);
          return { placed: true, value: { ...fullValue, ...value }, ...extra };
        });
      };

      it('keeps the project identity of the pin and checks the landing library', async () => {
        reply({ primitiveIds: ['cc1'], landingLibraryUuid: 'proj-9' });
        const out = await run(pinnedCircuit);
        expect(out.writeOutcome).toBe('unknown');
        expect((out.errors as string[])[0]).toMatch(/^LANDING_LIBRARY_MISMATCH/);
        expect(out.pinnedDocument).toMatchObject({ uuid: 'page-1', source: 'input' });
        expect(placeCall().params.expectedProjectUuid).toBe('proj-1');
        expect(paths(/\.delete$/)).toHaveLength(0);
      });

      it('uses the project the extension resolved when the pin reports none', async () => {
        design.focused = { uuid: 'page-1', documentType: 1 };
        reply(
          { primitiveIds: ['cc1'], landingLibraryUuid: 'proj-9' },
          { sourceIdentity: { projectUuid: 'proj-1', schematicName: 'S', pageName: 'P' } },
        );
        const out = await run(pinnedCircuit);
        expect(out.writeOutcome).toBe('unknown');
        expect((out.errors as string[])[0]).toMatch(/^LANDING_LIBRARY_MISMATCH/);
      });

      it('honours the extension landing check', async () => {
        design.focused = { uuid: 'page-1', documentType: 1 };
        reply({ primitiveIds: ['cc1'] }, { landingMatchesProject: false });
        const out = await run(pinnedCircuit);
        expect(out.writeOutcome).toBe('unknown');
        expect((out.errors as string[])[0]).toMatch(/^LANDING_LIBRARY_MISMATCH/);
      });

      it('never compensates stale ids while landing ownership is unproven', async () => {
        design.focused = { uuid: 'page-1', documentType: 1 };
        reply({ primitiveIds: ['cc1', 'c0'] });
        const out = await run(pinnedCircuit);
        expect(out.writeOutcome).toBe('unknown');
        expect((out.errors as string[]).join(' ')).toMatch(
          /RETURNED_ID_NOT_FRESH: .*OWNERSHIP_UNPROVEN: LANDING_LIBRARY_UNCHECKED/,
        );
        expect(paths(/\.delete$/)).toHaveLength(0);
      });

      it('refuses before writing when the pin belongs to another project', async () => {
        const out = await run({ ...pinnedCircuit, expectedProjectUuid: 'proj-2' });
        expect(out.writeOutcome).toBe('not_attempted');
        expect((out.errors as string[])[0]).toMatch(/^TARGET_PROJECT_MISMATCH/);
        expect(writes()).toHaveLength(0);
      });
    });

    it.each([
      ['a non-string id', { ...fullValue, primitiveIds: ['cc1', 7] }],
      ['a duplicate id', { ...fullValue, primitiveIds: ['cc1', 'cc1'] }],
      ['a missing groupName', { ...fullValue, primitiveIds: ['cc1'], groupName: undefined }],
      [
        'a missing landingLibraryUuid',
        { ...fullValue, primitiveIds: ['cc1'], landingLibraryUuid: '' },
      ],
    ])('rejects a result with %s instead of filtering it', async (_label, value) => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1']);
        return { placed: true, value };
      });
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.verified).toBe(false);
      expect((out.errors as string[])[0]).toMatch(/^NATIVE_RESULT_INVALID/);
      expect(paths(/\.delete$/)).toHaveLength(0);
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

    it('treats a native PERSIST_TIMEOUT source result like a timeout: one diagnostic read', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => ({
        placed: false,
        sourceError: { code: 'PERSIST_TIMEOUT', message: 'queue' },
      }));
      await run(circuit);
      expect(after(/^schematic\.placeCbbCircuit$/).length).toBeLessThanOrEqual(1);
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
      expect(after(/^schematic\.placeCbbCircuit$/).map((c) => c.path)).toEqual([
        'SCH_PrimitiveComponent.getAllPrimitiveId',
      ]);
    });

    it('deletes only the fresh returned ids, per class, when a returned id is stale', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1'], ['SCH_PrimitiveWire', 'cw1']);
        return placed({ ...fullValue, primitiveIds: ['cc1', 'cw1', 'c0'] })();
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

    it('stops compensating at the first delete timeout: no further delete or read', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1'], ['SCH_PrimitiveWire', 'cw1']);
        return placed({ ...fullValue, primitiveIds: ['cc1', 'cw1', 'c0'] })();
      });
      design.overrides.set('SCH_PrimitiveComponent.delete', () => {
        throw timeoutError();
      });
      const out = await run(circuit);
      expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
      expect((out.errors as string[]).at(-1)).toMatch(
        /^BRIDGE_TIMEOUT: SCH_PrimitiveComponent\.delete/,
      );
      expect(after(/SCH_PrimitiveComponent\.delete$/)).toHaveLength(0);
    });

    it('treats a structured PERSIST_TIMEOUT delete result as a timeout', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1'], ['SCH_PrimitiveWire', 'cw1']);
        return placed({ ...fullValue, primitiveIds: ['cc1', 'cw1', 'c0'] })();
      });
      design.overrides.set('SCH_PrimitiveComponent.delete', () => ({
        ok: false,
        error: { code: 'PERSIST_TIMEOUT', message: 'queue' },
      }));
      const out = await run(circuit);
      expect(out.writeOutcome).toBe('unknown');
      expect(after(/SCH_PrimitiveComponent\.delete$/)).toHaveLength(0);
    });

    it('stops at an inventory timeout while settling', async () => {
      let reads = 0;
      design.overrides.set('SCH_PrimitiveBus.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw timeoutError();
        return [];
      });
      const out = await run(circuit);
      expect(out).toMatchObject({ writeOutcome: 'unknown', placement: { groupId: 'g1' } });
      expect(paths(/^SCH_PrimitiveBus\.getAllPrimitiveId$/)).toHaveLength(2);
      expect(design.calls.at(-1)!.path).toBe('SCH_PrimitiveBus.getAllPrimitiveId');
    });

    it('reports unknown and deletes nothing when a returned id cannot be mapped', async () => {
      design.overrides.set('schematic.placeCbbCircuit', () => {
        design.pendingCircuit.push(['SCH_PrimitiveComponent', 'cc1']);
        return placed({ ...fullValue, primitiveIds: ['cc1', 'ghost'] })();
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

    it('refuses before writing when the baseline inventory times out', async () => {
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

    it('recommends schematic_page and marks the circuit as a native stub', () => {
      const tool = registry.get(SCHEMATIC_TOOL)!;
      expect(tool.description).toMatch(/schematic page \(recommended\)/);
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
          complete: true,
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

    it('reports not_applied for false with complete, fully equal inventories', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => false);
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', candidateIds: [] });
    });

    it('refuses when no inventory class can be read at all', async () => {
      for (const cls of SCH_CLASSES) {
        design.overrides.set(`${cls}.getAllPrimitiveId`, () => {
          throw coded('METHOD_NOT_FOUND', 'No EasyEDA API implementation found');
        });
      }
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => false);
      const out = await run(page);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(writes()).toHaveLength(0);
    });

    it('never proves not_applied when a class getter is missing', async () => {
      design.overrides.set('SCH_PrimitiveObject.getAllPrimitiveId', () => {
        throw coded('METHOD_NOT_FOUND', 'No EasyEDA API implementation found');
      });
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => false);
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.readBack).toMatchObject({ complete: false });
      expect((out.errors as string[]).join()).toMatch(/INVENTORY_INCOMPLETE/);
    });

    it('treats a duplicate id after the call as incomplete, not as equal', async () => {
      design.sch.SCH_PrimitiveText = ['a', 'b'];
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        design.sch.SCH_PrimitiveText = ['b', 'b'];
        return false;
      });
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.readBack).toMatchObject({ complete: false });
    });

    it('reports unknown for false when any class changed, without deleting', async () => {
      design.overrides.set('SCH_PrimitiveComponent.placeCbbSchematicPage', () => {
        design.sch.SCH_PrimitiveObject!.push('o9');
        return false;
      });
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['o9'] });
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
      expect(after(/placeCbbSchematicPage/)).toHaveLength(1);
    });

    it('stops at a post-write inventory timeout', async () => {
      let reads = 0;
      design.overrides.set('SCH_PrimitiveWire.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw timeoutError();
        return [...design.sch.SCH_PrimitiveWire!];
      });
      const out = await run(page);
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).at(-1)).toMatch(/^BRIDGE_TIMEOUT: SCH_PrimitiveWire/);
      expect(design.calls.at(-1)!.path).toBe('SCH_PrimitiveWire.getAllPrimitiveId');
    });

    it('keeps an applied page unverified and flags an incomplete read-back', async () => {
      let reads = 0;
      design.overrides.set('SCH_PrimitiveWire.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw coded('NATIVE_CALL_FAILED', 'boom');
        return [...design.sch.SCH_PrimitiveWire!];
      });
      const out = await run(page);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(out.readBack).toMatchObject({ complete: false });
      expect((out.warnings as string[]).join()).toMatch(/INVENTORY_INCOMPLETE/);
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

    it('refuses before writing when the baseline times out or a PCB is focused', async () => {
      design.overrides.set('SCH_PrimitiveText.getAllPrimitiveId', () => {
        throw timeoutError();
      });
      expect((await run(page)).writeOutcome).toBe('not_attempted');
      design.overrides.delete('SCH_PrimitiveText.getAllPrimitiveId');
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
      expect((await run(page)).writeOutcome).toBe('not_attempted');
      expect(writes()).toHaveLength(0);
    });
  });

  describe('pcb', () => {
    const pcb = { ...base, target: 'pcb', ...apply };
    const groupPaths = () => paths(/^PCB_Document\./).map((c) => c.path);
    beforeEach(() => {
      design.focused = { uuid: 'board-1', documentType: 3, parentProjectUuid: 'proj-1' };
    });
    const withGroupApi = () => {
      design.overrides.set('PCB_Document.beginCommandGroup', () => ({ groupId: 'gi-1' }));
      design.overrides.set('PCB_Document.commitCommandGroup', () => true);
      design.overrides.set('PCB_Document.rollbackCommandGroup', () => true);
    };

    it('reports applied but unverified with candidates from every layout class', async () => {
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: false,
        candidateIds: ['u1', 'u2', 't1'],
        innerUuid: 'pcb-in',
        commandGroup: { mechanism: 'none' },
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
      for (const cls of ['PCB_PrimitiveVia', 'PCB_PrimitivePad', 'PCB_PrimitivePour']) {
        expect(paths(new RegExp(`^${cls}\\.getAllPrimitiveId$`))).toHaveLength(2);
      }
    });

    it('runs the placement inside its own command group and commits it', async () => {
      withGroupApi();
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        commandGroup: { mechanism: 'command-group', groupId: 'gi-1' },
      });
      const order = design.calls
        .map((c) => c.path)
        .filter((p) => /CommandGroup|placeCbbPcb/.test(p ?? ''));
      expect(order).toEqual([
        'PCB_Document.beginCommandGroup',
        'PCB_PrimitiveComponent.placeCbbPcb',
        'PCB_Document.commitCommandGroup',
      ]);
      expect(getOpenGroup('board-1')).toBeUndefined();
    });

    it('leaves its own group dangling on a placement timeout: no commit, rollback or read', async () => {
      withGroupApi();
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        throw timeoutError();
      });
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        commandGroup: { mechanism: 'command-group', groupId: 'gi-1' },
      });
      expect((out.errors as string[]).join()).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(after(/placeCbbPcb/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({ state: 'dangling', groupId: 'gi-1' });
    });

    it('joins an open external group, reserves its writer and marks it dangling on timeout', async () => {
      recordBegin('board-1', 'G1', 'user group', 'external');
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        throw timeoutError();
      });
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
      expect(groupPaths()).toEqual([]);
      expect(after(/placeCbbPcb/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({ state: 'dangling', groupId: 'G1' });
    });

    it('stays inside an open external group without begin or commit', async () => {
      recordBegin('board-1', 'G1', 'user group', 'external');
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        commandGroup: { mechanism: 'external-group', groupId: 'G1' },
      });
      expect(groupPaths()).toEqual([]);
      expect(getOpenGroup('board-1')).toMatchObject({ state: 'open', groupId: 'G1' });
    });

    it('refuses cleanly, even in preview, while a group on the PCB is still beginning', async () => {
      reserveGroup('board-1', 'other writer', 'internal');
      const out = await run({ ...base, target: 'pcb' });
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^COMMAND_GROUP_BUSY/);
      expect(writes()).toHaveLength(0);
    });

    it('refuses while another writer owns the PCB', async () => {
      recordBegin('board-1', 'gi-9', 'other writer', 'internal');
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[]).join()).toMatch(/COMMAND_GROUP_BUSY/);
      expect(writes()).toHaveLength(0);
    });

    it('marks its own group dangling when a read-back times out after the write', async () => {
      withGroupApi();
      let reads = 0;
      design.overrides.set('PCB_PrimitiveVia.getAllPrimitiveId', () => {
        reads += 1;
        if (reads > 1) throw timeoutError();
        return [];
      });
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
      expect(paths(/commitCommandGroup/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({ state: 'dangling' });
    });

    it('reports not_applied for false with complete, equal inventories', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => false);
      const out = await run(pcb);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', candidateIds: [] });
    });

    const routingOnly = () =>
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        design.pcbInv.PCB_PrimitiveLine!.push('t9');
        return false;
      });

    it('reports unknown for false when only routing geometry appeared and marks the PCB', async () => {
      routingOnly();
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        candidateIds: ['t9'],
        commandGroup: { mechanism: 'none', dangling: true },
      });
      expect((out.errors as string[]).join()).toMatch(/COMMAND_GROUP_DANGLING/);
      expect(paths(/\.delete$/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({
        owner: 'ungrouped-write',
        state: 'dangling',
      });
      const next = await run(pcb);
      expect(next.writeOutcome).toBe('not_attempted');
      expect((next.errors as string[])[0]).toMatch(/^COMMAND_GROUP_DANGLING/);
      expect(paths(/placeCbbPcb/)).toHaveLength(1);
    });

    it('neither commits nor rolls back its own group on an unknown placement (R6 #4)', async () => {
      withGroupApi();
      routingOnly();
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        candidateIds: ['t9'],
        commandGroup: { mechanism: 'command-group', groupId: 'gi-1', dangling: true },
      });
      expect(groupPaths()).toEqual(['PCB_Document.beginCommandGroup']);
      expect(paths(/\.delete$/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({
        groupId: 'gi-1',
        owner: 'internal',
        state: 'dangling',
      });
    });

    it('marks a joined external group dangling on an unknown placement (R6 #4)', async () => {
      recordBegin('board-1', 'G1', 'user group', 'external');
      routingOnly();
      const out = await run(pcb);
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        candidateIds: ['t9'],
        commandGroup: { mechanism: 'external-group', groupId: 'G1', dangling: true },
      });
      expect(groupPaths()).toEqual([]);
      expect(paths(/\.delete$/)).toHaveLength(0);
      expect(getOpenGroup('board-1')).toMatchObject({ groupId: 'G1', state: 'dangling' });
    });

    it('never proves not_applied when a layout class getter is missing', async () => {
      design.overrides.set('PCB_PrimitivePoured.getAllPrimitiveId', () => {
        throw coded('METHOD_NOT_FOUND', 'No EasyEDA API implementation found');
      });
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => false);
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
    });

    it('reports applied when true adds only tracks and vias', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        design.pcbInv.PCB_PrimitiveVia!.push('v1');
        return true;
      });
      const out = await run(pcb);
      expect(out).toMatchObject({ writeOutcome: 'applied', candidateIds: ['v1'] });
    });

    it('reports unknown when true arrives but nothing appears', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => true);
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
    });

    it('treats a timeout without a group as unknown with no further call', async () => {
      design.overrides.set('PCB_PrimitiveComponent.placeCbbPcb', () => {
        throw timeoutError();
      });
      const out = await run(pcb);
      expect(out.writeOutcome).toBe('unknown');
      expect(paths(/placeCbbPcb/)).toHaveLength(1);
      expect(after(/placeCbbPcb/)).toHaveLength(0);
    });

    it('refuses before writing when the baseline times out or a group dangles', async () => {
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
