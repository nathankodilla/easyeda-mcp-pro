import { describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE_BYTES, createPcbImageOperations } from '../src/pcb-image-operations.js';

function bridgeError(code: string, message: string, suggestion: string): Error {
  return Object.assign(new Error(message), { code, suggestion });
}

const readState = (obj: unknown, key: string): unknown => {
  const getter = (obj as Record<string, unknown> | null)?.[`getState_${key}`];
  return typeof getter === 'function' ? (getter as () => unknown).call(obj) : undefined;
};

class FakeFile {
  constructor(
    public parts: unknown[],
    public name: string,
    public opts: { type?: string },
  ) {}
}

const BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const FILE = {
  inline: {
    base64: BYTES.toString('base64'),
    byteLength: BYTES.length,
    fileName: 'logo.png',
    mimeType: 'image/png',
  },
};
const PARAMS = { file: FILE, imageWidth: 20, imageHeight: 10, x: 100, y: 200, layer: 3 };

interface ImageState {
  id: string;
  x: number;
  y: number;
  layer: number;
  width: number;
}

function make(options: { offsetX?: number; extraId?: boolean; traceResult?: unknown } = {}) {
  const images = new Map<string, ImageState>([
    ['img-old', { id: 'img-old', x: 0, y: 0, layer: 3, width: 10 }],
  ]);
  const imageObject = (s: ImageState) => ({
    getState_PrimitiveId: () => s.id,
    getState_X: () => s.x,
    getState_Y: () => s.y,
    getState_Layer: () => s.layer,
    getState_Width: () => s.width,
  });
  const image = {
    create: vi.fn(
      async (x: number, y: number, _polygon: unknown, layer: number, width?: number) => {
        const state = {
          id: 'img-new',
          x: x + (options.offsetX ?? 0),
          y,
          layer,
          width: width ?? 50,
        };
        images.set(state.id, state);
        if (options.extraId) images.set('img-other', { ...state, id: 'img-other' });
        return imageObject(state);
      },
    ),
    get: vi.fn(async (id: string) => (images.has(id) ? imageObject(images.get(id)!) : undefined)),
    getAllPrimitiveId: vi.fn(async () => [...images.keys()]),
    delete: vi.fn(async (ids: string[]) => {
      ids.forEach((id) => images.delete(id));
      return true;
    }),
  };
  const math = {
    convertImageToComplexPolygon: vi.fn(async () =>
      'traceResult' in options ? options.traceResult : { polygon: true },
    ),
  };
  const classes: Record<string, unknown> = { PCB_PrimitiveImage: image, PCB_MathPolygon: math };
  const operations = createPcbImageOperations({
    callFirst: vi.fn(),
    readFirstPath: (<T>(paths: readonly string[]) => classes[paths[0]!] as T) as never,
    createBridgeError: bridgeError,
    readState,
    extractPrimitiveId: (value) => (readState(value, 'PrimitiveId') as string | undefined) ?? '',
    requireActivePcbContext: vi.fn(async () => undefined),
    isRecord: (v): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v),
    getStagedFile: () => undefined,
    consumeStagedFile: () => undefined,
    getGlobal: () => ({ File: FakeFile }),
    getBridgeMaxPayloadSize: () => 1_048_576,
  });
  return { operations, image, math, images };
}

type Result = Record<string, any>;

describe('pcb.addImage', () => {
  it('traces the image, creates it and verifies exactly one new id', async () => {
    const { operations, image, math } = make();
    const result = (await operations.addImage({
      ...PARAMS,
      width: 400,
      trace: { tolerance: 0.5 },
    })) as Result;
    const file = (math.convertImageToComplexPolygon.mock.calls[0] as unknown[])[0] as FakeFile;
    expect(file).toBeInstanceOf(FakeFile);
    expect(file.opts.type).toBe('image/png');
    expect(math.convertImageToComplexPolygon.mock.calls[0]!.slice(1, 4)).toEqual([20, 10, 0.5]);
    expect(image.create.mock.calls[0]!.slice(0, 2)).toEqual([100, 200]);
    expect(result).toMatchObject({ outcome: 'created', primitiveId: 'img-new', persisted: false });
    expect(result.warnings).toEqual([]);
  });

  it('fails before writing when the trace returns undefined', async () => {
    const { operations, image } = make({ traceResult: undefined });
    await expect(operations.addImage(PARAMS)).rejects.toMatchObject({ code: 'IMAGE_TRACE_FAILED' });
    expect(image.create).not.toHaveBeenCalled();
  });

  it('deletes the new image when the read-back position differs', async () => {
    const { operations, image, images } = make({ offsetX: 5 });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(image.delete).toHaveBeenCalledWith(['img-new']);
    expect(result).toMatchObject({ outcome: 'rolled_back', rollback: 'compensated' });
    expect(images.has('img-new')).toBe(false);
  });

  it('never deletes unattributed images when more than one appears', async () => {
    const { operations, image } = make({ extraId: true });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(image.delete).toHaveBeenCalledWith(['img-new']);
    expect(result.outcome).toBe('unknown');
    expect(result.rollback).toBe('failed');
    expect(result.candidateIds).toEqual(['img-new', 'img-other']);
  });

  it('rejects oversized inline files and bad parameters', async () => {
    const { operations } = make();
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 3);
    const file = {
      inline: {
        base64: big.toString('base64'),
        byteLength: big.length,
        fileName: 'a.png',
        mimeType: 'image/png',
      },
    };
    await expect(operations.addImage({ ...PARAMS, file })).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
    });
    await expect(operations.addImage({ ...PARAMS, layer: 11 })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    await expect(operations.addImage({ ...PARAMS, trace: { smoothing: 2 } })).rejects.toMatchObject(
      { code: 'INVALID_PARAMS' },
    );
  });
});
