import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { resolveBridgeFile, type BridgeFileDependencies } from './bridge-file.js';
import {
  FOCUS_LOST,
  isNativeTimeout,
  pcbFocusHeld,
  readPcbFocusPin,
} from './pcb-write-continuity.js';
import type { StagedFile } from './staged-file-store.js';

/** PCB image placement (pcb.addImage) from a resolveBridgeFile reference. Stream A. */
export interface PcbImageOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  readState: (primitive: unknown, key: string) => unknown;
  extractPrimitiveId: (result: unknown) => string;
  requireActivePcbContext: () => Promise<void>;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  /** Shared staged-file store accessors; pass both to resolveBridgeFile. */
  getStagedFile: (id: string) => StagedFile | undefined;
  consumeStagedFile: (id: string) => void;
  /** Global object used to resolve File/Blob constructors (toolkit.getGlobal + globalThis). */
  getGlobal: () => Record<string, unknown> | null;
  getBridgeMaxPayloadSize: () => number;
}

export interface PcbImageOperations {
  addImage(params: Record<string, unknown>): Promise<unknown>;
}

type NativeFn = (...args: unknown[]) => unknown;
type ImageOutcome = 'created' | 'rolled_back' | 'not_created' | 'unknown';
/** Native image stages whose timeout leaves the outcome unknown (`timedOutStages`). */
type ImageTimeoutStage = 'create' | 'verify' | 'inventory' | 'delete';
const TIMED_OUT = 'timeout' as const;
type IdRead = Set<string> | undefined | typeof TIMED_OUT;

/** Inline image bytes are capped well below the bridge frame. */
export const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_PIXELS = 8192;
const SUGGESTION = 'Inspect the PCB before retrying.';
// Trace option bounds from PCB_MathPolygon.convertImageToComplexPolygon.
const TRACE_RANGES: Array<[string, number, number]> = [
  ['tolerance', 0, 1],
  ['simplification', 0, 1],
  ['smoothing', 0, 1.33],
  ['despeckling', 0, 5],
];

interface ImageRequest {
  imageWidth: number;
  imageHeight: number;
  x: number;
  y: number;
  layer: number;
  width?: number;
  height?: number;
  rotation?: number;
  mirror?: boolean;
  lock?: boolean;
  trace: Record<string, number | boolean | undefined>;
}

interface ImageRuntime {
  math: unknown;
  image: unknown;
}

type Guard = () => Promise<boolean>;

interface ImageRun {
  runtime: ImageRuntime;
  request: ImageRequest;
  before: Set<string>;
  /** True while the dispatcher-verified PCB is still focused. */
  guard: Guard;
  errors: string[];
  /** Every native stage that timed out; any entry makes the outcome unknown. */
  timeouts: ImageTimeoutStage[];
}

interface CreateReply {
  returnedId?: string;
  timedOut: boolean;
}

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

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function inRange(layer: number, min: number, max: number): boolean {
  return layer >= min && layer <= max;
}

/** TPCB_LayersOfImage: copper, custom, silkscreen, solder mask, assembly, document, mechanical, drill drawing. */
export function isImageLayer(layer: unknown): layer is number {
  if (typeof layer !== 'number' || !Number.isInteger(layer)) return false;
  return (
    [1, 2, 3, 4, 5, 6, 9, 10, 13, 14, 56].includes(layer) ||
    inRange(layer, 15, 44) ||
    inRange(layer, 71, 100)
  );
}

function pixelCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_PIXELS;
}

