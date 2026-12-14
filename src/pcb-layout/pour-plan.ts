/**
 * Pure planning and validation for copper pour creation (bridge pcb.addPour) and PCB image
 * placement (bridge pcb.addImage). No I/O: geometry checks, native argument plans, pour-name
 * nonces for timeout reconciliation, outline bounds and PNG/JPEG header parsing.
 * Coordinates are native PCB mil (pro-api-types 0.4.33).
 */

export type PourPoint = { x: number; y: number };

/** Native R rectangle: (x, y) is the top-left corner; it extends right and DOWN (negative Y). */
export interface PourRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PourGeometry =
  { kind: 'rectangle'; rectangle: PourRectangle } | { kind: 'polygon'; points: PourPoint[] };

export const POUR_FILL_METHODS = ['solid', '45grid', '90grid'] as const;
export type PourFillMethod = (typeof POUR_FILL_METHODS)[number];

export const MIN_POUR_POINTS = 3;
export const MAX_POUR_POINTS = 512;
const EPSILON = 1e-8;

function item<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new RangeError(`index ${index} out of range`);
  return value;
}

function byte(bytes: Uint8Array, index: number): number {
  return bytes[index] ?? 0;
}

function inRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

/** TPCB_LayersOfCopper: TOP=1, BOTTOM=2, inner 15-44. */
export function isCopperLayer(layer: number): boolean {
  return Number.isInteger(layer) && (layer === 1 || layer === 2 || inRange(layer, 15, 44));
}

const IMAGE_FIXED_LAYERS = new Set([1, 2, 3, 4, 5, 6, 9, 10, 13, 14, 56]);

/** TPCB_LayersOfImage: copper, custom 71-100, silkscreen, solder mask, assembly, document, mechanical, drill drawing. */
export function isImageLayer(layer: number): boolean {
  return (
    Number.isInteger(layer) &&
    (IMAGE_FIXED_LAYERS.has(layer) || inRange(layer, 15, 44) || inRange(layer, 71, 100))
  );
}

function orientation(a: PourPoint, b: PourPoint, c: PourPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: PourPoint, b: PourPoint, p: PourPoint): boolean {
  return (
    Math.abs(orientation(a, b, p)) <= EPSILON &&
    p.x >= Math.min(a.x, b.x) - EPSILON &&
    p.x <= Math.max(a.x, b.x) + EPSILON &&
    p.y >= Math.min(a.y, b.y) - EPSILON &&
    p.y <= Math.max(a.y, b.y) + EPSILON
  );
}

function strictlyOpposite(p: number, q: number): boolean {
  return (p > EPSILON && q < -EPSILON) || (p < -EPSILON && q > EPSILON);
}

function segmentsTouch(a: PourPoint, b: PourPoint, c: PourPoint, d: PourPoint): boolean {
  const crosses =
    strictlyOpposite(orientation(a, b, c), orientation(a, b, d)) &&
    strictlyOpposite(orientation(c, d, a), orientation(c, d, b));
  return (
    crosses || onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b)
  );
}

function edge(points: readonly PourPoint[], i: number): [PourPoint, PourPoint] {
  return [item(points, i), item(points, (i + 1) % points.length)];
}

/** True when any two non-adjacent edges cross or touch. O(n²) for n ≤ 512. */
export function polygonSelfIntersects(points: readonly PourPoint[]): boolean {
  const n = points.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsTouch(...edge(points, i), ...edge(points, j))) return true;
    }
  }
  return false;
}

export function polygonDoubleArea(points: readonly PourPoint[]): number {
  return points.reduce((sum, p, i) => {
    const next = item(points, (i + 1) % points.length);
    return sum + p.x * next.y - next.x * p.y;
  }, 0);
}

function polygonIssues(points: readonly PourPoint[]): string[] {
  if (points.length < MIN_POUR_POINTS || points.length > MAX_POUR_POINTS) {
    return [`polygon needs ${MIN_POUR_POINTS}-${MAX_POUR_POINTS} points.`];
  }
  const issues: string[] = [];
  const closed = points.length > 3 && samePoint(item(points, 0), item(points, points.length - 1));
  if (closed) issues.push('polygon points must not repeat the first point; closure is implicit.');
  if (points.some((p, i) => samePoint(p, item(points, (i + 1) % points.length)))) {
    issues.push('polygon has repeated consecutive points.');
  }
  if (Math.abs(polygonDoubleArea(points)) <= EPSILON) issues.push('polygon has zero area.');
  else if (polygonSelfIntersects(points)) issues.push('polygon edges cross or touch.');
  return issues;
}

