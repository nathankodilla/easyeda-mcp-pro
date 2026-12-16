import { describe, expect, it, vi } from 'vitest';
import { createCopperWriteLatch, type CopperWriteLatch } from '../src/copper-write-latch.js';
import { createPcbMutationOperations } from '../src/pcb-mutation-operations.js';
import { createPcbPourOperations } from '../src/pcb-pour-operations.js';

function bridgeError(code: string, message: string, suggestion: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, suggestion, data });
}

const readState = (obj: unknown, key: string): unknown => {
  const getter = (obj as Record<string, unknown> | null)?.[`getState_${key}`];
  return typeof getter === 'function' ? (getter as () => unknown).call(obj) : undefined;
};

interface PourState {
  id: string;
  net: string;
  layer: number;
  fillMethod: string;
  preserveSilos: boolean;
  name: string;
  priority: number;
  lineWidth: number;
  lock: boolean;
}

function pouredFake(id: string, pourId: string | undefined, layer: number, fillCount = 1) {
  const fills = Array.from({ length: fillCount }, (_, i) => ({
    id: `${id}-f${i}`,
    lineWidth: 0,
    fill: true,
    path: { getSource: () => ['R', i, 0, 10, 10, 0, 0] },
  }));
  return {
    getState_PrimitiveId: () => id,
    getState_PourPrimitiveId: () => pourId,
    getState_Layer: () => layer,
    getState_PourFills: () => fills,
  };
}

type FillMode = 'ids' | 'layer' | 'never' | 'other';

interface WorldOptions {
  rebuildByIds?: boolean;
  rebuildByLayer?: boolean;
  commandGroup?: boolean;
  fill?: FillMode;
  rollbackResult?: boolean;
  netOverride?: string;
  effectivePriority?: number;
  latch?: CopperWriteLatch;
  /** Production-like reader (dispatcher safeGetState swallows getter failures). */
  readState?: (obj: unknown, key: string) => unknown;
}

function makeWorld(options: WorldOptions = {}) {
  const pours = new Map<string, PourState>([
    [
      'p-old',
      {
        id: 'p-old',
        net: 'GND',
        layer: 1,
        fillMethod: 'solid',
        preserveSilos: false,
        name: 'old',
        priority: 0,
        lineWidth: 10,
        lock: false,
      },
    ],
  ]);
  let poured: Array<ReturnType<typeof pouredFake>> = [pouredFake('f-old', 'p-old', 1)];
  let snapshot: { pours: Map<string, PourState>; poured: typeof poured } | undefined;
  let seq = 0;
  const instanceRebuild = vi.fn();
  const fillMode = options.fill ?? 'ids';

  const pourObject = (state: PourState) => ({
    getState_PrimitiveId: () => state.id,
    getState_Net: () => options.netOverride ?? state.net,
    getState_Layer: () => state.layer,
    getState_PourFillMethod: () => state.fillMethod,
    getState_PreserveSilos: () => state.preserveSilos,
    getState_PourName: () => state.name,
    getState_PourPriority: () => state.priority,
    getState_LineWidth: () => state.lineWidth,
    getState_PrimitiveLock: () => state.lock,
    rebuildCopperRegion: instanceRebuild,
  });

  const addFill = (pourId: string, layer: number) => {
    poured = [...poured, pouredFake(`f-${pourId}`, pourId, layer)];
  };

  const pour: Record<string, unknown> = {
    create: vi.fn(
      async (net, layer, _polygon, fillMethod, preserveSilos, name, priority, width, lock) => {
        seq += 1;
        const state: PourState = {
          id: `p-new${seq}`,
          net: net as string,
          layer: layer as number,
          fillMethod: fillMethod as string,
          preserveSilos: preserveSilos as boolean,
          name: name as string,
          priority: options.effectivePriority ?? (priority as number | undefined) ?? 3,
          lineWidth: (width as number | undefined) ?? 10,
          lock: (lock as boolean | undefined) ?? false,
        };
        pours.set(state.id, state);
        return pourObject(state);
      },
    ),
    get: vi.fn(async (id: string) => {
      const state = pours.get(id);
      return state ? pourObject(state) : undefined;
    }),
    getAll: vi.fn(async () => [...pours.values()].map(pourObject)),
    getAllPrimitiveId: vi.fn(async (_net?: unknown, layer?: unknown) =>
      [...pours.values()].filter((p) => layer === undefined || p.layer === layer).map((p) => p.id),
    ),
    delete: vi.fn(async (ids: string[]) => {
      ids.forEach((id) => {
        pours.delete(id);
        poured = poured.filter((item) => item.getState_PourPrimitiveId() !== id);
      });
      return true;
    }),
  };
  // Native returns the rebuilt Poured records grouped by pour; pours without a rebuild
  // result are omitted (d.ts 0.4.33 PCB_PrimitivePour.rebuildCopperRegions).
  const pouredOf = (match: (pourId: string | undefined) => boolean) =>
    poured.filter((item) => match(item.getState_PourPrimitiveId()));
  if (options.rebuildByIds !== false) {
    pour.rebuildCopperRegions = vi.fn(async (ids: string[]) => {
      if (fillMode === 'ids') ids.forEach((id) => addFill(id, pours.get(id)!.layer));
      if (fillMode === 'other') {
        poured = [
          ...poured.filter((p) => p.getState_PrimitiveId() !== 'f-old'),
          pouredFake('f-old', 'p-old', 1, 2),
        ];
      }
      return fillMode === 'ids' ? pouredOf((id) => id !== undefined && ids.includes(id)) : [];
    });
  }
  if (options.rebuildByLayer) {
    pour.rebuildCopperRegionsByLayer = vi.fn(async (layer: number) => {
      if (fillMode === 'layer') {
        [...pours.values()]
          .filter(
            (p) => p.layer === layer && !poured.some((f) => f.getState_PourPrimitiveId() === p.id),
          )
          .forEach((p) => addFill(p.id, layer));
        return pouredOf((id) => id !== undefined && pours.get(id)?.layer === layer);
      }
      return [];
    });
  }
  const document: Record<string, unknown> = {};
  if (options.commandGroup !== false) {
    document.beginCommandGroup = vi.fn(async () => {
      snapshot = { pours: new Map(pours), poured: [...poured] };
      return { groupId: 'g1' };
    });
    document.commitCommandGroup = vi.fn(async () => true);
    document.rollbackCommandGroup = vi.fn(async () => {
      if (options.rollbackResult === false) return false;
      pours.clear();
      snapshot!.pours.forEach((value, key) => pours.set(key, value));
      poured = snapshot!.poured;
      return true;
    });
  }
  const classes: Record<string, unknown> = {
    PCB_PrimitivePour: pour,
    PCB_PrimitivePoured: { getAll: vi.fn(async () => poured) },
    PCB_MathPolygon: { createPolygon: vi.fn((source: unknown) => ({ source })) },
    PCB_Net: { getAllNetsName: vi.fn(async () => ['GND', 'VCC']) },
    PCB_Layer: {
      getAllLayers: vi.fn(async () => [
        { id: 1, type: 'SIGNAL', layerStatus: 1 },
        { id: 2, type: 'SIGNAL', layerStatus: 1 },
      ]),
    },
    PCB_Document: document,
  };
  const operations = createPcbPourOperations({
    callFirst: vi.fn(),
    readFirstPath: (<T>(paths: readonly string[]) => classes[paths[0]!] as T) as never,
    createBridgeError: bridgeError,
    readState: options.readState ?? readState,
    extractPrimitiveId: (value) => (readState(value, 'PrimitiveId') as string | undefined) ?? '',
    requireActivePcbContext: vi.fn(async () => undefined),
    isRecord: (v): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v),
    ...(options.latch ? { copperWriteLatch: options.latch } : {}),
  });
  return {
    operations,
    pour,
    document,
    pours,
    instanceRebuild,
    classes,
    getPoured: () => poured,
    setPoured: (next: unknown[]) => {
      poured = next as typeof poured;
    },
  };
}

