import { z } from 'zod';
import { rectRoundRatio, toMil, type FootprintLengthUnit } from './units.js';

/** Footprint/symbol editor input schemas and pure builders for the extension's native
 * descriptors (library.editorApply). Pure module: no tools/bridge imports. */

const LIMIT = 100_000;
const coord = z.number().finite().min(-LIMIT).max(LIMIT);
const size = z.number().finite().positive().max(LIMIT);
const nonNegative = z.number().finite().min(0).max(LIMIT);
const rotation = z.number().finite().min(-360).max(360).default(0);
const quarterTurn = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);

const hasNoControl = (value: string) =>
  !Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const label = (max: number) =>
  z.string().min(1).max(max).refine(hasNoControl, 'Control characters are not allowed.');

export const libraryItemIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, 'Use the library item or library UUID.');
export const editorKindSchema = z.enum(['footprint', 'symbol']);
export const editorTargetSchema = z.strictObject({
  kind: editorKindSchema,
  uuid: libraryItemIdSchema,
  libraryUuid: libraryItemIdSchema,
});
export type EditorTarget = z.infer<typeof editorTargetSchema>;

// ── Footprint primitives (mil or mm; converted to mil) ───────────────────────

/** Graphic layers accepted by PCB_PrimitiveLine/Arc/String (TPCB_LayersOfLine/Image). */
export const FOOTPRINT_GRAPHIC_LAYERS = {
  top_silk: 3,
  bottom_silk: 4,
  top_assembly: 9,
  bottom_assembly: 10,
  document: 13,
  mechanical: 14,
} as const;
const graphicLayer = z.enum(
  Object.keys(FOOTPRINT_GRAPHIC_LAYERS) as [keyof typeof FOOTPRINT_GRAPHIC_LAYERS],
);

const padFields = {
  number: label(32),
  x: coord,
  y: coord,
  rotation,
  shape: z.enum(['rect', 'oval', 'ellipse']),
  w: size,
  h: size,
  cornerRadius: nonNegative.optional(),
};
type PadCorner = { shape: string; w: number; h: number; cornerRadius?: number };
const cornerFits = (p: PadCorner) =>
  p.cornerRadius === undefined || (p.shape === 'rect' && p.cornerRadius <= Math.min(p.w, p.h) / 2);
const cornerMessage = {
  path: ['cornerRadius'],
  message: 'cornerRadius applies to rect pads only and must not exceed half the shorter side.',
};

const padSmdSchema = z
  .strictObject({
    kind: z.literal('pad_smd'),
    ...padFields,
    layer: z.enum(['top', 'bottom']).default('top'),
  })
  .refine(cornerFits, cornerMessage);
const holeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('round'), d: size }),
  z.strictObject({ type: z.literal('slot'), w: size, h: size }),
]);
const padThtSchema = z
  .strictObject({
    kind: z.literal('pad_tht'),
    ...padFields,
    hole: holeSchema,
    plated: z.boolean().default(true),
  })
  .refine(cornerFits, cornerMessage);
const segment = { layer: graphicLayer, x1: coord, y1: coord, x2: coord, y2: coord, width: size };
const lineSchema = z.strictObject({ kind: z.literal('line'), ...segment });
const arcSchema = z.strictObject({
  kind: z.literal('arc'),
  ...segment,
  angle: z
    .number()
    .finite()
    .refine((a) => a !== 0 && Math.abs(a) < 360, 'Use 0 < |angle| < 360 degrees.'),
});
const textSchema = z.strictObject({
  kind: z.literal('text'),
  layer: graphicLayer,
  x: coord,
  y: coord,
  text: label(256),
  fontSize: size.optional(),
  lineWidth: size.optional(),
  alignMode: z.number().int().min(1).max(9).default(5),
  rotation,
});

export const footprintPrimitiveSchema = z.discriminatedUnion('kind', [
  padSmdSchema,
  padThtSchema,
  lineSchema,
  arcSchema,
  textSchema,
]);
export type FootprintPrimitive = z.infer<typeof footprintPrimitiveSchema>;
export type NativeDescriptor = Record<string, unknown>;

type Pad = z.infer<typeof padSmdSchema> | z.infer<typeof padThtSchema>;
type Builder<K, P> = (p: Extract<P, { kind: K }>, unit: FootprintLengthUnit) => NativeDescriptor;

function padDescriptor(
  p: Pad,
  unit: FootprintLengthUnit,
  layer: number,
  hole: unknown,
  extra = {},
) {
  const w = toMil(p.w, unit);
  const h = toMil(p.h, unit);
  const pad =
    p.shape === 'rect'
      ? ['RECT', w, h, rectRoundRatio(p.cornerRadius ?? 0, p.w, p.h)]
      : [p.shape === 'oval' ? 'OVAL' : 'ELLIPSE', w, h];
  return {
    kind: 'pad',
    layer,
    number: p.number,
    x: toMil(p.x, unit),
    y: toMil(p.y, unit),
    rotation: p.rotation,
    pad,
    hole,
    plated: p.kind === 'pad_tht' && p.plated,
    ...extra,
  };
}

