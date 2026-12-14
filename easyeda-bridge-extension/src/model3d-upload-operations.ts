import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/** 3D model upload into a library (LIB_3DModel.create needs a Blob/File built here). */
export interface Model3dUploadOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  /** Global object used to resolve File/Blob/atob constructors (toolkit.getGlobal + globalThis). */
  getGlobal: () => Record<string, unknown> | null;
  getBridgeMaxPayloadSize: () => number;
  isRecord: (value: unknown) => value is Record<string, unknown>;
}

export interface Model3dUploadOperations {
  upload(params: Record<string, unknown>): Promise<unknown>;
}

type Ctor = new (...args: unknown[]) => unknown;

const UNITS = ['mm', 'cm', 'm', 'mil', 'inch'];
const MIME: Record<string, string> = {
  step: 'model/step',
  stl: 'model/stl',
  obj: 'model/obj',
};

export function createModel3dUploadOperations(
  dependencies: Model3dUploadOperationDependencies,
): Model3dUploadOperations {
  const { callFirst, createBridgeError, getGlobal, getBridgeMaxPayloadSize, isRecord } =
    dependencies;
  const fail = (code: string, message: string): Error =>
    createBridgeError(code, message, 'Check the upload parameters and retry only after a search.');
  const pick = (key: string): unknown =>
    getGlobal()?.[key] ?? (globalThis as Record<string, unknown>)[key];

  function decode(b64: unknown, length: unknown): Uint8Array {
    const atob = pick('atob') as ((s: string) => string) | undefined;
    if (typeof b64 !== 'string' || b64 === '' || typeof atob !== 'function') {
      throw fail('INVALID_PARAMS', 'contentBase64 is missing or base64 decoding is unavailable');
    }
    if (b64.length > getBridgeMaxPayloadSize()) throw fail('MODEL_TOO_LARGE', 'model too large');
    let bin: string;
    try {
      bin = atob(b64);
    } catch {
      throw fail('INVALID_PARAMS', 'contentBase64 is not valid base64');
    }
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    if (bytes.byteLength !== length || bytes.byteLength === 0) {
      throw fail('MODEL_SIZE_MISMATCH', `decoded ${bytes.byteLength} bytes, expected ${length}`);
    }
    return bytes;
  }

  function makeFile(bytes: Uint8Array, name: string, type: string): unknown {
    const [File, Blob] = [pick('File'), pick('Blob')];
    if (typeof File === 'function') return new (File as Ctor)([bytes], name, { type });
    if (typeof Blob === 'function') return new (Blob as Ctor)([bytes], { type });
    throw fail('UNSUPPORTED_RUNTIME', 'File and Blob are unavailable in this runtime');
  }

  async function readBack(uuids: string[], lib: string) {
    const items: Record<string, unknown>[] = [];
    const missing: string[] = [];
    for (const uuid of uuids) {
      const item = await callFirst(['LIB_3DModel.get'], uuid, lib).catch(() => undefined);
      if (isRecord(item) && item.uuid === uuid) {
        items.push({ uuid, name: item.name, libraryUuid: item.libraryUuid });
      } else missing.push(uuid);
    }
    return { items, missing };
  }

  return {
    async upload(params) {
      const { libraryUuid: lib, fileName, format, contentBase64 } = params;
      const unit = params.unit ?? 'mm';
      const type = typeof format === 'string' ? MIME[format] : undefined;
      if (typeof lib !== 'string' || lib === '' || typeof fileName !== 'string' || !type) {
        throw fail('INVALID_PARAMS', 'libraryUuid, fileName and a known format are required');
      }
      if (typeof unit !== 'string' || !UNITS.includes(unit)) {
        throw fail('INVALID_PARAMS', 'unit must be one of ' + UNITS.join(', '));
      }
      const bytes = decode(contentBase64, params.byteLength);
      const created = await callFirst(
        ['LIB_3DModel.create'],
        lib,
        makeFile(bytes, fileName, type),
        [],
        unit,
      );
      if (!Array.isArray(created) || created.length === 0 || !created.every(isUuid)) {
        throw fail('NATIVE_CREATE_FAILED', 'LIB_3DModel.create returned no model uuids');
      }
      return { uuids: created, byteLength: bytes.byteLength, ...(await readBack(created, lib)) };
    },
  };
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
