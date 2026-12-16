import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ToolRegistry,
  getRequiredToolScopes,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import { registerAutoroutingTools } from '../../../src/tools/L2_autorouting.js';
import { EnvSchema } from '../../../src/config/env.js';
import { getOpenGroup } from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS, admissionRefusal, pcbWritesIn } from './pcb-admission-blockers.js';

const validCircuitIR = {
  metadata: {},
  devices: [{ id: 'dev-u1', ref: 'U1' }],
};

function passingBoardData() {
  return {
    widthMm: 60,
    heightMm: 40,
    layerCount: 2,
    hasOutline: true,
    mountingHoleCount: 4,
    hasLayerStack: true,
    hasNetClasses: true,
    hasClearanceRules: true,
    hasKeepoutAreas: true,
    hasPlacementZones: true,
    hasFiducials: true,
    hasTestPads: true,
    hasHighVoltage: false,
    manufacturingProcess: 'standard',
    hasQuantity: true,
    hasDrillFile: true,
    copperToEdgeViolationCount: 0,
    minDrillMm: 0.3,
    minAnnularRingMm: 0.15,
    solderMaskSliverViolationCount: 0,
    silkscreenOverPadCount: 0,
    smtComponentCount: 4,
    fiducialCount: 3,
    toolingHoleCount: 2,
    polarizedComponentCount: 0,
    polarityMarkCount: 0,
    componentSpacingViolationCount: 0,
    criticalNetNames: [],
    testPointNets: [],
    requiresProgrammingHeader: false,
    hasFabricationNotes: true,
  };
}

const FOCUSED_PCB = { uuid: 'pcb-1', parentProjectUuid: 'proj-1', documentType: 3 };

