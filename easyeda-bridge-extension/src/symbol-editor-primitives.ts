import {
  num,
  optNum,
  optStr,
  str,
  type Descriptor,
  type InventorySpec,
  type PrimitiveSpec,
} from './footprint-editor-primitives.js';

/** Flat [x1, y1, x2, y2, ...] coordinate list for SCH_PrimitivePolygon.create. */
function points(p: Descriptor): number[] {
  const value = p.points;
  const ok =
    Array.isArray(value) &&
    value.length >= 4 &&
    value.length % 2 === 0 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!ok) throw new TypeError('points');
  return value;
}

/** Native primitive tables for the symbol editor (SCH_* primitives, schematic units). */
export const SYMBOL_PRIMITIVES: Record<string, PrimitiveSpec> = {
  // create(x, y, pinNumber, pinName, rotation, pinLength, pinColor, pinShape, pinType)
  pin: {
    cls: 'SCH_PrimitivePin',
    args: (p) => [
      num(p, 'x'),
      num(p, 'y'),
      str(p, 'number'),
      optStr(p, 'name'),
      optNum(p, 'rotation'),
      optNum(p, 'length'),
      null,
      optStr(p, 'shape'),
      optStr(p, 'type'),
    ],
    check: [['PinNumber', 'number', 2]],
  },
  // create(topLeftX, topLeftY, width, height, cornerRadius, rotation)
  rectangle: {
    cls: 'SCH_PrimitiveRectangle',
    args: (p) => [
      num(p, 'x'),
      num(p, 'y'),
      num(p, 'width'),
      num(p, 'height'),
      optNum(p, 'cornerRadius'),
      optNum(p, 'rotation'),
    ],
  },
  // create(x, y, content, rotation, textColor, fontName, fontSize)
  text: {
    cls: 'SCH_PrimitiveText',
    args: (p) => [
      num(p, 'x'),
      num(p, 'y'),
      str(p, 'text'),
      optNum(p, 'rotation'),
      null,
      null,
      optNum(p, 'fontSize'),
    ],
  },
  // create(centerX, centerY, radius)
  circle: {
    cls: 'SCH_PrimitiveCircle',
    args: (p) => [num(p, 'cx'), num(p, 'cy'), num(p, 'radius')],
  },
  // create(line)
  polygon: { cls: 'SCH_PrimitivePolygon', args: (p) => [points(p)] },
};

export const SYMBOL_INVENTORY: InventorySpec = {
  pins: ['SCH_PrimitivePin', ['PinNumber', 'PinName', 'X', 'Y']],
  rectangles: ['SCH_PrimitiveRectangle', []],
  texts: ['SCH_PrimitiveText', ['Content']],
  circles: ['SCH_PrimitiveCircle', []],
  polygons: ['SCH_PrimitivePolygon', []],
};
