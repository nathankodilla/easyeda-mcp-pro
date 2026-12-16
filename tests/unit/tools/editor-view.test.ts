import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolRegistry,
  getRequiredToolScopes,
  handleRegisteredToolCall,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import {
  affectedLayers,
  cameraMismatches,
  checkLayerVisibility,
  checkSelection,
  parseLayerItems,
  layerPreflight,
  registerEditorViewTools,
} from '../../../src/tools/L1_editor_view.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;
type Fault = 'timeout' | 'unavailable' | 'false' | 'not_connected' | 'noop';

const PCB = 'pcb-uuid-1';
const PAGE = 'page-uuid-1';

/** Stateful stand-in for the native selection / layer / net / 3D APIs behind api.call. */
class FakeEditor {
  focused: Json | undefined = { documentType: 3, uuid: PCB, tabId: 'tab-pcb' };
  selected: Record<'PCB' | 'SCH', string[]> = { PCB: ['p0'], SCH: [] };
  existing = new Set(['p0', 'p1', 'p2', 'p3']);
  layers = [
    { id: 1, layerStatus: 1 },
    { id: 2, layerStatus: 1 },
    { id: 3, layerStatus: 1 },
    { id: 15, layerStatus: 0 },
  ];
  currentLayer = 1;
  nets = ['GND', 'VCC'];
  camera: Json | null = { position: { x: 0, y: 0, z: 10 }, scale: 1, isOrth: false };
  faults = new Map<string, Fault>();
  calls: Array<{ path: string; args: unknown[]; guard: Json }> = [];

  private fault(path: string): unknown {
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
    if (fault === 'false') return false;
    if (fault === 'noop') return true;
    return undefined;
  }

  private guardOk(params: Json): void {
    const expected = params.expectedPcbUuid ?? params.expectedSchematicPageUuid;
    if (expected !== undefined && expected !== this.focused?.uuid) {
      throw Object.assign(new Error('focused document changed'), {
        code: 'TARGET_DOCUMENT_MISMATCH',
      });
    }
  }

  private selection(domain: 'PCB' | 'SCH', method: string, args: unknown[]): unknown {
    if (method === 'getAllSelectedPrimitives_PrimitiveId') return [...this.selected[domain]];
    if (method === 'getAllSelectedPrimitives') {
      return this.selected[domain].map((id) => ({ state: { PrimitiveId: id } }));
    }
    if (method === 'clearSelected') {
      this.selected[domain] = [];
      return true;
    }
    if (method === 'doSelectPrimitives') {
      const ids = (args[0] as string[]).filter((id) => this.existing.has(id));
      this.selected[domain] = [...new Set([...this.selected[domain], ...ids])];
      return true;
    }
    if (method === 'doCrossProbeSelect') {
      if (args[4] === true) this.selected[domain] = ['p2', 'p3'];
      return true;
    }
    throw new Error(`unexpected ${method}`);
  }

  private layer(method: string, args: unknown[]): unknown {
    if (method === 'getAllLayers') return this.layers.map((l) => ({ ...l, name: `L${l.id}` }));
    if (method === 'getCurrentLayer') return { id: this.currentLayer };
    if (method === 'selectLayer') {
      this.currentLayer = args[0] as number;
      return true;
    }
    if (method === 'setLayerVisible' || method === 'setLayerInvisible') {
      const show = method === 'setLayerVisible';
      const targets = (args[0] as number[] | undefined) ?? this.layers.map((l) => l.id);
      for (const l of this.layers) {
        if (l.layerStatus === 0) continue;
        if (targets.includes(l.id)) l.layerStatus = show ? 1 : 2;
        else if (args[1] === true) l.layerStatus = show ? 2 : 1;
      }
      return true;
    }
    return true;
  }

  private dispatch(path: string, args: unknown[]): unknown {
    const [cls, method] = path.split('.') as [string, string];
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') return this.focused;
    if (cls === 'PCB_SelectControl') return this.selection('PCB', method, args);
    if (cls === 'SCH_SelectControl') return this.selection('SCH', method, args);
    if (cls === 'PCB_Layer') return this.layer(method, args);
    if (path === 'PCB_Net.getAllNetsName') return [...this.nets];
    if (cls === 'PCB_Net') return true;
    if (path === 'DMT_EditorControl.openPcb3DPreview') return 'tab-3d';
    if (path === 'PCB_3DPreview.getCamera') return this.camera;
    if (path === 'PCB_3DPreview.setCamera') {
      this.camera = { ...(this.camera ?? {}), ...(args[0] as Json) };
      return null;
    }
    throw new Error(`unexpected ${path}`);
  }

