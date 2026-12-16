// Poured (copper fill) evidence for pcb.addPour / pcb.rebuildPours. Fills are attributed
// only by IPCB_PrimitivePoured.getState_PourPrimitiveId; geometry is snapshotted as JSON
// so later comparisons never depend on mutable native objects.

import { isNativeTimeout } from './pcb-write-continuity.js';

type StateReader = (primitive: unknown, key: string) => unknown;

/** A native read that timed out: it may still be running, so it is neither data nor absence. */
export const TIMED_OUT = 'timeout' as const;

export interface PouredRecord {
  pouredId: string;
  /** Owning Pour id; undefined for plane-layer copper. */
  pourId: string | undefined;
  layer: number;
  /** Number of validated fill entries with `fill === true`. */
  fillCount: number;
  signature: string;
}

function pathSource(path: unknown): unknown {
  const getter = (path as { getSource?: unknown } | null)?.getSource;
  if (typeof getter === 'function') return (getter as () => unknown).call(path);
  return Array.isArray(path) ? path : undefined;
}

/** A fill polygon: non-empty source made only of finite numbers and command strings. */
function validSource(source: unknown): boolean {
  if (!Array.isArray(source) || source.length === 0) return false;
  return source.every((part) =>
    Array.isArray(part)
      ? validSource(part)
      : (typeof part === 'number' && Number.isFinite(part)) ||
        (typeof part === 'string' && part.length > 0),
  );
}

/** One IPCB_PrimitivePouredPourFill: string id, finite lineWidth, boolean fill and a valid
 * polygon path. Anything else is malformed and makes the whole Poured record unreadable. */
