import { describe, expect, it, vi } from 'vitest';
import { createApiRuntime } from '../src/api-runtime.js';

const bridgeError = (code: string, message: string, suggestion: string, data?: unknown) =>
  Object.assign(new Error(message), { code, suggestion, data });

function runtime(root: Record<string, unknown>, maxPayload = 1_000_000) {
  const toolkit = {
    getEda: () => root,
    getEDA: () => undefined,
    getApi: () => undefined,
    getBridgeMaxPayloadSize: () => maxPayload,
  };
  return createApiRuntime(toolkit, bridgeError, { File });
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

const TAG = { $file: { base64: 'YWJj', name: 'm.step', mimeType: 'model/step' } };

describe('api.call $file support', () => {
  it('returns Blob/File results as a $file payload', async () => {
    const root = {
      PCB_ManufactureData: { getGerberFile: vi.fn(async () => new File(['abc'], 'g.zip')) },
    };
    const out = (await runtime(root).callAllowedApi('PCB_ManufactureData.getGerberFile', [])) as {
      result: unknown;
    };
    expect(out.result).toEqual({
      $file: { base64: 'YWJj', fileName: 'g.zip', mimeType: 'application/zip', byteLength: 3 },
    });
  });

  it('refuses Blob results above the payload budget', async () => {
    const root = { DMT_EditorControl: { getImage: async () => new Blob(['x'.repeat(200)]) } };
    expect(await codeOf(runtime(root, 100).callAllowedApi('DMT_EditorControl.getImage', []))).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('materialises a $file argument for LIB_ classes, including nested positions', async () => {
    const create = vi.fn(async (..._args: unknown[]) => 'ok');
    const root = { LIB_3DModel: { create } };
    await runtime(root).callAllowedApi('LIB_3DModel.create', ['lib', TAG, { nested: [TAG] }]);
    const [, file, nested] = create.mock.calls[0] as [string, File, { nested: File[] }];
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('m.step');
    expect(await file.text()).toBe('abc');
    expect(nested.nested[0]).toBeInstanceOf(File);
  });

  it('rejects $file for DMT_ classes and malformed tags', async () => {
    const fn = vi.fn();
    const root = { DMT_Project: { importIt: fn }, PCB_X: { y: fn } };
    const rt = runtime(root);
    expect(await codeOf(rt.callAllowedApi('DMT_Project.importIt', [TAG]))).toBe('INVALID_PARAMS');
    for (const bad of [
      { $file: { base64: 'YWJ', name: 'a', mimeType: 'a/b' } },
      { $file: { base64: 'YWJj', name: 'a/b', mimeType: 'a/b' } },
      { $file: { base64: 'YWJj', name: 'a', mimeType: 'a/b', extra: 1 } },
      { ...TAG, other: 1 },
      { $file: 'YWJj' },
    ]) {
      expect(await codeOf(rt.callAllowedApi('PCB_X.y', [bad]))).toBe('INVALID_PARAMS');
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it('bounds $file arguments by the bridge payload size', async () => {
    const fn = vi.fn();
    expect(await codeOf(runtime({ SCH_X: { y: fn } }, 2).callAllowedApi('SCH_X.y', [TAG]))).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });
});
