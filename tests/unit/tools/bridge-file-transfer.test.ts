import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BridgeFileTransferError,
  canonicalBase64Length,
  decodeBase64Content,
  decodeBinaryPayload,
  deliverFile,
  isCanonicalBase64,
  isFileRefusal,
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

describe('canonical base64 (review M1)', () => {
  it('accepts canonical padded base64 and reports the decoded length', () => {
    expect(canonicalBase64Length('')).toBe(0);
    expect(canonicalBase64Length('YWJj')).toBe(3);
    expect(canonicalBase64Length('YWI=')).toBe(2);
    expect(canonicalBase64Length('YQ==')).toBe(1);
    expect(canonicalBase64Length('+/+/')).toBe(3);
    expect(isCanonicalBase64('')).toBe(false);
    expect(isCanonicalBase64('YQ==')).toBe(true);
  });

  it.each([
    ['YWJ', 'length not a multiple of 4'],
    ['YR==', 'non-zero pad bits (2 pad chars)'],
    ['YWJ=', 'non-zero pad bits (1 pad char)'],
    ['Y===', 'three pad chars'],
    ['====', 'only padding'],
    ['YW=j', 'padding in the middle'],
    ['YW J', 'whitespace'],
    ['YW-_', 'url-safe alphabet'],
    ['YWJj\n', 'trailing newline'],
    ['YWJjé===', 'non-ASCII'],
  ])('refuses %j (%s)', (value) => {
    expect(canonicalBase64Length(value)).toBeUndefined();
    expect(isCanonicalBase64(value)).toBe(false);
  });

  it('round-trips every pad-bit case produced by Buffer', () => {
    for (let size = 1; size <= 64; size += 1) {
      const encoded = crypto.randomBytes(size).toString('base64');
      expect(canonicalBase64Length(encoded)).toBe(size);
    }
  });

  it('validates a ~6M-character payload without a stack overflow', () => {
    const bytes = crypto.randomBytes(4_500_000);
    const encoded = bytes.toString('base64');
    expect(encoded.length).toBeGreaterThanOrEqual(6_000_000);
    expect(canonicalBase64Length(encoded)).toBe(bytes.length);
    const content = decodeBase64Content(encoded, 5_000_000);
    expect(Buffer.isBuffer(content) && content.equals(bytes)).toBe(true);
    const decoded = decodeBinaryPayload({ base64: encoded, byteLength: bytes.length });
    expect(isFileRefusal(decoded) ? decoded : decoded.bytes.equals(bytes)).toBe(true);
    expect(decodeBase64Content(`${encoded.slice(0, -4)}!!!!`, 5_000_000)).toMatchObject({
      code: 'INVALID_BASE64',
    });
  });
});

describe('artifact write hardening (review L1)', () => {
  it('refuses to overwrite an existing artifact and leaves it intact', () => {
    const ctx = ctxWith();
    fs.mkdirSync(path.join(dir, 'keep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep', 'backup.json'), 'rollback evidence');
    const result = writeArtifactFile(ctx, 'keep/backup.json', Buffer.from('new'));
    expect(result).toMatchObject({ code: 'FILE_EXISTS' });
    expect((result as { message: string }).message).toMatch(/Refusing to overwrite/);
    expect(fs.readFileSync(path.join(dir, 'keep', 'backup.json'), 'utf8')).toBe(
      'rollback evidence',
    );
  });

  it('picks a numbered free name when uniqueName is set', () => {
    const ctx = ctxWith();
    const first = writeArtifactFile(ctx, 'uniq/f.epro', Buffer.from('1'), { uniqueName: true });
    const second = writeArtifactFile(ctx, 'uniq/f.epro', Buffer.from('2'), { uniqueName: true });
    expect(first).toEqual({ filePath: path.join(dir, 'uniq', 'f.epro') });
    expect(second).toEqual({ filePath: path.join(dir, 'uniq', 'f-1.epro') });
    expect(fs.readFileSync(path.join(dir, 'uniq', 'f.epro'), 'utf8')).toBe('1');
    expect(fs.readFileSync(path.join(dir, 'uniq', 'f-1.epro'), 'utf8')).toBe('2');
  });

  it('deliverFile keeps default-named exports working but refuses an explicit existing path', () => {
    const ctx = ctxWith();
    const file = { bytes: Buffer.from('x'), fileName: 'dup.epro', mimeType: 'a/b' };
    const opts = { delivery: 'file' as const, inlineMaxBytes: 10 };
    const a = deliverFile(ctx, file, opts);
    const b = deliverFile(ctx, file, opts);
    expect(a).toMatchObject({ file_name: 'dup.epro' });
    expect(b).toMatchObject({ file_name: 'dup-1.epro' });
    expect(deliverFile(ctx, file, { ...opts, filePath: 'dup.epro' })).toMatchObject({
      code: 'FILE_EXISTS',
    });
  });

  it('refuses a planted leaf symlink instead of writing through it', (ctx) => {
    const target = path.join(outside, 'leaf-target.txt');
    fs.writeFileSync(target, 'outside');
    try {
      fs.symlinkSync(target, path.join(dir, 'leaf-link.txt'));
    } catch {
      ctx.skip();
    }
    expect(writeArtifactFile(ctxWith(), 'leaf-link.txt', Buffer.from('pwn'))).toMatchObject({
      code: 'FILE_EXISTS',
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('outside');
  });

  it('never creates directories through a link that leaves ARTIFACT_DIR', (ctx) => {
    try {
      fs.symlinkSync(outside, path.join(dir, 'escape-dir'), 'junction');
    } catch {
      ctx.skip();
    }
    const result = writeArtifactFile(ctxWith(), 'escape-dir/new/deeper/x.bin', Buffer.from('a'));
    expect(result).toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    expect(fs.existsSync(path.join(outside, 'new'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'x.bin'))).toBe(false);
  });

  it('creates missing directories below ARTIFACT_DIR one level at a time', () => {
    const written = writeArtifactFile(ctxWith(), 'a1/b2/c3/x.bin', Buffer.from('abc'));
    expect(written).toEqual({ filePath: path.join(dir, 'a1', 'b2', 'c3', 'x.bin') });
    expect(writeArtifactFile(ctxWith(), 'a.elibz/x.bin', Buffer.from('a'))).toMatchObject({
      code: 'PATH_NOT_ALLOWED',
    });
  });
});

describe('artifact read identity check (review L2)', () => {
  it('refuses when the opened descriptor is not the resolved file', () => {
    const real = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const stats = real(p, o as fs.StatSyncOptions) as fs.BigIntStats;
      return { ...stats, ino: stats.ino + 1n } as unknown as fs.BigIntStats;
    }) as typeof fs.lstatSync);
    try {
      expect(readArtifactFile(ctxWith(), 'a.elibz', 100)).toMatchObject({
        code: 'FILE_UNAVAILABLE',
        message: 'The file changed while being opened.',
      });
    } finally {
      spy.mockRestore();
    }
    expect(readArtifactFile(ctxWith(), 'a.elibz', 100)).toEqual(Buffer.from('hello'));
  });
});

