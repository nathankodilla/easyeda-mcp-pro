import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import {
  failureOutcome,
  registerPcbSetupTools,
  type StepRun,
} from '../../../src/tools/L1_pcb_setup.js';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  getOpenGroup,
  recordBegin,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';

type Json = Record<string, unknown>;
type Fault = 'timeout' | 'unavailable' | 'false' | 'noop' | 'not_connected' | 'throw';

interface Layer {
  id: number;
  name: string;
  type: string;
  layerStatus: number;
}

/** Stateful stand-in for the native EasyEDA layer/DRC/routing API behind api.call. */
class FakeBoard {
  static readonly projectId = 'proj-setup';
  layers: Layer[] = [
    { id: 1, name: 'Top', type: 'SIGNAL', layerStatus: 1 },
    { id: 2, name: 'Bottom', type: 'SIGNAL', layerStatus: 1 },
    { id: 15, name: 'Inner1', type: 'SIGNAL', layerStatus: 0 },
    { id: 16, name: 'Inner2', type: 'SIGNAL', layerStatus: 0 },
    { id: 3, name: 'TopSilk', type: 'SILKSCREEN', layerStatus: 1 },
  ];
  nets = ['GND', 'VCC', 'USB_DP', 'USB_DN', 'CLK', 'D0', 'D1'];
  netClasses: Json[] = [{ name: 'default', nets: ['GND'], color: null }];
  eqGroups: Json[] = [];
  pairs: Json[] = [];
  tracks = 12;
  /** Non-copper PCB_PrimitiveLine rows (silkscreen) that pcb.listTracks also lists. */
  silkLines = 0;
  vias = 4;
  /** undefined = the @alpha getTheNumberOfCopperLayers is absent; a number overrides it. */
  nativeCopperCount: number | 'derived' | undefined = undefined;
  components = ['comp-1', 'comp-2'];
  faults = new Map<string, Fault>();
  calls: Array<{ path: string; args: unknown[]; timeoutMs?: number }> = [];
  pairsAsRecord = false;
  nextCustomId = 71;
  /** When set, addCustomLayer returns this without creating a layer (stale/malformed id). */
  addCustomLayerResult?: unknown;
  /** Test hook run after every native write (e.g. corrupt the layer list). */
  afterWrite?: (path: string) => void;
  /** Focused EasyEDA document (3 = PCB, 4 = footprint editor, 1 = schematic page). */
  focus: { uuid: string; documentType: number } = { uuid: 'pcb-setup', documentType: 3 };
  focusReads = 0;
  /** Guard values seen on every bridge call after the focus read. */
  guards: unknown[] = [];
  /** Test hook run before any native write reaches the guard (focus-switch race). */
  beforeWrite?: () => void;

  /** Mirrors document-target-guard.ts: a pinned call on another focused tab is refused. */
  private guard(params: Json): void {
    if (params.expectedPcbUuid === undefined) {
      this.guards.push(undefined);
      return;
    }
    this.guards.push(params.expectedPcbUuid);
    if (this.focus.documentType !== 3 || this.focus.uuid !== params.expectedPcbUuid) {
      throw Object.assign(new Error('Refusing: focused document changed'), {
        code: 'TARGET_DOCUMENT_MISMATCH',
      });
    }
  }

  private fault(path: string): void {
    const fault = this.faults.get(path);
    if (fault === 'timeout') {
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    }
    if (fault === 'unavailable') {
      throw Object.assign(new Error('No EasyEDA API implementation found'), {
        code: 'METHOD_NOT_FOUND',
      });
    }
    if (fault === 'not_connected') {
      throw Object.assign(new Error('Bridge not connected'), { code: 'BRIDGE_NOT_CONNECTED' });
    }
    if (fault === 'throw') throw new Error('native exploded');
  }

  private copperCount(): number {
    return this.layers.filter(
      (l) => (l.type === 'SIGNAL' || l.type === 'PLANE') && l.id <= 44 && l.layerStatus !== 0,
    ).length;
  }

  private nativeCopper(): number {
    // Mirrors api-runtime.ts: an absent native method is reported as METHOD_NOT_FOUND.
    if (this.nativeCopperCount === undefined) {
      throw Object.assign(new Error('No EasyEDA API implementation found'), {
        code: 'METHOD_NOT_FOUND',
      });
    }
    return this.nativeCopperCount === 'derived' ? this.copperCount() : this.nativeCopperCount;
  }

  private trackRows(params: Json): Json {
    const rows = [
      ...Array.from({ length: this.tracks }, (_, i) => ({ primitiveId: `t${i}`, layer: 1 })),
      ...Array.from({ length: this.silkLines }, (_, i) => ({ primitiveId: `s${i}`, layer: 3 })),
    ];
    const offset = Number(params.offset ?? 0);
    const limit = Number(params.limit ?? rows.length);
    this.trackPages += 1;
    return { total: rows.length, items: rows.slice(offset, offset + limit) };
  }

  trackPages = 0;

  private setCopper(count: number): boolean {
    this.layers = this.layers.filter(
      (l) => !((l.type === 'SIGNAL' || l.type === 'PLANE') && l.id >= 15),
    );
    for (let i = 0; i < count - 2; i += 1) {
      this.layers.push({ id: 15 + i, name: `Inner${i + 1}`, type: 'SIGNAL', layerStatus: 1 });
    }
    return true;
  }

  private find(list: Json[], name: unknown): Json | undefined {
    return list.find((g) => g.name === name);
  }

  private groupOps(list: Json[], op: string, args: unknown[]): boolean {
    const [name, second, third] = args as [string, unknown, unknown];
    if (op === 'create') {
      list.push({ name, nets: second, color: third });
      return true;
    }
    const group = this.find(list, name);
    if (!group) return false;
    if (op === 'delete') list.splice(list.indexOf(group), 1);
    if (op === 'rename') group.name = second;
    const nets = ([] as string[]).concat(second as string | string[]);
    if (op === 'add') (group.nets as string[]).push(...nets);
    if (op === 'remove') group.nets = (group.nets as string[]).filter((n) => !nets.includes(n));
    return true;
  }

  private pairOps(op: string, args: unknown[]): boolean {
    const [name, a, b] = args as [string, string, string];
    if (op === 'create') {
      this.pairs.push({ name, positiveNet: a, negativeNet: b });
      return true;
    }
    const pair = this.find(this.pairs, name);
    if (!pair) return false;
    if (op === 'delete') this.pairs.splice(this.pairs.indexOf(pair), 1);
    if (op === 'rename') pair.name = a;
    if (op === 'pos') pair.positiveNet = a;
    if (op === 'neg') pair.negativeNet = a;
    return true;
  }

