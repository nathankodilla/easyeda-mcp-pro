import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerLibraryModel3dTools } from '../../../src/tools/L1_library_model3d.js';
import { ToolRegistry, getRequiredToolScopes } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

const NAME = 'easyeda_library_upload_3d_model';
const BYTES = Buffer.from('solid x\nendsolid x\n');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');
let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3d-'));
  fs.writeFileSync(path.join(dir, 'part.stl'), BYTES);
  fs.writeFileSync(path.join(dir, 'part.txt'), BYTES);
  fs.writeFileSync(path.join(dir, 'big.stl'), Buffer.alloc(3000, 1));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(call: ReturnType<typeof vi.fn>, config: Record<string, unknown> = {}) {
  const registry = new ToolRegistry();
  registerLibraryModel3dTools(registry);
  const tool = registry.get(NAME)!;
  const ctx = {
    bridge: { connected: true, call },
    config: { bridgeTimeoutMs: 15000, artifactDir: dir, ...config },
  } as unknown as ToolContext;
  const run = (input: Record<string, unknown>) =>
    tool.handler(ctx, {
      libraryUuid: 'lib',
      fileName: 'part.stl',
      format: 'stl',
      ...input,
    }) as Promise<Record<string, any>>;
  return { tool, run };
}

const reply = {
  uuids: ['m1'],
  items: [{ uuid: 'm1', name: 'part', libraryUuid: 'lib' }],
  missing: [],
};

