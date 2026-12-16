import { describe, expect, it, vi } from 'vitest';
import { createPcbWriteOperations } from '../src/pcb-write-operations.js';

function bridgeError(code: string, message: string, suggestion: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, suggestion, data });
}

const noFocus = (() => undefined) as never;

/** DMT focus fake: `focus.pcb` is the PCB uuid getCurrentDocumentInfo reports right now. */
function focusReader(focus: { pcb: string; project?: string }) {
  const classes: Record<string, unknown> = {
    DMT_Project: { getCurrentProjectInfo: async () => ({ uuid: focus.project ?? 'P' }) },
    DMT_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        uuid: focus.pcb,
        documentType: 3,
        parentProjectUuid: focus.project ?? 'P',
      }),
    },
  };
  return (<T>(paths: readonly string[]) => classes[paths[0]!] as T) as never;
}

function makeOperations() {
  let creates = 0;
  const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
    if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return [];
    creates += 1;
    return { primitiveId: `id-${creates}`, args };
  });
  const extractPrimitiveId = vi.fn((value: unknown) =>
    String((value as { primitiveId?: unknown } | null)?.primitiveId ?? ''),
  );
  return {
    callFirst,
    extractPrimitiveId,
    operations: createPcbWriteOperations({
      callFirst,
      readFirstPath: focusReader({ pcb: 'A' }),
      extractPrimitiveId,
      createBridgeError: bridgeError,
    }),
  };
}

