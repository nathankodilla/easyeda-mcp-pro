import { z } from 'zod';
import { isObservableValue, observedEqual } from './observable-value.js';

/**
 * Pure planning and read-back logic for the round-2 PCB editing tools
 * (modify / delete primitives, free pads, fills, pad-pair groups, netlist import).
 * Native contract: pro-api-types@0.4.33. Units are native PCB mil. No bridge access here.
 */

/** Read-back tolerance for native coordinates, widths and angles (mil / degrees). */
export const EDIT_TOLERANCE = 0.01;

export const PRIMITIVE_EDIT_KINDS = [
  'line',
  'arc',
  'via',
  'string',
  'region',
  'pour',
  'fill',
  'dimension',
  'pad',
  'polyline',
  'component',
] as const;
export type PrimitiveEditKind = (typeof PRIMITIVE_EDIT_KINDS)[number];

/** Components are never deleted by the primitive delete tool. */
export const DELETABLE_PRIMITIVE_KINDS = [
  'line',
  'arc',
  'via',
  'string',
  'region',
  'pour',
  'fill',
  'dimension',
  'pad',
  'polyline',
] as const;
export type DeletablePrimitiveKind = (typeof DELETABLE_PRIMITIVE_KINDS)[number];

/** Native class per kind (modify signatures: d.ts 28067, 19351, 31626, 31397, 30274,
 * 29778, 26927, 26679, 29316, 29537, 25591). */
export const PRIMITIVE_CLASS: Record<PrimitiveEditKind, string> = {
  line: 'PCB_PrimitiveLine',
  arc: 'PCB_PrimitiveArc',
  via: 'PCB_PrimitiveVia',
  string: 'PCB_PrimitiveString',
  region: 'PCB_PrimitiveRegion',
  pour: 'PCB_PrimitivePour',
  fill: 'PCB_PrimitiveFill',
  dimension: 'PCB_PrimitiveDimension',
  pad: 'PCB_PrimitivePad',
  polyline: 'PCB_PrimitivePolyline',
  component: 'PCB_PrimitiveComponent',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── layer predicates (EPCB_LayerId, d.ts 9425) ──────────────────────────────

const inRange = (value: number, min: number, max: number) => value >= min && value <= max;
const isInnerLayer = (layer: number) => inRange(layer, 15, 44);
const isCustomLayer = (layer: number) => inRange(layer, 71, 100);

/** TPCB_LayersOfCopper: TOP 1, BOTTOM 2, INNER 15-44. */
export function isCopperLayer(layer: number): boolean {
  return layer === 1 || layer === 2 || isInnerLayer(layer);
}
const LINE_EXTRA = new Set([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 56]);
/** TPCB_LayersOfLine (d.ts 17019). */
export function isLineLayer(layer: number): boolean {
  return isCopperLayer(layer) || isCustomLayer(layer) || LINE_EXTRA.has(layer);
}
const IMAGE_EXTRA = new Set([3, 4, 5, 6, 9, 10, 13, 14, 56]);
/** TPCB_LayersOfImage (d.ts 19458), used by strings. */
export function isStringLayer(layer: number): boolean {
  return isCopperLayer(layer) || isCustomLayer(layer) || IMAGE_EXTRA.has(layer);
}
/** TPCB_LayersOfRegion (d.ts 21417). */
export function isRegionLayer(layer: number): boolean {
  return isCopperLayer(layer) || layer === 12;
}
const FILL_EXTRA = new Set([3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14]);
/** TPCB_LayersOfFill (d.ts 21054); MULTI 12 is a cut-out (slot) fill. */
export function isFillLayer(layer: number): boolean {
  return isCopperLayer(layer) || isCustomLayer(layer) || FILL_EXTRA.has(layer);
}
const DIMENSION_EXTRA = new Set([3, 4, 13, 14]);
/** TPCB_LayersOfDimension (d.ts 25865). */
export function isDimensionLayer(layer: number): boolean {
  return isCustomLayer(layer) || DIMENSION_EXTRA.has(layer);
}

// ── schema fragments ────────────────────────────────────────────────────────

const mil = (label: string) => z.number().finite().describe(`${label} in native PCB mil.`);
const positiveMil = (label: string) =>
  z.number().finite().positive().describe(`${label} in native PCB mil, greater than 0.`);
const layerField = (predicate: (layer: number) => boolean, text: string) =>
  z
    .number()
    .int()
    .refine(predicate, { message: `layer must be ${text}.` })
    .describe(`Layer id: ${text}.`);
const netField = z.string().max(255).describe('Net name; an empty string clears the net.');
const lockField = z.boolean().describe('Primitive lock state.');
const angleField = z.number().finite().describe('Rotation in degrees.');
const nullableText = (label: string) =>
  z.string().max(255).nullable().describe(`${label}; null clears it.`);

export const POLYGON_COMMANDS = ['L', 'ARC', 'CARC', 'C', 'R', 'CIRCLE'] as const;
export const polygonSourceSchema = z
  .array(z.union([z.number().finite(), z.enum(POLYGON_COMMANDS)]))
  .min(3)
  .max(4096)
  .describe(
    'EasyEDA polygon source array in mil, for example R x y width height rotation round, ' +
      'or x1 y1 L x2 y2 ... (native polygon source convention).',
  );
export const polygonInputSchema = z
  .union([polygonSourceSchema, z.array(polygonSourceSchema).min(1).max(64)])
  .describe('One polygon source array, or an array of source arrays for a multi-contour polygon.');
export type PolygonInput = z.infer<typeof polygonInputSchema>;
/**
 * Region/pour/fill create and modify accept only IPCB_Polygon (d.ts 26861/29715/30211 and
 * the complexPolygon modify fields 26813/29654/30163): one contour, never a nested source.
 */
export const singlePolygonInputSchema = polygonSourceSchema.describe(
  'One polygon source array in mil (single contour; IPCB_Polygon). Multi-contour sources ' +
    'are rejected: the native API accepts only IPCB_Polygon here.',
);

const corner = z
  .number()
  .min(0)
  .max(100)
  .default(0)
  .describe(
    'Corner rounding RATIO, not a radius: radius = cornerRatio x min(width, height) / 200; ' +
      '100 makes a capsule.',
  );

export const padShapeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ellipse'),
    width: positiveMil('Width'),
    height: positiveMil('Height'),
  }),
  z.strictObject({
    type: z.literal('oval'),
    width: positiveMil('Width'),
    height: positiveMil('Height'),
  }),
  z.strictObject({
    type: z.literal('rect'),
    width: positiveMil('Width'),
    height: positiveMil('Height'),
    cornerRatio: corner,
  }),
  z.strictObject({
    type: z.literal('regular_polygon'),
    diameter: positiveMil('Diameter'),
    sides: z.number().int().min(3).max(64).describe('Number of sides, 3 or more.'),
  }),
  z.strictObject({ type: z.literal('polygon'), source: polygonInputSchema }),
]);
export type PadShapeInput = z.infer<typeof padShapeSchema>;