describe('easyeda_library_upload_3d_model', () => {
  it('is registered as a high-risk apply-mode library write', () => {
    const { tool } = setup(vi.fn());
    expect(tool).toMatchObject({
      profile: 'full',
      risk: 'high',
      sideEffect: 'design-mutation',
      confirmationPolicy: 'apply-mode',
      group: 'library',
    });
    expect(getRequiredToolScopes(tool)).toEqual(['library:write']);
  });

  it('requires exactly one of filePath or contentBase64', () => {
    const { tool } = setup(vi.fn());
    const base = { libraryUuid: 'l', fileName: 'a.stl', format: 'stl' };
    expect(tool.inputSchema.safeParse(base).success).toBe(false);
    expect(
      tool.inputSchema.safeParse({ ...base, filePath: 'part.stl', contentBase64: 'AAAA' }).success,
    ).toBe(false);
    expect(tool.inputSchema.safeParse({ ...base, filePath: 'part.stl' }).success).toBe(true);
  });

  it('previews a file without any bridge call', async () => {
    const call = vi.fn();
    const { run } = setup(call);
    const out = await run({ filePath: 'part.stl' });
    expect(call).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      success: true,
      status: 'preview',
      mode: 'preview',
      writeOutcome: 'not_attempted',
      verified: false,
      source: { byteLength: BYTES.length, sha256: SHA },
    });
  });

  it('applies content, forwards the request and verifies the read-back', async () => {
    const call = vi.fn().mockResolvedValue(reply);
    const { run } = setup(call);
    const out = await run({
      mode: 'apply',
      contentBase64: BYTES.toString('base64'),
      expectedSha256: SHA.toUpperCase(),
      unit: 'mil',
    });
    expect(call).toHaveBeenCalledTimes(1);
    const [method, params, opts] = call.mock.calls[0]!;
    expect(method).toBe('library.upload3dModel');
    expect(params).toMatchObject({
      libraryUuid: 'lib',
      format: 'stl',
      unit: 'mil',
      byteLength: BYTES.length,
      contentBase64: BYTES.toString('base64'),
    });
    expect(opts.timeoutMs).toBeGreaterThanOrEqual(60000);
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      writeOutcome: 'applied',
      verified: true,
      models: [{ uuid: 'm1' }],
    });
  });

  it('applies from filePath inside ARTIFACT_DIR', async () => {
    const call = vi.fn().mockResolvedValue(reply);
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl', expectedSha256: SHA });
    expect(out.verified).toBe(true);
    expect(call.mock.calls[0]![1].contentBase64).toBe(BYTES.toString('base64'));
  });

  it('refuses oversized input before any bridge call (limit = max - 8 KiB)', async () => {
    const call = vi.fn();
    const { run } = setup(call, { BRIDGE_MAX_PAYLOAD_SIZE: 8192 + 1024 });
    const fromFile = await run({ mode: 'apply', filePath: 'big.stl' });
    const inline = await run({
      mode: 'apply',
      contentBase64: Buffer.alloc(3000).toString('base64'),
    });
    for (const out of [fromFile, inline]) {
      expect(out).toMatchObject({
        success: false,
        errorCode: 'MODEL_TOO_LARGE',
        writeOutcome: 'not_attempted',
        source: { requestLimitBytes: 1024 },
      });
      expect(out.errors[0]).toContain('BRIDGE_MAX_PAYLOAD_SIZE');
    }
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses when the final serialised request exceeds the limit', async () => {
    const call = vi.fn();
    // 19 raw bytes -> 28 base64 chars; the JSON envelope pushes it past 60 bytes.
    const { run } = setup(call, { BRIDGE_MAX_PAYLOAD_SIZE: 8192 + 60 });
    const out = await run({ mode: 'apply', contentBase64: BYTES.toString('base64') });
    expect(out.errorCode).toBe('MODEL_TOO_LARGE');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses a sha256 mismatch', async () => {
    const call = vi.fn();
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl', expectedSha256: '0'.repeat(64) });
    expect(out).toMatchObject({ success: false, errorCode: 'SHA256_MISMATCH' });
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ['../part.stl', 'PATH_NOT_ALLOWED'],
    [path.join(os.tmpdir(), 'part.stl'), 'PATH_NOT_ALLOWED'],
    ['part.txt', 'FILE_EXTENSION_MISMATCH'],
    ['missing.stl', 'FILE_UNAVAILABLE'],
  ])('rejects filePath %s', async (filePath, code) => {
    const call = vi.fn();
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath });
    expect(out).toMatchObject({ success: false, errorCode: code, writeOutcome: 'not_attempted' });
    expect(call).not.toHaveBeenCalled();
  });

  it('never uploads a file reached through a folder swapped for a junction (R3 #14)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'm3d-outside-'));
    fs.writeFileSync(path.join(outside, 'part.stl'), 'secret outside ARTIFACT_DIR');
    const sub = path.join(dir, 'race');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'part.stl'), BYTES);
    const realpath = fs.realpathSync;
    let swapped = false;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, o?: never) => {
      const resolved = realpath(p, o);
      if (!swapped && String(p).endsWith(path.join('race', 'part.stl'))) {
        swapped = true;
        fs.renameSync(sub, `${sub}-moved`);
        fs.symlinkSync(outside, sub, 'junction');
      }
      return resolved;
    }) as typeof fs.realpathSync);
    const call = vi.fn().mockResolvedValue(reply);
    try {
      const { run } = setup(call);
      const out = await run({ mode: 'apply', filePath: 'race/part.stl' });
      expect(swapped).toBe(true);
      expect(out).toMatchObject({ success: false, errorCode: 'FILE_UNAVAILABLE' });
      expect(call).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      fs.rmSync(sub, { force: true, recursive: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses filePath through a remote relay and non-canonical base64', async () => {
    const call = vi.fn();
    const remote = setup(call, { MCP_BRIDGE_BACKEND: 'remote_relay' });
    expect((await remote.run({ filePath: 'part.stl' })).errorCode).toBe('HOSTED_FILE_UNSUPPORTED');
    const { run } = setup(call);
    expect((await run({ contentBase64: 'not base64!' })).errorCode).toBe('INVALID_BASE64');
    expect(call).not.toHaveBeenCalled();
  });

  it('rejects a contentBase64 fileName whose extension does not match the format', async () => {
    const call = vi.fn();
    const { run } = setup(call);
    const out = await run({
      mode: 'apply',
      confirmWrite: true,
      fileName: 'part.obj',
      format: 'stl',
      contentBase64: BYTES.toString('base64'),
    });
    expect(out).toMatchObject({ success: false, errorCode: 'FILE_EXTENSION_MISMATCH' });
    expect(call).not.toHaveBeenCalled();
  });

  it('rejects a filePath upload whose fileName extension does not match the format (review L6)', async () => {
    const call = vi.fn();
    const { run } = setup(call);
    for (const mode of ['preview', 'apply'] as const) {
      const out = await run({
        mode,
        confirmWrite: true,
        fileName: 'part.obj',
        format: 'stl',
        filePath: 'part.stl',
      });
      expect(out).toMatchObject({
        success: false,
        errorCode: 'FILE_EXTENSION_MISMATCH',
        writeOutcome: 'not_attempted',
      });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it('treats an undefined native result as not applied', async () => {
    const call = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('x'), { code: 'NATIVE_CREATE_FAILED' }));
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl' });
    expect(out).toMatchObject({
      success: false,
      status: 'not_applied',
      writeOutcome: 'not_applied',
    });
    expect(out.verified).toBe(false);
  });

  it('reports unverified read-back as unknown', async () => {
    const call = vi.fn().mockResolvedValue({ ...reply, items: [], missing: ['m1'] });
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl' });
    expect(out).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
    expect(out.errorCode).toBe('READBACK_UNCONFIRMED');
  });

  it('rejects a malformed extension reply as unknown', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'UPLOAD_REPLY_INVALID' });
  });

  it('reports a timeout as unknown, once, with a search hint', async () => {
    const call = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' }));
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl' });
    expect(call).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({
      writeOutcome: 'unknown',
      errorCode: 'BRIDGE_TIMEOUT',
      verified: false,
    });
    expect(out.hint).toContain('No automatic retry');
  });

  it.each([
    ['UNSUPPORTED_RUNTIME', 'NATIVE_API_UNAVAILABLE'],
    ['METHOD_NOT_FOUND', 'NATIVE_API_UNAVAILABLE'],
    ['BRIDGE_NOT_CONNECTED', 'BRIDGE_NOT_CONNECTED'],
    ['MODEL_SIZE_MISMATCH', 'MODEL_SIZE_MISMATCH'],
  ])('maps %s to not_attempted', async (code, errorCode) => {
    const call = vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code }));
    const { run } = setup(call);
    const out = await run({ mode: 'apply', filePath: 'part.stl' });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode });
  });
});
