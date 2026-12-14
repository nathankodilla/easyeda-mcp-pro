import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

export type PrimitiveIdExtractor = (value: unknown) => string;

export interface PcbWriteOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  extractPrimitiveId: PrimitiveIdExtractor;
  createBridgeError: BridgeErrorFactory;
}

export interface PcbWriteOperations {
  addTrack(params: Record<string, unknown>): Promise<unknown>;
  addText(params: Record<string, unknown>): Promise<unknown>;
  addSilkscreenLine(params: Record<string, unknown>): Promise<unknown>;
  addVia(params: Record<string, unknown>): Promise<unknown>;
}

export function createPcbWriteOperations({
  callFirst,
  extractPrimitiveId,
  createBridgeError,
}: PcbWriteOperationDependencies): PcbWriteOperations {
  // A create without a primitive id (native undefined) is never success.
  async function create(path: string, ...args: unknown[]): Promise<string> {
    const id = extractPrimitiveId(await callFirst([path], ...args));
    if (!id) {
      throw createBridgeError(
        'NATIVE_CREATE_UNVERIFIED',
        `${path} returned no primitive ID; outcome may be unresolved.`,
        'Inspect the PCB before any retry.',
      );
    }
    return id;
  }

  /** Deletes the segments one addTrack call created. rolledBack is true only when a readable
   * getAllPrimitiveId read-back no longer lists any of them; a delete acknowledgement alone
   * is 'unconfirmed', and an unreadable read-back never proves absence. */
  async function rollbackSegments(ids: string[]): Promise<Record<string, unknown>> {
    const deleteAck = await callFirst(['PCB_PrimitiveLine.delete'], ids).then(
      (deleted) => deleted === true,
      () => false,
    );
    const live = await callFirst(['PCB_PrimitiveLine.getAllPrimitiveId']).then(
      (list) => (Array.isArray(list) ? new Set(list.map(String)) : undefined),
      () => undefined,
    );
    if (!live) {
      return { rolledBack: false, rollbackStatus: 'unconfirmed', deleteAck, remainingIds: ids };
    }
    const remainingIds = ids.filter((id) => live.has(id));
    const rolledBack = remainingIds.length === 0;
    const rollbackStatus = rolledBack
      ? 'confirmed'
      : remainingIds.length < ids.length
        ? 'partial'
        : 'failed';
    return { rolledBack, rollbackStatus, deleteAck, remainingIds };
  }

  async function addTrack(params: Record<string, unknown>): Promise<unknown> {
    // PCB_PrimitiveLine.create(net, layer, startX, startY, endX, endY, lineWidth, locked).
    const points: Array<{ x: number; y: number }> = Array.isArray(params.points)
      ? params.points
      : [];
    if (points.length < 2) {
      throw createBridgeError(
        'INVALID_PARAMS',
        'pcb.addTrack requires at least 2 points',
        'Provide a points array with at least a start and end coordinate.',
      );
    }

    const ids: string[] = [];
    try {
      for (let index = 1; index < points.length; index += 1) {
        const start = points[index - 1];
        const end = points[index];
        ids.push(
          await create(
            'PCB_PrimitiveLine.create',
            params.netName ?? '',
            params.layer,
            start.x,
            start.y,
            end.x,
            end.y,
            params.width,
            false,
          ),
        );
      }
    } catch (error) {
      if (ids.length === 0) throw error;
      // Best-effort removal of the segments this call created; report them either way.
      const rollback = await rollbackSegments(ids);
      throw createBridgeError(
        'TRACK_PARTIAL',
        (error as Error)?.message ?? String(error),
        'Inspect the PCB before any retry.',
        { createdIds: ids, ...rollback },
      );
    }

    return { primitiveId: ids[0], primitiveIds: ids };
  }

  async function addText(params: Record<string, unknown>): Promise<unknown> {
    // PCB_PrimitiveString.create(layer, x, y, text, fontFamily, fontSize, lineWidth,
    // alignMode, rotation, reverse, expansion, mirror, primitiveLock); sizes in mil.
    return {
      primitiveId: await create(
        'PCB_PrimitiveString.create',
        params.layer,
        params.x,
        params.y,
        params.text,
        params.fontFamily ?? 'default',
        params.fontSize ?? 45,
        params.lineWidth ?? 6,
        params.alignMode ?? 3,
        params.rotation ?? 0,
        params.reverse ?? false,
        params.expansion ?? 0,
        params.mirror ?? false,
        params.locked ?? false,
      ),
    };
  }

  async function addSilkscreenLine(params: Record<string, unknown>): Promise<unknown> {
    // Empty net keeps the line decorative. Native widths are mil: 8 mil is about 0.2 mm.
    return {
      primitiveId: await create(
        'PCB_PrimitiveLine.create',
        '',
        params.layer,
        params.startX,
        params.startY,
        params.endX,
        params.endY,
        params.lineWidth ?? 8,
        false,
      ),
    };
  }

  async function addVia(params: Record<string, unknown>): Promise<unknown> {
    // create(net, x, y, holeDiameter, diameter, viaType, designRuleBlindViaName, ...). The
    // first seven positions agree between pro-api-types 0.4.33 and the older live probe; the
    // tail (solderMaskExpansion / primitiveLock) does not, so it is never sent. The blind rule
    // name is sent only for blind/buried vias (viaType 1).
    const viaType = params.viaType ?? 0;
    const blindRule = viaType === 1 ? [params.blindViaRuleName] : [];
    return {
      primitiveId: await create(
        'PCB_PrimitiveVia.create',
        params.netName ?? '',
        params.x,
        params.y,
        params.holeSize,
        params.outerDiameter,
        viaType,
        ...blindRule,
      ),
    };
  }

  return {
    addTrack,
    addText,
    addSilkscreenLine,
    addVia,
  };
}