describe('Autorouting Tools', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let bridgeCall: ReturnType<typeof vi.fn>;
  let tmpArtifactDir: string;

  beforeEach(() => {
    registry = new ToolRegistry();
    const config = EnvSchema.parse({ NODE_ENV: 'test' });
    registerAutoroutingTools(registry, config);

    bridgeCall = vi.fn();
    tmpArtifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autorouting-tools-'));

    context = {
      profile: 'full',
      bridge: {
        connected: true,
        // PCB writes pin the focused PCB (api.call) for the shared writer admission; the
        // harness answers that read and forwards every other request to bridgeCall.
        call: ((method: string, params?: unknown, opts?: unknown) =>
          method === 'api.call' &&
          (params as { path?: string } | undefined)?.path ===
            'DMT_SelectControl.getCurrentDocumentInfo'
            ? Promise.resolve({ result: FOCUSED_PCB })
            : opts === undefined
              ? bridgeCall(method, params)
              : bridgeCall(method, params, opts)) as ToolContext['bridge']['call'],
      },
      config: {
        bridgeTimeoutMs: 1000,
        artifactDir: tmpArtifactDir,
      },
      vendors: {
        lcsc: null,
        jlcpcb: null,
        mouser: null,
        digikey: null,
      },
    } as unknown as ToolContext;
  });

  afterEach(() => {
    fs.rmSync(tmpArtifactDir, { recursive: true, force: true });
  });

  describe('easyeda_pcb_floorplan', () => {
    it('returns a structured error for invalid CircuitIR rather than throwing', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      const result = (await tool?.handler(context, {
        circuitIR: { not: 'valid' },
        devices: [{ deviceId: 'x', ref: 'X', widthMm: 1, heightMm: 1 }],
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        mode: 'preview',
      })) as any;
      expect(result.not_available).toBe(true);
      expect(result.blocked).toBe(true);
      expect(bridgeCall).not.toHaveBeenCalled();
    });

    it('preview mode returns a plan without calling the bridge', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      const result = (await tool?.handler(context, {
        circuitIR: validCircuitIR,
        devices: [{ deviceId: 'dev-u1', ref: 'U1', widthMm: 5, heightMm: 5 }],
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        mode: 'preview',
      })) as any;
      expect(bridgeCall).not.toHaveBeenCalled();
      expect(result.applied).toBe(false);
      expect(result.placements).toHaveLength(1);
    });

    it('blocks apply when confirmWrite is not true', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      const result = (await tool?.handler(context, {
        circuitIR: validCircuitIR,
        devices: [
          { deviceId: 'dev-u1', ref: 'U1', primitiveId: 'pcb-u1', widthMm: 5, heightMm: 5 },
        ],
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        mode: 'apply',
      })) as any;
      expect(bridgeCall).not.toHaveBeenCalled();
      expect(result.applied).toBe(false);
      expect(result.error).toMatch(/confirmWrite=true is required/);
    });

    it('blocks apply when a device has not been synced to an existing PCB primitive', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      const result = (await tool?.handler(context, {
        circuitIR: validCircuitIR,
        devices: [{ deviceId: 'dev-u1', ref: 'U1', widthMm: 5, heightMm: 5 }],
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        mode: 'apply',
        confirmWrite: true,
      })) as any;
      expect(result.applied).toBe(false);
      expect(result.blocked).toBe(true);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'LAYOUT_COMPONENT_NOT_ON_BOARD' }),
        ]),
      );
      expect(bridgeCall).not.toHaveBeenCalled();
    });
    it('applies through the verified transform path and reports a transport failure as unknown', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      const board = new Map([
        ['pcb-u1', { primitiveId: 'pcb-u1', x: 0, y: 0, rotation: 0, layer: 1, locked: false }],
      ]);
      let failModify = false;
      bridgeCall.mockImplementation(async (method: string, params: any) => {
        if (method === 'api.call' && params?.path === 'DMT_Project.getCurrentProjectInfo') {
          return { result: { uuid: 'project-1' } };
        }
        if (method === 'pcb.listComponents') return { total: 1, items: [...board.values()] };
        if (method === 'pcb.modifyComponent') {
          if (failModify) throw new Error('Bridge request timed out');
          const current = board.get(params.primitiveId)!;
          board.set(params.primitiveId, { ...current, ...params.property });
          return { primitiveId: params.primitiveId };
        }
        throw new Error(`unexpected ${method}`);
      });
      const input = {
        circuitIR: validCircuitIR,
        devices: [
          { deviceId: 'dev-u1', ref: 'U1', primitiveId: 'pcb-u1', widthMm: 5, heightMm: 5 },
        ],
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        mode: 'apply',
        confirmWrite: true,
      };

      const applied = (await tool?.handler(context, input)) as any;
      expect(applied).toMatchObject({ success: true, applied: true, write_outcome: 'applied' });
      // Every request of the admitted apply is guarded with the pinned (focused) PCB.
      expect(bridgeCall).toHaveBeenCalledWith('pcb.listComponents', {
        projectId: 'project-1',
        expectedPcbUuid: 'pcb-1',
      });

      board.set('pcb-u1', { ...board.get('pcb-u1')!, x: 0, y: 0 });
      failModify = true;
      const unknown = (await tool?.handler(context, input)) as any;
      expect(unknown).toMatchObject({ success: false, applied: false, write_outcome: 'unknown' });
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it.each(ADMISSION_BLOCKERS)(
      'refuses a floorplan apply before any write while %s',
      async (_, block) => {
        block('pcb-1');
        await admissionRefusal(() =>
          registry.get('easyeda_pcb_floorplan')!.handler(context, {
            circuitIR: validCircuitIR,
            devices: [
              { deviceId: 'dev-u1', ref: 'U1', primitiveId: 'pcb-u1', widthMm: 5, heightMm: 5 },
            ],
            board: { widthMm: 100, heightMm: 80 },
            anchor: { x: 10, y: 10 },
            mode: 'apply',
            confirmWrite: true,
          }),
        );
        expect(bridgeCall).not.toHaveBeenCalled();
      },
    );

    it('uses the current native rotation for bounds when a device omits rotation', async () => {
      const tool = registry.get('easyeda_pcb_floorplan');
      bridgeCall.mockImplementation(async (method: string, params: any) => {
        if (method === 'api.call' && params?.path === 'DMT_Project.getCurrentProjectInfo') {
          return { result: { uuid: 'project-1' } };
        }
        if (method === 'pcb.listComponents') {
          return {
            total: 1,
            items: [{ primitiveId: 'pcb-u1', x: 0, y: 0, rotation: 90, layer: 1, locked: false }],
          };
        }
        throw new Error(`unexpected ${method}`);
      });

      const result = (await tool?.handler(context, {
        circuitIR: validCircuitIR,
        devices: [
          { deviceId: 'dev-u1', ref: 'U1', primitiveId: 'pcb-u1', widthMm: 8, heightMm: 2 },
        ],
        board: { widthMm: 20, heightMm: 20 },
        anchor: { x: 10, y: 2 },
        mode: 'apply',
        confirmWrite: true,
      })) as any;

      expect(result).toMatchObject({ success: false, applied: false, blocked: true });
      expect(result.placements[0]).toMatchObject({ rotation: 90 });
      expect(result.issues.map((entry: { code: string }) => entry.code)).toContain(
        'LAYOUT_COMPONENT_OUTSIDE_BOARD',
      );
      expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
    });
  });

  describe('easyeda_pcb_autoroute', () => {
    it.each(['foreign-project', 'missing-identity'])(
      'refuses native autorouting without the requested PCB identity (%s)',
      async (scenario) => {
        bridgeCall.mockImplementation(async (method: string, params?: { path?: string }) => {
          if (method === 'system.getStatus')
            return { documentTargetGuard: true, documentProjectGuard: true };
          if (method === 'api.read') {
            if (scenario === 'missing-identity') return {};
            if (params?.path === 'DMT_Project.getCurrentProjectInfo')
              return { result: { uuid: 'foreign-project' } };
            return {
              result: {
                uuid: 'foreign-pcb',
                documentType: 3,
                parentProjectUuid: 'foreign-project',
              },
            };
          }
          if (method === 'api.call') return { result: { success: true } };
          return {};
        });
        const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
          projectId: 'proj-1',
          confirmWrite: true,
          gateMode: 'warn',
          boardData: passingBoardData(),
        });
        expect(
          bridgeCall.mock.calls.some(
            ([method, params]) =>
              method === 'api.call' && params.path === 'PCB_Document.autoRouting',
          ),
        ).toBe(false);
        expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
      },
    );

    function mockFocusedBridge(implementation: (method: string) => unknown = () => ({})) {
      bridgeCall.mockImplementation(async (method: string, params?: { path?: string }) => {
        if (method === 'system.getStatus')
          return { documentTargetGuard: true, documentProjectGuard: true };
        if (method === 'api.read')
          return {
            result:
              params?.path === 'DMT_Project.getCurrentProjectInfo'
                ? { uuid: 'proj-1' }
                : { uuid: 'pcb-1', parentProjectUuid: 'proj-1', documentType: 3 },
          };
        const response = await implementation(method);
        if (method === 'api.call')
          return {
            ...(response as object),
            targetDocument: {
              uuid: 'pcb-1',
              projectUuid: 'proj-1',
              name: 'PCB',
              documentType: 'pcb',
            },
          };
        return response;
      });
    }

    beforeEach(() => mockFocusedBridge());

    it.each([
      'old-extension',
      'wrong-pcb',
      'schematic-tab',
      'focus-changed',
      'caller-pcb',
      'caller-schematic',
    ])('refuses an unsafe autoroute target (%s)', async (scenario) => {
      let reads = 0;
      bridgeCall.mockImplementation(async (method: string, params?: { path?: string }) => {
        if (method === 'system.getStatus')
          return {
            documentTargetGuard: true,
            documentProjectGuard: scenario !== 'old-extension',
          };
        if (method === 'api.read') {
          if (params?.path === 'DMT_Project.getCurrentProjectInfo')
            return { result: { uuid: 'proj-1' } };
          reads++;
          return {
            result: {
              uuid:
                scenario === 'wrong-pcb' || (scenario === 'focus-changed' && reads > 1)
                  ? 'pcb-2'
                  : 'pcb-1',
              parentProjectUuid: 'proj-1',
              documentType: scenario === 'schematic-tab' ? 1 : 3,
            },
          };
        }
        return {};
      });
      const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        ...(scenario === 'wrong-pcb' ? { expectedPcbUuid: 'pcb-1' } : {}),
        ...(scenario === 'caller-pcb' ? { expectedPcbUuid: 'pcb-2' } : {}),
        ...(scenario === 'caller-schematic' ? { expectedSchematicPageUuid: 'page-1' } : {}),
        confirmWrite: true,
        gateMode: 'warn',
        boardData: passingBoardData(),
      });
      expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it.each(['missing', 'foreign', 'no-success'])(
      'does not claim verified autoroute success from %s native response',
      async (scenario) => {
        const targetDocument = {
          uuid: 'pcb-1',
          projectUuid: 'proj-1',
          name: 'PCB',
          documentType: 'pcb',
        };
        bridgeCall.mockImplementation(async (method: string, params?: { path?: string }) => {
          if (method === 'system.getStatus')
            return { documentTargetGuard: true, documentProjectGuard: true };
          if (method === 'api.read')
            return {
              result:
                params?.path === 'DMT_Project.getCurrentProjectInfo'
                  ? { uuid: 'proj-1' }
                  : { uuid: 'pcb-1', parentProjectUuid: 'proj-1', documentType: 3 },
            };
          if (method === 'api.call')
            return {
              result: scenario === 'no-success' ? {} : { success: true },
              ...(scenario === 'missing'
                ? {}
                : {
                    targetDocument:
                      scenario === 'foreign'
                        ? { ...targetDocument, projectUuid: 'other' }
                        : targetDocument,
                  }),
            };
          return {};
        });
        const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
          projectId: 'proj-1',
          confirmWrite: true,
          gateMode: 'warn',
          boardData: passingBoardData(),
        });
        expect(result).toMatchObject({ success: false, overall_verdict: 'failed' });
        expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
      },
    );

    it.each([3, 4, 5])(
      'withholds post-route checks when focus changes at read %i',
      async (switchRead) => {
        let reads = 0;
        bridgeCall.mockImplementation(async (method: string, params?: { path?: string }) => {
          if (method === 'system.getStatus')
            return { documentTargetGuard: true, documentProjectGuard: true };
          if (method === 'api.read')
            return {
              result:
                params?.path === 'DMT_Project.getCurrentProjectInfo'
                  ? { uuid: 'proj-1' }
                  : {
                      uuid: ++reads >= switchRead ? 'pcb-2' : 'pcb-1',
                      parentProjectUuid: 'proj-1',
                      documentType: 3,
                    },
            };
          if (method === 'api.call')
            return {
              result: { success: true },
              targetDocument: {
                uuid: 'pcb-1',
                projectUuid: 'proj-1',
                name: 'PCB',
                documentType: 'pcb',
              },
            };
          if (method === 'design.drc') return { passed: true };
          return {};
        });
        const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
          projectId: 'proj-1',
          confirmWrite: true,
          gateMode: 'warn',
          boardData: passingBoardData(),
        });
        expect(result).toMatchObject({
          success: true,
          overall_verdict: 'partial',
          post_route_drc: undefined,
          post_route_constraint_report: undefined,
        });
        expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
      },
    );

    it.each([{ connected: false }, { registryMismatch: true }, { extensionVersionMismatch: true }])(
      'refuses an incompatible or disconnected bridge (%j)',
      async (bridgeState) => {
        const result = await registry.get('easyeda_pcb_autoroute')?.handler(
          { ...context, bridge: { ...context.bridge, ...bridgeState } },
          {
            projectId: 'proj-1',
            confirmWrite: true,
            gateMode: 'warn',
            boardData: passingBoardData(),
          },
        );
        expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
        expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
      },
    );

    it('blocks when guard capability discovery fails', async () => {
      bridgeCall.mockRejectedValue(new Error('native status unavailable'));
      const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: passingBoardData(),
      });
      expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
      expect(bridgeCall.mock.calls).toEqual([['system.getStatus', {}]]);
    });

    it.each([{}, null, 'unavailable', { not_available: true }])(
      'withholds absent or malformed native DRC evidence (%j)',
      async (drc) => {
        mockFocusedBridge(async (method) => {
          if (method === 'api.call') return { result: { success: true } };
          if (method === 'design.drc') return drc;
          return {};
        });
        const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
          projectId: 'proj-1',
          confirmWrite: true,
          gateMode: 'warn',
          boardData: passingBoardData(),
        });
        expect(result).toMatchObject({
          success: true,
          overall_verdict: 'partial',
          post_route_drc: undefined,
        });
        expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
      },
    );

    it('derives DRC counts from the native violations when explicit counts are absent', async () => {
      mockFocusedBridge(async (method) => {
        if (method === 'api.call') return { result: { success: true } };
        if (method === 'design.drc')
          return { violations: [{ severity: 'error' }, { severity: 'warning' }] };
        return {};
      });
      const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: passingBoardData(),
      });
      expect(result).toMatchObject({
        success: true,
        overall_verdict: 'partial',
        post_route_drc: {
          passed: false,
          total_violations: 2,
          error_count: 1,
          warning_count: 1,
        },
      });
    });

    it('does not retry native routing when post-route DRC throws', async () => {
      mockFocusedBridge(async (method) => {
        if (method === 'api.call') return { result: { success: true } };
        if (method === 'design.drc') throw new Error('DRC unavailable');
        return {};
      });
      const result = await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      });
      expect(result).toMatchObject({
        success: true,
        overall_verdict: 'partial',
        post_route_drc: undefined,
      });
      expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
    });

    it('withholds constraint evidence when the post-route board read fails', async () => {
      let routed = false;
      let connectedReads = 0;
      const bridge = {
        ...context.bridge,
        get connected() {
          // After routing: focus, focus after DRC, board evidence, final focus.
          if (routed && ++connectedReads === 3) throw new Error('board evidence unavailable');
          return true;
        },
      };
      mockFocusedBridge(async (method) => {
        if (method === 'api.call') {
          routed = true;
          return { result: { success: true } };
        }
        if (method === 'design.drc') return { passed: true };
        return {};
      });
      const result = await registry
        .get('easyeda_pcb_autoroute')
        ?.handler(
          { ...context, bridge },
          { projectId: 'proj-1', confirmWrite: true, boardData: passingBoardData() },
        );
      expect(result).toMatchObject({
        success: true,
        overall_verdict: 'partial',
        post_route_drc: { passed: true },
        post_route_constraint_report: undefined,
      });
      expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(1);
    });

    it('blocks when confirmWrite is not true, without any bridge calls', async () => {
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, { projectId: 'proj-1' })) as any;
      expect(bridgeCall).not.toHaveBeenCalled();
      expect(result.overall_verdict).toBe('blocked');
    });

    it('blocks on pre-flight constraint errors without calling the autorouter', async () => {
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: { hasOutline: false },
      })) as any;
      expect(result.blocked_by_preflight).toBe(true);
      expect(result.overall_verdict).toBe('blocked');
      // The pre-flight reads board evidence from the bridge, but never reaches the autorouter.
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it('names the unknown checks when it blocks a board with no errors (default gateMode block)', async () => {
      mockFocusedBridge(async () => ({}));
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: { hasOutline: true, layerCount: 2, hasLayerStack: true },
      })) as any;
      expect(result.overall_verdict).toBe('blocked');
      expect(result.preflight.error_count).toBe(0);
      expect(result.preflight.unknown_count).toBeGreaterThan(0);
      expect(result.preflight.gate_mode).toBe('block');
      expect(result.summary).toContain('unknown check(s)');
      expect(result.summary).toContain('gateMode');
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it("routes with gateMode 'warn' when only unknown checks remain, and reports them", async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') {
          return {
            result: { success: true, totalNetsCount: 3, successNetsCount: 3, failedNets: [] },
          };
        }
        if (method === 'design.drc') {
          return {
            violations: [],
            totalViolations: 0,
            errorCount: 0,
            warningCount: 0,
            passed: true,
          };
        }
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: { hasOutline: true, layerCount: 2, hasLayerStack: true },
      })) as any;
      expect(result.blocked_by_preflight).toBe(false);
      expect(result.autoroute_result.started).toBe(true);
      expect(result.preflight.passed).toBe(true);
      expect(result.preflight.gate_mode).toBe('warn');
      expect(result.preflight.unknown_count).toBeGreaterThan(0);
      expect(result.preflight.unknown_checks.length).toBe(result.preflight.unknown_count);
    });

    it("still blocks on pre-flight errors with gateMode 'warn'", async () => {
      mockFocusedBridge(async () => ({}));
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: { hasOutline: false },
      })) as any;
      expect(result.overall_verdict).toBe('blocked');
      expect(result.preflight.error_count).toBeGreaterThan(0);
      expect(result.summary).toContain('Fix the errors');
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it('merges caller boardData over the bridge evidence instead of replacing it', async () => {
      // The bridge measures the outline and holes; the caller supplies everything else.
      const measured = {
        widthMm: 60,
        heightMm: 40,
        hasOutline: true,
        mountingHoleCount: 4,
        minDrillMm: 0.3,
      };
      const callerPart = passingBoardData() as Record<string, unknown>;
      for (const key of Object.keys(measured)) delete callerPart[key];
      const routeOk = async (method: string) => {
        if (method === 'api.call') {
          return {
            result: { success: true, totalNetsCount: 1, successNetsCount: 1, failedNets: [] },
          };
        }
        if (method === 'design.drc') {
          return {
            violations: [],
            totalViolations: 0,
            errorCount: 0,
            warningCount: 0,
            passed: true,
          };
        }
        return {};
      };
      const tool = registry.get('easyeda_pcb_autoroute');

      mockFocusedBridge(async (method: string) =>
        method === 'board.getDimensions' ? measured : routeOk(method),
      );
      const merged = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: callerPart,
      })) as any;
      expect(merged.blocked_by_preflight).toBe(false);
      expect(merged.preflight.unknown_count).toBe(0);

      // Without the bridge measurements the same caller data leaves the outline and holes unknown.
      mockFocusedBridge(routeOk);
      const callerOnly = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: callerPart,
      })) as any;
      expect(callerOnly.blocked_by_preflight).toBe(true);
      expect(callerOnly.preflight.unknown_count).toBeGreaterThan(0);
    });

    it('waits longer than the default bridge timeout for the native autorouter', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') {
          return {
            result: { success: true, totalNetsCount: 1, successNetsCount: 1, failedNets: [] },
          };
        }
        if (method === 'design.drc') {
          return {
            violations: [],
            totalViolations: 0,
            errorCount: 0,
            warningCount: 0,
            passed: true,
          };
        }
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: { hasOutline: true, layerCount: 2, hasLayerStack: true },
      });
      const autorouteCall = bridgeCall.mock.calls.find(([method]) => method === 'api.call');
      expect(autorouteCall?.[2]?.timeoutMs).toBeGreaterThanOrEqual(5 * 60 * 1000);
      expect(autorouteCall?.[1]).toMatchObject({
        path: 'PCB_Document.autoRouting',
        expectedProjectUuid: 'proj-1',
        expectedPcbUuid: 'pcb-1',
      });
    });

    it('keeps known errors blocking: gateMode only accepts warn and block', () => {
      const tool = registry.get('easyeda_pcb_autoroute');
      expect(() =>
        tool?.inputSchema.parse({ projectId: 'p', confirmWrite: true, gateMode: 'off' }),
      ).toThrow();
    });

    it('blocks on unknown evidence when the bridge reads fail, without calling the autorouter', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method.startsWith('board.')) throw new Error('bridge down');
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
      })) as any;
      expect(result.overall_verdict).toBe('blocked');
      expect(result.preflight.unknown_count).toBeGreaterThan(0);
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it('refuses unavailable native context even with caller boardData', async () => {
      const throwingBridge = {
        get connected(): boolean {
          throw new Error('bridge state unavailable');
        },
        call: bridgeCall,
      };
      const tool = registry.get('easyeda_pcb_autoroute');
      for (const boardData of [undefined, passingBoardData()]) {
        const result = await tool?.handler(
          { ...context, bridge: throwingBridge } as unknown as ToolContext,
          { projectId: 'proj-1', confirmWrite: true, gateMode: 'warn', boardData },
        );
        expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
      }
      expect(bridgeCall.mock.calls.some(([method]) => method === 'api.call')).toBe(false);
    });

    it('lets caller boardData override a bridge value', async () => {
      mockFocusedBridge(async (method: string) =>
        method === 'board.getDimensions' ? { hasOutline: true } : {},
      );
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        gateMode: 'warn',
        boardData: { hasOutline: false },
      })) as any;
      expect(result.overall_verdict).toBe('blocked');
      expect(result.preflight.error_count).toBeGreaterThan(0);
    });

    it.each([
      'no-confirm',
      'wrong-project',
      'preflight-block',
      'partial',
      'acknowledged',
      'native-false',
      'missing-ack',
      'native-timeout',
    ] as const)('reports a truthful separate route persistence outcome (%s)', async (scenario) => {
      const attempted = [
        'partial',
        'acknowledged',
        'native-false',
        'missing-ack',
        'native-timeout',
      ].includes(scenario);
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') {
          if (scenario === 'native-timeout') throw new Error('Native timeout');
          return {
            result:
              scenario === 'missing-ack'
                ? {}
                : {
                    success: scenario !== 'native-false',
                    totalNetsCount: 5,
                    successNetsCount: scenario === 'partial' ? 4 : 5,
                    failedNets: scenario === 'partial' ? ['NET1'] : [],
                  },
          };
        }
        if (method === 'design.drc')
          return { passed: true, errorCount: 0, warningCount: 0, totalViolations: 0 };
        if (method === 'board.getDimensions') return passingBoardData();
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = await tool?.handler(context, {
        projectId: scenario === 'wrong-project' ? 'foreign-project' : 'proj-1',
        confirmWrite: scenario !== 'no-confirm',
        gateMode: 'warn',
        boardData: scenario === 'preflight-block' ? { hasOutline: false } : passingBoardData(),
      });
      expect(bridgeCall.mock.calls.filter(([method]) => method === 'api.call')).toHaveLength(
        attempted ? 1 : 0,
      );
      expect(result).toMatchObject({
        persistence_verified: false,
        persistence_status: attempted ? 'unverified' : 'not_attempted',
      });
      const parsed = tool?.outputSchema.safeParse(result);
      expect(parsed?.success).toBe(true);
      if (!parsed?.success) throw new Error('Invalid autoroute output');
      expect(parsed.data).toMatchObject({
        persistence_verified: false,
        persistence_status: attempted ? 'unverified' : 'not_attempted',
      });
      const row = result as { summary: string; persistence_guidance: string };
      if (attempted) {
        expect(row.summary).toContain('Persistence unverified');
        expect(row.persistence_guidance).toContain('before any retry');
        expect(row.persistence_guidance).toContain('reopen');
        expect(row.persistence_guidance).toContain('geometry and connectivity');
      } else {
        expect(row.persistence_guidance).toContain('No autoroute was attempted');
      }
      expect(
        bridgeCall.mock.calls.some(
          ([method, params]) => /save/i.test(method) || /save/i.test(String(params?.path ?? '')),
        ),
      ).toBe(false);
    });

    it.each(ADMISSION_BLOCKERS)('refuses before the autorouter runs while %s', async (_, block) => {
      block('pcb-1');
      const result = (await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      })) as any;
      expect(result).toMatchObject({ success: false, overall_verdict: 'blocked' });
      expect(result.error).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
      expect(pcbWritesIn(bridgeCall.mock.calls)).toEqual([]);
    });

    it('settles a timed-out autoroute as a dangling marker before release', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') throw new Error('Bridge request timed out');
        return {};
      });
      const result = (await registry.get('easyeda_pcb_autoroute')?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      })) as any;
      expect(result).toMatchObject({ success: false, overall_verdict: 'failed' });
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    });

    it('reports failed (not silent success) when the autoroute bridge call throws', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') throw new Error('PCB_Document.autoRouting not found');
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      })) as any;
      expect(result.overall_verdict).toBe('failed');
      expect(result.not_available).toBe(true);
      expect(result.success).toBe(false);
    });

    it('reports success with DRC/constraint-report evidence attached on a clean run', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') {
          return {
            result: {
              success: true,
              totalNetsCount: 5,
              successNetsCount: 5,
              failedNets: [],
              duration: 120,
            },
          };
        }
        if (method === 'design.drc') {
          return {
            violations: [],
            totalViolations: 0,
            errorCount: 0,
            warningCount: 0,
            passed: true,
          };
        }
        if (method === 'board.getDimensions') return passingBoardData();
        if (method === 'board.listLayers') return [];
        if (method === 'board.getStackup') return { totalLayers: 2, layers: [] };
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      })) as any;
      expect(result.autoroute_result.total_nets_count).toBe(5);
      expect(result.post_route_drc.passed).toBe(true);
      expect(result.overall_verdict).not.toBe('failed');
      expect(result.overall_verdict).not.toBe('blocked');
    });

    it('reports partial when autoroute succeeds but post-route DRC finds violations', async () => {
      mockFocusedBridge(async (method: string) => {
        if (method === 'api.call') {
          return {
            result: { success: true, totalNetsCount: 5, successNetsCount: 4, failedNets: ['NET1'] },
          };
        }
        if (method === 'design.drc') {
          return {
            violations: [{ severity: 'error' }],
            totalViolations: 1,
            errorCount: 1,
            warningCount: 0,
            passed: false,
          };
        }
        if (method === 'board.getDimensions') return passingBoardData();
        if (method === 'board.listLayers') return [];
        if (method === 'board.getStackup') return { totalLayers: 2, layers: [] };
        return {};
      });
      const tool = registry.get('easyeda_pcb_autoroute');
      const result = (await tool?.handler(context, {
        projectId: 'proj-1',
        confirmWrite: true,
        boardData: passingBoardData(),
      })) as any;
      expect(result.overall_verdict).toBe('partial');
      expect(result.post_route_drc.passed).toBe(false);
    });
  });

  describe('easyeda_pcb_export_route_context', () => {
    const EVIDENCE = {
      uuid: 'pcb-1',
      documentType: 'pcb',
      projectUuid: 'proj-1',
      name: 'PCB1',
    };
    const dsn = (text = 'DSN-CONTENT', targetDocument: unknown = EVIDENCE) => ({
      base64: Buffer.from(text).toString('base64'),
      fileName: 'board.dsn',
      targetDocument,
    });
    const run = (input: Record<string, unknown> = { projectId: 'proj-1' }) =>
      registry.get('easyeda_pcb_export_route_context')!.handler(context, input) as Promise<any>;

    // Review R8 #7: a DSN export writes an artifact; it is no read.
    it('is classified as an export artifact write, not a read', () => {
      const tool = registry.get('easyeda_pcb_export_route_context')!;
      expect(tool.sideEffect).toBe('artifact-write');
      expect(tool.annotations.readOnlyHint).toBe(false);
      expect(tool.risk).toBe('medium');
      expect(tool.group).toBe('export');
      expect(remoteRiskForTool(tool)).toBe('export');
      expect(getRequiredToolScopes(tool)).toEqual(['export:write']);
    });

    it('pins the focused PCB of the project and writes the verified DSN', async () => {
      bridgeCall.mockResolvedValue(dsn());
      const result = await run();
      expect(result.exported).toBe(true);
      expect(fs.readFileSync(result.artifact_path, 'utf-8')).toBe('DSN-CONTENT');
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bridgeCall).toHaveBeenCalledWith('pcb.exportRouteContext', {
        fileName: 'proj-1-route-context',
        expectedPcbUuid: 'pcb-1',
        expectedProjectUuid: 'proj-1',
      });
    });

    it('pins an explicit expectedPcbUuid without reading focus', async () => {
      bridgeCall.mockResolvedValue(dsn('X', { ...EVIDENCE, uuid: 'pcb-9' }));
      const result = await run({ projectId: 'proj-1', expectedPcbUuid: 'pcb-9' });
      expect(result.exported).toBe(true);
      expect(bridgeCall.mock.calls[0]?.[1]).toMatchObject({ expectedPcbUuid: 'pcb-9' });
    });

    it.each([
      ['missing evidence', null],
      ['another PCB', { ...EVIDENCE, uuid: 'pcb-2' }],
      ['another project', { ...EVIDENCE, projectUuid: 'proj-2' }],
      ['a schematic page', { ...EVIDENCE, documentType: 'schematic' }],
      ['an unnamed document', { ...EVIDENCE, name: ' ' }],
    ])('writes nothing without matching document evidence (%s)', async (_label, evidence) => {
      bridgeCall.mockResolvedValue(dsn('DSN', evidence));
      const result = await run();
      expect(result.exported).toBe(false);
      expect(result.error).toMatch(/TARGET_DOCUMENT_EVIDENCE_MISMATCH/);
      expect(fs.readdirSync(tmpArtifactDir)).toEqual([]);
    });

    it('never overwrites: default names are unique, an existing filePath is refused', async () => {
      bridgeCall.mockResolvedValueOnce(dsn('FIRST')).mockResolvedValueOnce(dsn('SECOND'));
      const first = await run();
      const second = await run();
      expect(second.artifact_path).not.toBe(first.artifact_path);
      expect(fs.readFileSync(first.artifact_path, 'utf-8')).toBe('FIRST');
      expect(fs.readFileSync(second.artifact_path, 'utf-8')).toBe('SECOND');

      bridgeCall.mockResolvedValueOnce(dsn('THIRD'));
      const refused = await run({ projectId: 'proj-1', filePath: first.artifact_path });
      expect(refused.exported).toBe(false);
      expect(refused.error).toMatch(/FILE_EXISTS/);
      expect(fs.readFileSync(first.artifact_path, 'utf-8')).toBe('FIRST');
    });

    it('refuses a destination redirected out of ARTIFACT_DIR by a junction', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'autorouting-outside-'));
      try {
        try {
          fs.symlinkSync(outside, path.join(tmpArtifactDir, 'link'), 'junction');
        } catch {
          return; // links unavailable on this host
        }
        bridgeCall.mockResolvedValue(dsn());
        const filePath = path.join(tmpArtifactDir, 'link', 'board.dsn');
        const result = await run({ projectId: 'proj-1', filePath });
        expect(result.exported).toBe(false);
        expect(fs.readdirSync(outside)).toEqual([]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('reports not_available when the bridge returns no binary data', async () => {
      bridgeCall.mockResolvedValue({ targetDocument: EVIDENCE });
      const result = await run();
      expect(result.exported).toBe(false);
      expect(result.not_available).toBe(true);
      expect(fs.readdirSync(tmpArtifactDir)).toEqual([]);
    });

    it('reports not_available when the bridge call throws (e.g. method unsupported)', async () => {
      bridgeCall.mockRejectedValue(new Error('DSN export not supported in this EasyEDA version'));
      const result = await run();
      expect(result.exported).toBe(false);
      expect(result.not_available).toBe(true);
      expect(result.error).toMatch(/not supported/);
    });
  });
});