export const padHoleSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('round'), diameter: positiveMil('Hole diameter') }),
  z.strictObject({ type: z.literal('square'), side: positiveMil('Square hole side') }),
  z
    .strictObject({
      type: z.literal('slot'),
      width: positiveMil('Slot width (the native tuple diameter)'),
      length: positiveMil('Overall slot length, at least the width'),
    })
    .refine((hole) => hole.length >= hole.width, {
      message: 'slot length must be at least the slot width.',
    }),
  z
    .strictObject({
      type: z.literal('round_rect'),
      width: positiveMil('Hole width'),
      length: positiveMil('Hole length'),
      cornerRadius: z.number().finite().min(0).describe('Corner radius in mil (a radius).'),
    })
    .refine((hole) => hole.cornerRadius <= Math.min(hole.width, hole.length) / 2, {
      message: 'cornerRadius must not exceed half of the smaller hole side.',
    }),
]);
export type PadHoleInput = z.infer<typeof padHoleSchema>;

const maskSchema = z
  .strictObject({
    topSolderMask: z.number().finite().optional(),
    bottomSolderMask: z.number().finite().optional(),
    topPasteMask: z.number().finite().optional(),
    bottomPasteMask: z.number().finite().optional(),
  })
  .nullable()
  .describe('Solder/paste mask expansion in mil; null follows the design rules.');
const viaMaskSchema = z
  .strictObject({
    topSolderMask: z.number().finite().optional(),
    bottomSolderMask: z.number().finite().optional(),
  })
  .nullable()
  .describe('Via solder mask expansion in mil; null follows the design rules.');
const heatWeldingSchema = z
  .strictObject({
    connectionMethod: z.enum(['Divergent', 'Direct-connected', 'Non-connected']),
    divergenceSpacing: z.number().finite().optional(),
    divergenceLineWidth: z.number().finite().optional(),
    divergenceAngle: z.number().finite().optional(),
  })
  .nullable()
  .describe('Thermal relief options; null clears them.');

const nonEmpty = (value: Record<string, unknown>) =>
  Object.values(value).some((entry) => entry !== undefined);
const NON_EMPTY = { message: 'properties must set at least one field.' };

const arcAngle = z
  .number()
  .finite()
  .refine((angle) => angle !== 0 && Math.abs(angle) < 360, {
    message: 'arcAngle must satisfy 0 < |arcAngle| < 360.',
  })
  .describe('Arc sweep in degrees.');

/** Per-kind modify properties, field-for-field from IPCB_Primitive*ModifyOptions. */
/** Coordinate count per EPCB_PrimitiveDimensionType (d.ts TPCB_PrimitiveDimensionCoordinateSet). */
export const DIMENSION_COORDINATE_COUNTS: ReadonlyMap<string, number> = new Map([
  ['Length Dimension', 8],
  ['Radius Dimension', 6],
  ['Protractor Dimension', 6],
]);

