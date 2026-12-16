// Poured (copper fill) evidence for pcb.addPour / pcb.rebuildPours. Fills are attributed
// only by IPCB_PrimitivePoured.getState_PourPrimitiveId; geometry is snapshotted as JSON
// so later comparisons never depend on mutable native objects.

type StateReader = (primitive: unknown, key: string) => unknown;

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

/** Snapshot one Poured primitive, or undefined when it cannot be read. */
export function pouredRecord(item: unknown, readState: StateReader): PouredRecord | undefined {
  try {
    const pouredId = optionalString(readState(item, 'PrimitiveId'));
    const layer = readState(item, 'Layer');
    const fills = readState(item, 'PourFills');
    if (!pouredId || typeof layer !== 'number' || !Array.isArray(fills)) return undefined;
    const entries = fills.map(fillEntry);
    if (entries.some((entry) => entry === undefined)) return undefined;
    return {
      pouredId,
      pourId: optionalString(readState(item, 'PourPrimitiveId')),
      layer,
      // Only filled entries are copper; fill:false geometry stays in the signature.
      fillCount: entries.filter((entry) => entry?.[2] === true).length,
      signature: JSON.stringify([fills.length, entries]),
    };
  } catch {
    return undefined;
  }
}

/** Snapshot every Poured primitive; undefined (never empty) when the inventory is unreadable. */
export async function readPouredRecords(
  pouredClass: unknown,
  readState: StateReader,
): Promise<PouredRecord[] | undefined> {
  const getAll = (pouredClass as { getAll?: unknown } | null)?.getAll;
  if (typeof getAll !== 'function') return undefined;
  try {
    const items: unknown = await (getAll as () => Promise<unknown>).call(pouredClass);
    if (!Array.isArray(items)) return undefined;
    const records = items.map((item) => pouredRecord(item, readState));
    return records.every((record) => record !== undefined)
      ? (records as PouredRecord[])
      : undefined;
  } catch {
    return undefined;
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