const PARAMS = {
  netName: 'GND',
  layer: 1,
  rectangle: { x: 0, y: 1000, width: 500, height: 300 },
  fillMethod: 'solid',
  preserveSilos: false,
  pourName: 'GND top mcp-0123abcd',
};

type PourResult = Record<string, any>;

describe('pcb.addPour capability matrix', () => {
  it('rebuilds by id inside a command group and commits on attributed copper', async () => {
    const world = makeWorld();
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect(result.pourId).toBe('p-new1');
    expect(result.persisted).toBe(false);
    expect(result.capabilities).toEqual({
      rebuildByIds: true,
      rebuildByLayer: false,
      commandGroup: true,
    });
    expect(result.commandGroup).toEqual({
      mechanism: 'command-group',
      groupId: 'g1',
      state: 'committed',
    });
    expect(world.pour.rebuildCopperRegions).toHaveBeenCalledWith(['p-new1']);
    expect(world.instanceRebuild).not.toHaveBeenCalled();
    expect(result.fill).toEqual({ pouredIds: ['f-p-new1'], fillCount: 1 });
  });

  it('falls back to by-layer rebuild without a command group', async () => {
    const world = makeWorld({
      rebuildByIds: false,
      rebuildByLayer: true,
      commandGroup: false,
      fill: 'layer',
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect(result.commandGroup.mechanism).toBe('none');
    expect(result.rebuild).toEqual([
      {
        strategy: 'layer',
        returnedCount: 2,
        returnedPourIds: ['p-old', 'p-new1'],
        matched: true,
        evidence: 'matched',
        fillCount: 1,
      },
    ]);
  });

  it('tries by-id then by-layer when by-id produced no copper', async () => {
    const world = makeWorld({ rebuildByLayer: true, fill: 'layer' });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect(result.rebuild.map((a: { strategy: string }) => a.strategy)).toEqual(['ids', 'layer']);
  });

  it('refuses before any write when no rebuild API exists', async () => {
    const world = makeWorld({ rebuildByIds: false });
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'NATIVE_API_UNAVAILABLE',
    });
    expect(world.pour.create).not.toHaveBeenCalled();
  });

  it('commits an unfilled pour only with allowUnfilled', async () => {
    const world = makeWorld({ rebuildByIds: false });
    const result = (await world.operations.addPour({
      ...PARAMS,
      allowUnfilled: true,
    })) as PourResult;
    expect(result.outcome).toBe('created_unfilled');
    expect(result.commandGroup.state).toBe('committed');
    expect(world.pours.has('p-new1')).toBe(true);
  });
});

describe('pcb.addPour verification and rollback', () => {
  it('does not accept copper attributed to a different pour', async () => {
    const world = makeWorld({ fill: 'other' });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('rolled_back');
    expect(result.rollback).toBe('compensated');
    expect(result.collateralPourIds).toEqual(['p-old']);
    expect(world.document.rollbackCommandGroup).toHaveBeenCalledWith('g1');
    expect(world.pours.has('p-new1')).toBe(false);
  });

  it('compensates a no-copper pour by exact-id delete without a command group', async () => {
    const world = makeWorld({ commandGroup: false, fill: 'never' });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(world.pour.delete).toHaveBeenCalledWith(['p-new1']);
    expect(result.outcome).toBe('rolled_back');
    expect(result.rollbackReadBack).toEqual({
      pourAbsent: true,
      baselineIntact: true,
      layerCopperMatchesBaseline: true,
      copperMatchesBaseline: true,
      sourceCopperAbsent: true,
    });
  });

  it('reports a partial rollback and latches when rollbackCommandGroup returns false', async () => {
    const world = makeWorld({ fill: 'never', rollbackResult: false });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(world.pour.delete).toHaveBeenCalledWith(['p-new1']);
    expect(result.commandGroup.state).toBe('dangling');
    expect(result.rollback).toBe('partial');
    expect(result.outcome).toBe('unknown');
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
  });

  it('uses delete compensation inside an external group and never begins or commits', async () => {
    const world = makeWorld({ fill: 'never' });
    const result = (await world.operations.addPour({
      ...PARAMS,
      commandGroup: 'external',
    })) as PourResult;
    expect(world.document.beginCommandGroup).not.toHaveBeenCalled();
    expect(world.document.commitCommandGroup).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).toHaveBeenCalledWith(['p-new1']);
    expect(result.commandGroup).toEqual({ mechanism: 'external-group', state: 'external' });
    expect(result.outcome).toBe('rolled_back');
  });

  it('rolls back when the read-back net differs', async () => {
    const world = makeWorld({ netOverride: 'VCC' });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('rolled_back');
    expect(result.errors.join(' ')).toContain('net read back');
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
  });

  it('warns on requested-vs-effective priority', async () => {
    const exact = (await makeWorld().operations.addPour({ ...PARAMS, priority: 1 })) as PourResult;
    expect(exact.warnings).toEqual([]);
    const world = makeWorld({ effectivePriority: 7 });
    const result = (await world.operations.addPour({ ...PARAMS, priority: 1 })) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect(result.warnings).toEqual(['priority: requested 1, effective 7.']);
  });

  it('refuses unknown nets and invalid polygons before writing', async () => {
    const world = makeWorld();
    await expect(world.operations.addPour({ ...PARAMS, netName: 'NOPE' })).rejects.toMatchObject({
      code: 'NET_NOT_FOUND',
    });
    const bowtie = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ];
    const { rectangle: _r, ...rest } = PARAMS;
    await expect(world.operations.addPour({ ...rest, points: bowtie })).rejects.toMatchObject({
      code: 'GEOMETRY_INVALID',
    });
    expect(world.pour.create).not.toHaveBeenCalled();
  });

  it('builds a closed L polyline for polygon input', async () => {
    const world = makeWorld();
    const { rectangle: _r, ...rest } = PARAMS;
    const points = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 50, y: 80 },
    ];
    const result = (await world.operations.addPour({ ...rest, points })) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect((world.pour.create as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toEqual({
      source: [0, 0, 'L', 100, 0, 50, 80, 0, 0],
    });
  });
});

