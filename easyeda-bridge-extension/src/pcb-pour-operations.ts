import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { createCopperWriteLatch, type CopperWriteLatch } from './copper-write-latch.js';
import {
  TIMED_OUT,
  UNREADABLE,
  attributeFill,
  changedSources,
  gradeReturnedFill,
  isInnerCopperLayer,
  layerSignature,
  signaturesBySource,
  readPouredRecords,
  readPrimitiveState,
  returnedPouredByPour,
  type PourAttribution,
  type PouredRecord,
  type ReturnedFillGrade,
} from './pcb-pour-evidence.js';
import {
  evaluateZoneOutlineEvidence,
  type ZoneOutlineEvidence,
  type ZoneRectangle,
} from './zone-outline-evidence.js';
import { nativeClosedPolyline } from './zone-polygon-intersection.js';
import {
  FOCUS_LOST,
  isNativeTimeout,
  pcbFocusHeld,
  readPcbFocusPin,
  type PcbFocusPin,
} from './pcb-write-continuity.js';

/** Copper pour create (pcb.addPour) and fill rebuild (pcb.rebuildPours). Stream A. */
export interface PcbPourOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  /** Native primitive state getter (getState_X / state record), see dispatcher safeGetState. */
  readState: (primitive: unknown, key: string) => unknown;
  extractPrimitiveId: (result: unknown) => string;
  requireActivePcbContext: () => Promise<void>;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  /** Dispatcher-shared copper-write latch (also held by legacy pcb.rebuildCopper). */
  copperWriteLatch?: CopperWriteLatch;
}

export interface PcbPourOperations {
  addPour(params: Record<string, unknown>): Promise<unknown>;
  rebuildPours(params: Record<string, unknown>): Promise<unknown>;
}

type NativeFn = (...args: unknown[]) => unknown;
type FillMethod = 'solid' | '45grid' | '90grid';
type Outcome = 'created_filled' | 'created_unfilled' | 'rolled_back' | 'not_created' | 'unknown';
type GroupState = 'none' | 'external' | 'open' | 'committed' | 'rolled_back' | 'dangling';
type RollbackStatus = 'not_needed' | 'compensated' | 'partial' | 'failed';
type CloseResult = 'ok' | 'failed' | 'timeout';
/** Native stages whose timeout leaves the outcome unknown; reported as `timedOutStages`. */
type TimeoutStage =
  | 'create'
  | 'verify'
  | 'inventory'
  | 'rebuild'
  | 'readback'
  | 'delete'
  | 'commit'
  | 'rollback'
  | 'unexpected';
type IdRead = Set<string> | undefined | typeof TIMED_OUT;

interface PourRequest {
  netName: string;
  layer: number;
  rectangle?: ZoneRectangle;
  points?: Array<[number, number]>;
  fillMethod: FillMethod;
  preserveSilos: boolean;
  pourName: string;
  priority?: number;
  lineWidth?: number;
  lock?: boolean;
  allowUnfilled: boolean;
  externalGroup: boolean;
}

interface PourClasses {
  pour: unknown;
  poured: unknown;
  polygon: unknown;
  net: unknown;
  layers: unknown;
  document: unknown;
}

export interface PourCapabilities {
  rebuildByIds: boolean;
  rebuildByLayer: boolean;
  commandGroup: boolean;
}

interface GroupRun {
  mechanism: 'command-group' | 'external-group' | 'none';
  groupId?: string;
  state: GroupState;
  /** commit/rollback timed out: it may still complete, so the group is dangling. */
  closeTimedOut?: 'commit' | 'rollback';
}

interface RebuildAttempt {
  strategy: 'ids' | 'layer';
  returnedCount?: number | null;
  /** Pour ids in the native return (getState_PourPrimitiveId); null when unreadable. */
  returnedPourIds?: string[] | null;
  /** True only when the new pour's returned filled records read back identically. */
  matched?: boolean;
  /** How the returned records compared with the post-state (see gradeReturnedFill). */
  evidence?: ReturnedFillGrade;
  fillCount?: number;
  error?: string;
  timedOut?: true;
  readBack?: 'unreadable' | 'timeout';
}

interface NativeRebuild {
  status: 'ok' | 'error' | 'non-array' | 'timeout';
  returnedCount: number | null;
  /** Returned IPCB_PrimitivePoured records grouped by pour; undefined when unreadable. */
  returned?: Map<string, PouredRecord[]>;
  /** A getter or geometry read of the native return timed out: no further native read. */
  returnTimedOut?: true;
  error?: string;
}

interface PourRun {
  classes: PourClasses;
  capabilities: PourCapabilities;
  request: PourRequest;
  baselineIds: Set<string>;
  baselinePoured: PouredRecord[];
  group: GroupRun;
  attempts: RebuildAttempt[];
  warnings: string[];
  errors: string[];
  collateral: string[];
  rollback: RollbackStatus;
  /** Re-checks the dispatcher-verified PCB before every later native step. */
  pin?: PcbFocusPin;
  focusLost?: boolean;
  pourId?: string;
  effective?: Record<string, unknown>;
  fill?: PourAttribution;
  rollbackReadBack?: RollbackReadBack;
  /** The outcome the run would have reported had its commitCommandGroup not timed out. */
  uncommittedOutcome?: Outcome;
  /** Every native stage that timed out; any entry makes the outcome unknown. */
  timeouts: TimeoutStage[];
}

interface RollbackReadBack {
  pourAbsent: boolean | null;
  baselineIntact: boolean | null;
  layerCopperMatchesBaseline: boolean | null;
  /** The complete Poured inventory on every layer equals the baseline inventory. */
  copperMatchesBaseline: boolean | null;
  /** No Poured record is attributed to a compensated (or any non-baseline) pour. */
  sourceCopperAbsent: boolean | null;
}

const NO_COPPER_PROOF = {
  layerCopperMatchesBaseline: null,
  copperMatchesBaseline: null,
  sourceCopperAbsent: null,
} as const;

const FILL_METHODS = new Set<FillMethod>(['solid', '45grid', '90grid']);
const MAX_POINTS = 512;
const SUGGESTION = 'Inspect the PCB before retrying.';

function nativeMethod(target: unknown, name: string): NativeFn | undefined {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return undefined;
  }
  const candidate = (target as Record<string, unknown>)[name];
  return typeof candidate === 'function' ? (candidate as NativeFn) : undefined;
}

async function invoke(target: unknown, name: string, ...args: unknown[]): Promise<unknown> {
  const fn = nativeMethod(target, name);
  if (!fn) throw new Error(`${name}() unavailable`);
  return await fn.apply(target, args);
}

/** A complete id inventory: unique, non-blank strings only; anything else is unreadable. */
function uniqueIds(ids: unknown): Set<string> | undefined {
  if (!Array.isArray(ids)) return undefined;
  const valid = ids.every((id) => typeof id === 'string' && id.trim() !== '');
  const set = new Set(ids as string[]);
  return valid && set.size === ids.length ? set : undefined;
}

