import { describe, expect, it, vi } from 'vitest';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS, admissionRefusal, pcbWritesIn } from './pcb-admission-blockers.js';

function createDevContext(bridgeCall = vi.fn()): ToolContext {
  const config = EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' });

  return {
    profile: 'dev',
    bridge: {
      connected: true,
      // PCB writes pin the focused PCB first (shared writer admission): answer that read here.
      call: (method: string, params?: { path?: string }, opts?: unknown) =>
        method === 'api.call' && params?.path === 'DMT_SelectControl.getCurrentDocumentInfo'
          ? Promise.resolve({ result: { uuid: 'pcb-focused', documentType: 3 } })
          : opts === undefined
            ? bridgeCall(method, params)
            : bridgeCall(method, params, opts),
    },
    config,
  } as unknown as ToolContext;
}

function createDevRegistry(): ToolRegistry {
  const config = EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' });
  const registry = new ToolRegistry();
  registry.setProfile('dev');
  registerBuiltinTools(registry, config);
  return registry;
}

describe('diagnostics API tools', () => {
  it.each([
    'PCB_Document.save',
    'PCB_Document.saveProject',
    'PCB_PrimitivePour.create',
    'PCB_PrimitivePour.createCopperRegion',
    'PCB_PrimitivePour.deletePrimitive',
    'PCB_PrimitivePour.modifySettings',
    'SCH_Document.setState_Enabled',
    'DMT_Project.openProject',
    'DMT_Project.removeDocument',
    'DMT_Project.rebuildDependencies',
  ])('requires explicit confirmation for prefixed native mutator %s', async (path) => {
    const registry = createDevRegistry();
    const tool = registry.get('easyeda_api_call');
    const call = vi.fn();
    const result = await tool?.handler(createDevContext(call), { path, args: [] });
    expect(result).toMatchObject({ ok: false, requires_confirmation: true });
    expect(call).not.toHaveBeenCalled();
  });

  describe.each(ADMISSION_BLOCKERS)('shared PCB writer admission while %s', (_, block) => {
    it('refuses a confirmed native PCB write before sending it', async () => {
      block('pcb-focused');
      const call = vi.fn();
      const tool = createDevRegistry().get('easyeda_api_call')!;
      await admissionRefusal(() =>
        tool.handler(createDevContext(call), {
          path: 'PCB_PrimitiveVia.create',
          args: [],
          confirmWrite: true,
        }),
      );
      expect(call).not.toHaveBeenCalled();
    });

    it('still serves a PCB getter', async () => {
      block('pcb-focused');
      const call = vi.fn().mockResolvedValue({ result: [] });
      const tool = createDevRegistry().get('easyeda_api_call')!;
      await expect(
        tool.handler(createDevContext(call), { path: 'PCB_PrimitiveVia.getAll', args: [] }),
      ).resolves.toMatchObject({ ok: true });
    });

    it('refuses the PCB live write regression before its first write', async () => {
      block('pcb-focused');
      const call = vi.fn(async (method: string) =>
        method === 'api.call' ? { result: { uuid: 'proj-focused' } } : {},
      );
      const result = (await createDevRegistry()
        .get('easyeda_live_write_regression')!
        .handler(createDevContext(call), {
          testDeviceItem: { uuid: 'dev-uuid', libraryUuid: 'lib-uuid' },
          scope: 'pcb',
          confirmWrite: true,
        })) as {
        ok: boolean;
        steps: Array<{ id: string; ok: boolean; error?: string }>;
      };
      expect(result.ok).toBe(false);
      expect(result.steps.find((s) => s.id === 'pcb.writer_admission')?.error).toMatch(
        /COMMAND_GROUP_(BUSY|DANGLING)/,
      );
      expect(pcbWritesIn(call.mock.calls)).toEqual([]);
    });
  });

  it('refuses raw PCB command-group calls and points to easyeda_pcb_command_group', async () => {
    const call = vi.fn();
    const tool = createDevRegistry().get('easyeda_api_call')!;
    for (const path of ['PCB_Document.beginCommandGroup', 'PCB_Document.commitCommandGroup']) {
      const result = await tool.handler(createDevContext(call), {
        path,
        args: [],
        confirmWrite: true,
      });
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toMatch(/easyeda_pcb_command_group/);
    }
    expect(call).not.toHaveBeenCalled();
  });

  it('settles a timed-out native PCB write as a dangling marker before release', async () => {
    const call = vi.fn(async () => {
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    });
    const tool = createDevRegistry().get('easyeda_api_call')!;
    await tool
      .handler(createDevContext(call), {
        path: 'PCB_PrimitiveVia.create',
        args: [],
        confirmWrite: true,
      })
      .catch(() => undefined);
    expect(call).toHaveBeenCalledWith(
      'api.call',
      expect.objectContaining({ path: 'PCB_PrimitiveVia.create', expectedPcbUuid: 'pcb-focused' }),
    );
    expect(getOpenGroup('pcb-focused')).toMatchObject({
      owner: 'ungrouped-write',
      state: 'dangling',
    });
  });

  describe('raw PCB writes that fail after a possible dispatch (review R8 #9)', () => {
    const deleteVia = { path: 'PCB_PrimitiveVia.delete', args: [['via-1']], confirmWrite: true };

    it('settles a confirmed raw delete that threw EASYEDA_API_ERROR as unknown and dangling', async () => {
      resetPcbCommandGroupsForTests();
      const call = vi.fn(async () => {
        throw Object.assign(new Error('native delete failed'), { code: 'EASYEDA_API_ERROR' });
      });
      const tool = createDevRegistry().get('easyeda_api_call')!;
      const result = await tool.handler(createDevContext(call), deleteVia);
      expect(result).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      expect((result as { error: string }).error).toMatch(
        /outcome is unknown.*COMMAND_GROUP_DANGLING/,
      );
      expect(getOpenGroup('pcb-focused')).toMatchObject({
        owner: 'ungrouped-write',
        state: 'dangling',
      });
      resetPcbCommandGroupsForTests();
    });

    it('settles a create that returned nothing as unknown and dangling', async () => {
      resetPcbCommandGroupsForTests();
      const call = vi.fn(async () => ({ path: 'PCB_PrimitiveVia.create', result: undefined }));
      const tool = createDevRegistry().get('easyeda_api_call')!;
      const result = await tool.handler(createDevContext(call), {
        path: 'PCB_PrimitiveVia.create',
        args: [],
        confirmWrite: true,
      });
      expect(result).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      expect(getOpenGroup('pcb-focused')).toMatchObject({ owner: 'ungrouped-write' });
      resetPcbCommandGroupsForTests();
    });

    it.each(['TARGET_DOCUMENT_MISMATCH', 'INVALID_PARAMS', 'BRIDGE_NOT_CONNECTED'])(
      'leaves no marker when the raw delete was refused before dispatch (%s)',
      async (code) => {
        resetPcbCommandGroupsForTests();
        const call = vi.fn(async () => {
          throw Object.assign(new Error('refused'), { code });
        });
        const tool = createDevRegistry().get('easyeda_api_call')!;
        const result = await tool.handler(createDevContext(call), deleteVia);
        expect(result).toMatchObject({ ok: false, writeOutcome: 'not_attempted' });
        expect(getOpenGroup('pcb-focused')).toBeUndefined();
      },
    );
  });

  it.each(['PCB_PrimitivePour.getAll', 'DMT_Project.getCurrentProjectInfo'])(
    'does not infer a mutation from a getter %s',
    async (path) => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_api_call');
      const call = vi.fn().mockResolvedValue({ path, result: [] });
      const result = await tool?.handler(createDevContext(call), { path, args: [] });
      expect(result).toMatchObject({ ok: true, path });
      expect(call).toHaveBeenCalledWith('api.call', { path, args: [] });
    },
  );

  it('registers the read-only schematic wire probe in dev profile', async () => {
    const config = EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' });
    const registry = new ToolRegistry();
    registry.setProfile('dev');
    registerBuiltinTools(registry, config);
    const tool = registry.get('easyeda_wire_probe');
    const bridgeCall = vi.fn().mockResolvedValue({
      total: 1,
      samples: [{ primitiveId: 'w1', net: '+5V', line: [1, 2, 3, 4] }],
    });

    expect(tool).toBeDefined();
    expect(tool?.confirmWrite).toBe(false);

    const result = await tool?.handler(createDevContext(bridgeCall), { limit: 5 });

    expect(bridgeCall).toHaveBeenCalledWith('system.inspectWires', { limit: 5 });
    expect(result).toEqual({
      total: 1,
      samples: [{ primitiveId: 'w1', net: '+5V', line: [1, 2, 3, 4] }],
    });
  });

  it('returns not_available when the bridge does not expose wire inspection', async () => {
    const config = EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' });
    const registry = new ToolRegistry();
    registry.setProfile('dev');
    registerBuiltinTools(registry, config);
    const tool = registry.get('easyeda_wire_probe');
    const bridgeCall = vi
      .fn()
      .mockRejectedValue(new Error('SCH_PrimitiveWire.getAll is not available'));

    const result = await tool?.handler(createDevContext(bridgeCall), { limit: 5 });

    expect(result).toMatchObject({
      total: 0,
      samples: [],
      not_available: true,
      error: 'SCH_PrimitiveWire.getAll is not available',
    });
  });

  it('runs a consolidated EasyEDA live smoke report', async () => {
    const registry = createDevRegistry();
    const tool = registry.get('easyeda_live_smoke_report');
    const bridgeCall = vi.fn(async (method: string) => {
      switch (method) {
        case 'system.getStatus':
          return { connected: true, easyedaVersion: '3.2.149' };
        case 'system.apiInventory':
          return {
            total: 2,
            classes: [{ className: 'DMT_Board' }, { className: 'SCH_PrimitiveWire' }],
          };
        case 'system.inspectComponents':
          return { total: 2, samples: [{ designator: 'R1' }] };
        case 'system.inspectWires':
          return { total: 2, samples: [{ primitiveId: 'wire-1', line: [360, 575, 285, 500] }] };
        case 'schematic.listNets':
          return [
            { netName: 'GND', nodes: [{ component: 'R1', pin: '1' }] },
            { netName: '+5V', nodes: [{ component: 'R1', pin: '2' }] },
          ];
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const result = (await tool?.handler(createDevContext(bridgeCall), {
      projectId: '',
      limit: 10,
      includeRaw: true,
    })) as {
      ok: boolean;
      checks: Array<{ id: string; ok: boolean }>;
      summary: {
        component_total?: number;
        wire_total?: number;
        net_total?: number;
        net_names?: string[];
      };
      raw?: { nets?: unknown };
    };

    expect(tool).toBeDefined();
    expect(tool?.confirmWrite).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength(5);
    expect(result.checks.every((check) => check.ok)).toBe(true);
    expect(result.summary).toMatchObject({
      component_total: 2,
      wire_total: 2,
      net_total: 2,
      net_names: ['GND', '+5V'],
    });
    expect(result.raw?.nets).toEqual([
      { netName: 'GND', nodes: [{ component: 'R1', pin: '1' }] },
      { netName: '+5V', nodes: [{ component: 'R1', pin: '2' }] },
    ]);
    expect(bridgeCall).toHaveBeenCalledWith(
      'schematic.listNets',
      { projectId: '' },
      { timeoutMs: 15000 },
    );
  });

  it('keeps the live smoke report running and marks failed checks', async () => {
    const registry = createDevRegistry();
    const tool = registry.get('easyeda_live_smoke_report');
    const bridgeCall = vi.fn(async (method: string) => {
      if (method === 'system.inspectWires') throw new Error('wire inspection failed');
      return method === 'schematic.listNets' ? [] : { total: 0 };
    });

    const result = (await tool?.handler(createDevContext(bridgeCall), {
      includeRaw: false,
    })) as {
      ok: boolean;
      checks: Array<{ id: string; ok: boolean; error?: string }>;
      raw?: unknown;
    };

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === 'wires')).toMatchObject({
      ok: false,
      error: 'wire inspection failed',
    });
    expect(result.raw).toBeUndefined();
    expect(bridgeCall).toHaveBeenCalledTimes(5);
  });

  describe('easyeda_live_write_regression', () => {
    const testDeviceItem = { uuid: 'dev-uuid', libraryUuid: 'lib-uuid' };

    it('runs the schematic scope end to end and reports every step ok', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');
      expect(tool).toBeDefined();
      expect(tool?.confirmWrite).toBe(true);

      let capturedNetA = '';
      const bridgeCall = vi.fn(async (method: string, params?: unknown) => {
        if (method === 'schematic.placeComponent') {
          const p = params as { x: number };
          return { primitiveId: p.x === 900 ? 'compA' : 'compB' };
        }
        if (method === 'schematic.connectPinToNet') {
          const p = params as { primitiveId: string; pinNumber: string; netName: string };
          if (p.pinNumber === '1') capturedNetA = p.netName;
          return { primitiveId: `wire-${p.primitiveId}-${p.pinNumber}` };
        }
        if (method === 'schematic.listNets') {
          return [{ netName: capturedNetA, nodes: [{}, {}] }];
        }
        if (method === 'api.call') {
          return {
            result: [
              { pinNumber: '1', pinName: '1', x: 10, y: 10, rotation: 0, pinLength: 10 },
              { pinNumber: '2', pinName: '2', x: 20, y: 10, rotation: 0, pinLength: 10 },
            ],
          };
        }
        if (method === 'schematic.addWire') {
          throw new Error('NET_COLLISION: point (20, 10) coincides with an existing pin');
        }
        if (method === 'schematic.deletePrimitive') return undefined;
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        projectId: 'proj-1',
        testDeviceItem,
        scope: 'schematic',
        confirmWrite: true,
      })) as {
        ok: boolean;
        steps: Array<{ id: string; ok: boolean; error?: string }>;
        cleanup_performed: boolean;
      };

      expect(result.ok).toBe(true);
      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['schematic.place_a']?.ok).toBe(true);
      expect(byId['schematic.place_b']?.ok).toBe(true);
      expect(byId['schematic.connect_a_pin1']?.ok).toBe(true);
      expect(byId['schematic.connect_b_pin1_same_net']?.ok).toBe(true);
      expect(byId['schematic.verify_net_merge']?.ok).toBe(true);
      expect(byId['schematic.collision_guard_blocks_foreign_net']?.ok).toBe(true);
      expect(result.cleanup_performed).toBe(true);
      expect(bridgeCall).toHaveBeenCalledWith('schematic.deletePrimitive', {
        primitiveIds: expect.arrayContaining(['compA', 'compB']),
      });
    });

    it('flags a failed step but still cleans up primitives created before the failure', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      const bridgeCall = vi.fn(async (method: string, params?: unknown) => {
        if (method === 'schematic.placeComponent') {
          const p = params as { x: number };
          if (p.x === 900) return { primitiveId: 'compA' };
          throw new Error('place failed');
        }
        if (method === 'schematic.deletePrimitive') return undefined;
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        projectId: 'proj-1',
        testDeviceItem,
        scope: 'schematic',
        confirmWrite: true,
      })) as {
        ok: boolean;
        steps: Array<{ id: string; ok: boolean; error?: string }>;
        cleanup_performed: boolean;
      };

      expect(result.ok).toBe(false);
      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['schematic.place_a']?.ok).toBe(true);
      expect(byId['schematic.place_b']?.ok).toBe(false);
      expect(result.cleanup_performed).toBe(true);
      expect(bridgeCall).toHaveBeenCalledWith('schematic.deletePrimitive', {
        primitiveIds: ['compA'],
      });
    });

    it('runs the pcb scope and verifies delete actually removes the via', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      let viaDeleted = false;
      const bridgeCall = vi.fn(async (method: string) => {
        if (method === 'api.call') return { result: { uuid: 'proj-focused' } };
        if (method === 'pcb.addVia') return { primitiveId: 'via1' };
        if (method === 'pcb.addTrack') return { primitiveIds: ['trk1'] };
        if (method === 'pcb.listVias') {
          return { items: viaDeleted ? [] : [{ primitiveId: 'via1' }] };
        }
        if (method === 'pcb.deleteComponent') {
          viaDeleted = true;
          return { notFound: [] };
        }
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        testDeviceItem,
        scope: 'pcb',
        confirmWrite: true,
      })) as {
        ok: boolean;
        steps: Array<{ id: string; ok: boolean; error?: string }>;
        cleanup_performed: boolean;
      };

      expect(result.ok).toBe(true);
      expect(result.cleanup_performed).toBe(false); // pcb scope self-cleans, no schematic primitives
      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['pcb.add_via']?.ok).toBe(true);
      expect(byId['pcb.add_track']?.ok).toBe(true);
      expect(byId['pcb.verify_readback']?.ok).toBe(true);
      expect(byId['pcb.delete_and_verify_gone']?.ok).toBe(true);
      // pcb.list* reads are project-scoped by the extension: the focused project id is resolved once.
      const viaReads = bridgeCall.mock.calls.filter(([method]) => method === 'pcb.listVias');
      expect(viaReads).toHaveLength(2);
      for (const [, params] of viaReads as unknown as Array<[string, Record<string, unknown>]>) {
        expect(params).toMatchObject({ projectId: 'proj-focused' });
      }
      expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
      // Native PCB geometry is mil: 0.3 mm drill / 0.6 mm via / 0.2 mm track.
      const [, viaParams] = bridgeCall.mock.calls.find(([method]) => method === 'pcb.addVia') as [
        string,
        Record<string, number>,
      ];
      expect(viaParams.holeSize).toBeCloseTo(11.811, 3);
      expect(viaParams.outerDiameter).toBeCloseTo(23.622, 3);
      expect(viaParams.outerDiameter).toBeGreaterThan(viaParams.holeSize);
      const [, trackParams] = bridgeCall.mock.calls.find(
        ([method]) => method === 'pcb.addTrack',
      ) as [string, Record<string, number>];
      expect(trackParams.width).toBeCloseTo(7.874, 3);
    });

    it('scopes pcb via read-back to the supplied projectId without resolving focus', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      let viaDeleted = false;
      const bridgeCall = vi.fn(async (method: string) => {
        if (method === 'pcb.addVia') return { primitiveId: 'via1' };
        if (method === 'pcb.addTrack') return { primitiveIds: ['trk1'] };
        if (method === 'pcb.listVias') {
          return { items: viaDeleted ? [] : [{ primitiveId: 'via1' }] };
        }
        if (method === 'pcb.deleteComponent') {
          viaDeleted = true;
          return { notFound: [] };
        }
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        projectId: 'proj-explicit',
        testDeviceItem,
        scope: 'pcb',
        confirmWrite: true,
      })) as { ok: boolean };

      expect(result.ok).toBe(true);
      expect(bridgeCall).toHaveBeenCalledWith(
        'pcb.listVias',
        expect.objectContaining({ projectId: 'proj-explicit' }),
      );
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it('fails the via read-back step when the focused project id is unavailable', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      const bridgeCall = vi.fn(async (method: string) => {
        if (method === 'api.call') return { result: null };
        if (method === 'pcb.addVia') return { primitiveId: 'via1' };
        if (method === 'pcb.addTrack') return { primitiveIds: ['trk1'] };
        if (method === 'pcb.listVias') return { items: [{ primitiveId: 'via1' }] };
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        testDeviceItem,
        scope: 'pcb',
        confirmWrite: true,
      })) as { steps: Array<{ id: string; ok: boolean; error?: string }> };

      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['pcb.verify_readback']?.ok).toBe(false);
      expect(byId['pcb.verify_readback']?.error).toContain('project UUID is unavailable');
      expect(bridgeCall.mock.calls.some(([method]) => method === 'pcb.listVias')).toBe(false);
    });

    it('fails the delete_and_verify_gone step when a primitive survives deletion', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      const bridgeCall = vi.fn(async (method: string) => {
        if (method === 'api.call') return { result: { uuid: 'proj-focused' } };
        if (method === 'pcb.addVia') return { primitiveId: 'via1' };
        if (method === 'pcb.addTrack') return { primitiveIds: ['trk1'] };
        if (method === 'pcb.listVias') return { items: [{ primitiveId: 'via1' }] };
        if (method === 'pcb.deleteComponent') return { notFound: [] }; // reports success but via never actually disappears
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        testDeviceItem,
        scope: 'pcb',
        confirmWrite: true,
      })) as { steps: Array<{ id: string; ok: boolean; error?: string }> };

      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['pcb.delete_and_verify_gone']?.ok).toBe(false);
      expect(byId['pcb.delete_and_verify_gone']?.error).toContain('still present');
    });

    it('fails the delete_and_verify_gone step when the extension reports an unproven delete', async () => {
      const registry = createDevRegistry();
      const tool = registry.get('easyeda_live_write_regression');

      const bridgeCall = vi.fn(async (method: string) => {
        if (method === 'api.call') return { result: { uuid: 'proj-focused' } };
        if (method === 'pcb.addVia') return { primitiveId: 'via1' };
        if (method === 'pcb.addTrack') return { primitiveIds: ['trk1'] };
        if (method === 'pcb.listVias') return { items: [] };
        if (method === 'pcb.deleteComponent') return { notFound: [], failed: ['trk1'] };
        return null;
      });

      const result = (await tool?.handler(createDevContext(bridgeCall), {
        testDeviceItem,
        scope: 'pcb',
        confirmWrite: true,
      })) as { steps: Array<{ id: string; ok: boolean; error?: string }> };

      const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
      expect(byId['pcb.delete_and_verify_gone']?.ok).toBe(false);
      expect(byId['pcb.delete_and_verify_gone']?.error).toContain('trk1');
    });
  });
});
