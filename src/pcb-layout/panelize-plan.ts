import { z } from 'zod';
import { isObservableValue, observedEqual } from './observable-value.js';

/**
 * Pure planning and verification helpers for PCB_Document.createPanelize / modifyPanelize
 * (pro-api-types 0.4.33, d.ts ~9641-9760 and ~12018-12028, both @alpha). Lengths are mil.
 */

/** EPCB_PanelizeConnectType values (d.ts ~9641). */
export const PANELIZE_CONNECT_TYPES = ['vCut', 'stampHole', 'vCutAndStampHole'] as const;
/** EPCB_PanelizeDirection values (d.ts ~9652). */
export const PANELIZE_DIRECTIONS = ['horizontal', 'vertical'] as const;

/** 1 m in mil: a generous upper bound that still rejects unit mix-ups (e.g. nm). */
const MAX_LENGTH_MIL = 39_370;

const lengthMil = (what: string) =>
  z.number().finite().min(0).max(MAX_LENGTH_MIL).describe(`${what} in mil (>= 0).`);
const sizeMil = (what: string) =>
  z.number().finite().positive().max(MAX_LENGTH_MIL).describe(`${what} in mil (> 0).`);
const count = (min: number, max: number, what: string) =>
  z.number().int().min(min).max(max).describe(what);
const percentList = (what: string) =>
  z
    .array(z.number().finite().min(0).max(100))
    .min(1)
    .max(20)
    .describe(`${what}: percent of one board, one entry per stamp-hole group.`);
const cornerPositions = (what: string) =>
  z
    .array(z.tuple([lengthMil('x'), lengthMil('y')]))
    .length(4)
    .describe(`${what}: four [x, y] mil offsets from the outer frame (TL, TR, BL, BR).`);
const rotation = (what: string) =>
  z.number().finite().min(-360).max(360).describe(`${what} in degrees.`);

/** Every IPCB_PanelizeParam field, all optional; rows/columns map to native row/column. */
export const panelizeParamsSchema = z
  .object({
    rows: count(1, 50, 'Boards along Y (native row).').optional(),
    columns: count(1, 50, 'Boards along X (native column).').optional(),
    rowSpacing: lengthMil('Gap between rows').optional(),
    columnSpacing: lengthMil('Gap between columns').optional(),
    connectType: z
      .enum(PANELIZE_CONNECT_TYPES)
      .optional()
      .describe('vCut, stampHole, or vCutAndStampHole.'),
    stampHoleDirection: z
      .enum(PANELIZE_DIRECTIONS)
      .optional()
      .describe('Stamp-hole direction; only used with vCutAndStampHole.'),
    onlyOutline: z
      .boolean()
      .optional()
      .describe('Native default true. false copies the board contents into every cell.'),
    borderHeight: lengthMil('Rail height').optional(),
    borderAtTopBottom: z.boolean().optional().describe('Add top and bottom rails.'),
    borderAtLeftRight: z.boolean().optional().describe('Add left and right rails.'),
    borderRadius: lengthMil('Rail corner radius').optional(),
    useCustomSize: z.boolean().optional().describe('Use customWidth and customHeight.'),
    customWidth: sizeMil('Custom panel width').optional(),
    customHeight: sizeMil('Custom panel height').optional(),
    stampHoleDiameter: sizeMil('Stamp-hole diameter').optional(),
    stampHoleSpacing: lengthMil('Stamp-hole centre spacing').optional(),
    stampHolePerGroup: count(1, 100, 'Stamp holes per group.').optional(),
    stampPerRow: count(1, 20, 'Stamp-hole groups per horizontal break line.').optional(),
    stampPerColumn: count(1, 20, 'Stamp-hole groups per vertical break line.').optional(),
    centerPercentRow: percentList('Group positions on horizontal break lines').optional(),
    centerPercentCol: percentList('Group positions on vertical break lines').optional(),
    createPositionHole: z.boolean().optional().describe('Create tooling holes.'),
    positionHoleDiameter: sizeMil('Tooling-hole diameter').optional(),
    positionHolePosition: cornerPositions('Tooling-hole centres').optional(),
    createMark: z.boolean().optional().describe('Create fiducial marks.'),
    markDiameter: sizeMil('Fiducial diameter').optional(),
    markExpansion: lengthMil('Fiducial mask expansion').optional(),
    markPosition: cornerPositions('Fiducial centres').optional(),
    showVCutIndicator: z.boolean().optional().describe('Draw V-cut indicator lines.'),
    flipOrigin: z.boolean().optional().describe('Rotate the source board 180 degrees.'),
    flipX: z.boolean().optional().describe('Rotate boards 180 degrees along X.'),
    flipY: z.boolean().optional().describe('Rotate boards 180 degrees along Y.'),
    mirrorBoard: z.boolean().optional().describe('Build a top/bottom (mirror) panel.'),
    mirrorEvenRow: z.boolean().optional().describe('Flip even rows.'),
    mirrorEvenCol: z.boolean().optional().describe('Flip even columns.'),
    evenRowRotation: rotation('Even-row rotation').optional(),
    evenColRotation: rotation('Even-column rotation').optional(),
  })
  .strict();
