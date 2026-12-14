import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { resolveBridgeFile } from '../src/bridge-file.js';
import { createStagedFileStore, type StageChunk } from '../src/staged-file-store.js';

const BYTES = new TextEncoder().encode('hello staged world');
const SHA = createHash('sha256').update(BYTES).digest('hex');

function chunk(over: Partial<StageChunk> = {}): StageChunk {
  return {
    uploadId: 'up_1',
    seq: 0,
    total: 1,
    bytes: BYTES,
    totalBytes: BYTES.byteLength,
    fileName: 'a.elibz',
    mimeType: 'application/octet-stream',
    ...over,
  };
}

function split(id: string, sha256?: string): StageChunk[] {
  const parts = [BYTES.subarray(0, 6), BYTES.subarray(6, 12), BYTES.subarray(12)];
  return parts.map((bytes, seq) =>
    chunk({ uploadId: id, seq, total: 3, bytes, ...(sha256 ? { sha256 } : {}) }),
  );
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('staged file store', () => {
  it('assembles in-order chunks and verifies sha256', async () => {
    const store = createStagedFileStore();
    const [a, b, c] = split('up_1', SHA);
    expect(await store.stageChunk(a)).toMatchObject({ complete: false, nextSeq: 1 });
    expect(store.getStagedFile('up_1')).toBeUndefined();
    await store.stageChunk(b);
    expect(await store.stageChunk(c)).toEqual({
      uploadId: 'up_1',
      complete: true,
      stagedFileId: 'up_1',
      byteLength: BYTES.byteLength,
      integrity: 'sha256',
    });
    expect(Array.from(store.getStagedFile('up_1')!.bytes)).toEqual(Array.from(BYTES));
  });

  it('reports length-only integrity when no digest is available or no hash was sent', async () => {
    const noDigest = createStagedFileStore({ digest: async () => undefined });
    expect(await noDigest.stageChunk(chunk({ sha256: SHA }))).toMatchObject({
      integrity: 'length-only',
    });
    const store = createStagedFileStore();
    expect(await store.stageChunk(chunk())).toMatchObject({ integrity: 'length-only' });
  });

  it('rejects a hash mismatch and drops the upload', async () => {
    const store = createStagedFileStore();
    expect(await codeOf(store.stageChunk(chunk({ sha256: 'a'.repeat(64) })))).toBe(
      'STAGED_HASH_MISMATCH',
    );
    expect(store.getStagedFile('up_1')).toBeUndefined();
  });

  it('rejects short, oversized, out-of-order and changed chunks', async () => {
    const store = createStagedFileStore();
    expect(await codeOf(store.stageChunk(chunk({ totalBytes: BYTES.byteLength + 1 })))).toBe(
      'STAGED_SIZE_MISMATCH',
    );
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'x', totalBytes: 2 })))).toBe(
      'STAGED_SIZE_MISMATCH',
    );
    const [a, , c] = split('up_2');
    await store.stageChunk(a);
    expect(await codeOf(store.stageChunk(c))).toBe('INVALID_PARAMS');
    const [d, e] = split('up_3');
    await store.stageChunk(d);
    expect(await codeOf(store.stageChunk({ ...e, fileName: 'other.elibz' }))).toBe(
      'INVALID_PARAMS',
    );
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'nope', seq: 1, total: 2 })))).toBe(
      'STAGED_FILE_NOT_FOUND',
    );
  });

  it('enforces the per-file byte limit and chunk count', async () => {
    const store = createStagedFileStore({ maxBytes: 4 });
    expect(await codeOf(store.stageChunk(chunk()))).toBe('PAYLOAD_TOO_LARGE');
    expect(await codeOf(store.stageChunk(chunk({ total: 5000 })))).toBe('PAYLOAD_TOO_LARGE');
    const roomy = createStagedFileStore();
    expect(await codeOf(roomy.stageChunk(chunk({ total: 5000 })))).toBe('INVALID_PARAMS');
  });

  it('allows at most two staged files and evicts expired ones', async () => {
    let clock = 0;
    const store = createStagedFileStore({ now: () => clock });
    await store.stageChunk(chunk({ uploadId: 'a' }));
    await store.stageChunk(split('b')[0]);
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'c' })))).toBe('STAGING_FULL');
    clock = 5 * 60 * 1000;
    expect(await store.stageChunk(chunk({ uploadId: 'c' }))).toMatchObject({ complete: true });
    expect(store.getStagedFile('a')).toBeUndefined();
    expect(await codeOf(store.stageChunk(split('b')[1]))).toBe('STAGED_FILE_NOT_FOUND');
  });

  it('expires a completed file after the idle TTL', async () => {
    let clock = 0;
    const store = createStagedFileStore({ now: () => clock });
    await store.stageChunk(chunk());
    clock = 5 * 60 * 1000 - 1;
    expect(store.getStagedFile('up_1')).toBeDefined();
    clock = 5 * 60 * 1000;
    expect(store.getStagedFile('up_1')).toBeUndefined();
  });

  it('supports abort and single-use consumption through resolveBridgeFile', async () => {
    const store = createStagedFileStore();
    await store.stageChunk(split('p')[0]);
    expect(store.abort('p')).toBe(true);
    expect(store.abort('p')).toBe(false);
    await store.stageChunk(chunk());
    const file = resolveBridgeFile({ stagedFileId: 'up_1' }, store);
    expect(file.size).toBe(BYTES.byteLength);
    expect(store.getStagedFile('up_1')).toBeUndefined();
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'up_1' })))).toBeUndefined();
  });

  it('refuses to reuse a live uploadId', async () => {
    const store = createStagedFileStore();
    await store.stageChunk(split('r')[0]);
    expect(await codeOf(store.stageChunk(split('r')[0]))).toBe('INVALID_PARAMS');
  });

  it('keeps the slot reserved while an aborted finalization still holds its bytes', async () => {
    let settle!: (value: string | undefined) => void;
    const store = createStagedFileStore({
      maxFiles: 1,
      digest: () =>
        new Promise<string | undefined>((resolve) => {
          settle = resolve;
        }),
    });
    const finalizing = codeOf(store.stageChunk(chunk({ sha256: SHA })));
    expect(store.abort('up_1')).toBe(true);
    expect(store.abort('up_1')).toBe(false);
    store.consumeStagedFile('up_1');
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'up_2' })))).toBe('STAGING_FULL');
    settle(SHA);
    expect(await finalizing).toBe('STAGED_FILE_NOT_FOUND');
    expect(store.getStagedFile('up_1')).toBeUndefined();
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'up_2' })))).toBeUndefined();
  });

  it('releases the slot when the digest itself rejects', async () => {
    const store = createStagedFileStore({
      maxFiles: 1,
      digest: async () => {
        throw new Error('digest failed');
      },
    });
    await expect(store.stageChunk(chunk({ sha256: SHA }))).rejects.toThrow('digest failed');
    expect(await codeOf(store.stageChunk(chunk({ uploadId: 'up_2' })))).toBeUndefined();
  });
});