/** Bridge error data keeping a native timeout typed on a pre-write refusal. */
function timeoutData(error: unknown): { timedOut: true } | undefined {
  return isNativeTimeout(error) ? { timedOut: true } : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCopperLayer(layer: unknown): layer is number {
  return (
    typeof layer === 'number' &&
    Number.isInteger(layer) &&
    (layer === 1 || layer === 2 || (layer >= 15 && layer <= 44))
  );
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function optionalNumber(value: unknown, min: number): number | undefined | null {
  if (value === undefined) return undefined;
  return finite(value) && value >= min ? value : null;
}

function readRectangle(value: unknown): ZoneRectangle | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return undefined;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

function readPoints(value: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(value) || value.length < 3 || value.length > MAX_POINTS) return undefined;
  const points = value.map((p) => [(p as { x?: unknown })?.x, (p as { y?: unknown })?.y]);
  return points.every(([x, y]) => finite(x) && finite(y))
    ? (points as Array<[number, number]>)
    : undefined;
}

/** Explicitly closed EasyEDA L polyline source for the requested points. */
export function closedPolylineSource(points: ReadonlyArray<[number, number]>): unknown[] {
  const first = points[0];
  if (!first) return [];
  const source: unknown[] = [first[0], first[1], 'L'];
  for (const [x, y] of points.slice(1)) source.push(x, y);
  source.push(first[0], first[1]);
  return source;
}

function doubleArea(points: ReadonlyArray<[number, number]>): number {
  let area = 0;
  points.forEach(([x, y], i) => {
    const next = points[(i + 1) % points.length];
    if (next) area += x * next[1] - next[0] * y;
  });
  return area;
}

/** Triangles cannot self-cross; larger polygons reuse the zone polyline validator. */
function validPolygon(points: ReadonlyArray<[number, number]>): boolean {
  if (points.length === 3) return Math.abs(doubleArea(points)) > 1e-8;
  return nativeClosedPolyline(closedPolylineSource(points)) !== undefined;
}

/** `unchanged`: native accepted the call and the returned copper equals both the post-state
 * and the old copper. Not a verified rebuild, but complete evidence that nothing changed. */
type RebuildItemStatus = 'error' | 'rebuilt' | 'unchanged' | 'unverified';
type UnverifiedReason =
  | 'timeout'
  | 'unsupported-inner-layer'
  | 'returned-unreadable'
  | 'omitted'
  | 'returned-unfilled'
  | 'wrong-layer'
  | 'post-state-mismatch'
  | 'unchanged-copper'
  | 'stale-subset';

const GRADE_REASON: Record<Exclude<ReturnedFillGrade, 'matched'>, UnverifiedReason> = {
  missing: 'omitted',
  unfilled: 'returned-unfilled',
  'wrong-layer': 'wrong-layer',
  'post-state-mismatch': 'post-state-mismatch',
  'unchanged-copper': 'unchanged-copper',
  'stale-subset': 'stale-subset',
};

/**
 * Existing fill is no proof of a rebuild. A target counts only when native accepted the call
 * and its own filled IPCB_PrimitivePoured records (by getState_PourPrimitiveId) read back
 * identically in the post-state (gradeReturnedFill). rebuildCopperRegions excludes inner-layer
 * copper and omits pours without a rebuild result (d.ts 0.4.33): such targets, and returned
 * records that are empty or identical old copper, are unverified, never rebuilt.
 */
function rebuildVerdict(
  native: NativeRebuild,
  pourId: string,
  target: { layer: number | undefined; unsupported: boolean },
  states: { before: PouredRecord[]; after: PouredRecord[] },
): { status: RebuildItemStatus; reason?: UnverifiedReason } {
  if (native.status === 'timeout') return { status: 'unverified', reason: 'timeout' };
  if (native.status !== 'ok') return { status: 'error' };
  if (target.unsupported) return { status: 'unverified', reason: 'unsupported-inner-layer' };
  if (!native.returned) return { status: 'unverified', reason: 'returned-unreadable' };
  const own = native.returned.get(pourId);
  const grade = gradeReturnedFill(pourId, target.layer, own, states.after, states.before);
  if (grade === 'matched') return { status: 'rebuilt' };
  if (grade === 'unchanged-copper') return { status: 'unchanged', reason: 'unchanged-copper' };
  return { status: 'unverified', reason: GRADE_REASON[grade] };
}

/** Marks the documented empty-layer no-op of a layer rebuild (nothing to rebuild). */
const NO_TARGETS = { noOp: true, reason: 'no-targets' } as const;

export function boundingRectangle(points: ReadonlyArray<[number, number]>): ZoneRectangle {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const top = Math.max(...ys);
  const left = Math.min(...xs);
  // Native R rectangles extend right and down from (x, y).
  return { x: left, y: top, width: Math.max(...xs) - left, height: top - Math.min(...ys) };
}

export function createPcbPourOperations(
  dependencies: PcbPourOperationDependencies,
): PcbPourOperations {
  const { readFirstPath, readState, extractPrimitiveId } = dependencies;
  // The dispatcher owns one latch shared with the legacy pcb.rebuildCopper. A server
  // timeout does not stop a running native write; never start another copper write, and
  // never retry after an unverified end state.
  const latch = dependencies.copperWriteLatch ?? createCopperWriteLatch();

  const fail = (code: string, text: string, data?: unknown): Error =>
    dependencies.createBridgeError(code, text, SUGGESTION, data);

  async function requireFocus(pin: PcbFocusPin | undefined): Promise<void> {
    if (!(await pcbFocusHeld(readFirstPath, pin))) {
      throw fail(
        'TARGET_DOCUMENT_MISMATCH',
        'The focused PCB changed before the write; nothing written.',
      );
    }
  }

  /** After a write: a focus change stops every later native call (latched once). */
  async function held(run: PourRun): Promise<boolean> {
    if (run.focusLost) return false;
    if (await pcbFocusHeld(readFirstPath, run.pin)) return true;
    run.focusLost = true;
    run.errors.push(FOCUS_LOST);
    return false;
  }

  /** Record a native timeout: the call may still finish, so no later stage may mutate. */
  function noteTimeout(run: PourRun, stage: TimeoutStage): void {
    if (!run.timeouts.includes(stage)) run.timeouts.push(stage);
  }

  /** Stop without commit, rollback or delete; an open group is reported dangling. */
  function stopUnknown(run: PourRun, reason?: string): Outcome {
    if (reason) run.errors.push(reason);
    if (run.group.state === 'open') {
      run.group.state = 'dangling';
      run.warnings.push('Command group left open; it was neither committed nor rolled back.');
    }
    return 'unknown';
  }

  function parseGeometry(params: Record<string, unknown>): Partial<PourRequest> {
    const hasRect = params.rectangle !== undefined;
    if (hasRect === (params.points !== undefined)) {
      throw fail('INVALID_PARAMS', 'Provide exactly one of rectangle or points.');
    }
    if (hasRect) {
      const rectangle = readRectangle(params.rectangle);
      if (!rectangle)
        throw fail('INVALID_PARAMS', 'rectangle needs finite x, y, width>0, height>0.');
      return { rectangle };
    }
    const points = readPoints(params.points);
    if (!points || !validPolygon(points)) {
      throw fail('GEOMETRY_INVALID', 'points must form a simple polygon of 3-512 vertices.');
    }
    return { points };
  }

  function parseOptions(params: Record<string, unknown>): Omit<PourRequest, 'netName' | 'layer'> {
    const priority = optionalNumber(params.priority, 0);
    const lineWidth = optionalNumber(params.lineWidth, 0);
    const fillMethod = (params.fillMethod ?? 'solid') as FillMethod;
    const bad =
      !FILL_METHODS.has(fillMethod) ||
      priority === null ||
      (priority !== undefined && !Number.isInteger(priority)) ||
      lineWidth === null ||
      lineWidth === 0 ||
      typeof params.pourName !== 'string' ||
      !params.pourName.trim() ||
      (params.lock !== undefined && typeof params.lock !== 'boolean');
    if (bad) throw fail('INVALID_PARAMS', 'Invalid pour options.');
    return {
      fillMethod,
      preserveSilos: params.preserveSilos === true,
      pourName: params.pourName as string,
      ...(priority !== undefined ? { priority } : {}),
      ...(lineWidth !== undefined ? { lineWidth } : {}),
      ...(params.lock !== undefined ? { lock: params.lock as boolean } : {}),
      allowUnfilled: params.allowUnfilled === true,
      externalGroup: params.commandGroup === 'external',
    };
  }

  function parsePourRequest(params: Record<string, unknown>): PourRequest {
    const netName = params.netName;
    if (typeof netName !== 'string' || !netName.trim() || netName.length > 255) {
      throw fail('INVALID_PARAMS', 'netName must be a non-empty net name.');
    }
    if (!isCopperLayer(params.layer)) throw fail('INVALID_PARAMS', 'layer must be a copper layer.');
    return {
      netName,
      layer: params.layer,
      ...parseGeometry(params),
      ...parseOptions(params),
    } as PourRequest;
  }

  function readClasses(): PourClasses {
    const read = (name: string) => readFirstPath<unknown>([name, name.replace(/^PCB_/, 'pcb_')]);
    return {
      pour: read('PCB_PrimitivePour'),
      poured: read('PCB_PrimitivePoured'),
      polygon: read('PCB_MathPolygon'),
      net: read('PCB_Net'),
      layers: read('PCB_Layer'),
      document: read('PCB_Document'),
    };
  }

  function capabilitiesOf(classes: PourClasses): PourCapabilities {
    return {
      rebuildByIds: typeof nativeMethod(classes.pour, 'rebuildCopperRegions') === 'function',
      rebuildByLayer:
        typeof nativeMethod(classes.pour, 'rebuildCopperRegionsByLayer') === 'function',
      commandGroup: ['beginCommandGroup', 'commitCommandGroup', 'rollbackCommandGroup'].every(
        (name) => typeof nativeMethod(classes.document, name) === 'function',
      ),
    };
  }

  function requireMembers(
    classes: PourClasses,
    members: ReadonlyArray<[keyof PourClasses, string]>,
  ) {
    const missing = members
      .filter(([key, name]) => !nativeMethod(classes[key], name))
      .map(([key, name]) => `${key}.${name}`);
    if (missing.length > 0) {
      throw fail('NATIVE_API_UNAVAILABLE', `Missing native API: ${missing.join(', ')}.`, {
        capabilities: capabilitiesOf(classes),
      });
    }
  }

  function resolveAddRuntime(request: PourRequest): {
    classes: PourClasses;
    capabilities: PourCapabilities;
  } {
    const classes = readClasses();
    requireMembers(classes, [
      ['pour', 'create'],
      ['pour', 'get'],
      ['pour', 'getAllPrimitiveId'],
      ['pour', 'delete'],
      ['poured', 'getAll'],
      ['polygon', 'createPolygon'],
    ]);
    const capabilities = capabilitiesOf(classes);
    if (!capabilities.rebuildByIds && !capabilities.rebuildByLayer && !request.allowUnfilled) {
      throw fail(
        'NATIVE_API_UNAVAILABLE',
        'No copper rebuild API (rebuildCopperRegions / rebuildCopperRegionsByLayer); set allowUnfilled to create an unfilled pour.',
        { capabilities },
      );
    }
    return { classes, capabilities };
  }

  /** Pour ids; undefined when unreadable, TIMED_OUT when the read timed out. */
  async function readIds(pour: unknown): Promise<IdRead> {
    try {
      return uniqueIds(await invoke(pour, 'getAllPrimitiveId'));
    } catch (error) {
      return isNativeTimeout(error) ? TIMED_OUT : undefined;
    }
  }

  function idSet(read: IdRead): Set<string> | undefined {
    return read === TIMED_OUT ? undefined : read;
  }

  async function assertNet(classes: PourClasses, netName: string): Promise<void> {
    const getter = nativeMethod(classes.net, 'getAllNetsName') ? 'getAllNetsName' : 'getAllNetName';
    let names: unknown;
    try {
      names = await invoke(classes.net, getter);
    } catch (error) {
      throw fail(
        'PREFLIGHT_UNAVAILABLE',
        `Net list unreadable: ${message(error)}`,
        timeoutData(error),
      );
    }
    if (!Array.isArray(names)) throw fail('PREFLIGHT_UNAVAILABLE', 'Net list unreadable.');
    if (!names.includes(netName)) throw fail('NET_NOT_FOUND', `Net ${netName} is not on this PCB.`);
  }

  async function copperLayerEnabled(layers: unknown, layer: number): Promise<boolean | undefined> {
    if (nativeMethod(layers, 'getAllLayers')) {
      const all = await invoke(layers, 'getAllLayers');
      if (Array.isArray(all)) {
        const item = all.find((entry) => dependencies.isRecord(entry) && entry.id === layer) as
          Record<string, unknown> | undefined;
        return item !== undefined && item.type === 'SIGNAL' && item.layerStatus !== 0;
      }
    }
    if (!nativeMethod(layers, 'getTheNumberOfCopperLayers')) return undefined;
    const count = await invoke(layers, 'getTheNumberOfCopperLayers');
    if (!finite(count)) return undefined;
    return layer <= 2 ? count >= 2 : layer - 15 < count - 2;
  }

  async function assertLayer(classes: PourClasses, layer: number): Promise<void> {
    let enabled: boolean | undefined;
    try {
      enabled = await copperLayerEnabled(classes.layers, layer);
    } catch (error) {
      throw fail('PREFLIGHT_UNAVAILABLE', 'Copper layers unreadable.', timeoutData(error));
    }
    if (enabled === undefined) throw fail('PREFLIGHT_UNAVAILABLE', 'Copper layers unreadable.');
    if (!enabled)
      throw fail('LAYER_NOT_AVAILABLE', `Layer ${layer} is not an enabled signal layer.`);
  }

  async function checkBoardGeometry(request: PourRequest): Promise<ZoneOutlineEvidence> {
    const bounds = request.rectangle ?? boundingRectangle(request.points ?? []);
    const evidence = await evaluateZoneOutlineEvidence(bounds, readFirstPath, readState);
    if (evidence.status === 'outside-board' || evidence.intersection === 'outside') {
      throw fail('GEOMETRY_OUTSIDE_BOARD', 'The pour outline lies outside the board outline.', {
        boardGeometry: evidence,
      });
    }
    return evidence;
  }

  function buildPolygon(classes: PourClasses, request: PourRequest): unknown {
    const r = request.rectangle;
    const source = r
      ? ['R', r.x, r.y, r.width, r.height, 0, 0]
      : closedPolylineSource(request.points ?? []);
    let polygon: unknown;
    try {
      polygon = nativeMethod(classes.polygon, 'createPolygon')?.call(classes.polygon, source);
    } catch (error) {
      throw fail('GEOMETRY_INVALID', `createPolygon failed: ${message(error)}`);
    }
    if (polygon === undefined || polygon === null) {
      throw fail('GEOMETRY_INVALID', 'createPolygon rejected the outline.');
    }
    return polygon;
  }

  async function openGroup(
    classes: PourClasses,
    capabilities: PourCapabilities,
    request: PourRequest,
  ): Promise<GroupRun> {
    if (request.externalGroup) return { mechanism: 'external-group', state: 'external' };
    if (!capabilities.commandGroup) return { mechanism: 'none', state: 'none' };
    let reply: unknown;
    try {
      reply = await invoke(classes.document, 'beginCommandGroup', `MCP pour ${request.pourName}`);
    } catch (error) {
      // A timed-out begin may still open the group: keep the timeout typed.
      throw fail(
        'COMMAND_GROUP_STATE_UNKNOWN',
        `beginCommandGroup failed: ${message(error)}`,
        timeoutData(error),
      );
    }
    const groupId = dependencies.isRecord(reply) ? reply.groupId : undefined;
    if (typeof groupId !== 'string' || !groupId.trim()) {
      throw fail('COMMAND_GROUP_STATE_UNKNOWN', 'beginCommandGroup returned no group id.');
    }
    return { mechanism: 'command-group', groupId, state: 'open' };
  }

  /** Timeouts stay distinct from failures: a timed-out close may still complete. */
  async function closeGroup(run: PourRun, action: 'commit' | 'rollback'): Promise<CloseResult> {
    const name = action === 'commit' ? 'commitCommandGroup' : 'rollbackCommandGroup';
    let result: CloseResult = 'failed';
    try {
      if (await held(run)) {
        const reply = await invoke(run.classes.document, name, run.group.groupId);
        result = reply === true ? 'ok' : 'failed';
      }
    } catch (error) {
      run.errors.push(`${name} threw: ${message(error)}`);
      if (isNativeTimeout(error)) {
        result = 'timeout';
        noteTimeout(run, action);
      }
    }
    run.group.state =
      result === 'ok' ? (action === 'commit' ? 'committed' : 'rolled_back') : 'dangling';
    if (result === 'timeout') {
      run.group.closeTimedOut = action;
      run.warnings.push(
        `${name} timed out and may still complete; command group left dangling, no further writes.`,
      );
    } else if (result === 'failed') {
      run.warnings.push(`${name} did not return true; command group may still be open.`);
    }
    return result;
  }

  /** A timed-out commit is never an applied verdict: unknown, with what it would have been. */
  async function commit(run: PourRun, outcome: Outcome): Promise<Outcome> {
    if (run.group.mechanism !== 'command-group') return outcome;
    if ((await closeGroup(run, 'commit')) !== 'timeout') return outcome;
    run.uncommittedOutcome = outcome;
    return 'unknown';
  }

  function idProof(
    run: PourRun,
    ids: Set<string> | undefined,
    checkIds: readonly string[],
  ): Pick<RollbackReadBack, 'pourAbsent' | 'baselineIntact'> {
    return {
      pourAbsent: ids
        ? [...ids].every((id) => run.baselineIds.has(id)) && checkIds.every((id) => !ids.has(id))
        : null,
      baselineIntact: ids ? [...run.baselineIds].every((id) => ids.has(id)) : null,
    };
  }

  /** Restoration needs full pre/post id equality: pourAbsent plus baselineIntact. A timed-out
   * read stops the proof there (no second read) and leaves it unproven. */
  async function rollbackProof(
    run: PourRun,
    checkIds: readonly string[],
  ): Promise<RollbackReadBack> {
    const none = { pourAbsent: null, baselineIntact: null, ...NO_COPPER_PROOF };
    if (!(await held(run))) return none;
    const ids = await readIds(run.classes.pour);
    if (ids === TIMED_OUT) {
      noteTimeout(run, 'inventory');
      return none;
    }
    const records = await readPouredRecords(run.classes.poured, readState);
    if (records === TIMED_OUT) noteTimeout(run, 'readback');
    return {
      ...idProof(run, ids, checkIds),
      ...(Array.isArray(records) ? copperProof(run, records, checkIds) : NO_COPPER_PROOF),
    };
  }

  /** Copper restoration over the complete inventory of every layer: rebuilt copper may land on
   * another layer than the pour's, so the requested layer alone never proves restoration. */
  function copperProof(
    run: PourRun,
    records: readonly PouredRecord[],
    checkIds: readonly string[],
  ): Omit<RollbackReadBack, 'pourAbsent' | 'baselineIntact'> {
    const layer = run.request.layer;
    const all = (list: readonly PouredRecord[]) =>
      JSON.stringify([...signaturesBySource(list)].sort(([a], [b]) => a.localeCompare(b)));
    return {
      layerCopperMatchesBaseline:
        layerSignature(records, layer) === layerSignature(run.baselinePoured, layer),
      copperMatchesBaseline: all(records) === all(run.baselinePoured),
      sourceCopperAbsent: records.every(
        (record) =>
          record.pourId === undefined ||
          (!checkIds.includes(record.pourId) && run.baselineIds.has(record.pourId)),
      ),
    };
  }

  /** After a timed-out rollback or delete: no further write, one diagnostic pour-id read. */
  async function rollbackTimedOut(run: PourRun, checkIds: readonly string[]): Promise<Outcome> {
    const read = (await held(run)) ? await readIds(run.classes.pour) : undefined;
    if (read === TIMED_OUT) noteTimeout(run, 'inventory');
    const proof = idProof(run, idSet(read), checkIds);
    run.rollbackReadBack = { ...proof, ...NO_COPPER_PROOF };
    run.rollback = run.rollbackReadBack.pourAbsent === true ? 'partial' : 'failed';
    return stopUnknown(run);
  }

  /** Exact-id compensation; a baseline id is never ours and is never deleted. A timeout is
   * kept as TIMED_OUT: the delete may still complete, so it is never read as a failure. */
  async function deleteExact(
    run: PourRun,
    ids: readonly string[],
  ): Promise<typeof TIMED_OUT | undefined> {
    const owned = ids.filter((id) => !run.baselineIds.has(id));
    if (owned.length < ids.length) run.errors.push('Refused to delete a pre-existing pour id.');
    if (owned.length === 0 || !(await held(run))) return undefined;
    try {
      const deleted = await invoke(run.classes.pour, 'delete', owned);
      if (deleted !== true) run.errors.push('Pour.delete did not return true.');
    } catch (error) {
      run.errors.push(`Pour.delete threw: ${message(error)}`);
      if (isNativeTimeout(error)) {
        noteTimeout(run, 'delete');
        return TIMED_OUT;
      }
    }
    return undefined;
  }

  /** Undo our writes: own group → rollbackCommandGroup, else exact-id delete; then read back. */
  async function undo(
    run: PourRun,
    deleteIds: readonly string[],
    checkIds: readonly string[],
    reason: string,
  ): Promise<Outcome> {
    run.errors.push(reason);
    const closed =
      run.group.mechanism === 'command-group' ? await closeGroup(run, 'rollback') : 'failed';
    if (closed === 'timeout') return rollbackTimedOut(run, checkIds);
    const deleted = closed !== 'ok' ? await deleteExact(run, deleteIds) : undefined;
    if (deleted === TIMED_OUT) {
      run.errors.push('Pour.delete timed out and may still complete; no further write or retry.');
      return rollbackTimedOut(run, checkIds);
    }
    const proof = await rollbackProof(run, checkIds);
    run.rollbackReadBack = proof;
    const restored =
      proof.baselineIntact === true &&
      proof.layerCopperMatchesBaseline === true &&
      proof.copperMatchesBaseline === true &&
      proof.sourceCopperAbsent === true &&
      run.group.state !== 'dangling';
    if (proof.pourAbsent !== true) run.rollback = 'failed';
    else run.rollback = restored ? 'compensated' : 'partial';
    return run.rollback === 'compensated' ? 'rolled_back' : 'unknown';
  }

  async function nativeCreate(
    run: PourRun,
    polygon: unknown,
  ): Promise<{ returnedId?: string; createError?: string; timedOut?: true }> {
    const r = run.request;
    try {
      const created = await invoke(
        run.classes.pour,
        'create',
        r.netName,
        r.layer,
        polygon,
        r.fillMethod,
        r.preserveSilos,
        r.pourName,
        r.priority,
        r.lineWidth,
        r.lock,
      );
      const returnedId = extractPrimitiveId(created) || undefined;
      return returnedId ? { returnedId } : {};
    } catch (error) {
      const createError = `Pour.create threw: ${message(error)}`;
      return isNativeTimeout(error) ? { createError, timedOut: true } : { createError };
    }
  }

  /** A timed-out create may still finish: one read-back, no rollback, delete or retry. */
  function createTimedOut(run: PourRun, createError: string, read: IdRead) {
    const ids = idSet(read);
    const seen = ids ? [...ids].filter((id) => !run.baselineIds.has(id)) : null;
    run.errors.push(createError);
    const evidence = seen ? `new pour ids ${JSON.stringify(seen)}` : 'pour ids unreadable';
    return stopUnknown(run, `Pour.create timed out (${evidence}); no rollback or retry attempted.`);
  }

  async function createPour(
    run: PourRun,
    polygon: unknown,
  ): Promise<{ newId: string; adopted: boolean } | { outcome: Outcome }> {
    const { returnedId, createError, timedOut } = await nativeCreate(run, polygon);
    if (timedOut) noteTimeout(run, 'create');
    if (!(await held(run))) return { outcome: stopUnknown(run, createError) };
    const ids = await readIds(run.classes.pour);
    if (ids === TIMED_OUT) noteTimeout(run, 'inventory');
    if (timedOut && createError) return { outcome: createTimedOut(run, createError, ids) };
    if (ids === TIMED_OUT) {
      const why = 'Pour ids read timed out after create; no rollback, delete or retry attempted.';
      return { outcome: stopUnknown(run, createError ? `${createError} ${why}` : why) };
    }
    if (!ids) return { outcome: await undoUnreadable(run, returnedId) };
    return attributeCreate(run, ids, returnedId, createError);
  }

  async function attributeCreate(
    run: PourRun,
    ids: Set<string>,
    returnedId: string | undefined,
    createError: string | undefined,
  ): Promise<{ newId: string; adopted: boolean } | { outcome: Outcome }> {
    const own = returnedId ? [returnedId] : [];
    const newIds = [...ids].filter((id) => !run.baselineIds.has(id));
    if (newIds.length === 0) return { outcome: await noPourCreated(run, createError, ids) };
    const [only] = newIds;
    if (newIds.length === 1 && only && !createError && (!returnedId || returnedId === only)) {
      // Without a returned id the single new id is only adopted from the inventory diff;
      // executePour must then prove it by the pourName nonce before treating it as ours.
      return { newId: only, adopted: !returnedId };
    }
    const ours = returnedId && newIds.includes(returnedId) ? own : [];
    const why = createError ?? `Cannot attribute new pour ids (${newIds.length}).`;
    return { outcome: await undo(run, ours, newIds, why) };
  }

  /**
   * With the inventory unreadable, a returned id is ours only when it is absent from the
   * baseline and reads back with this request's pourName nonce.
   */
  async function provenOwn(run: PourRun, id: string): Promise<boolean | typeof TIMED_OUT> {
    if (run.baselineIds.has(id) || !(await held(run))) return false;
    try {
      const pour = await invoke(run.classes.pour, 'get', id);
      // The read-back must be the requested pour itself, not another object.
      return (
        Boolean(pour) &&
        strictState(pour, 'PrimitiveId') === id &&
        strictState(pour, 'PourName') === run.request.pourName
      );
    } catch (error) {
      if (!isNativeTimeout(error)) return false;
      noteTimeout(run, 'verify');
      return TIMED_OUT;
    }
  }

  /** Post-create ids unreadable: delete only a returned id with proven ownership. A timed-out
   * ownership read stops every later native call (no rollback or delete). */
  async function undoUnreadable(run: PourRun, returnedId: string | undefined): Promise<Outcome> {
    const proven = returnedId ? await provenOwn(run, returnedId) : false;
    if (proven === TIMED_OUT) {
      return stopUnknown(run, 'Pour.get timed out proving ownership; no rollback or delete.');
    }
    const own = returnedId && proven ? [returnedId] : [];
    return undo(run, own, own, 'Pour ids unreadable after create.');
  }

  /** not_created only when the post-create pour ids equal the baseline exactly. */
  async function noPourCreated(
    run: PourRun,
    createError: string | undefined,
    ids: Set<string>,
  ): Promise<Outcome> {
    run.errors.push(createError ?? 'Pour.create produced no new pour.');
    const missing = [...run.baselineIds].filter((id) => !ids.has(id));
    if (missing.length > 0) {
      run.errors.push(
        `Pre-existing pour ids missing after create (${missing.join(', ')}); no proof nothing changed.`,
      );
    }
    if (run.group.mechanism === 'command-group') await closeGroup(run, 'rollback');
    return run.group.state === 'dangling' || missing.length > 0 ? 'unknown' : 'not_created';
  }

  function compareOptional(
    run: PourRun,
    label: string,
    requested: unknown,
    effective: unknown,
  ): void {
    if (requested === undefined) return;
    const same =
      finite(requested) && finite(effective)
        ? Math.abs(requested - effective) <= 0.01
        : requested === effective;
    if (!same) {
      run.warnings.push(
        `${label}: requested ${JSON.stringify(requested)}, effective ${JSON.stringify(effective ?? null)}.`,
      );
    }
  }

  /**
   * Strict primitive state: a failed getter or a bridge `ERROR: ...` value reads as undefined
   * (never equal to a requested value); a native getter timeout is rethrown typed.
   */
  function strictState(primitive: unknown, key: string): unknown {
    const value = readPrimitiveState(primitive, key, readState);
    return value === UNREADABLE ? undefined : value;
  }

  /** Read-back mismatches, or TIMED_OUT: a timed-out read is never a mismatch to compensate. */
  async function verifyPour(run: PourRun, id: string): Promise<string[] | typeof TIMED_OUT> {
    if (!(await held(run))) return [FOCUS_LOST];
    try {
      const pour = await invoke(run.classes.pour, 'get', id);
      return pour ? pourMismatches(run, id, pour) : ['Pour.get returned nothing for the new pour.'];
    } catch (error) {
      if (!isNativeTimeout(error)) return [`Pour.get threw: ${message(error)}`];
      noteTimeout(run, 'verify');
      run.errors.push(`Pour.get threw: ${message(error)}`);
      return TIMED_OUT;
    }
  }

  /** Requested vs effective state of the read-back pour; getter timeouts propagate typed. */
  function pourMismatches(run: PourRun, id: string, pour: unknown): string[] {
    const readId = strictState(pour, 'PrimitiveId');
    if (readId !== id) {
      // Another object's state is no evidence for this pour: never adopt it as effective.
      return [`Pour.get(${id}) returned primitive ${JSON.stringify(readId ?? null)}.`];
    }
    const s = (key: string) => strictState(pour, key);
    const r = run.request;
    run.effective = {
      net: s('Net'),
      layer: s('Layer'),
      fillMethod: s('PourFillMethod'),
      preserveSilos: s('PreserveSilos'),
      pourName: s('PourName'),
      priority: s('PourPriority'),
      lineWidth: s('LineWidth'),
      lock: s('PrimitiveLock'),
    };
    const e = run.effective;
    compareOptional(run, 'pourName', r.pourName, e.pourName);
    compareOptional(run, 'priority', r.priority, e.priority);
    compareOptional(run, 'lineWidth', r.lineWidth, e.lineWidth);
    compareOptional(run, 'lock', r.lock, e.lock);
    const hard: Array<[string, unknown, unknown]> = [
      ['net', r.netName, e.net],
      ['layer', r.layer, e.layer],
      ['fillMethod', r.fillMethod, e.fillMethod],
      ['preserveSilos', r.preserveSilos, e.preserveSilos],
    ];
    return hard
      .filter(([, want, got]) => want !== got)
      .map(
        ([key, want, got]) =>
          `${key} read back ${JSON.stringify(got ?? null)}, expected ${JSON.stringify(want)}.`,
      );
  }

  /** Native rebuild for the new pour; its own returned Poured records, or undefined. */
  async function nativeRebuildOnce(
    run: PourRun,
    attempt: RebuildAttempt,
    id: string,
  ): Promise<PouredRecord[] | undefined> {
    try {
      const returned =
        attempt.strategy === 'ids'
          ? await invoke(run.classes.pour, 'rebuildCopperRegions', [id])
          : await invoke(run.classes.pour, 'rebuildCopperRegionsByLayer', run.request.layer);
      attempt.returnedCount = Array.isArray(returned) ? returned.length : null;
      const grouped = returnedPouredByPour(returned, readState);
      if (grouped === TIMED_OUT) {
        // A timed-out getter read of the return: no further native call, outcome unknown.
        attempt.returnedPourIds = null;
        attempt.readBack = 'timeout';
        attempt.timedOut = true;
        noteTimeout(run, 'readback');
        return undefined;
      }
      attempt.returnedPourIds = grouped ? [...grouped.keys()] : null;
      return grouped?.get(id);
    } catch (error) {
      attempt.error = message(error);
      if (isNativeTimeout(error)) {
        attempt.timedOut = true;
        noteTimeout(run, 'rebuild');
      }
      return undefined;
    }
  }

  async function rebuildOnce(run: PourRun, attempt: RebuildAttempt, id: string): Promise<boolean> {
    if (!(await held(run))) return false;
    const own = await nativeRebuildOnce(run, attempt, id);
    if (attempt.readBack === 'timeout' || !(await held(run))) return false;
    const records = await readPouredRecords(run.classes.poured, readState);
    if (records === TIMED_OUT) {
      attempt.readBack = 'timeout';
      attempt.timedOut = true;
      noteTimeout(run, 'readback');
      return false;
    }
    if (!records) {
      attempt.readBack = 'unreadable';
      return false;
    }
    run.fill = attributeFill(records, id);
    attempt.fillCount = run.fill.fillCount;
    attempt.evidence = gradeReturnedFill(id, run.request.layer, own, records, run.baselinePoured);
    attempt.matched = attempt.evidence === 'matched';
    run.collateral = changedSources(run.baselinePoured, records).filter((key) => key !== id);
    // A timed-out rebuild may still be running: its read-back is evidence, never success.
    // Copper counts only when native returned this pour's own filled records and they read
    // back identically (matched implies fillCount > 0).
    return run.fill.fillCount > 0 && !attempt.timedOut && attempt.matched;
  }

  /** Rebuild by id first, then by layer; success only by Poured attribution to the new id. */
  async function rebuildAndAttribute(run: PourRun, id: string): Promise<boolean> {
    const strategies: Array<RebuildAttempt['strategy']> = [];
    if (run.capabilities.rebuildByIds) strategies.push('ids');
    if (run.capabilities.rebuildByLayer) strategies.push('layer');
    for (const strategy of strategies) {
      const attempt: RebuildAttempt = { strategy };
      run.attempts.push(attempt);
      if (await rebuildOnce(run, attempt, id)) return true;
      // No fallback write after a timeout or a focus change.
      if (attempt.timedOut || run.focusLost) return false;
    }
    return false;
  }

  function rebuildStopped(run: PourRun): boolean {
    return run.focusLost === true || run.attempts.some((attempt) => attempt.timedOut);
  }

  /**
   * A pour adopted from the inventory diff whose pourName nonce does not read back exactly
   * may belong to someone else: never delete or roll it back. Close our own group by commit
   * (non-destructive) and leave the PCB for the user to reconcile.
   */
  async function attributionFailure(run: PourRun, id: string): Promise<Outcome> {
    run.errors.push(
      `Pour.create returned no id and new pour ${id} does not carry the requested pourName ` +
        `(read back ${JSON.stringify(run.effective?.pourName ?? null)}); it cannot be ` +
        'attributed to this request and was not deleted.',
    );
    if (run.group.mechanism === 'command-group') {
      run.warnings.push('Command group committed without rollback: the new pour is unattributed.');
      await closeGroup(run, 'commit');
    }
    return 'unknown';
  }

  async function executePour(run: PourRun, polygon: unknown): Promise<Outcome> {
    const created = await createPour(run, polygon);
    if ('outcome' in created) return created.outcome;
    const id = created.newId;
    const mismatches = await verifyPour(run, id);
    if (run.focusLost) return stopUnknown(run);
    if (mismatches === TIMED_OUT) {
      if (!created.adopted) run.pourId = id;
      return stopUnknown(run, 'Pour.get timed out verifying the new pour; no rebuild or rollback.');
    }
    if (created.adopted && run.effective?.pourName !== run.request.pourName) {
      return attributionFailure(run, id);
    }
    run.pourId = id;
    if (mismatches.length > 0) return undo(run, [id], [id], mismatches.join(' '));
    if (await rebuildAndAttribute(run, id)) return commit(run, 'created_filled');
    if (rebuildStopped(run)) {
      return stopUnknown(
        run,
        'Copper rebuild timed out or focus changed; no fallback or rollback.',
      );
    }
    if (run.request.allowUnfilled) return keepUnfilled(run, id);
    return undo(run, [id], [id], 'No copper fill is attributed to the new pour.');
  }

  /**
   * Copper of the new pour for allowUnfilled: the latest rebuild read-back, or (with no
   * rebuild API) one Poured read. Unreadable copper is unknown, never confirmed absence.
   */
  async function unfilledCopper(
    run: PourRun,
    id: string,
  ): Promise<'absent' | 'present' | 'unreadable' | 'timeout'> {
    const last = run.attempts[run.attempts.length - 1];
    if (last) {
      if (last.fillCount === undefined) return 'unreadable';
      return last.fillCount > 0 ? 'present' : 'absent';
    }
    if (!(await held(run))) return 'unreadable';
    const records = await readPouredRecords(run.classes.poured, readState);
    if (records === TIMED_OUT) {
      noteTimeout(run, 'readback');
      return 'timeout';
    }
    if (!records) return 'unreadable';
    run.fill = attributeFill(records, id);
    run.collateral = changedSources(run.baselinePoured, records).filter((key) => key !== id);
    return run.fill.fillCount > 0 ? 'present' : 'absent';
  }

  /** created_unfilled only on a readable post-state with no copper for the pour. Otherwise
   * the pour is kept (commit, non-destructive) but the outcome is unknown. */
  async function keepUnfilled(run: PourRun, id: string): Promise<Outcome> {
    const copper = await unfilledCopper(run, id);
    if (copper === 'timeout') {
      return stopUnknown(run, 'Poured read-back timed out; fill state unknown, no commit.');
    }
    if (run.focusLost) return stopUnknown(run);
    if (copper === 'absent') {
      run.warnings.push('No copper fill is attributed to the new pour (allowUnfilled).');
      return commit(run, 'created_unfilled');
    }
    run.errors.push(
      copper === 'present'
        ? 'Copper is attributed to the new pour but no rebuild return proves it; fill unverified.'
        : 'Poured copper unreadable; the new pour fill state is unknown (allowUnfilled).',
    );
    await commit(run, 'unknown');
    return 'unknown';
  }

  async function guardedExecute(run: PourRun, polygon: unknown): Promise<Outcome> {
    try {
      return await executePour(run, polygon);
    } catch (error) {
      run.errors.push(`Unexpected failure: ${message(error)}`);
      if (isNativeTimeout(error)) {
        noteTimeout(run, 'unexpected');
        return stopUnknown(run);
      }
      if (run.group.state === 'open') await closeGroup(run, 'rollback');
      return 'unknown';
    }
  }

  function pourResult(run: PourRun, outcome: Outcome, boardGeometry: ZoneOutlineEvidence) {
    return {
      outcome,
      ...(run.pourId !== undefined ? { pourId: run.pourId } : {}),
      persisted: false,
      capabilities: run.capabilities,
      commandGroup: run.group,
      rebuild: run.attempts,
      fill: run.fill ?? null,
      effective: run.effective ?? null,
      rollback: run.rollback,
      ...(run.rollbackReadBack ? { rollbackReadBack: run.rollbackReadBack } : {}),
      ...(run.uncommittedOutcome
        ? { commitTimedOut: true, uncommittedOutcome: run.uncommittedOutcome }
        : {}),
      ...(run.timeouts.length > 0
        ? { timedOut: true, nativeStatus: 'timeout', timedOutStages: run.timeouts }
        : {}),
      collateralPourIds: run.collateral,
      boardGeometry,
      warnings: run.warnings,
      errors: run.errors,
    };
  }

  async function runAddPour(request: PourRequest, pin?: PcbFocusPin): Promise<unknown> {
    await dependencies.requireActivePcbContext();
    const { classes, capabilities } = resolveAddRuntime(request);
    await assertNet(classes, request.netName);
    await assertLayer(classes, request.layer);
    const boardGeometry = await checkBoardGeometry(request);
    const polygon = buildPolygon(classes, request);
    await requireFocus(pin);
    const baselineRead = await readIds(classes.pour);
    const baselineIds = idSet(baselineRead);
    // A timed-out baseline read stops before the second one (no further native call).
    const baselinePoured =
      baselineRead === TIMED_OUT ? TIMED_OUT : await readPouredRecords(classes.poured, readState);
    if (!baselineIds || !Array.isArray(baselinePoured)) {
      throw inventoryUnreadable(
        'Pour/Poured inventory unreadable; nothing written.',
        baselinePoured === TIMED_OUT,
      );
    }
    await requireFocus(pin);
    const group = await openGroup(classes, capabilities, request);
    if (group.mechanism === 'command-group' && !(await pcbFocusHeld(readFirstPath, pin))) {
      throw fail(
        'COMMAND_GROUP_STATE_UNKNOWN',
        'Focused PCB changed after beginCommandGroup; nothing written.',
      );
    }
    const run: PourRun = {
      ...(pin ? { pin } : {}),
      classes,
      capabilities,
      request,
      baselineIds,
      baselinePoured,
      group,
      attempts: [],
      warnings: [],
      errors: [],
      collateral: [],
      rollback: 'not_needed',
      timeouts: [],
    };
    latch.requiresReconciliation = true;
    const outcome = await guardedExecute(run, polygon);
    const settled =
      outcome !== 'unknown' && run.group.state !== 'dangling' && run.timeouts.length === 0;
    if (settled) latch.requiresReconciliation = false;
    return pourResult(run, outcome, boardGeometry);
  }

  /** Every copper write (pour create, class or legacy rebuild) refuses on the shared latch. */
  function assertIdle(): void {
    if (latch.inProgress) {
      throw fail('POUR_BUSY', 'A copper write (pour create or rebuild) is already running.');
    }
    if (latch.requiresReconciliation) {
      throw fail(
        'RECONCILIATION_REQUIRED',
        'A previous copper write ended unverified. Inspect the PCB and reload the extension; nothing written.',
      );
    }
  }

  async function exclusive<T>(run: () => Promise<T>): Promise<T> {
    latch.inProgress = true;
    try {
      return await run();
    } finally {
      latch.inProgress = false;
    }
  }

  // ── pcb.rebuildPours ────────────────────────────────────────────────────

  function parseRebuild(params: Record<string, unknown>) {
    if (params.strategy === 'layer') {
      if (!isCopperLayer(params.layer))
        throw fail('INVALID_PARAMS', 'layer must be a copper layer.');
      return { strategy: 'layer' as const, layer: params.layer };
    }
    const ids = params.pourIds;
    const ok =
      params.strategy === 'ids' &&
      Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= 200 &&
      ids.every((id) => typeof id === 'string' && id.trim() !== '');
    if (!ok) throw fail('INVALID_PARAMS', 'strategy ids needs 1-200 pourIds.');
    return { strategy: 'ids' as const, pourIds: [...new Set(ids as string[])] };
  }

  /** Refusal before any write; a timed-out read stays typed (data.timedOut). */
  function inventoryUnreadable(text: string, timedOut: boolean): Error {
    return fail('INVENTORY_UNREADABLE', text, timedOut ? { timedOut: true } : undefined);
  }

  async function layerTargets(pour: unknown, layer: number): Promise<string[]> {
    let ids: Set<string> | undefined;
    try {
      ids = uniqueIds(await invoke(pour, 'getAllPrimitiveId', undefined, layer));
    } catch (error) {
      throw inventoryUnreadable(`Pour ids unreadable: ${message(error)}`, isNativeTimeout(error));
    }
    if (!ids) throw inventoryUnreadable('Pour ids unreadable or not unique.', false);
    return [...ids];
  }

  /** Pour id → layer for the whole Pour inventory; undefined unless complete and unique.
   * Strict reads: a failed getter is unreadable and a getter timeout propagates typed. */
  function pourLayers(all: unknown): Map<string, unknown> | undefined {
    if (!Array.isArray(all)) return undefined;
    const layers = new Map<string, unknown>();
    for (const item of all) {
      const id = strictState(item, 'PrimitiveId');
      if (typeof id !== 'string' || !id.trim() || layers.has(id)) return undefined;
      layers.set(id, strictState(item, 'Layer'));
    }
    return layers;
  }

  /**
   * rebuildCopperRegions excludes inner-layer copper (d.ts 0.4.33), so an inner-layer target
   * of strategy ids is refused before any write. An unreadable or timed-out layer read
   * refuses too: the rebuild is never started on an unproven target layer. Returns each
   * target's layer: the expected layer its rebuilt copper is graded against.
   */
  async function refuseInnerLayerTargets(
    pour: unknown,
    targets: readonly string[],
  ): Promise<Map<string, number>> {
    let layers: Map<string, unknown> | undefined;
    try {
      layers = pourLayers(await invoke(pour, 'getAll'));
    } catch (error) {
      const text = `Pour layers unreadable: ${message(error)}; nothing rebuilt.`;
      throw fail('PREFLIGHT_UNAVAILABLE', text, timeoutData(error));
    }
    const unread = targets.filter((id) => !isCopperLayer(layers?.get(id)));
    if (!layers || unread.length > 0) {
      throw fail('PREFLIGHT_UNAVAILABLE', 'Pour layers unreadable; nothing rebuilt.', {
        unreadablePourIds: layers ? unread : [...targets],
      });
    }
    const inner = targets.filter((id) => isInnerCopperLayer(layers.get(id)));
    if (inner.length > 0) {
      throw fail(
        'POUR_LAYER_STRATEGY_REQUIRED',
        `rebuildCopperRegions excludes inner-layer copper (${inner.join(', ')}); use strategy layer. Nothing rebuilt.`,
        { innerPourIds: inner, requiredStrategy: 'layer' },
      );
    }
    return new Map(targets.map((id) => [id, layers.get(id) as number]));
  }

  /** Target pour ids with the layer each is expected to be rebuilt on. */
  interface RebuildPlan {
    targets: string[];
    layers: Map<string, number>;
  }

  async function rebuildTargets(
    pour: unknown,
    request: ReturnType<typeof parseRebuild>,
  ): Promise<RebuildPlan> {
    if (request.strategy === 'layer') {
      const targets = await layerTargets(pour, request.layer);
      return { targets, layers: new Map(targets.map((id) => [id, request.layer])) };
    }
    const read = await readIds(pour);
    const all = idSet(read);
    if (!all) throw inventoryUnreadable('Pour ids unreadable.', read === TIMED_OUT);
    const missing = request.pourIds.filter((id) => !all.has(id));
    if (missing.length > 0)
      throw fail('POUR_NOT_FOUND', `Unknown pour ids: ${missing.join(', ')}.`);
    const layers = await refuseInnerLayerTargets(pour, request.pourIds);
    return { targets: request.pourIds, layers };
  }

  /**
   * A surface layer with no pours (complete unique id read) and no Poured copper (complete
   * inventory) has nothing to rebuild: the by-layer API documents [] and no change (d.ts
   * 0.4.33). Inner layers are never short-cut: the by-layer API also rebuilds plane copper.
   */
  function emptySurfaceLayer(
    request: ReturnType<typeof parseRebuild>,
    targets: readonly string[],
    before: readonly PouredRecord[],
  ): boolean {
    return (
      request.strategy === 'layer' &&
      !isInnerCopperLayer(request.layer) &&
      targets.length === 0 &&
      before.every((record) => record.layer !== request.layer)
    );
  }

  /** Pre-mutation no-op: no native call, no latch. */
  function noTargetsResult(classes: PourClasses, layer: number) {
    return {
      strategy: 'layer' as const,
      capabilities: capabilitiesOf(classes),
      persisted: false,
      nativeStatus: 'not-called' as const,
      nativeReturnedCount: null,
      returnedPourIds: null,
      complete: true,
      copperChanged: false,
      results: [],
      collateralPourIds: [],
      unverifiedPourIds: [],
      unchangedPourIds: [],
      allTargetsVerified: false,
      allTargetsSettled: false,
      layer,
      ...NO_TARGETS,
    };
  }

  async function runRebuild(
    request: ReturnType<typeof parseRebuild>,
    pin?: PcbFocusPin,
  ): Promise<unknown> {
    await dependencies.requireActivePcbContext();
    const classes = readClasses();
    requireMembers(classes, [
      ['pour', 'getAllPrimitiveId'],
      ['poured', 'getAll'],
      ['pour', request.strategy === 'ids' ? 'rebuildCopperRegions' : 'rebuildCopperRegionsByLayer'],
      ...(request.strategy === 'ids' ? [['pour', 'getAll'] as ['pour', string]] : []),
    ]);
    const plan = await rebuildTargets(classes.pour, request);
    const before = await readPouredRecords(classes.poured, readState);
    if (!Array.isArray(before)) {
      throw inventoryUnreadable(
        'Poured inventory unreadable; nothing rebuilt.',
        before === TIMED_OUT,
      );
    }
    // The empty-layer evidence was read on the pinned PCB, or nothing is reported.
    await requireFocus(pin);
    if (request.strategy === 'layer' && emptySurfaceLayer(request, plan.targets, before)) {
      return noTargetsResult(classes, request.layer);
    }
    return rebuildAndSettle(classes, request, plan, before, pin);
  }

  /** Latch before the native call; release only after every target was graded rebuilt (or
   * settled unchanged), or on the documented empty-layer no-op after full reconciliation.
   * Native error, timeout, unreadable read-back or any unverified target keeps it. */
  async function rebuildAndSettle(
    classes: PourClasses,
    request: ReturnType<typeof parseRebuild>,
    plan: RebuildPlan,
    before: PouredRecord[],
    pin: PcbFocusPin | undefined,
  ): Promise<unknown> {
    latch.requiresReconciliation = true;
    const native = await invokeRebuild(classes.pour, request, plan.targets);
    const focused = await pcbFocusHeld(readFirstPath, pin);
    // A timed-out read of the native return stops every further native read.
    const read =
      focused && !native.returnTimedOut
        ? await readPouredRecords(classes.poured, readState)
        : undefined;
    const after = Array.isArray(read) ? read : undefined;
    const result = rebuildResult(
      request.strategy,
      capabilitiesOf(classes),
      plan,
      before,
      after,
      native,
    );
    const readTimedOut = read === TIMED_OUT || native.returnTimedOut === true;
    const timedOut = native.status === 'timeout' || readTimedOut;
    const noOp = !timedOut && documentedNoOp(native, result, plan.targets);
    if (noOp || rebuildSettled(native, result, plan.targets, timedOut)) {
      latch.requiresReconciliation = false;
    }
    return {
      ...result,
      ...(noOp ? NO_TARGETS : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(readTimedOut ? { readBackTimedOut: true } : {}),
      ...(focused ? {} : { focusChanged: true }),
    };
  }

  /** Graded evidence, not acceptance alone: every target rebuilt, or proven unchanged (its
   * complete copper set equals the old copper and a fully read post-state), and no timeout. */
  function rebuildSettled(
    native: NativeRebuild,
    result: { complete: boolean; allTargetsSettled: boolean },
    targets: readonly string[],
    timedOut: boolean,
  ): boolean {
    return (
      native.status === 'ok' &&
      !timedOut &&
      result.complete &&
      targets.length > 0 &&
      result.allTargetsSettled
    );
  }

  /** The documented no-op (d.ts 0.4.33 rebuildCopperRegionsByLayer): no pour on the layer,
   * native returned [] and the complete Poured inventory read back unchanged. */
  function documentedNoOp(
    native: NativeRebuild,
    result: { complete: boolean; copperChanged?: boolean },
    targets: readonly string[],
  ): boolean {
    return (
      targets.length === 0 &&
      native.status === 'ok' &&
      native.returnedCount === 0 &&
      result.complete &&
      result.copperChanged === false
    );
  }

  async function invokeRebuild(
    pour: unknown,
    request: ReturnType<typeof parseRebuild>,
    targets: string[],
  ): Promise<NativeRebuild> {
    try {
      const returned =
        request.strategy === 'ids'
          ? await invoke(pour, 'rebuildCopperRegions', targets)
          : await invoke(pour, 'rebuildCopperRegionsByLayer', request.layer);
      if (!Array.isArray(returned)) return { status: 'non-array', returnedCount: null };
      const grouped = returnedPouredByPour(returned, readState);
      if (grouped === TIMED_OUT) {
        return { status: 'ok', returnedCount: returned.length, returnTimedOut: true };
      }
      return {
        status: 'ok',
        returnedCount: returned.length,
        ...(grouped ? { returned: grouped } : {}),
      };
    } catch (caught) {
      const status = isNativeTimeout(caught) ? 'timeout' : 'error';
      return { status, returnedCount: null, error: message(caught) };
    }
  }

  function rebuildResult(
    strategy: 'ids' | 'layer',
    capabilities: PourCapabilities,
    plan: RebuildPlan,
    before: PouredRecord[],
    after: PouredRecord[] | undefined,
    native: NativeRebuild,
  ) {
    const { targets } = plan;
    const base = {
      strategy,
      capabilities,
      persisted: false,
      nativeStatus: native.status,
      nativeReturnedCount: native.returnedCount,
      returnedPourIds: native.returned ? [...native.returned.keys()] : null,
    };
    const extra = native.error !== undefined ? { error: native.error } : {};
    if (!after) {
      const results = targets.map((pourId) => ({ pourId, status: 'unverified' as const }));
      const unverified = {
        unverifiedPourIds: targets,
        unchangedPourIds: [],
        allTargetsVerified: false,
        allTargetsSettled: false,
      };
      return { ...base, ...extra, complete: false, results, collateralPourIds: [], ...unverified };
    }
    const changed = changedSources(before, after);
    const results = targets.map((pourId) => {
      const fill = attributeFill(after, pourId);
      const layer = plan.layers.get(pourId);
      const unsupported = strategy === 'ids' && isInnerCopperLayer(layer);
      const verdict = rebuildVerdict(native, pourId, { layer, unsupported }, { before, after });
      return { pourId, ...verdict, ...fill, changed: changed.includes(pourId) };
    });
    // unchanged targets stay in unverifiedPourIds (not a verified rebuild) and are also
    // listed in unchangedPourIds so the server can report applied with verified:false.
    const unverifiedPourIds = results
      .filter((item) => item.status === 'unverified' || item.status === 'unchanged')
      .map((item) => item.pourId);
    const unchangedPourIds = results
      .filter((item) => item.status === 'unchanged')
      .map((item) => item.pourId);
    return {
      ...base,
      ...extra,
      complete: true,
      copperChanged: changed.length > 0,
      results,
      collateralPourIds: changed.filter((key) => !targets.includes(key)),
      unverifiedPourIds,
      unchangedPourIds,
      allTargetsVerified: results.every((item) => item.status === 'rebuilt'),
      allTargetsSettled: results.every(
        (item) => item.status === 'rebuilt' || item.status === 'unchanged',
      ),
    };
  }

  return {
    async addPour(params) {
      assertIdle();
      const request = parsePourRequest(params);
      return exclusive(() => runAddPour(request, readPcbFocusPin(params)));
    },
    async rebuildPours(params) {
      assertIdle();
      const request = parseRebuild(params);
      return exclusive(() => runRebuild(request, readPcbFocusPin(params)));
    },
  };
}