export type PanelizeParamsInput = z.infer<typeof panelizeParamsSchema>;
export type NativePanelizeParams = Record<string, unknown>;

const INPUT_TO_NATIVE: Record<string, string> = { rows: 'row', columns: 'column' };

/** Input → native IPCB_PanelizeParam: rename rows/columns, drop omitted fields. */
export function toNativePanelizeParams(input: PanelizeParamsInput): NativePanelizeParams {
  const out: NativePanelizeParams = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[INPUT_TO_NATIVE[key] ?? key] = value;
  }
  return out;
}

function percentProblem(
  params: NativePanelizeParams,
  listKey: string,
  countKey: string,
): string | undefined {
  const list = params[listKey];
  const n = params[countKey];
  if (!Array.isArray(list) || typeof n !== 'number' || list.length === n) return undefined;
  return `INVALID_INPUT: ${listKey} has ${list.length} entries but ${countKey} is ${n}.`;
}

/** Cross-field errors that make the request inconsistent. */
export function panelizeParamProblems(params: NativePanelizeParams): string[] {
  return [
    percentProblem(params, 'centerPercentRow', 'stampPerRow'),
    percentProblem(params, 'centerPercentCol', 'stampPerColumn'),
  ].filter((p): p is string => p !== undefined);
}

/** Non-fatal notes: ignored fields and the onlyOutline:false content copy. */
export function panelizeParamWarnings(params: NativePanelizeParams): string[] {
  const warnings: string[] = [];
  if (params.onlyOutline === false) {
    warnings.push(
      'ONLY_OUTLINE_FALSE: the board contents (components, tracks, pours) are copied into every panel cell.',
    );
  }
  const custom = params.customWidth !== undefined || params.customHeight !== undefined;
  if (custom && params.useCustomSize !== true) {
    warnings.push(
      'CUSTOM_SIZE_IGNORED: customWidth/customHeight only apply when useCustomSize is true.',
    );
  }
  const connect = params.connectType;
  if (
    params.stampHoleDirection !== undefined &&
    connect !== undefined &&
    connect !== 'vCutAndStampHole'
  ) {
    warnings.push(
      'STAMP_DIRECTION_IGNORED: stampHoleDirection only applies to connectType vCutAndStampHole.',
    );
  }
  return warnings;
}

// ── create result ───────────────────────────────────────────────────────────

export type PanelizeCreateParse =
  | { kind: 'undefined' }
  | { kind: 'malformed'; reason: string; renderPrimitiveId?: string; primitiveIds: string[] }
  | { kind: 'ok'; renderPrimitiveId: string; primitiveIds: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.trim() === value;
}

function malformedReason(
  render: unknown,
  list: unknown,
  ids: string[],
  renderId: string | undefined,
): string | undefined {
  if (renderId === undefined) return 'renderPrimitiveId is not a non-empty string';
  if (!Array.isArray(list)) return 'primitiveIds is not an array';
  if (ids.length !== list.length) return 'primitiveIds contains a non-string or empty entry';
  if (new Set(ids).size !== ids.length) return 'primitiveIds contains duplicates';
  if (ids.includes(renderId)) return `renderPrimitiveId ${String(render)} is also listed`;
  return undefined;
}

/** Validate an IPCB_PanelizeCreateResult; keep any well-formed ids of a malformed one. */
export function parsePanelizeCreateResult(reply: unknown): PanelizeCreateParse {
  if (reply === undefined || reply === null) return { kind: 'undefined' };
  if (!isRecord(reply)) {
    return { kind: 'malformed', reason: `result is a ${typeof reply}`, primitiveIds: [] };
  }
  const render = reply.renderPrimitiveId;
  const list = reply.primitiveIds;
  const renderId = isIdString(render) ? render : undefined;
  const ids = Array.isArray(list) ? list.filter(isIdString) : [];
  const reason = malformedReason(render, list, ids, renderId);
  if (reason !== undefined) {
    return {
      kind: 'malformed',
      reason,
      ...(renderId !== undefined ? { renderPrimitiveId: renderId } : {}),
      primitiveIds: [...new Set(ids)],
    };
  }
  return { kind: 'ok', renderPrimitiveId: renderId as string, primitiveIds: ids };
}

