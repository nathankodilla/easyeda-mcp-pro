import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CdpBridgeManager } from '../../../src/bridge/cdp-manager.js';
import { EnvSchema } from '../../../src/config/env.js';
import { isBridgeNotSent, writeOutcomeForError } from '../../../src/tools/native-call.js';

function apiCallExpression(params: Record<string, unknown>, maxPayload = 1_048_576): string {
  const manager = new CdpBridgeManager(
    EnvSchema.parse({
      NODE_ENV: 'test',
      BRIDGE_WAIT_FOR_EDA_MS: '0',
      BRIDGE_MAX_PAYLOAD_SIZE: String(maxPayload),
    }),
  );
  return (manager as unknown as { apiCallExpression(params: unknown): string }).apiCallExpression(
    params,
  );
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw');
}

/** Native primitives expose their data only through prototype getState_* methods. */
class PcbPrimitiveArc {
  #id: string;
  #width: number;
  constructor(id: string, width: number) {
    this.#id = id;
    this.#width = width;
  }
  getState_PrimitiveId(): string {
    return this.#id;
  }
  getState_LineWidth(): number {
    return this.#width;
  }
  toAsync(): this {
    return this;
  }
}

/** Opaque native polygon: only the builder can make one. */
class PcbMathPolygon {
  #source: unknown[];
  constructor(source: unknown[]) {
    this.#source = source;
  }
  getSource(): unknown[] {
    return this.#source;
  }
}

function nativeContext(result: (args: unknown[]) => unknown) {
  const received: unknown[][] = [];
  const createPolygon = vi.fn(async (source: unknown[]) => new PcbMathPolygon(source));
  const createComplexPolygon = vi.fn(async (source: unknown[]) => new PcbMathPolygon(source));
  const create = vi.fn(async (...args: unknown[]) => {
    received.push(args);
    return result(args);
  });
  const context = vm.createContext({
    btoa,
    eda: {
      pcb_PrimitiveArc: { create },
      pcb_MathPolygon: { createPolygon, createComplexPolygon },
    },
  });
  return { context, create, createPolygon, createComplexPolygon, received };
}

function run(params: Record<string, unknown>, context: vm.Context, maxPayload?: number) {
  return vm.runInContext(apiCallExpression(params, maxPayload), context) as Promise<unknown>;
}