function fillEntry(fill: unknown): unknown[] | undefined {
  if (!fill || typeof fill !== 'object') return undefined;
  const entry = fill as Record<string, unknown>;
  const lineWidth = entry.lineWidth;
  if (
    typeof entry.id !== 'string' ||
    typeof lineWidth !== 'number' ||
    !Number.isFinite(lineWidth) ||
    typeof entry.fill !== 'boolean'
  ) {
    return undefined;
  }
  const source = pathSource(entry.path);
  if (!validSource(source)) return undefined;
  return [entry.id, lineWidth, entry.fill, source];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** A state value that observes nothing (see readPrimitiveState). */
export const UNREADABLE = Symbol('unreadable');

/** Inner copper layers 15..44: the only layers where ownerless (plane) copper is legitimate. */
export function isInnerCopperLayer(layer: unknown): boolean {
  return typeof layer === 'number' && Number.isInteger(layer) && layer >= 15 && layer <= 44;
}

function nativeGetter(item: unknown, key: string): unknown {
  return item !== null && typeof item === 'object'
    ? (item as Record<string, unknown>)[`getState_${key}`]
    : undefined;
}

/**
 * One primitive state value, read so a failed read stays distinguishable from a legitimate
 * undefined (the dispatcher safeGetState swallows both). The native getState_<key> is called
 * directly: a throw is UNREADABLE and a native timeout is rethrown typed. Without that getter
 * only a defined fallback value counts. A bridge `ERROR: ...` getter serialization is UNREADABLE.
 */
export function readPrimitiveState(item: unknown, key: string, readState: StateReader): unknown {
  const getter = nativeGetter(item, key);
  let value: unknown;
  if (typeof getter === 'function') {
    try {
      value = (getter as () => unknown).call(item);
    } catch (error) {
      if (isNativeTimeout(error)) throw error;
      return UNREADABLE;
    }
  } else {
    value = readState(item, key);
    if (value === undefined) return UNREADABLE;
  }
  return typeof value === 'string' && value.startsWith('ERROR:') ? UNREADABLE : value;
}

const MALFORMED = Symbol('malformed');

/**
 * Owning Pour id. Only the native getter's own undefined on an inner copper layer is ownerless
 * plane copper (d.ts 0.4.33 getState_PourPrimitiveId); a failed read, null, a non-id or
 * ownerless surface copper is malformed, never plane copper.
 */
function ownerId(value: unknown, layer: number): string | undefined | typeof MALFORMED {
  if (value === undefined) return isInnerCopperLayer(layer) ? undefined : MALFORMED;
  return optionalString(value) ?? MALFORMED;
}

/** Snapshot one Poured primitive: undefined when it cannot be read, TIMED_OUT when a getter
 * or the geometry reader timed out (it is then neither data nor absence). */
export function pouredRecord(
  item: unknown,
  readState: StateReader,
): PouredRecord | undefined | typeof TIMED_OUT {
  try {
    const read = (key: string) => readPrimitiveState(item, key, readState);
    const pouredId = optionalString(read('PrimitiveId'));
    const layer = read('Layer');
    const fills = read('PourFills');
    if (!pouredId || !Number.isInteger(layer) || !Array.isArray(fills)) return undefined;
    const pourId = ownerId(read('PourPrimitiveId'), layer as number);
    if (pourId === MALFORMED) return undefined;
    const entries = fills.map(fillEntry);
    if (entries.some((entry) => entry === undefined)) return undefined;
    return {
      pouredId,
      pourId,
      layer: layer as number,
      // Only filled entries are copper; fill:false geometry stays in the signature.
      fillCount: entries.filter((entry) => entry?.[2] === true).length,
      signature: JSON.stringify([fills.length, entries]),
    };
  } catch (error) {
    return isNativeTimeout(error) ? TIMED_OUT : undefined;
  }
}

/** Every record read and every Poured id unique: anything else is no inventory at all. The
 * first unreadable or timed-out record stops reading (no further getter call). */
function completeRecords(
  items: readonly unknown[],
  readState: StateReader,
): PouredRecord[] | undefined | typeof TIMED_OUT {
  const records: PouredRecord[] = [];
  for (const item of items) {
    const record = pouredRecord(item, readState);
    if (record === undefined || record === TIMED_OUT) return record;
    records.push(record);
  }
  const ids = new Set(records.map((record) => record.pouredId));
  return ids.size === records.length ? records : undefined;
}

/** Snapshot every Poured primitive; undefined (never empty) when the inventory is unreadable,
 * incomplete or has duplicate ids, TIMED_OUT when the native read or a getter timed out. */
export async function readPouredRecords(
  pouredClass: unknown,
  readState: StateReader,
): Promise<PouredRecord[] | undefined | typeof TIMED_OUT> {
  const getAll = (pouredClass as { getAll?: unknown } | null)?.getAll;
  if (typeof getAll !== 'function') return undefined;
  try {
    const items: unknown = await (getAll as () => Promise<unknown>).call(pouredClass);
    if (!Array.isArray(items)) return undefined;
    return completeRecords(items, readState);
  } catch (error) {
    return isNativeTimeout(error) ? TIMED_OUT : undefined;
  }
}

function sourceKey(record: PouredRecord): string {
  return record.pourId ?? `plane:${record.pouredId}`;
}

/** Combined layer + geometry signature per owning Pour (plane copper keyed by Poured id). */
export function signaturesBySource(records: readonly PouredRecord[]): Map<string, string> {
  const grouped = new Map<string, string[]>();
  for (const record of records) {
    const key = sourceKey(record);
    // Layer is part of the identity: copper that moved layers with the same geometry changed.
    const part = `${record.pouredId}|${record.layer}|${record.signature}`;
    grouped.set(key, [...(grouped.get(key) ?? []), part]);
  }
  return new Map([...grouped].map(([key, parts]) => [key, JSON.stringify(parts.sort())]));
}

/** Order-independent signature of all copper on one layer. */
export function layerSignature(records: readonly PouredRecord[], layer: number): string {
  return JSON.stringify(
    [...signaturesBySource(records.filter((record) => record.layer === layer))].sort(([a], [b]) =>
      a.localeCompare(b),
    ),
  );
}

/** Sources whose copper appeared, vanished or changed between two snapshots. */
export function changedSources(
  before: readonly PouredRecord[],
  after: readonly PouredRecord[],
): string[] {
  const a = signaturesBySource(before);
  const b = signaturesBySource(after);
  return [...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key));
}