/** Every distinct id a (possibly malformed) create result names. */
export function returnedIds(parsed: PanelizeCreateParse): string[] {
  if (parsed.kind === 'undefined') return [];
  const render = parsed.renderPrimitiveId !== undefined ? [parsed.renderPrimitiveId] : [];
  return [...new Set([...render, ...parsed.primitiveIds])];
}

export interface Ownership {
  /** Proven new: absent from a complete baseline. Only these may ever be deleted. */
  fresh: string[];
  /** Present in the baseline: never created by this call, never deleted. */
  stale: string[];
  /**
   * Freshness unproven, never deleted: absent from an incomplete baseline, or the panel render
   * primitive (no native inventory lists render primitives, so its freshness is never provable).
   */
  unproven: string[];
}

export function classifyOwnership(
  ids: readonly string[],
  baseline: { ids: ReadonlySet<string>; complete: boolean },
  renderPrimitiveId?: string,
): Ownership {
  const out: Ownership = { fresh: [], stale: [], unproven: [] };
  for (const id of ids) {
    if (baseline.ids.has(id)) out.stale.push(id);
    else if (baseline.complete && id !== renderPrimitiveId) out.fresh.push(id);
    else out.unproven.push(id);
  }
  return out;
}

/**
 * The one authoritative EPCB_PrimitiveType (d.ts ~9124) → primitive class mapping. Every class
 * here exposes getAllPrimitiveId() and delete() (d.ts 0.4.33): the baseline inventory reads
 * exactly these classes, and compensation deletes only through them. ComponentPad (no class of
 * its own) and panel render primitives (no type) are deliberately absent: never deleted.
 */
export const PRIMITIVE_TYPE_CLASS: Readonly<Record<string, string>> = Object.freeze({
  Arc: 'PCB_PrimitiveArc',
  Component: 'PCB_PrimitiveComponent',
  Pad: 'PCB_PrimitivePad',
  Polyline: 'PCB_PrimitivePolyline',
  Pour: 'PCB_PrimitivePour',
  Fill: 'PCB_PrimitiveFill',
  Region: 'PCB_PrimitiveRegion',
  Line: 'PCB_PrimitiveLine',
  Via: 'PCB_PrimitiveVia',
  Dimension: 'PCB_PrimitiveDimension',
  Image: 'PCB_PrimitiveImage',
  Object: 'PCB_PrimitiveObject',
  Poured: 'PCB_PrimitivePoured',
  String: 'PCB_PrimitiveString',
  Attribute: 'PCB_PrimitiveAttribute',
});

/** Classes whose getAllPrimitiveId() forms the baseline: derived, never listed separately. */
export const PANELIZE_INVENTORY_CLASSES: readonly string[] = Object.freeze([
  ...new Set(Object.values(PRIMITIVE_TYPE_CLASS)),
]);

/** Validate one getAllPrimitiveId() reply: an array of unique, non-blank, trimmed id strings. */
export function validateIdInventory(reply: unknown): { ids: string[] } | { problem: string } {
  if (!Array.isArray(reply)) return { problem: 'returned no array' };
  if (!reply.every(isIdString)) return { problem: 'returned a blank or malformed id' };
  if (new Set(reply).size !== reply.length) return { problem: 'returned a duplicate id' };
  return { ids: reply as string[] };
}

/**
 * Documented cross-class identity associations: a source Pour and its derived Poured share one
 * primitive id (live observation, docs/SAFETY_MODEL.md "POUR2 source e336 ... Poured e336").
 * Every other id listed by two classes is still malformed evidence (review R6 #11).
 */
const SHARED_ID_CLASS_PAIRS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['PCB_PrimitivePour', 'PCB_PrimitivePoured'] as const,
]);

/** True when classes a and b may legitimately list the same primitive id. */
export function sharedIdAllowed(a: string, b: string): boolean {
  return SHARED_ID_CLASS_PAIRS.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
}

/**
 * The first id of cls's (already per-class unique) inventory that another class also lists,
 * unless that pair of classes is a documented association; undefined when none conflicts.
 */
export function crossClassConflict(
  cls: string,
  ids: readonly string[],
  classes: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  for (const id of ids) {
    for (const [other, listed] of classes) {
      if (other !== cls && listed.has(id) && !sharedIdAllowed(cls, other)) return id;
    }
  }
  return undefined;
}

/**
 * Per-class inventory reconciliation: ids a class lists now but did not before (added) and ids
 * it listed before but no longer does (missing), each reported once. Comparing the union alone
 * would hide a shared id vanishing from just one of its classes.
 */
export function classInventoryDelta(
  baseline: ReadonlyMap<string, ReadonlySet<string>>,
  after: ReadonlyMap<string, ReadonlySet<string>>,
): { added: string[]; missing: string[] } {
  const added = new Set<string>();
  const missing = new Set<string>();
  const none: ReadonlySet<string> = new Set();
  for (const cls of new Set([...baseline.keys(), ...after.keys()])) {
    const before = baseline.get(cls) ?? none;
    const now = after.get(cls) ?? none;
    for (const id of now) if (!before.has(id)) added.add(id);
    for (const id of before) if (!now.has(id)) missing.add(id);
  }
  return { added: [...added], missing: [...missing] };
}

