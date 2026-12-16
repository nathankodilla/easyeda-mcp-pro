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
type StopReason = 'focus_lost' | 'timeout' | 'unattributed_create';

/** One addTrack call: the held PCB pin and, for multi-segment tracks, the validated
 * getAllPrimitiveId baseline taken on that PCB before the first native create. */
interface TrackRun {
  held: Held;
  baseline?: Set<string>;
  /** A create that returned no id, or a pre-existing id, cannot be attributed. */
  unattributed?: { reason: 'no_primitive_id' } | { reason: 'stale_primitive_id'; id: string };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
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

function unattributedField(run: TrackRun) {
  return run.unattributed ? { unattributedCreate: run.unattributed } : {};
}

/** Restored only on full pre/post equality: every created id gone, every baseline id kept,
 * no untracked addition, and every create attributed. Anything else is never confirmed. */
function rollbackVerdict(
  ids: string[],
  deleteAck: boolean,
  live: Set<string> | undefined,
  run: TrackRun,
): Record<string, unknown> {
  if (!live || !run.baseline) {
    const base = { rolledBack: false, rollbackStatus: 'unconfirmed', deleteAck, remainingIds: ids };
    return { outcome: 'unknown', ...base, ...unattributedField(run) };
  }
  const baseline = run.baseline;
  const remainingIds = ids.filter((id) => live.has(id));
  const missingBaselineIds = [...baseline].filter((id) => !live.has(id));
  const untrackedIds = [...live].filter((id) => !baseline.has(id) && !ids.includes(id));
  const rolledBack =
    remainingIds.length === 0 &&
    missingBaselineIds.length === 0 &&
    untrackedIds.length === 0 &&
    run.unattributed === undefined;
  const rollbackStatus = rolledBack
    ? 'confirmed'
    : remainingIds.length === 0
      ? 'unconfirmed'
      : remainingIds.length < ids.length
        ? 'partial'
        : 'failed';
  return {
    ...(rolledBack ? {} : { outcome: 'unknown' }),
    rolledBack,
    rollbackStatus,
    deleteAck,
    remainingIds,
    missingBaselineIds,
    untrackedIds,
    ...unattributedField(run),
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

  /** Validated line inventory; undefined (never empty) when unreadable or malformed. */
  async function liveLineIds(): Promise<Set<string> | undefined> {
    try {
      const list = await callFirst(['PCB_PrimitiveLine.getAllPrimitiveId']);
      if (!Array.isArray(list) || !list.every((id) => typeof id === 'string' && id.trim() !== ''))
        return undefined;
      const ids = new Set(list as string[]);
      // A repeated id means an incomplete or corrupt inventory, never a baseline.
      return ids.size === list.length ? ids : undefined;
    } catch {
      return undefined;
    }
  }

  /** Deletes only the fresh segments this addTrack call created, only while the original PCB
   * is still focused. rolledBack needs a readable read-back equal to the baseline; a delete
   * acknowledgement alone is 'unconfirmed', and an unreadable read-back never proves
   * absence. Focus loss or a timed-out delete stops at once. */
  async function rollbackSegments(ids: string[], run: TrackRun): Promise<Record<string, unknown>> {
    if (!(await run.held())) return stopped(ids, 'focus_lost');
    const deleted = await deleteSegments(ids);
    if (deleted === 'timeout') return stopped(ids, 'timeout', deleted);
    if (!(await run.held())) return stopped(ids, 'focus_lost', deleted);
    return rollbackVerdict(ids, deleted, await liveLineIds(), run);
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
  async function settlePartial(error: unknown, ids: string[], run: TrackRun): Promise<Error> {
    if (isNativeTimeout(error)) return trackPartial(error, ids, stopped(ids, 'timeout'));
    if (ids.length === 0) {
      return trackPartial(error, ids, {
        ...stopped(ids, 'unattributed_create'),
        ...unattributedField(run),
      });
    }
    return trackPartial(error, ids, await rollbackSegments(ids, run));
  }

  /** Multi-segment tracks need a valid pin and a readable baseline before the first create. */
  async function prepareTrack(
    params: Record<string, unknown>,
    points: Array<{ x: number; y: number }>,
  ): Promise<TrackRun> {
    if (points.length <= 2) {
      const explicit = readPcbFocusPin(params);
      return { held: () => pcbFocusHeld(readFirstPath, explicit) };
    }
    const pin = readPcbFocusPin(params) ?? (await currentPcbFocusPin(readFirstPath));
    if (!pin) {
      throw createBridgeError(
        'TARGET_CONTEXT_UNAVAILABLE',
        'The focused PCB identity could not be read; a multi-segment track needs a verified PCB. Nothing written.',
        'Focus the intended PCB (or pass expectedPcbUuid) and retry.',
      );
    }
    const held: Held = () => pcbFocusHeld(readFirstPath, pin);
    const baseline = await liveLineIds();
    if (!baseline) {
      throw createBridgeError(
        'INVENTORY_UNREADABLE',
        'PCB_PrimitiveLine.getAllPrimitiveId is unreadable; a multi-segment track needs a line baseline for safe rollback. Nothing written.',
        'Inspect the PCB, then retry.',
      );
    }
    if (!(await held())) {
      throw createBridgeError(
        'TARGET_DOCUMENT_MISMATCH',
        `${FOCUS_LOST} Nothing written.`,
        'Focus the intended PCB and retry.',
      );
    }
    return { held, baseline };
  }

  /** A fresh id is absent from the baseline and from this call's earlier segments. */
  function freshId(id: string, ids: string[], run: TrackRun): boolean {
    return !run.baseline || (!run.baseline.has(id) && !ids.includes(id));
  }

  async function createSegment(
    params: Record<string, unknown>,
    start: { x: number; y: number },
    end: { x: number; y: number },
  ): Promise<string> {
    return create(
      'PCB_PrimitiveLine.create',
      params.netName ?? '',
      params.layer,
      start.x,
      start.y,
      end.x,
      end.y,
      params.width,
      false,
    );
  }

  /** Create one later-or-first segment; any failure after the first create is settled. */
  async function nextSegment(
    params: Record<string, unknown>,
    points: Array<{ x: number; y: number }>,
    index: number,
    ids: string[],
    run: TrackRun,
  ): Promise<string> {
    let id: string;
    try {
      id = await createSegment(params, points[index - 1], points[index]);
    } catch (error) {
      if (ids.length === 0) throw error;
      if (errorCode(error) === 'NATIVE_CREATE_UNVERIFIED') {
        run.unattributed = { reason: 'no_primitive_id' };
      }
      throw await settlePartial(error, ids, run);
    }
    if (freshId(id, ids, run)) return id;
    run.unattributed = { reason: 'stale_primitive_id', id };
    const stale = `PCB_PrimitiveLine.create returned pre-existing line id ${id}; it was not attributed or deleted.`;
    throw await settlePartial(new Error(stale), ids, run);
  }

  async function createSegments(
    params: Record<string, unknown>,
    points: Array<{ x: number; y: number }>,
    run: TrackRun,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 1; index < points.length; index += 1) {
      if (index > 1 && !(await run.held())) {
        throw trackPartial(FOCUS_LOST, ids, stopped(ids, 'focus_lost'));
      }
      ids.push(await nextSegment(params, points, index, ids, run));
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
    const run = await prepareTrack(params, points);
    const ids = await createSegments(params, points, run);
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
