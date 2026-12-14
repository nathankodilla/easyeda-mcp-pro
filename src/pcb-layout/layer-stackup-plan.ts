/**
 * Pure validation and read-back checks for PCB layer management and physical stackup
 * edits (pro-api-types@0.4.33 PCB_Layer / PCB_Net). No bridge or tool imports.
 */

/** Native EPCB_LayerId ranges. */
const INNER_FIRST = 15;
const INNER_LAST = 44;
const CUSTOM_FIRST = 71;
const CUSTOM_LAST = 100;
/** TPCB_LayersInTheSelectable outside the inner/custom ranges. */
const OTHER_SELECTABLE = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 48, 49, 50, 51, 53, 54, 55, 56, 57, 58, 59,
]);

export function isInnerLayerId(id: number): boolean {
  return Number.isInteger(id) && id >= INNER_FIRST && id <= INNER_LAST;
}

export function isCustomLayerId(id: number): boolean {
  return Number.isInteger(id) && id >= CUSTOM_FIRST && id <= CUSTOM_LAST;
}

export function isSelectableLayerId(id: number): boolean {
  return isInnerLayerId(id) || isCustomLayerId(id) || OTHER_SELECTABLE.has(id);
}

export interface LayerRow {
  id: number;
  name: string;
  type: string;
  color?: string;
  transparency?: number;
  layerStatus?: number;
  locked?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function toLayerRow(raw: unknown): LayerRow | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'number' || typeof raw.name !== 'string') {
    return undefined;
  }
  return {
    id: raw.id,
    name: raw.name,
    type: typeof raw.type === 'string' ? raw.type : '',
    ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
    ...(optionalNumber(raw.transparency) !== undefined
      ? { transparency: raw.transparency as number }
      : {}),
    ...(optionalNumber(raw.layerStatus) !== undefined
      ? { layerStatus: raw.layerStatus as number }
      : {}),
    ...(typeof raw.locked === 'boolean' ? { locked: raw.locked } : {}),
  };
}

/** PCB_Layer.getAllLayers rows, or undefined if any row is malformed. */
export function normalizeLayerRows(value: unknown): LayerRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(toLayerRow);
  return rows.every((r): r is LayerRow => r !== undefined) ? rows : undefined;
}

export function findLayer(rows: readonly LayerRow[], id: number): LayerRow | undefined {
  return rows.find((row) => row.id === id);
}

// ── lock / unlock ───────────────────────────────────────────────────────────

export function preflightLock(
  rows: readonly LayerRow[],
  layers: readonly number[],
  lock: boolean,
): string[] {
  const problems: string[] = [];
  for (const id of layers) {
    const row = findLayer(rows, id);
    if (!row) problems.push(`LAYER_NOT_FOUND: layer ${id} is not on this PCB.`);
    else if (row.locked === undefined) problems.push(`LOCK_STATE_UNKNOWN: layer ${id}.`);
  }
  if (problems.length === 0 && layers.every((id) => findLayer(rows, id)?.locked === lock)) {
    problems.push(`NO_CHANGE: every requested layer is already ${lock ? 'locked' : 'unlocked'}.`);
  }
  return problems;
}

export function checkLock(
  after: readonly LayerRow[],
  layers: readonly number[],
  lock: boolean,
): string[] {
  return layers
    .filter((id) => findLayer(after, id)?.locked !== lock)
    .map((id) => `layer ${id} locked=${String(findLayer(after, id)?.locked)}, expected ${lock}.`);
}

// ── modify ──────────────────────────────────────────────────────────────────

export interface LayerModifyRequest {
  layer: number;
  name?: string;
  color?: string;
  transparency?: number;
  type?: 'SIGNAL' | 'PLANE';
}

export function modifyProperties(req: LayerModifyRequest): Record<string, unknown> {
  return {
    ...(req.name !== undefined ? { name: req.name } : {}),
    ...(req.type !== undefined ? { type: req.type } : {}),
    ...(req.color !== undefined ? { color: req.color } : {}),
    ...(req.transparency !== undefined ? { transparency: req.transparency } : {}),
  };
}

/** Static rules from the d.ts: only inner and custom layers can be renamed, only inner
 * layers can change type, transparency is 0-100. */
export function validateLayerModify(req: LayerModifyRequest): string[] {
  const problems: string[] = [];
  if (!isSelectableLayerId(req.layer)) {
    problems.push(`INVALID_LAYER: ${req.layer} is not a selectable layer id.`);
  }
  if (Object.keys(modifyProperties(req)).length === 0) {
    problems.push('NOTHING_TO_MODIFY: give name, color, transparency or type.');
  }
  if (req.name !== undefined && !isInnerLayerId(req.layer) && !isCustomLayerId(req.layer)) {
    problems.push('NAME_NOT_EDITABLE: only inner and custom layers can be renamed.');
  }
  if (req.type !== undefined && !isInnerLayerId(req.layer)) {
    problems.push('TYPE_NOT_EDITABLE: only inner layers can change type.');
  }
  return problems;
}