describe('PCB write operations', () => {
  it('rejects missing or undersized track point arrays before native calls', async () => {
    const { callFirst, operations } = makeOperations();

    await expect(operations.addTrack({ points: 'not-an-array' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: 'pcb.addTrack requires at least 2 points',
      suggestion: 'Provide a points array with at least a start and end coordinate.',
    });
    await expect(operations.addTrack({ points: [{ x: 0, y: 0 }] })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    expect(callFirst).not.toHaveBeenCalled();
  });

  it('creates one native line per consecutive track point pair', async () => {
    const { callFirst, extractPrimitiveId, operations } = makeOperations();

    await expect(
      operations.addTrack({
        points: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
          { x: 5, y: 6 },
        ],
        netName: 'GND',
        layer: 1,
        width: 0.25,
      }),
    ).resolves.toEqual({
      primitiveId: 'id-1',
      primitiveIds: ['id-1', 'id-2'],
    });

    expect(callFirst).toHaveBeenNthCalledWith(1, ['PCB_PrimitiveLine.getAllPrimitiveId']);
    expect(callFirst).toHaveBeenNthCalledWith(
      2,
      ['PCB_PrimitiveLine.create'],
      'GND',
      1,
      1,
      2,
      3,
      4,
      0.25,
      false,
    );
    expect(callFirst).toHaveBeenNthCalledWith(
      3,
      ['PCB_PrimitiveLine.create'],
      'GND',
      1,
      3,
      4,
      5,
      6,
      0.25,
      false,
    );
    expect(extractPrimitiveId).toHaveBeenCalledTimes(2);
  });

  it('uses the native validated text defaults when optional fields are absent', async () => {
    const { callFirst, operations } = makeOperations();

    await operations.addText({ layer: 3, x: 10, y: 20, text: 'REF' });

    expect(callFirst).toHaveBeenCalledWith(
      ['PCB_PrimitiveString.create'],
      3,
      10,
      20,
      'REF',
      'default',
      45,
      6,
      3,
      0,
      false,
      0,
      false,
      false,
    );
  });

  it('uses native defaults without depending on an exposed page location', async () => {
    vi.stubGlobal('location', undefined);
    try {
      const { callFirst, operations } = makeOperations();
      await operations.addText({ layer: 3, x: 2000, y: 2000, text: 'WEB' });
      expect(callFirst).toHaveBeenCalledWith(
        ['PCB_PrimitiveString.create'],
        3,
        2000,
        2000,
        'WEB',
        'default',
        45,
        6,
        3,
        0,
        false,
        0,
        false,
        false,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves explicit PCB text values including zero and false', async () => {
    const { callFirst, operations } = makeOperations();
    const params = {
      layer: 4,
      x: 1,
      y: 2,
      text: 'TXT',
      fontFamily: 'CustomFont',
      fontSize: 0,
      lineWidth: 0,
      alignMode: 0,
      rotation: 0,
      reverse: false,
      expansion: 0,
      mirror: false,
      locked: false,
    };

    await operations.addText(params);

    expect(callFirst).toHaveBeenCalledWith(
      ['PCB_PrimitiveString.create'],
      4,
      1,
      2,
      'TXT',
      'CustomFont',
      0,
      0,
      0,
      0,
      false,
      0,
      false,
      false,
    );
  });

  it('creates silkscreen lines with an empty net and an 8 mil default width', async () => {
    const { callFirst, operations } = makeOperations();

    await operations.addSilkscreenLine({
      layer: 3,
      startX: 1,
      startY: 2,
      endX: 3,
      endY: 4,
    });
    await operations.addSilkscreenLine({
      layer: 3,
      startX: 5,
      startY: 6,
      endX: 7,
      endY: 8,
      lineWidth: 0,
    });

    expect(callFirst).toHaveBeenNthCalledWith(
      1,
      ['PCB_PrimitiveLine.create'],
      '',
      3,
      1,
      2,
      3,
      4,
      8,
      false,
    );
    expect(callFirst).toHaveBeenNthCalledWith(
      2,
      ['PCB_PrimitiveLine.create'],
      '',
      3,
      5,
      6,
      7,
      8,
      0,
      false,
    );
  });

  it('does not claim a Web-compatible decorative line width without native evidence', async () => {
    vi.stubGlobal('location', { hostname: 'pro.easyeda.com' });
    try {
      const { callFirst, operations } = makeOperations();
      await operations.addSilkscreenLine({
        layer: 3,
        startX: 2000,
        startY: 2100,
        endX: 2600,
        endY: 2100,
      });
      expect(callFirst).toHaveBeenCalledWith(
        ['PCB_PrimitiveLine.create'],
        '',
        3,
        2000,
        2100,
        2600,
        2100,
        8,
        false,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('creates vias with the pro-api-types argument order and returns the primitive id', async () => {
    const { callFirst, operations } = makeOperations();

    await expect(
      operations.addVia({
        netName: 'VCC',
        x: 100,
        y: 200,
        holeSize: 30,
        outerDiameter: 60,
      }),
    ).resolves.toEqual({ primitiveId: 'id-1' });

    // Through vias stop after viaType: the disputed solderMaskExpansion/primitiveLock tail and
    // the blind rule name are never sent, so the call is correct under either argument order.
    expect(callFirst).toHaveBeenCalledWith(['PCB_PrimitiveVia.create'], 'VCC', 100, 200, 30, 60, 0);
  });

  it('never sends a blind rule or the trailing args for stitching vias', async () => {
    const { callFirst, operations } = makeOperations();

    await operations.addVia({
      x: 1,
      y: 2,
      holeSize: 8,
      outerDiameter: 16,
      viaType: 2,
      blindViaRuleName: 'ignored',
    });

    expect(callFirst).toHaveBeenCalledWith(['PCB_PrimitiveVia.create'], '', 1, 2, 8, 16, 2);
  });

  it('passes blind/buried via type and rule name through and defaults the net to empty', async () => {
    const { callFirst, operations } = makeOperations();

    await operations.addVia({
      x: 1,
      y: 2,
      holeSize: 8,
      outerDiameter: 16,
      viaType: 1,
      blindViaRuleName: 'L1-L2',
    });

    expect(callFirst).toHaveBeenCalledWith(
      ['PCB_PrimitiveVia.create'],
      '',
      1,
      2,
      8,
      16,
      1,
      'L1-L2',
    );
  });

  it('throws instead of reporting success when a native create returns undefined', async () => {
    const callFirst = vi.fn(async () => undefined);
    const operations = createPcbWriteOperations({
      callFirst,
      readFirstPath: noFocus,
      extractPrimitiveId: () => '',
      createBridgeError: bridgeError,
    });

    for (const run of [
      () => operations.addVia({ x: 1, y: 2, holeSize: 8, outerDiameter: 16 }),
      () => operations.addText({ layer: 3, x: 1, y: 2, text: 'T' }),
      () => operations.addSilkscreenLine({ layer: 3, startX: 0, startY: 0, endX: 1, endY: 1 }),
      () =>
        operations.addTrack({
          points: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
          ],
          layer: 1,
          width: 10,
        }),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'NATIVE_CREATE_UNVERIFIED' });
    }
  });

  it('returns text and silkscreen primitive ids instead of raw native objects', async () => {
    const { operations } = makeOperations();

    await expect(operations.addText({ layer: 3, x: 1, y: 2, text: 'T' })).resolves.toEqual({
      primitiveId: 'id-1',
    });
    await expect(
      operations.addSilkscreenLine({ layer: 3, startX: 0, startY: 0, endX: 1, endY: 1 }),
    ).resolves.toEqual({ primitiveId: 'id-2' });
  });

  it('deletes already-created segments and reports them when a later track segment fails', async () => {
    const deleteCalls: unknown[][] = [];
    const live = new Set(['other']);
    let creates = 0;
    const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
      if (paths[0] === 'PCB_PrimitiveLine.delete') {
        deleteCalls.push(args);
        for (const id of args[0] as string[]) live.delete(id);
        return true;
      }
      if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return [...live];
      creates += 1;
      if (creates < 3) live.add(`seg-${creates}`);
      if (creates === 3) throw new Error('segment 3 rejected');
      return { primitiveId: `seg-${creates}` };
    });
    const operations = createPcbWriteOperations({
      callFirst,
      readFirstPath: focusReader({ pcb: 'A' }),
      extractPrimitiveId: (value) =>
        String((value as { primitiveId?: unknown })?.primitiveId ?? ''),
      createBridgeError: bridgeError,
    });

    await expect(
      operations.addTrack({
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 2, y: 0 },
          { x: 3, y: 0 },
        ],
        layer: 1,
        width: 10,
      }),
    ).rejects.toMatchObject({
      code: 'TRACK_PARTIAL',
      message: 'segment 3 rejected',
      data: {
        createdIds: ['seg-1', 'seg-2'],
        rolledBack: true,
        rollbackStatus: 'confirmed',
        deleteAck: true,
        remainingIds: [],
      },
    });
    expect(deleteCalls).toEqual([[['seg-1', 'seg-2']]]);
    expect(callFirst.mock.calls[1]?.[1]).toBe('');
  });

  it('reports an unverified rollback when deleting partial track segments fails', async () => {
    let creates = 0;
    let reads = 0;
    const callFirst = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'PCB_PrimitiveLine.delete') throw new Error('delete failed');
      if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return reads++ ? ['seg-1'] : [];
      creates += 1;
      return creates === 2 ? undefined : { primitiveId: `seg-${creates}` };
    });
    const operations = createPcbWriteOperations({
      callFirst,
      readFirstPath: focusReader({ pcb: 'A' }),
      extractPrimitiveId: (value) =>
        String((value as { primitiveId?: unknown })?.primitiveId ?? ''),
      createBridgeError: bridgeError,
    });

    await expect(
      operations.addTrack({
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 2, y: 0 },
        ],
        layer: 1,
        width: 10,
        netName: 'GND',
      }),
    ).rejects.toMatchObject({
      code: 'TRACK_PARTIAL',
      data: {
        createdIds: ['seg-1'],
        rolledBack: false,
        rollbackStatus: 'failed',
        outcome: 'unknown',
        unattributedCreate: { reason: 'no_primitive_id' },
      },
    });
  });

  /** The first getAllPrimitiveId is the (empty) baseline; later reads come from `list`. */
  function partialTrack(deleteResult: () => unknown, list: () => unknown) {
    let creates = 0;
    let reads = 0;
    const callFirst = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'PCB_PrimitiveLine.delete') return deleteResult();
      if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return reads++ ? list() : [];
      creates += 1;
      return creates === 3 ? undefined : { primitiveId: `seg-${creates}` };
    });
    const operations = createPcbWriteOperations({
      callFirst,
      readFirstPath: focusReader({ pcb: 'A' }),
      extractPrimitiveId: (value) =>
        String((value as { primitiveId?: unknown })?.primitiveId ?? ''),
      createBridgeError: bridgeError,
    });
    return operations.addTrack({
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
        { x: 3, y: 0 },
      ],
      layer: 1,
      width: 10,
    });
  }

  it('does not trust a delete acknowledgement whose read-back still lists segments (review L7)', async () => {
    await expect(
      partialTrack(
        () => true,
        () => ['seg-2', 'x'],
      ),
    ).rejects.toMatchObject({
      code: 'TRACK_PARTIAL',
      data: {
        createdIds: ['seg-1', 'seg-2'],
        rolledBack: false,
        rollbackStatus: 'partial',
        deleteAck: true,
        remainingIds: ['seg-2'],
      },
    });
    await expect(
      partialTrack(
        () => true,
        () => ['seg-1', 'seg-2'],
      ),
    ).rejects.toMatchObject({
      data: { rolledBack: false, rollbackStatus: 'failed' },
    });
  });

  it('reports an acknowledged delete with an unreadable read-back as unconfirmed', async () => {
    for (const list of [
      () => undefined,
      () => {
        throw new Error('read failed');
      },
    ]) {
      await expect(partialTrack(() => true, list)).rejects.toMatchObject({
        code: 'TRACK_PARTIAL',
        data: {
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          deleteAck: true,
          remainingIds: ['seg-1', 'seg-2'],
        },
      });
    }
  });

  it('rethrows a first-segment failure unchanged without attempting a delete', async () => {
    const failure = new Error('first failed');
    const callFirst = vi.fn(async () => {
      throw failure;
    });
    const operations = createPcbWriteOperations({
      callFirst,
      readFirstPath: noFocus,
      extractPrimitiveId: () => 'unused',
      createBridgeError: bridgeError,
    });

    await expect(
      operations.addTrack({
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
        ],
        layer: 1,
        width: 10,
      }),
    ).rejects.toBe(failure);
    expect(callFirst).toHaveBeenCalledTimes(1);
  });

  describe('focus continuity and timeouts (review r3 #5)', () => {
    const FOUR = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 3, y: 0 },
    ];

    /** Lines live per PCB; `script` may switch focus or throw per native call. */
    function boardWorld(
      script: (path: string, n: number) => void,
      afterCreate: (n: number) => void = () => undefined,
    ) {
      const focus = { pcb: 'A' };
      const boards: Record<string, Set<string>> = { A: new Set(), B: new Set(['seg-1']) };
      let creates = 0;
      const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
        const path = paths[0]!;
        script(path, path === 'PCB_PrimitiveLine.create' ? creates + 1 : 0);
        const board = boards[focus.pcb]!;
        if (path === 'PCB_PrimitiveLine.delete') {
          for (const id of args[0] as string[]) board.delete(id);
          return true;
        }
        if (path === 'PCB_PrimitiveLine.getAllPrimitiveId') return [...board];
        creates += 1;
        board.add(`seg-${creates}`);
        afterCreate(creates);
        return { primitiveId: `seg-${creates}` };
      });
      const operations = createPcbWriteOperations({
        callFirst,
        readFirstPath: focusReader(focus),
        extractPrimitiveId: (value) =>
          String((value as { primitiveId?: unknown })?.primitiveId ?? ''),
        createBridgeError: bridgeError,
      });
      const paths = () => callFirst.mock.calls.map(([p]) => (p as string[])[0]);
      const reads = () =>
        paths().filter((path) => path === 'PCB_PrimitiveLine.getAllPrimitiveId').length;
      return { focus, boards, operations, paths, reads };
    }

    it('stops before the next segment when the pinned PCB loses focus, deleting nothing', async () => {
      // Focus moves to B (which has its own seg-1) right after the first segment lands on A.
      const world = boardWorld(
        (path, n) => {
          if (n === 2) throw new Error('segment 2 rejected');
        },
        (n) => {
          if (n === 1) world.focus.pcb = 'B';
        },
      );
      const run = world.operations.addTrack({
        points: FOUR,
        layer: 1,
        width: 10,
        expectedPcbUuid: 'A',
      });
      await expect(run).rejects.toMatchObject({
        code: 'TRACK_PARTIAL',
        data: {
          createdIds: ['seg-1'],
          outcome: 'unknown',
          stopReason: 'focus_lost',
          rolledBack: false,
          rollbackStatus: 'not_attempted',
        },
      });
      expect(world.paths()).toEqual([
        'PCB_PrimitiveLine.getAllPrimitiveId',
        'PCB_PrimitiveLine.create',
      ]);
      expect(world.boards.B).toEqual(new Set(['seg-1']));
      expect(world.boards.A).toEqual(new Set(['seg-1']));
    });

    it('never deletes on another PCB when focus moves before the rollback delete', async () => {
      const world = boardWorld((path, n) => {
        if (n === 2) {
          world.focus.pcb = 'B';
          throw new Error('segment 2 rejected');
        }
      });
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10, expectedPcbUuid: 'A' }),
      ).rejects.toMatchObject({
        data: { outcome: 'unknown', stopReason: 'focus_lost', rolledBack: false },
      });
      expect(world.paths()).not.toContain('PCB_PrimitiveLine.delete');
      expect(world.boards.B).toEqual(new Set(['seg-1']));
    });

    it('does not verify a rollback on another PCB when focus moves after the delete', async () => {
      const world = boardWorld((path, n) => {
        if (n === 2) throw new Error('segment 2 rejected');
        if (path === 'PCB_PrimitiveLine.delete') world.focus.pcb = 'B';
      });
      // The delete reaches the fake on B (focus switched as it ran); B's seg-1 vanishing must
      // not be read as A's segment being rolled back.
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10, expectedPcbUuid: 'A' }),
      ).rejects.toMatchObject({
        data: {
          outcome: 'unknown',
          stopReason: 'focus_lost',
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          deleteAck: true,
        },
      });
      // Only the pre-write baseline read: no rollback read-back on the wrong PCB.
      expect(world.reads()).toBe(1);
    });

    it('does not compensate after a later segment times out', async () => {
      const world = boardWorld((path, n) => {
        if (n === 2) throw Object.assign(new Error('call timed out'), { code: 'TIMEOUT' });
      });
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10, expectedPcbUuid: 'A' }),
      ).rejects.toMatchObject({
        code: 'TRACK_PARTIAL',
        data: {
          createdIds: ['seg-1'],
          outcome: 'unknown',
          stopReason: 'timeout',
          rolledBack: false,
          rollbackStatus: 'not_attempted',
        },
      });
      expect(world.paths()).toEqual([
        'PCB_PrimitiveLine.getAllPrimitiveId',
        'PCB_PrimitiveLine.create',
        'PCB_PrimitiveLine.create',
      ]);
    });

    it('makes no read-back after a timed-out rollback delete', async () => {
      const world = boardWorld((path, n) => {
        if (n === 2) throw new Error('segment 2 rejected');
        if (path === 'PCB_PrimitiveLine.delete')
          throw new Error('PCB_PrimitiveLine.delete timed out');
      });
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10, expectedPcbUuid: 'A' }),
      ).rejects.toMatchObject({
        data: {
          outcome: 'unknown',
          stopReason: 'timeout',
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          deleteAck: false,
        },
      });
      expect(world.reads()).toBe(1);
    });

    it('pins the PCB focused at the start when the caller supplied no expected uuid', async () => {
      const world = boardWorld((path, n) => {
        if (n === 1) world.focus.pcb = 'B';
      });
      // seg-1 lands on B here (focus switched as the first create ran) — the implicit pin
      // captured A, so the second segment is never written to B.
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        data: { stopReason: 'focus_lost', rollbackStatus: 'not_attempted' },
      });
      expect(world.paths()).toEqual([
        'PCB_PrimitiveLine.getAllPrimitiveId',
        'PCB_PrimitiveLine.create',
      ]);
    });

    it('still rolls back and verifies on the pinned PCB after a definitive failure', async () => {
      const world = boardWorld((path, n) => {
        if (n === 3) throw new Error('segment 3 rejected');
      });
      await expect(
        world.operations.addTrack({ points: FOUR, layer: 1, width: 10, expectedPcbUuid: 'A' }),
      ).rejects.toMatchObject({
        data: { createdIds: ['seg-1', 'seg-2'], rolledBack: true, rollbackStatus: 'confirmed' },
      });
      expect(world.boards.A).toEqual(new Set());
      expect(world.boards.B).toEqual(new Set(['seg-1']));
    });
  });

  describe('implicit pin and compensation baseline (review r4 #3, #4)', () => {
    const THREE = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ];

    /** One PCB 'A' with a pre-existing line 'old'; `create(n)` decides each native create. */
    function lineWorld(
      create: (n: number, lines: Set<string>) => unknown,
      onDelete: (ids: string[], lines: Set<string>) => void = (ids, lines) => {
        for (const id of ids) lines.delete(id);
      },
    ) {
      const lines = new Set(['old']);
      let creates = 0;
      const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
        const path = paths[0]!;
        if (path === 'PCB_PrimitiveLine.delete') {
          onDelete(args[0] as string[], lines);
          return true;
        }
        if (path === 'PCB_PrimitiveLine.getAllPrimitiveId') return [...lines];
        creates += 1;
        return create(creates, lines);
      });
      const operations = createPcbWriteOperations({
        callFirst,
        readFirstPath: focusReader({ pcb: 'A' }),
        extractPrimitiveId: (value) =>
          String((value as { primitiveId?: unknown } | null)?.primitiveId ?? ''),
        createBridgeError: bridgeError,
      });
      const deletes = () =>
        callFirst.mock.calls
          .filter(([p]) => (p as string[])[0] === 'PCB_PrimitiveLine.delete')
          .map(([, ids]) => ids);
      return { lines, callFirst, operations, deletes };
    }

    const fresh = (n: number, lines: Set<string>) => {
      lines.add(`seg-${n}`);
      return { primitiveId: `seg-${n}` };
    };

    it('refuses a multi-segment track before any create when the implicit pin is unreadable', async () => {
      const callFirst = vi.fn(async () => ({ primitiveId: 'seg-1' }));
      const throwingFocus = (<T>(paths: readonly string[]) =>
        ({
          DMT_Project: { getCurrentProjectInfo: async () => ({ uuid: 'P' }) },
          DMT_SelectControl: {
            getCurrentDocumentInfo: async () => {
              throw new Error('identity unavailable');
            },
          },
        })[paths[0] as 'DMT_Project'] as T) as never;
      for (const readFirstPath of [noFocus, throwingFocus]) {
        const operations = createPcbWriteOperations({
          callFirst,
          readFirstPath,
          extractPrimitiveId: () => 'seg-1',
          createBridgeError: bridgeError,
        });
        await expect(
          operations.addTrack({ points: THREE, layer: 1, width: 10 }),
        ).rejects.toMatchObject({ code: 'TARGET_CONTEXT_UNAVAILABLE' });
      }
      expect(callFirst).not.toHaveBeenCalled();
    });

    it('refuses before any create when the line baseline is unreadable', async () => {
      const world = lineWorld(fresh);
      world.callFirst.mockImplementationOnce(async () => null);
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
      expect(world.callFirst).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a repeated id', ['old', 'old']],
      ['a blank id', [' ']],
    ])('refuses a line baseline with %s before any create', async (_label, baseline) => {
      const world = lineWorld(fresh);
      world.callFirst.mockImplementationOnce(async () => baseline);
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({ code: 'INVENTORY_UNREADABLE' });
      expect(world.callFirst).toHaveBeenCalledTimes(1);
    });

    it('never deletes a pre-existing line id returned by create', async () => {
      // Create #1 returns the existing line's id; the old code deleted 'old' after #2 threw.
      const world = lineWorld((n, lines) => {
        if (n === 1) return { primitiveId: 'old' };
        if (n === 2) throw new Error('segment 2 rejected');
        return fresh(n, lines);
      });
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        code: 'TRACK_PARTIAL',
        data: {
          createdIds: [],
          outcome: 'unknown',
          rolledBack: false,
          rollbackStatus: 'not_attempted',
          unattributedCreate: { reason: 'stale_primitive_id', id: 'old' },
        },
      });
      expect(world.deletes()).toEqual([]);
      expect(world.lines).toEqual(new Set(['old']));
    });

    it('compensates only fresh ids when a later create returns a baseline id', async () => {
      const world = lineWorld((n, lines) => (n === 2 ? { primitiveId: 'old' } : fresh(n, lines)));
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        data: {
          createdIds: ['seg-1'],
          outcome: 'unknown',
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          remainingIds: [],
          unattributedCreate: { reason: 'stale_primitive_id', id: 'old' },
        },
      });
      expect(world.deletes()).toEqual([['seg-1']]);
      expect(world.lines).toEqual(new Set(['old']));
    });

    it('leaves rollback unverified when a create added a line but returned no id', async () => {
      const world = lineWorld((n, lines) => {
        if (n === 2) {
          lines.add('ghost');
          return undefined;
        }
        return fresh(n, lines);
      });
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        data: {
          createdIds: ['seg-1'],
          outcome: 'unknown',
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          remainingIds: [],
          untrackedIds: ['ghost'],
          unattributedCreate: { reason: 'no_primitive_id' },
        },
      });
    });

    it('does not confirm a rollback that also removed a baseline line', async () => {
      const world = lineWorld(
        (n, lines) => {
          if (n === 2) throw new Error('segment 2 rejected');
          return fresh(n, lines);
        },
        (ids, lines) => {
          for (const id of ids) lines.delete(id);
          lines.delete('old');
        },
      );
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        data: {
          outcome: 'unknown',
          rolledBack: false,
          rollbackStatus: 'unconfirmed',
          missingBaselineIds: ['old'],
        },
      });
    });

    it('confirms a rollback only on full baseline equality', async () => {
      const world = lineWorld((n, lines) => {
        if (n === 2) throw new Error('segment 2 rejected');
        return fresh(n, lines);
      });
      await expect(
        world.operations.addTrack({ points: THREE, layer: 1, width: 10 }),
      ).rejects.toMatchObject({
        data: {
          rolledBack: true,
          rollbackStatus: 'confirmed',
          missingBaselineIds: [],
          untrackedIds: [],
        },
      });
      expect(world.lines).toEqual(new Set(['old']));
    });
  });
});
