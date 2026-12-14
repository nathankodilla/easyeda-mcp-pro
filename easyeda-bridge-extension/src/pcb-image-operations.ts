import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { resolveBridgeFile, type BridgeFileDependencies } from './bridge-file.js';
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
      throw fail('IMAGE_TRACE_FAILED', `Image trace failed: ${message(error)}`);
    }
    if (polygon === undefined || polygon === null) {
      throw fail('IMAGE_TRACE_FAILED', 'convertImageToComplexPolygon returned no polygon.');
    }
    return polygon;
  }

  async function readIds(image: unknown): Promise<Set<string> | undefined> {
    try {
      const ids = await invoke(image, 'getAllPrimitiveId');
      return Array.isArray(ids) && ids.every((id) => typeof id === 'string')
        ? new Set(ids as string[])
        : undefined;
    } catch {
      return undefined;
    }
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

  async function compensate(
    runtime: ImageRuntime,
    before: Set<string>,
    deleteIds: string[],
    errors: string[],
  ): Promise<{ outcome: ImageOutcome; rollback: 'compensated' | 'failed' }> {
    if (deleteIds.length > 0) {
      try {
        if ((await invoke(runtime.image, 'delete', deleteIds)) !== true) {
          errors.push('Image.delete did not return true.');
        }
      } catch (error) {
        errors.push(`Image.delete threw: ${message(error)}`);
      }
    }
    const after = await readIds(runtime.image);
    const restored = after !== undefined && [...after].every((id) => before.has(id));
    return restored
      ? { outcome: 'rolled_back', rollback: 'compensated' }
      : { outcome: 'unknown', rollback: 'failed' };
  }

  async function verifyCreated(
    runtime: ImageRuntime,
    request: ImageRequest,
    id: string,
    errors: string[],
  ): Promise<Record<string, unknown> | undefined> {
    let image: unknown;
    try {
      image = await invoke(runtime.image, 'get', id);
    } catch (error) {
      errors.push(`Image.get threw: ${message(error)}`);
      return undefined;
    }
    if (!image) {
      errors.push('Image.get returned nothing for the new image.');
      return undefined;
    }
    const state = readBackState(image);
    const ok =
      state.layer === request.layer && near(state.x, request.x) && near(state.y, request.y);
    if (!ok) errors.push(`Read-back mismatch: ${JSON.stringify(state)}.`);
    return ok ? state : undefined;
  }

  async function settle(
    runtime: ImageRuntime,
    request: ImageRequest,
    before: Set<string>,
    created: unknown,
    errors: string[],
  ) {
    const returnedId = dependencies.extractPrimitiveId(created) || undefined;
    const after = await readIds(runtime.image);
    if (!after) {
      errors.push('Image ids unreadable after create.');
      return { outcome: 'unknown' as const, ...(returnedId ? { candidateIds: [returnedId] } : {}) };
    }
    const newIds = [...after].filter((id) => !before.has(id));
    if (newIds.length === 0) return { outcome: 'not_created' as const };
    const single = newIds.length === 1 && (!returnedId || returnedId === newIds[0]);
    const id = single ? newIds[0] : undefined;
    const state = id ? await verifyCreated(runtime, request, id, errors) : undefined;
    if (id && state) {
      return {
        outcome: 'created' as const,
        primitiveId: id,
        readBack: state,
        warnings: optionalWarnings(request, state),
      };
    }
    if (!single) errors.push(`Cannot attribute new image ids (${newIds.length}).`);
    const ours = id ? [id] : returnedId && newIds.includes(returnedId) ? [returnedId] : [];
    const undone = await compensate(runtime, before, ours, errors);
    return { ...undone, candidateIds: newIds };
  }

  async function addImage(params: Record<string, unknown>): Promise<unknown> {
    const request = parseRequest(params);
    await dependencies.requireActivePcbContext();
    const runtime = resolveRuntime();
    const file = resolveFile(params.file);
    const polygon = await trace(runtime, file, request);
    const before = await readIds(runtime.image);
    if (!before) throw fail('INVENTORY_UNREADABLE', 'Image ids unreadable; nothing written.');
    const errors: string[] = [];
    let created: unknown;
    try {
      created = await invoke(
        runtime.image,
        'create',
        request.x,
        request.y,
        polygon,
        request.layer,
        request.width,
        request.height,
        request.rotation,
        request.mirror,
        request.lock,
      );
    } catch (error) {
      errors.push(`Image.create threw: ${message(error)}`);
    }
    const settled = await settle(runtime, request, before, created, errors);
    return { warnings: [], ...settled, persisted: false, errors };
  }

  return { addImage };
}