export function preflightLayerModify(rows: readonly LayerRow[], req: LayerModifyRequest): string[] {
  const row = findLayer(rows, req.layer);
  if (!row) return [`LAYER_NOT_FOUND: layer ${req.layer} is not on this PCB.`];
  const clash =
    req.name !== undefined && rows.some((r) => r.id !== req.layer && r.name === req.name);
  return clash ? [`NAME_TAKEN: another layer is already named ${req.name}.`] : [];
}

function sameColor(a: string | undefined, b: string): boolean {
  return typeof a === 'string' && a.toUpperCase() === b.toUpperCase();
}

export function checkLayerModify(after: readonly LayerRow[], req: LayerModifyRequest): string[] {
  const row = findLayer(after, req.layer);
  if (!row) return [`layer ${req.layer} is missing after modify.`];
  const problems: string[] = [];
  if (req.name !== undefined && row.name !== req.name) problems.push(`name is ${row.name}.`);
  if (req.type !== undefined && row.type !== req.type) problems.push(`type is ${row.type}.`);
  if (req.color !== undefined && !sameColor(row.color, req.color)) {
    problems.push(`color is ${String(row.color)}.`);
  }
  if (req.transparency !== undefined && row.transparency !== req.transparency) {
    problems.push(`transparency is ${String(row.transparency)}.`);
  }
  return problems;
}

// ── remove custom layer ─────────────────────────────────────────────────────

export function preflightRemoveCustom(rows: readonly LayerRow[], layer: number): string[] {
  if (!isCustomLayerId(layer)) {
    return [`NOT_CUSTOM_LAYER: only custom layers (71-100) can be removed; got ${layer}.`];
  }
  return findLayer(rows, layer) ? [] : [`LAYER_NOT_FOUND: custom layer ${layer} is not present.`];
}

/** A removed custom layer must be absent (or reported unused) after the write. */
export function isLayerGone(rows: readonly LayerRow[], layer: number): boolean {
  const row = findLayer(rows, layer);
  return row === undefined || row.layerStatus === 0;
}

// ── net color ───────────────────────────────────────────────────────────────

export interface NetColor {
  r: number;
  g: number;
  b: number;
  alpha: number;
}

export function normalizeNetColor(value: unknown): NetColor | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { r, g, b, alpha } = value;
  return [r, g, b, alpha].every((v) => typeof v === 'number')
    ? { r: r as number, g: g as number, b: b as number, alpha: alpha as number }
    : undefined;
}

/** Channels are integers; alpha is compared with a small tolerance (float round-trip). */
export function sameNetColor(a: NetColor | null | undefined, b: NetColor | null): boolean {
  if (a === undefined) return false;
  if (a === null || b === null) return a === b;
  return a.r === b.r && a.g === b.g && a.b === b.b && Math.abs(a.alpha - b.alpha) < 1e-6;
}

// ── stackup ─────────────────────────────────────────────────────────────────

export interface StackingConfiguration {
  name: string;
  list: Array<Record<string, unknown>>;
  layerCount: number;
}

export function normalizeStacking(value: unknown): StackingConfiguration | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || !Array.isArray(value.list)) {
    return undefined;
  }
  if (typeof value.layerCount !== 'number' || !value.list.every(isRecord)) return undefined;
  return {
    name: value.name,
    list: value.list as Array<Record<string, unknown>>,
    layerCount: value.layerCount,
  };
}

export function stackingNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const configs = value.map(normalizeStacking);
  return configs.every((c): c is StackingConfiguration => c !== undefined)
    ? configs.map((c) => c.name)
    : undefined;
}

/** Key-order-insensitive structural equality for JSON-like values (array order matters). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    );
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a).filter((k) => a[k] !== undefined);
  const otherKeys = Object.keys(b).filter((k) => b[k] !== undefined);
  return keys.length === otherKeys.length && keys.every((k) => deepEqual(a[k], b[k]));
}

/** Layer list and layer count must match exactly; the name may be re-labelled natively. */
export function sameStackLayers(
  actual: StackingConfiguration | undefined,
  expected: Pick<StackingConfiguration, 'list' | 'layerCount'>,
): boolean {
  return (
    actual !== undefined &&
    actual.layerCount === expected.layerCount &&
    deepEqual(actual.list, expected.list)
  );
}
