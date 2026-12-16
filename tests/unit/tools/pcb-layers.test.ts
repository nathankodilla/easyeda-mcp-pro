import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { registerPcbLayerTools } from '../../../src/tools/L1_pcb_layers.js';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS } from './pcb-admission-blockers.js';

type Json = Record<string, unknown>;
type Fault = 'timeout' | 'false' | 'noop' | 'throw' | 'mismatch';

interface Layer {
  id: number;
  name: string;
  type: string;
  color: string;
  transparency: number;
  layerStatus: number;
  locked: boolean;
}

interface Stack {
  name: string;
  list: Json[];
  layerCount: number;
}

const stack = (name: string, thickness: number): Stack => ({
  name,
  list: [
    { layer: 'Top', thickness },
    { layer: 'Core', thickness: 1.5 },
  ],
  layerCount: 2,
});

/** Stateful stand-in for PCB_Layer / PCB_Net behind api.call. */
class FakePcb {
  focused: Json = { uuid: 'pcb-1', documentType: 3, parentProjectUuid: 'proj-1' };
  layers: Layer[] = [
    {
      id: 1,
      name: 'Top',
      type: 'SIGNAL',
      color: '#FF0000',
      transparency: 0,
      layerStatus: 1,
      locked: false,
    },
    {
      id: 3,
      name: 'TopSilk',
      type: 'SILKSCREEN',
      color: '#FFFFFF',
      transparency: 0,
      layerStatus: 1,
      locked: false,
    },
    {
      id: 15,
      name: 'Inner1',
      type: 'SIGNAL',
      color: '#00FF00',
      transparency: 0,
      layerStatus: 1,
      locked: false,
    },
    {
      id: 71,
      name: 'Custom1',
      type: 'CUSTOM',
      color: '#0000FF',
      transparency: 0,
      layerStatus: 1,
      locked: false,
    },
  ];
  nets: Record<string, Json | null> = { GND: null, VCC: { r: 255, g: 0, b: 0, alpha: 1 } };
  lines = [
    { primitiveId: 'l1', layer: 71 },
    { primitiveId: 'l2', layer: 71 },
    { primitiveId: 'l3', layer: 1 },
  ];
  fills: Record<number, string[]> = { 71: ['f1'] };
  current: Stack = stack('Current', 0.035);
  library: Stack[] = [stack('Std', 0.035), stack('Thick', 0.07)];
  defaultName = 'Std';
  faults = new Map<string, Fault>();
  calls: Array<{ method: string; params: Json; timeoutMs?: number }> = [];

  private fault(path: string): Fault | undefined {
    const fault = this.faults.get(path);
    if (fault === 'timeout') {
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    }
    if (fault === 'throw') throw new Error('native exploded');
    return fault;
  }

  private layer(id: number): Layer | undefined {
    return this.layers.find((l) => l.id === id);
  }

  private setLock(ids: number[], locked: boolean): boolean {
    for (const id of ids) {
      const layer = this.layer(id);
      if (layer) layer.locked = locked;
    }
    return true;
  }

