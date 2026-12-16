import { describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE_BYTES, createPcbImageOperations } from '../src/pcb-image-operations.js';

function bridgeError(code: string, message: string, suggestion: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, suggestion, data });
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
  return { operations, image, math, images, classes };
}

/** Native focus fakes read by documentIdentity; `focus.pcb` switches the focused PCB. */
function addFocus(classes: Record<string, unknown>) {
  const focus = { pcb: 'pcb-A' };
  classes.DMT_Project = { getCurrentProjectInfo: async () => ({ uuid: 'prj-1' }) };
  classes.DMT_SelectControl = {
    getCurrentDocumentInfo: async () => ({
      uuid: focus.pcb,
      parentProjectUuid: 'prj-1',
      documentType: 3,
    }),
  };
  return focus;
}

const PINNED = { ...PARAMS, expectedPcbUuid: 'pcb-A', expectedProjectUuid: 'prj-1' };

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

describe('pcb.addImage target continuity, ownership and timeouts (r3)', () => {
  it('refuses before any write when focus switches during tracing', async () => {
    const { operations, image, math, classes } = make();
    const focus = addFocus(classes);
    math.convertImageToComplexPolygon.mockImplementationOnce(async () => {
      focus.pcb = 'pcb-B';
      return { polygon: true };
    });
    await expect(operations.addImage(PINNED)).rejects.toMatchObject({
      code: 'TARGET_DOCUMENT_MISMATCH',
    });
    expect(image.create).not.toHaveBeenCalled();
  });

  it('stops after create when focus switched: no verification read, no delete', async () => {
    const { operations, image, classes } = make({ offsetX: 5 });
    const focus = addFocus(classes);
    const original = image.create.getMockImplementation()!;
    image.create.mockImplementationOnce(async (...args: Parameters<typeof original>) => {
      const created = await original(...args);
      focus.pcb = 'pcb-B';
      return created;
    });
    const result = (await operations.addImage(PINNED)) as Result;
    expect(result.outcome).toBe('unknown');
    expect(result.candidateIds).toEqual(['img-new']);
    expect(result.errors.join(' ')).toContain('focused PCB changed');
    expect(image.getAllPrimitiveId).toHaveBeenCalledTimes(1);
    expect(image.get).not.toHaveBeenCalled();
    expect(image.delete).not.toHaveBeenCalled();
  });

  it('never deletes an inventory-delta image when create returned no id', async () => {
    const { operations, image, images } = make();
    image.create.mockImplementationOnce(async () => {
      images.set('img-foreign', { id: 'img-foreign', x: 9, y: 9, layer: 3, width: 5 });
      return undefined as never;
    });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).toBe('unknown');
    expect(result.candidateIds).toEqual(['img-foreign']);
    expect(image.delete).not.toHaveBeenCalled();
    expect(images.has('img-foreign')).toBe(true);
  });

  it('keeps a create timeout unknown with one read-back even when the inventory is unchanged', async () => {
    const { operations, image } = make();
    image.create.mockRejectedValueOnce(
      Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' }),
    );
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).toBe('unknown');
    expect(result.candidateIds).toEqual([]);
    expect(image.getAllPrimitiveId).toHaveBeenCalledTimes(2);
    expect(image.get).not.toHaveBeenCalled();
    expect(image.delete).not.toHaveBeenCalled();
  });

  it('reports partial, not rolled_back, when compensation also removed a baseline image', async () => {
    const { operations, image, images } = make({ offsetX: 5 });
    image.delete.mockImplementationOnce(async (ids: string[]) => {
      ids.forEach((id) => images.delete(id));
      images.delete('img-old');
      return true;
    });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(image.delete).toHaveBeenCalledWith(['img-new']);
    expect(result).toMatchObject({ outcome: 'unknown', rollback: 'partial' });
  });

  it('still creates and verifies when the pinned PCB stays focused', async () => {
    const { operations, classes } = make();
    addFocus(classes);
    const result = (await operations.addImage(PINNED)) as Result;
    expect(result).toMatchObject({ outcome: 'created', primitiveId: 'img-new' });
  });
});