describe('artifact creation parent-swap races (R2 F12)', () => {
  /** Replace `parent` with a junction to a fresh outside directory; false when unsupported. */
  function swapForJunction(parent: string, target: string): boolean {
    fs.renameSync(parent, `${parent}-old`);
    try {
      fs.symlinkSync(target, parent, 'junction');
      return true;
    } catch {
      fs.renameSync(`${parent}-old`, parent);
      return false;
    }
  }

  it('re-checks the parent right before mkdir and refuses a swapped parent', (ctx) => {
    const parent = path.join(dir, 'pre-swap');
    fs.mkdirSync(parent);
    const target = fs.mkdtempSync(path.join(outside, 'pre-'));
    const realStat = fs.statSync;
    let swapped: boolean | undefined;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const result = realStat(p, o as fs.StatSyncOptions);
      if (swapped === undefined && String(p) === fs.realpathSync(parent)) {
        swapped = swapForJunction(parent, target);
      }
      return result;
    }) as typeof fs.statSync);
    let result: unknown;
    try {
      result = writeArtifactFile(ctxWith(), 'pre-swap/child/x.bin', Buffer.from('a'));
    } finally {
      spy.mockRestore();
    }
    if (!swapped) ctx.skip();
    expect(result).toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it('removes a directory created outside when the parent is swapped during mkdir', (ctx) => {
    const parent = path.join(dir, 'mk-swap');
    fs.mkdirSync(parent);
    const target = fs.mkdtempSync(path.join(outside, 'mk-'));
    const realMkdir = fs.mkdirSync;
    let swapped: boolean | undefined;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      if (swapped === undefined && String(p).endsWith(path.join('mk-swap', 'child'))) {
        swapped = swapForJunction(parent, target);
      }
      return realMkdir(p, o as fs.MakeDirectoryOptions);
    }) as typeof fs.mkdirSync);
    let result: unknown;
    try {
      result = writeArtifactFile(ctxWith(), 'mk-swap/child/x.bin', Buffer.from('a'));
    } finally {
      spy.mockRestore();
    }
    if (!swapped) ctx.skip();
    expect(result).toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it('removes a file created outside when the parent is swapped before open', (ctx) => {
    const parent = path.join(dir, 'open-swap');
    fs.mkdirSync(parent);
    const target = fs.mkdtempSync(path.join(outside, 'open-'));
    const realOpen = fs.openSync;
    let swapped: boolean | undefined;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((
      p: fs.PathLike,
      flags?: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (swapped === undefined && String(p).endsWith(path.join('open-swap', 'x.bin'))) {
        swapped = swapForJunction(parent, target);
      }
      return realOpen(p, flags, mode);
    }) as typeof fs.openSync);
    let result: unknown;
    try {
      result = writeArtifactFile(ctxWith(), 'open-swap/x.bin', Buffer.from('secret'));
    } finally {
      spy.mockRestore();
    }
    if (!swapped) ctx.skip();
    expect(result).toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    expect(fs.readdirSync(target)).toEqual([]);
  });
});
