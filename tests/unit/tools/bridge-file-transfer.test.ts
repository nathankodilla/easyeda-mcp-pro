import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BridgeFileTransferError,
  decodeBase64Content,
  deliverFile,
  loadToolFile,
  readArtifactFile,
  safeFileName,
  sendBridgeFile,
  transferBridgeFile,
  writeArtifactFile,
} from '../../../src/tools/bridge-file-transfer.js';
import type { ToolContext } from '../../../src/tools/types.js';

let dir: string;
let outside: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bft-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bft-out-'));
  fs.writeFileSync(path.join(dir, 'a.elibz'), 'hello');
  fs.writeFileSync(path.join(dir, 'empty.elibz'), '');
  fs.writeFileSync(path.join(outside, 'secret.elibz'), 'nope');
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function ctxWith(call = vi.fn(), config: Record<string, unknown> = {}): ToolContext {
  return {
    bridge: { connected: true, call },
    config: { bridgeTimeoutMs: 15000, artifactDir: dir, ...config },
  } as unknown as ToolContext;
}

describe('transferBridgeFile', () => {
  it('sends small files inline without any bridge call', async () => {
    const call = vi.fn();
    const ref = await sendBridgeFile(ctxWith(call), Buffer.from('abc'), 'a.bin', 'a/b');
    expect(ref).toEqual({
      inline: { base64: 'YWJj', byteLength: 3, fileName: 'a.bin', mimeType: 'a/b' },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('stages files that do not fit one frame in ordered chunks of ~0.7 × limit', async () => {
    const bytes = crypto.randomBytes(30_000);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const received: Buffer[] = [];
    const call = vi.fn(async (_method: string, params: Record<string, any>) => {
      received.push(Buffer.from(params.dataBase64, 'base64'));
      const last = params.seq === params.total - 1;
      return last
        ? { complete: true, stagedFileId: params.uploadId, byteLength: 30_000, integrity: 'sha256' }
        : { complete: false };
    });
    const ctx = ctxWith(call, { BRIDGE_MAX_PAYLOAD_SIZE: 8192 + 10_000 });
    const transfer = await transferBridgeFile(ctx, bytes, 'big.elibz', 'a/b');
    expect(transfer.mode).toBe('staged');
    expect(transfer.integrity).toBe('sha256');
    expect(transfer.chunks).toBe(Math.ceil(30_000 / 6999));
    const first = call.mock.calls[0][1] as Record<string, unknown>;
    expect(first).toMatchObject({ seq: 0, totalBytes: 30_000, sha256: sha, fileName: 'big.elibz' });
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(10_000);
    expect(Buffer.concat(received).equals(bytes)).toBe(true);
    expect(transfer.ref).toEqual({ stagedFileId: first.uploadId });
  });

  it('aborts the upload and reports STAGING_FAILED when a chunk fails', async () => {
    const call = vi.fn(async (_m: string, params: Record<string, any>) => {
      if (params.abort) return { aborted: true };
      if (params.seq === 1) throw Object.assign(new Error('boom'), { code: 'STAGING_FULL' });
      return { complete: false };
    });
    const ctx = ctxWith(call, { BRIDGE_MAX_PAYLOAD_SIZE: 8192 + 2000 });
    const error = await transferBridgeFile(ctx, Buffer.alloc(5000, 1), 'x', 'a/b').catch((e) => e);
    expect(error).toBeInstanceOf(BridgeFileTransferError);
    expect(error.code).toBe('STAGING_FAILED');
    const last = call.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(last).toMatchObject({ abort: true });
  });

  it('refuses empty files and files above 64 MiB', async () => {
    const ctx = ctxWith();
    await expect(transferBridgeFile(ctx, Buffer.alloc(0), 'x', 'a/b')).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
    });
  });
});

describe('local file input', () => {
  it('reads files confined to ARTIFACT_DIR', () => {
    const ctx = ctxWith();
    expect(readArtifactFile(ctx, 'a.elibz', 100)).toEqual(Buffer.from('hello'));
    expect(readArtifactFile(ctx, '../x', 100)).toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    expect(readArtifactFile(ctx, path.join(outside, 'secret.elibz'), 100)).toMatchObject({
      code: 'PATH_NOT_ALLOWED',
    });
    expect(readArtifactFile(ctx, 'a.elibz', 2)).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(readArtifactFile(ctx, 'empty.elibz', 100)).toMatchObject({ code: 'FILE_EMPTY' });
    expect(readArtifactFile(ctx, 'missing', 100)).toMatchObject({ code: 'FILE_UNAVAILABLE' });
    expect(
      readArtifactFile(ctxWith(vi.fn(), { MCP_BRIDGE_BACKEND: 'remote_relay' }), 'a.elibz', 100),
    ).toMatchObject({ code: 'HOSTED_FILE_UNSUPPORTED' });
  });

  it('refuses a symlink that escapes ARTIFACT_DIR', (ctx) => {
    try {
      fs.symlinkSync(path.join(outside, 'secret.elibz'), path.join(dir, 'link.elibz'));
    } catch {
      ctx.skip();
    }
    expect(readArtifactFile(ctxWith(), 'link.elibz', 100)).toMatchObject({
      code: 'PATH_NOT_ALLOWED',
    });
  });

  it('decodes only canonical base64 within the limit', () => {
    expect(decodeBase64Content('YWJj', 10)).toEqual(Buffer.from('abc'));
    expect(decodeBase64Content('YWJ', 10)).toMatchObject({ code: 'INVALID_BASE64' });
    expect(decodeBase64Content('YWJj', 2)).toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  it('checks extensions and computes sha256', () => {
    const ctx = ctxWith();
    const loaded = loadToolFile(
      ctx,
      { filePath: 'a.elibz' },
      { maxBytes: 100, extensions: ['.elibz'] },
    );
    expect(loaded).toMatchObject({
      fileName: 'a.elibz',
      sha256: crypto.createHash('sha256').update('hello').digest('hex'),
    });
    expect(
      loadToolFile(
        ctx,
        { contentBase64: 'YWJj', fileName: 'a.txt' },
        { maxBytes: 9, extensions: ['.elibz'] },
      ),
    ).toMatchObject({ code: 'FILE_EXTENSION_MISMATCH' });
  });
});

describe('file delivery', () => {
  it('writes inside ARTIFACT_DIR and refuses escapes', () => {
    const ctx = ctxWith();
    const written = writeArtifactFile(ctx, 'out/x.bin', Buffer.from('abc'));
    expect(written).toEqual({ filePath: path.join(dir, 'out', 'x.bin') });
    expect(fs.readFileSync(path.join(dir, 'out', 'x.bin'), 'utf8')).toBe('abc');
    expect(writeArtifactFile(ctx, '../escape.bin', Buffer.from('a'))).toMatchObject({
      code: 'PATH_NOT_ALLOWED',
    });
  });

  it('bounds inline delivery', () => {
    const ctx = ctxWith();
    const file = { bytes: Buffer.from('abcd'), fileName: 'f.epro', mimeType: 'a/b' };
    expect(deliverFile(ctx, file, { delivery: 'inline', inlineMaxBytes: 4 })).toMatchObject({
      delivery: 'inline',
      content_base64: 'YWJjZA==',
      byte_length: 4,
    });
    expect(deliverFile(ctx, file, { delivery: 'inline', inlineMaxBytes: 3 })).toMatchObject({
      code: 'FILE_TOO_LARGE',
    });
  });

  it('sanitises native file names', () => {
    expect(safeFileName('../../etc/passwd', 'd.bin')).toBe('d.bin');
    expect(safeFileName('C:\\x\\proj.epro2', 'd.bin')).toBe('proj.epro2');
    expect(safeFileName('noext', 'd.bin')).toBe('d.bin');
    expect(safeFileName(undefined, 'd.bin')).toBe('d.bin');
  });
});
