import { describe, expect, it, vi } from 'vitest';
import { createPcbWriteOperations } from '../src/pcb-write-operations.js';

function bridgeError(code: string, message: string, suggestion: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, suggestion, data });
}

function makeOperations() {
  const callFirst = vi.fn(async (...args: unknown[]) => ({
    primitiveId: `id-${callFirst.mock.calls.length}`,
    args,
  }));
  const extractPrimitiveId = vi.fn((value: unknown) =>
    String((value as { primitiveId?: unknown } | null)?.primitiveId ?? ''),
  );
  return {
    callFirst,
    extractPrimitiveId,
    operations: createPcbWriteOperations({
      callFirst,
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

    expect(callFirst).toHaveBeenNthCalledWith(
      1,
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
      2,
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
    expect(callFirst.mock.calls[0]?.[1]).toBe('');
  });

  it('reports an unverified rollback when deleting partial track segments fails', async () => {
    let creates = 0;
    const callFirst = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'PCB_PrimitiveLine.delete') throw new Error('delete failed');
      if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return ['seg-1'];
      creates += 1;
      return creates === 2 ? undefined : { primitiveId: `seg-${creates}` };
    });
    const operations = createPcbWriteOperations({
      callFirst,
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
      data: { createdIds: ['seg-1'], rolledBack: false, rollbackStatus: 'failed' },
    });
  });

  function partialTrack(deleteResult: () => unknown, list: () => unknown) {
    let creates = 0;
    const callFirst = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'PCB_PrimitiveLine.delete') return deleteResult();
      if (paths[0] === 'PCB_PrimitiveLine.getAllPrimitiveId') return list();
      creates += 1;
      return creates === 3 ? undefined : { primitiveId: `seg-${creates}` };
    });
    const operations = createPcbWriteOperations({
      callFirst,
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
});
