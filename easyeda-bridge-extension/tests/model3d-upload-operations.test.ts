import { describe, expect, it, vi } from 'vitest';
import { createModel3dUploadOperations } from '../src/model3d-upload-operations.js';

function bridgeError(code: string, message: string, suggestion: string): Error {
  return Object.assign(new Error(message), { code, suggestion });
}

const BYTES = Uint8Array.from([1, 2, 3, 4, 5]);
const B64 = Buffer.from(BYTES).toString('base64');
const PARAMS = {
  libraryUuid: 'lib1',
  fileName: 'part.stl',
  format: 'stl',
  unit: 'mm',
  contentBase64: B64,
  byteLength: 5,
};

class FakeFile {
  constructor(
    public parts: unknown[],
    public name: string,
    public opts: unknown,
  ) {}
}

function make(
  handlers: Record<string, (...args: unknown[]) => unknown>,
  global: Record<string, unknown> | null = { File: FakeFile, Blob: FakeFile },
) {
  const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
    const handler = handlers[paths[0] ?? ''];
    if (!handler) throw bridgeError('METHOD_NOT_FOUND', 'missing', '');
    return handler(...args);
  });
  const operations = createModel3dUploadOperations({
    callFirst,
    readFirstPath: vi.fn(),
    createBridgeError: bridgeError,
    getGlobal: () => global,
    getBridgeMaxPayloadSize: () => 1_048_576,
    isRecord: (v): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v),
  });
  return { callFirst, operations };
}

describe('model3d upload operations', () => {
  it('creates a File, calls LIB_3DModel.create and reads each uuid back', async () => {
    const { callFirst, operations } = make({
      'LIB_3DModel.create': () => ['m1'],
      'LIB_3DModel.get': (uuid) => ({ uuid, name: 'part', libraryUuid: 'lib1' }),
    });
    const result = await operations.upload(PARAMS);
    expect(result).toEqual({
      uuids: ['m1'],
      byteLength: 5,
      items: [{ uuid: 'm1', name: 'part', libraryUuid: 'lib1' }],
      missing: [],
    });
    const createArgs = callFirst.mock.calls[0]!;
    expect(createArgs[1]).toBe('lib1');
    expect(createArgs[2]).toBeInstanceOf(FakeFile);
    expect((createArgs[2] as FakeFile).opts).toEqual({ type: 'model/stl' });
    expect(createArgs[4]).toBe('mm');
  });

  it('falls back to Blob when File is unavailable', async () => {
    const created: unknown[] = [];
    class FakeBlob {
      constructor(public parts: unknown[]) {
        created.push(this);
      }
    }
    const { operations } = make(
      {
        'LIB_3DModel.create': (_l, file) => (file instanceof FakeBlob ? ['m1'] : undefined),
        'LIB_3DModel.get': (uuid) => ({ uuid, name: 'p', libraryUuid: 'lib1' }),
      },
      { Blob: FakeBlob },
    );
    vi.stubGlobal('File', undefined);
    try {
      await expect(operations.upload(PARAMS)).resolves.toMatchObject({ uuids: ['m1'] });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(created).toHaveLength(1);
  });

  it('fails when neither File nor Blob exists', async () => {
    const { callFirst, operations } = make({}, { File: undefined, Blob: undefined });
    const g = globalThis as Record<string, unknown>;
    const saved = [g.File, g.Blob];
    g.File = undefined;
    g.Blob = undefined;
    try {
      await expect(operations.upload(PARAMS)).rejects.toMatchObject({
        code: 'UNSUPPORTED_RUNTIME',
      });
    } finally {
      [g.File, g.Blob] = saved;
    }
    expect(callFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['byte length mismatch', { byteLength: 4 }, 'MODEL_SIZE_MISMATCH'],
    ['invalid base64', { contentBase64: '***' }, 'INVALID_PARAMS'],
    ['missing content', { contentBase64: '' }, 'INVALID_PARAMS'],
    ['unknown format', { format: 'exe' }, 'INVALID_PARAMS'],
    ['unknown unit', { unit: 'furlong' }, 'INVALID_PARAMS'],
    ['missing library', { libraryUuid: '' }, 'INVALID_PARAMS'],
  ])('rejects %s before any native call', async (_name, patch, code) => {
    const { callFirst, operations } = make({});
    await expect(operations.upload({ ...PARAMS, ...patch })).rejects.toMatchObject({ code });
    expect(callFirst).not.toHaveBeenCalled();
  });

  it.each([[undefined], [[]], [null], [[''] as unknown], ['m1']])(
    'treats native create result %j as failure',
    async (value) => {
      const { callFirst, operations } = make({ 'LIB_3DModel.create': () => value });
      await expect(operations.upload(PARAMS)).rejects.toMatchObject({
        code: 'NATIVE_CREATE_FAILED',
      });
      expect(callFirst).toHaveBeenCalledTimes(1);
    },
  );

  it('reports uuids whose read-back is undefined or throws as missing', async () => {
    const { operations } = make({
      'LIB_3DModel.create': () => ['a', 'b', 'c'],
      'LIB_3DModel.get': (uuid) => {
        if (uuid === 'b') throw new Error('boom');
        return uuid === 'c' ? undefined : { uuid, name: 'a', libraryUuid: 'lib1' };
      },
    });
    const result = (await operations.upload(PARAMS)) as { items: unknown[]; missing: string[] };
    expect(result.items).toHaveLength(1);
    expect(result.missing).toEqual(['b', 'c']);
  });

  it('propagates native create errors unchanged', async () => {
    const { operations } = make({
      'LIB_3DModel.create': () => {
        throw bridgeError('BRIDGE_TIMEOUT', 'timed out', '');
      },
    });
    await expect(operations.upload(PARAMS)).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT' });
  });

  it('fails closed when LIB_3DModel.create does not exist', async () => {
    const { operations } = make({});
    await expect(operations.upload(PARAMS)).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
  });
});