describe('pcb.addPour latches', () => {
  it('refuses a concurrent write while one is in progress, then latches an unverified end', async () => {
    const world = makeWorld();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (world.pour.getAllPrimitiveId as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async () => ['p-old'])
      .mockImplementationOnce(async () => {
        await gate;
        throw new Error('canvas busy');
      })
      .mockImplementation(async () => {
        throw new Error('canvas busy');
      });
    const first = world.operations.addPour(PARAMS);
    await vi.waitFor(() => expect(world.pour.create).toHaveBeenCalled());
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({ code: 'POUR_BUSY' });
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({
      code: 'POUR_BUSY',
    });
    release();
    const result = (await first) as PourResult;
    expect(result.outcome).toBe('unknown');
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
  });
});

describe('pcb.rebuildPours', () => {
  it('attributes fills per pour by PourPrimitiveId', async () => {
    const world = makeWorld();
    world.pours.set('p-2', {
      id: 'p-2',
      net: 'VCC',
      layer: 1,
      fillMethod: 'solid',
      preserveSilos: false,
      name: 'two',
      priority: 1,
      lineWidth: 10,
      lock: false,
    });
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old', 'p-2'],
    })) as PourResult;
    expect(result.complete).toBe(true);
    expect(result.results).toEqual([
      {
        pourId: 'p-old',
        status: 'rebuilt',
        pouredIds: ['f-old', 'f-p-old'],
        fillCount: 2,
        changed: true,
      },
      { pourId: 'p-2', status: 'rebuilt', pouredIds: ['f-p-2'], fillCount: 1, changed: true },
    ]);
    expect(result).toMatchObject({
      returnedPourIds: ['p-old', 'p-2'],
      unverifiedPourIds: [],
      allTargetsVerified: true,
    });
  });

  it('refuses unknown pour ids and a missing layer API', async () => {
    const world = makeWorld();
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['missing'] }),
    ).rejects.toMatchObject({ code: 'POUR_NOT_FOUND' });
    await expect(
      world.operations.rebuildPours({ strategy: 'layer', layer: 1 }),
    ).rejects.toMatchObject({
      code: 'NATIVE_API_UNAVAILABLE',
    });
  });
});

describe('shared copper-write latch (F1)', () => {
  const legacyOperations = (latch: CopperWriteLatch) =>
    createPcbMutationOperations({
      callFirst: vi.fn(),
      readFirstPath: (() => undefined) as never,
      requireActivePcbContext: vi.fn(async () => undefined),
      deletePrimitives: vi.fn(),
      copperWriteLatch: latch,
    });

  it('refuses pcb.rebuildPours and pcb.addPour after an unverified legacy rebuild', async () => {
    const latch = createCopperWriteLatch();
    latch.requiresReconciliation = true; // what a timed-out legacy rebuildCopper leaves
    const world = makeWorld({ latch });
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    expect(world.pour.create).not.toHaveBeenCalled();
  });

  it('refuses pcb.rebuildPours while a legacy rebuild is running', async () => {
    const latch = createCopperWriteLatch();
    latch.inProgress = true;
    const world = makeWorld({ latch });
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({ code: 'POUR_BUSY' });
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
  });

  it('blocks the legacy rebuild while a class rebuild runs and after it ends unverified', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    const legacy = legacyOperations(latch);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async () => {
        await gate;
        throw new Error('native timeout');
      },
    );
    const running = world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] });
    await vi.waitFor(() => expect(world.pour.rebuildCopperRegions).toHaveBeenCalled());
    await expect(legacy.rebuildCopper({})).rejects.toThrow('already in progress');
    release();
    const result = (await running) as PourResult;
    expect(result.nativeStatus).toBe('error');
    expect(latch).toEqual({ inProgress: false, requiresReconciliation: true });
    await expect(legacy.rebuildCopper({})).rejects.toThrow('ended without complete verification');
  });

  it('latches on unreadable read-back and on a non-array native return', async () => {
    const unreadable = makeWorld();
    const poured = unreadable.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> };
    poured.getAll.mockImplementationOnce(async () => unreadable.getPoured());
    poured.getAll.mockImplementationOnce(async () => {
      throw new Error('poured busy');
    });
    const first = (await unreadable.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(first.complete).toBe(false);
    await expect(
      unreadable.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });

    const nonArray = makeWorld({ fill: 'never' });
    (nonArray.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      undefined,
    );
    const second = (await nonArray.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(second).toMatchObject({ nativeStatus: 'non-array', nativeReturnedCount: null });
    expect(second.results[0].status).toBe('error');
    await expect(nonArray.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
  });

  it('releases the latch after an accepted native rebuild with readable post-state', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    await world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] });
    expect(latch).toEqual({ inProgress: false, requiresReconciliation: false });
  });
});

describe('pcb.rebuildPours native failure evidence (F2)', () => {
  it('reports existing copper as error, not rebuilt, when the native rebuild throws', async () => {
    const world = makeWorld();
    (world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('native failed'),
    );
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(result).toMatchObject({
      complete: true,
      nativeStatus: 'error',
      error: 'native failed',
      copperChanged: false,
      collateralPourIds: [],
    });
    expect(result.results).toEqual([
      { pourId: 'p-old', status: 'error', pouredIds: ['f-old'], fillCount: 1, changed: false },
    ]);
  });
});

describe('pcb.addPour attribution by pourName nonce (F6)', () => {
  function createWithoutId(world: ReturnType<typeof makeWorld>, renameTo?: string) {
    const create = world.pour.create as ReturnType<typeof vi.fn>;
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async (...args: unknown[]) => {
      const created = (await original(...args)) as { getState_PrimitiveId: () => string };
      const state = world.pours.get(created.getState_PrimitiveId())!;
      if (renameTo !== undefined) state.name = renameTo;
      return undefined;
    });
  }

  it('never deletes or rolls back an adopted pour whose pourName does not read back', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    createWithoutId(world, 'someone else');
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.pourId).toBeUndefined();
    expect(result.errors.join(' ')).toContain('cannot be attributed');
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    expect(result.commandGroup.state).toBe('committed');
    expect(world.pours.has('p-new1')).toBe(true);
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('adopts the single new pour when its pourName nonce reads back exactly', async () => {
    const world = makeWorld();
    createWithoutId(world);
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('created_filled');
    expect(result.pourId).toBe('p-new1');
  });
});