function optionalPositive(value: unknown): boolean {
  return value === undefined || (finite(value) && value > 0);
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function readTrace(value: unknown): ImageRequest['trace'] | undefined {
  const trace = (value ?? {}) as Record<string, unknown>;
  if (typeof trace !== 'object' || Array.isArray(trace)) return undefined;
  const numbersOk = TRACE_RANGES.every(
    ([key, min, max]) =>
      trace[key] === undefined || (finite(trace[key]) && trace[key] >= min && trace[key] <= max),
  );
  const flagsOk = optionalBoolean(trace.whiteAsBackground) && optionalBoolean(trace.invert);
  return numbersOk && flagsOk ? (trace as ImageRequest['trace']) : undefined;
}

export function createPcbImageOperations(
  dependencies: PcbImageOperationDependencies,
): PcbImageOperations {
  const { readFirstPath, readState } = dependencies;
  const fail = (code: string, text: string, data?: unknown): Error =>
    dependencies.createBridgeError(code, text, SUGGESTION, data);

  function parseRequest(params: Record<string, unknown>): ImageRequest {
    const trace = readTrace(params.trace);
    const ok =
      pixelCount(params.imageWidth) &&
      pixelCount(params.imageHeight) &&
      finite(params.x) &&
      finite(params.y) &&
      isImageLayer(params.layer) &&
      optionalPositive(params.width) &&
      optionalPositive(params.height) &&
      (params.rotation === undefined || finite(params.rotation)) &&
      optionalBoolean(params.mirror) &&
      optionalBoolean(params.lock);
    if (!ok || trace === undefined) {
      throw fail('INVALID_PARAMS', 'Invalid image placement parameters.');
    }
    return { ...(params as unknown as ImageRequest), trace };
  }

  function resolveRuntime(): ImageRuntime {
    const read = (name: string) => readFirstPath<unknown>([name, name.replace(/^PCB_/, 'pcb_')]);
    const runtime = { math: read('PCB_MathPolygon'), image: read('PCB_PrimitiveImage') };
    const members: Array<[keyof ImageRuntime, string]> = [
      ['math', 'convertImageToComplexPolygon'],
      ['image', 'create'],
      ['image', 'get'],
      ['image', 'getAllPrimitiveId'],
      ['image', 'delete'],
    ];
    const missing = members.filter(([key, name]) => !nativeMethod(runtime[key], name));
    if (missing.length > 0) {
      const list = missing.map(([key, name]) => `${key}.${name}`).join(', ');
      throw fail('NATIVE_API_UNAVAILABLE', `Missing native API: ${list}.`);
    }
    return runtime;
  }

  function resolveFile(fileRef: unknown): File {
    const global = dependencies.getGlobal();
    const FileCtor = (global?.File ?? (globalThis as { File?: unknown }).File) as
      BridgeFileDependencies['FileCtor'] | undefined;
    return resolveBridgeFile(fileRef, {
      getStagedFile: dependencies.getStagedFile,
      consumeStagedFile: dependencies.consumeStagedFile,
      createBridgeError: dependencies.createBridgeError,
      maxBytes: MAX_IMAGE_BYTES,
      ...(typeof FileCtor === 'function' ? { FileCtor } : {}),
    });
  }

  async function trace(runtime: ImageRuntime, file: File, request: ImageRequest) {
    const t = request.trace;
    let polygon: unknown;
    try {
      polygon = await invoke(
        runtime.math,
        'convertImageToComplexPolygon',
        file,
        request.imageWidth,
        request.imageHeight,
        t.tolerance,
        t.simplification,
        t.smoothing,
        t.despeckling,
        t.whiteAsBackground,
        t.invert,
      );
    } catch (error) {
      const data = isNativeTimeout(error) ? { timedOut: true } : undefined;
      throw fail('IMAGE_TRACE_FAILED', `Image trace failed: ${message(error)}`, data);
    }
    if (polygon === undefined || polygon === null) {
      throw fail('IMAGE_TRACE_FAILED', 'convertImageToComplexPolygon returned no polygon.');
    }
    return polygon;
  }

  /** Image ids; undefined when unreadable, blank or repeated (an incomplete inventory),
   * TIMED_OUT when the read timed out. */
  async function readIds(image: unknown): Promise<IdRead> {
    try {
      const ids = await invoke(image, 'getAllPrimitiveId');
      if (!Array.isArray(ids)) return undefined;
      const valid = ids.every((id) => typeof id === 'string' && id.trim() !== '');
      const set = new Set(ids as string[]);
      return valid && set.size === ids.length ? set : undefined;
    } catch (error) {
      return isNativeTimeout(error) ? TIMED_OUT : undefined;
    }
  }

  function noteTimeout(run: ImageRun, stage: ImageTimeoutStage): void {
    if (!run.timeouts.includes(stage)) run.timeouts.push(stage);
  }

  /** Post-write id read: a timeout is recorded and read as unreadable, never as absence. */
  async function readRunIds(run: ImageRun): Promise<Set<string> | undefined> {
    const read = await readIds(run.runtime.image);
    if (read !== TIMED_OUT) return read;
    noteTimeout(run, 'inventory');
    run.errors.push('Image ids read timed out.');
    return undefined;
  }

  function readBackState(image: unknown) {
    const s = (key: string) => readState(image, key);
    return {
      x: s('X'),
      y: s('Y'),
      layer: s('Layer'),
      width: s('Width'),
      height: s('Height'),
      rotation: s('Rotation'),
      mirror: s('HorizonMirror'),
      lock: s('PrimitiveLock'),
    };
  }

  function near(a: unknown, b: unknown): boolean {
    return finite(a) && finite(b) && Math.abs(a - b) <= 0.01;
  }

  function optionalWarnings(request: ImageRequest, state: Record<string, unknown>): string[] {
    const pairs: Array<[string, unknown, unknown]> = [
      ['width', request.width, state.width],
      ['height', request.height, state.height],
      ['rotation', request.rotation, state.rotation],
      ['mirror', request.mirror, state.mirror],
      ['lock', request.lock, state.lock],
    ];
    return pairs
      .filter(([, want, got]) => want !== undefined && !(near(want, got) || want === got))
      .map(([key, want, got]) => `${key}: requested ${String(want)}, effective ${String(got)}.`);
  }

  async function requireFocus(guard: Guard): Promise<void> {
    if (!(await guard())) {
      throw fail(
        'TARGET_DOCUMENT_MISMATCH',
        'The focused PCB changed before the write; nothing written.',
      );
    }
  }

  function sameIds(a: Set<string>, b: Set<string>): boolean {
    return a.size === b.size && [...a].every((id) => b.has(id));
  }

  /** Restored only on full pre/post equality; our id gone but a baseline id missing is partial. */
  function rollbackVerdict(
    before: Set<string>,
    after: Set<string> | undefined,
    deleteIds: string[],
  ): { outcome: ImageOutcome; rollback: 'compensated' | 'partial' | 'failed' } {
    if (after && sameIds(after, before)) return { outcome: 'rolled_back', rollback: 'compensated' };
    const ownGone = after !== undefined && deleteIds.every((id) => !after.has(id));
    const baselineMissing = after !== undefined && [...before].some((id) => !after.has(id));
    return { outcome: 'unknown', rollback: ownGone && baselineMissing ? 'partial' : 'failed' };
  }

  /** true / false acknowledgement, or 'timeout' when the delete may still complete. */
  async function deleteImages(run: ImageRun, deleteIds: string[]): Promise<boolean | 'timeout'> {
    try {
      const deleted = (await invoke(run.runtime.image, 'delete', deleteIds)) === true;
      if (!deleted) run.errors.push('Image.delete did not return true.');
      return deleted;
    } catch (error) {
      run.errors.push(`Image.delete threw: ${message(error)}`);
      if (!isNativeTimeout(error)) return false;
      noteTimeout(run, 'delete');
      return 'timeout';
    }
  }

  /** A timed-out delete may still finish: no verdict, no further write, one diagnostic read. */
  async function deleteTimedOut(run: ImageRun, deleteIds: string[]) {
    run.errors.push(
      'Image.delete timed out; outcome unknown. No retry or further write attempted.',
    );
    const after = (await run.guard()) ? await readRunIds(run) : undefined;
    const remaining = after ? deleteIds.filter((id) => after.has(id)) : deleteIds;
    return { outcome: 'unknown' as const, rollbackTimedOut: true, remainingIds: remaining };
  }

  async function compensate(run: ImageRun, deleteIds: string[]) {
    const { errors } = run;
    if (!(await run.guard())) {
      errors.push(FOCUS_LOST);
      return { outcome: 'unknown' as const, rollback: 'failed' as const };
    }
    const deleted = await deleteImages(run, deleteIds);
    if (deleted === 'timeout') return deleteTimedOut(run, deleteIds);
    if (!(await run.guard())) {
      errors.push(FOCUS_LOST);
      return { outcome: 'unknown' as const, rollback: 'failed' as const };
    }
    return rollbackVerdict(run.before, await readRunIds(run), deleteIds);
  }

  /** The read-back state, undefined on a definitive mismatch, or TIMED_OUT: a timed-out
   * Image.get is never a mismatch, so it never triggers a compensating delete. */
  async function verifyCreated(
    run: ImageRun,
    id: string,
  ): Promise<Record<string, unknown> | undefined | typeof TIMED_OUT> {
    const { runtime, request, errors } = run;
    let image: unknown;
    try {
      image = await invoke(runtime.image, 'get', id);
    } catch (error) {
      errors.push(`Image.get threw: ${message(error)}`);
      if (!isNativeTimeout(error)) return undefined;
      noteTimeout(run, 'verify');
      return TIMED_OUT;
    }
    if (!image) {
      errors.push('Image.get returned nothing for the new image.');
      return undefined;
    }
    const readId = readState(image, 'PrimitiveId');
    if (readId !== id) {
      errors.push(`Image.get(${id}) returned primitive ${JSON.stringify(readId ?? null)}.`);
      return undefined;
    }
    const state = readBackState(image);
    const ok =
      state.layer === request.layer && near(state.x, request.x) && near(state.y, request.y);
    if (!ok) errors.push(`Read-back mismatch: ${JSON.stringify(state)}.`);
    return ok ? state : undefined;
  }

  async function createImage(run: ImageRun, polygon: unknown): Promise<CreateReply> {
    const r = run.request;
    try {
      const created = await invoke(
        run.runtime.image,
        'create',
        r.x,
        r.y,
        polygon,
        r.layer,
        r.width,
        r.height,
        r.rotation,
        r.mirror,
        r.lock,
      );
      const returnedId = dependencies.extractPrimitiveId(created) || undefined;
      return { timedOut: false, ...(returnedId ? { returnedId } : {}) };
    } catch (error) {
      run.errors.push(`Image.create threw: ${message(error)}`);
      const timedOut = isNativeTimeout(error);
      if (timedOut) noteTimeout(run, 'create');
      return { timedOut };
    }
  }

  /** Only the id native create returned is ours; an inventory delta alone is never deleted. */
  async function settleOwned(run: ImageRun, id: string, newIds: string[]) {
    if (!(await run.guard())) {
      run.errors.push(FOCUS_LOST);
      return { outcome: 'unknown' as const, candidateIds: newIds };
    }
    const single = newIds.length === 1;
    const state = single ? await verifyCreated(run, id) : undefined;
    if (state === TIMED_OUT) {
      run.errors.push('Image.get timed out; outcome unknown. No deletion or retry attempted.');
      return { outcome: 'unknown' as const, candidateIds: newIds };
    }
    if (state) {
      return {
        outcome: 'created' as const,
        primitiveId: id,
        readBack: state,
        warnings: optionalWarnings(run.request, state),
      };
    }
    if (!single) run.errors.push(`Cannot attribute new image ids (${newIds.length}).`);
    return { ...(await compensate(run, [id])), candidateIds: newIds };
  }

  /** not_created only when the post-create inventory equals the baseline exactly. */
  function noNewImage(run: ImageRun, after: Set<string>) {
    if (sameIds(after, run.before)) return { outcome: 'not_created' as const };
    const missing = [...run.before].filter((id) => !after.has(id));
    run.errors.push(
      `Pre-existing image ids missing after create (${missing.join(', ')}); no proof nothing changed.`,
    );
    return { outcome: 'unknown' as const };
  }

  async function settle(run: ImageRun, created: CreateReply) {
    const { returnedId } = created;
    const returned = returnedId ? { candidateIds: [returnedId] } : {};
    if (!(await run.guard())) {
      run.errors.push(FOCUS_LOST);
      return { outcome: 'unknown' as const, ...returned };
    }
    const after = await readRunIds(run);
    if (!after) {
      run.errors.push('Image ids unreadable after create.');
      return { outcome: 'unknown' as const, ...returned };
    }
    const newIds = [...after].filter((id) => !run.before.has(id));
    if (created.timedOut) {
      run.errors.push('Image.create timed out; outcome unknown. No deletion or retry attempted.');
      return { outcome: 'unknown' as const, candidateIds: newIds };
    }
    if (newIds.length === 0) return noNewImage(run, after);
    if (returnedId && newIds.includes(returnedId)) return settleOwned(run, returnedId, newIds);
    run.errors.push(
      `Image.create returned no id of the new image(s) (${newIds.length}); not attributed or deleted.`,
    );
    return { outcome: 'unknown' as const, candidateIds: newIds };
  }

  async function addImage(params: Record<string, unknown>): Promise<unknown> {
    const request = parseRequest(params);
    const pin = readPcbFocusPin(params);
    const guard: Guard = () => pcbFocusHeld(readFirstPath, pin);
    await dependencies.requireActivePcbContext();
    const runtime = resolveRuntime();
    const file = resolveFile(params.file);
    const polygon = await trace(runtime, file, request);
    await requireFocus(guard);
    const baseline = await readIds(runtime.image);
    const before = baseline === TIMED_OUT ? undefined : baseline;
    if (!before) {
      const data = baseline === TIMED_OUT ? { timedOut: true } : undefined;
      throw fail('INVENTORY_UNREADABLE', 'Image ids unreadable; nothing written.', data);
    }
    await requireFocus(guard);
    const run: ImageRun = { runtime, request, before, guard, errors: [], timeouts: [] };
    const created = await createImage(run, polygon);
    const settled = await settle(run, created);
    const timeouts =
      run.timeouts.length > 0
        ? { timedOut: true, nativeStatus: 'timeout', timedOutStages: run.timeouts }
        : {};
    return { warnings: [], ...settled, ...timeouts, persisted: false, errors: run.errors };
  }

  return { addImage };
}