  private readonly handlers: Record<string, (args: unknown[]) => unknown> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => this.focused,
    'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj-1' }),
    'PCB_Layer.getAllLayers': () => this.layers.map((l) => ({ ...l })),
    'PCB_Layer.lockLayer': ([ids]) => this.setLock(ids as number[], true),
    'PCB_Layer.unlockLayer': ([ids]) => this.setLock(ids as number[], false),
    'PCB_Layer.modifyLayer': ([id, props]) => {
      Object.assign(this.layer(id as number) ?? {}, props as Json);
      return true;
    },
    'PCB_Layer.removeLayer': ([id]) => {
      this.layers = this.layers.filter((l) => l.id !== id);
      return true;
    },
    'PCB_Net.getAllNetsName': () => Object.keys(this.nets),
    'PCB_Net.getNetColor': ([net]) => this.nets[net as string] ?? null,
    'PCB_Net.setNetColor': ([net, color]) => {
      this.nets[net as string] = color as Json | null;
      return true;
    },
    'PCB_PrimitiveFill.getAllPrimitiveId': ([layer]) => this.fills[layer as number] ?? [],
    'PCB_PrimitiveRegion.getAllPrimitiveId': () => [],
    'PCB_PrimitiveString.getAllPrimitiveId': () => ['s1'],
    'PCB_PrimitiveImage.getAllPrimitiveId': () => [],
    'PCB_PrimitiveDimension.getAllPrimitiveId': () => [],
    'PCB_PrimitiveObject.getAllPrimitiveId': () => {
      throw Object.assign(new Error('No EasyEDA API implementation found'), {
        code: 'METHOD_NOT_FOUND',
      });
    },
    'PCB_Layer.getCurrentPhysicalStackingConfiguration': () => structuredClone(this.current),
    'PCB_Layer.getAllPhysicalStackingConfigurations': () => structuredClone(this.library),
    'PCB_Layer.getPhysicalStackingConfiguration': ([name]) =>
      structuredClone(this.library.find((s) => s.name === name)) ?? null,
    'PCB_Layer.getDefaultPhysicalStackingConfigurationName': () => this.defaultName,
    'PCB_Layer.overwriteCurrentPhysicalStackingConfiguration': ([config]) => {
      this.current = structuredClone(config as Stack);
      return true;
    },
    'PCB_Layer.savePhysicalStackingConfiguration': ([config, name]) => {
      this.library = this.library.filter((s) => s.name !== name);
      this.library.push({ ...(structuredClone(config) as Stack), name: name as string });
      return true;
    },
    'PCB_Layer.renamePhysicalStackingConfiguration': ([from, to]) => {
      const found = this.library.find((s) => s.name === from);
      if (found) found.name = to as string;
      return true;
    },
    'PCB_Layer.deletePhysicalStackingConfiguration': ([name]) => {
      this.library = this.library.filter((s) => s.name !== name);
      return true;
    },
    'PCB_Layer.setAsDefaultPhysicalStackingConfiguration': ([name]) => {
      this.defaultName = name as string;
      return true;
    },
  };

  apiCall(path: string, args: unknown[]): unknown {
    const fault = this.fault(path);
    if (fault === 'false') return false;
    if (fault === 'noop') return true;
    const handler = this.handlers[path];
    if (!handler) throw new Error(`unexpected native call ${path}`);
    const result = handler(args);
    if (fault === 'mismatch' && path === 'PCB_Layer.modifyLayer') {
      Object.assign(this.layer(args[0] as number) ?? {}, { name: 'Other' });
    }
    return result;
  }

  bridge(method: string, params: Json): unknown {
    if (method === 'api.call') {
      return { result: this.apiCall(params.path as string, (params.args as unknown[]) ?? []) };
    }
    if (method === 'pcb.listTracks') {
      this.fault(method);
      const offset = Number(params.offset ?? 0);
      const limit = Number(params.limit ?? this.lines.length);
      return { total: this.lines.length, items: this.lines.slice(offset, offset + limit) };
    }
    throw new Error(`unexpected bridge method ${method}`);
  }

  writes(): string[] {
    return this.calls
      .filter((c) => c.method === 'api.call')
      .map((c) => c.params.path as string)
      .filter((p) => /\.(lock|unlock|modify|remove|set|save|rename|delete|overwrite)/.test(p));
  }
}