/** TPCB_PrimitivePadHole SLOT is [SLOT, diameter (slot width), length] and native clamps
 * length < diameter up to the diameter, so w > h is sent as [SLOT, h, w] with the hole
 * rotated 90 degrees relative to the pad (the w <= h case keeps holeRotation 0). */
function holeDescriptor(hole: z.infer<typeof holeSchema>, unit: FootprintLengthUnit) {
  if (hole.type === 'round') return { hole: ['ROUND', toMil(hole.d, unit)], holeRotation: 0 };
  const w = toMil(hole.w, unit);
  const h = toMil(hole.h, unit);
  return w > h
    ? { hole: ['SLOT', h, w], holeRotation: 90 }
    : { hole: ['SLOT', w, h], holeRotation: 0 };
}

function segmentDescriptor(p: z.infer<typeof lineSchema>, unit: FootprintLengthUnit) {
  return {
    kind: p.kind,
    layer: FOOTPRINT_GRAPHIC_LAYERS[p.layer],
    x1: toMil(p.x1, unit),
    y1: toMil(p.y1, unit),
    x2: toMil(p.x2, unit),
    y2: toMil(p.y2, unit),
    width: toMil(p.width, unit),
  };
}

const FOOTPRINT_BUILDERS: { [K in FootprintPrimitive['kind']]: Builder<K, FootprintPrimitive> } = {
  pad_smd: (p, unit) => padDescriptor(p, unit, p.layer === 'top' ? 1 : 2, null),
  pad_tht: (p, unit) => {
    const { hole, holeRotation } = holeDescriptor(p.hole, unit);
    return padDescriptor(p, unit, 12, hole, { holeRotation });
  },
  line: (p, unit) => segmentDescriptor(p, unit),
  arc: (p, unit) => ({
    ...segmentDescriptor({ ...p, kind: 'line' }, unit),
    kind: 'arc',
    angle: p.angle,
  }),
  text: (p, unit) => ({
    kind: 'text',
    layer: FOOTPRINT_GRAPHIC_LAYERS[p.layer],
    x: toMil(p.x, unit),
    y: toMil(p.y, unit),
    text: p.text,
    // Defaults are native mil values (the existing PCB text defaults).
    fontSize: p.fontSize === undefined ? 45 : toMil(p.fontSize, unit),
    lineWidth: p.lineWidth === undefined ? 6 : toMil(p.lineWidth, unit),
    alignMode: p.alignMode,
    rotation: p.rotation,
  }),
};

export function toNativeFootprintPrimitive(
  primitive: FootprintPrimitive,
  unit: FootprintLengthUnit,
): NativeDescriptor {
  const build = FOOTPRINT_BUILDERS[primitive.kind] as Builder<string, FootprintPrimitive>;
  return build(primitive as never, unit);
}

// ── Symbol primitives (schematic canvas units, passed through unconverted) ───

export const PIN_SHAPES = {
  none: 'None',
  inverted: 'Inverted',
  clock: 'Clock',
  inverted_clock: 'Inverted Clock',
} as const;
export const PIN_TYPES = {
  in: 'IN',
  out: 'OUT',
  bi: 'BI',
  passive: 'Passive',
  open_collector: 'Open Collector',
  open_emitter: 'Open Emitter',
  power: 'Power',
  ground: 'Ground',
  hiz: 'HIZ',
  terminator: 'Terminator',
  undefined: 'Undefined',
} as const;

const pinSchema = z.strictObject({
  kind: z.literal('pin'),
  x: coord,
  y: coord,
  number: label(32),
  name: label(64).optional(),
  rotation: quarterTurn.optional(),
  length: size.optional(),
  shape: z.enum(Object.keys(PIN_SHAPES) as [keyof typeof PIN_SHAPES]).optional(),
  type: z.enum(Object.keys(PIN_TYPES) as [keyof typeof PIN_TYPES]).optional(),
});
const rectangleSchema = z.strictObject({
  kind: z.literal('rectangle'),
  x: coord,
  y: coord,
  width: size,
  height: size,
  cornerRadius: nonNegative.optional(),
  rotation: quarterTurn.optional(),
});
const symbolTextSchema = z.strictObject({
  kind: z.literal('text'),
  x: coord,
  y: coord,
  text: label(256),
  rotation: quarterTurn.optional(),
  fontSize: size.optional(),
});
const circleSchema = z.strictObject({
  kind: z.literal('circle'),
  cx: coord,
  cy: coord,
  radius: size,
});
const polygonSchema = z.strictObject({
  kind: z.literal('polygon'),
  points: z
    .array(z.strictObject({ x: coord, y: coord }))
    .min(2)
    .max(500),
});