/**
 * Validate a dimension edit's coordinate set against the effective dimension type: the patch's
 * type, else the existing primitive's (`existing` is its native state). A type change without
 * new coordinates is checked against the existing set. Undefined when valid or not touched.
 */
export function dimensionCoordinateProblem(
  patch: { dimensionType?: unknown; coordinateSet?: unknown },
  existing?: Record<string, unknown>,
): string | undefined {
  if (patch.dimensionType === undefined && patch.coordinateSet === undefined) return undefined;
  const type = patch.dimensionType ?? existing?.DimensionType;
  const set = patch.coordinateSet ?? existing?.CoordinateSet;
  const expected = typeof type === 'string' ? DIMENSION_COORDINATE_COUNTS.get(type) : undefined;
  if (expected === undefined) {
    return `DIMENSION_TYPE_UNKNOWN: the dimension type ${JSON.stringify(type) ?? 'undefined'} is not readable, so the coordinate set cannot be validated.`;
  }
  if (!Array.isArray(set)) {
    return `DIMENSION_COORDINATES_UNREADABLE: the existing coordinate set is not readable; supply coordinateSet with ${expected} numbers.`;
  }
  return set.length === expected
    ? undefined
    : `DIMENSION_COORDINATES_INVALID: a ${String(type)} needs ${expected} coordinates, got ${set.length}.`;
}