describe('pcb.addImage timed-out compensation and one-sided verdicts (review r3)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });

  it('#6: a timed-out delete is unknown with no rollback verdict and one diagnostic read', async () => {
    const { operations, image, images } = make({ offsetX: 5 });
    // The delete lands (or will) but its reply timed out: never claim compensation.
    image.delete.mockImplementationOnce(async (ids: string[]) => {
      ids.forEach((id) => images.delete(id));
      throw timeout();
    });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).toBe('unknown');
    expect(result.rollback).toBeUndefined();
    expect(result.rollbackTimedOut).toBe(true);
    expect(result.errors.join(' ')).toContain('Image.delete timed out');
    expect(image.delete).toHaveBeenCalledTimes(1);
    // baseline + post-create + exactly one diagnostic read.
    expect(image.getAllPrimitiveId).toHaveBeenCalledTimes(3);
  });

  it('#15: no new image id with a vanished baseline id is unknown, not not_created', async () => {
    const { operations, image, images } = make();
    image.create.mockImplementationOnce(async () => {
      images.delete('img-old');
      throw new Error('create rejected');
    });
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).toBe('unknown');
    expect(result.errors.join(' ')).toContain('img-old');
  });

  it('#15: no new image id with an unchanged inventory is still not_created', async () => {
    const { operations, image } = make();
    image.create.mockRejectedValueOnce(new Error('create rejected'));
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).toBe('not_created');
  });

  describe('verification timeouts (review r4 #8, #11)', () => {
    const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });

    it('a timed-out Image.get is unknown with no compensating delete', async () => {
      const { operations, image, images } = make();
      image.get.mockRejectedValueOnce(timeout());
      const result = (await operations.addImage(PARAMS)) as Result;
      expect(result).toMatchObject({
        outcome: 'unknown',
        candidateIds: ['img-new'],
        timedOut: true,
        nativeStatus: 'timeout',
        timedOutStages: ['verify'],
      });
      expect(image.delete).not.toHaveBeenCalled();
      expect(images.has('img-new')).toBe(true);
    });

    it('a timed-out post-create inventory read is a structured unknown, never absence', async () => {
      const { operations, image } = make();
      image.getAllPrimitiveId
        .mockImplementationOnce(async () => ['img-old'])
        .mockRejectedValueOnce(timeout());
      const result = (await operations.addImage(PARAMS)) as Result;
      expect(result).toMatchObject({ outcome: 'unknown', timedOutStages: ['inventory'] });
      expect(image.get).not.toHaveBeenCalled();
      expect(image.delete).not.toHaveBeenCalled();
    });

    it('a create timeout is reported as a structured timeout', async () => {
      const { operations, image } = make();
      image.create.mockRejectedValueOnce(timeout());
      const result = (await operations.addImage(PARAMS)) as Result;
      expect(result).toMatchObject({
        outcome: 'unknown',
        timedOut: true,
        timedOutStages: ['create'],
      });
      expect(image.delete).not.toHaveBeenCalled();
    });
  });
});

describe('pcb.addImage inventories and read-back identity (review r5 pattern sweep)', () => {
  const timeout = () => Object.assign(new Error('native call timed out'), { code: 'TIMEOUT' });

  it('refuses before any write on a duplicate or blank image id inventory', async () => {
    for (const ids of [
      ['img-old', 'img-old'],
      ['img-old', ''],
    ]) {
      const { operations, image } = make();
      image.getAllPrimitiveId.mockResolvedValueOnce(ids);
      await expect(operations.addImage(PARAMS)).rejects.toMatchObject({
        code: 'INVENTORY_UNREADABLE',
      });
      expect(image.create).not.toHaveBeenCalled();
    }
  });

  it('a Image.get read-back of another primitive never verifies the new image', async () => {
    const { operations, image } = make();
    image.get.mockImplementationOnce(async () => ({
      getState_PrimitiveId: () => 'img-impostor',
      getState_X: () => 100,
      getState_Y: () => 200,
      getState_Layer: () => 3,
      getState_Width: () => 50,
    }));
    const result = (await operations.addImage(PARAMS)) as Result;
    expect(result.outcome).not.toBe('created');
    expect(result.errors.join(' ')).toContain('img-impostor');
  });

  it('keeps baseline and trace timeouts typed on the pre-write refusal', async () => {
    const baseline = make();
    baseline.image.getAllPrimitiveId.mockRejectedValueOnce(timeout());
    await expect(baseline.operations.addImage(PARAMS)).rejects.toMatchObject({
      code: 'INVENTORY_UNREADABLE',
      data: { timedOut: true },
    });
    const traced = make();
    traced.math.convertImageToComplexPolygon.mockRejectedValueOnce(timeout());
    await expect(traced.operations.addImage(PARAMS)).rejects.toMatchObject({
      code: 'IMAGE_TRACE_FAILED',
      data: { timedOut: true },
    });
    expect(traced.image.create).not.toHaveBeenCalled();
  });
});
