/**
 * Pure helpers for PCB auto-route / auto-layout jobs and schematic auto-arrange:
 * native argument building, job status normalisation and before/after diffs.
 * pro-api-types@0.4.33: IPCB_AutoRoutingProps, ISYS_JobStatus, ESYS_JobState.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── autoroute props ─────────────────────────────────────────────────────────

export interface AutoRouteRequest {
  routingNets?: string[];
  ignoreNets?: string[];
  layers?: number[];
  cornerStyle?: '45' | '90';
  existingPrimitiveMode?: 'keep' | 'remove';
  optimization?: 'completion' | 'faster' | 'ultra_fast';
  engineConfig?: Record<string, unknown>;
}

/** EPCB_AutoRoutingCornerStyle / EPCB_AutoRoutingOptimization numeric values. */
const CORNER_STYLE = { '45': 0, '90': 1 } as const;
const OPTIMIZATION = { faster: 0, completion: 1, ultra_fast: 2 } as const;

/** Copper layers allowed in IPCB_AutoRoutingProps.layers: TOP 1, BOTTOM 2, inner 15-44. */
export function isCopperLayerId(id: number): boolean {
  return id === 1 || id === 2 || (Number.isInteger(id) && id >= 15 && id <= 44);
}

export function validateAutoRoute(req: AutoRouteRequest): string[] {
  const problems: string[] = [];
  const bad = (req.layers ?? []).filter((id) => !isCopperLayerId(id));
  if (bad.length > 0) problems.push(`INVALID_LAYER: not copper layers: ${bad.join(', ')}.`);
  if (req.engineConfig !== undefined && req.optimization !== 'ultra_fast') {
    problems.push('ENGINE_CONFIG_IGNORED: engineConfig only applies to optimization=ultra_fast.');
  }
  const overlap = (req.routingNets ?? []).filter((n) => (req.ignoreNets ?? []).includes(n));
  if (overlap.length > 0)
    problems.push(`NET_CONFLICT: both routed and ignored: ${overlap.join(', ')}.`);
  return problems;
}

/** Build IPCB_AutoRoutingProps, omitting every unset field (native defaults apply). */
export function buildAutoRoutingProps(req: AutoRouteRequest): Record<string, unknown> {
  return {
    ...(req.routingNets !== undefined ? { RoutingNets: req.routingNets } : {}),
    ...(req.ignoreNets !== undefined ? { ignoreNets: req.ignoreNets } : {}),
    ...(req.layers !== undefined ? { layers: req.layers } : {}),
    ...(req.cornerStyle !== undefined ? { cornerStyle: CORNER_STYLE[req.cornerStyle] } : {}),
    ...(req.existingPrimitiveMode !== undefined
      ? { existingPrimitiveMode: req.existingPrimitiveMode }
      : {}),
    ...(req.optimization !== undefined ? { optimization: OPTIMIZATION[req.optimization] } : {}),
    ...(req.engineConfig !== undefined ? { engineConfig: req.engineConfig } : {}),
  };
}

// ── job status ──────────────────────────────────────────────────────────────

export const JOB_STATES = ['queued', 'running', 'completed', 'canceled', 'failed'] as const;
export type JobState = (typeof JOB_STATES)[number];
const TERMINAL: ReadonlySet<string> = new Set(['completed', 'canceled', 'failed']);

export interface JobStatus {
  jobId: string;
  state: JobState;
  progress: number;
  error?: { code: string; message: string };
  partial?: boolean;
}

export function isTerminalJobState(state: string): boolean {
  return TERMINAL.has(state);
}

function jobError(value: unknown): JobStatus['error'] | undefined {
  if (!isRecord(value)) return undefined;
  return { code: String(value.code ?? ''), message: String(value.message ?? '') };
}

/** ISYS_JobStatus, or undefined when the native value is missing or malformed. */
export function normalizeJobStatus(value: unknown): JobStatus | undefined {
  if (!isRecord(value) || typeof value.jobId !== 'string') return undefined;
  if (!(JOB_STATES as readonly unknown[]).includes(value.state)) return undefined;
  const error = jobError(value.error);
  return {
    jobId: value.jobId,
    state: value.state as JobState,
    progress: typeof value.progress === 'number' ? value.progress : 0,
    ...(error ? { error } : {}),
    ...(typeof value.partial === 'boolean' ? { partial: value.partial } : {}),
  };
}

/** ISYS_JobHandle.jobId, or undefined. */
export function jobIdOf(value: unknown): string | undefined {
  const id = isRecord(value) ? value.jobId : undefined;
  return typeof id === 'string' && id.trim() !== '' ? id : undefined;
}

const MAX_LOG_ENTRIES = 200;

/** Bounded IPCB_AutoJobSnapshot: the newest log entries, scalar result fields and
 * geometry array sizes only (raw traces/vias can be very large). */