describe('pcb.addPour / pcb.rebuildPours target continuity and timeouts (r3)', () => {
  const PINNED = { ...PARAMS, expectedPcbUuid: 'pcb-A', expectedProjectUuid: 'prj-1' };
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });

  function addFocus(classes: Record<string, unknown>) {
    const focus = { pcb: 'pcb-A' };
    classes.DMT_Project = { getCurrentProjectInfo: async () => ({ uuid: 'prj-1' }) };
    classes.DMT_SelectControl = {
      getCurrentDocumentInfo: async () => ({
        uuid: focus.pcb,
        parentProjectUuid: 'prj-1',
        documentType: 3,
      }),
    };
    return focus;
  }

  it('refuses before any write when focus switches during preflight reads', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    const focus = addFocus(world.classes);
    (
      world.classes.PCB_Net as { getAllNetsName: ReturnType<typeof vi.fn> }
    ).getAllNetsName.mockImplementationOnce(async () => {
      focus.pcb = 'pcb-B';
      return ['GND'];
    });
    await expect(world.operations.addPour(PINNED)).rejects.toMatchObject({
      code: 'TARGET_DOCUMENT_MISMATCH',
    });
    expect(world.document.beginCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.create).not.toHaveBeenCalled();
    expect(latch.requiresReconciliation).toBe(false);
  });

  it('stops after create on a focus switch: no rebuild, commit, rollback or delete', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    const focus = addFocus(world.classes);
    const create = world.pour.create as ReturnType<typeof vi.fn>;
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async (...args: unknown[]) => {
      const created = await original(...args);
      focus.pcb = 'pcb-B';
      return created;
    });
    const result = (await world.operations.addPour(PINNED)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commandGroup.state).toBe('dangling');
    expect(result.errors.join(' ')).toContain('focused PCB changed');
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    expect(world.document.commitCommandGroup).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('keeps a pinned pour create working while focus holds', async () => {
    const world = makeWorld();
    addFocus(world.classes);
    const result = (await world.operations.addPour(PINNED)) as PourResult;
    expect(result.outcome).toBe('created_filled');
  });

  it('keeps a create timeout unknown with unchanged inventory and no rollback', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    (world.pour.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commandGroup.state).toBe('dangling');
    expect(result.errors.join(' ')).toContain('timed out');
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.getAllPrimitiveId).toHaveBeenCalledTimes(2);
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('does not fall back to a layer rebuild or roll back after a timed-out id rebuild', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, rebuildByLayer: true, fill: 'layer' });
    (world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.rebuild).toEqual([
      expect.objectContaining({ strategy: 'ids', timedOut: true, fillCount: 0 }),
    ]);
    expect(world.pour.rebuildCopperRegionsByLayer).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('reports partial, not compensated, when a baseline pour disappeared during rollback', async () => {
    const world = makeWorld({ commandGroup: false, fill: 'never' });
    const remove = world.pour.delete as ReturnType<typeof vi.fn>;
    const original = remove.getMockImplementation()!;
    remove.mockImplementationOnce(async (ids: string[]) => original([...ids, 'p-old']));
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.rollbackReadBack).toMatchObject({ pourAbsent: true, baselineIntact: false });
    expect(result.rollback).toBe('partial');
    expect(result.outcome).toBe('unknown');
  });

  it('classifies a class-level rebuild timeout and keeps the latch', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    (world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(timeout());
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(result).toMatchObject({ nativeStatus: 'timeout', complete: true });
    expect(result.results[0].status).toBe('unverified');
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('does not read back or release the latch when focus switches during a class rebuild', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    const focus = addFocus(world.classes);
    (world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async () => {
        focus.pcb = 'pcb-B';
        return [];
      },
    );
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
      expectedPcbUuid: 'pcb-A',
    })) as PourResult;
    expect(result).toMatchObject({ complete: false, focusChanged: true });
    expect(latch.requiresReconciliation).toBe(true);
  });
});

describe('pcb.addPour group-close timeouts, ownership and evidence (review r3)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });

  it('#6: a timed-out commit is unknown with a dangling group, never created_filled', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    (world.document.commitCommandGroup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      timeout(),
    );
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commitTimedOut).toBe(true);
    expect(result.uncommittedOutcome).toBe('created_filled');
    expect(result.commandGroup).toMatchObject({ state: 'dangling', closeTimedOut: 'commit' });
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('#6: a timed-out rollback makes no delete and one diagnostic pour-id read', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    (world.document.rollbackCommandGroup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      timeout(),
    );
    const idReads = () => (world.pour.getAllPrimitiveId as ReturnType<typeof vi.fn>).mock.calls;
    const pouredReads = () =>
      (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> }).getAll.mock.calls;
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commandGroup).toMatchObject({ state: 'dangling', closeTimedOut: 'rollback' });
    expect(world.pour.delete).not.toHaveBeenCalled();
    // baseline + post-create, then exactly one diagnostic read; no Poured read after rollback.
    expect(idReads()).toHaveLength(3);
    expect(pouredReads()).toHaveLength(2);
    expect(result.rollbackReadBack).toMatchObject({ layerCopperMatchesBaseline: null });
    expect(result.rollback).not.toBe('compensated');
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('#3: never deletes a returned baseline id when the post-create inventory is unreadable', async () => {
    const world = makeWorld({ commandGroup: false });
    const create = world.pour.create as ReturnType<typeof vi.fn>;
    create.mockImplementationOnce(async () => ({ getState_PrimitiveId: () => 'p-old' }));
    const ids = world.pour.getAllPrimitiveId as ReturnType<typeof vi.fn>;
    const original = ids.getMockImplementation()!;
    ids.mockImplementationOnce(original).mockImplementationOnce(async () => {
      throw new Error('unreadable');
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(world.pours.has('p-old')).toBe(true);
    // Nothing was deleted; the later full read-back proves the baseline is unchanged.
    expect(result.rollbackReadBack).toMatchObject({ baselineIntact: true });
  });

  it('#3: deletes a fresh returned id only after its pourName nonce proves ownership', async () => {
    for (const renamed of [false, true]) {
      const world = makeWorld({ commandGroup: false });
      const create = world.pour.create as ReturnType<typeof vi.fn>;
      const createImpl = create.getMockImplementation()!;
      create.mockImplementationOnce(async (...args: unknown[]) => {
        const created = (await createImpl(...args)) as { getState_PrimitiveId: () => string };
        if (renamed) world.pours.get(created.getState_PrimitiveId())!.name = 'someone else';
        return created;
      });
      const ids = world.pour.getAllPrimitiveId as ReturnType<typeof vi.fn>;
      const original = ids.getMockImplementation()!;
      ids.mockImplementationOnce(original).mockImplementationOnce(async () => undefined);
      const result = (await world.operations.addPour(PARAMS)) as PourResult;
      if (renamed) expect(world.pour.delete).not.toHaveBeenCalled();
      else expect(world.pour.delete).toHaveBeenCalledWith(['p-new1']);
      expect(world.pours.has('p-old')).toBe(true);
      expect(result.outcome).toBe(renamed ? 'unknown' : 'rolled_back');
    }
  });

  it('#15: no new pour id with a vanished baseline id is unknown, not not_created', async () => {
    const world = makeWorld();
    const create = world.pour.create as ReturnType<typeof vi.fn>;
    create.mockImplementationOnce(async () => {
      world.pours.delete('p-old');
      throw new Error('create rejected');
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.errors.join(' ')).toContain('p-old');
  });

  it('#15: no new pour id with an unchanged inventory is still not_created', async () => {
    const world = makeWorld();
    (world.pour.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('rejected'));
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('not_created');
  });

  function setFills(world: ReturnType<typeof makeWorld>, fills: unknown[]) {
    const rebuild = world.pour.rebuildCopperRegions as ReturnType<typeof vi.fn>;
    const getAll = (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> })
      .getAll;
    rebuild.mockImplementationOnce(async (ids: string[]) => {
      const [id] = ids;
      const base = getAll.getMockImplementation()!;
      const before = (await base()) as unknown[];
      getAll.mockImplementation(async () => [
        ...before,
        {
          getState_PrimitiveId: () => `f-${id}`,
          getState_PourPrimitiveId: () => id,
          getState_Layer: () => 1,
          getState_PourFills: () => fills,
        },
      ]);
      return [];
    });
  }

  it('#9: unfilled geometry is never counted as copper', async () => {
    const world = makeWorld();
    setFills(world, [
      { id: 'x', lineWidth: 0, fill: false, path: { getSource: () => ['R', 0, 0, 10, 10, 0, 0] } },
    ]);
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).not.toBe('created_filled');
    expect(result.fill).toEqual({ pouredIds: ['f-p-new1'], fillCount: 0 });
  });

  it('#9: a malformed fill entry makes the evidence unreadable, not silently dropped', async () => {
    const world = makeWorld();
    const good = {
      id: 'a',
      lineWidth: 0,
      fill: true,
      path: { getSource: () => ['R', 0, 0, 1, 1, 0, 0] },
    };
    setFills(world, [good, { id: 'b', lineWidth: 0, path: good.path }]);
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).not.toBe('created_filled');
    expect(result.rebuild[0]).toMatchObject({ readBack: 'unreadable' });
  });
});