function contextFor(pcb: FakePcb): ToolContext {
  const call = vi.fn(async (method: string, params: Json, opts?: { timeoutMs?: number }) => {
    pcb.calls.push({ method, params: params ?? {}, timeoutMs: opts?.timeoutMs });
    return pcb.bridge(method, params ?? {});
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
}

describe('PCB layer tools (stream F)', () => {
  let registry: ToolRegistry;
  let pcb: FakePcb;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }
  const layerTool = (input: Json) => run('easyeda_pcb_manage_layer', input);
  const stackTool = (input: Json) => run('easyeda_pcb_stackup_edit', input);
  const apply = { mode: 'apply', confirmWrite: true };

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbLayerTools(registry);
    pcb = new FakePcb();
    ctx = contextFor(pcb);
  });

  it('registers both tools as high-risk guarded PCB writes', () => {
    for (const name of ['easyeda_pcb_manage_layer', 'easyeda_pcb_stackup_edit']) {
      const tool = registry.get(name);
      expect(tool?.profile).toBe('full');
      expect(tool?.risk).toBe('high');
      expect(tool?.sideEffect).toBe('design-mutation');
      expect(tool?.confirmWrite).toBe(true);
      expect(tool?.confirmationPolicy).toBe('apply-mode');
      expect(tool?.group).toBe('pcb-write');
      expect(tool?.annotations.destructiveHint).toBe(true);
      expect(tool?.evidence).toEqual(['pro-api-types', 'inferred']);
      expect(tool?.version).toBe('1.0.0');
      // Guarded write: the registry adds the document expectation controls.
      expect(Object.keys((tool?.inputSchema as unknown as { shape: Json }).shape)).toContain(
        'expectedPcbUuid',
      );
    }
  });

  it('refuses apply without confirmWrite through the registry', async () => {
    const tool = registry.get('easyeda_pcb_manage_layer')!;
    await handleRegisteredToolCall(
      tool,
      ctx,
      { action: 'lock', layers: [1], mode: 'apply' },
      undefined,
    );
    expect(pcb.writes()).toEqual([]);
  });

  describe('shared PCB writer admission', () => {
    it.each(ADMISSION_BLOCKERS)('refuses every layer write while %s', async (_, block) => {
      block('pcb-1');
      for (const [run, input] of [
        [layerTool, { action: 'lock', layers: [1] }],
        [layerTool, { action: 'remove_custom', layer: 71, acknowledgeLayerLoss: true }],
        [stackTool, { action: 'set_default', configurationName: 'Thick' }],
      ] as const) {
        const out = await run({ ...input, ...apply });
        expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
        expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
      }
      expect(pcb.writes()).toEqual([]);
    });
  });

  describe('lock / unlock', () => {
    it('previews without writing and pins the focused PCB on every native call', async () => {
      const out = await layerTool({ action: 'lock', layers: [1, 15] });
      expect(out).toMatchObject({
        mode: 'preview',
        writeOutcome: 'not_attempted',
        verified: false,
      });
      expect(out.target).toEqual({ uuid: 'pcb-1', documentType: 3, source: 'focused' });
      expect(pcb.writes()).toEqual([]);
      const guarded = pcb.calls.filter(
        (c) => c.params.path !== 'DMT_SelectControl.getCurrentDocumentInfo',
      );
      expect(guarded.every((c) => c.params.expectedPcbUuid === 'pcb-1')).toBe(true);
    });

    it('applies and reads the lock flags back', async () => {
      const out = await layerTool({ action: 'lock', layers: [1, 15], ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, errors: [] });
      expect(pcb.layers.filter((l) => l.locked).map((l) => l.id)).toEqual([1, 15]);
      const write = pcb.calls.find((c) => c.params.path === 'PCB_Layer.lockLayer');
      expect(write?.params).toMatchObject({ args: [[1, 15]], expectedPcbUuid: 'pcb-1' });
    });

    it('uses the caller expectation without reading focus', async () => {
      pcb.layers[0]!.locked = true;
      const out = await layerTool({
        action: 'unlock',
        layers: [1],
        expectedPcbUuid: 'pcb-7',
        ...apply,
      });
      expect(out.writeOutcome).toBe('applied');
      expect(
        pcb.calls.some((c) => c.params.path === 'DMT_SelectControl.getCurrentDocumentInfo'),
      ).toBe(false);
      expect(pcb.calls.every((c) => c.params.expectedPcbUuid === 'pcb-7')).toBe(true);
    });

    it('refuses when the focused document is not a PCB', async () => {
      pcb.focused = { uuid: 'page-1', documentType: 1 };
      const out = await layerTool({ action: 'lock', layers: [1], ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(String((out.errors as string[])[0])).toMatch(/TARGET_DOCUMENT_MISMATCH/);
      expect(pcb.writes()).toEqual([]);
    });

    it('reports not_applied only when native refused and the flags are unchanged', async () => {
      pcb.faults.set('PCB_Layer.lockLayer', 'false');
      const out = await layerTool({ action: 'lock', layers: [1], ...apply });
      expect(out.writeOutcome).toBe('not_applied');
      expect(out.verified).toBe(false);
    });

    it('treats a timeout as unknown with one read-back and no retry', async () => {
      pcb.faults.set('PCB_Layer.lockLayer', 'timeout');
      const out = await layerTool({ action: 'lock', layers: [1], ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(pcb.calls.filter((c) => c.params.path === 'PCB_Layer.lockLayer')).toHaveLength(1);
      expect(String((out.errors as string[])[0])).toMatch(/BRIDGE_TIMEOUT/);
    });

    it('refuses a no-op lock in preflight', async () => {
      pcb.layers[0]!.locked = true;
      const out = await layerTool({ action: 'lock', layers: [1], ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.preflight as Json).ok).toBe(false);
    });
  });

  describe('modify', () => {
    it('rejects renaming a non-inner, non-custom layer before any bridge call', async () => {
      const out = await layerTool({ action: 'modify', layer: 3, name: 'Silk', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(String((out.errors as string[])[0])).toMatch(/NAME_NOT_EDITABLE/);
      expect(pcb.calls).toHaveLength(0);
    });

    it('rejects a type change outside inner layers', async () => {
      const out = await layerTool({ action: 'modify', layer: 71, type: 'PLANE' });
      expect(String((out.errors as string[])[0])).toMatch(/TYPE_NOT_EDITABLE/);
    });

    it('modifies an inner layer and verifies every requested field', async () => {
      const out = await layerTool({
        action: 'modify',
        layer: 15,
        name: 'GND plane',
        type: 'PLANE',
        color: '#00ff00',
        transparency: 40,
        ...apply,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      const write = pcb.calls.find((c) => c.params.path === 'PCB_Layer.modifyLayer');
      expect(write?.params.args).toEqual([
        15,
        { name: 'GND plane', type: 'PLANE', color: '#00ff00', transparency: 40 },
      ]);
    });

    it('reports unknown when read-back disagrees with an acknowledged write', async () => {
      pcb.faults.set('PCB_Layer.modifyLayer', 'mismatch');
      const out = await layerTool({ action: 'modify', layer: 71, name: 'Notes', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(String((out.errors as string[])[0])).toMatch(/READ_BACK_MISMATCH/);
    });
  });

  describe('remove_custom', () => {
    it('previews primitive counts on the layer, marking unreadable and uncounted kinds', async () => {
      const out = await layerTool({ action: 'remove_custom', layer: 71 });
      const before = (out.readBack as Json).before as Json;
      const inventory = before.primitivesOnLayer as Json;
      expect(inventory.counts).toMatchObject({ line: 2, fill: 1, string: 1, region: 0 });
      expect(inventory.unreadable).toEqual([
        expect.stringMatching(/^object: NATIVE_API_UNAVAILABLE/),
      ]);
      expect(inventory.uncounted).toEqual(['arc', 'polyline']);
      expect(pcb.writes()).toEqual([]);
      const tracks = pcb.calls.find((c) => c.method === 'pcb.listTracks');
      expect(tracks?.params).toMatchObject({ projectId: 'proj-1', expectedPcbUuid: 'pcb-1' });
    });

    it('requires acknowledgeLayerLoss and a custom layer id', async () => {
      expect((await layerTool({ action: 'remove_custom', layer: 71, ...apply })).errors).toEqual([
        expect.stringMatching(/ACKNOWLEDGEMENT_REQUIRED/),
      ]);
      const notCustom = await layerTool({ action: 'remove_custom', layer: 15 });
      expect(String((notCustom.errors as string[])[0])).toMatch(/NOT_CUSTOM_LAYER/);
    });

    it('refuses removal and stops reading when an inventory read times out', async () => {
      pcb.faults.set('PCB_PrimitiveFill.getAllPrimitiveId', 'timeout');
      const out = await layerTool({
        action: 'remove_custom',
        layer: 71,
        acknowledgeLayerLoss: true,
        ...apply,
      });
      expect(out.writeOutcome).not.toBe('applied');
      expect(String((out.errors as string[])[0])).toMatch(/time/i);
      expect(pcb.writes()).toEqual([]);
      const methods = pcb.calls.map((c) => (c.params?.path as string | undefined) ?? c.method);
      const afterTimeout = methods.slice(
        methods.indexOf('PCB_PrimitiveFill.getAllPrimitiveId') + 1,
      );
      expect(afterTimeout).toEqual([]);
      expect(pcb.layers.some((l) => l.id === 71)).toBe(true);
    });

    it('removes the custom layer and verifies it is gone', async () => {
      const out = await layerTool({
        action: 'remove_custom',
        layer: 71,
        acknowledgeLayerLoss: true,
        ...apply,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(pcb.layers.some((l) => l.id === 71)).toBe(false);
    });

    it('reads back with one layer-list call, never re-running the primitive inventory (F8)', async () => {
      const out = await layerTool({
        action: 'remove_custom',
        layer: 71,
        acknowledgeLayerLoss: true,
        ...apply,
      });
      const methods = pcb.calls.map((c) => (c.params?.path as string | undefined) ?? c.method);
      const afterWrite = methods.slice(methods.indexOf('PCB_Layer.removeLayer') + 1);
      expect(afterWrite).toEqual(['PCB_Layer.getAllLayers']);
      expect((out.readBack as Json).after).toMatchObject({
        primitivesOnLayer: { notReRead: expect.any(String) },
      });
    });
  });

  describe('set_net_color', () => {
    it('sets and reads back the net color', async () => {
      const color = { r: 0, g: 128, b: 255, alpha: 0.5 };
      const out = await layerTool({
        action: 'set_net_color',
        net: 'GND',
        netColor: color,
        ...apply,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(pcb.nets.GND).toEqual(color);
    });

    it('clears a color with null', async () => {
      const out = await layerTool({
        action: 'set_net_color',
        net: 'VCC',
        netColor: null,
        ...apply,
      });
      expect(out.writeOutcome).toBe('applied');
      expect(pcb.nets.VCC).toBeNull();
    });

    it('refuses an unknown net', async () => {
      const out = await layerTool({
        action: 'set_net_color',
        net: 'NOPE',
        netColor: null,
        ...apply,
      });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(String((out.errors as string[])[0])).toMatch(/NET_NOT_FOUND/);
    });

    it('does not trust an acknowledgement the read-back contradicts', async () => {
      pcb.faults.set('PCB_Net.setNetColor', 'noop');
      const out = await layerTool({
        action: 'set_net_color',
        net: 'GND',
        netColor: { r: 1, g: 2, b: 3, alpha: 1 },
        ...apply,
      });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });
  });

  describe('timeout read-back budget (R3 #17)', () => {
    const afterCall = (path: string): string[] => {
      const methods = pcb.calls.map((c) => (c.params?.path as string | undefined) ?? c.method);
      return methods.slice(methods.indexOf(path) + 1);
    };

    it('skips the two-call net-color read-back after a timeout', async () => {
      pcb.faults.set('PCB_Net.setNetColor', 'timeout');
      const out = await layerTool({
        action: 'set_net_color',
        net: 'GND',
        netColor: { r: 1, g: 2, b: 3, alpha: 1 },
        ...apply,
      });
      expect(out.writeOutcome).toBe('unknown');
      expect(afterCall('PCB_Net.setNetColor')).toEqual([]);
      expect((out.errors as string[]).join(' ')).toMatch(/READ_BACK_SKIPPED/);
    });

    it('skips the multi-call stackup read-back after a timeout', async () => {
      for (const [action, extra] of [
        ['overwrite_current', { configuration: stack('Next', 0.07) }],
        ['set_default', { configurationName: 'Thick' }],
      ] as const) {
        pcb = new FakePcb();
        ctx = contextFor(pcb);
        const path =
          action === 'overwrite_current'
            ? 'PCB_Layer.overwriteCurrentPhysicalStackingConfiguration'
            : 'PCB_Layer.setAsDefaultPhysicalStackingConfiguration';
        pcb.faults.set(path, 'timeout');
        const out = await stackTool({ action, ...extra, ...apply });
        expect(out.writeOutcome).toBe('unknown');
        expect(afterCall(path)).toEqual([]);
        // The unknown outcome was settled before the admission was released.
        expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
        expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
        resetPcbCommandGroupsForTests();
      }
    });

    it('reads layers back with exactly one call after a lock or remove timeout', async () => {
      pcb.faults.set('PCB_Layer.lockLayer', 'timeout');
      const lock = await layerTool({ action: 'lock', layers: [1], ...apply });
      expect(lock.writeOutcome).toBe('unknown');
      expect(afterCall('PCB_Layer.lockLayer')).toEqual(['PCB_Layer.getAllLayers']);
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
      resetPcbCommandGroupsForTests();
      pcb.calls = [];
      pcb.faults.set('PCB_Layer.removeLayer', 'timeout');
      const remove = await layerTool({
        action: 'remove_custom',
        layer: 71,
        acknowledgeLayerLoss: true,
        ...apply,
      });
      expect(remove.writeOutcome).toBe('unknown');
      expect(afterCall('PCB_Layer.removeLayer')).toEqual(['PCB_Layer.getAllLayers']);
    });
  });

  describe('stackup edit', () => {
    it('backs up the current stackup and deep-compares an overwrite', async () => {
      const next = stack('Next', 0.07);
      const out = await stackTool({ action: 'overwrite_current', configuration: next, ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      const readBack = out.readBack as Json;
      expect((readBack.before as Json).currentBackup).toEqual(stack('Current', 0.035));
      expect(pcb.current.list).toEqual(next.list);
    });

    it('refuses an identical overwrite and a layer-count mismatch', async () => {
      const same = await stackTool({
        action: 'overwrite_current',
        configuration: stack('X', 0.035),
      });
      expect(String((same.errors as string[])[0])).toMatch(/NO_CHANGE/);
      const wrong = await stackTool({
        action: 'overwrite_current',
        configuration: { ...stack('X', 0.07), layerCount: 4 },
      });
      expect(String((wrong.errors as string[])[0])).toMatch(/LAYER_COUNT_MISMATCH/);
    });

    it('reports unknown when native acknowledged but the stackup differs', async () => {
      pcb.faults.set('PCB_Layer.overwriteCurrentPhysicalStackingConfiguration', 'noop');
      const out = await stackTool({
        action: 'overwrite_current',
        configuration: stack('Next', 0.07),
        ...apply,
      });
      expect(out.writeOutcome).toBe('unknown');
    });

    it('saves under a new name and refuses a taken name without allowOverwrite', async () => {
      const taken = await stackTool({
        action: 'save',
        configuration: stack('X', 0.1),
        configurationName: 'Std',
      });
      expect(String((taken.errors as string[])[0])).toMatch(/NAME_TAKEN/);
      const noProps = await stackTool({
        action: 'save',
        configuration: stack('X', 0.1),
        configurationName: 'Std',
        allowOverwrite: true,
      });
      expect(String((noProps.errors as string[])[0])).toMatch(/PHYSICAL_PROPS_REQUIRED/);
      const saved = await stackTool({
        action: 'save',
        configuration: stack('X', 0.1),
        configurationName: 'New',
        ...apply,
      });
      expect(saved).toMatchObject({ writeOutcome: 'applied', verified: true });
      const write = pcb.calls.find(
        (c) => c.params.path === 'PCB_Layer.savePhysicalStackingConfiguration',
      );
      expect(write?.params.args).toEqual([stack('X', 0.1), 'New']);
    });

    it('passes physicalProps and allowOverwrite explicitly when overwriting by name', async () => {
      const props = { numberOfLayers: 2, substrateMaterial: 'Common' };
      const out = await stackTool({
        action: 'save',
        configuration: stack('X', 0.1),
        configurationName: 'Std',
        allowOverwrite: true,
        physicalProps: props,
        ...apply,
      });
      expect(out.writeOutcome).toBe('applied');
      const write = pcb.calls.find(
        (c) => c.params.path === 'PCB_Layer.savePhysicalStackingConfiguration',
      );
      expect(write?.params.args).toEqual([stack('X', 0.1), 'Std', props, true]);
    });

    it('renames, deletes and sets the default with list read-back', async () => {
      expect(
        await stackTool({
          action: 'rename',
          configurationName: 'Thick',
          newName: 'Heavy',
          ...apply,
        }),
      ).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(
        await stackTool({ action: 'set_default', configurationName: 'Heavy', ...apply }),
      ).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(pcb.defaultName).toBe('Heavy');
      const deleted = await stackTool({ action: 'delete', configurationName: 'Std', ...apply });
      expect(deleted).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(((deleted.readBack as Json).before as Json).named).toEqual(stack('Std', 0.035));
    });

    it('refuses rename onto an existing name and actions on missing names', async () => {
      const clash = await stackTool({
        action: 'rename',
        configurationName: 'Std',
        newName: 'Thick',
      });
      expect(String((clash.errors as string[])[0])).toMatch(/NAME_TAKEN/);
      const missing = await stackTool({ action: 'delete', configurationName: 'Nope' });
      expect(String((missing.errors as string[])[0])).toMatch(/CONFIGURATION_NOT_FOUND/);
    });

    it('fails closed when the current stackup backup cannot be read', async () => {
      pcb.faults.set('PCB_Layer.getCurrentPhysicalStackingConfiguration', 'throw');
      const out = await stackTool({ action: 'delete', configurationName: 'Std', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(pcb.writes()).toEqual([]);
    });
  });
});
