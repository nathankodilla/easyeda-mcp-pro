/** Native primitive tables for the footprint editor (PCB_* primitives, mil). Builders
 * throw a TypeError naming the bad field; the caller converts it to INVALID_PARAMS. */
export type Descriptor = Record<string, unknown>;
/** [native state key, label, create-arg index, skip when this arg is null]. Numbers
 * (also inside tuples) compare with a 0.01 tolerance, everything else as strings. */
export type ReadBackCheck = [string, string, number, number?];

export interface PrimitiveSpec {
  cls: string;
  args(p: Descriptor): unknown[];
  check?: ReadBackCheck[];
}

/** collection name -> [native class, summarised state keys] */
export type InventorySpec = Record<string, [string, string[]]>;

export function num(p: Descriptor, key: string): number {
  const value = p[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(key);
  return value;
}

export function optNum(p: Descriptor, key: string): number | undefined {
  return p[key] === undefined ? undefined : num(p, key);
}

export function str(p: Descriptor, key: string): string {
  const value = p[key];
  if (typeof value !== 'string' || value === '') throw new TypeError(key);
  return value;
}

export function optStr(p: Descriptor, key: string): string | undefined {
  return p[key] === undefined ? undefined : str(p, key);
}

/** ['TAG', n, ...] shape/hole tuples (TPCB_PrimitivePadShape / TPCB_PrimitivePadHole). */
function tuple(p: Descriptor, key: string): unknown[] {
  const value = p[key];
  const ok =
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= 4 &&
    typeof value[0] === 'string' &&
    value.slice(1).every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!ok) throw new TypeError(key);
  return value;
}

function padLayer(p: Descriptor): number {
  const layer = num(p, 'layer');
  if (![1, 2, 12].includes(layer)) throw new TypeError('layer');
  return layer;
}

const line = (p: Descriptor): number[] => [
  num(p, 'layer'),
  num(p, 'x1'),
  num(p, 'y1'),
  num(p, 'x2'),
  num(p, 'y2'),
];

export const FOOTPRINT_PRIMITIVES: Record<string, PrimitiveSpec> = {
  // create(layer, padNumber, x, y, rotation, pad, net, hole, holeOffsetX, holeOffsetY,
  //        holeRotation, metallization, padType)
  pad: {
    cls: 'PCB_PrimitivePad',
    args: (p) => [
      padLayer(p),
      str(p, 'number'),
      num(p, 'x'),
      num(p, 'y'),
      num(p, 'rotation'),
      tuple(p, 'pad'),
      '',
      p.hole === null ? null : tuple(p, 'hole'),
      0,
      0,
      optNum(p, 'holeRotation') ?? 0,
      p.plated === true,
      0,
    ],
    check: [
      ['PadNumber', 'number', 1],
      ['X', 'x', 2],
      ['Y', 'y', 3],
      ['Pad', 'pad', 5],
      ['Hole', 'hole', 7],
      ['HoleRotation', 'holeRotation', 10, 7],
    ],
  },
  // create(net, layer, startX, startY, endX, endY, lineWidth, primitiveLock)
  line: { cls: 'PCB_PrimitiveLine', args: (p) => ['', ...line(p), num(p, 'width'), false] },
  // create(net, layer, startX, startY, endX, endY, arcAngle, lineWidth, interactiveMode=TWO_POINT, lock)
  arc: {
    cls: 'PCB_PrimitiveArc',
    args: (p) => ['', ...line(p), num(p, 'angle'), num(p, 'width'), 1, false],
  },
  // create(layer, x, y, text, fontFamily, fontSize, lineWidth, alignMode, rotation, reverse,
  //        expansion, mirror, primitiveLock)
  text: {
    cls: 'PCB_PrimitiveString',
    args: (p) => [
      num(p, 'layer'),
      num(p, 'x'),
      num(p, 'y'),
      str(p, 'text'),
      'default',
      num(p, 'fontSize'),
      num(p, 'lineWidth'),
      num(p, 'alignMode'),
      num(p, 'rotation'),
      false,
      0,
      false,
      false,
    ],
  },
};

export const FOOTPRINT_INVENTORY: InventorySpec = {
  pads: ['PCB_PrimitivePad', ['PadNumber', 'X', 'Y', 'Layer']],
  lines: ['PCB_PrimitiveLine', ['Layer']],
  arcs: ['PCB_PrimitiveArc', ['Layer']],
  strings: ['PCB_PrimitiveString', ['Layer', 'Text']],
  regions: ['PCB_PrimitiveRegion', ['Layer']],
};