  private mutating(path: string, args: unknown[]): unknown {
    const [first] = args;
    const table: Record<string, () => unknown> = {
      'PCB_Layer.setTheNumberOfCopperLayers': () => this.setCopper(first as number),
      'PCB_Layer.addCustomLayer': () => {
        if (this.addCustomLayerResult !== undefined) return this.addCustomLayerResult;
        const id = this.nextCustomId++;
        this.layers.push({ id, name: `Custom${id}`, type: 'CUSTOM', layerStatus: 1 });
        return id;
      },
      'PCB_Layer.modifyLayer': () => {
        const layer = this.layers.find((l) => l.id === first);
        if (layer) layer.name = (args[1] as { name: string }).name;
        return Boolean(layer);
      },
      'PCB_Drc.createNetClass': () => this.groupOps(this.netClasses, 'create', args),
      'PCB_Drc.deleteNetClass': () => this.groupOps(this.netClasses, 'delete', args),
      'PCB_Drc.modifyNetClassName': () => this.groupOps(this.netClasses, 'rename', args),
      'PCB_Drc.addNetToNetClass': () => this.groupOps(this.netClasses, 'add', args),
      'PCB_Drc.removeNetFromNetClass': () => this.groupOps(this.netClasses, 'remove', args),
      'PCB_Drc.createEqualLengthNetGroup': () => this.groupOps(this.eqGroups, 'create', args),
      'PCB_Drc.addNetToEqualLengthNetGroup': () => this.groupOps(this.eqGroups, 'add', args),
      'PCB_Drc.createDifferentialPair': () => this.pairOps('create', args),
      'PCB_Drc.deleteDifferentialPair': () => this.pairOps('delete', args),
      'PCB_Drc.modifyDifferentialPairName': () => this.pairOps('rename', args),
      'PCB_Drc.modifyDifferentialPairPositiveNet': () => this.pairOps('pos', args),
      'PCB_Drc.modifyDifferentialPairNegativeNet': () => this.pairOps('neg', args),
      'PCB_Document.fanout': () => {
        this.vias += 8;
        this.tracks += 8;
        return { accepted: true, jobId: 'job-1' };
      },
      'PCB_Document.clearRouting': () => {
        this.tracks = 0;
        this.vias = 0;
        return true;
      },
    };
    const handler = table[path];
    if (!handler) throw new Error(`FakeBoard: unmodelled write ${path}`);
    return handler();
  }

  private reading(path: string): unknown {
    const table: Record<string, () => unknown> = {
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: FakeBoard.projectId }),
      'PCB_Layer.getAllLayers': () => this.layers.map((l) => ({ ...l })),
      'PCB_Layer.getTheNumberOfCopperLayers': () => this.nativeCopper(),
      'PCB_Net.getAllNetsName': () => [...this.nets],
      'PCB_Drc.getAllNetClasses': () =>
        this.netClasses.map((g) => ({ ...g, nets: [...(g.nets as string[])] })),
      'PCB_Drc.getAllEqualLengthNetGroups': () =>
        this.eqGroups.map((g) => ({ ...g, nets: [...(g.nets as string[])] })),
      'PCB_Drc.getAllDifferentialPairs': () =>
        this.pairsAsRecord
          ? Object.fromEntries(this.pairs.map((p) => [String(p.name), { ...p, name: undefined }]))
          : this.pairs.map((p) => ({ ...p })),
    };
    const handler = table[path];
    if (!handler) throw new Error(`FakeBoard: unmodelled read ${path}`);
    return handler();
  }

  private isRead(path: string): boolean {
    return /\.(get|getAll)\w*$/.test(path);
  }

  apiCall(params: Json, opts?: { timeoutMs?: number }): Json {
    const path = String(params.path);
    const args = (params.args as unknown[]) ?? [];
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') {
      this.focusReads += 1;
      return { result: { ...this.focus, parentProjectUuid: FakeBoard.projectId } };
    }
    if (!this.isRead(path)) this.beforeWrite?.();
    this.guard(params);
    this.calls.push({ path, args, ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    this.fault(path);
    if (this.isRead(path)) return { result: this.reading(path) };
    const fault = this.faults.get(path);
    if (fault === 'noop') return { result: true };
    if (fault === 'false') return { result: false };
    const result = this.mutating(path, args);
    this.afterWrite?.(path);
    return { result };
  }

  bridge(method: string, params: Json, opts?: { timeoutMs?: number }): unknown {
    if (method === 'api.call') return this.apiCall(params, opts);
    this.guard(params);
    // Mirrors the extension: every pcb.list* read is scoped to the focused project.
    if (method.startsWith('pcb.list') && params.projectId !== FakeBoard.projectId) {
      throw new Error(`${method}: PCB project identity unavailable`);
    }
    if (method === 'pcb.listTracks') return this.trackRows(params);
    if (method === 'pcb.listVias') return { total: this.vias, items: [] };
    if (method === 'pcb.listComponents') {
      return {
        total: this.components.length,
        items: this.components.map((primitiveId) => ({ primitiveId })),
      };
    }
    throw new Error(`unexpected bridge method ${method}`);
  }

  writes(): string[] {
    return this.calls.filter((c) => !this.isRead(c.path)).map((c) => c.path);
  }

  copper(): number {
    return this.copperCount();
  }
}

function contextFor(board: FakeBoard): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown, opts?: { timeoutMs?: number }) =>
    board.bridge(method, (params ?? {}) as Json, opts),
  );
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
}