describe('pcb.addPour / pcb.rebuildPours timeouts and rebuild attribution (review r4)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const pouredGetAll = (world: ReturnType<typeof makeWorld>) =>
    (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> }).getAll;

  it('#7: a timed-out compensating delete is unknown, keeps the latch, one diagnostic read', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, commandGroup: false, fill: 'never' });
    const remove = mocked(world.pour.delete);
    const original = remove.getMockImplementation()!;
    // The delete removes the pour but its reply times out: never proof of compensation.
    remove.mockImplementationOnce(async (ids: string[]) => {
      await original(ids);
      throw timeout();
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.rollback).not.toBe('compensated');
    expect(result).toMatchObject({ timedOut: true, nativeStatus: 'timeout' });
    expect(result.timedOutStages).toContain('delete');
    // baseline + post-create + one diagnostic read; no Poured read after the delete.
    expect(mocked(world.pour.getAllPrimitiveId).mock.calls).toHaveLength(3);
    expect(pouredGetAll(world).mock.calls).toHaveLength(2);
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('#8: a timed-out Pour.get verification never rebuilds, rolls back or deletes', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    mocked(world.pour.get).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commandGroup.state).toBe('dangling');
    expect(result.timedOutStages).toEqual(['verify']);
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.document.commitCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).not.toHaveBeenCalled();
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('#8: a timed-out Poured read-back stops before any fallback rebuild or rollback', async () => {
    const world = makeWorld({ rebuildByLayer: true, fill: 'layer' });
    const getAll = pouredGetAll(world);
    getAll.mockImplementationOnce(async () => world.getPoured()).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.rebuild).toEqual([
      expect.objectContaining({ strategy: 'ids', readBack: 'timeout', timedOut: true }),
    ]);
    expect(result.timedOutStages).toEqual(['readback']);
    expect(world.pour.rebuildCopperRegionsByLayer).not.toHaveBeenCalled();
    expect(world.document.rollbackCommandGroup).not.toHaveBeenCalled();
    expect(world.pour.delete).not.toHaveBeenCalled();
  });

  it('#8: a timed-out ownership read after an unreadable inventory makes no rollback', async () => {
    const world = makeWorld({ commandGroup: false });
    const ids = mocked(world.pour.getAllPrimitiveId);
    ids.mockImplementationOnce(ids.getMockImplementation()!).mockImplementationOnce(async () => {
      throw new Error('unreadable');
    });
    mocked(world.pour.get).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.timedOutStages).toEqual(['verify']);
    expect(world.pour.delete).not.toHaveBeenCalled();
  });

  it('#11: a create timeout is reported as a structured timeout', async () => {
    const world = makeWorld();
    mocked(world.pour.create).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result).toMatchObject({
      outcome: 'unknown',
      timedOut: true,
      nativeStatus: 'timeout',
      timedOutStages: ['create'],
    });
  });

  it('#10: copper that native rebuild did not return for the new pour is never created_filled', async () => {
    const world = makeWorld();
    const rebuild = mocked(world.pour.rebuildCopperRegions);
    const original = rebuild.getMockImplementation()!;
    rebuild.mockImplementationOnce(async (ids: string[]) => {
      await original(ids);
      return [];
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).not.toBe('created_filled');
    expect(result.rebuild[0]).toMatchObject({ returnedPourIds: [], matched: false });
  });

  it('#10: an omitted target with existing copper is unverified, not rebuilt', async () => {
    const world = makeWorld({ fill: 'never' });
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(result.results).toEqual([
      expect.objectContaining({ pourId: 'p-old', status: 'unverified', reason: 'omitted' }),
    ]);
    expect(result).toMatchObject({
      returnedPourIds: [],
      unverifiedPourIds: ['p-old'],
      allTargetsVerified: false,
    });
  });

  it('#10: an inner-layer target of rebuildCopperRegions is refused before any write', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch });
    world.pours.set('p-in', { ...world.pours.get('p-old')!, id: 'p-in', layer: 15 });
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old', 'p-in'] }),
    ).rejects.toMatchObject({
      code: 'POUR_LAYER_STRATEGY_REQUIRED',
      data: { innerPourIds: ['p-in'], requiredStrategy: 'layer' },
    });
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    expect(latch).toEqual({ inProgress: false, requiresReconciliation: false });
  });

  it('#10: a returned record the post-state does not attribute is unverified', async () => {
    const world = makeWorld({ fill: 'never' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-ghost', 'p-old', 1),
    ]);
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(result.results[0]).toMatchObject({
      status: 'unverified',
      reason: 'post-state-mismatch',
    });
  });

  it('#11: a class rebuild timeout carries a top-level timedOut flag', async () => {
    const world = makeWorld();
    mocked(world.pour.rebuildCopperRegions).mockRejectedValueOnce(timeout());
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old'],
    })) as PourResult;
    expect(result).toMatchObject({ nativeStatus: 'timeout', timedOut: true });
    expect(result.results[0]).toMatchObject({ status: 'unverified', reason: 'timeout' });
  });
});

