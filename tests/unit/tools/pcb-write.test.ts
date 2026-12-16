import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import { registerPcbWriteTools } from '../../../src/tools/L1_pcb_write.js';
import { EnvSchema } from '../../../src/config/env.js';
import {
  getOpenGroup,
  recordBegin,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';

const mmToPcbMil = (millimetres: number): number => millimetres / 0.0254;
import {
  getGlobalTransactionManager,
  resetGlobalTransactionManagerForTests,
} from '../../../src/transactions/manager.js';

/** A complete, empty pre-create pcb.listVias inventory. */
const NO_VIAS = { total: 0, items: [] };

/** api.call reply for PCB_PrimitiveVia.get: normalised getState_* values of `primitiveId`. */
const viaState = (viaType: number, rule: string | null, primitiveId: string) => ({
  result: { state: { PrimitiveId: primitiveId, ViaType: viaType, DesignRuleBlindViaName: rule } },
});

describe('PCB Write Tools', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let bridgeCall: any;
  /**
   * Legacy PCB writes pin the focused PCB and guard every pcb.* / api.call request with it.
   * By default the harness answers that focus read itself (FOCUSED_PCB) and drops the injected
   * guard before forwarding to bridgeCall; tests that route focus through bridgeCall clear it.
   */
  let autoFocus: boolean;
  const FOCUSED_PCB = 'pcb-focused';
  const harnessParams = (params: unknown) => {
    if (!params || typeof params !== 'object') return params;
    const { expectedPcbUuid, ...rest } = params as Record<string, unknown>;
    return expectedPcbUuid === FOCUSED_PCB ? rest : params;
  };

  beforeEach(() => {
    autoFocus = true;
    registry = new ToolRegistry();
    const config = EnvSchema.parse({ NODE_ENV: 'test' });
    registerPcbWriteTools(registry, config);
    resetGlobalTransactionManagerForTests();
    // A rebuild with an unknown outcome leaves a session-scoped dangling marker.
    resetPcbCommandGroupsForTests();

    bridgeCall = vi.fn();

    context = {
      profile: 'full',
      bridge: {
        connected: true,
        call: vi.fn((method: string, params: unknown) => {
          const path = method === 'api.call' ? (params as { path?: string })?.path : undefined;
          if (path === 'DMT_Project.getCurrentProjectInfo')
            return Promise.resolve({ result: { uuid: 'project-uuid-1' } });
          if (autoFocus && path === 'DMT_SelectControl.getCurrentDocumentInfo')
            return Promise.resolve({ result: { documentType: 3, uuid: FOCUSED_PCB } });
          return bridgeCall(method, harnessParams(params));
        }) as ToolContext['bridge']['call'],
      },
      config: {
        bridgeTimeoutMs: 1000,
        artifactDir: '.easyeda-mcp-pro/artifacts',
      },
      vendors: {
        lcsc: null,
        jlcpcb: null,
        mouser: null,
        digikey: null,
      },
    };
  });

  it('should register all 13 PCB write tools', () => {
    expect(registry.get('easyeda_pcb_place_component')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_track')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_region')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_via')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_zone')).toBeDefined();
    expect(registry.get('easyeda_pcb_rebuild_copper')).toBeDefined();
    expect(registry.get('easyeda_pcb_delete_component')).toBeDefined();
    expect(registry.get('easyeda_pcb_modify_component')).toBeDefined();
    expect(registry.get('easyeda_pcb_place_batch')).toBeDefined();
    expect(registry.get('easyeda_pcb_place_component_group')).toBeDefined();
    expect(registry.get('easyeda_pcb_route_path_plan')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_text')).toBeDefined();
    expect(registry.get('easyeda_pcb_add_silkscreen_line')).toBeDefined();
  });

  it('easyeda_pcb_place_component_group rejects unverified component layers', () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    expect(
      tool?.inputSchema.safeParse({
        board: { widthMm: 100, heightMm: 80 },
        anchor: { x: 10, y: 10 },
        layer: 15,
        components: [{ ref: 'U1', widthMm: 10, heightMm: 10 }],
      }).success,
    ).toBe(false);
  });

  it('easyeda_pcb_place_component_group should preview without bridge calls', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');

    const result = await tool?.handler(context, {
      mode: 'preview',
      board: { widthMm: 60, heightMm: 40 },
      anchor: { x: 10, y: 10 },
      components: [{ ref: 'U1', primitiveId: 'p-u1', widthMm: 6, heightMm: 6 }],
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result?.success).toBe(true);
    expect(result?.applied).toBe(false);
    expect(result?.operations[0].method).toBe('pcb.modifyComponent');
  });

  it('easyeda_pcb_place_component_group should block apply without confirmation', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');

    const result = await tool?.handler(context, {
      mode: 'apply',
      board: { widthMm: 60, heightMm: 40 },
      anchor: { x: 10, y: 10 },
      components: [{ ref: 'U1', primitiveId: 'p-u1', widthMm: 6, heightMm: 6 }],
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result?.success).toBe(false);
    expect(result?.blocked).toBe(true);
    expect(result?.error).toContain('confirmWrite');
  });

  /** Stateful native board double: pcb.modifyComponent mutates what pcb.listComponents returns. */
  function boardDouble(
    initial: Array<{ primitiveId: string; x: number; y: number }>,
    modify?: (primitiveId: string, property: Record<string, unknown>, call: number) => boolean,
  ) {
    const board = new Map(
      initial.map((item) => [item.primitiveId, { ...item, rotation: 0, layer: 1, locked: false }]),
    );
    let modifyCalls = 0;
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: board.size, items: [...board.values()] };
      if (method === 'pcb.modifyComponent') {
        modifyCalls += 1;
        const current = board.get(params.primitiveId);
        const shouldApply = modify
          ? modify(params.primitiveId, params.property, modifyCalls)
          : true;
        if (current && shouldApply) {
          board.set(params.primitiveId, { ...current, ...params.property });
        }
        return { primitiveId: params.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });
    return board;
  }

  const groupInput = {
    mode: 'apply',
    confirmWrite: true,
    board: { widthMm: 60, heightMm: 40 },
    anchor: { x: 10, y: 10 },
    spacingMm: 2,
    components: [
      { ref: 'U1', primitiveId: 'p-u1', widthMm: 6, heightMm: 6 },
      { ref: 'U2', primitiveId: 'p-u2', widthMm: 6, heightMm: 6 },
    ],
  };

  it('easyeda_pcb_place_component_group should apply valid placement with confirmation', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    const board = boardDouble([
      { primitiveId: 'p-u1', x: 0, y: 0 },
      { primitiveId: 'p-u2', x: 0, y: 0 },
    ]);

    const result = await tool?.handler(context, groupInput);

    expect(result).toMatchObject({ success: true, applied: true, write_outcome: 'applied' });
    expect(result?.apply_results).toEqual([
      { method: 'pcb.modifyComponent', success: true, primitiveId: 'p-u1' },
      { method: 'pcb.modifyComponent', success: true, primitiveId: 'p-u2' },
    ]);
    for (const operation of result?.operations ?? []) {
      const property = operation.params.property as { x: number; y: number };
      expect(board.get(operation.params.primitiveId as string)).toMatchObject({
        x: property.x,
        y: property.y,
      });
    }
  });

  it('easyeda_pcb_place_component_group reads the current rotation before checking bounds', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    const board = boardDouble([{ primitiveId: 'p-u1', x: 0, y: 0 }]);
    board.set('p-u1', { ...board.get('p-u1')!, rotation: 90 });

    const result = await tool?.handler(context, {
      mode: 'apply',
      confirmWrite: true,
      board: { widthMm: 20, heightMm: 20 },
      anchor: { x: 10, y: 2 },
      components: [{ ref: 'U1', primitiveId: 'p-u1', widthMm: 8, heightMm: 2 }],
    });

    expect(result).toMatchObject({ success: false, applied: false, blocked: true });
    expect(result?.issues.map((entry: { code: string }) => entry.code)).toContain(
      'LAYOUT_COMPONENT_OUTSIDE_BOARD',
    );
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
  });

  it('easyeda_pcb_place_component_group blocks apply when the current rotation is unreadable', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    bridgeCall.mockImplementation(async () => {
      throw new Error('No PCB focused');
    });

    const result = await tool?.handler(context, {
      ...groupInput,
      components: [{ ref: 'U1', primitiveId: 'p-u1', widthMm: 6, heightMm: 6 }],
    });

    expect(result).toMatchObject({ success: false, applied: false, blocked: true });
    expect(result?.issues.map((entry: { code: string }) => entry.code)).toEqual([
      'LAYOUT_COMPONENT_ROTATION_UNKNOWN',
    ]);
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
  });

  it('easyeda_pcb_place_component_group compensates earlier moves when a later read-back fails', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    // The native write for U2 silently does nothing, so its read-back mismatches.
    const board = boardDouble(
      [
        { primitiveId: 'p-u1', x: 0, y: 0 },
        { primitiveId: 'p-u2', x: 0, y: 0 },
      ],
      (primitiveId, property) => primitiveId !== 'p-u2' || 'primitiveLock' in property,
    );

    const result = await tool?.handler(context, groupInput);

    expect(result).toMatchObject({
      success: false,
      applied: false,
      write_outcome: 'not_applied',
      compensation: [{ primitiveId: 'p-u1', restored: true }],
    });
    expect(result?.apply_results?.map((item) => item.success)).toEqual([true, false]);
    expect(board.get('p-u1')).toMatchObject({ x: 0, y: 0 });
  });

  it('easyeda_pcb_place_component_group reports a mid-group transport failure as unknown', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    boardDouble([
      { primitiveId: 'p-u1', x: 0, y: 0 },
      { primitiveId: 'p-u2', x: 0, y: 0 },
    ]);
    const stateful = bridgeCall.getMockImplementation();
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.modifyComponent' && params.primitiveId === 'p-u2') {
        throw new Error('Bridge request timed out after 15000ms');
      }
      return stateful?.(method, params);
    });

    const result = await tool?.handler(context, groupInput);

    expect(result).toMatchObject({ success: false, applied: false, write_outcome: 'unknown' });
    expect(result?.error).toContain('timed out');
    expect(result?.summary).toContain('Read back component positions');
    expect(result?.compensation?.[0]?.primitiveId).toBe('p-u1');
  });

  it('easyeda_pcb_place_component_group reports unknown when compensation cannot be verified', async () => {
    const tool = registry.get('easyeda_pcb_place_component_group');
    // U2 never moves (mismatch, restore is a verified no-op); U1 cannot be restored.
    boardDouble(
      [
        { primitiveId: 'p-u1', x: 0, y: 0 },
        { primitiveId: 'p-u2', x: 0, y: 0 },
      ],
      (primitiveId, property, call) =>
        primitiveId === 'p-u1' ? call === 1 : 'primitiveLock' in property,
    );

    const result = await tool?.handler(context, groupInput);

    expect(result).toMatchObject({ success: false, write_outcome: 'unknown' });
    expect(result?.compensation).toEqual([
      expect.objectContaining({ primitiveId: 'p-u1', restored: false }),
    ]);
  });

  it('easyeda_pcb_route_path_plan should preview without bridge calls', async () => {
    const tool = registry.get('easyeda_pcb_route_path_plan');

    const result = await tool?.handler(context, {
      mode: 'preview',
      netName: 'GND',
      layer: 1,
      widthMm: 0.4,
      waypoints: [
        { x: 0, y: 0 },
        { x: mmToPcbMil(10), y: 0 },
      ],
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result?.success).toBe(true);
    expect(result?.path_length_mm).toBe(10);
  });

  it('easyeda_pcb_route_path_plan should apply native PCB coordinates with mm width converted to mil', async () => {
    const tool = registry.get('easyeda_pcb_route_path_plan');
    bridgeCall.mockResolvedValue({ result: 'track-native' });
    const waypoints = [
      { x: 4822.8, y: -2057.1 },
      { x: 4908.2, y: -2059.1 },
    ];

    expect(tool?.confirmationPolicy).toBe('apply-mode');

    const result = await tool?.handler(context, {
      mode: 'apply',
      confirmWrite: true,
      netName: 'U4-VSET2',
      layer: 1,
      widthMm: 0.2,
      board: {
        minX: 4448.8189,
        maxX: 7600.7493,
        minY: -2086.6141,
        maxY: -118.1102,
      },
      waypoints,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.addTrack', {
      points: waypoints,
      layer: 1,
      width: mmToPcbMil(0.2),
      netName: 'U4-VSET2',
    });
    expect(result?.path_length_mm).toBe(2.1698);
    expect(result?.success).toBe(true);
    expect(result?.applied).toBe(true);
  });

  it('easyeda_pcb_route_path_plan should block unsafe apply before bridge call', async () => {
    const tool = registry.get('easyeda_pcb_route_path_plan');

    const result = await tool?.handler(context, {
      mode: 'apply',
      confirmWrite: true,
      netName: '3V3',
      layer: 1,
      widthMm: 0.2,
      minWidthMm: 0.4,
      waypoints: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result?.success).toBe(false);
    expect(result?.blocked).toBe(true);
    expect(result?.issues[0].code).toBe('LAYOUT_TRACE_WIDTH_TOO_SMALL');
  });

  it('easyeda_pcb_route_path_plan should apply valid path with confirmation', async () => {
    const tool = registry.get('easyeda_pcb_route_path_plan');
    bridgeCall.mockResolvedValue({ result: 'track-1' });

    const result = await tool?.handler(context, {
      mode: 'apply',
      confirmWrite: true,
      netName: 'GND',
      layer: 1,
      widthMm: 0.4,
      waypoints: [
        { x: 0, y: 0 },
        { x: mmToPcbMil(10), y: 0 },
      ],
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.addTrack', {
      points: [
        { x: 0, y: 0 },
        { x: mmToPcbMil(10), y: 0 },
      ],
      layer: 1,
      width: mmToPcbMil(0.4),
      netName: 'GND',
    });
    expect(result?.success).toBe(true);
    expect(result?.applied).toBe(true);
  });

  it('easyeda_pcb_place_component rejects the legacy footprint string with the schematic-sync remediation', async () => {
    const tool = registry.get('easyeda_pcb_place_component');

    const result = await tool?.handler(context, {
      footprint: 'SOIC-8',
      x: 10,
      y: 20,
      rotation: 90,
      layer: 1,
      mode: 'apply',
      confirmWrite: true,
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      not_available: true,
      writeOutcome: 'not_attempted',
    });
    expect(result?.remediation).toContain('easyeda_schematic_sync_to_pcb');
  });

  it('easyeda_pcb_place_component is a v3 apply-mode high-risk design mutation', () => {
    const tool = registry.get('easyeda_pcb_place_component');
    expect(tool).toMatchObject({
      version: '3.0.0',
      risk: 'high',
      confirmationPolicy: 'apply-mode',
      sideEffect: 'design-mutation',
      group: 'pcb-write',
    });
  });

  it.each([
    [
      'easyeda_pcb_add_region',
      { layer: 1, polygon: ['R', 0, 0, 10, 10, 0, 0], confirmWrite: true },
    ],
    ['easyeda_pcb_modify_component', { primitiveId: 'c1', xMil: 10 }],
    ['easyeda_pcb_place_batch', { placements: [{ primitiveId: 'c1', x: 1, y: 2 }] }],
  ])('%s accepts an explicit expectedPcbUuid pin', async (name, input) => {
    bridgeCall.mockResolvedValue(undefined);
    const tool = registry.get(name)!;
    let message: string;
    try {
      message = JSON.stringify(
        await tool.handler(context, { ...input, expectedPcbUuid: FOCUSED_PCB }),
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toMatch(/unrecognized|expectedPcbUuid/i);
  });

  it('easyeda_pcb_add_region pages region read-back beyond the first 200 regions', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    const page = (offset: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        primitiveId: `existing-${offset + index}`,
        layer: 1,
        ruleTypes: [2],
        locked: false,
      }));
    const created = {
      primitiveId: 'region-new',
      layer: 1,
      ruleTypes: [2],
      locked: false,
      polygonSource: polygon,
    };
    bridgeCall
      .mockResolvedValueOnce({ total: 201, items: page(0, 200) })
      .mockResolvedValueOnce({ total: 201, items: page(200, 1) })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-new' } } })
      .mockResolvedValueOnce({ total: 202, items: page(0, 200) })
      .mockResolvedValueOnce({ total: 202, items: [...page(200, 1), created] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenNthCalledWith(1, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 0,
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(2, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 200,
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(5, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 200,
    });
    expect(result).toMatchObject({ success: true, primitiveId: 'region-new' });
  });

  it('easyeda_pcb_add_region rollback re-check sees regions beyond the first page', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    const page = (offset: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        primitiveId: `existing-${offset + index}`,
        layer: 1,
        ruleTypes: [2],
        locked: false,
      }));
    const wrong = { primitiveId: 'region-new', layer: 2, ruleTypes: [2], locked: false };
    bridgeCall
      .mockResolvedValueOnce({ total: 200, items: page(0, 200) })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-new' } } })
      .mockResolvedValueOnce({ total: 201, items: page(0, 200) })
      .mockResolvedValueOnce({ total: 201, items: [wrong] })
      .mockResolvedValueOnce({ result: true })
      .mockResolvedValueOnce({ total: 201, items: page(0, 200) })
      .mockResolvedValueOnce({ total: 201, items: [wrong] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, rolledBack: false });
    expect(result?.error).toContain('rollback could not be verified');
  });

  it('easyeda_pcb_add_region should create a typed region and require matching read-back', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({
        total: 1,
        items: [
          { primitiveId: 'existing', layer: 1, ruleTypes: [2], regionName: 'old', locked: false },
        ],
      })
      .mockResolvedValueOnce({
        path: 'PCB_PrimitiveRegion.create',
        resolvedPath: 'eda.pcb_PrimitiveRegion.create',
        result: { state: { PrimitiveId: 'region-1' } },
      })
      .mockResolvedValueOnce({
        total: 2,
        items: [
          { primitiveId: 'existing', layer: 1, ruleTypes: [2], regionName: 'old', locked: false },
          {
            primitiveId: 'region-1',
            layer: 1,
            ruleTypes: [2, 5],
            regionName: 'keepout-a',
            lineWidth: 10,
            locked: false,
            polygonSource: ['R', 5000, 3000, 500, 300, 0, 0],
          },
        ],
      });

    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS', 'NO_WIRES'],
      name: 'keepout-a',
      lineWidth: 10,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenNthCalledWith(1, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 0,
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(2, 'api.call', {
      path: 'PCB_PrimitiveRegion.create',
      args: [1, { $polygon: polygon }, [2, 5], 'keepout-a', 10, false],
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(3, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 0,
    });
    expect(result).toMatchObject({
      success: true,
      primitiveId: 'region-1',
      ruleType: ['NO_COMPONENTS', 'NO_WIRES'],
      ruleTypeValues: [2, 5],
      readBack: { primitiveId: 'region-1', regionName: 'keepout-a' },
    });
  });

  it('easyeda_pcb_add_region should accept omitted native RegionName when no name was requested', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-unnamed' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-unnamed',
            layer: 1,
            ruleTypes: [2],
            lineWidth: 0.2,
            locked: false,
            polygonSource: polygon,
          },
        ],
      });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: true,
      primitiveId: 'region-unnamed',
      readBack: { primitiveId: 'region-unnamed', lineWidth: 0.2 },
    });
  });

  it('easyeda_pcb_add_region should roll back when requested name is omitted by persisted read-back', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-name-dropped' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-name-dropped',
            layer: 1,
            ruleTypes: [2],
            lineWidth: 0.2,
            locked: false,
            polygonSource: polygon,
          },
        ],
      })
      .mockResolvedValueOnce({ result: true })
      .mockResolvedValueOnce({ total: 0, items: [] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      name: 'requested-name',
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      primitiveId: 'region-name-dropped',
      rolledBack: true,
    });
    expect(result?.error).toContain('read-back did not match');
  });

  it('easyeda_pcb_add_region never compensates after a malformed post-create inventory (review R8 #10)', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({
        result: { state: { PrimitiveId: 'region-malformed-after-create' } },
      })
      .mockResolvedValueOnce({ total: 1, items: [{ primitiveId: 123 }] })
      .mockResolvedValue({ result: true });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    // The returned id was never observed as a region: it could name a component or via, so
    // nothing is deleted and the outcome is unknown (settled with a dangling marker).
    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      primitiveId: 'region-malformed-after-create',
    });
    expect(result).not.toHaveProperty('rolledBack');
    expect(result?.error).toContain('persisted read-back failed');
    expect(result?.error).toContain('Nothing was compensated');
    expect(bridgeCall).toHaveBeenCalledTimes(3);
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.deleteComponent', expect.anything());
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_add_region should stringify non-Error post-create read-back failures', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 5000, 3000, 500, 300, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({
        result: { state: { PrimitiveId: 'region-readback-non-error' } },
      })
      .mockRejectedValueOnce('read-back unavailable')
      .mockResolvedValue({ result: true });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      primitiveId: 'region-readback-non-error',
    });
    expect(result?.error).toContain('read-back unavailable');
    expect(bridgeCall).toHaveBeenCalledTimes(3);
  });

  it('easyeda_pcb_add_region refuses multi-contour polygons before any dispatch', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const contours = [
      ['R', 5000, 3000, 500, 300, 0, 0],
      ['R', 5100, 3100, 100, 100, 0, 0],
    ];

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: contours,
      ruleType: ['NO_FILLS', 'NO_POURS', 'NO_INNER_ELECTRICAL_LAYERS'],
      locked: true,
      confirmWrite: true,
    });

    // PCB_PrimitiveRegion.create takes an IPCB_Polygon: no $complexPolygon is ever sent.
    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
    expect(result?.error).toContain('UNSUPPORTED_POLYGON');
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('easyeda_pcb_add_region fails closed when read-back does not match', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-bad' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-bad',
            layer: 1,
            ruleTypes: [2],
            regionName: 'wrong-name',
            lineWidth: 10,
            locked: false,
            polygonSource: ['R', 5000, 3000, 500, 300, 0, 0],
          },
        ],
      })
      .mockResolvedValueOnce({ result: true })
      .mockResolvedValueOnce({ total: 0, items: [] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 5000, 3000, 500, 300, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      name: 'expected-name',
      lineWidth: 10,
      confirmWrite: true,
    });

    // Class-specific deletion: the generic pcb.deleteComponent searches other classes first.
    expect(bridgeCall).toHaveBeenNthCalledWith(4, 'api.call', {
      path: 'PCB_PrimitiveRegion.delete',
      args: [['region-bad']],
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(5, 'pcb.listRegions', {
      projectId: 'project-uuid-1',
      limit: 200,
      offset: 0,
    });
    expect(result).toMatchObject({ success: false, primitiveId: 'region-bad', rolledBack: true });
    expect(result?.error).toContain('read-back did not match');
    expect(result?.error).toContain('rolled back');
  });

  it('easyeda_pcb_add_region never adopts an unattributed addition when create returns no id', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({
        total: 1,
        items: [
          { primitiveId: 'existing', layer: 1, ruleTypes: [2], regionName: 'old', locked: false },
        ],
      })
      .mockResolvedValueOnce({ result: null })
      .mockResolvedValueOnce({
        total: 2,
        items: [
          { primitiveId: 'existing', layer: 1, ruleTypes: [2], regionName: 'old', locked: false },
          {
            primitiveId: 'region-fallback',
            layer: 1,
            ruleTypes: [2],
            regionName: 'fallback',
            locked: false,
            polygonSource: ['R', 0, 0, 100, 100, 0, 0],
          },
        ],
      });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      name: 'fallback',
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      candidatePrimitiveIds: ['region-fallback'],
    });
    expect(result).not.toHaveProperty('primitiveId');
    expect(bridgeCall).toHaveBeenCalledTimes(3);
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_add_region should fail closed on ambiguous read-back when create returns no id', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: null })
      .mockResolvedValueOnce({
        total: 2,
        items: [
          {
            primitiveId: 'region-a',
            layer: 1,
            ruleTypes: [2],
            regionName: 'a',
            locked: false,
            polygonSource: ['R', 0, 0, 100, 100, 0, 0],
          },
          {
            primitiveId: 'region-b',
            layer: 1,
            ruleTypes: [2],
            regionName: 'b',
            locked: false,
            polygonSource: ['R', 200, 0, 100, 100, 0, 0],
          },
        ],
      });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
    expect(result?.error).toContain('cannot be attributed');
    expect(bridgeCall).toHaveBeenCalledTimes(3);
  });

  it('easyeda_pcb_add_region should report rollback verification failure', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-stuck' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-stuck',
            layer: 1,
            ruleTypes: [2],
            regionName: 'wrong',
            locked: false,
            polygonSource: ['R', 0, 0, 100, 100, 0, 0],
          },
        ],
      })
      .mockResolvedValueOnce({ result: false });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      name: 'expected',
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      primitiveId: 'region-stuck',
      rolledBack: false,
    });
    expect(result?.error).toContain('rollback could not be verified');
  });

  it('easyeda_pcb_add_region should fail closed when rollback throws', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-throw' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-throw',
            layer: 1,
            ruleTypes: [2],
            regionName: 'wrong',
            locked: false,
            polygonSource: ['R', 0, 0, 100, 100, 0, 0],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('delete failed'));

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      name: 'expected',
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      primitiveId: 'region-throw',
      rolledBack: false,
    });
    expect(result?.error).toContain('rollback could not be verified');
  });

  it('easyeda_pcb_add_region never adopts another addition when the returned id is not listed', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 0, 0, 100, 100, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'stale-id' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'actual-id',
            layer: 1,
            ruleTypes: [2],
            regionName: '',
            locked: false,
            polygonSource: polygon,
          },
        ],
      });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      primitiveId: 'stale-id',
    });
    expect(bridgeCall).toHaveBeenCalledTimes(3);
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_add_region treats missing list items as an unreadable baseline', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 0, 0, 100, 100, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-empty-baseline' } } })
      .mockResolvedValueOnce({
        items: [
          {
            primitiveId: 'region-empty-baseline',
            layer: 1,
            ruleTypes: [2],
            regionName: '',
            locked: false,
            polygonSource: polygon,
          },
        ],
      });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
    expect(result?.error).toContain('inventory unreadable');
    expect(bridgeCall).toHaveBeenCalledTimes(1);
  });

  describe('easyeda_pcb_add_region attribution (review R7 #2)', () => {
    const polygon = ['R', 0, 0, 100, 100, 0, 0];
    const region = (primitiveId: string, extra: Record<string, unknown> = {}) => ({
      primitiveId,
      layer: 1,
      ruleTypes: [2],
      regionName: '',
      lineWidth: 10,
      locked: false,
      polygonSource: polygon,
      ...extra,
    });
    const apply = () =>
      registry.get('easyeda_pcb_add_region')?.handler(context, {
        layer: 1,
        polygon,
        ruleType: ['NO_COMPONENTS'],
        name: 'wanted',
        confirmWrite: true,
      });
    const methods = () => bridgeCall.mock.calls.map(([method]: [string]) => method);

    it('never deletes a pre-existing region that create returned', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 1, items: [region('existing', { regionName: 'old' })] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'existing' } } })
        .mockResolvedValue({ result: true });

      const result = await apply();

      expect(methods()).toEqual(['pcb.listRegions', 'api.call']);
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(result?.error).toContain('CREATE_NOT_FRESH');
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('compensates only the returned fresh id, never a concurrent addition', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'mine' } } })
        .mockResolvedValueOnce({
          total: 2,
          items: [region('theirs', { regionName: 'wanted' }), region('mine')],
        })
        .mockResolvedValueOnce({ result: true })
        .mockResolvedValueOnce({ total: 1, items: [region('theirs', { regionName: 'wanted' })] });

      const result = await apply();

      expect(bridgeCall).toHaveBeenNthCalledWith(4, 'api.call', {
        path: 'PCB_PrimitiveRegion.delete',
        args: [['mine']],
      });
      expect(methods().filter((m) => m === 'api.call')).toHaveLength(2);
      // The created region is gone, but the inventory is not the baseline: unknown.
      expect(result).toMatchObject({ writeOutcome: 'unknown', rolledBack: true });
    });

    it('reports not_applied when a mismatched region is rolled back to the baseline', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'mine' } } })
        .mockResolvedValueOnce({ total: 1, items: [region('mine')] })
        .mockResolvedValueOnce({ result: true })
        .mockResolvedValueOnce({ total: 0, items: [] });

      const result = await apply();

      expect(result).toMatchObject({ writeOutcome: 'not_applied', rolledBack: true });
      expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
    });

    it('stops after a timed-out post-create read: no compensation, unknown', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'mine' } } })
        .mockRejectedValueOnce(
          Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' }),
        )
        .mockResolvedValue({ result: true });

      const result = await apply();

      expect(methods()).toEqual(['pcb.listRegions', 'api.call', 'pcb.listRegions']);
      expect(result).toMatchObject({ writeOutcome: 'unknown', primitiveId: 'mine' });
      expect(result).not.toHaveProperty('rolledBack');
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
    });

    it.each([
      ['a missing total', { items: [] }],
      ['duplicate ids', { total: 2, items: [region('dup'), region('dup')] }],
      ['a blank id', { total: 1, items: [region(' ')] }],
      ['a short inventory', { total: 3, items: [region('a')] }],
    ])('refuses before create on %s in the baseline', async (_label, baseline) => {
      bridgeCall.mockResolvedValueOnce(baseline).mockResolvedValue({ total: 0, items: [] });

      const result = await apply();

      expect(methods()).not.toContain('api.call');
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
    });

    it('treats an incomplete post-create inventory as unreadable, not as absence', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: null })
        .mockResolvedValueOnce({ total: 1, items: [] });

      const result = await apply();

      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(methods()).toEqual(['pcb.listRegions', 'api.call', 'pcb.listRegions']);
    });

    it('reports not_applied when create returns nothing and the inventory is unchanged', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 1, items: [region('existing')] })
        .mockResolvedValueOnce({ result: null })
        .mockResolvedValueOnce({ total: 1, items: [region('existing')] });

      const result = await apply();

      expect(result).toMatchObject({ success: false, writeOutcome: 'not_applied' });
    });

    it.each([
      ['layer', { layer: 2 }],
      ['rules', { ruleTypes: [2, 5] }],
      ['name', { regionName: 'renamed' }],
      ['width', { lineWidth: 12 }],
      ['lock', { locked: true }],
      ['geometry', { polygonSource: ['R', 0, 0, 200, 100, 0, 0] }],
    ])(
      'never reports not_applied when an existing region changed %s (review R8 #16)',
      async (_field, change) => {
        bridgeCall
          .mockResolvedValueOnce({ total: 1, items: [region('existing')] })
          .mockResolvedValueOnce({ result: null })
          .mockResolvedValueOnce({ total: 1, items: [region('existing', change)] });

        const result = await apply();

        expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
        expect(result?.error).toContain('record for record');
        expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
      },
    );

    it.each([
      ['an omitted name', { regionName: undefined }],
      ['an omitted width', { lineWidth: undefined }],
      ['an omitted polygon', { polygonSource: undefined }],
      ['a serialised getter failure', { regionName: 'ERROR: getter threw' }],
    ])(
      'never proves the inventory unchanged from %s (review R8 #16)',
      async (_label, unobservable) => {
        const same = region('existing', unobservable);
        bridgeCall
          .mockResolvedValueOnce({ total: 1, items: [same] })
          .mockResolvedValueOnce({ result: null })
          .mockResolvedValueOnce({ total: 1, items: [same] });

        const result = await apply();

        expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
      },
    );

    it('rollback is not_applied only when every baseline record reads back unchanged (review R8 #16)', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 1, items: [region('existing')] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'mine' } } })
        .mockResolvedValueOnce({ total: 2, items: [region('existing'), region('mine')] })
        .mockResolvedValueOnce({ result: true })
        .mockResolvedValueOnce({ total: 1, items: [region('existing', { layer: 2 })] });

      const result = await apply();

      // The created region is gone, but an existing region's layer changed: unknown.
      expect(result).toMatchObject({ writeOutcome: 'unknown', rolledBack: true });
    });

    it('requires a true PCB_PrimitiveRegion.delete acknowledgement before any rollback claim', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'mine' } } })
        .mockResolvedValueOnce({ total: 1, items: [region('mine')] })
        .mockResolvedValueOnce({ result: null })
        .mockResolvedValue({ total: 0, items: [] });

      const result = await apply();

      expect(methods()).toEqual(['pcb.listRegions', 'api.call', 'pcb.listRegions', 'api.call']);
      expect(result).toMatchObject({ writeOutcome: 'unknown', rolledBack: false });
    });
  });

  it('easyeda_pcb_add_region should reject polygon read-back that differs from the requested source', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 0, 0, 100, 100, 0, 0];
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ result: { state: { PrimitiveId: 'region-polygon-mismatch' } } })
      .mockResolvedValueOnce({
        total: 1,
        items: [
          {
            primitiveId: 'region-polygon-mismatch',
            layer: 1,
            ruleTypes: [2],
            regionName: '',
            locked: false,
            polygonSource: ['R', 0, 0, 200, 100, 0, 0],
          },
        ],
      })
      .mockResolvedValueOnce({ result: true })
      .mockResolvedValueOnce({ total: 0, items: [] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon,
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      primitiveId: 'region-polygon-mismatch',
      rolledBack: true,
    });
    expect(result?.error).toContain('read-back did not match');
  });

  it('easyeda_pcb_add_region should fail closed on malformed region read-back', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall.mockResolvedValueOnce({ total: 1, items: [{ primitiveId: 123 }] });

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result?.success).toBe(false);
    expect(result?.error).toContain('unexpected shape');
    expect(bridgeCall).toHaveBeenCalledTimes(1);
  });

  it('easyeda_pcb_add_region should fail closed when the native create call throws', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockRejectedValueOnce(new Error('native create failed'));

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    // A native throw after dispatch is never proof of absence: unknown, no read, settled.
    expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
    expect(result?.error).toMatch(/^native create failed The write outcome is unknown/);
    expect(bridgeCall).toHaveBeenCalledTimes(2);
  });

  it('easyeda_pcb_add_region should stringify non-Error native failures safely', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    bridgeCall
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockRejectedValueOnce('native failure');

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['NO_COMPONENTS'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
    expect(result?.error).toMatch(/^native failure /);
  });

  it('easyeda_pcb_add_region should validate every read-back field before success', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const polygon = ['R', 0, 0, 100, 100, 0, 0];
    const mismatches = [
      {
        layer: 2,
        ruleTypes: [2],
        regionName: 'expected',
        lineWidth: 10,
        locked: false,
        polygonSource: polygon,
      },
      {
        layer: 1,
        ruleTypes: [5],
        regionName: 'expected',
        lineWidth: 10,
        locked: false,
        polygonSource: polygon,
      },
      {
        layer: 1,
        ruleTypes: [2],
        regionName: 'expected',
        lineWidth: 11,
        locked: false,
        polygonSource: polygon,
      },
      {
        layer: 1,
        ruleTypes: [2],
        regionName: 'expected',
        lineWidth: 10,
        locked: true,
        polygonSource: polygon,
      },
    ];

    for (const [index, mismatch] of mismatches.entries()) {
      bridgeCall.mockReset();
      bridgeCall
        .mockResolvedValueOnce({ total: 0, items: [] })
        .mockResolvedValueOnce({ result: { state: { PrimitiveId: `region-${index}` } } })
        .mockResolvedValueOnce({
          total: 1,
          items: [{ primitiveId: `region-${index}`, ...mismatch }],
        })
        .mockResolvedValueOnce({ result: true })
        .mockResolvedValueOnce({ total: 0, items: [] });

      const result = await tool?.handler(context, {
        layer: 1,
        polygon,
        ruleType: ['NO_COMPONENTS'],
        name: 'expected',
        lineWidth: 10,
        confirmWrite: true,
      });
      expect(result).toMatchObject({ success: false, rolledBack: true });
    }
  });

  it('easyeda_pcb_add_region rejects layers outside TPCB_LayersOfRegion before any bridge call', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    for (const layer of [3, 13, 14, 45]) {
      const parsed = tool?.inputSchema.safeParse({
        layer,
        polygon: ['R', 0, 0, 100, 100, 0, 0],
        ruleType: ['NO_COMPONENTS'],
        confirmWrite: true,
      });
      expect(parsed?.success).toBe(false);
    }
    for (const layer of [1, 2, 12, 15, 44]) {
      const parsed = tool?.inputSchema.safeParse({
        layer,
        polygon: ['R', 0, 0, 100, 100, 0, 0],
        ruleType: ['NO_COMPONENTS'],
        confirmWrite: true,
      });
      expect(parsed?.success).toBe(true);
    }
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_region rejects unsupported region rules before any bridge call', async () => {
    const tool = registry.get('easyeda_pcb_add_region');
    const parsed = tool?.inputSchema.safeParse({
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['FOLLOW_REGION_RULE'],
      confirmWrite: true,
    });
    expect(parsed?.success).toBe(false);

    const result = await tool?.handler(context, {
      layer: 1,
      polygon: ['R', 0, 0, 100, 100, 0, 0],
      ruleType: ['FOLLOW_REGION_RULE'],
      confirmWrite: true,
    });
    expect(result?.success).toBe(false);
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_track should pass structured points and call bridge', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockResolvedValue({ primitiveId: 'track-5678', primitiveIds: ['track-5678'] });

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      layer: 1,
      width: 0.254,
      netName: 'GND',
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.addTrack', {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      layer: 1,
      width: 0.254,
      netName: 'GND',
    });
    expect(result).toEqual({
      success: true,
      primitiveId: 'track-5678',
      primitiveIds: ['track-5678'],
    });
  });

  it('easyeda_pcb_add_track defaults netName to an empty string', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockResolvedValue({ primitiveId: 't-1', primitiveIds: ['t-1'] });

    await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith(
      'pcb.addTrack',
      expect.objectContaining({ netName: '' }),
    );
  });

  it('easyeda_pcb_add_track does not report success when segment ids are missing or empty', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockResolvedValue({ primitiveId: 'a', primitiveIds: ['a', ''] });

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, primitiveIds: ['a'] });
    expect(result?.error).toContain('one primitive id per segment');
  });

  it('easyeda_pcb_add_track reports a confirmed rollback as not_applied without a marker', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockRejectedValue(
      Object.assign(new Error('segment 2 rejected'), {
        code: 'TRACK_PARTIAL',
        data: { createdIds: ['seg-1'], rolledBack: true, rollbackStatus: 'confirmed' },
      }),
    );

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(result).toEqual({
      success: false,
      error: 'segment 2 rejected',
      createdPrimitiveIds: ['seg-1'],
      rolledBack: true,
      rollbackStatus: 'confirmed',
      writeOutcome: 'not_applied',
    });
    expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
  });

  it.each([
    [
      'a first segment without an observable id',
      Object.assign(new Error('PCB_PrimitiveLine.create returned no primitive ID'), {
        code: 'NATIVE_CREATE_UNVERIFIED',
      }),
    ],
    [
      'a native error on the first segment',
      Object.assign(new Error('native create failed'), { code: 'EASYEDA_API_ERROR' }),
    ],
    [
      'a rollback without a confirmed status',
      Object.assign(new Error('segment 2 rejected'), {
        code: 'TRACK_PARTIAL',
        data: { createdIds: ['seg-1'], rolledBack: true },
      }),
    ],
  ])('easyeda_pcb_add_track settles %s as unknown (review R8 #9)', async (_label, error) => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockRejectedValue(error);

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
    expect(result?.error).toContain('COMMAND_GROUP_DANGLING');
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_add_track leaves no marker for a pre-dispatch refusal', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockRejectedValue(
      Object.assign(new Error('pcb.addTrack requires at least 2 points'), {
        code: 'INVALID_PARAMS',
      }),
    );

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
    expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
  });

  it('easyeda_pcb_add_track maps a stopped TRACK_PARTIAL (focus lost / timeout) to unknown', async () => {
    const tool = registry.get('easyeda_pcb_add_track')!;
    const points = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ];
    for (const stopReason of ['focus_lost', 'timeout']) {
      bridgeCall.mockRejectedValue(
        Object.assign(new Error('Focused PCB changed'), {
          code: 'TRACK_PARTIAL',
          data: {
            createdIds: ['seg-1'],
            outcome: 'unknown',
            stopReason,
            rolledBack: false,
            rollbackStatus: 'not_attempted',
            deleteAck: false,
            remainingIds: ['seg-1'],
          },
        }),
      );
      // Each unknown outcome leaves an ungrouped-write marker that refuses the next write.
      resetPcbCommandGroupsForTests();
      const result = await tool.handler(context, {
        points,
        layer: 1,
        width: 10,
        confirmWrite: true,
      });
      expect(tool.outputSchema.safeParse(result).success).toBe(true);
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
      expect(result).toEqual({
        success: false,
        error: expect.stringMatching(/^Focused PCB changed COMMAND_GROUP_DANGLING: /),
        createdPrimitiveIds: ['seg-1'],
        rolledBack: false,
        rollbackStatus: 'not_attempted',
        remainingPrimitiveIds: ['seg-1'],
        writeOutcome: 'unknown',
        outcome: 'unknown',
        stopReason,
      });
    }
    // Even a contradictory rolledBack/confirmed alongside outcome unknown is never rolled back.
    bridgeCall.mockRejectedValue(
      Object.assign(new Error('timed out'), {
        code: 'TRACK_PARTIAL',
        data: {
          createdIds: ['seg-1'],
          outcome: 'unknown',
          rolledBack: true,
          rollbackStatus: 'confirmed',
        },
      }),
    );
    resetPcbCommandGroupsForTests();
    const odd = await tool.handler(context, { points, layer: 1, width: 10, confirmWrite: true });
    expect(odd).toMatchObject({ writeOutcome: 'unknown', rolledBack: false });
    expect((odd as { rollbackStatus?: string }).rollbackStatus).toBeUndefined();
  });

  it('easyeda_pcb_add_track surfaces an unconfirmed rollback and the remaining segments', async () => {
    const tool = registry.get('easyeda_pcb_add_track');
    bridgeCall.mockRejectedValue(
      Object.assign(new Error('segment 3 rejected'), {
        code: 'TRACK_PARTIAL',
        data: {
          createdIds: ['seg-1', 'seg-2'],
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          deleteAck: true,
          remainingIds: ['seg-1', 'seg-2'],
        },
      }),
    );

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
        { x: 30, y: 0 },
      ],
      layer: 1,
      width: 10,
      confirmWrite: true,
    });

    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(/^segment 3 rejected COMMAND_GROUP_DANGLING: /),
      createdPrimitiveIds: ['seg-1', 'seg-2'],
      rolledBack: false,
      rollbackStatus: 'unconfirmed',
      remainingPrimitiveIds: ['seg-1', 'seg-2'],
      writeOutcome: 'unknown',
    });
  });

  it('easyeda_pcb_add_via places a via and verifies it by pcb.listVias read-back', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-999' })
      .mockResolvedValueOnce({
        total: 2,
        items: [
          { primitiveId: 'other' },
          { primitiveId: 'via-999', net: 'VCC', x: 15, y: 15, holeDiameter: 12, diameter: 24 },
        ],
      });
    bridgeCall.mockResolvedValueOnce(viaState(0, null, 'via-999'));

    const result = await tool?.handler(context, {
      x: 15,
      y: 15,
      outerDiameter: 24,
      holeSize: 12,
      netName: 'VCC',
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenNthCalledWith(1, 'pcb.listVias', { projectId: 'project-uuid-1' });
    expect(bridgeCall).toHaveBeenNthCalledWith(2, 'pcb.addVia', {
      x: 15,
      y: 15,
      outerDiameter: 24,
      holeSize: 12,
      netName: 'VCC',
      viaType: 0,
    });
    expect(bridgeCall).toHaveBeenNthCalledWith(3, 'pcb.listVias', { projectId: 'project-uuid-1' });
    expect(bridgeCall).toHaveBeenNthCalledWith(4, 'api.call', {
      path: 'PCB_PrimitiveVia.get',
      args: ['via-999'],
    });
    expect(result).toMatchObject({
      success: true,
      primitiveId: 'via-999',
      verified: true,
      readBack: { viaType: 0, designRuleBlindViaName: null },
    });
  });

  it('easyeda_pcb_add_via maps via types and requires blindViaRuleName only for blind_buried', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    const base = { x: 1, y: 2, outerDiameter: 16, holeSize: 8, confirmWrite: true };
    expect(tool?.inputSchema.safeParse({ ...base, viaType: 'blind_buried' }).success).toBe(false);
    expect(
      tool?.inputSchema.safeParse({ ...base, viaType: 'stitching', blindViaRuleName: 'L1-L2' })
        .success,
    ).toBe(false);
    expect(tool?.inputSchema.safeParse({ ...base, outerDiameter: 8 }).success).toBe(false);

    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-b' })
      .mockResolvedValueOnce({
        total: 1,
        items: [{ primitiveId: 'via-b', net: '', x: 1, y: 2, holeDiameter: 8, diameter: 16 }],
      })
      .mockResolvedValueOnce(viaState(1, 'L1-L2', 'via-b'));
    const result = await tool?.handler(context, {
      ...base,
      viaType: 'blind_buried',
      blindViaRuleName: 'L1-L2',
    });

    expect(bridgeCall).toHaveBeenNthCalledWith(2, 'pcb.addVia', {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      netName: '',
      viaType: 1,
      blindViaRuleName: 'L1-L2',
    });
    expect(result).toMatchObject({ success: true, verified: true });
  });

  it('easyeda_pcb_add_via verifies blind/buried type and rule, and never verifies without them', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    const input = {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      viaType: 'blind_buried',
      blindViaRuleName: 'L1-L2',
      confirmWrite: true,
    };
    const listed = (id: string) => ({
      total: 1,
      items: [{ primitiveId: id, net: '', x: 1, y: 2, holeDiameter: 8, diameter: 16 }],
    });
    // [getter reply for via-<index>, expected error, writeOutcome]
    const cases: Array<[(id: string) => unknown, string, string]> = [
      [(id) => viaState(0, null, id), 'viaType', 'applied'],
      [(id) => viaState(1, 'L1-L4', id), 'designRuleBlindViaName', 'applied'],
      [() => ({ result: { state: { Net: '' } } }), 'READ_BACK_IDENTITY_MISSING', 'unknown'],
      [() => ({ result: undefined }), 'returned no primitive', 'unknown'],
      [
        (id) => ({ result: { state: { PrimitiveId: id, DesignRuleBlindViaName: 'L1-L2' } } }),
        'ViaType metadata unobservable',
        'unknown',
      ],
      [
        (id) => ({
          result: { state: { PrimitiveId: id, ViaType: 1, DesignRuleBlindViaName: 'ERROR: x' } },
        }),
        'DesignRuleBlindViaName metadata unobservable',
        'unknown',
      ],
    ];
    for (const [index, [state, expected, outcome]] of cases.entries()) {
      resetPcbCommandGroupsForTests();
      bridgeCall
        .mockResolvedValueOnce(NO_VIAS)
        .mockResolvedValueOnce({ primitiveId: `via-${index}` })
        .mockResolvedValueOnce(listed(`via-${index}`))
        .mockResolvedValueOnce(state(`via-${index}`));
      const result = await tool?.handler(context, input);
      expect(result, expected).toMatchObject({
        success: false,
        verified: false,
        writeOutcome: outcome,
      });
      expect(result?.error).toContain(expected);
    }
    resetPcbCommandGroupsForTests();
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-x' })
      .mockResolvedValueOnce(listed('via-x'))
      .mockRejectedValueOnce(new Error('No EasyEDA API implementation found'));
    const unreadable = await tool?.handler(context, input);
    expect(unreadable).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
    expect(unreadable?.error).toContain('read-back failed');
  });

  it("easyeda_pcb_add_via never combines another primitive's metadata with the listed via (review R7 #22)", async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-new' })
      .mockResolvedValueOnce({
        total: 1,
        items: [{ primitiveId: 'via-new', net: '', x: 1, y: 2, holeDiameter: 8, diameter: 16 }],
      })
      // The getter answers for a different via whose type metadata happens to match.
      .mockResolvedValueOnce(viaState(0, null, 'via-other'));

    const result = await tool?.handler(context, {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
    expect(result?.error).toContain('READ_BACK_IDENTITY_MISMATCH');
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  describe('easyeda_pcb_add_via creation freshness (review R8 #17)', () => {
    const input = { x: 1, y: 2, outerDiameter: 16, holeSize: 8, confirmWrite: true };
    const via = (primitiveId: string, extra: Record<string, unknown> = {}) => ({
      primitiveId,
      net: '',
      x: 1,
      y: 2,
      holeDiameter: 8,
      diameter: 16,
      ...extra,
    });
    const methods = () => bridgeCall.mock.calls.map(([method]: [string]) => method);

    it('never verifies a stale id that existed before the write, even with matching state', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 1, items: [via('via-old')] })
        .mockResolvedValueOnce({ primitiveId: 'via-old' })
        .mockResolvedValueOnce({ total: 1, items: [via('via-old')] })
        .mockResolvedValueOnce(viaState(0, null, 'via-old'));

      const result = await registry.get('easyeda_pcb_add_via')!.handler(context, input);

      expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
      expect(result?.error).toContain('CREATE_NOT_FRESH');
      expect(methods()).toEqual(['pcb.listVias', 'pcb.addVia']);
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
    });

    it.each([
      ['a missing total', { items: [] }],
      ['a short inventory', { total: 2, items: [via('a')] }],
      ['a duplicated id', { total: 2, items: [via('a'), via('a')] }],
      ['a blank id', { total: 1, items: [via(' ')] }],
    ])('refuses before the create on %s in the baseline', async (_label, baseline) => {
      bridgeCall.mockResolvedValueOnce(baseline).mockResolvedValue({ primitiveId: 'via-new' });

      const result = await registry.get('easyeda_pcb_add_via')!.handler(context, input);

      expect(methods()).toEqual(['pcb.listVias']);
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
    });

    it.each([
      ['a null net', { net: null }],
      ['an absent net', { net: undefined }],
      ['a serialised getter failure', { net: 'ERROR: getter threw' }],
      ['an absent coordinate', { x: undefined }],
    ])('treats %s as unavailable evidence, never the empty default net', async (_l, field) => {
      bridgeCall
        .mockResolvedValueOnce(NO_VIAS)
        .mockResolvedValueOnce({ primitiveId: 'via-new' })
        .mockResolvedValueOnce({ total: 1, items: [via('via-new', field)] })
        .mockResolvedValueOnce(viaState(0, null, 'via-new'));

      const result = await registry.get('easyeda_pcb_add_via')!.handler(context, input);

      expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
      expect(result?.error).toContain('unobservable');
    });

    it('verifies a fresh, attributed via with an observed empty net', async () => {
      bridgeCall
        .mockResolvedValueOnce({ total: 1, items: [via('via-old')] })
        .mockResolvedValueOnce({ primitiveId: 'via-new' })
        .mockResolvedValueOnce({ total: 2, items: [via('via-old'), via('via-new')] })
        .mockResolvedValueOnce(viaState(0, null, 'via-new'));

      const result = await registry.get('easyeda_pcb_add_via')!.handler(context, input);

      expect(result).toMatchObject({ success: true, verified: true, writeOutcome: 'applied' });
    });
  });

  it('easyeda_pcb_add_via stops after a timed-out read-back: unknown, no metadata read', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-t' })
      .mockRejectedValueOnce(
        Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' }),
      );

    const result = await tool?.handler(context, {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_add_via does not report success when the native create returns no id', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    bridgeCall.mockResolvedValueOnce(NO_VIAS).mockResolvedValueOnce(null);

    const result = await tool?.handler(context, {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'unknown' });
    expect(bridgeCall).toHaveBeenCalledTimes(2);
  });

  it('easyeda_pcb_add_via fails verification when the via is missing or differs on read-back', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    const input = { x: 1, y: 2, outerDiameter: 16, holeSize: 8, confirmWrite: true };
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-1' })
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-2' })
      .mockResolvedValueOnce({
        total: 1,
        items: [{ primitiveId: 'via-2', net: '', x: 1, y: 2, holeDiameter: 8, diameter: 20 }],
      })
      .mockResolvedValueOnce(viaState(0, null, 'via-2'))
      .mockResolvedValueOnce(NO_VIAS)
      .mockResolvedValueOnce({ primitiveId: 'via-3' })
      .mockRejectedValueOnce(new Error('list failed'));

    await expect(tool?.handler(context, input)).resolves.toMatchObject({
      success: false,
      primitiveId: 'via-1',
      verified: false,
      writeOutcome: 'unknown',
    });
    resetPcbCommandGroupsForTests();
    const mismatch = await tool?.handler(context, input);
    expect(mismatch).toMatchObject({ success: false, verified: false, writeOutcome: 'applied' });
    expect(mismatch?.error).toContain('diameter');
    const readFailure = await tool?.handler(context, input);
    expect(readFailure?.error).toContain('read-back failed');
  });

  it('easyeda_pcb_add_via reports an unknown outcome on timeout', async () => {
    const tool = registry.get('easyeda_pcb_add_via');
    bridgeCall
      .mockResolvedValueOnce(NO_VIAS)
      .mockRejectedValueOnce(new Error('Request timed out after 15000ms'));

    const result = await tool?.handler(context, {
      x: 1,
      y: 2,
      outerDiameter: 16,
      holeSize: 8,
      confirmWrite: true,
    });

    expect(result?.success).toBe(false);
    expect(result?.error).toContain('outcome is unknown');
  });

  it('easyeda_pcb_rebuild_copper requires literal confirmation and copper-layer selectors', () => {
    const tool = registry.get('easyeda_pcb_rebuild_copper');

    expect(
      tool?.inputSchema.safeParse({
        pourIds: ['pour-1'],
        confirmWrite: false,
      }).success,
    ).toBe(false);
    expect(
      tool?.inputSchema.safeParse({
        layer: 12,
        confirmWrite: true,
      }).success,
    ).toBe(false);
    expect(
      tool?.inputSchema.safeParse({
        pourIds: ['pour-1', 'pour-1'],
        confirmWrite: true,
      }).success,
    ).toBe(false);
    expect(
      tool?.inputSchema.safeParse({
        net: 'GND',
        layer: 15,
        confirmWrite: true,
      }).success,
    ).toBe(true);
  });

  it('easyeda_pcb_rebuild_copper omits confirmation from the bridge call and returns verified results', async () => {
    autoFocus = false;
    const tool = registry.get('easyeda_pcb_rebuild_copper');
    const reply = {
      success: true,
      matchedCount: 1,
      attemptedCount: 1,
      rebuiltCount: 1,
      noCopperCount: 0,
      transactionCovered: false,
      planeZonesSupported: false,
      results: [
        {
          pourId: 'pour-1',
          pouredId: 'poured-1',
          status: 'rebuilt',
          verified: true,
        },
      ],
    };
    bridgeCall.mockImplementation(async (method: string) =>
      method === 'api.call' ? { result: { documentType: 3, uuid: 'pcb-1' } } : reply,
    );

    const result = await tool?.handler(context, {
      pourIds: ['pour-1'],
      net: 'GND',
      layer: 1,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.rebuildCopper', {
      pourIds: ['pour-1'],
      net: 'GND',
      layer: 1,
      expectedPcbUuid: 'pcb-1',
    });
    expect(result).toMatchObject({
      success: true,
      rebuiltCount: 1,
      transactionCovered: false,
      planeZonesSupported: false,
    });
  });

  it('easyeda_pcb_rebuild_copper warns that timeout outcomes must be inspected before retry', async () => {
    autoFocus = false;
    const tool = registry.get('easyeda_pcb_rebuild_copper');
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'api.call') return { result: { documentType: 3, uuid: 'pcb-1' } };
      throw new Error('Bridge method "pcb.rebuildCopper" timed out after 1000ms');
    });

    const result = await tool?.handler(context, {
      net: 'GND',
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      matchedCount: 0,
      attemptedCount: 0,
      rebuiltCount: 0,
      transactionCovered: false,
      planeZonesSupported: false,
      results: [],
    });
    expect(result?.error).toContain('write outcome is unknown');
    expect(result?.error).toContain('Inspect the active PCB before retrying');
  });

  describe('easyeda_pcb_rebuild_copper strategy', () => {
    beforeEach(() => {
      autoFocus = false;
    });
    const focusedPcb = { result: { documentType: 3, uuid: 'pcb-1' } };
    const instanceReply = {
      success: true,
      matchedCount: 1,
      attemptedCount: 1,
      rebuiltCount: 1,
      noCopperCount: 0,
      transactionCovered: false,
      planeZonesSupported: false,
      results: [{ pourId: 'pour-1', pouredId: 'poured-1', status: 'rebuilt', verified: true }],
    };
    const classReply = {
      strategy: 'ids',
      complete: true,
      nativeStatus: 'ok',
      nativeReturnedCount: 1,
      capabilities: { rebuildByIds: true, rebuildByLayer: true, commandGroup: true },
      results: [
        { pourId: 'pour-1', status: 'rebuilt', fillCount: 2, pouredIds: ['poured-9'] },
        { pourId: 'pour-2', status: 'rebuilt', fillCount: 1, pouredIds: ['poured-7'] },
      ],
      returnedPourIds: ['pour-1', 'pour-2'],
      unverifiedPourIds: [],
      allTargetsVerified: true,
      collateralPourIds: [],
    };

    function routeBridge(handlers: Record<string, () => unknown>) {
      bridgeCall.mockImplementation(async (method: string, params: { path?: string }) => {
        if (method === 'api.call' && params?.path === 'DMT_SelectControl.getCurrentDocumentInfo')
          return focusedPcb;
        const handler = handlers[method];
        if (!handler) throw new Error(`unexpected ${method}`);
        return handler();
      });
    }

    const methods = () => bridgeCall.mock.calls.map(([method]: [string]) => method);

    it('auto uses the class-level ids rebuild for pourIds-only requests', async () => {
      routeBridge({ 'pcb.rebuildPours': () => classReply });
      const tool = registry.get('easyeda_pcb_rebuild_copper');
      expect(tool?.version).toBe('1.1.0');
      const result = await tool?.handler(context, {
        pourIds: ['pour-1', 'pour-2'],
        confirmWrite: true,
      });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours']);
      expect(bridgeCall.mock.calls[1][1]).toMatchObject({
        strategy: 'ids',
        pourIds: ['pour-1', 'pour-2'],
        expectedPcbUuid: 'pcb-1',
      });
      expect(result).toMatchObject({
        strategy: 'ids',
        success: true,
        matchedCount: 2,
        attemptedCount: 2,
        rebuiltCount: 2,
        noCopperCount: 0,
        transactionCovered: false,
        results: [
          { pourId: 'pour-1', pouredId: 'poured-9', status: 'rebuilt', verified: true },
          { pourId: 'pour-2', pouredId: 'poured-7', status: 'rebuilt', verified: true },
        ],
        classRebuild: { writeOutcome: 'applied', complete: true },
      });
    });

    it('auto falls back to the instance path when the class-level rebuild is unavailable', async () => {
      routeBridge({
        'pcb.rebuildPours': () => {
          throw Object.assign(new Error('Missing native API: pour.rebuildCopperRegions.'), {
            code: 'NATIVE_API_UNAVAILABLE',
          });
        },
        'pcb.rebuildCopper': () => instanceReply,
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours', 'pcb.rebuildCopper']);
      expect(bridgeCall.mock.calls[2][1]).toEqual({
        pourIds: ['pour-1'],
        expectedPcbUuid: 'pcb-1',
      });
      expect(result).toMatchObject({ success: true, rebuiltCount: 1, strategy: 'instance' });
      expect((result as { fallbackReason?: string }).fallbackReason).toContain(
        'NATIVE_API_UNAVAILABLE',
      );
    });

    it('auto does not fall back after a guard refusal or an ambiguous class rebuild', async () => {
      routeBridge({
        'pcb.rebuildPours': () => {
          throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
        },
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours']);
      expect(result).toMatchObject({
        success: false,
        strategy: 'ids',
        classRebuild: { writeOutcome: 'unknown' },
      });
    });

    it('auto never falls back to the legacy rebuild while the shared copper latch is held', async () => {
      routeBridge({
        'pcb.rebuildPours': () => {
          throw Object.assign(new Error('A previous copper write ended unverified.'), {
            code: 'RECONCILIATION_REQUIRED',
          });
        },
        'pcb.rebuildCopper': () => instanceReply,
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours']);
      expect(result).toMatchObject({
        success: false,
        strategy: 'ids',
        attemptedCount: 0,
        classRebuild: { writeOutcome: 'not_attempted' },
      });
    });

    it('does not report old copper as rebuilt or verified when the native class rebuild threw', async () => {
      routeBridge({
        'pcb.rebuildPours': () => ({
          ...classReply,
          nativeStatus: 'error',
          nativeReturnedCount: null,
          error: 'native failed',
          copperChanged: false,
          results: [{ pourId: 'pour-1', status: 'error', fillCount: 2, pouredIds: ['poured-9'] }],
        }),
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(result).toMatchObject({
        success: false,
        rebuiltCount: 0,
        results: [{ pourId: 'pour-1', status: 'error', verified: false }],
        classRebuild: { writeOutcome: 'not_applied', verified: false },
      });
    });

    it('auto keeps the instance path when net or layer filters are combined with pourIds', async () => {
      routeBridge({ 'pcb.rebuildCopper': () => instanceReply });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], net: 'GND', confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildCopper']);
      expect(result).toMatchObject({ success: true, strategy: 'instance' });
    });

    it('instance strategy never calls the class-level rebuild', async () => {
      routeBridge({ 'pcb.rebuildCopper': () => instanceReply });
      await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], strategy: 'instance', confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildCopper']);
      expect(bridgeCall.mock.calls[1][1]).toEqual({
        pourIds: ['pour-1'],
        expectedPcbUuid: 'pcb-1',
      });
    });

    it('carries the handler-boundary pin through the auto fallback even if focus moves (R3 #4)', async () => {
      let focusReads = 0;
      bridgeCall.mockImplementation(async (method: string, params: { path?: string }) => {
        if (method === 'api.call' && params?.path === 'DMT_SelectControl.getCurrentDocumentInfo') {
          focusReads += 1;
          // The user switches to PCB B after the first read.
          return { result: { documentType: 3, uuid: focusReads === 1 ? 'pcb-A' : 'pcb-B' } };
        }
        if (method === 'pcb.rebuildPours') {
          throw Object.assign(new Error('Missing native API: pour.rebuildCopperRegions.'), {
            code: 'NATIVE_API_UNAVAILABLE',
          });
        }
        if (method === 'pcb.rebuildCopper') return instanceReply;
        throw new Error(`unexpected ${method}`);
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(focusReads).toBe(1);
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours', 'pcb.rebuildCopper']);
      expect(bridgeCall.mock.calls[1][1]).toMatchObject({ expectedPcbUuid: 'pcb-A' });
      expect(bridgeCall.mock.calls[2][1]).toMatchObject({ expectedPcbUuid: 'pcb-A' });
      expect(result).toMatchObject({ strategy: 'instance' });
    });

    it('refuses before any rebuild when no PCB can be pinned', async () => {
      routeBridge({});
      bridgeCall.mockImplementation(async (method: string) => {
        if (method === 'api.call') return { result: { documentType: 1, uuid: 'page-1' } };
        throw new Error(`unexpected ${method}`);
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], strategy: 'instance', confirmWrite: true });
      expect(methods()).toEqual(['api.call']);
      expect(result).toMatchObject({ success: false, attemptedCount: 0 });
      expect((result as { error?: string }).error).toContain('TARGET_DOCUMENT_MISMATCH');
    });

    it('accepts registry target controls and pins the explicit PCB for every strategy (R3 #4)', async () => {
      const tool = registry.get('easyeda_pcb_rebuild_copper')!;
      bridgeCall.mockImplementation(async (method: string) => {
        if (method === 'system.getStatus') return { documentTargetGuard: true };
        if (method === 'pcb.rebuildPours') {
          throw Object.assign(new Error('Missing native API: pour.rebuildCopperRegions.'), {
            code: 'NATIVE_API_UNAVAILABLE',
          });
        }
        if (method === 'pcb.rebuildCopper') return instanceReply;
        throw new Error(`unexpected ${method}`);
      });
      const response = await handleRegisteredToolCall(
        tool,
        context,
        { pourIds: ['pour-1'], confirmWrite: true, expectedPcbUuid: 'pcb-7' },
        undefined,
      );
      expect(response.isError).toBeFalsy();
      expect(response.structuredContent).toMatchObject({ success: true, strategy: 'instance' });
      expect(methods()).toEqual(['system.getStatus', 'pcb.rebuildPours', 'pcb.rebuildCopper']);
      expect(bridgeCall.mock.calls[1][1]).toMatchObject({ expectedPcbUuid: 'pcb-7' });
      expect(bridgeCall.mock.calls[2][1]).toMatchObject({ expectedPcbUuid: 'pcb-7' });
    });

    it('layer strategy delegates to the class-level layer rebuild', async () => {
      routeBridge({ 'pcb.rebuildPours': () => ({ ...classReply, strategy: 'layer' }) });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { layer: 2, strategy: 'layer', confirmWrite: true });
      expect(bridgeCall.mock.calls[1][1]).toMatchObject({ strategy: 'layer', layer: 2 });
      expect(result).toMatchObject({ strategy: 'layer', rebuiltCount: 2 });
    });

    it('refuses ids/layer strategies combined with unsupported filters without bridge calls', async () => {
      const tool = registry.get('easyeda_pcb_rebuild_copper');
      const ids = await tool?.handler(context, {
        pourIds: ['pour-1'],
        net: 'GND',
        strategy: 'ids',
        confirmWrite: true,
      });
      const layer = await tool?.handler(context, {
        layer: 1,
        pourIds: ['pour-1'],
        strategy: 'layer',
        confirmWrite: true,
      });
      expect((ids as { error?: string }).error).toContain('strategy ids needs pourIds only');
      expect((layer as { error?: string }).error).toContain('strategy layer needs layer only');
      expect(bridgeCall).not.toHaveBeenCalled();
    });
  });

  it('easyeda_pcb_add_zone points callers to easyeda_pcb_add_pour for real pours', () => {
    expect(registry.get('easyeda_pcb_add_zone')?.description).toContain('easyeda_pcb_add_pour');
  });

  it('easyeda_pcb_add_zone previews a strictly typed rectangle without a bridge call or confirmation', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const request = {
      mode: 'preview',
      rectangle: { x: 140, y: 140, width: 2780, height: 2000 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 2,
      lineWidth: 0.2,
      locked: false,
    };
    expect(tool?.confirmationPolicy).toBe('apply-mode');
    expect(tool?.confirmWrite).toBe(true);
    expect(tool?.inputSchema.safeParse(request).success).toBe(true);
    const first = await tool?.handler(context, request);
    const second = await tool?.handler(context, request);
    expect(bridgeCall).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      success: true,
      mode: 'preview',
      applied: false,
      preview: {
        target: 'PCB_PrimitivePour.create',
        nativeArguments: { net: 'GND', layer: 2, polygonSource: ['R', 140, 140, 2780, 2000, 0, 0] },
      },
    });
    expect(tool?.outputSchema.safeParse(first).success).toBe(true);
  });

  it('easyeda_pcb_add_zone can inspect the live PCB during preview without writing', async () => {
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: {
        status: 'intersection-confirmed',
        intersectionVerified: true,
        containmentVerified: true,
        outlineKind: 'rectangle',
        intersection: 'inside',
        outline: { x: 0, y: 0, width: 3149, height: 2362 },
      },
      readyToApply: false,
      blockers: [
        'board-outline-and-copper-topology-unverified',
        'apply-and-rollback-not-implemented',
      ],
    });
    const request = {
      mode: 'preview',
      inspectLive: true,
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    };
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, request);
    expect(bridgeCall).toHaveBeenCalledExactlyOnceWith('pcb.zonePreflight', {
      netName: 'GND',
      layer: 2,
      rectangle: request.rectangle,
    });
    expect(result).toMatchObject({
      success: true,
      mode: 'preview',
      applied: false,
      liveReadiness: {
        checked: true,
        runtimeVersion: '3.2.209',
        focusedPcbVerified: true,
        netVerified: true,
        layerVerified: true,
        boardContainmentVerified: true,
        readyToApply: false,
        blockers: expect.arrayContaining(['apply-and-rollback-not-implemented']),
      },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('verifies an explicitly selected PCB on live zone preview and reports its name', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const request = {
      mode: 'preview',
      inspectLive: true,
      expectedPcbUuid: 'pcb-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    };
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: { containmentVerified: true },
      readyToApply: false,
      blockers: ['board-outline-and-copper-topology-unverified'],
      targetDocument: { uuid: 'pcb-expected', name: 'Verified Test PCB', documentType: 'pcb' },
    });
    expect(tool?.inputSchema.safeParse(request).success).toBe(true);
    const result = await tool?.handler(context, request);
    expect(bridgeCall).toHaveBeenCalledExactlyOnceWith('pcb.zonePreflight', {
      netName: 'GND',
      layer: 2,
      rectangle: request.rectangle,
      expectedPcbUuid: 'pcb-expected',
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      mode: 'preview',
      targetDocument: { uuid: 'pcb-expected', name: 'Verified Test PCB', documentType: 'pcb' },
      liveReadiness: {
        checked: true,
        focusedPcbVerified: true,
        readyToApply: false,
      },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    ['different focused PCB', { uuid: 'pcb-other', name: 'Other', documentType: 'pcb' }],
    ['missing target evidence', undefined],
    ['wrong document type', { uuid: 'pcb-expected', name: 'Page', documentType: 'schematic' }],
  ])(
    'fails the live target check for %s without presenting stale readiness',
    async (_case, targetDocument) => {
      const tool = registry.get('easyeda_pcb_add_zone');
      bridgeCall.mockResolvedValueOnce({
        runtimeVersion: '3.2.209',
        runtimeVerified: true,
        activePcb: true,
        nativeCapabilities: true,
        netVerified: true,
        layerVerified: true,
        boardGeometry: { containmentVerified: true },
        readyToApply: false,
        blockers: [],
        ...(targetDocument === undefined ? {} : { targetDocument }),
      });
      const result = await tool?.handler(context, {
        mode: 'preview',
        inspectLive: true,
        expectedPcbUuid: 'pcb-expected',
        rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
        layer: 2,
        netName: 'GND',
        fillMethod: 'solid',
        preserveSilos: true,
        pourName: 'Z480_PREVIEW',
        pourPriority: 1,
        lineWidth: 0.2,
        locked: false,
      });
      expect(result).toMatchObject({
        success: true,
        applied: false,
        liveReadiness: {
          checked: false,
          focusedPcbVerified: false,
          readyToApply: false,
          blockers: expect.arrayContaining(['expected-focused-pcb-unverified']),
        },
      });
      expect(result).not.toHaveProperty('targetDocument');
      expect(tool?.outputSchema.safeParse(result).success).toBe(true);
      expect(bridgeCall).toHaveBeenCalledOnce();
    },
  );

  it('does not expose a mismatching native target or leak its error during live preview', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    bridgeCall.mockRejectedValueOnce(
      new Error('TARGET_DOCUMENT_MISMATCH: unexpected pcb-private-uuid and local file path'),
    );
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      expectedPcbUuid: 'pcb-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      liveReadiness: {
        checked: false,
        readyToApply: false,
        blockers: expect.arrayContaining(['expected-focused-pcb-unverified']),
      },
    });
    expect(JSON.stringify(result)).not.toContain('pcb-private-uuid');
    expect(JSON.stringify(result)).not.toContain('local file path');
    expect(bridgeCall).toHaveBeenCalledOnce();
  });

  it('does not reattach a different native PCB identity through the MCP registry wrapper', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    expect(tool).toBeDefined();
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'system.getStatus') return { documentTargetGuard: true };
      if (method === 'pcb.zonePreflight')
        return {
          runtimeVersion: '3.2.209',
          runtimeVerified: true,
          activePcb: true,
          nativeCapabilities: true,
          netVerified: true,
          layerVerified: true,
          boardGeometry: { containmentVerified: true },
          readyToApply: false,
          blockers: ['board-outline-and-copper-topology-unverified'],
          targetDocument: {
            uuid: 'secret-wrong-pcb',
            name: 'Other Board',
            documentType: 'pcb',
          },
        };
      return {};
    });
    const result = await handleRegisteredToolCall(
      tool!,
      context,
      {
        mode: 'preview',
        inspectLive: true,
        expectedPcbUuid: 'pcb-expected',
        rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
        layer: 2,
        netName: 'GND',
        fillMethod: 'solid',
        preserveSilos: true,
        pourName: 'Z480_PREVIEW',
        pourPriority: 1,
        lineWidth: 0.2,
        locked: false,
      },
      undefined,
    );
    expect(JSON.stringify(result)).not.toContain('secret-wrong-pcb');
    expect(JSON.stringify(result)).not.toContain('Other Board');
    expect(result.structuredContent).not.toHaveProperty('targetDocument');
    expect(bridgeCall).toHaveBeenCalledWith('system.getStatus', {});
  });

  it('binds native zone preview to the expected project as well as the selected PCB', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const request = {
      mode: 'preview',
      inspectLive: true,
      expectedPcbUuid: 'pcb-expected',
      expectedProjectUuid: 'project-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    };
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: { containmentVerified: true },
      readyToApply: false,
      blockers: ['board-outline-and-copper-topology-unverified'],
      targetDocument: {
        uuid: 'pcb-expected',
        name: 'Intended PCB',
        documentType: 'pcb',
        projectUuid: 'project-expected',
      },
    });
    expect(tool?.inputSchema.safeParse(request).success).toBe(true);
    const result = await tool?.handler(context, request);
    expect(bridgeCall).toHaveBeenCalledExactlyOnceWith('pcb.zonePreflight', {
      netName: 'GND',
      layer: 2,
      rectangle: request.rectangle,
      expectedPcbUuid: 'pcb-expected',
      expectedProjectUuid: 'project-expected',
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      targetDocument: {
        uuid: 'pcb-expected',
        name: 'Intended PCB',
        documentType: 'pcb',
        projectUuid: 'project-expected',
      },
      liveReadiness: { checked: true, focusedPcbVerified: true, readyToApply: false },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    ['wrong project', 'project-other'],
    ['missing project proof', undefined],
  ])('fails a project-bound zone preview for %s', async (_case, projectUuid) => {
    const tool = registry.get('easyeda_pcb_add_zone');
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: { containmentVerified: true },
      readyToApply: false,
      blockers: [],
      targetDocument: {
        uuid: 'pcb-expected',
        name: 'PCB',
        documentType: 'pcb',
        ...(projectUuid ? { projectUuid } : {}),
      },
    });
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      expectedPcbUuid: 'pcb-expected',
      expectedProjectUuid: 'project-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      liveReadiness: {
        checked: false,
        readyToApply: false,
        blockers: expect.arrayContaining(['expected-focused-project-unverified']),
      },
    });
    expect(result).not.toHaveProperty('targetDocument');
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('reports a native project mismatch without leaking the native error', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    bridgeCall.mockRejectedValueOnce(
      new Error('TARGET_PROJECT_MISMATCH: wrong-private-project and local profile details'),
    );
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      expectedPcbUuid: 'pcb-expected',
      expectedProjectUuid: 'project-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      liveReadiness: {
        checked: false,
        readyToApply: false,
        blockers: expect.arrayContaining(['expected-focused-project-unverified']),
      },
    });
    expect(result).not.toHaveProperty('targetDocument');
    expect(JSON.stringify(result)).not.toContain('wrong-private-project');
    expect(JSON.stringify(result)).not.toContain('local profile details');
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('requires an explicit focused PCB when a project expectation is supplied', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      expectedProjectUuid: 'project-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({ success: false, applied: false });
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('rejects a stale installed extension before any project-bound MCP operation', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'system.getStatus') return { documentTargetGuard: true };
      throw new Error('A native operation MUST NOT have been reached on the old extension');
    });
    const result = await handleRegisteredToolCall(
      tool!,
      context,
      {
        mode: 'preview',
        inspectLive: true,
        expectedPcbUuid: 'pcb-expected',
        expectedProjectUuid: 'project-expected',
        rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
        layer: 2,
        netName: 'GND',
        fillMethod: 'solid',
        preserveSilos: true,
        pourName: 'Z480_PREVIEW',
        pourPriority: 1,
        lineWidth: 0.2,
        locked: false,
      },
      undefined,
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('TARGET_PROJECT_GUARD_UNAVAILABLE');
    expect(bridgeCall).toHaveBeenCalledExactlyOnceWith('system.getStatus', {});
  });

  it('does not reattach wrong-project evidence via the MCP registry wrapper', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'system.getStatus')
        return { documentTargetGuard: true, documentProjectGuard: true };
      if (method === 'pcb.zonePreflight')
        return {
          runtimeVersion: '3.2.209',
          runtimeVerified: true,
          activePcb: true,
          nativeCapabilities: true,
          netVerified: true,
          layerVerified: true,
          boardGeometry: { containmentVerified: true },
          readyToApply: false,
          blockers: [],
          targetDocument: {
            uuid: 'pcb-expected',
            name: 'PCB',
            documentType: 'pcb',
            projectUuid: 'wrong-private-project',
          },
        };
      return {};
    });
    const result = await handleRegisteredToolCall(
      tool!,
      context,
      {
        mode: 'preview',
        inspectLive: true,
        expectedPcbUuid: 'pcb-expected',
        expectedProjectUuid: 'project-expected',
        rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
        layer: 2,
        netName: 'GND',
        fillMethod: 'solid',
        preserveSilos: true,
        pourName: 'Z480_PREVIEW',
        pourPriority: 1,
        lineWidth: 0.2,
        locked: false,
      },
      undefined,
    );
    expect(JSON.stringify(result)).not.toContain('wrong-private-project');
    expect(result.structuredContent).not.toHaveProperty('targetDocument');
    expect(bridgeCall).toHaveBeenCalledWith('system.getStatus', {});
  });

  it('cannot convert explicit target selection and confirmWrite into an enabled zone apply', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'apply',
      confirmWrite: true,
      expectedPcbUuid: 'pcb-expected',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
    });
    expect(result).toMatchObject({ success: false, not_available: true });
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('includes out-of-profile native settings in inspected preview blockers', async () => {
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: { containmentVerified: true },
      readyToApply: false,
      blockers: ['apply-and-rollback-not-implemented'],
    });
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 2,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      preview: {
        nativeProfile: {
          observedInDisposableRuntime: false,
          blockers: ['native-priority-unsupported'],
        },
      },
      liveReadiness: {
        readyToApply: false,
        blockers: expect.arrayContaining([
          'native-priority-unsupported',
          'apply-and-rollback-not-implemented',
        ]),
      },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
    expect(bridgeCall).toHaveBeenCalledOnce();
  });

  it('easyeda_pcb_add_zone preview reports unavailable diagnostics without inventing write readiness', async () => {
    bridgeCall.mockRejectedValueOnce(new Error('disconnected'));
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      liveReadiness: {
        checked: false,
        readyToApply: false,
        blockers: expect.arrayContaining(['live-zone-preflight-unavailable']),
      },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
    expect(bridgeCall).toHaveBeenCalledOnce();
  });

  it('easyeda_pcb_add_zone rejects a false claim of readyToApply from live bridge evidence', async () => {
    bridgeCall.mockResolvedValueOnce({
      runtimeVersion: '3.2.209',
      runtimeVerified: true,
      activePcb: true,
      nativeCapabilities: true,
      netVerified: true,
      layerVerified: true,
      boardGeometry: { containmentVerified: true },
      readyToApply: true,
      blockers: [],
    });
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 1,
      lineWidth: 0.2,
      locked: false,
    });
    expect(result).toMatchObject({
      applied: false,
      liveReadiness: {
        checked: false,
        readyToApply: false,
        blockers: ['live-zone-preflight-unavailable'],
      },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('easyeda_pcb_add_zone skips live bridge probing when preview data is incomplete', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      inspectLive: true,
      netName: 'GND',
      layer: 2,
    });
    expect(result).toMatchObject({ success: false, applied: false });
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_zone preview never reports supported native settings for unverified priorities', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'preview',
      rectangle: { x: 1400, y: -1200, width: 120, height: 80 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_PREVIEW',
      pourPriority: 5,
      lineWidth: 10,
      locked: false,
    });
    expect(result).toMatchObject({
      success: true,
      applied: false,
      preview: {
        nativeProfile: {
          observedInDisposableRuntime: false,
          blockers: expect.arrayContaining([
            'native-priority-unsupported',
            'native-line-width-unsupported',
          ]),
        },
      },
    });
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_zone preview rejects legacy points and missing native inputs', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const partial = {
      mode: 'preview',
      layer: 2,
      netName: 'GND',
    };
    const incomplete = await tool?.handler(context, partial);
    expect(incomplete).toMatchObject({ success: false, applied: false });
    expect(incomplete?.error).toContain('Invalid zone preview input');
    const legacy = await tool?.handler(context, {
      ...partial,
      points: [{ x: 0, y: 0 }],
    });
    expect(legacy).toMatchObject({ success: false, applied: false });
    expect(legacy?.error).toContain('Legacy points');
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_zone rejects explicit apply even with complete input and confirmation', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');
    const result = await tool?.handler(context, {
      mode: 'apply',
      rectangle: { x: 140, y: 140, width: 2780, height: 2000 },
      layer: 2,
      netName: 'GND',
      fillMethod: 'solid',
      preserveSilos: true,
      pourName: 'Z480_APPLY',
      pourPriority: 2,
      lineWidth: 0.2,
      locked: false,
      confirmWrite: true,
    });
    expect(result).toMatchObject({ success: false, not_available: true });
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('easyeda_pcb_add_zone should fail closed without calling the bridge', async () => {
    const tool = registry.get('easyeda_pcb_add_zone');

    const result = await tool?.handler(context, {
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 0 },
        { x: 20, y: 20 },
        { x: 0, y: 20 },
      ],
      layer: 2,
      netName: 'GND',
      clearance: 0.5,
      confirmWrite: true,
    });

    expect(bridgeCall).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      not_available: true,
      error: 'PCB copper-zone creation is not supported by the verified EasyEDA Pro runtime.',
      remediation:
        'Create or edit the copper zone in EasyEDA Pro manually until a supported runtime has a live-verified deterministic create/rebuild/associated-Poured read-back contract.',
    });
  });

  describe('PCB text and silkscreen write helpers', () => {
    it('adds PCB text and extracts primitive ids from string and object bridge responses', async () => {
      const textTool = registry.get('easyeda_pcb_add_text');
      const lineTool = registry.get('easyeda_pcb_add_silkscreen_line');
      bridgeCall.mockResolvedValueOnce({ result: 'text-1' }).mockResolvedValueOnce('line-1');

      const textResult = await textTool?.handler(context, {
        layer: 3,
        x: 100,
        y: 200,
        text: 'REF**',
        fontFamily: 'NotoSansMonoCJKsc-Regular',
        fontSize: 1.2,
        lineWidth: 0.15,
        alignMode: 1,
        rotation: 90,
        reverse: false,
        expansion: 0,
        mirror: false,
        locked: true,
        confirmWrite: true,
      });
      const lineResult = await lineTool?.handler(context, {
        layer: 3,
        startX: 0,
        startY: 0,
        endX: 10,
        endY: 0,
        lineWidth: 0.2,
        confirmWrite: true,
      });

      expect(bridgeCall).toHaveBeenNthCalledWith(1, 'pcb.addText', {
        layer: 3,
        x: 100,
        y: 200,
        text: 'REF**',
        fontFamily: 'NotoSansMonoCJKsc-Regular',
        fontSize: 1.2,
        lineWidth: 0.15,
        alignMode: 1,
        rotation: 90,
        reverse: false,
        expansion: 0,
        mirror: false,
        locked: true,
      });
      expect(bridgeCall).toHaveBeenNthCalledWith(2, 'pcb.addSilkscreenLine', {
        layer: 3,
        startX: 0,
        startY: 0,
        endX: 10,
        endY: 0,
        lineWidth: 0.2,
      });
      expect(textResult).toEqual({ success: true, primitiveId: 'text-1' });
      expect(lineResult).toEqual({ success: true, primitiveId: 'line-1' });
    });

    it('extracts PCB helper primitive ids from primitiveId object responses', async () => {
      const textTool = registry.get('easyeda_pcb_add_text');
      const lineTool = registry.get('easyeda_pcb_add_silkscreen_line');
      bridgeCall.mockResolvedValueOnce({ primitiveId: 'text-primitive' }).mockResolvedValueOnce({
        result: 'line-result',
      });

      await expect(
        textTool?.handler(context, { layer: 3, x: 1, y: 2, text: 'T', confirmWrite: true }),
      ).resolves.toEqual({ success: true, primitiveId: 'text-primitive' });
      await expect(
        lineTool?.handler(context, {
          layer: 3,
          startX: 0,
          startY: 0,
          endX: 2,
          endY: 2,
          confirmWrite: true,
        }),
      ).resolves.toEqual({ success: true, primitiveId: 'line-result' });
    });

    it('reports non-Error bridge failures from PCB text helpers', async () => {
      const tool = registry.get('easyeda_pcb_add_text');
      bridgeCall.mockRejectedValue('font missing');

      const result = await tool?.handler(context, {
        layer: 3,
        x: 1,
        y: 2,
        text: 'BAD',
        confirmWrite: true,
      });

      // A dispatched create that threw is unknown and settled before release.
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(result?.error).toMatch(/^font missing COMMAND_GROUP_DANGLING: /);
    });

    it('does not report success when a PCB helper response has no primitive id', async () => {
      const textTool = registry.get('easyeda_pcb_add_text');
      const lineTool = registry.get('easyeda_pcb_add_silkscreen_line');
      bridgeCall.mockResolvedValueOnce({}).mockResolvedValueOnce(null);

      const text = await textTool?.handler(context, {
        layer: 3,
        x: 1,
        y: 2,
        text: 'NOID',
        confirmWrite: true,
      });
      // The unknown text create left a marker that refuses the next write before sending.
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
      resetPcbCommandGroupsForTests();
      const line = await lineTool?.handler(context, {
        layer: 3,
        startX: 0,
        startY: 0,
        endX: 1,
        endY: 1,
        confirmWrite: true,
      });

      expect(text).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(text?.error).toContain('returned no primitive id');
      expect(line).toMatchObject({ success: false, writeOutcome: 'unknown' });
    });

    it('reports Error bridge failures from PCB silkscreen helpers', async () => {
      const tool = registry.get('easyeda_pcb_add_silkscreen_line');
      bridgeCall.mockRejectedValue(new Error('no pcb tab'));

      const result = await tool?.handler(context, {
        layer: 3,
        startX: 0,
        startY: 0,
        endX: 1,
        endY: 1,
        confirmWrite: true,
      });

      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(result?.error).toMatch(/^no pcb tab COMMAND_GROUP_DANGLING: /);
    });
  });

  it('easyeda_pcb_delete_component should call bridge delete', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockResolvedValue({
      success: true,
      deletedCount: 2,
      deleted: ['comp-1', 'comp-2'],
      notFound: [],
    });

    const result = await tool?.handler(context, {
      primitiveIds: ['comp-1', 'comp-2'],
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.deleteComponent', {
      primitiveIds: ['comp-1', 'comp-2'],
    });
    expect(result).toEqual({
      success: true,
      deletedCount: 2,
      deleted: ['comp-1', 'comp-2'],
      notFound: [],
    });
  });

  it('easyeda_pcb_delete_component reports notFound ids instead of claiming success', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockResolvedValue({
      success: false,
      deletedCount: 1,
      deleted: ['comp-1'],
      notFound: ['bogus-id'],
    });

    const result = await tool?.handler(context, {
      primitiveIds: ['comp-1', 'bogus-id'],
      confirmWrite: true,
    });

    expect(result).toEqual({
      success: false,
      deletedCount: 1,
      deleted: ['comp-1'],
      notFound: ['bogus-id'],
    });
  });

  it('easyeda_pcb_delete_component does not trust a bridge success flag without every id deleted', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockResolvedValue({ success: true, deletedCount: 1, deleted: ['a'], notFound: [] });

    const result = await tool?.handler(context, { primitiveIds: ['a', 'b'], confirmWrite: true });

    expect(result).toMatchObject({ success: false, deleted: ['a'] });
  });

  it('easyeda_pcb_delete_component reports unproven deletions as failed, never notFound or success', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockResolvedValue({
      success: false,
      deletedCount: 1,
      deleted: ['comp-1'],
      notFound: [],
      failed: ['comp-2'],
    });

    const result = await tool?.handler(context, {
      primitiveIds: ['comp-1', 'comp-2'],
      confirmWrite: true,
    });

    expect(result).toMatchObject({
      success: false,
      deleted: ['comp-1'],
      notFound: [],
      failed: ['comp-2'],
    });
    expect(result?.error).toContain('outcome is unknown');
  });

  it('easyeda_pcb_delete_component should report bridge errors instead of throwing', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockRejectedValue(
      Object.assign(new Error('Bridge not connected'), { code: 'BRIDGE_NOT_CONNECTED' }),
    );

    const result = await tool?.handler(context, {
      primitiveIds: ['comp-1'],
      confirmWrite: true,
    });

    expect(result).toEqual({ success: false, error: 'Bridge not connected' });
    expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
  });

  it('easyeda_pcb_delete_component settles a dispatched delete that failed (review R7 #13)', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockRejectedValue(new Error('native delete threw'));

    const result = await tool?.handler(context, { primitiveIds: ['comp-1'], confirmWrite: true });

    expect(result).toMatchObject({ success: false, failed: ['comp-1'] });
    expect(result?.error).toContain('outcome is unknown');
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_delete_component settles a returned failed id before release (review R7 #13)', async () => {
    const tool = registry.get('easyeda_pcb_delete_component');
    bridgeCall.mockResolvedValue({
      success: false,
      deletedCount: 0,
      deleted: [],
      notFound: [],
      failed: ['comp-1'],
    });

    const result = await tool?.handler(context, { primitiveIds: ['comp-1'], confirmWrite: true });

    expect(result).toMatchObject({ success: false, failed: ['comp-1'] });
    expect(result?.error).toContain('COMMAND_GROUP_DANGLING');
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it.each([
    ['missing deleted/notFound lists', { success: true }],
    ['an unaccounted id', { success: true, deleted: [], notFound: [] }],
    ['a malformed failed list', { success: false, deleted: [], notFound: [], failed: 'comp-1' }],
  ])(
    'easyeda_pcb_delete_component treats %s as unresolved, never deleted or absent',
    async (_l, reply) => {
      const tool = registry.get('easyeda_pcb_delete_component');
      bridgeCall.mockResolvedValue(reply);

      const result = await tool?.handler(context, { primitiveIds: ['comp-1'], confirmWrite: true });

      expect(result).toMatchObject({ success: false, failed: ['comp-1'] });
      expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
    },
  );

  it('scopes PCB component reads to the current project UUID without writing in preview', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({
      total: 1,
      items: [{ primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false }],
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'preview',
      xMil: 15,
    });

    expect(context.bridge.call).toHaveBeenCalledWith('api.call', {
      path: 'DMT_Project.getCurrentProjectInfo',
      args: [],
    });
    expect(bridgeCall).toHaveBeenCalledWith('pcb.listComponents', {
      projectId: 'project-uuid-1',
    });
    expect(result).toMatchObject({ success: true, applied: false, mode: 'preview' });
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
  });

  it.each([{ result: null }, { result: {} }, { result: { uuid: '   ' } }])(
    'fails closed without a focused PCB UUID (%j)',
    async (response) => {
      const tool = registry.get('easyeda_pcb_modify_component');
      const call = vi.fn(async () => response);
      context.bridge.call = call as typeof context.bridge.call;

      // The implicit PCB pin cannot read a focused PCB: refused before admission or any write.
      await expect(
        tool?.handler(context, {
          primitiveId: 'comp-1',
          mode: 'apply',
          xMil: 15,
          confirmWrite: true,
        }),
      ).rejects.toMatchObject({ code: 'NO_FOCUSED_DOCUMENT', writeOutcome: 'not_attempted' });
      expect(call).toHaveBeenCalledTimes(1);
      expect(bridgeCall).not.toHaveBeenCalled();
    },
  );

  it('preserves scoped bridge refusal without attempting a write', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockRejectedValue(new Error('PCB project identity mismatch'));

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      xMil: 15,
      confirmWrite: true,
    });

    expect(result).toMatchObject({ success: false, applied: false });
    expect(result?.error).toContain('PCB project identity mismatch');
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
  });

  it('easyeda_pcb_modify_component rejects the legacy unrestricted property bag', () => {
    const tool = registry.get('easyeda_pcb_modify_component');

    expect(
      tool?.inputSchema.safeParse({
        primitiveId: 'comp-1',
        property: { x: 50, manufacturer: 'unsafe-side-channel' },
        mode: 'preview',
      }).success,
    ).toBe(false);
  });

  it('easyeda_pcb_modify_component rejects an empty transform request', () => {
    const tool = registry.get('easyeda_pcb_modify_component');

    expect(
      tool?.inputSchema.safeParse({
        primitiveId: 'comp-1',
        mode: 'preview',
      }).success,
    ).toBe(false);
  });

  it('easyeda_pcb_modify_component previews a typed top-to-bottom transform without mutation', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({
      total: 1,
      items: [
        {
          primitiveId: 'comp-1',
          designator: 'U1',
          x: 10,
          y: 20,
          rotation: -90,
          layer: 1,
          locked: false,
        },
      ],
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'preview',
      side: 'bottom',
      xMil: 15,
    });

    expect(bridgeCall).toHaveBeenCalledTimes(1);
    expect(bridgeCall).toHaveBeenCalledWith('pcb.listComponents', { projectId: 'project-uuid-1' });
    expect(bridgeCall).not.toHaveBeenCalledWith('pcb.modifyComponent', expect.anything());
    expect(result).toMatchObject({
      success: true,
      mode: 'preview',
      applied: false,
      no_op: false,
      mirror_supported: false,
      before: { side: 'top', layer: 1, xMil: 10, yMil: 20, rotationDeg: 270 },
      planned: { side: 'bottom', layer: 2, xMil: 15, yMil: 20, rotationDeg: 270 },
    });
    expect(tool?.outputSchema.safeParse(result).success).toBe(true);
  });

  it('easyeda_pcb_modify_component blocks apply without explicit confirmation', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({
      total: 1,
      items: [{ primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false }],
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
    });

    expect(bridgeCall).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: false, applied: false });
    expect(result?.error).toContain('confirmWrite=true');
  });

  it('easyeda_pcb_modify_component applies and read-back verifies a typed side transform', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = {
      primitiveId: 'comp-1',
      designator: 'U1',
      x: 10,
      y: 20,
      rotation: -90,
      layer: 1,
      locked: false,
    };
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        state = {
          ...state,
          ...params.property,
          rotation: params.property.rotation ?? state.rotation,
        };
        return { primitiveId: state.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      rotationDeg: -90,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.modifyComponent', {
      primitiveId: 'comp-1',
      property: { layer: 2, x: 15 },
    });
    expect(result).toMatchObject({
      success: true,
      mode: 'apply',
      applied: true,
      rolled_back: false,
      transaction_state: 'committed',
      after: { side: 'bottom', layer: 2, xMil: 15, yMil: 20, rotationDeg: 270 },
    });
    const transactionId = result?.transaction_id;
    expect(transactionId).toBeTruthy();
    expect(getGlobalTransactionManager().get(transactionId!).operations[0]?.target.type).toBe(
      'pcb-primitive',
    );
  });

  it('easyeda_pcb_modify_component applies and verifies a bottom-to-top transition', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = {
      primitiveId: 'comp-1',
      designator: 'U1',
      x: 10,
      y: 20,
      rotation: 270,
      layer: 2,
      locked: false,
    };
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        state = { ...state, ...params.property };
        return { primitiveId: state.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'top',
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledWith('pcb.modifyComponent', {
      primitiveId: 'comp-1',
      property: { layer: 1 },
    });
    expect(result).toMatchObject({
      success: true,
      applied: true,
      after: { side: 'top', layer: 1, xMil: 10, yMil: 20, rotationDeg: 270 },
      transaction_state: 'committed',
    });
  });

  it('easyeda_pcb_modify_component treats an already-matching transform as an idempotent no-op', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({
      total: 1,
      items: [{ primitiveId: 'comp-1', x: 10, y: 20, rotation: 270, layer: 2, locked: false }],
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      rotationDeg: -90,
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, applied: false, no_op: true });
  });

  it('easyeda_pcb_modify_component rejects an unsupported component layer before mutation', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({
      total: 1,
      items: [{ primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 12, locked: false }],
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: false, applied: false });
    expect(result?.error).toContain('complete supported transform state');
  });

  it('easyeda_pcb_modify_component fails closed when the component cannot be read back', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    bridgeCall.mockResolvedValue({ total: 0 });

    const result = await tool?.handler(context, {
      primitiveId: 'missing',
      mode: 'apply',
      side: 'bottom',
      confirmWrite: true,
    });

    expect(bridgeCall).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: false, applied: false });
    expect(result?.error).toContain('was not found');
  });

  it('easyeda_pcb_modify_component restores a partial write when the bridge throws after mutation', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = { primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false };
    let modifyCount = 0;
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        modifyCount += 1;
        state = { ...state, ...params.property };
        if (modifyCount === 1) throw new Error('connection lost after native write');
        return { primitiveId: state.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      confirmWrite: true,
    });

    expect(modifyCount).toBe(2);
    expect(state).toMatchObject({ layer: 1, x: 10, y: 20, rotation: 0, locked: false });
    expect(result).toMatchObject({
      success: false,
      applied: false,
      rolled_back: true,
      transaction_state: 'rolled-back',
      write_outcome: 'not_applied',
      restored: {
        side: 'top',
        layer: 1,
        xMil: 10,
        yMil: 20,
        rotationDeg: 0,
        locked: false,
      },
    });
    expect(result?.error).toContain('connection lost after native write');
    // A verified restore settles the possibly dispatched write: no marker.
    expect(getOpenGroup(FOCUSED_PCB)).toBeUndefined();
  });

  it('easyeda_pcb_modify_component retries rollback when automatic compensation cannot be verified', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = { primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false };
    let modifyCount = 0;
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        modifyCount += 1;
        if (modifyCount === 1) {
          state = { ...state, ...params.property };
          throw new Error('connection lost after native write');
        }
        if (modifyCount === 2) throw new Error('automatic compensation unavailable');
        state = { ...state, ...params.property };
        return { primitiveId: state.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      confirmWrite: true,
    });

    expect(modifyCount).toBe(3);
    expect(state).toMatchObject({ layer: 1, x: 10, y: 20, rotation: 0, locked: false });
    expect(result).toMatchObject({
      success: false,
      applied: false,
      rolled_back: true,
      transaction_state: 'rolled-back',
      restored: { side: 'top', layer: 1, xMil: 10, yMil: 20, rotationDeg: 0, locked: false },
    });
    expect(result?.error).toContain('connection lost after native write');
  });

  it('easyeda_pcb_modify_component reports fail-closed state when explicit rollback also fails', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = { primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false };
    let modifyCount = 0;
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        modifyCount += 1;
        if (modifyCount === 1) {
          state = { ...state, ...params.property };
          throw new Error('connection lost after native write');
        }
        throw new Error('rollback transport unavailable');
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      confirmWrite: true,
    });

    expect(modifyCount).toBe(3);
    expect(state).toMatchObject({ layer: 2, x: 15, y: 20, rotation: 0, locked: false });
    expect(result).toMatchObject({
      success: false,
      applied: false,
      rolled_back: false,
      transaction_state: 'failed',
      write_outcome: 'unknown',
    });
    expect(result?.error).toContain('connection lost after native write');
    expect(result?.error).toContain('rollback failed');
    // The unresolved rollback is settled before release (review R8 #9).
    expect(result?.error).toContain('COMMAND_GROUP_DANGLING');
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_modify_component never proves a timed-out transform not_applied', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    const state = { primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false };
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      confirmWrite: true,
    });

    // The read-back still shows the old state, but a timed-out write may land later.
    expect(result).toMatchObject({ success: false, applied: false, write_outcome: 'unknown' });
    expect(
      bridgeCall.mock.calls.filter(([method]: [string]) => method === 'pcb.modifyComponent'),
    ).toHaveLength(1);
    expect(getOpenGroup(FOCUSED_PCB)).toMatchObject({ owner: 'ungrouped-write' });
  });

  it('easyeda_pcb_modify_component rolls back when native success cannot be proven by read-back', async () => {
    const tool = registry.get('easyeda_pcb_modify_component');
    let state = { primitiveId: 'comp-1', x: 10, y: 20, rotation: 0, layer: 1, locked: false };
    let modifyCount = 0;
    bridgeCall.mockImplementation(async (method: string, params: any) => {
      if (method === 'pcb.listComponents') return { total: 1, items: [{ ...state }] };
      if (method === 'pcb.modifyComponent') {
        modifyCount += 1;
        if (modifyCount === 1) state = { ...state, x: params.property.x ?? state.x, layer: 1 };
        else state = { ...state, ...params.property };
        return { primitiveId: state.primitiveId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await tool?.handler(context, {
      primitiveId: 'comp-1',
      mode: 'apply',
      side: 'bottom',
      xMil: 15,
      confirmWrite: true,
    });

    expect(modifyCount).toBe(2);
    expect(state).toMatchObject({ layer: 1, x: 10, y: 20, rotation: 0, locked: false });
    expect(result).toMatchObject({
      success: false,
      applied: false,
      rolled_back: true,
      transaction_state: 'rolled-back',
      restored: { side: 'top', layer: 1, xMil: 10, yMil: 20, rotationDeg: 0, locked: false },
    });
    expect(result?.error).toContain('read-back');
  });
  describe('codex-r6 #1: legacy PCB writes take the shared writer admission', () => {
    beforeEach(() => {
      autoFocus = false;
    });
    const focusedPcb = { result: { documentType: 3, uuid: 'pcb-1' } };
    const instanceReply = {
      success: true,
      matchedCount: 1,
      attemptedCount: 1,
      rebuiltCount: 1,
      noCopperCount: 0,
      transactionCovered: false,
      planeZonesSupported: false,
      results: [{ pourId: 'pour-1', pouredId: 'poured-1', status: 'rebuilt', verified: true }],
    };
    const methods = () => bridgeCall.mock.calls.map(([method]: [string]) => method);

    function routeBridge(handlers: Record<string, () => unknown>) {
      bridgeCall.mockImplementation(async (method: string, params: { path?: string }) => {
        if (method === 'api.call' && params?.path === 'DMT_SelectControl.getCurrentDocumentInfo')
          return focusedPcb;
        if (method === 'system.getStatus') return { documentTargetGuard: true };
        const handler = handlers[method];
        if (!handler) throw new Error(`unexpected ${method}`);
        return handler();
      });
    }

    it('refuses the instance rebuild while another writer owns an internal group', async () => {
      recordBegin('pcb-1', 'g-internal', 'other writer', 'internal');
      routeBridge({ 'pcb.rebuildCopper': () => instanceReply });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { net: 'GND', confirmWrite: true });
      expect(methods()).toEqual(['api.call']);
      expect(result).toMatchObject({ success: false, attemptedCount: 0 });
      expect((result as { error?: string }).error).toContain('COMMAND_GROUP_BUSY');
    });

    it('admits the auto fallback separately: refused once an internal group appeared', async () => {
      routeBridge({
        'pcb.rebuildPours': () => {
          // Another writer opens its internal group while the class attempt is in flight.
          recordBegin('pcb-1', 'g-internal', 'other writer', 'internal');
          throw Object.assign(new Error('Missing native API: pour.rebuildCopperRegions.'), {
            code: 'NATIVE_API_UNAVAILABLE',
          });
        },
        'pcb.rebuildCopper': () => instanceReply,
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { pourIds: ['pour-1'], confirmWrite: true });
      expect(methods()).toEqual(['api.call', 'pcb.rebuildPours']);
      expect(result).toMatchObject({ success: false, strategy: 'instance' });
      expect((result as { error?: string }).error).toContain('COMMAND_GROUP_BUSY');
    });

    it('settles a timed-out instance rebuild with an ungrouped-write marker', async () => {
      routeBridge({
        'pcb.rebuildCopper': () => {
          throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
        },
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { net: 'GND', confirmWrite: true });
      expect((result as { error?: string }).error).toContain('write outcome is unknown');
      expect((result as { error?: string }).error).toContain('COMMAND_GROUP_DANGLING');
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('settles an attempted instance rebuild that returned an unverified failure (review R7 #13)', async () => {
      routeBridge({
        'pcb.rebuildCopper': () => ({
          success: false,
          matchedCount: 1,
          attemptedCount: 1,
          rebuiltCount: 0,
          noCopperCount: 0,
          transactionCovered: false,
          planeZonesSupported: false,
          results: [
            { pourId: 'pour-1', pouredId: null, status: 'error', verified: false, error: 'x' },
          ],
          error: 'One or more pours could not be rebuilt and verified.',
        }),
      });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { net: 'GND', confirmWrite: true });
      expect(result).toMatchObject({ success: false, attemptedCount: 1 });
      expect((result as { error?: string }).error).toContain('copper state is unknown');
      expect((result as { error?: string }).error).toContain('COMMAND_GROUP_DANGLING');
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it.each([
      ['a malformed reply', () => null],
      ['an unreadable attempt count', () => ({ success: true, results: [] })],
      [
        'fewer results than attempts',
        () => ({ ...instanceReply, attemptedCount: 2, matchedCount: 2 }),
      ],
    ])('settles %s from the instance rebuild', async (_label, reply) => {
      routeBridge({ 'pcb.rebuildCopper': reply });
      const result = await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { net: 'GND', confirmWrite: true });
      expect(result).toMatchObject({ success: false });
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('leaves no marker for a resolved rebuild: verified no-copper, or nothing attempted', async () => {
      const noCopper = {
        ...instanceReply,
        success: false,
        rebuiltCount: 0,
        noCopperCount: 1,
        results: [{ pourId: 'pour-1', pouredId: null, status: 'no-copper', verified: true }],
      };
      const nothing = { ...instanceReply, success: false, attemptedCount: 0, results: [] };
      for (const reply of [instanceReply, noCopper, nothing]) {
        routeBridge({ 'pcb.rebuildCopper': () => reply });
        await registry
          .get('easyeda_pcb_rebuild_copper')
          ?.handler(context, { net: 'GND', confirmWrite: true });
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      }
    });

    it('leaves no marker when the instance rebuild was refused before sending', async () => {
      routeBridge({
        'pcb.rebuildCopper': () => {
          throw Object.assign(new Error('Refusing: focused document changed'), {
            code: 'TARGET_DOCUMENT_MISMATCH',
          });
        },
      });
      await registry
        .get('easyeda_pcb_rebuild_copper')
        ?.handler(context, { net: 'GND', confirmWrite: true });
      expect(getOpenGroup('pcb-1')).toBeUndefined();
    });

    it('refuses a legacy track write on a named PCB held by an internal group', async () => {
      recordBegin('pcb-7', 'g-internal', 'other writer', 'internal');
      routeBridge({ 'pcb.addTrack': () => ({ primitiveIds: ['t-1'] }) });
      const response = await handleRegisteredToolCall(
        registry.get('easyeda_pcb_add_track')!,
        context,
        {
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
          ],
          layer: 1,
          width: 10,
          confirmWrite: true,
          expectedPcbUuid: 'pcb-7',
        },
        undefined,
      );
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain('COMMAND_GROUP_BUSY');
      expect(methods()).not.toContain('pcb.addTrack');
    });

    it('marks a timed-out legacy write on a named PCB dangling before release', async () => {
      routeBridge({
        'pcb.addTrack': () => {
          throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
        },
      });
      await handleRegisteredToolCall(
        registry.get('easyeda_pcb_add_track')!,
        context,
        {
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
          ],
          layer: 1,
          width: 10,
          confirmWrite: true,
          expectedPcbUuid: 'pcb-7',
        },
        undefined,
      );
      expect(getOpenGroup('pcb-7')).toMatchObject({ owner: 'ungrouped-write' });
    });
  });
});