describe('PCB setup tools', () => {
  let registry: ToolRegistry;
  let board: FakeBoard;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    const parsed = tool.inputSchema.parse(input);
    return (await tool.handler(ctx, parsed)) as Json;
  }

  const apply = { mode: 'apply', confirmWrite: true };

  beforeEach(() => {
    // An unknown verdict leaves a session-scoped ungrouped-write dangling marker.
    resetPcbCommandGroupsForTests();
    registry = new ToolRegistry();
    registerPcbSetupTools(registry);
    board = new FakeBoard();
    ctx = contextFor(board);
  });

  describe('registration', () => {
    it('registers the seven stream E tools with guarded metadata', () => {
      const expected: Record<string, { risk: string; destructive: boolean }> = {
        easyeda_pcb_set_copper_layer_count: { risk: 'high', destructive: true },
        easyeda_pcb_add_custom_layer: { risk: 'medium', destructive: false },
        easyeda_pcb_manage_net_class: { risk: 'high', destructive: true },
        easyeda_pcb_manage_differential_pair: { risk: 'high', destructive: true },
        easyeda_pcb_manage_equal_length_group: { risk: 'high', destructive: true },
        easyeda_pcb_fanout: { risk: 'high', destructive: true },
        easyeda_pcb_clear_routing: { risk: 'high', destructive: true },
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
        expect(tool?.annotations.destructiveHint).toBe(meta.destructive);
        expect(tool?.annotations.readOnlyHint).toBe(false);
        expect(tool?.description.length).toBeGreaterThanOrEqual(24);
        expect(tool?.description.length).toBeLessThanOrEqual(320);
        expect(tool?.description).not.toMatch(/live[- ]verified|verified live/i);
      }
      expect(registry.get('easyeda_pcb_set_copper_layer_count')?.inputSchema.shape).toHaveProperty(
        'expectedPcbUuid',
      );
    });

    it('requires confirmWrite for apply through the registry but allows preview', async () => {
      const tool = registry.get('easyeda_pcb_clear_routing')!;
      const refused = await handleRegisteredToolCall(tool, ctx, { mode: 'apply' }, undefined);
      expect(JSON.stringify(refused)).toContain('CONFIRM_WRITE_REQUIRED');
      expect(board.calls).toHaveLength(0);
      const preview = await handleRegisteredToolCall(tool, ctx, { mode: 'preview' }, undefined);
      expect(preview.structuredContent).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
      });
    });
  });

  describe('easyeda_pcb_set_copper_layer_count', () => {
    const name = 'easyeda_pcb_set_copper_layer_count';

    it('rejects odd counts before any bridge call', async () => {
      const out = await run(name, { ...apply, layerCount: 3 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('INVALID_LAYER_COUNT');
      expect(board.calls).toHaveLength(0);
    });

    it('rejects out-of-range counts at the schema', () => {
      const tool = registry.get(name)!;
      expect(tool.inputSchema.safeParse({ layerCount: 34 }).success).toBe(false);
      expect(tool.inputSchema.safeParse({ layerCount: 0 }).success).toBe(false);
    });

    it('previews without writing and shows the native plan', async () => {
      const out = await run(name, { layerCount: 4 });
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        verified: false,
        preflight: { ok: true, problems: [] },
        plan: [{ path: 'PCB_Layer.setTheNumberOfCopperLayers', args: [4] }],
        evidence: { contract: 'pro-api-types@0.4.33', liveVerified: false },
      });
      expect(out.readBack).toMatchObject({ before: { copperLayerCount: 2 } });
      expect(board.writes()).toEqual([]);
    });

    it('applies, ignores disabled inner layers and verifies by read-back', async () => {
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, errors: [] });
      expect(board.copper()).toBe(4);
      const write = board.calls.find((c) => c.path === 'PCB_Layer.setTheNumberOfCopperLayers');
      expect(write?.timeoutMs).toBe(60_000);
      expect(out.readBack).toMatchObject({
        before: { copperLayerCount: 2 },
        after: { copperLayerCount: 4 },
      });
    });

    it('refuses a reduction unless allowReduction is set', async () => {
      await run(name, { ...apply, layerCount: 4 });
      board.calls = [];
      const refused = await run(name, { ...apply, layerCount: 2 });
      expect(refused).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((refused.errors as string[])[0]).toContain('REDUCTION_NOT_ACKNOWLEDGED');
      expect(board.writes()).toEqual([]);
      const allowed = await run(name, { ...apply, layerCount: 2, allowReduction: true });
      expect(allowed).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.copper()).toBe(2);
    });

    it('counts enabled PLANE inner layers, so a 6-layer plane stack-up needs allowReduction', async () => {
      board.layers = [
        { id: 1, name: 'Top', type: 'SIGNAL', layerStatus: 1 },
        { id: 2, name: 'Bottom', type: 'SIGNAL', layerStatus: 1 },
        { id: 15, name: 'GND1', type: 'PLANE', layerStatus: 1 },
        { id: 16, name: 'PWR', type: 'PLANE', layerStatus: 1 },
        { id: 17, name: 'GND2', type: 'PLANE', layerStatus: 2 },
        { id: 18, name: 'GND3', type: 'PLANE', layerStatus: 1 },
        { id: 19, name: 'Unused', type: 'PLANE', layerStatus: 0 },
        { id: 3, name: 'TopSilk', type: 'SILKSCREEN', layerStatus: 1 },
      ];
      const refused = await run(name, { ...apply, layerCount: 4 });
      expect(refused).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((refused.errors as string[])[0]).toContain('REDUCTION_NOT_ACKNOWLEDGED: 6 -> 4');
      expect(refused.readBack).toMatchObject({
        before: { copperLayerCount: 6, copperLayerCountSource: 'getAllLayers' },
      });
      expect(board.writes()).toEqual([]);
    });

    it('prefers the native copper layer counter when it answers', async () => {
      board.nativeCopperCount = 6;
      const refused = await run(name, { ...apply, layerCount: 4 });
      expect((refused.errors as string[])[0]).toContain('REDUCTION_NOT_ACKNOWLEDGED: 6 -> 4');
      expect(refused.readBack).toMatchObject({
        before: { copperLayerCount: 6, copperLayerCountSource: 'getTheNumberOfCopperLayers' },
      });
      board.nativeCopperCount = 'derived';
      const applied = await run(name, { ...apply, layerCount: 4 });
      expect(applied).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(applied.readBack).toMatchObject({
        after: { copperLayerCount: 4, copperLayerCountSource: 'getTheNumberOfCopperLayers' },
      });
    });

    it('refuses a malformed native counter reply instead of falling back (codex-r6 #18)', async () => {
      board.nativeCopperCount = 0;
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('NATIVE_RESULT_INVALID');
      expect(board.writes()).toEqual([]);
    });

    it('rejects a no-op change', async () => {
      const out = await run(name, { ...apply, layerCount: 2 });
      expect((out.errors as string[])[0]).toContain('NO_CHANGE');
      expect(board.writes()).toEqual([]);
    });

    it('reports verified=false and unknown outcome when read-back disagrees', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'noop');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('READ_BACK_MISMATCH');
    });

    it('treats a native false as not applied', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'false');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
      expect((out.errors as string[])[0]).toContain('NATIVE_REJECTED');
    });

    it('reports unknown on timeout, reads back once and never retries', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'timeout');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('BRIDGE_TIMEOUT');
      expect(
        board.calls.filter((c) => c.path === 'PCB_Layer.setTheNumberOfCopperLayers'),
      ).toHaveLength(1);
      expect(out.readBack).toMatchObject({ after: { copperLayerCount: 2 } });
    });

    it('reports not_attempted when the native method is unavailable', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'unavailable');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('reports not_attempted when the bridge refused before sending', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'not_connected');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('BRIDGE_NOT_SENT');
    });

    it('fails closed when the pre-write state read is unavailable', async () => {
      board.faults.set('PCB_Layer.getAllLayers', 'unavailable');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_API_UNAVAILABLE');
      expect(board.writes()).toEqual([]);
    });

    it('requires confirmWrite for apply', async () => {
      const out = await run(name, { mode: 'apply', layerCount: 4 });
      expect((out.errors as string[])[0]).toContain('CONFIRM_WRITE_REQUIRED');
      expect(board.calls).toHaveLength(0);
    });
  });

  describe('easyeda_pcb_add_custom_layer', () => {
    const name = 'easyeda_pcb_add_custom_layer';

    it('previews without writing', async () => {
      const out = await run(name, { name: 'Notes' });
      expect(out).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted' });
      expect((out.plan as Array<{ path: string }>).map((s) => s.path)).toEqual([
        'PCB_Layer.addCustomLayer',
        'PCB_Layer.modifyLayer',
      ]);
      expect(board.writes()).toEqual([]);
    });

    it('adds and renames the layer, then verifies via the layer list', async () => {
      const out = await run(name, { ...apply, name: 'Notes' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.layers.find((l) => l.id === 71)?.name).toBe('Notes');
      expect(board.calls.find((c) => c.path === 'PCB_Layer.modifyLayer')?.args).toEqual([
        71,
        { name: 'Notes' },
      ]);
    });

    it('works without a name', async () => {
      const out = await run(name, apply);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.writes()).toEqual(['PCB_Layer.addCustomLayer']);
    });

    it('rejects a name already used by a layer', async () => {
      const out = await run(name, { ...apply, name: 'Top' });
      expect((out.errors as string[])[0]).toContain('LAYER_NAME_EXISTS');
      expect(board.writes()).toEqual([]);
    });

    it('rejects when the custom layer limit is reached', async () => {
      for (let i = 0; i < 30; i += 1) {
        board.layers.push({ id: 100 + i, name: `C${i}`, type: 'CUSTOM', layerStatus: 1 });
      }
      const out = await run(name, apply);
      expect((out.errors as string[])[0]).toContain('CUSTOM_LAYER_LIMIT');
    });

    it('treats an undefined layer id as not applied', async () => {
      board.faults.set('PCB_Layer.addCustomLayer', 'false');
      const out = await run(name, apply);
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
    });

    it('reports a partial write when the rename step fails', async () => {
      board.faults.set('PCB_Layer.modifyLayer', 'false');
      const out = await run(name, { ...apply, name: 'Notes' });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[]).join('\n')).toContain('PARTIAL_WRITE');
      expect(out.readBack).toMatchObject({ results: [71, false] });
    });
  });

  describe('easyeda_pcb_manage_net_class', () => {
    const name = 'easyeda_pcb_manage_net_class';

    it('previews a create without writing', async () => {
      const out = await run(name, { action: 'create', name: 'Power', nets: ['VCC', 'GND'] });
      expect(out).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted' });
      expect(out.plan).toEqual([
        { path: 'PCB_Drc.createNetClass', args: ['Power', ['VCC', 'GND'], null] },
      ]);
      expect(board.writes()).toEqual([]);
    });

    it('creates a class with a color and verifies membership', async () => {
      const color = { r: 255, g: 0, b: 0, alpha: 1 };
      const out = await run(name, {
        ...apply,
        action: 'create',
        name: 'Power',
        nets: ['VCC'],
        color,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, errors: [] });
      expect(board.calls.find((c) => c.path === 'PCB_Drc.createNetClass')?.args).toEqual([
        'Power',
        ['VCC'],
        color,
      ]);
    });

    it('rejects nets that do not exist on the board', async () => {
      const out = await run(name, {
        ...apply,
        action: 'create',
        name: 'Power',
        nets: ['VCC', 'NOPE'],
      });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', preflight: { ok: false } });
      expect((out.errors as string[])[0]).toBe('UNKNOWN_NET: not found on this PCB: NOPE');
      expect(board.writes()).toEqual([]);
    });

    it('rejects an existing name, a missing group and the built-in class', async () => {
      const dup = await run(name, { ...apply, action: 'create', name: 'default', nets: [] });
      expect((dup.errors as string[]).join()).toContain('GROUP_EXISTS');
      const missing = await run(name, { ...apply, action: 'delete', name: 'Ghost' });
      expect((missing.errors as string[])[0]).toContain('GROUP_NOT_FOUND');
      const builtIn = await run(name, { ...apply, action: 'delete', name: 'default' });
      expect((builtIn.errors as string[])[0]).toContain('RESERVED_NAME');
      expect(board.writes()).toEqual([]);
    });

    it('adds and removes nets with read-back', async () => {
      await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      const added = await run(name, { ...apply, action: 'add_nets', name: 'Power', nets: ['CLK'] });
      expect(added).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.netClasses[1]?.nets).toEqual(['VCC', 'CLK']);
      const removed = await run(name, {
        ...apply,
        action: 'remove_nets',
        name: 'Power',
        nets: ['VCC'],
      });
      expect(removed).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.netClasses[1]?.nets).toEqual(['CLK']);
    });

    it('rejects add of a current member and removal of a non-member', async () => {
      await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      const already = await run(name, {
        ...apply,
        action: 'add_nets',
        name: 'Power',
        nets: ['VCC'],
      });
      expect((already.errors as string[])[0]).toContain('ALREADY_MEMBER');
      const absent = await run(name, {
        ...apply,
        action: 'remove_nets',
        name: 'Power',
        nets: ['CLK'],
      });
      expect((absent.errors as string[])[0]).toContain('NOT_A_MEMBER');
    });

    it('renames and deletes', async () => {
      await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      const renamed = await run(name, {
        ...apply,
        action: 'rename',
        name: 'Power',
        newName: 'Rails',
      });
      expect(renamed).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.netClasses.map((c) => c.name)).toEqual(['default', 'Rails']);
      const noNew = await run(name, { ...apply, action: 'rename', name: 'Rails' });
      expect((noNew.errors as string[])[0]).toContain('MISSING_FIELD');
      const deleted = await run(name, { ...apply, action: 'delete', name: 'Rails' });
      expect(deleted).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('flags a read-back mismatch as unverified', async () => {
      board.faults.set('PCB_Drc.createNetClass', 'noop');
      const out = await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('READ_BACK_MISMATCH');
    });

    it('falls back to the deprecated net-name reader when needed', async () => {
      board.faults.set('PCB_Net.getAllNetsName', 'unavailable');
      const original = board.reading.bind(board) as (p: string) => unknown;
      (board as unknown as { reading: (p: string) => unknown }).reading = (p: string) =>
        p === 'PCB_Net.getAllNetName' ? ['VCC'] : original(p);
      const out = await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('reports unknown on timeout without retrying', async () => {
      board.faults.set('PCB_Drc.createNetClass', 'timeout');
      const out = await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(board.calls.filter((c) => c.path === 'PCB_Drc.createNetClass')).toHaveLength(1);
    });

    it('reports not_attempted when the native API is unavailable', async () => {
      board.faults.set('PCB_Drc.createNetClass', 'unavailable');
      const out = await run(name, { ...apply, action: 'create', name: 'Power', nets: ['VCC'] });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
    });
  });

  describe('easyeda_pcb_manage_equal_length_group', () => {
    const name = 'easyeda_pcb_manage_equal_length_group';

    it('creates a group with the equal-length natives and verifies', async () => {
      const out = await run(name, { ...apply, action: 'create', name: 'Bus', nets: ['D0', 'D1'] });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.writes()).toEqual(['PCB_Drc.createEqualLengthNetGroup']);
      const add = await run(name, { ...apply, action: 'add_nets', name: 'Bus', nets: ['CLK'] });
      expect(add).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.writes()).toContain('PCB_Drc.addNetToEqualLengthNetGroup');
    });

    it('rejects unknown nets and duplicates', async () => {
      const out = await run(name, {
        ...apply,
        action: 'create',
        name: 'Bus',
        nets: ['D0', 'D0', 'X'],
      });
      const text = (out.errors as string[]).join('\n');
      expect(text).toContain('UNKNOWN_NET');
      expect(text).toContain('DUPLICATE_NET');
      expect(board.writes()).toEqual([]);
    });
  });

  describe('easyeda_pcb_manage_differential_pair', () => {
    const name = 'easyeda_pcb_manage_differential_pair';
    const create = {
      ...apply,
      action: 'create',
      name: 'USB',
      positiveNet: 'USB_DP',
      negativeNet: 'USB_DN',
    };

    it('creates a pair and verifies it', async () => {
      const out = await run(name, create);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.pairs).toEqual([{ name: 'USB', positiveNet: 'USB_DP', negativeNet: 'USB_DN' }]);
    });

    it('previews without writing', async () => {
      const out = await run(name, { ...create, mode: 'preview' });
      expect(out).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted' });
      expect(board.writes()).toEqual([]);
    });

    it('rejects unknown nets, identical nets and nets already paired', async () => {
      const unknown = await run(name, { ...create, positiveNet: 'NOPE' });
      expect((unknown.errors as string[])[0]).toContain('UNKNOWN_NET');
      const same = await run(name, { ...create, negativeNet: 'USB_DP' });
      expect((same.errors as string[]).join()).toContain('SAME_NET');
      await run(name, create);
      const busy = await run(name, { ...create, name: 'USB2' });
      expect((busy.errors as string[]).join()).toContain('NET_IN_OTHER_PAIR');
      expect(board.pairs).toHaveLength(1);
    });

    it('requires both nets on create', async () => {
      const out = await run(name, {
        ...apply,
        action: 'create',
        name: 'USB',
        positiveNet: 'USB_DP',
      });
      expect((out.errors as string[])[0]).toContain('MISSING_FIELD');
    });

    it('renames, changes nets with two native calls, then deletes', async () => {
      await run(name, create);
      const renamed = await run(name, { ...apply, action: 'rename', name: 'USB', newName: 'USB0' });
      expect(renamed).toMatchObject({ writeOutcome: 'applied', verified: true });
      const set = await run(name, {
        ...apply,
        action: 'set_nets',
        name: 'USB0',
        positiveNet: 'D0',
        negativeNet: 'D1',
      });
      expect(set).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.writes().slice(-2)).toEqual([
        'PCB_Drc.modifyDifferentialPairPositiveNet',
        'PCB_Drc.modifyDifferentialPairNegativeNet',
      ]);
      const deleted = await run(name, { ...apply, action: 'delete', name: 'USB0' });
      expect(deleted).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.pairs).toEqual([]);
    });

    it('rejects polarity swaps and empty set_nets', async () => {
      await run(name, create);
      const swap = await run(name, {
        ...apply,
        action: 'set_nets',
        name: 'USB',
        positiveNet: 'USB_DN',
      });
      expect((swap.errors as string[]).join()).toContain('SWAP_UNSUPPORTED');
      const empty = await run(name, { ...apply, action: 'set_nets', name: 'USB' });
      expect((empty.errors as string[])[0]).toContain('MISSING_FIELD');
    });

    it('reports a partial write when the second set_nets call fails', async () => {
      await run(name, create);
      board.faults.set('PCB_Drc.modifyDifferentialPairNegativeNet', 'false');
      const out = await run(name, {
        ...apply,
        action: 'set_nets',
        name: 'USB',
        positiveNet: 'D0',
        negativeNet: 'D1',
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[]).join()).toContain('PARTIAL_WRITE');
      expect(board.pairs[0]?.positiveNet).toBe('D0');
    });

    it('accepts the record-shaped getAllDifferentialPairs result', async () => {
      board.pairsAsRecord = true;
      await run(name, create);
      const out = await run(name, { ...apply, action: 'delete', name: 'USB' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('fails closed on an unreadable pair list', async () => {
      (board as unknown as { pairs: unknown }).pairs = [{ name: 1 }];
      const out = await run(name, create);
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_RESULT_INVALID');
    });
  });

  describe('easyeda_pcb_fanout', () => {
    const name = 'easyeda_pcb_fanout';
    const base = { componentIds: ['comp-1'], fanoutType: 'BGA' };

    it('previews without writing', async () => {
      const out = await run(name, base);
      expect(out).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted' });
      expect(out.readBack).toMatchObject({ before: { tracks: 12, vias: 4 } });
      expect(board.writes()).toEqual([]);
    });

    it('applies with exact options, a long timeout and count read-back', async () => {
      const out = await run(name, {
        ...apply,
        ...base,
        operationType: 'Add',
        bgaFanoutDirect: '45',
        track: { widthRuleType: 'Custom', width: 6 },
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      const call = board.calls.find((c) => c.path === 'PCB_Document.fanout');
      expect(call?.timeoutMs).toBe(60_000);
      expect(call?.args).toEqual([
        {
          componentIds: ['comp-1'],
          fanoutType: 'BGA',
          operationType: 'Add',
          bgaFanoutDirect: '45',
          track: { widthRuleType: 'Custom', width: 6 },
        },
      ]);
      expect(out.readBack).toMatchObject({
        before: { tracks: 12, vias: 4 },
        after: { tracks: 20, vias: 12 },
      });
    });

    it('counts only copper track segments, not silkscreen lines', async () => {
      board.silkLines = 7;
      const out = await run(name, { ...apply, ...base });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(out.readBack).toMatchObject({
        before: { tracks: 12, vias: 4 },
        after: { tracks: 20, vias: 12 },
      });
    });

    it('rejects unknown component ids before writing', async () => {
      const out = await run(name, {
        ...apply,
        componentIds: ['comp-1', 'ghost'],
        fanoutType: 'BGA',
      });
      expect((out.errors as string[])[0]).toBe('UNKNOWN_COMPONENT: ghost');
      expect(board.writes()).toEqual([]);
    });

    it('rejects incomplete custom options', async () => {
      const out = await run(name, {
        ...apply,
        ...base,
        viaPadSpacingType: 'Custom',
        track: { widthRuleType: 'Custom' },
        via: { type: 'Blind', sizeType: 'Custom', outsideDiameter: 10, insideDiameter: 12 },
      });
      const text = (out.errors as string[]).join('\n');
      expect(text).toContain('viaPadSpacing');
      expect(text).toContain('track.width');
      expect(text).toContain('blindName');
      expect(text).toContain('insideDiameter must be smaller');
    });

    it('treats accepted=false as not applied', async () => {
      board.faults.set('PCB_Document.fanout', 'false');
      const out = await run(name, { ...apply, ...base });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
    });

    it('flags counts that contradict the requested operation', async () => {
      const real = board.apiCall.bind(board);
      board.apiCall = (params, opts) =>
        params.path === 'PCB_Document.fanout'
          ? (real({ ...params, path: 'PCB_Document.clearRouting' }, opts),
            { result: { accepted: true } })
          : real(params, opts);
      board.tracks = 5;
      board.vias = 0;
      const out = await run(name, { ...apply, ...base });
      // clearRouting stand-in emptied the board, so counts dropped but an Add was requested.
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('READ_BACK_MISMATCH');
    });

    it('reports unknown on timeout', async () => {
      board.faults.set('PCB_Document.fanout', 'timeout');
      const out = await run(name, { ...apply, ...base });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(board.calls.filter((c) => c.path === 'PCB_Document.fanout')).toHaveLength(1);
    });

    it('reports not_attempted when fanout is missing from the runtime', async () => {
      board.faults.set('PCB_Document.fanout', 'unavailable');
      const out = await run(name, { ...apply, ...base });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('validates the schema', () => {
      const schema = registry.get(name)!.inputSchema;
      expect(schema.safeParse({ componentIds: [], fanoutType: 'BGA' }).success).toBe(false);
      expect(schema.safeParse({ componentIds: ['a'], fanoutType: 'Sideways' }).success).toBe(false);
    });
  });

  describe('easyeda_pcb_clear_routing', () => {
    const name = 'easyeda_pcb_clear_routing';

    it('only exposes the all scope', () => {
      const schema = registry.get(name)!.inputSchema;
      expect(schema.safeParse({ scope: 'net' }).success).toBe(false);
      expect(schema.safeParse({ scope: 'connection' }).success).toBe(false);
      expect(schema.safeParse({}).success).toBe(true);
    });

    it('previews counts without writing', async () => {
      const out = await run(name, {});
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        plan: [{ path: 'PCB_Document.clearRouting', args: ['all'] }],
      });
      expect(out.readBack).toMatchObject({ before: { tracks: 12, vias: 4 } });
      expect(board.writes()).toEqual([]);
    });

    it('needs the routing-loss acknowledgement to apply', async () => {
      const out = await run(name, apply);
      expect((out.errors as string[])[0]).toContain('ACKNOWLEDGEMENT_REQUIRED');
      expect(board.calls).toHaveLength(0);
    });

    it('clears routing and verifies the counts dropped', async () => {
      const out = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(out.readBack).toMatchObject({
        before: { tracks: 12, vias: 4 },
        after: { tracks: 0, vias: 0 },
      });
      expect(board.calls.find((c) => c.path === 'PCB_Document.clearRouting')).toMatchObject({
        args: ['all'],
        timeoutMs: 60_000,
      });
    });

    it('rejects when there is nothing to clear', async () => {
      board.tracks = 0;
      board.vias = 0;
      const out = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect((out.errors as string[])[0]).toContain('NOTHING_TO_CLEAR');
      expect(board.writes()).toEqual([]);
    });

    it('treats a board with only silkscreen lines as nothing to clear', async () => {
      board.tracks = 0;
      board.vias = 0;
      board.silkLines = 9;
      const out = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect((out.errors as string[])[0]).toContain('NOTHING_TO_CLEAR');
      expect(board.writes()).toEqual([]);
    });

    it('pages through long line lists and keeps the copper count exact', async () => {
      board.tracks = 1_500;
      board.silkLines = 700;
      const out = await run(name, {});
      expect(out.readBack).toMatchObject({ before: { tracks: 1_500, vias: 4 } });
      expect(board.trackPages).toBe(3);
    });

    it('fails closed when the line total changes across pages', async () => {
      board.tracks = 1_500;
      const real = board.bridge.bind(board);
      board.bridge = (method, params, opts) => {
        const reply = real(method, params, opts) as Json;
        if (method === 'pcb.listTracks' && Number(params.offset) === 0) board.tracks += 1;
        return reply;
      };
      const out = await run(name, {});
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_RESULT_INVALID');
    });

    it('flags unchanged counts as a read-back mismatch', async () => {
      board.faults.set('PCB_Document.clearRouting', 'noop');
      const out = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('reports unknown on timeout and not_attempted when unavailable', async () => {
      board.faults.set('PCB_Document.clearRouting', 'timeout');
      const timed = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect(timed).toMatchObject({ writeOutcome: 'unknown', verified: false });
      board.faults.set('PCB_Document.clearRouting', 'unavailable');
      const missing = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect(missing).toMatchObject({ writeOutcome: 'not_attempted' });
    });

    it('reports a native failure other than timeout as unknown', async () => {
      board.faults.set('PCB_Document.clearRouting', 'throw');
      const out = await run(name, { ...apply, acknowledgeRoutingLoss: true });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('NATIVE_CALL_FAILED');
    });
  });

  describe('target document pinning (review M1)', () => {
    const footprint = { uuid: 'fp-1', documentType: 4 };
    const applyCases: Array<[string, Json]> = [
      ['easyeda_pcb_set_copper_layer_count', { ...apply, layerCount: 4 }],
      ['easyeda_pcb_add_custom_layer', { ...apply, name: 'Fab' }],
      ['easyeda_pcb_manage_net_class', { ...apply, action: 'create', name: 'PWR', nets: ['VCC'] }],
      [
        'easyeda_pcb_manage_differential_pair',
        { ...apply, action: 'create', name: 'USB', positiveNet: 'USB_DP', negativeNet: 'USB_DN' },
      ],
      [
        'easyeda_pcb_manage_equal_length_group',
        { ...apply, action: 'create', name: 'DATA', nets: ['D0', 'D1'] },
      ],
      ['easyeda_pcb_fanout', { ...apply, componentIds: ['comp-1'], fanoutType: 'BGA' }],
      ['easyeda_pcb_clear_routing', { ...apply, acknowledgeRoutingLoss: true }],
    ];

    it.each(applyCases)(
      '%s refuses a focused footprint editor without reading or writing',
      async (name, input) => {
        board.focus = footprint;
        const out = await run(name, input);
        expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
        expect((out.errors as string[])[0]).toContain('TARGET_DOCUMENT_MISMATCH');
        expect(board.calls).toEqual([]);
        expect(board.writes()).toEqual([]);
      },
    );

    it.each(applyCases)('%s pins the focused PCB on every bridge call', async (name, input) => {
      const out = await run(name, input);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.focusReads).toBe(1);
      expect(board.guards.length).toBeGreaterThan(0);
      expect(new Set(board.guards)).toEqual(new Set(['pcb-setup']));
    });

    it('uses the caller expectedPcbUuid without a focus read', async () => {
      const tool = registry.get('easyeda_pcb_set_copper_layer_count')!;
      const out = (await tool.handler(ctx, {
        ...apply,
        layerCount: 4,
        expectedPcbUuid: 'pcb-setup',
      })) as Json;
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.focusReads).toBe(0);
      expect(new Set(board.guards)).toEqual(new Set(['pcb-setup']));
    });

    it.each([
      ['easyeda_pcb_fanout', { ...apply, componentIds: ['comp-1'], fanoutType: 'BGA' }],
      ['easyeda_pcb_clear_routing', { ...apply, acknowledgeRoutingLoss: true }],
    ] as Array<[string, Json]>)(
      '%s: a tab switch after the pre-read is refused at the write (not_attempted)',
      async (name, input) => {
        board.beforeWrite = () => {
          board.focus = footprint;
        };
        const before = { tracks: board.tracks, vias: board.vias };
        const out = await run(name, input);
        expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
        expect({ tracks: board.tracks, vias: board.vias }).toEqual(before);
        expect((out.errors as string[])[0]).toContain('TARGET_DOCUMENT_MISMATCH');
      },
    );
  });

  describe('failureOutcome (review LM3)', () => {
    const rejected: StepRun = {
      results: [false],
      failure: { index: 0, kind: 'rejected', error: false },
    };
    const state = { copperLayerCount: 2, layers: [{ id: 1 }, { id: 2 }] };

    it('is not_applied only when native refused and the post-state deep-equals the pre-state', () => {
      expect(failureOutcome(rejected, state, structuredClone(state))).toBe('not_applied');
    });

    it('is unknown when the post-state changed, even if it differs from the target', () => {
      expect(failureOutcome(rejected, state, { ...state, copperLayerCount: 6 })).toBe('unknown');
    });

    it('is unknown when the post-state could not be read', () => {
      expect(failureOutcome(rejected, state, undefined)).toBe('unknown');
    });

    it('is unknown after a native exception or timeout even with unchanged state', () => {
      const threw: StepRun = {
        results: [],
        failure: { index: 0, kind: 'threw', error: new Error('native exploded') },
      };
      expect(failureOutcome(threw, state, structuredClone(state))).toBe('unknown');
    });

    it('is not_attempted when the first call was refused by the focused-document guard', () => {
      const refused: StepRun = {
        results: [],
        failure: {
          index: 0,
          kind: 'threw',
          error: Object.assign(new Error('refused'), { code: 'TARGET_DOCUMENT_MISMATCH' }),
        },
      };
      expect(failureOutcome(refused, state, undefined)).toBe('not_attempted');
    });

    it('reports a partial write whose post-state changed as unknown with both states', async () => {
      board.faults.set('PCB_Layer.modifyLayer', 'false');
      const out = await run('easyeda_pcb_add_custom_layer', { ...apply, name: 'Fab' });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.readBack).toMatchObject({ before: { layerCount: 5 }, after: { layerCount: 6 } });
    });
  });

  describe('codex-r4 #16: bounded read-back after a timeout', () => {
    /** Every bridge request (api.call path or pcb.list* method) after the timed-out write. */
    function callsAfter(write: string): string[] {
      const all = (ctx.bridge.call as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
        ([method, params]) =>
          method === 'api.call' ? String((params as Json).path) : String(method),
      );
      return all.slice(all.indexOf(write) + 1);
    }

    it('fanout: skips the multi-call read-back after a timeout', async () => {
      board.faults.set('PCB_Document.fanout', 'timeout');
      const out = await run('easyeda_pcb_fanout', {
        ...apply,
        componentIds: ['comp-1'],
        fanoutType: 'BGA',
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(callsAfter('PCB_Document.fanout')).toEqual([]);
      expect((out.errors as string[]).join(' ')).toContain('READ_BACK_SKIPPED');
    });

    it('clear routing: skips the paged read-back after a timeout', async () => {
      board.faults.set('PCB_Document.clearRouting', 'timeout');
      const out = await run('easyeda_pcb_clear_routing', {
        ...apply,
        acknowledgeRoutingLoss: true,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(callsAfter('PCB_Document.clearRouting')).toEqual([]);
    });

    it('net class: skips the two-call read-back after a timeout', async () => {
      board.faults.set('PCB_Drc.createNetClass', 'timeout');
      await run('easyeda_pcb_manage_net_class', {
        ...apply,
        action: 'create',
        name: 'Power',
        nets: ['VCC'],
      });
      expect(callsAfter('PCB_Drc.createNetClass')).toEqual([]);
    });

    it('copper layers: one getAllLayers diagnostic call after a timeout', async () => {
      board.faults.set('PCB_Layer.setTheNumberOfCopperLayers', 'timeout');
      const out = await run('easyeda_pcb_set_copper_layer_count', { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(callsAfter('PCB_Layer.setTheNumberOfCopperLayers')).toEqual([
        'PCB_Layer.getAllLayers',
      ]);
    });

    it('custom layer: one getAllLayers diagnostic call after a timeout', async () => {
      board.faults.set('PCB_Layer.addCustomLayer', 'timeout');
      const out = await run('easyeda_pcb_add_custom_layer', { ...apply });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(callsAfter('PCB_Layer.addCustomLayer')).toEqual(['PCB_Layer.getAllLayers']);
    });

    it('still reads the full state back after a non-timeout failure', async () => {
      board.faults.set('PCB_Document.clearRouting', 'throw');
      await run('easyeda_pcb_clear_routing', { ...apply, acknowledgeRoutingLoss: true });
      expect(callsAfter('PCB_Document.clearRouting').length).toBeGreaterThan(1);
    });
  });

  describe('R5 review #14: verification timeouts stay typed', () => {
    const name = 'easyeda_pcb_set_copper_layer_count';
    const COUNTER = 'PCB_Layer.getTheNumberOfCopperLayers';

    it('refuses when the copper-layer counter times out in preflight, never falling back', async () => {
      board.nativeCopperCount = 'derived';
      board.faults.set(COUNTER, 'timeout');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('BRIDGE_TIMEOUT');
      expect(board.writes()).toEqual([]);
    });

    it('refuses when the counter throws natively instead of treating it as a capability gap', async () => {
      board.nativeCopperCount = 'derived';
      board.faults.set(COUNTER, 'throw');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(board.writes()).toEqual([]);
    });

    it('keeps a read-back counter timeout unknown, never verified', async () => {
      board.nativeCopperCount = 'derived';
      board.beforeWrite = () => board.faults.set(COUNTER, 'timeout');
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[]).join(' ')).toContain('BRIDGE_TIMEOUT');
      const writeIndex = board.calls.findIndex(
        (c) => c.path === 'PCB_Layer.setTheNumberOfCopperLayers',
      );
      // getAllLayers then the timed-out counter: nothing else after the timeout.
      expect(board.calls.slice(writeIndex + 1).map((c) => c.path)).toEqual([
        'PCB_Layer.getAllLayers',
        COUNTER,
      ]);
    });

    it('treats a duplicated component id as an unreadable fanout inventory', async () => {
      board.components = ['comp-1', 'comp-1'];
      const out = await run('easyeda_pcb_fanout', {
        ...apply,
        componentIds: ['comp-1'],
        fanoutType: 'BGA',
      });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.errors as string[])[0]).toContain('NATIVE_RESULT_INVALID');
      expect(board.writes()).toEqual([]);
    });
  });
  describe('codex-r6 #8: a stale or malformed custom layer id is never renamed', () => {
    const name = 'easyeda_pcb_add_custom_layer';

    beforeEach(() => {
      board.layers.push({ id: 71, name: 'old', type: 'CUSTOM', layerStatus: 1 });
      board.nextCustomId = 72;
    });

    it('stops before modifyLayer when addCustomLayer returns a baseline id', async () => {
      board.addCustomLayerResult = 71;
      const out = await run(name, { ...apply, name: 'New' });
      expect(board.writes()).toEqual(['PCB_Layer.addCustomLayer']);
      expect(board.layers.find((l) => l.id === 71)?.name).toBe('old');
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('WRITE_STOPPED');
      expect((out.errors as string[])[0]).toContain('CREATE_NOT_FRESH');
    });

    it.each([5, 72.5, 'x', null])('stops before modifyLayer on a malformed id %s', async (id) => {
      board.addCustomLayerResult = id;
      const out = await run(name, { ...apply, name: 'New' });
      expect(board.writes()).toEqual(['PCB_Layer.addCustomLayer']);
      expect(out.writeOutcome).not.toBe('applied');
      expect(out.verified).toBe(false);
    });

    it('requires the new layer to read back before the rename', async () => {
      board.addCustomLayerResult = 72; // fresh, well-formed, but no layer was created
      const out = await run(name, { ...apply, name: 'New' });
      expect(board.writes()).toEqual(['PCB_Layer.addCustomLayer']);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('CREATED_LAYER_UNREADABLE');
    });

    it('a timed-out pre-rename layer read stops with one diagnostic read', async () => {
      board.afterWrite = () => board.faults.set('PCB_Layer.getAllLayers', 'timeout');
      const out = await run(name, { ...apply, name: 'New' });
      expect(board.writes()).toEqual(['PCB_Layer.addCustomLayer']);
      const addAt = board.calls.findIndex((c) => c.path === 'PCB_Layer.addCustomLayer');
      expect(board.calls.slice(addAt + 1).map((c) => c.path)).toEqual([
        'PCB_Layer.getAllLayers',
        'PCB_Layer.getAllLayers',
      ]);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[])[0]).toContain('BRIDGE_TIMEOUT');
    });

    it('still renames a fresh layer that reads back', async () => {
      const out = await run(name, { ...apply, name: 'New' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(board.layers.find((l) => l.id === 72)?.name).toBe('New');
      expect(board.layers.find((l) => l.id === 71)?.name).toBe('old');
    });
  });

  describe('codex-r6 #18: copper-layer count evidence', () => {
    const name = 'easyeda_pcb_set_copper_layer_count';

    it('refuses a null native count instead of falling back to the layer list', async () => {
      board.nativeCopperCount = null as unknown as number;
      board.afterWrite = () => board.layers.push(...board.layers.slice(0, 2));
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect(board.writes()).toEqual([]);
    });

    it('never verifies from a duplicated layer inventory in the fallback', async () => {
      // Native counter absent (METHOD_NOT_FOUND): the layer list is the only evidence.
      board.afterWrite = () => {
        board.layers = board.layers.filter((l) => l.id < 15);
        board.layers.push(...board.layers.filter((l) => l.id === 1 || l.id === 2));
      };
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out.verified).toBe(false);
      expect((out.errors as string[]).join(' ')).toContain('NATIVE_RESULT_INVALID');
    });

    it('rejects a layer list with a duplicate id before writing', async () => {
      board.layers.push({ id: 1, name: 'Top again', type: 'SIGNAL', layerStatus: 1 });
      const out = await run(name, { ...apply, layerCount: 4 });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(board.writes()).toEqual([]);
    });
  });

  describe('codex-r6 #1: setup writes take the shared PCB writer admission', () => {
    it('refuses (nothing sent) while another writer owns an internal group on the PCB', async () => {
      recordBegin('pcb-setup', 'g-internal', 'other writer', 'internal');
      const out = await run('easyeda_pcb_add_custom_layer', apply);
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect((out.errors as string[])[0]).toContain('COMMAND_GROUP_BUSY');
      expect(board.writes()).toEqual([]);
    });

    it('leaves an ungrouped-write dangling marker after a timed-out write', async () => {
      board.faults.set('PCB_Drc.createNetClass', 'timeout');
      const out = await run('easyeda_pcb_manage_net_class', {
        ...apply,
        action: 'create',
        name: 'HS',
        nets: ['CLK'],
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown' });
      expect((out.errors as string[]).join(' ')).toContain('COMMAND_GROUP_DANGLING');
      expect(getOpenGroup('pcb-setup')).toMatchObject({ owner: 'ungrouped-write' });
      const next = await run('easyeda_pcb_add_custom_layer', apply);
      expect(next).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(board.writes()).toEqual(['PCB_Drc.createNetClass']);
    });

    it('joins an open user group and leaves no marker on success', async () => {
      recordBegin('pcb-setup', 'g-user', 'user batch', 'external');
      const out = await run('easyeda_pcb_add_custom_layer', apply);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(getOpenGroup('pcb-setup')).toMatchObject({ owner: 'external', state: 'open' });
    });
  });
});