describe('returned Poured evidence and the reconciliation latch (review r5 #12)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const pouredGetAll = (world: ReturnType<typeof makeWorld>) =>
    (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> }).getAll;
  const emptyPoured = (id: string, pourId: string, layer = 1) => ({
    getState_PrimitiveId: () => id,
    getState_PourPrimitiveId: () => pourId,
    getState_Layer: () => layer,
    getState_PourFills: () => [],
  });
  const rebuildOld = async (world: ReturnType<typeof makeWorld>) =>
    (await world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] })) as PourResult;

  it('an existing-id return with empty PourFills over unchanged old copper is unverified', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([emptyPoured('f-old', 'p-old')]);
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({ status: 'unverified', reason: 'returned-unfilled' });
    expect(result).toMatchObject({ allTargetsVerified: false, unverifiedPourIds: ['p-old'] });
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('a return identical to unchanged old copper is unchanged, not rebuilt, and releases the latch', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-old', 'p-old', 1),
    ]);
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({ status: 'unchanged', reason: 'unchanged-copper' });
    expect(result).toMatchObject({
      nativeStatus: 'ok',
      complete: true,
      allTargetsVerified: false,
      unverifiedPourIds: ['p-old'],
      unchangedPourIds: ['p-old'],
    });
    expect(latch.requiresReconciliation).toBe(false);
  });

  it('an unchanged return keeps the latch when another target is omitted', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    world.pours.set('p-2', { ...world.pours.get('p-old')!, id: 'p-2' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-old', 'p-old', 1),
    ]);
    const result = (await world.operations.rebuildPours({
      strategy: 'ids',
      pourIds: ['p-old', 'p-2'],
    })) as PourResult;
    expect(result.results.map((item: { status: string }) => item.status)).toEqual([
      'unchanged',
      'unverified',
    ]);
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('an unchanged return keeps the latch when the post-state read times out', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-old', 'p-old', 1),
    ]);
    pouredGetAll(world)
      .mockImplementationOnce(async () => world.getPoured())
      .mockRejectedValueOnce(timeout());
    const result = await rebuildOld(world);
    expect(result).toMatchObject({ complete: false, readBackTimedOut: true });
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('refuses strategy ids before any write when pour layers are unreadable or time out', async () => {
    const slow = makeWorld();
    mocked(slow.pour.getAll).mockRejectedValueOnce(timeout());
    await expect(rebuildOld(slow)).rejects.toMatchObject({
      code: 'PREFLIGHT_UNAVAILABLE',
      data: { timedOut: true },
    });
    expect(slow.pour.rebuildCopperRegions).not.toHaveBeenCalled();
    const dup = makeWorld();
    const getAll = mocked(dup.pour.getAll);
    const original = getAll.getMockImplementation()!;
    getAll.mockImplementationOnce(async () => {
      const all = (await original()) as unknown[];
      return [...all, ...all];
    });
    await expect(rebuildOld(dup)).rejects.toMatchObject({ code: 'PREFLIGHT_UNAVAILABLE' });
    const noLayer = makeWorld();
    mocked(noLayer.pour.getAll).mockResolvedValueOnce([{ getState_PrimitiveId: () => 'p-old' }]);
    await expect(rebuildOld(noLayer)).rejects.toMatchObject({
      code: 'PREFLIGHT_UNAVAILABLE',
      data: { unreadablePourIds: ['p-old'] },
    });
    expect(noLayer.pour.rebuildCopperRegions).not.toHaveBeenCalled();
  });

  it('a returned record whose geometry differs from the post-state is unverified', async () => {
    const world = makeWorld({ fill: 'never' });
    // Same Poured id and owner, but two fills returned while one reads back.
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-old', 'p-old', 1, 2),
    ]);
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({
      status: 'unverified',
      reason: 'post-state-mismatch',
    });
  });

  it('a returned record on another layer than the post-state is unverified', async () => {
    const world = makeWorld({ fill: 'never' });
    mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
      pouredFake('f-old', 'p-old', 2),
    ]);
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({ reason: 'wrong-layer' });
  });

  it('an omitted target keeps the latch held', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({ status: 'unverified', reason: 'omitted' });
    expect(latch.requiresReconciliation).toBe(true);
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
  });

  it('duplicate Poured ids in the return are unreadable evidence', async () => {
    const world = makeWorld();
    const rebuild = mocked(world.pour.rebuildCopperRegions);
    const original = rebuild.getMockImplementation()!;
    rebuild.mockImplementationOnce(async (ids: string[]) => {
      const returned = (await original(ids)) as unknown[];
      return [...returned, ...returned];
    });
    const result = await rebuildOld(world);
    expect(result.results[0]).toMatchObject({ reason: 'returned-unreadable' });
    expect(result.returnedPourIds).toBeNull();
  });

  it('addPour: an empty returned record for the new pour never proves copper', async () => {
    const world = makeWorld();
    const rebuild = mocked(world.pour.rebuildCopperRegions);
    const original = rebuild.getMockImplementation()!;
    rebuild.mockImplementationOnce(async (ids: string[]) => {
      await original(ids);
      return [emptyPoured('f-p-new1', 'p-new1')];
    });
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).not.toBe('created_filled');
    expect(result.rebuild[0]).toMatchObject({ matched: false, evidence: 'unfilled' });
  });

  it('allowUnfilled: unreadable copper after the rebuild is unknown, not created_unfilled', async () => {
    const latch = createCopperWriteLatch();
    const world = makeWorld({ latch, fill: 'never' });
    const getAll = pouredGetAll(world);
    getAll
      .mockImplementationOnce(async () => world.getPoured())
      .mockImplementationOnce(async () => {
        throw new Error('poured busy');
      });
    const result = (await world.operations.addPour({
      ...PARAMS,
      allowUnfilled: true,
    })) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.rebuild[0]).toMatchObject({ readBack: 'unreadable' });
    expect(world.pours.has('p-new1')).toBe(true);
    expect(latch.requiresReconciliation).toBe(true);
  });

  it('allowUnfilled without a rebuild API reads copper once; unreadable is unknown', async () => {
    const world = makeWorld({ rebuildByIds: false });
    const getAll = pouredGetAll(world);
    getAll
      .mockImplementationOnce(async () => world.getPoured())
      .mockImplementationOnce(async () => {
        throw new Error('poured busy');
      });
    const result = (await world.operations.addPour({
      ...PARAMS,
      allowUnfilled: true,
    })) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(getAll.mock.calls).toHaveLength(2);
  });

  it('allowUnfilled: a timed-out copper read stops with a dangling group, no commit', async () => {
    const world = makeWorld({ rebuildByIds: false });
    const getAll = pouredGetAll(world);
    getAll.mockImplementationOnce(async () => world.getPoured()).mockRejectedValueOnce(timeout());
    const result = (await world.operations.addPour({
      ...PARAMS,
      allowUnfilled: true,
    })) as PourResult;
    expect(result).toMatchObject({ outcome: 'unknown', timedOutStages: ['readback'] });
    expect(result.commandGroup.state).toBe('dangling');
    expect(world.document.commitCommandGroup).not.toHaveBeenCalled();
  });

  it('allowUnfilled: copper present but not proven by the return is unknown', async () => {
    const world = makeWorld();
    const rebuild = mocked(world.pour.rebuildCopperRegions);
    const original = rebuild.getMockImplementation()!;
    rebuild.mockImplementationOnce(async (ids: string[]) => {
      await original(ids);
      return [];
    });
    const result = (await world.operations.addPour({
      ...PARAMS,
      allowUnfilled: true,
    })) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(result.commandGroup.state).toBe('committed');
  });
});