export function summarizeJobSnapshot(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || !Array.isArray(value.logs)) return undefined;
  const logs = value.logs.slice(-MAX_LOG_ENTRIES);
  const result = isRecord(value.result) ? value.result : null;
  const scalars = result
    ? Object.fromEntries(
        Object.entries(result).filter(([, v]) => v === null || typeof v !== 'object'),
      )
    : null;
  const sizes = result
    ? Object.fromEntries(
        Object.entries(result)
          .filter(([, v]) => Array.isArray(v))
          .map(([k, v]) => [`${k}Count`, (v as unknown[]).length]),
      )
    : {};
  return {
    logs,
    logCount: value.logs.length,
    truncatedLogs: value.logs.length > logs.length,
    result: scalars ? { ...scalars, ...sizes } : null,
    progress: isRecord(value.progress) ? value.progress : null,
  };
}

// ── diffs ───────────────────────────────────────────────────────────────────

export interface RouteCounts {
  tracks: number;
  vias: number;
}

export function routeDiff(before: RouteCounts, after: RouteCounts): Record<string, unknown> {
  return {
    tracks: { before: before.tracks, after: after.tracks, delta: after.tracks - before.tracks },
    vias: { before: before.vias, after: after.vias, delta: after.vias - before.vias },
  };
}

export interface Placement {
  x: number;
  y: number;
  rotation?: number;
  layer?: number;
}

export type PlacementMap = Record<string, Placement>;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** An optional numeric field: absent is fine, present must be a finite number. */
function optionalFinite(value: unknown): boolean {
  return value === undefined || value === null || finite(value);
}

function placementOf(item: unknown): { id: string; placement: Placement } | undefined {
  if (!isRecord(item) || typeof item.primitiveId !== 'string' || item.primitiveId.trim() === '')
    return undefined;
  const { x, y, rotation, layer } = item;
  if (!finite(x) || !finite(y) || !optionalFinite(rotation) || !optionalFinite(layer))
    return undefined;
  return {
    id: item.primitiveId,
    placement: {
      x,
      y,
      ...(finite(rotation) ? { rotation } : {}),
      ...(finite(layer) ? { layer } : {}),
    },
  };
}

/**
 * id → placement from pcb.listComponents / schematic.listComponents rows. The inventory is
 * evidence only when complete: a row without an identity or finite coordinates, or a repeated
 * identity, makes the whole inventory unreadable (throws) instead of silently dropping the row,
 * which a diff would otherwise read as a removed component.
 */
export function placementMap(items: readonly unknown[]): PlacementMap {
  const map: PlacementMap = Object.create(null) as PlacementMap;
  items.forEach((item, index) => {
    const row = placementOf(item);
    if (!row)
      throw new Error(
        `INVENTORY_UNREADABLE: component row ${index} has no identity or finite coordinates.`,
      );
    if (Object.hasOwn(map, row.id))
      throw new Error(`INVENTORY_UNREADABLE: component ${row.id} is listed more than once.`);
    map[row.id] = row.placement;
  });
  return map;
}

const MAX_LISTED = 100;
const EPSILON = 1e-6;

function moved(a: Placement, b: Placement): boolean {
  return (
    Math.abs(a.x - b.x) > EPSILON ||
    Math.abs(a.y - b.y) > EPSILON ||
    (a.rotation ?? 0) !== (b.rotation ?? 0) ||
    a.layer !== b.layer
  );
}

export interface PlacementDiff {
  total: { before: number; after: number };
  moved: number;
  movedIds: string[];
  added: string[];
  removed: string[];
  truncated: boolean;
}

export function placementDiff(before: PlacementMap, after: PlacementMap): PlacementDiff {
  const movedIds = Object.keys(before).filter((id) => {
    const next = after[id];
    const prev = before[id];
    return next !== undefined && prev !== undefined && moved(prev, next);
  });
  const added = Object.keys(after).filter((id) => !before[id]);
  const removed = Object.keys(before).filter((id) => !after[id]);
  return {
    total: { before: Object.keys(before).length, after: Object.keys(after).length },
    moved: movedIds.length,
    movedIds: movedIds.slice(0, MAX_LISTED),
    added: added.slice(0, MAX_LISTED),
    removed: removed.slice(0, MAX_LISTED),
    truncated: Math.max(movedIds.length, added.length, removed.length) > MAX_LISTED,
  };
}

export interface IdDiff {
  before: number;
  after: number;
  added: string[];
  removed: string[];
  truncated: boolean;
}

export function idDiff(before: readonly string[], after: readonly string[]): IdDiff {
  const b = new Set(before);
  const a = new Set(after);
  const added = after.filter((id) => !b.has(id));
  const removed = before.filter((id) => !a.has(id));
  return {
    before: before.length,
    after: after.length,
    added: added.slice(0, MAX_LISTED),
    removed: removed.slice(0, MAX_LISTED),
    truncated: Math.max(added.length, removed.length) > MAX_LISTED,
  };
}

/** Ids present after but not before. */
export function newIds(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before);
  return after.filter((id) => !known.has(id));
}