  bridge(method: string, params: Json): unknown {
    if (method !== 'api.call') throw new Error(`unexpected bridge method ${method}`);
    const path = params.path as string;
    const args = (params.args as unknown[]) ?? [];
    const { path: _p, args: _a, maxDepth: _m, ...guard } = params;
    this.calls.push({ path, args, guard });
    this.guardOk(params);
    const faulted = this.fault(path);
    if (faulted !== undefined) return { result: faulted };
    return { result: this.dispatch(path, args) };
  }

  writes(): string[] {
    return this.calls.map((c) => c.path).filter((p) => !/\.get|getCurrent/.test(p));
  }
}

function contextFor(editor: FakeEditor): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown) =>
    editor.bridge(method, (params ?? {}) as Json),
  );
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
}

describe('editor selection and view tools', () => {
  let registry: ToolRegistry;
  let editor: FakeEditor;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }

  beforeEach(() => {
    registry = new ToolRegistry();
    registerEditorViewTools(registry);
    editor = new FakeEditor();
    ctx = contextFor(editor);
  });

  describe('registration', () => {
    it('registers three full-profile tools with the scaffolded scopes', () => {
      const get = registry.get('easyeda_get_selection')!;
      const select = registry.get('easyeda_select')!;
      const view = registry.get('easyeda_pcb_view')!;
      for (const tool of [get, select, view]) {
        expect(tool.profile).toBe('full');
        expect(tool.risk).toBe('low');
        expect(tool.confirmWrite).toBe(false);
        expect(tool.version).toBe('1.0.0');
        expect(tool.description.length).toBeLessThanOrEqual(320);
      }
      expect(get.sideEffect).toBe('read-only');
      expect(get.annotations.readOnlyHint).toBe(true);
      expect(remoteRiskForTool(get)).toBe('read');
      expect(getRequiredToolScopes(get)).toEqual(['pcb:read', 'schematic:read']);
      for (const tool of [select, view]) {
        expect(tool.sideEffect).toBe('local-state-write');
        expect(tool.annotations.readOnlyHint).toBe(false);
        expect(remoteRiskForTool(tool)).toBe('write');
      }
      expect(getRequiredToolScopes(select)).toEqual(['pcb:write', 'schematic:write']);
      expect(getRequiredToolScopes(view)).toEqual(['pcb:write']);
    });

    it('runs through the registry without confirmWrite', async () => {
      const tool = registry.get('easyeda_select')!;
      const result = await handleRegisteredToolCall(tool, ctx, { action: 'clear' }, undefined);
      expect(JSON.stringify(result)).not.toContain('CONFIRM_WRITE_REQUIRED');
      expect(editor.selected.PCB).toEqual([]);
    });
  });

  describe('easyeda_get_selection', () => {
    it('reads PCB selection pinned to the focused PCB', async () => {
      editor.selected.PCB = ['a', 'b', 'c'];
      const out = await run('easyeda_get_selection', { limit: 2 });
      expect(out).toMatchObject({
        available: true,
        domain: 'pcb',
        documentUuid: PCB,
        total: 3,
        primitiveIds: ['a', 'b'],
        truncated: true,
      });
      const read = editor.calls.find((c) =>
        c.path.endsWith('getAllSelectedPrimitives_PrimitiveId'),
      );
      expect(read?.guard).toEqual({ expectedPcbUuid: PCB });
    });

    it('uses the schematic control on a focused schematic page and returns primitives', async () => {
      editor.focused = { documentType: 1, uuid: PAGE, tabId: 'tab-sch' };
      editor.selected.SCH = ['w1'];
      const out = await run('easyeda_get_selection', { includePrimitives: true });
      expect(out).toMatchObject({ domain: 'schematic', total: 1, primitiveIds: ['w1'] });
      expect(out.primitives).toEqual([{ state: { PrimitiveId: 'w1' } }]);
      expect(editor.calls.at(-1)?.guard).toEqual({ expectedSchematicPageUuid: PAGE });
    });

    it('is unavailable on a non-editor tab and on conflicting expectations', async () => {
      editor.focused = { documentType: 4, uuid: 'fp' };
      expect(await run('easyeda_get_selection', {})).toMatchObject({ available: false, total: 0 });
      const both = await run('easyeda_get_selection', {
        expectedPcbUuid: PCB,
        expectedSchematicPageUuid: PAGE,
      });
      expect(both.available).toBe(false);
      expect(String((both.errors as string[])[0])).toContain('at most one');
    });

    it('refuses a different focused PCB than expected', async () => {
      const out = await run('easyeda_get_selection', { expectedPcbUuid: 'other' });
      expect(out.available).toBe(false);
    });
  });

  describe('easyeda_select', () => {
    it('clears then selects and verifies the read-back set', async () => {
      const out = await run('easyeda_select', { action: 'select', primitiveIds: ['p1', 'p2'] });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, mode: 'apply' });
      expect(out.selection).toEqual({ total: 2, ids: ['p1', 'p2'], truncated: false });
      expect(editor.writes()).toEqual([
        'PCB_SelectControl.clearSelected',
        'PCB_SelectControl.doSelectPrimitives',
      ]);
    });

    it('reports missing ids as unknown when part of the request is not selected', async () => {
      const out = await run('easyeda_select', {
        action: 'select',
        primitiveIds: ['p1', 'ghost'],
        clearFirst: false,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.missingIds).toEqual(['ghost']);
    });

    it('is not_applied when nothing changed and the ids are not selected', async () => {
      const out = await run('easyeda_select', {
        action: 'select',
        primitiveIds: ['ghost'],
        clearFirst: false,
      });
      expect(out.writeOutcome).toBe('not_applied');
    });

    it('treats native false as a failure, never success', async () => {
      editor.faults.set('PCB_SelectControl.clearSelected', 'false');
      const out = await run('easyeda_select', { action: 'clear' });
      expect(out.verified).toBe(false);
      expect(out.writeOutcome).toBe('not_applied');
      expect(String((out.errors as string[])[0])).toMatch(/^NATIVE_REJECTED/);
    });

    it('maps an unreached bridge to not_attempted and a timeout to unknown without retry', async () => {
      editor.faults.set('PCB_SelectControl.clearSelected', 'not_connected');
      expect((await run('easyeda_select', { action: 'clear' })).writeOutcome).toBe('not_attempted');
      editor.faults.set('PCB_SelectControl.clearSelected', 'timeout');
      editor.selected.PCB = [];
      editor.calls = [];
      const out = await run('easyeda_select', { action: 'clear' });
      expect(out.writeOutcome).toBe('unknown');
      expect(editor.writes()).toEqual(['PCB_SelectControl.clearSelected']);
    });

    it('cross-probes on the schematic with empty lists for omitted arguments', async () => {
      editor.focused = { documentType: 1, uuid: PAGE, tabId: 'tab-sch' };
      const out = await run('easyeda_select', { action: 'cross_probe', nets: ['GND'] });
      // The changed selection is not attributed to GND (no id-level contract): acknowledged only.
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false, domain: 'schematic' });
      expect((out.warnings as string[])[0]).toMatch(/^UNVERIFIED: the selection changed/);
      const call = editor.calls.find((c) => c.path === 'SCH_SelectControl.doCrossProbeSelect');
      expect(call?.args).toEqual([[], [], ['GND'], true, true]);
      expect(call?.guard).toEqual({ expectedSchematicPageUuid: PAGE });
    });

    it('never verifies an unrelated selection change as the cross-probe target (codex-r3 #18)', async () => {
      // p2/p3 have nothing to do with U1, yet the old check accepted any changed selection.
      const out = await run('easyeda_select', { action: 'cross_probe', components: ['U1'] });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(out.errors).toEqual([]);
      expect((out.warnings as string[])[0]).toMatch(/not resolved to primitive ids/);
    });

    it('reports an unchanged cross-probe selection as a read-back mismatch', async () => {
      editor.selected.PCB = ['p2', 'p3'];
      const out = await run('easyeda_select', { action: 'cross_probe', components: ['U1'] });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
      expect(String((out.errors as string[])[0])).toMatch(/^READ_BACK_MISMATCH/);
    });

    it('cannot verify highlight-only cross-probe', async () => {
      const out = await run('easyeda_select', {
        action: 'cross_probe',
        components: ['U1'],
        select: false,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect((out.warnings as string[])[0]).toMatch(/^UNVERIFIED/);
    });

    it('validates input before any native call', async () => {
      expect((await run('easyeda_select', { action: 'select' })).writeOutcome).toBe(
        'not_attempted',
      );
      expect((await run('easyeda_select', { action: 'cross_probe' })).writeOutcome).toBe(
        'not_attempted',
      );
      const badPin = await run('easyeda_select', { action: 'cross_probe', pins: ['U1'] });
      expect(String((badPin.errors as string[])[0])).toContain('U1_1');
      expect(editor.calls).toHaveLength(0);
    });

    it('refuses when the focused document is not an editor page', async () => {
      editor.focused = { documentType: 15, uuid: '3d' };
      const out = await run('easyeda_select', { action: 'clear' });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(editor.writes()).toEqual([]);
    });
  });

  describe('easyeda_pcb_view', () => {
    it('requires a focused PCB', async () => {
      editor.focused = { documentType: 1, uuid: PAGE };
      const out = await run('easyeda_pcb_view', {
        action: 'color_configuration',
        configuration: 'kicad',
      });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(editor.writes()).toEqual([]);
    });

    it('hides layers exclusively and verifies every used layer', async () => {
      const out = await run('easyeda_pcb_view', {
        action: 'layer_visibility',
        layers: [1],
        visible: true,
        exclusive: true,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, pcbUuid: PCB });
      expect(editor.layers.find((l) => l.id === 2)?.layerStatus).toBe(2);
      const call = editor.calls.find((c) => c.path === 'PCB_Layer.setLayerVisible');
      expect(call?.args).toEqual([[1], true]);
      expect(call?.guard).toEqual({ expectedPcbUuid: PCB });
    });

    it('does not verify when a requested layer disappears from the read-back (codex-r3 #18)', async () => {
      const realBridge = editor.bridge.bind(editor);
      editor.bridge = (method: string, params: Json) => {
        const out = realBridge(method, params);
        // The post-read no longer lists layer 2 (missing, discarded as malformed, or gone).
        if (params.path === 'PCB_Layer.setLayerInvisible') {
          editor.layers = editor.layers.filter((l) => l.id !== 2);
        }
        return out;
      };
      const out = await run('easyeda_pcb_view', {
        action: 'layer_visibility',
        layers: [1, 2],
        visible: false,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[]).join(' ')).toMatch(/affected layer\(s\) 2 missing/);
    });

    it('refuses unused layers and validates action fields', async () => {
      const unused = await run('easyeda_pcb_view', {
        action: 'layer_visibility',
        layers: [15],
        visible: true,
      });
      expect(unused.writeOutcome).toBe('not_attempted');
      expect(String((unused.errors as string[])[0])).toMatch(/^LAYER_NOT_USED/);
      const missing = await run('easyeda_pcb_view', { action: 'active_layer' });
      expect(String((missing.errors as string[])[0])).toContain('needs layer');
      expect(() =>
        registry.get('easyeda_pcb_view')!.inputSchema.parse({ action: 'active_layer', layer: 47 }),
      ).toThrow();
      expect(editor.writes()).toEqual([]);
    });

    it('verifies the active layer through getCurrentLayer', async () => {
      const out = await run('easyeda_pcb_view', { action: 'active_layer', layer: 2 });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      editor.faults.set('PCB_Layer.selectLayer', 'noop');
      const noop = await run('easyeda_pcb_view', { action: 'active_layer', layer: 3 });
      expect(noop).toMatchObject({ writeOutcome: 'not_applied', verified: false });
    });

    it('reports verified=false for setters without a getter and fails on native false', async () => {
      const ok = await run('easyeda_pcb_view', {
        action: 'inactive_display_mode',
        displayMode: 'gray',
      });
      expect(ok).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(editor.calls.at(-1)?.args).toEqual([1]);
      editor.faults.set('PCB_Layer.setInactiveLayerTransparency', 'false');
      const rejected = await run('easyeda_pcb_view', {
        action: 'inactive_transparency',
        transparency: 40,
      });
      expect(rejected).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(String((rejected.errors as string[])[0])).toMatch(/^NATIVE_REJECTED/);
      const unavailable = 'PCB_Layer.setLayerColorConfiguration';
      editor.faults.set(unavailable, 'unavailable');
      const missing = await run('easyeda_pcb_view', {
        action: 'color_configuration',
        configuration: 'altium_designer',
      });
      expect(missing.writeOutcome).toBe('not_attempted');
      expect(String((missing.errors as string[])[0])).toMatch(/^NATIVE_API_UNAVAILABLE/);
    });

    it('checks the net exists before highlighting and clears without a net', async () => {
      const unknownNet = await run('easyeda_pcb_view', {
        action: 'net_highlight',
        state: 'on',
        net: 'NOPE',
      });
      expect(String((unknownNet.errors as string[])[0])).toMatch(/^NET_NOT_FOUND/);
      const on = await run('easyeda_pcb_view', { action: 'net_select', state: 'on', net: 'GND' });
      expect(on).toMatchObject({ writeOutcome: 'applied', verified: false });
      const clear = await run('easyeda_pcb_view', { action: 'net_highlight', state: 'clear' });
      expect(clear.writeOutcome).toBe('applied');
      expect(editor.writes()).toEqual(['PCB_Net.selectNet', 'PCB_Net.unhighlightAllNets']);
    });

    it('opens the 3D preview and reports its tab id', async () => {
      const out = await run('easyeda_pcb_view', { action: 'open_3d_preview' });
      expect(out).toMatchObject({ writeOutcome: 'applied', result: { previewTabId: 'tab-3d' } });
      expect(editor.calls.at(-1)?.args).toEqual([]);
    });

    it('reads and sets the 3D camera with read-back comparison', async () => {
      const read = await run('easyeda_pcb_view', { action: 'get_3d_camera' });
      expect(read.result).toEqual({ camera: editor.camera });
      expect(read.writeOutcome).toBe('not_attempted');
      const set = await run('easyeda_pcb_view', {
        action: 'set_3d_camera',
        camera: { scale: 2, isOrth: true },
      });
      expect(set).toMatchObject({ writeOutcome: 'applied', verified: true });
      editor.camera = null;
      const none = await run('easyeda_pcb_view', { action: 'set_3d_camera', camera: { scale: 3 } });
      expect(none.writeOutcome).toBe('not_attempted');
      const empty = await run('easyeda_pcb_view', { action: 'set_3d_camera', camera: {} });
      expect(String((empty.errors as string[])[0])).toContain('at least one field');
    });
    it('reads and sets the camera on a focused PCB 3D preview tab without a document guard', async () => {
      editor.focused = { documentType: 15, uuid: 'preview-uuid', tabId: 'tab-3d' };
      const read = await run('easyeda_pcb_view', { action: 'get_3d_camera' });
      expect(read.result).toEqual({ camera: editor.camera });
      expect(read.pcbUuid).toBeUndefined();
      expect(String((read.warnings as string[])[0])).toContain('3D preview');
      const set = await run('easyeda_pcb_view', {
        action: 'set_3d_camera',
        camera: { scale: 4 },
      });
      expect(set).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(String((set.warnings as string[]).at(-1))).toContain('3D preview');
      const cameraCalls = editor.calls.filter((c) => c.path.startsWith('PCB_3DPreview.'));
      expect(cameraCalls.length).toBeGreaterThan(0);
      for (const call of cameraCalls) expect(call.guard).toEqual({});
    });

    it('still refuses non-camera actions and explicit PCB guards on a 3D preview tab', async () => {
      editor.focused = { documentType: 15, uuid: 'preview-uuid', tabId: 'tab-3d' };
      const layer = await run('easyeda_pcb_view', { action: 'active_layer', layer: 2 });
      expect(layer.writeOutcome).toBe('not_attempted');
      expect(String((layer.errors as string[])[0])).toContain('TARGET_DOCUMENT_MISMATCH');
      const guarded = await run('easyeda_pcb_view', {
        action: 'get_3d_camera',
        expectedPcbUuid: PCB,
      });
      expect(guarded.result).toBeUndefined();
      expect((guarded.errors as string[]).length).toBe(1);
      editor.focused = { documentType: 1, uuid: PAGE };
      const page = await run('easyeda_pcb_view', { action: 'get_3d_camera' });
      expect(String((page.errors as string[])[0])).toContain('TARGET_DOCUMENT_MISMATCH');
      // Only the explicitly guarded call reached the camera API (and the guard refused it).
      const cameraCalls = editor.calls.filter((c) => c.path.startsWith('PCB_3DPreview.'));
      expect(cameraCalls.map((c) => c.guard)).toEqual([{ expectedPcbUuid: PCB }]);
    });
  });

  describe('pure helpers', () => {
    it('layerPreflight and checkLayerVisibility', () => {
      const layers = [
        { id: 1, layerStatus: 1 },
        { id: 2, layerStatus: 2 },
        { id: 15, layerStatus: 0 },
      ];
      expect(layerPreflight(layers, [1, 15, 99])).toEqual([
        'LAYER_NOT_FOUND: 99',
        'LAYER_NOT_USED: 15 are not used on this board.',
      ]);
      const check = (after: typeof layers, req: number[] | undefined, excl: boolean) =>
        checkLayerVisibility(after, affectedLayers(layers, req, excl), true);
      expect(check(layers, [1], false)).toEqual([]);
      // Exclusive: the other used layer (2) is already hidden.
      expect(check(layers, [1], true)).toEqual([]);
      expect(check(layers, undefined, false)).toHaveLength(1);
      // codex-r3 #18: every requested layer must be present with the requested status.
      expect(check(layers, [1, 2], false)).toEqual(['layer status differs for layer(s) 2.']);
      expect(check([{ id: 1, layerStatus: 1 }], [1, 2], false)).toEqual([
        'affected layer(s) 2 missing from the read-back.',
      ]);
      expect(check(layers, [1, 15], false)).toEqual(['layer status differs for layer(s) 15.']);
      // codex-r4 #15: implicit (show-all) and exclusive targets come from the preflight set.
      expect(affectedLayers(layers, undefined, false)).toEqual({ targets: [1, 2], others: [] });
      expect(affectedLayers(layers, [1], true)).toEqual({ targets: [1], others: [2] });
      expect(check([{ id: 1, layerStatus: 1 }], undefined, false)).toEqual([
        'affected layer(s) 2 missing from the read-back.',
      ]);
      expect(check([{ id: 1, layerStatus: 1 }], [1], true)).toEqual([
        'affected layer(s) 2 missing from the read-back.',
      ]);
    });

    it('cameraMismatches tolerates small float error only', () => {
      const wanted = { position: { x: 1, y: 2, z: 3 }, scale: 1 };
      expect(cameraMismatches({ position: { x: 1.0001, y: 2, z: 3 }, scale: 1 }, wanted)).toEqual(
        [],
      );
      expect(cameraMismatches({ position: { x: 1.1, y: 2, z: 3 }, scale: 1 }, wanted)[0]).toContain(
        'position',
      );
    });
  });

  describe('codex-r4 #15/#16: exact selection, full layer set, bounded timeout reads', () => {
    const afterWrite = (write: string) => {
      const index = editor.calls.findIndex((c) => c.path === write);
      return editor.calls.slice(index + 1).map((c) => c.path);
    };

    it('does not verify clearFirst when an old id stays selected', async () => {
      editor.faults.set('PCB_SelectControl.clearSelected', 'noop');
      const out = await run('easyeda_select', { action: 'select', primitiveIds: ['p1'] });
      expect(out).toMatchObject({ verified: false });
      expect((out.errors as string[]).join(' ')).toMatch(/unrequested primitive\(s\) remain/);
      // Without clearFirst the old selection may stay.
      editor.selected.PCB = ['p0'];
      const keep = await run('easyeda_select', {
        action: 'select',
        primitiveIds: ['p1'],
        clearFirst: false,
      });
      expect(keep).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('checkSelection requires exact membership only when clearing first', () => {
      expect(checkSelection(['p0', 'p1'], ['p1'], true)).toHaveLength(1);
      expect(checkSelection(['p0', 'p1'], ['p1'], false)).toEqual([]);
      expect(checkSelection(['p1'], ['p1'], true)).toEqual([]);
    });

    it('does not verify show-all when a used layer is malformed in the read-back', async () => {
      const realBridge = editor.bridge.bind(editor);
      let wrote = false;
      editor.bridge = (method: string, params: Json) => {
        if (params.path === 'PCB_Layer.setLayerVisible') wrote = true;
        if (wrote && params.path === 'PCB_Layer.getAllLayers') {
          return { result: [{ id: 1, layerStatus: 1 }, null] };
        }
        return realBridge(method, params);
      };
      const out = await run('easyeda_pcb_view', { action: 'layer_visibility', visible: true });
      expect(out).toMatchObject({ verified: false });
    });

    it('does not verify show-all when a used layer disappears from the read-back', async () => {
      editor.layers[1]!.layerStatus = 2;
      const realBridge = editor.bridge.bind(editor);
      editor.bridge = (method: string, params: Json) => {
        const out = realBridge(method, params);
        if (params.path === 'PCB_Layer.setLayerVisible') {
          editor.layers = editor.layers.filter((l) => l.id !== 2);
        }
        return out;
      };
      const out = await run('easyeda_pcb_view', { action: 'layer_visibility', visible: true });
      expect(out).toMatchObject({ verified: false });
      expect((out.errors as string[]).join(' ')).toMatch(/affected layer\(s\) 2 missing/);
    });

    it('does not verify exclusive visibility when an other layer disappears', async () => {
      const realBridge = editor.bridge.bind(editor);
      editor.bridge = (method: string, params: Json) => {
        const out = realBridge(method, params);
        if (params.path === 'PCB_Layer.setLayerVisible') {
          editor.layers = editor.layers.filter((l) => l.id !== 3);
        }
        return out;
      };
      const out = await run('easyeda_pcb_view', {
        action: 'layer_visibility',
        layers: [1],
        visible: true,
        exclusive: true,
      });
      expect(out).toMatchObject({ verified: false });
      expect((out.errors as string[]).join(' ')).toMatch(/affected layer\(s\) 3 missing/);
    });

    it('treats a malformed or repeated layer row as an unreadable listing', () => {
      expect(() => parseLayerItems([{ id: 1, layerStatus: 1 }, null])).toThrow();
      expect(() =>
        parseLayerItems([
          { id: 1, layerStatus: 1 },
          { id: 1, layerStatus: 2 },
        ]),
      ).toThrow();
      expect(parseLayerItems([{ id: 1, layerStatus: 1, name: 'x' }])).toEqual([
        { id: 1, layerStatus: 1 },
      ]);
    });

    it('makes one getCurrentLayer call after a selectLayer timeout (#16)', async () => {
      editor.faults.set('PCB_Layer.selectLayer', 'timeout');
      const out = await run('easyeda_pcb_view', { action: 'active_layer', layer: 2 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(afterWrite('PCB_Layer.selectLayer')).toEqual(['PCB_Layer.getCurrentLayer']);
      expect(editor.calls.filter((c) => c.path === 'PCB_Layer.selectLayer')).toHaveLength(1);
    });

    it('makes one getAllLayers call after a layer visibility timeout (#16)', async () => {
      editor.faults.set('PCB_Layer.setLayerVisible', 'timeout');
      const out = await run('easyeda_pcb_view', {
        action: 'layer_visibility',
        layers: [1],
        visible: true,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(afterWrite('PCB_Layer.setLayerVisible')).toEqual(['PCB_Layer.getAllLayers']);
    });
  });

  describe('codex-r5 #14: read-back timeouts stay typed', () => {
    /** Time out `path` only after `write` has been sent. */
    function timeoutAfter(write: string, path: string) {
      const realBridge = editor.bridge.bind(editor);
      let wrote = false;
      editor.bridge = (method: string, params: Json) => {
        if (params.path === write) wrote = true;
        if (wrote && params.path === path) {
          editor.calls.push({ path, args: [], guard: {} });
          throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
        }
        return realBridge(method, params);
      };
    }

    it('reports unknown, never applied, when the active-layer read-back times out', async () => {
      timeoutAfter('PCB_Layer.selectLayer', 'PCB_Layer.getCurrentLayer');
      const out = await run('easyeda_pcb_view', { action: 'active_layer', layer: 2 });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect((out.errors as string[]).join(' ')).toContain('BRIDGE_TIMEOUT');
    });

    it('reports unknown, never applied, when the selection read-back times out', async () => {
      timeoutAfter(
        'PCB_SelectControl.doSelectPrimitives',
        'PCB_SelectControl.getAllSelectedPrimitives_PrimitiveId',
      );
      const out = await run('easyeda_select', {
        action: 'select',
        primitiveIds: ['p1'],
        clearFirst: false,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('reports unknown, never applied, when the camera read-back times out', async () => {
      timeoutAfter('PCB_3DPreview.setCamera', 'PCB_3DPreview.getCamera');
      const out = await run('easyeda_pcb_view', {
        action: 'set_3d_camera',
        camera: { scale: 2 },
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('refuses on a selection list with a repeated id', async () => {
      editor.selected.PCB = ['p0', 'p0'];
      const out = await run('easyeda_select', { action: 'select', primitiveIds: ['p1'] });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(editor.writes()).toEqual([]);
    });
  });
});