describe('pour inventories and read-back identity (review r5 pattern sweep)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

  it('refuses before any write on duplicate or blank pour ids', async () => {
    for (const ids of [
      ['p-old', 'p-old'],
      ['p-old', ' '],
    ]) {
      const world = makeWorld();
      mocked(world.pour.getAllPrimitiveId).mockResolvedValueOnce(ids);
      await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
        code: 'INVENTORY_UNREADABLE',
      });
      expect(world.pour.create).not.toHaveBeenCalled();
    }
  });

  it('refuses before any write on duplicate Poured ids', async () => {
    const world = makeWorld();
    const getAll = (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> })
      .getAll;
    getAll.mockImplementationOnce(async () => [...world.getPoured(), ...world.getPoured()]);
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
  });

  it('a malformed owning pour id makes a Poured record unreadable', async () => {
    const world = makeWorld();
    const getAll = (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> })
      .getAll;
    getAll.mockImplementationOnce(async () => [
      { ...pouredFake('f-x', 'p-old', 1), getState_PourPrimitiveId: () => '' },
    ]);
    await expect(
      world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] }),
    ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
  });

  it('a timed-out baseline read is typed and stops before the second read', async () => {
    const world = makeWorld();
    mocked(world.pour.getAllPrimitiveId).mockRejectedValueOnce(timeout());
    const getAll = (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> })
      .getAll;
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'INVENTORY_UNREADABLE',
      data: { timedOut: true },
    });
    expect(getAll).not.toHaveBeenCalled();
  });

  it('layer targets must be unique ids; a timeout stays typed', async () => {
    const dup = makeWorld({ rebuildByLayer: true });
    mocked(dup.pour.getAllPrimitiveId).mockResolvedValueOnce(['p-old', 'p-old']);
    await expect(
      dup.operations.rebuildPours({ strategy: 'layer', layer: 1 }),
    ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
    const slow = makeWorld({ rebuildByLayer: true });
    mocked(slow.pour.getAllPrimitiveId).mockRejectedValueOnce(timeout());
    await expect(
      slow.operations.rebuildPours({ strategy: 'layer', layer: 1 }),
    ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE', data: { timedOut: true } });
    expect(slow.pour.rebuildCopperRegionsByLayer).not.toHaveBeenCalled();
  });

  it('a Pour.get read-back of another primitive is never verification evidence', async () => {
    const world = makeWorld();
    const get = mocked(world.pour.get);
    const original = get.getMockImplementation()!;
    get.mockImplementationOnce(async () => original('p-old'));
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).not.toBe('created_filled');
    expect(result.effective).toBeNull();
    expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
  });

  it('a Pour.get of another pour never proves ownership of an unreadable-inventory id', async () => {
    const world = makeWorld({ commandGroup: false });
    const ids = mocked(world.pour.getAllPrimitiveId);
    ids.mockImplementationOnce(ids.getMockImplementation()!).mockImplementationOnce(async () => {
      throw new Error('unreadable');
    });
    const get = mocked(world.pour.get);
    const original = get.getMockImplementation()!;
    // An existing pour object that carries the same pourName nonce but another id.
    world.pours.set('p-other', {
      ...world.pours.get('p-old')!,
      id: 'p-other',
      name: PARAMS.pourName,
    });
    get.mockImplementationOnce(async () => original('p-other'));
    const result = (await world.operations.addPour(PARAMS)) as PourResult;
    expect(result.outcome).toBe('unknown');
    expect(world.pour.delete).not.toHaveBeenCalled();
  });
});

