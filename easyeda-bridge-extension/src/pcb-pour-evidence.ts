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

const MALFORMED = Symbol('malformed');

/** Owning Pour id: undefined/null only for plane copper; any other non-id is malformed. */
function ownerId(value: unknown): string | undefined | typeof MALFORMED {
  if (value === undefined || value === null) return undefined;
  return optionalString(value) ?? MALFORMED;
}

/** Snapshot one Poured primitive, or undefined when it cannot be read. */
export function pouredRecord(item: unknown, readState: StateReader): PouredRecord | undefined {
  try {
    const pouredId = optionalString(readState(item, 'PrimitiveId'));
    const layer = readState(item, 'Layer');
    const fills = readState(item, 'PourFills');
    const pourId = ownerId(readState(item, 'PourPrimitiveId'));
    if (!pouredId || !Number.isInteger(layer) || !Array.isArray(fills)) return undefined;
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
  } catch {
    return undefined;
  }
}

/** Every record read and every Poured id unique: anything else is no inventory at all. */
function completeRecords(
  records: ReadonlyArray<PouredRecord | undefined>,
): PouredRecord[] | undefined {
  if (records.some((record) => record === undefined)) return undefined;
  const complete = records as PouredRecord[];
  const ids = new Set(complete.map((record) => record.pouredId));
  return ids.size === complete.length ? complete : undefined;
}

/** Snapshot every Poured primitive; undefined (never empty) when the inventory is unreadable,
 * incomplete or has duplicate ids, TIMED_OUT when the native read timed out. */
export async function readPouredRecords(
  pouredClass: unknown,
  readState: StateReader,
): Promise<PouredRecord[] | undefined | typeof TIMED_OUT> {
  const getAll = (pouredClass as { getAll?: unknown } | null)?.getAll;
  if (typeof getAll !== 'function') return undefined;
  try {
    const items: unknown = await (getAll as () => Promise<unknown>).call(pouredClass);
    if (!Array.isArray(items)) return undefined;
    return completeRecords(items.map((item) => pouredRecord(item, readState)));
  } catch (error) {
    return isNativeTimeout(error) ? TIMED_OUT : undefined;
  }
}

function sourceKey(record: PouredRecord): string {
  return record.pourId ?? `plane:${record.pouredId}`;
}

/** Combined geometry signature per owning Pour (plane copper keyed by its Poured id). */
export function signaturesBySource(records: readonly PouredRecord[]): Map<string, string> {
  const grouped = new Map<string, string[]>();
  for (const record of records) {
    const key = sourceKey(record);
    grouped.set(key, [...(grouped.get(key) ?? []), `${record.pouredId}|${record.signature}`]);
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
 */
export function returnedPouredByPour(
  returned: unknown,
  readState: StateReader,
): Map<string, PouredRecord[]> | undefined {
  if (!Array.isArray(returned)) return undefined;
  const records = completeRecords(returned.map((item) => pouredRecord(item, readState)));
  if (!records) return undefined;
  const grouped = new Map<string, PouredRecord[]>();
  for (const record of records) {
    if (record.pourId === undefined) continue;
    grouped.set(record.pourId, [...(grouped.get(record.pourId) ?? []), record]);
  }
  return grouped;
}

/**
 * How a pour's returned Poured records compare with the readable pre/post inventories:
 * - matched: every returned record is filled copper owned by the pour and reads back with the
 *   same id, owner, layer, fill count and geometry signature; the post-state holds no other
 *   copper for the pour; and at least one record is not identical old (pre-state) copper.
 * - missing: nothing returned for the pour. unfilled: a returned record has no fill === true
 *   entry. post-state-mismatch: the returned and post-state copper differ.
 *   unchanged-copper: every returned record is identical to pre-state copper, so the return
 *   is indistinguishable from stale objects and proves no rebuild.
 */
export type ReturnedFillGrade =
  'matched' | 'missing' | 'unfilled' | 'post-state-mismatch' | 'unchanged-copper';

function sameRecord(a: PouredRecord, b: PouredRecord): boolean {
  return (
    a.pouredId === b.pouredId &&
    a.pourId === b.pourId &&
    a.layer === b.layer &&
    a.fillCount === b.fillCount &&
    a.signature === b.signature
  );
}

export function gradeReturnedFill(
  pourId: string,
  returned: readonly PouredRecord[] | undefined,
  post: readonly PouredRecord[],
  pre: readonly PouredRecord[],
): ReturnedFillGrade {
  if (!returned || returned.length === 0) return 'missing';
  if (returned.some((record) => record.pourId !== pourId || record.fillCount === 0)) {
    return 'unfilled';
  }
  // Ids are unique in both lists, so equal length plus a match for each is set equality.
  const owned = post.filter((record) => record.pourId === pourId);
  const exact =
    owned.length === returned.length &&
    returned.every((record) => owned.some((item) => sameRecord(record, item)));
  if (!exact) return 'post-state-mismatch';
  const stale = returned.every((record) => pre.some((item) => sameRecord(record, item)));
  return stale ? 'unchanged-copper' : 'matched';
}
