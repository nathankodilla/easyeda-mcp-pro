/**
 * Server-side check of a created PCB image against the request (R2 F10). The bridge
 * (pcb-image-operations.ts) reports the created image's state as
 * {x, y, layer, width, height, rotation, mirror, lock} from IPCB_PrimitiveImage
 * getState_X/Y/Layer/Width/Height/Rotation/HorizonMirror/PrimitiveLock (pro-api-types@0.4.33).
 * Every supplied property must be reported and match; anything else prevents verified:true.
 */

export interface ImageRequestFields {
  x: number;
  y: number;
  layer: number;
  width?: number;
  height?: number;
  rotation?: number;
  mirror?: boolean;
  lock?: boolean;
}

const TOLERANCE = 0.01;

function sameNumber(key: string, got: number, want: number): boolean {
  if (key !== 'rotation') return Math.abs(got - want) <= TOLERANCE;
  const delta = (((got - want) % 360) + 360) % 360;
  return delta <= TOLERANCE || 360 - delta <= TOLERANCE;
}

function matches(key: string, got: unknown, want: number | boolean): boolean {
  if (typeof want === 'number')
    return typeof got === 'number' && Number.isFinite(got) && sameNumber(key, got, want);
  return got === want;
}

/** Problems that prevent verified:true; empty when every requested field read back equal. */
export function imageReadBackProblems(request: ImageRequestFields, readBack: unknown): string[] {
  if (typeof readBack !== 'object' || readBack === null || Array.isArray(readBack))
    return ['READ_BACK_MISSING: the created image state was not reported.'];
  const state = readBack as Record<string, unknown>;
  const problems: string[] = [];
  for (const [key, want] of Object.entries(request)) {
    if (want === undefined) continue;
    const got = state[key];
    if (got === undefined || got === null)
      problems.push(`READ_BACK_FIELD_MISSING: requested ${key} was not reported.`);
    else if (!matches(key, got, want as number | boolean))
      problems.push(`READ_BACK_MISMATCH: ${key} is ${String(got)}, requested ${String(want)}.`);
  }
  return problems;
}
