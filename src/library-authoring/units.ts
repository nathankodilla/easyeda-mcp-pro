/** Footprint editor length units. Native PCB/footprint coordinates are mil; wizard
 * parameters are mm and are never converted. Pure module: no tools/bridge imports. */
export type FootprintLengthUnit = 'mil' | 'mm';

export const MIL_PER_MM = 1000 / 25.4;
/** Read-back tolerance applied by the extension when comparing pad coordinates. */
export const READ_BACK_TOLERANCE_MIL = 0.01;

/** Convert a length to mil, rounded to 1e-4 mil so it stays well inside the tolerance. */
export function toMil(value: number, unit: FootprintLengthUnit): number {
  if (unit === 'mil') return value;
  return Math.round(value * MIL_PER_MM * 10_000) / 10_000;
}

/** Convert the named numeric fields of a record; other fields are copied unchanged. */
export function convertLengths<T extends Record<string, unknown>>(
  record: T,
  keys: readonly (keyof T)[],
  unit: FootprintLengthUnit,
): T {
  const out: Record<string, unknown> = { ...record };
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number') out[key as string] = toMil(value, unit);
  }
  return out as T;
}

/** EasyEDA RECT pad rounding is a ratio in 1/200 of the shorter side, not a length:
 * round = radius * 200 / min(width, height), capped at 100 (a capsule). */
export function rectRoundRatio(cornerRadius: number, width: number, height: number): number {
  const shorter = Math.min(width, height);
  if (!(shorter > 0) || cornerRadius <= 0) return 0;
  return Math.min(100, Math.round(((cornerRadius * 200) / shorter) * 1000) / 1000);
}