export const PRIMITIVE_PROPERTY_SCHEMAS = {
  line: z
    .strictObject({
      net: netField.optional(),
      layer: layerField(isLineLayer, 'a TPCB_LayersOfLine id').optional(),
      startX: mil('Start X').optional(),
      startY: mil('Start Y').optional(),
      endX: mil('End X').optional(),
      endY: mil('End Y').optional(),
      lineWidth: positiveMil('Line width').optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  arc: z
    .strictObject({
      net: netField.optional(),
      layer: layerField(isLineLayer, 'a TPCB_LayersOfLine id').optional(),
      startX: mil('Start X').optional(),
      startY: mil('Start Y').optional(),
      endX: mil('End X').optional(),
      endY: mil('End Y').optional(),
      arcAngle: arcAngle.optional(),
      lineWidth: positiveMil('Line width').optional(),
      interactiveMode: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .describe('1 two-point arc, 2 centre arc.'),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  via: z
    .strictObject({
      net: netField.optional(),
      x: mil('X').optional(),
      y: mil('Y').optional(),
      holeDiameter: positiveMil('Hole diameter').optional(),
      diameter: positiveMil('Outer diameter').optional(),
      viaType: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .optional()
        .describe('0 through, 1 blind/buried, 2 stitching.'),
      designRuleBlindViaName: nullableText('Blind via rule name').optional(),
      solderMaskExpansion: viaMaskSchema.optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  string: z
    .strictObject({
      layer: layerField(isStringLayer, 'a TPCB_LayersOfImage id').optional(),
      x: mil('X').optional(),
      y: mil('Y').optional(),
      text: z.string().min(1).max(1024).optional(),
      fontFamily: z.string().min(1).max(128).optional(),
      fontSize: positiveMil('Font size').optional(),
      lineWidth: positiveMil('Stroke width').optional(),
      alignMode: z
        .number()
        .int()
        .min(1)
        .max(9)
        .optional()
        .describe('1-9: left-top .. right-bottom.'),
      rotation: angleField.optional(),
      reverse: z.boolean().optional(),
      expansion: z.number().finite().optional(),
      mirror: z.boolean().optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  region: z
    .strictObject({
      layer: layerField(isRegionLayer, 'TOP 1, BOTTOM 2, INNER 15-44 or MULTI 12').optional(),
      complexPolygon: singlePolygonInputSchema.optional(),
      ruleType: z
        .array(
          z.union([
            z.literal(2),
            z.literal(5),
            z.literal(6),
            z.literal(7),
            z.literal(8),
            z.literal(9),
          ]),
        )
        .min(1)
        .max(6)
        .optional()
        .describe('EPCB_PrimitiveRegionRuleType values: 2, 5, 6, 7, 8, 9.'),
      regionName: z.string().max(200).optional(),
      lineWidth: positiveMil('Outline width').optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  pour: z
    .strictObject({
      net: netField.optional(),
      layer: layerField(isCopperLayer, 'a copper layer id').optional(),
      complexPolygon: singlePolygonInputSchema.optional(),
      pourFillMethod: z.enum(['45grid', '90grid', 'solid']).optional(),
      preserveSilos: z.boolean().optional(),
      pourName: z.string().max(200).optional(),
      pourPriority: z.number().int().min(0).max(1000).optional(),
      lineWidth: positiveMil('Outline width').optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  fill: z
    .strictObject({
      layer: layerField(isFillLayer, 'a TPCB_LayersOfFill id').optional(),
      complexPolygon: singlePolygonInputSchema.optional(),
      net: netField.optional(),
      fillMode: z
        .literal(0)
        .optional()
        .describe('EPCB_PrimitiveFillMode SOLID = 0; mesh and inner-plane modes are reserved.'),
      lineWidth: positiveMil('Outline width').optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  dimension: z
    .strictObject({
      dimensionType: z
        .enum(['Length Dimension', 'Radius Dimension', 'Protractor Dimension'])
        .optional(),
      coordinateSet: z
        .array(z.number().finite())
        .refine((set) => set.length === 6 || set.length === 8, {
          message: 'coordinateSet must hold 6 or 8 numbers.',
        })
        .optional()
        .describe(
          'Length Dimension: 8 numbers; Radius and Protractor Dimension: 6. Checked against the existing type when dimensionType is omitted.',
        ),
      layer: layerField(
        isDimensionLayer,
        'silkscreen 3/4, document 13, mechanical 14 or custom',
      ).optional(),
      unit: z.enum(['mm', 'cm', 'inch', 'mil']).optional(),
      lineWidth: positiveMil('Line width').optional(),
      precision: z.number().int().min(0).max(4).optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY)
    .refine(
      (props) =>
        props.dimensionType === undefined ||
        props.coordinateSet === undefined ||
        dimensionCoordinateProblem(props) === undefined,
      {
        message:
          'coordinateSet must hold 8 numbers for a Length Dimension and 6 for a Radius or Protractor Dimension.',
        path: ['coordinateSet'],
      },
    ),
  pad: z
    .strictObject({
      layer: z
        .union([z.literal(1), z.literal(2), z.literal(12)])
        .optional()
        .describe('TOP 1, BOTTOM 2, MULTI 12.'),
      padNumber: z.string().min(1).max(64).optional(),
      x: mil('X').optional(),
      y: mil('Y').optional(),
      rotation: angleField.optional(),
      pad: padShapeSchema.optional(),
      net: netField.optional(),
      hole: padHoleSchema.nullable().optional(),
      holeOffsetX: mil('Hole offset X').optional(),
      holeOffsetY: mil('Hole offset Y').optional(),
      holeRotation: angleField.optional(),
      metallization: z.boolean().optional().describe('Plated hole wall.'),
      solderMaskAndPasteMaskExpansion: maskSchema.optional(),
      heatWelding: heatWeldingSchema.optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  polyline: z
    .strictObject({
      net: netField.optional(),
      layer: layerField(isLineLayer, 'a TPCB_LayersOfLine id').optional(),
      polygon: polygonSourceSchema.optional(),
      lineWidth: positiveMil('Line width').optional(),
      primitiveLock: lockField.optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
  component: z
    .strictObject({
      primitiveLock: lockField.optional(),
      addIntoBom: z.boolean().optional(),
      designator: nullableText('Designator').optional(),
      name: nullableText('Name').optional(),
      manufacturer: nullableText('Manufacturer').optional(),
      manufacturerId: nullableText('Manufacturer part id').optional(),
      supplier: nullableText('Supplier').optional(),
      supplierId: nullableText('Supplier part id').optional(),
    })
    .refine(nonEmpty, NON_EMPTY),
} as const;

// ── native conversion ───────────────────────────────────────────────────────

const POLYGON_KEYS = new Set(['complexPolygon', 'polygon']);

function isNestedSource(source: PolygonInput | readonly unknown[]): boolean {
  return Array.isArray(source[0]);
}

/**
 * api.call tagged polygon argument: the extension builds the IPCB_Polygon natively. Every
 * caller (region/pour/fill/polyline) takes IPCB_Polygon only, so a nested multi-contour
 * source is refused rather than sent as IPCB_ComplexPolygon.
 */
export function taggedPolygon(source: PolygonInput | readonly unknown[]): Record<string, unknown> {
  if (isNestedSource(source)) {
    throw new Error('Multi-contour polygon sources are not accepted: native expects IPCB_Polygon.');
  }
  return { $polygon: source };
}

const PAD_SHAPE_TUPLES: {
  [K in PadShapeInput['type']]: (shape: Extract<PadShapeInput, { type: K }>) => unknown[];
} = {
  ellipse: (s) => ['ELLIPSE', s.width, s.height],
  oval: (s) => ['OVAL', s.width, s.height],
  rect: (s) => ['RECT', s.width, s.height, s.cornerRatio],
  regular_polygon: (s) => ['NGON', s.diameter, s.sides],
  polygon: (s) => ['POLYGON', s.source],
};

/** TPCB_PrimitivePadShape tuple (d.ts 9931): RECT's 4th element is a 1/200 ratio. */
export function padShapeTuple(shape: PadShapeInput): unknown[] {
  const build = PAD_SHAPE_TUPLES[shape.type] as (s: PadShapeInput) => unknown[];
  return build(shape);
}

const PAD_HOLE_TUPLES: {
  [K in PadHoleInput['type']]: (hole: Extract<PadHoleInput, { type: K }>) => unknown[];
} = {
  round: (h) => ['ROUND', h.diameter],
  square: (h) => ['RECT', h.side],
  slot: (h) => ['SLOT', h.width, h.length],
  round_rect: (h) => ['ROUND_RECT', h.width, h.length, h.cornerRadius],
};

/** TPCB_PrimitivePadHole tuple (d.ts 10029): SLOT is [SLOT, width, length]. */
export function padHoleTuple(hole: PadHoleInput): unknown[] {
  const build = PAD_HOLE_TUPLES[hole.type] as (h: PadHoleInput) => unknown[];
  return build(hole);
}

function nativeValue(key: string, value: unknown): unknown {
  if (POLYGON_KEYS.has(key)) return taggedPolygon(value as PolygonInput);
  if (key === 'pad') return padShapeTuple(value as PadShapeInput);
  if (key === 'hole') return value === null ? null : padHoleTuple(value as PadHoleInput);
  return value;
}

/** Native modify options object: tuples built, polygons tagged, undefined dropped. */
export function toNativeProperties(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) out[key] = nativeValue(key, value);
  }
  return out;
}

/** getState_* name for an options key: startX → StartX. */
export function stateKey(optionKey: string): string {
  return optionKey.charAt(0).toUpperCase() + optionKey.slice(1);
}

// ── value comparison ────────────────────────────────────────────────────────

const ANGLE_KEYS = new Set(['rotation', 'holeRotation']);
const SET_KEYS = new Set(['ruleType']);

function numbersMatch(expected: number, actual: number, angular: boolean): boolean {
  if (!angular) return Math.abs(actual - expected) <= EDIT_TOLERANCE;
  const delta = Math.abs(((((actual - expected) % 360) + 540) % 360) - 180);
  return delta <= EDIT_TOLERANCE;
}

function sortedCopy(values: readonly unknown[]): unknown[] {
  return [...values].sort((a, b) => String(a).localeCompare(String(b)));
}

function arraysMatch(expected: readonly unknown[], actual: unknown, key: string): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const [want, have] = SET_KEYS.has(key)
    ? [sortedCopy(expected), sortedCopy(actual)]
    : [expected, actual];
  return want.every((value, index) => valuesMatch(value, have[index], ''));
}

function recordSubsetMatches(expected: Record<string, unknown>, actual: unknown): boolean {
  if (!isRecord(actual)) return false;
  return Object.entries(expected).every(
    ([key, value]) => value === undefined || valuesMatch(value, actual[key], key),
  );
}

const isBlank = (value: unknown) => value === null || value === undefined || value === '';

/** Tolerant structural match of a requested native value against a read-back value. */
export function valuesMatch(expected: unknown, actual: unknown, key = ''): boolean {
  if (typeof expected === 'number') {
    return typeof actual === 'number' && numbersMatch(expected, actual, ANGLE_KEYS.has(key));
  }
  if (expected === null || expected === '') return isBlank(actual);
  if (Array.isArray(expected)) return arraysMatch(expected, actual, key);
  if (isRecord(expected)) return recordSubsetMatches(expected, actual);
  return expected === actual;
}

function strictComplex(source: readonly unknown[]): unknown[] {
  return isNestedSource(source) ? [...source] : [source];
}

/** Polygon source from a tagged argument, a raw source or a normalised IPCB_Polygon /
 * IPCB_ComplexPolygon (own fields polygon / complexPolygon). Undefined when unreadable. */
export function polygonSourceOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return undefined;
  for (const key of ['$polygon', '$complexPolygon', 'polygon', 'complexPolygon', 'source']) {
    if (Array.isArray(value[key])) return value[key] as unknown[];
  }
  return undefined;
}

function polygonsMatch(a: readonly unknown[], b: readonly unknown[]): boolean {
  return valuesMatch(strictComplex(a), strictComplex(b));
}

export type FieldVerdict = 'match' | 'unchanged' | 'mismatch' | 'unverifiable';

function polygonVerdict(requested: unknown, before: unknown, after: unknown): FieldVerdict {
  const want = polygonSourceOf(requested);
  const have = polygonSourceOf(after);
  if (!want || !have) return 'unverifiable';
  if (polygonsMatch(want, have)) return 'match';
  const prior = polygonSourceOf(before);
  // A different but changed source may be native normalisation: never claim a mismatch.
  return prior && polygonsMatch(prior, have) ? 'unchanged' : 'unverifiable';
}

function stateValuesEqual(key: string, a: unknown, b: unknown): boolean {
  if (POLYGON_KEYS.has(key)) {
    const left = polygonSourceOf(a);
    const right = polygonSourceOf(b);
    return left !== undefined && right !== undefined && polygonsMatch(left, right);
  }
  if (a === undefined || a === null) return isBlank(b);
  return valuesMatch(a, b, key);
}

/** One requested property against the before/after states. */
export function fieldVerdict(
  key: string,
  requested: unknown,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  kind: PrimitiveEditKind,
): FieldVerdict {
  const name = stateKey(key);
  // A hidden, null-for-undefined, getter-error or truncated read-back proves nothing (R6 #17);
  // null is an observation only where this class's getter is declared nullable (R7 #11).
  if (!isObservableValue(after[name], isNullableField(kind, key))) return 'unverifiable';
  if (POLYGON_KEYS.has(key)) return polygonVerdict(requested, before?.[name], after[name]);
  if (valuesMatch(requested, after[name], key)) return 'match';
  if (before && requestedStateEqual([key], before, after, kind)) return 'unchanged';
  return 'mismatch';
}

export interface FieldComparison {
  property: string;
  verdict: FieldVerdict;
}

export interface EditComparison {
  fields: FieldComparison[];
  /** Properties that did not take the requested value (mismatch or unchanged). */
  mismatches: string[];
  /** Properties whose read-back could not prove the requested value. */
  unverifiable: string[];
}

/** Compare every requested native property (before is undefined for creates). */
export function compareEdit(
  nativeProps: Record<string, unknown>,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  kind: PrimitiveEditKind,
): EditComparison {
  const fields = Object.entries(nativeProps).map(([property, requested]) => ({
    property,
    verdict: fieldVerdict(property, requested, before, after, kind),
  }));
  return {
    fields,
    mismatches: fields
      .filter((f) => f.verdict === 'mismatch' || f.verdict === 'unchanged')
      .map((f) => f.property),
    unverifiable: fields.filter((f) => f.verdict === 'unverifiable').map((f) => f.property),
  };
}

/**
 * True when both states agree on every requested property (post == pre), and every requested
 * property is observable in both: a missing field, a getter error, a truncation marker, or a null
 * on a field this primitive class does not declare nullable is never evidence of equality
 * (review R6 #17, R7 #11).
 */
export function requestedStateEqual(
  keys: readonly string[],
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  kind: PrimitiveEditKind,
): boolean {
  return observedEqual(keys, (state, key) => state[stateKey(key)], a, b, {
    equal: stateValuesEqual,
    nullable: (key) => isNullableField(kind, key),
  });
}

/** Requested properties only, as read back (keeps outputs small). */
export function pickRequestedState(
  keys: readonly string[],
  state: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    ['PrimitiveId', ...keys.map(stateKey)].map((name) => [name, state[name] ?? null]),
  );
}

// ── restore from snapshot ───────────────────────────────────────────────────

/**
 * Modify keys whose native getter legitimately returns null/undefined, per primitive class
 * (pro-api-types-0.4.33.d.ts). The extension serialises an undefined getter result as null, so
 * a null read-back is an observation only where the d.ts declares the getter nullable:
 * IPCB_PrimitiveVia getState_DesignRuleBlindViaName/SolderMaskExpansion (17281/17310),
 * IPCB_PrimitiveRegion getState_RegionName (21603), IPCB_PrimitiveFill getState_Net (22995),
 * IPCB_PrimitivePad getState_Net/Hole/SolderMaskAndPasteMaskExpansion/HeatWelding
 * (10370/10395/10555/10579) and the IPCB_PrimitiveComponent text getters (24534-24685).
 * Line, arc, via, pour and polyline getState_Net and pour getState_PourName return string
 * (17144, 17821, 18523, 22152, 22278, 23595): a null there is an unavailable getter (R7 #11).
 */
const NULLABLE_FIELDS: Record<PrimitiveEditKind, ReadonlySet<string>> = {
  line: new Set(),
  arc: new Set(),
  via: new Set(['designRuleBlindViaName', 'solderMaskExpansion']),
  string: new Set(),
  region: new Set(['regionName']),
  pour: new Set(),
  fill: new Set(['net']),
  dimension: new Set(),
  pad: new Set(['net', 'hole', 'solderMaskAndPasteMaskExpansion', 'heatWelding']),
  polyline: new Set(),
  component: new Set([
    'designator',
    'name',
    'manufacturer',
    'manufacturerId',
    'supplier',
    'supplierId',
  ]),
};
/**
 * Nullable getters whose modify option accepts only a string (d.ts 29188, 30167, 26815):
 * an observed "no value" is put back as the empty string, the documented clear.
 */
const EMPTY_STRING_KEYS = new Set(['net', 'regionName']);

/** A null read-back of this kind's modify key is a legitimate value, not an unavailable getter. */
export function isNullableField(kind: PrimitiveEditKind, key: string): boolean {
  return NULLABLE_FIELDS[kind].has(key);
}

type RestoreValue = { ok: true; value: unknown } | { ok: false };

/** A flat source, or the only contour of a one-element nested source; else undefined. */
function singleContour(source: unknown[] | undefined): unknown[] | undefined {
  if (!source || !isNestedSource(source)) return source;
  return source.length === 1 && Array.isArray(source[0]) ? (source[0] as unknown[]) : undefined;
}

/**
 * The modify value that puts key back to its observed before value. Never manufactured: a
 * missing field, a getter error, a truncation marker or a null from a non-nullable getter is
 * not an observation, so nothing is restored from it (R7 #11).
 */
function restoreValue(kind: PrimitiveEditKind, key: string, value: unknown): RestoreValue {
  const nullable = isNullableField(kind, key);
  if (!isObservableValue(value, nullable)) return { ok: false };
  if (POLYGON_KEYS.has(key)) {
    const source = singleContour(polygonSourceOf(value));
    // A multi-contour before-state cannot be restored through an IPCB_Polygon argument.
    return source ? { ok: true, value: taggedPolygon(source) } : { ok: false };
  }
  if (value === null) return { ok: true, value: EMPTY_STRING_KEYS.has(key) ? '' : null };
  return { ok: true, value };
}

/**
 * Modify options that put the requested keys back to their before-state values. `missing`
 * lists keys without an observable before value: the caller must not restore at all then.
 */
export function restoreProperties(
  keys: readonly string[],
  before: Record<string, unknown>,
  kind: PrimitiveEditKind,
): { properties: Record<string, unknown>; missing: string[] } {
  const properties: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const key of keys) {
    const restored = restoreValue(kind, key, before[stateKey(key)]);
    if (restored.ok) properties[key] = restored.value;
    else missing.push(key);
  }
  return { properties, missing };
}

// ── deletion read-back ──────────────────────────────────────────────────────

export type DeletionStatus = 'deleted' | 'present' | 'unreadable';

export interface DeletionClassification {
  statuses: Record<string, DeletionStatus>;
  /** Every non-target id from before is still listed (an empty/failed list is not proof). */
  inventoryConsistent: boolean;
}

/**
 * Per-id deletion status from the before/after id inventories plus ids a direct get still
 * returned. Absence counts as deletion only when the after inventory was readable and kept
 * every untouched id.
 */
export function classifyDeletion(
  targets: readonly string[],
  beforeIds: ReadonlySet<string>,
  afterIds: ReadonlySet<string> | undefined,
  stillReturned: ReadonlySet<string>,
): DeletionClassification {
  const targetSet = new Set(targets);
  const inventoryConsistent =
    afterIds !== undefined && [...beforeIds].every((id) => targetSet.has(id) || afterIds.has(id));
  const statuses: Record<string, DeletionStatus> = {};
  for (const id of targets) {
    if (afterIds?.has(id) || stillReturned.has(id)) statuses[id] = 'present';
    else statuses[id] = inventoryConsistent ? 'deleted' : 'unreadable';
  }
  return { statuses, inventoryConsistent };
}

/** Static checks for a delete request. */
export function validateDeleteRequest(ids: readonly string[], expectedCount: number): string[] {
  const problems: string[] = [];
  if (new Set(ids).size !== ids.length)
    problems.push('DUPLICATE_IDS: primitiveIds must be unique.');
  if (expectedCount !== ids.length) {
    problems.push(
      `EXPECTED_COUNT_MISMATCH: expectedCount ${expectedCount} differs from ${ids.length} primitiveIds.`,
    );
  }
  return problems;
}

// ── netlist import ──────────────────────────────────────────────────────────

export const NETLIST_TYPES = [
  'EasyEDA',
  'JLCEDA',
  'Allegro',
  'PADS',
  'Protel2',
  'DISA',
  'DSNET',
] as const;
export type NetlistType = (typeof NETLIST_TYPES)[number];

export function normalizeNetlistText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export interface NameSetDiff {
  added: string[];
  removed: string[];
  unchangedCount: number;
}

export function diffNameSets(before: readonly string[], after: readonly string[]): NameSetDiff {
  const prior = new Set(before);
  const next = new Set(after);
  return {
    added: [...next].filter((name) => !prior.has(name)).sort(),
    removed: [...prior].filter((name) => !next.has(name)).sort(),
    unchangedCount: [...next].filter((name) => prior.has(name)).length,
  };
}

export function nameSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const diff = diffNameSets(a, b);
  return diff.added.length === 0 && diff.removed.length === 0;
}

// ── pad-pair groups (PCB_Drc, d.ts 13227-13299) ─────────────────────────────

export type PadPair = [string, string];
export interface PadPairGroup {
  name: string;
  padPairs: PadPair[];
}
export type PadPairAction = 'create' | 'delete' | 'rename' | 'add_pairs' | 'remove_pairs';
export interface PadPairRequest {
  action: PadPairAction;
  name: string;
  newName?: string;
  pairs?: PadPair[];
}

const isPair = (value: unknown): value is PadPair =>
  Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === 'string');

/** IPCB_PadPairGroupItem[] or undefined when the shape is unexpected. */
export function normalizePadPairGroups(value: unknown): PadPairGroup[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const groups: PadPairGroup[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== 'string' || !Array.isArray(item.padPairs)) {
      return undefined;
    }
    if (!item.padPairs.every(isPair)) return undefined;
    groups.push({ name: item.name, padPairs: item.padPairs as PadPair[] });
  }
  return groups;
}

/** Pairs are unordered for comparison. */
export function padPairKey(pair: PadPair): string {
  return [...pair].sort().join('\u0000');
}

function pairKeys(pairs: readonly PadPair[]): Set<string> {
  return new Set(pairs.map(padPairKey));
}

const PAIR_ACTIONS = new Set<PadPairAction>(['add_pairs', 'remove_pairs']);

export function validatePadPairRequest(req: PadPairRequest): string[] {
  const problems: string[] = [];
  const pairs = req.pairs ?? [];
  if (req.action === 'rename' && !req.newName)
    problems.push('MISSING_NEW_NAME: rename needs newName.');
  if (req.action === 'rename' && req.newName === req.name) {
    problems.push('SAME_NAME: newName equals name.');
  }
  if (PAIR_ACTIONS.has(req.action) && pairs.length === 0) {
    problems.push(`MISSING_PAIRS: ${req.action} needs at least one pair.`);
  }
  if (pairs.some(([a, b]) => a === b))
    problems.push('INVALID_PAIR: a pair joins two different pads.');
  if (pairKeys(pairs).size !== pairs.length)
    problems.push('DUPLICATE_PAIRS: pairs must be unique.');
  return problems;
}

function findGroup(groups: readonly PadPairGroup[], name: string): PadPairGroup | undefined {
  return groups.find((group) => group.name === name);
}

export function preflightPadPair(req: PadPairRequest, groups: readonly PadPairGroup[]): string[] {
  const existing = findGroup(groups, req.name);
  if (req.action === 'create') {
    return existing ? [`GROUP_EXISTS: pad-pair group "${req.name}" already exists.`] : [];
  }
  if (!existing) return [`GROUP_NOT_FOUND: pad-pair group "${req.name}" does not exist.`];
  if (req.action === 'rename' && req.newName && findGroup(groups, req.newName)) {
    return [`GROUP_EXISTS: pad-pair group "${req.newName}" already exists.`];
  }
  const keys = pairKeys(existing.padPairs);
  const pairs = req.pairs ?? [];
  if (req.action === 'add_pairs' && pairs.some((pair) => keys.has(padPairKey(pair)))) {
    return ['PAIR_EXISTS: a requested pair is already in the group.'];
  }
  if (req.action === 'remove_pairs' && pairs.some((pair) => !keys.has(padPairKey(pair)))) {
    return ['PAIR_NOT_FOUND: a requested pair is not in the group.'];
  }
  return [];
}

export interface NativeStep {
  path: string;
  args: unknown[];
}

export function planPadPairStep(req: PadPairRequest): NativeStep {
  const pairs = req.pairs ?? [];
  const steps: Record<PadPairAction, NativeStep> = {
    create: { path: 'PCB_Drc.createPadPairGroup', args: [req.name, pairs] },
    delete: { path: 'PCB_Drc.deletePadPairGroup', args: [req.name] },
    rename: { path: 'PCB_Drc.modifyPadPairGroupName', args: [req.name, req.newName] },
    add_pairs: { path: 'PCB_Drc.addPadPairToPadPairGroup', args: [req.name, pairs] },
    remove_pairs: { path: 'PCB_Drc.removePadPairFromPadPairGroup', args: [req.name, pairs] },
  };
  return steps[req.action];
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

function expectedPairKeys(req: PadPairRequest, before: PadPairGroup | undefined): Set<string> {
  const prior = pairKeys(before?.padPairs ?? []);
  const requested = pairKeys(req.pairs ?? []);
  if (req.action === 'create') return requested;
  if (req.action === 'add_pairs') return new Set([...prior, ...requested]);
  if (req.action === 'remove_pairs') return new Set([...prior].filter((k) => !requested.has(k)));
  return prior;
}

/** Same group names with the same (unordered) pairs. */
export function padPairGroupsEqual(
  a: readonly PadPairGroup[],
  b: readonly PadPairGroup[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((group) => {
    const other = findGroup(b, group.name);
    return other !== undefined && sameKeys(pairKeys(group.padPairs), pairKeys(other.padPairs));
  });
}

/** Read-back mismatches (empty = verified). */
export function checkPadPairReadBack(
  req: PadPairRequest,
  before: readonly PadPairGroup[],
  after: readonly PadPairGroup[],
): string[] {
  const prior = findGroup(before, req.name);
  if (req.action === 'delete') {
    return findGroup(after, req.name) ? [`group "${req.name}" is still present.`] : [];
  }
  const targetName = req.action === 'rename' ? (req.newName ?? req.name) : req.name;
  const target = findGroup(after, targetName);
  if (!target) return [`group "${targetName}" is not present after the write.`];
  const problems: string[] = [];
  if (req.action === 'rename' && findGroup(after, req.name)) {
    problems.push(`old group name "${req.name}" is still present.`);
  }
  if (!sameKeys(pairKeys(target.padPairs), expectedPairKeys(req, prior))) {
    problems.push(`group "${targetName}" pad pairs differ from the expected set.`);
  }
  return problems;
}