describe('CdpBridgeManager api.call argument/result contract (codex-r2 finding 6)', () => {
  it('normalizes getter-based primitives into .state like the extension', async () => {
    const native = nativeContext(() => [new PcbPrimitiveArc('a1', 10)]);
    const value = (await run({ path: 'PCB_PrimitiveArc.create', args: [] }, native.context)) as {
      result: unknown;
    };
    expect(value.result).toEqual([
      { __class: 'PcbPrimitiveArc', state: { PrimitiveId: 'a1', LineWidth: 10 } },
    ]);
  });

  it('bounds result depth and honors includeMethods', async () => {
    const nested = { a: { b: { c: { d: 1 } } } };
    const native = nativeContext(() => nested);
    const shallow = (await run(
      { path: 'PCB_PrimitiveArc.create', args: [], maxDepth: 2 },
      native.context,
    )) as { result: unknown };
    expect(shallow.result).toEqual({ a: { b: '[MaxDepth]' } });

    const withMethods = nativeContext(() => new PcbPrimitiveArc('a2', 5));
    const described = (await run(
      { path: 'PCB_PrimitiveArc.create', args: [], includeMethods: true },
      withMethods.context,
    )) as { result: { __methods?: string[] } };
    expect(described.result.__methods).toEqual(
      expect.arrayContaining(['getState_PrimitiveId', 'toAsync']),
    );
  });

  it('materializes $polygon and $complexPolygon tags with PCB_MathPolygon', async () => {
    const native = nativeContext(() => true);
    const ring = [0, 0, 'L', 10, 0, 10, 10];
    await run(
      {
        path: 'PCB_PrimitiveArc.create',
        args: [{ $polygon: ring }, { nested: [{ $complexPolygon: [ring] }] }],
      },
      native.context,
    );
    expect(native.createPolygon).toHaveBeenCalledWith(ring);
    expect(native.createComplexPolygon).toHaveBeenCalledWith([ring]);
    const [polygon, holder] = native.received[0] as [PcbMathPolygon, { nested: unknown[] }];
    expect(polygon).toBeInstanceOf(PcbMathPolygon);
    expect(polygon.getSource()).toEqual(ring);
    expect(holder.nested[0]).toBeInstanceOf(PcbMathPolygon);
  });

  it('refuses in the page without calling the native when the polygon builder fails', async () => {
    const native = nativeContext(() => true);
    native.createPolygon.mockResolvedValueOnce(undefined as unknown as PcbMathPolygon);
    await expect(
      run({ path: 'PCB_PrimitiveArc.create', args: [{ $polygon: [0, 0] }] }, native.context),
    ).resolves.toMatchObject({ __easyedaBridgeError: { code: 'INVALID_PARAMS' } });
    expect(native.create).not.toHaveBeenCalled();
  });

  it('returns Blob results as a base64 $file instead of an empty object', async () => {
    const native = nativeContext(() => new Blob(['G04 gerber'], { type: 'text/plain' }));
    const value = (await run({ path: 'PCB_PrimitiveArc.create', args: [] }, native.context)) as {
      result: unknown;
    };
    expect(value.result).toEqual({
      $file: {
        base64: Buffer.from('G04 gerber').toString('base64'),
        mimeType: 'text/plain',
        fileName: 'create.bin',
        byteLength: 10,
      },
    });
  });

  it('refuses Blob results over the transport budget', async () => {
    const native = nativeContext(() => new Blob([new Uint8Array(2048)]));
    await expect(
      run({ path: 'PCB_PrimitiveArc.create', args: [] }, native.context, 2048),
    ).resolves.toMatchObject({ __easyedaBridgeError: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('keeps a __proto__ argument key as data', async () => {
    const native = nativeContext(() => true);
    const args = JSON.parse('[{"__proto__": {"polluted": true}, "x": 1}]') as unknown[];
    await run({ path: 'PCB_PrimitiveArc.create', args }, native.context);
    const [first] = native.received[0] as [Record<string, unknown>];
    expect((first as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(first, '__proto__')).toBe(true);
  });

  it.each([
    [[{ $file: { base64: 'AA==', name: 'a.bin', mimeType: 'application/octet-stream' } }], '$file'],
    [[{ nested: [{ $file: {} }] }], '$file'],
    [[{ $polygon: [], $complexPolygon: [] }], 'conflicting tags'],
    [[{ $polygon: [], extra: 1 }], 'extra fields'],
    [[{ $complexPolygon: 'nope' }], 'must contain an array'],
    [[{ __class: 'PcbMathPolygon' }], 'descriptors'],
  ])('refuses tagged argument %j before sending', (args, text) => {
    const err = caught(() => apiCallExpression({ path: 'PCB_PrimitiveArc.create', args }));
    expect(err).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    expect((err as Error).message).toContain(text);
    expect(isBridgeNotSent(err)).toBe(true);
    expect(writeOutcomeForError(err)).toBe('not_attempted');
  });
});

describe('CdpBridgeManager api.call schematic text deletion block', () => {
  it.each([
    { path: 'SCH_PrimitiveText.delete' },
    { path: 'sch_primitivetext.DELETE' },
    { path: 'SCH_SourcePrimitiveText.remove' },
    { method: 'sch_SourcePrimitiveText.remove' },
  ])('refuses %o before sending as not attempted', (params) => {
    const err = caught(() => apiCallExpression({ ...params, args: ['t1'] }));
    expect(err).toMatchObject({
      code: 'UNSUPPORTED_RUNTIME',
      message: 'Native schematic text deletion is not durably verified on this runtime',
    });
    expect(writeOutcomeForError(err)).toBe('not_attempted');
  });

  it('still allows other schematic text methods', () => {
    expect(() =>
      apiCallExpression({ path: 'SCH_PrimitiveText.modify', args: ['t1', {}] }),
    ).not.toThrow();
  });
});