describe('copper evidence identity (review r6 #12-#14)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const pouredGetAll = (world: ReturnType<typeof makeWorld>) =>
    (world.classes.PCB_PrimitivePoured as { getAll: ReturnType<typeof vi.fn> }).getAll;
  // Like the dispatcher safeGetState: a throwing getter reads as a missing value.
  const swallowing = (obj: unknown, key: string): unknown => {
    try {
      return readState(obj, key);
    } catch {
      return undefined;
    }
  };
  const rebuildOld = async (world: ReturnType<typeof makeWorld>) =>
    (await world.operations.rebuildPours({ strategy: 'ids', pourIds: ['p-old'] })) as PourResult;
  const rebuildLayer = async (world: ReturnType<typeof makeWorld>, layer: number) =>
    (await world.operations.rebuildPours({ strategy: 'layer', layer })) as PourResult;

  describe('#12 grading uses the target layer and complete per-owner record sets', () => {
    it('a layer-1 rebuild whose filled copper reads back on layer 2 is never rebuilt', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, rebuildByLayer: true, fill: 'never' });
      mocked(world.pour.rebuildCopperRegionsByLayer).mockImplementationOnce(async () => {
        const moved = pouredFake('f-old', 'p-old', 2, 2);
        world.setPoured([moved]);
        return [moved];
      });
      const result = await rebuildLayer(world, 1);
      expect(result.results[0]).toMatchObject({
        pourId: 'p-old',
        status: 'unverified',
        reason: 'wrong-layer',
      });
      expect(result.allTargetsVerified).toBe(false);
      expect(latch.requiresReconciliation).toBe(true);
    });

    it('addPour: new copper attributed on another layer is not created_filled', async () => {
      const world = makeWorld();
      mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
        const wrong = pouredFake('f-p-new1', 'p-new1', 2);
        world.setPoured([...world.getPoured(), wrong]);
        return [wrong];
      });
      const result = (await world.operations.addPour(PARAMS)) as PourResult;
      expect(result.outcome).not.toBe('created_filled');
      expect(result.rebuild[0]).toMatchObject({ matched: false, evidence: 'wrong-layer' });
    });

    it.each([true, false])(
      'wrong-layer copper left after compensation is never a verified rollback (group %s)',
      async (commandGroup) => {
        const latch = createCopperWriteLatch();
        const world = makeWorld({ latch, commandGroup });
        mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
          const wrong = pouredFake('f-p-new1', 'p-new1', 2);
          world.setPoured([...world.getPoured(), wrong]);
          return [wrong];
        });
        // The native group rollback (or exact-id delete) removes the pour but not the copper
        // rebuilt on layer 2: the requested layer 1 reads back exactly as the baseline.
        const removePourOnly = async (ids: string[]) => {
          ids.forEach((id) => world.pours.delete(id));
          return true;
        };
        if (commandGroup) {
          mocked(world.document.rollbackCommandGroup).mockImplementationOnce(async () =>
            removePourOnly(['p-new1']),
          );
        }
        mocked(world.pour.delete).mockImplementationOnce(removePourOnly);
        const result = (await world.operations.addPour(PARAMS)) as PourResult;
        expect(world.pours.has('p-new1')).toBe(false);
        expect(result.rollbackReadBack).toMatchObject({
          pourAbsent: true,
          baselineIntact: true,
          layerCopperMatchesBaseline: true,
          copperMatchesBaseline: false,
          sourceCopperAbsent: false,
        });
        expect(result.rollback).toBe('partial');
        expect(result.outcome).toBe('unknown');
        expect(latch.requiresReconciliation).toBe(true);
      },
    );

    it('copper that moved layers with the same id and geometry is a change', async () => {
      const world = makeWorld();
      mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
        world.setPoured([pouredFake('f-old', 'p-old', 2)]);
        throw new Error('rebuild failed');
      });
      const result = await rebuildOld(world);
      expect(result).toMatchObject({ nativeStatus: 'error', complete: true, copperChanged: true });
      expect(result.results[0]).toMatchObject({ changed: true });
    });

    it('a stale proper subset of the old copper is not unchanged and keeps the latch', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, fill: 'never' });
      world.setPoured([pouredFake('f-old', 'p-old', 1), pouredFake('f-old2', 'p-old', 1)]);
      mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
        const kept = pouredFake('f-old', 'p-old', 1);
        world.setPoured([kept]);
        return [kept];
      });
      const result = await rebuildOld(world);
      expect(result.results[0]).toMatchObject({
        status: 'unverified',
        reason: 'stale-subset',
        changed: true,
      });
      expect(result.unchangedPourIds).toEqual([]);
      expect(result.allTargetsSettled).toBe(false);
      expect(latch.requiresReconciliation).toBe(true);
    });
  });

  describe('#13 unreadable ownership never proves plane copper or an unfilled pour', () => {
    const throwingOwner = (id: string, layer: number) => ({
      ...pouredFake(id, undefined, layer),
      getState_PourPrimitiveId: () => {
        throw new Error('getter unavailable');
      },
    });

    it('allowUnfilled: new top copper with a failed owner getter is unknown', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, readState: swallowing });
      mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
        world.setPoured([...world.getPoured(), throwingOwner('f-p-new1', 1)]);
        return [];
      });
      const result = (await world.operations.addPour({
        ...PARAMS,
        allowUnfilled: true,
      })) as PourResult;
      expect(result.outcome).toBe('unknown');
      expect(result.rebuild[0]).toMatchObject({ readBack: 'unreadable' });
      expect(result.collateralPourIds).not.toContain('plane:f-p-new1');
      expect(latch.requiresReconciliation).toBe(true);
    });

    it('ownerless or ERROR: owned surface copper makes the inventory unreadable', async () => {
      for (const record of [
        pouredFake('f-x', undefined, 1),
        { ...pouredFake('f-x', undefined, 2), getState_PourPrimitiveId: () => null },
        { ...pouredFake('f-x', undefined, 1), getState_PourPrimitiveId: () => 'ERROR: boom' },
        throwingOwner('f-x', 1),
      ]) {
        const world = makeWorld({ readState: swallowing });
        world.setPoured([...world.getPoured(), record]);
        await expect(rebuildOld(world)).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
        expect(world.pour.rebuildCopperRegions).not.toHaveBeenCalled();
      }
    });

    it('ownerless inner-layer plane copper stays readable', async () => {
      const world = makeWorld({ readState: swallowing });
      world.setPoured([...world.getPoured(), pouredFake('f-plane', undefined, 15)]);
      const result = await rebuildOld(world);
      expect(result).toMatchObject({ complete: true, allTargetsVerified: true });
    });

    it('a timed-out Poured getter in the post-state read stays typed', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, fill: 'never' });
      mocked(world.pour.rebuildCopperRegions).mockImplementationOnce(async () => {
        world.setPoured([
          {
            ...pouredFake('f-old', 'p-old', 1),
            getState_PourFills: () => {
              throw timeout();
            },
          },
        ]);
        return [];
      });
      const result = await rebuildOld(world);
      expect(result).toMatchObject({ complete: false, timedOut: true, readBackTimedOut: true });
      expect(latch.requiresReconciliation).toBe(true);
    });

    it('a timed-out geometry read of the return stops every further native read', async () => {
      const world = makeWorld();
      const rebuild = mocked(world.pour.rebuildCopperRegions);
      const original = rebuild.getMockImplementation()!;
      rebuild.mockImplementationOnce(async (ids: string[]) => {
        await original(ids);
        return [
          {
            ...pouredFake('f-p-new1', 'p-new1', 1),
            getState_PourFills: () => [
              {
                id: 'x',
                lineWidth: 0,
                fill: true,
                path: {
                  getSource: () => {
                    throw timeout();
                  },
                },
              },
            ],
          },
        ];
      });
      const result = (await world.operations.addPour(PARAMS)) as PourResult;
      expect(result.outcome).toBe('unknown');
      expect(result.timedOutStages).toContain('readback');
      expect(result.rebuild[0]).toMatchObject({ readBack: 'timeout', timedOut: true });
      // Baseline read only: no post-state read after the timed-out return read.
      expect(pouredGetAll(world).mock.calls).toHaveLength(1);
      expect(world.pour.delete).not.toHaveBeenCalled();
    });

    it('a timed-out getter in a class rebuild return skips the post-state read', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, fill: 'never' });
      mocked(world.pour.rebuildCopperRegions).mockResolvedValueOnce([
        {
          ...pouredFake('f-old', 'p-old', 1),
          getState_Layer: () => {
            throw timeout();
          },
        },
      ]);
      const result = await rebuildOld(world);
      expect(result).toMatchObject({ complete: false, timedOut: true, readBackTimedOut: true });
      expect(pouredGetAll(world).mock.calls).toHaveLength(1);
      expect(latch.requiresReconciliation).toBe(true);
    });
  });

  it('a timed-out beginCommandGroup refusal stays typed', async () => {
    const world = makeWorld();
    mocked(world.document.beginCommandGroup).mockRejectedValueOnce(timeout());
    await expect(world.operations.addPour(PARAMS)).rejects.toMatchObject({
      code: 'COMMAND_GROUP_STATE_UNKNOWN',
      data: { timedOut: true },
    });
    expect(world.pour.create).not.toHaveBeenCalled();
  });

  describe('#14 an empty layer is a documented no-op, never a latched write', () => {
    it('an empty surface layer returns no-targets without a native call or latch', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, rebuildByLayer: true });
      const result = await rebuildLayer(world, 2);
      expect(result).toMatchObject({
        noOp: true,
        reason: 'no-targets',
        nativeStatus: 'not-called',
        complete: true,
        copperChanged: false,
        results: [],
      });
      expect(world.pour.rebuildCopperRegionsByLayer).not.toHaveBeenCalled();
      expect(latch.requiresReconciliation).toBe(false);
      const next = (await world.operations.addPour(PARAMS)) as PourResult;
      expect(next.outcome).toBe('created_filled');
    });

    it('a surface layer with copper but no pours is rebuilt, then reconciled as a no-op', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, rebuildByLayer: true, fill: 'never' });
      world.setPoured([...world.getPoured(), pouredFake('f-orphan', 'p-gone', 2)]);
      const result = await rebuildLayer(world, 2);
      expect(world.pour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith(2);
      expect(result).toMatchObject({ noOp: true, nativeStatus: 'ok', copperChanged: false });
      expect(latch.requiresReconciliation).toBe(false);
    });

    it('an inner layer with only plane copper is rebuilt and stays latched', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, rebuildByLayer: true });
      world.setPoured([...world.getPoured(), pouredFake('f-plane', undefined, 15)]);
      mocked(world.pour.rebuildCopperRegionsByLayer).mockImplementationOnce(async () => {
        const plane = pouredFake('f-plane2', undefined, 15, 2);
        world.setPoured([pouredFake('f-old', 'p-old', 1), plane]);
        return [plane];
      });
      const result = await rebuildLayer(world, 15);
      expect(world.pour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith(15);
      expect(result.noOp).toBeUndefined();
      expect(result.copperChanged).toBe(true);
      expect(latch.requiresReconciliation).toBe(true);
    });

    it('an empty inner layer still calls native; [] with unchanged copper is a no-op', async () => {
      const latch = createCopperWriteLatch();
      const world = makeWorld({ latch, rebuildByLayer: true, fill: 'never' });
      const result = await rebuildLayer(world, 15);
      expect(world.pour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith(15);
      expect(result).toMatchObject({ noOp: true, reason: 'no-targets', nativeStatus: 'ok' });
      expect(latch.requiresReconciliation).toBe(false);
    });
  });
});