/** Baseline evidence per class: a class is present only when its read was complete and valid. */
export interface ClassBaseline {
  complete: boolean;
  classes: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface DeletionPlan {
  byClass: Map<string, string[]>;
  refused: string[];
}

function deletableClass(
  id: string,
  type: string | undefined,
  baseline: ClassBaseline,
): string | undefined {
  const cls = type !== undefined ? PRIMITIVE_TYPE_CLASS[type] : undefined;
  if (cls === undefined || !baseline.complete || !baseline.classes.has(cls)) return undefined;
  for (const ids of baseline.classes.values()) if (ids.has(id)) return undefined;
  return cls;
}

/**
 * Group typed ids by the class whose delete removes them. An id is deletable only when its type
 * maps to a class, that class has a complete validated baseline, and no baseline lists the id.
 */
export function planDeletion(
  types: ReadonlyMap<string, string | undefined>,
  baseline: ClassBaseline,
): DeletionPlan {
  const plan: DeletionPlan = { byClass: new Map(), refused: [] };
  for (const [id, type] of types) {
    const cls = deletableClass(id, type, baseline);
    if (cls === undefined) plan.refused.push(id);
    else plan.byClass.set(cls, [...(plan.byClass.get(cls) ?? []), id]);
  }
  return plan;
}

// ── render-primitive state comparison (modify) ──────────────────────────────

export type FieldVerdict = 'match' | 'mismatch' | 'unverifiable';
export interface FieldComparison {
  property: string;
  verdict: FieldVerdict;
}

const NUMBER_TOLERANCE = 1e-3;

/** Deep equality with a small numeric tolerance for native unit round-trips. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= NUMBER_TOLERANCE;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => valuesEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => valuesEqual(a[key], b[key]));
  }
  return a === b;
}

function capitalize(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/** A requested field as the state exposes it (getState_Row → Row, or the raw key). */
export function readField(
  state: Record<string, unknown>,
  key: string,
): { found: boolean; value?: unknown } {
  for (const candidate of [capitalize(key), key]) {
    if (Object.hasOwn(state, candidate)) return { found: true, value: state[candidate] };
  }
  return { found: false };
}

export function compareRequested(
  requested: NativePanelizeParams,
  after: Record<string, unknown> | undefined,
): FieldComparison[] {
  return Object.entries(requested).map(([property, value]) => {
    const read = after ? readField(after, property) : { found: false };
    // Null (an undefined getter), `ERROR:` and truncation markers are not read-backs (R6 #17).
    if (!read.found || !isObservableValue(read.value)) {
      return { property, verdict: 'unverifiable' as const };
    }
    return { property, verdict: valuesEqual(read.value, value) ? 'match' : 'mismatch' };
  });
}

export type ModifyJudgement =
  'verified' | 'unverified' | 'mismatch' | 'not_applied' | 'rejected_changed' | 'rejected_unknown';

/**
 * True only when both identified states were read, every listed property holds an observable
 * value in both (present, not null, not an `ERROR:`/truncation marker; review R6 #17), and the
 * states are equal: equality of states that hide the fields proves nothing.
 */
export function provesUnchanged(
  properties: readonly string[],
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean {
  if (before === undefined || after === undefined) return false;
  const observed = observedEqual(
    properties,
    (state, key) => readField(state, key).value,
    before,
    after,
    {
      equal: (_key, left, right) => valuesEqual(left, right),
    },
  );
  return observed && valuesEqual(before, after);
}

/**
 * Grade a modifyPanelize reply against the identified render-primitive state read before and
 * after. true: verified only when every requested field read back equal; any readable mismatch
 * is a mismatch; otherwise applied-but-unverified. Not true: a readable change is
 * rejected_changed; not_applied only when provesUnchanged; otherwise rejected_unknown.
 */
export function judgeModify(
  acknowledged: boolean,
  comparison: readonly FieldComparison[],
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): ModifyJudgement {
  if (acknowledged) {
    if (comparison.some((field) => field.verdict === 'mismatch')) return 'mismatch';
    const all = comparison.length > 0 && comparison.every((field) => field.verdict === 'match');
    return after !== undefined && all ? 'verified' : 'unverified';
  }
  if (before === undefined || after === undefined) return 'rejected_unknown';
  if (!valuesEqual(before, after)) return 'rejected_changed';
  const properties = comparison.map((field) => field.property);
  return provesUnchanged(properties, before, after) ? 'not_applied' : 'rejected_unknown';
}