export const symbolPrimitiveSchema = z.discriminatedUnion('kind', [
  pinSchema,
  rectangleSchema,
  symbolTextSchema,
  circleSchema,
  polygonSchema,
]);
export type SymbolPrimitive = z.infer<typeof symbolPrimitiveSchema>;

export function toNativeSymbolPrimitive(primitive: SymbolPrimitive): NativeDescriptor {
  if (primitive.kind === 'polygon') {
    return { kind: 'polygon', points: primitive.points.flatMap((p) => [p.x, p.y]) };
  }
  if (primitive.kind !== 'pin') return { ...primitive };
  return {
    ...primitive,
    shape: primitive.shape === undefined ? undefined : PIN_SHAPES[primitive.shape],
    type: primitive.type === undefined ? undefined : PIN_TYPES[primitive.type],
  };
}

// ── Wizards (mm, unconverted; field names and bounds follow ILIB_*WizardParams and
// generateFootprintByWizard: pins 1-2000, rows/columns 1-200 with product <= 10000,
// lengths 0-10000 mm). Every type is strict; 3D-only fields the runtime ignores are omitted.

const mm = z.number().finite().min(0).max(10_000);
const dimension = z.union([mm, z.tuple([mm, mm])]);
const pins = z.number().int().min(1).max(2000);
const gridPins = z.number().int().min(1).max(200);
const firstPinAt = z.union([z.literal(0), z.literal(1)]);
// ELIB_FootprintWizardPadShape: through-hole wizards take ELLIPSE/RECT, SMD ones RECT/OVAL.
const thtPadShape = z.enum(['ELLIPSE', 'RECT']).optional();
const smdPadShape = z.enum(['RECT', 'OVAL']).optional();
const pasteMask = z.union([
  z.literal(false),
  z.strictObject({
    expansionSize: mm,
    corner: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  }),
]);
const thermalPad = z.union([
  z.literal(false),
  z.strictObject({ thermalPadWidth: mm, thermalPadHeight: mm, hasThermalVias: z.boolean() }),
]);
const componentType = z.enum([
  'Resistance',
  'Capacitance',
  'Polar Capacitance',
  'Inductance',
  'Diode',
  'Bidirectional Diode',
  'LED',
  'Crystal Oscillator',
  'Fuse',
]);
const wizardCommon = {
  footprintOrigin: z.union([z.literal(0), z.literal(1)]).optional(),
  footprintName: z
    .string()
    .max(255)
    .refine(hasNoControl, 'Control characters are not allowed.')
    .optional(),
  height: mm.optional(),
};
const body = { bodyLength: dimension.optional(), bodyWidth: dimension.optional() };
const lengthWidth = { pinLength: mm.optional(), pinWidth: mm.optional() };
const leads = {
  ...lengthWidth,
  pinPitch: mm.optional(),
  customPasteMask: pasteMask.optional(),
  firstPinAt: firstPinAt.optional(),
};
const wizard = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({ type: z.literal(type), ...wizardCommon, ...shape });