function samePoint(a: PourPoint, b: PourPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

/** Deterministic geometry issues; empty means the outline is a simple polygon/rectangle. */
export function pourGeometryIssues(geometry: PourGeometry): string[] {
  if (geometry.kind === 'polygon') return polygonIssues(geometry.points);
  const r = geometry.rectangle;
  const finite = [r.x, r.y, r.width, r.height].every(Number.isFinite);
  return finite && r.width > 0 && r.height > 0
    ? []
    : ['rectangle needs finite x, y and positive width/height.'];
}

/** Bounding rectangle in native R convention (top-left, extends down). */
export function pourBounds(geometry: PourGeometry): PourRectangle {
  if (geometry.kind === 'rectangle') return geometry.rectangle;
  const xs = geometry.points.map((p) => p.x);
  const ys = geometry.points.map((p) => p.y);
  const left = Math.min(...xs);
  const top = Math.max(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: top - Math.min(...ys) };
}

/** PCB_MathPolygon.createPolygon source: R rectangle or explicitly closed L polyline. */
export function pourPolygonSource(geometry: PourGeometry): Array<string | number> {
  if (geometry.kind === 'rectangle') {
    const r = geometry.rectangle;
    return ['R', r.x, r.y, r.width, r.height, 0, 0];
  }
  const first = item(geometry.points, 0);
  const rest = geometry.points.slice(1);
  return [first.x, first.y, 'L', ...rest.flatMap((p) => [p.x, p.y]), first.x, first.y];
}

// ── nonce / names ───────────────────────────────────────────────────────────

export const POUR_NONCE_RE = /^mcp-[0-9a-f]{8}$/;

/** Pour name carrying the reconciliation nonce as a suffix. */
export function pourNameWithNonce(base: string | undefined, nonce: string): string {
  const trimmed = base?.trim();
  return trimmed ? `${trimmed} ${nonce}` : nonce;
}

// ── read-back geometry (timeout reconciliation) ─────────────────────────────

function numbersOf(values: readonly unknown[]): number[] | undefined {
  return values.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? (values as number[])
    : undefined;
}

function boundsOfPairs(values: number[]): PourRectangle | undefined {
  if (values.length < 6 || values.length % 2 !== 0) return undefined;
  const xs = values.filter((_, i) => i % 2 === 0);
  const ys = values.filter((_, i) => i % 2 === 1);
  const left = Math.min(...xs);
  const top = Math.max(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: top - Math.min(...ys) };
}

/** Bounds of an R rectangle or straight L polyline source; undefined for other shapes. */
export function sourceBounds(source: unknown): PourRectangle | undefined {
  if (!Array.isArray(source)) return undefined;
  if (source[0] === 'R' && source.length === 7) {
    const values = numbersOf(source.slice(1, 5));
    return values
      ? { x: item(values, 0), y: item(values, 1), width: item(values, 2), height: item(values, 3) }
      : undefined;
  }
  if (source[2] !== 'L') return undefined;
  const values = numbersOf([source[0], source[1], ...source.slice(3)]);
  return values ? boundsOfPairs(values) : undefined;
}

/** First R/L polygon source found in a normalised native value (bounded depth). */
export function findPolygonSource(value: unknown, depth = 4): unknown[] | undefined {
  if (depth < 0 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value) && sourceBounds(value)) return value;
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    const found = findPolygonSource(child, depth - 1);
    if (found) return found;
  }
  return undefined;
}

export function boundsMatch(a: PourRectangle, b: PourRectangle, tolerance = 0.5): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

// ── images ──────────────────────────────────────────────────────────────────

export const MAX_IMAGE_BYTES = 512 * 1024;
export const MAX_IMAGE_PIXELS = 8192;

export interface ImageHeader {
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC).
const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function u16(bytes: Uint8Array, at: number): number {
  return (byte(bytes, at) << 8) | byte(bytes, at + 1);
}

function u32(bytes: Uint8Array, at: number): number {
  return u16(bytes, at) * 65536 + u16(bytes, at + 2);
}

function pngHeader(bytes: Uint8Array): ImageHeader | undefined {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return undefined;
  const ihdr = String.fromCharCode(
    byte(bytes, 12),
    byte(bytes, 13),
    byte(bytes, 14),
    byte(bytes, 15),
  );
  if (ihdr !== 'IHDR') return undefined;
  return { mimeType: 'image/png', width: u32(bytes, 16), height: u32(bytes, 20) };
}

function jpegSegmentEnd(bytes: Uint8Array, at: number, marker: number): number | undefined {
  // Standalone markers (RSTn, TEM) carry no length.
  if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return at + 2;
  if (at + 4 > bytes.length) return undefined;
  const length = u16(bytes, at + 2);
  return length >= 2 ? at + 2 + length : undefined;
}

function jpegHeader(bytes: Uint8Array): ImageHeader | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = byte(bytes, at + 1);
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (JPEG_SOF.has(marker)) {
      if (at + 9 > bytes.length) return undefined;
      return { mimeType: 'image/jpeg', width: u16(bytes, at + 7), height: u16(bytes, at + 5) };
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const next = jpegSegmentEnd(bytes, at, marker);
    if (next === undefined) return undefined;
    at = next;
  }
  return undefined;
}

/** PNG/JPEG type and pixel size from the file header, or undefined for anything else. */
export function parseImageHeader(bytes: Uint8Array): ImageHeader | undefined {
  const header = pngHeader(bytes) ?? jpegHeader(bytes);
  if (!header) return undefined;
  const valid = [header.width, header.height].every((n) => n > 0 && n <= MAX_IMAGE_PIXELS);
  return valid ? header : undefined;
}
