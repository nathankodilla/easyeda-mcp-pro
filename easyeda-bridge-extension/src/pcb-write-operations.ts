import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import {
  FOCUS_LOST,
  currentPcbFocusPin,
  isNativeTimeout,
  pcbFocusHeld,
  readPcbFocusPin,
} from './pcb-write-continuity.js';

export type PrimitiveIdExtractor = (value: unknown) => string;

export interface PcbWriteOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  /** Native focus reader: multi-segment tracks re-check the PCB pin before each later step. */
  readFirstPath: ApiRuntime['readFirstPath'];
  extractPrimitiveId: PrimitiveIdExtractor;
  createBridgeError: BridgeErrorFactory;
}

export interface PcbWriteOperations {
  addTrack(params: Record<string, unknown>): Promise<unknown>;
  addText(params: Record<string, unknown>): Promise<unknown>;
  addSilkscreenLine(params: Record<string, unknown>): Promise<unknown>;
  addVia(params: Record<string, unknown>): Promise<unknown>;
}

type Held = () => Promise<boolean>;
type StopReason = 'focus_lost' | 'timeout';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Focus loss or a native timeout: no further native call, outcome unknown. `deleteAck` is
 * set only once a rollback delete was sent; without it no compensation was attempted. */
function stopped(ids: string[], stopReason: StopReason, deleteAck?: boolean | 'timeout') {
  return {
    outcome: 'unknown',
    stopReason,
    rolledBack: false,
    rollbackStatus: deleteAck === undefined ? 'not_attempted' : 'unconfirmed',
    deleteAck: deleteAck === true,
    remainingIds: ids,
  };
}

export function createPcbWriteOperations({
  callFirst,
  readFirstPath,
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

  async function deleteSegments(ids: string[]): Promise<boolean | 'timeout'> {
    try {
      return (await callFirst(['PCB_PrimitiveLine.delete'], ids)) === true;
    } catch (error) {
      return isNativeTimeout(error) ? 'timeout' : false;
    }
  }

  async function liveLineIds(): Promise<Set<string> | undefined> {
    try {
      const list = await callFirst(['PCB_PrimitiveLine.getAllPrimitiveId']);
      return Array.isArray(list) ? new Set(list.map(String)) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Deletes the segments one addTrack call created, only while the original PCB is still
   * focused. rolledBack is true only when a readable getAllPrimitiveId read-back on that PCB
   * no longer lists any of them; a delete acknowledgement alone is 'unconfirmed', and an
   * unreadable read-back never proves absence. Focus loss or a timed-out delete stops at once. */
  async function rollbackSegments(ids: string[], held: Held): Promise<Record<string, unknown>> {
    if (!(await held())) return stopped(ids, 'focus_lost');
    const deleted = await deleteSegments(ids);
    if (deleted === 'timeout') return stopped(ids, 'timeout', deleted);
    if (!(await held())) return stopped(ids, 'focus_lost', deleted);
    const live = await liveLineIds();
    if (!live) {
      return {
        rolledBack: false,
        rollbackStatus: 'unconfirmed',
        deleteAck: deleted,
        remainingIds: ids,
      };
    }
    const remainingIds = ids.filter((id) => live.has(id));
    const rolledBack = remainingIds.length === 0;
    const rollbackStatus = rolledBack
      ? 'confirmed'
      : remainingIds.length < ids.length
        ? 'partial'
        : 'failed';
    return { rolledBack, rollbackStatus, deleteAck: deleted, remainingIds };
  }

  function trackPartial(error: unknown, ids: string[], data: Record<string, unknown>): Error {
    return createBridgeError(
      'TRACK_PARTIAL',
      errorText(error),
      'Inspect the PCB before any retry.',
      {
        createdIds: ids,
        ...data,
      },
    );
  }

  /** A later segment failed: compensate only for a definitive failure on the pinned PCB. */
  async function settlePartial(error: unknown, ids: string[], held: Held): Promise<Error> {
    if (isNativeTimeout(error)) return trackPartial(error, ids, stopped(ids, 'timeout'));
    return trackPartial(error, ids, await rollbackSegments(ids, held));
  }

  async function createSegments(
    params: Record<string, unknown>,
    points: Array<{ x: number; y: number }>,
    held: Held,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 1; index < points.length; index += 1) {
      const start = points[index - 1];
      const end = points[index];
      if (index > 1 && !(await held())) {
        throw trackPartial(FOCUS_LOST, ids, stopped(ids, 'focus_lost'));
      }
      try {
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
      } catch (error) {
        if (ids.length === 0) throw error;
        throw await settlePartial(error, ids, held);
      }
    }
    return ids;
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
    // The dispatcher-verified pin, else the PCB focused now: every later segment, the
    // rollback delete and its read-back must still run on that same board.
    const pin =
      readPcbFocusPin(params) ??
      (points.length > 2 ? await currentPcbFocusPin(readFirstPath) : undefined);
    const held: Held = () => pcbFocusHeld(readFirstPath, pin);
    const ids = await createSegments(params, points, held);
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