export const footprintWizardParamsSchema = z
  .discriminatedUnion('type', [
    wizard('Chip', {
      componentType: componentType.optional(),
      ...body,
      pinWidth: mm.optional(),
      customPasteMask: pasteMask.optional(),
    }),
    wizard('SOIC_SOP', {
      pins: pins.optional(),
      padShape: smdPadShape,
      leadSpan: dimension.optional(),
      ...body,
      ...leads,
      thermalPad: thermalPad.optional(),
    }),
    wizard('QFN', {
      rowsPins: gridPins.optional(),
      columnsPins: gridPins.optional(),
      padShape: smdPadShape,
      ...body,
      ...leads,
      thermalPad: thermalPad.optional(),
    }),
    wizard('QFP', {
      rowsPins: gridPins.optional(),
      columnsPins: gridPins.optional(),
      padShape: smdPadShape,
      leadSpan: dimension.optional(),
      leadSpan2: dimension.optional(),
      ...body,
      ...leads,
      thermalPad: thermalPad.optional(),
    }),
    wizard('DIP', {
      pins: pins.refine((n) => n % 2 === 0, 'DIP pins must be even.').optional(),
      padShape: thtPadShape,
      leadSpan: mm.optional(),
      bodyLength: mm.optional(),
      bodyWidth: dimension.optional(),
      pinDiameter: dimension.optional(),
      pinPitch: mm.optional(),
      firstPinAt: firstPinAt.optional(),
    }),
    wizard('SOT23', {
      pins: pins.optional(),
      leadSpan: dimension.optional(),
      ...body,
      ...leads,
    }),
    wizard('Header-V', {
      rowsPins: gridPins.optional(),
      columnsPins: gridPins.optional(),
      padShape: thtPadShape,
      ...body,
      pinDiameter: dimension.optional(),
      pinPitch: mm.optional(),
      pinSpacing: mm.optional(),
    }),
    wizard('BGA', {
      rowsPins: gridPins.optional(),
      columnsPins: gridPins.optional(),
      ...body,
      pinDiameter: dimension.optional(),
      pinSpacing: mm.optional(),
      pinPitch: mm.optional(),
      customPasteMask: pasteMask.optional(),
      firstPinAt: firstPinAt.optional(),
    }),
    wizard('Axial', {
      componentType: componentType.optional(),
      padShape: thtPadShape,
      pinPitch: mm.optional(),
      ...body,
      pinDiameter: dimension.optional(),
    }),
    wizard('ChipArray', {
      componentType: componentType.optional(),
      pins: pins.optional(),
      ...body,
      ...leads,
    }),
    wizard('Radial', {
      componentType: componentType.optional(),
      padShape: thtPadShape,
      bodyDiameter: mm.optional(),
      pinDiameter: dimension.optional(),
      pinPitch: mm.optional(),
      padExpansion: mm.optional(),
    }),
    wizard('DFN-4', {
      ...body,
      ...lengthWidth,
      pinSpacing: mm.optional(),
      pinPitch: mm.optional(),
      customPasteMask: pasteMask.optional(),
    }),
    wizard('E-Cap', {
      leadSpan: dimension.optional(),
      ...body,
      ...lengthWidth,
      customPasteMask: pasteMask.optional(),
    }),
    wizard('Header-H', {
      rowsPins: gridPins.optional(),
      columnsPins: gridPins.optional(),
      padShape: thtPadShape,
      ...body,
      pinDiameter: dimension.optional(),
      pinWidth1: mm.optional(),
      pinPitch: mm.optional(),
      pinSpacing: mm.optional(),
      pinLength: mm.optional(),
    }),
    wizard('SOD', {
      padShape: smdPadShape,
      leadSpan: dimension.optional(),
      ...body,
      ...lengthWidth,
      customPasteMask: pasteMask.optional(),
    }),
    wizard('SOT223', {
      pins: pins.optional(),
      leadSpan: dimension.optional(),
      ...body,
      ...lengthWidth,
      pinPitch: mm.optional(),
      pinWidth1: mm.optional(),
      customPasteMask: pasteMask.optional(),
    }),
    wizard('TO-DPAK', {
      pins: pins.optional(),
      leadSpan: dimension.optional(),
      ...body,
      ...lengthWidth,
      pinPitch: mm.optional(),
      pinLength1: dimension.optional(),
      pinWidth1: dimension.optional(),
      customPasteMask: pasteMask.optional(),
    }),
  ])
  .refine(
    (p) => {
      const grid = p as { rowsPins?: unknown; columnsPins?: unknown };
      return (
        typeof grid.rowsPins !== 'number' ||
        typeof grid.columnsPins !== 'number' ||
        grid.rowsPins * grid.columnsPins <= 10_000
      );
    },
    { message: 'rowsPins x columnsPins must not exceed 10000.' },
  );
export type FootprintWizardParams = z.infer<typeof footprintWizardParamsSchema>;

const sidePins = z.number().int().min(0).max(500);
const symbolWizardCommon = {
  pinDistance: z.number().finite().positive().max(1000).optional(),
  pinLength: z.number().finite().positive().max(1000).optional(),
  originType: z.enum(['center', 'firstPin']).optional(),
};
export const symbolWizardParamsSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('DIP'),
    ...symbolWizardCommon,
    pinsOnLeft: sidePins.min(1),
    pinsOnRight: sidePins,
    pinNumberDirection: z.enum(['counterClockwise', 'rowByRow']).optional(),
  }),
  z
    .strictObject({
      type: z.literal('QFP'),
      ...symbolWizardCommon,
      pinsOnLeft: sidePins,
      pinsOnRight: sidePins,
      pinsOnTop: sidePins,
      pinsOnBottom: sidePins,
    })
    .refine(
      (p) => p.pinsOnLeft + p.pinsOnRight + p.pinsOnTop + p.pinsOnBottom > 0,
      'A QFP symbol needs at least one pin.',
    ),
  z.strictObject({ type: z.literal('SIP'), ...symbolWizardCommon, pinsOnLeft: sidePins.min(1) }),
]);
export type SymbolWizardParams = z.infer<typeof symbolWizardParamsSchema>;