export interface PourAttribution {
  pouredIds: string[];
  fillCount: number;
}

/** Copper attributed to one Pour by getState_PourPrimitiveId. */
export function attributeFill(records: readonly PouredRecord[], pourId: string): PourAttribution {
  const owned = records.filter((record) => record.pourId === pourId);
  return {
    pouredIds: owned.map((record) => record.pouredId),
    fillCount: owned.reduce((sum, record) => sum + record.fillCount, 0),
  };
}

/**
 * rebuildCopperRegions / rebuildCopperRegionsByLayer return value grouped by owning Pour id
 * (getState_PourPrimitiveId). undefined when it is not an array, any record is unreadable or
 * a Poured id repeats: an unreadable return is never evidence that a pour was rebuilt.
 * TIMED_OUT when a getter or geometry read of a returned record timed out.
 */
export function returnedPouredByPour(
  returned: unknown,
  readState: StateReader,
): Map<string, PouredRecord[]> | undefined | typeof TIMED_OUT {
  if (!Array.isArray(returned)) return undefined;
  const records = completeRecords(returned, readState);
  if (records === undefined || records === TIMED_OUT) return records;
  const grouped = new Map<string, PouredRecord[]>();
  for (const record of records) {
    if (record.pourId === undefined) continue;
    grouped.set(record.pourId, [...(grouped.get(record.pourId) ?? []), record]);
  }
  return grouped;
}

/**
 * How a pour's returned Poured records compare with the readable pre/post inventories:
 * - matched: every returned record is filled copper owned by the pour on its expected layer
 *   and reads back with the same id, owner, layer, fill count and geometry signature; the
 *   post-state holds no other copper for the pour; and at least one record is new copper.
 * - missing: nothing returned for the pour. unfilled: a returned record has no fill === true
 *   entry. wrong-layer: the expected layer is unknown, or returned or post-state copper of the
 *   pour lies on another layer. post-state-mismatch: the returned and post-state copper differ.
 * - unchanged-copper: the pour's complete post-state record set equals its complete pre-state
 *   set exactly, so the return is indistinguishable from stale objects and proves no rebuild.
 * - stale-subset: every returned record is old copper but the record set changed (old copper
 *   vanished): neither a proven rebuild nor unchanged.
 */
export type ReturnedFillGrade =
  | 'matched'
  | 'missing'
  | 'unfilled'
  | 'wrong-layer'
  | 'post-state-mismatch'
  | 'unchanged-copper'
  | 'stale-subset';

function sameRecord(a: PouredRecord, b: PouredRecord): boolean {
  return (
    a.pouredId === b.pouredId &&
    a.pourId === b.pourId &&
    a.layer === b.layer &&
    a.fillCount === b.fillCount &&
    a.signature === b.signature
  );
}

/** Ids are unique in each list, so equal length plus a match for each is set equality. */
function sameRecordSet(a: readonly PouredRecord[], b: readonly PouredRecord[]): boolean {
  return a.length === b.length && a.every((record) => b.some((item) => sameRecord(record, item)));
}

export function gradeReturnedFill(
  pourId: string,
  layer: number | undefined,
  returned: readonly PouredRecord[] | undefined,
  post: readonly PouredRecord[],
  pre: readonly PouredRecord[],
): ReturnedFillGrade {
  if (!returned || returned.length === 0) return 'missing';
  if (returned.some((record) => record.pourId !== pourId || record.fillCount === 0)) {
    return 'unfilled';
  }
  const owned = post.filter((record) => record.pourId === pourId);
  if (layer === undefined || [...returned, ...owned].some((record) => record.layer !== layer)) {
    return 'wrong-layer';
  }
  if (!sameRecordSet(returned, owned)) return 'post-state-mismatch';
  const previous = pre.filter((record) => record.pourId === pourId);
  if (sameRecordSet(owned, previous)) return 'unchanged-copper';
  const stale = returned.every((record) => previous.some((item) => sameRecord(record, item)));
  return stale ? 'stale-subset' : 'matched';
}
