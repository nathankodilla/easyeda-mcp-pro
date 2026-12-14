import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolContext } from './types.js';

/** Server→extension file reference, resolved in the extension by resolveBridgeFile. */
export type BridgeFileRef =
  | { inline: { base64: string; byteLength: number; fileName: string; mimeType: string } }
  | { stagedFileId: string };

export interface BridgeFileTransfer {
  ref: BridgeFileRef;
  mode: 'inline' | 'staged';
  chunks: number;
  integrity?: 'sha256' | 'length-only';
}

export interface FileRefusal {
  code: string;
  message: string;
}

/** Request-frame headroom kept free below BRIDGE_MAX_PAYLOAD_SIZE (envelope, ids, params). */
export const FRAME_RESERVE_BYTES = 8192;
/** Mirrors the extension staged-file store (staged-file-store.ts STAGED_FILE_LIMITS). */
export const STAGED_FILE_MAX_BYTES = 64 * 1024 * 1024;
const STAGED_MAX_CHUNKS = 4096;
const CHUNK_FRAME_RATIO = 0.7;
const DEFAULT_MAX_PAYLOAD = 1_048_576;
const DEFAULT_EXTRA_FRAME_BYTES = 1024;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class BridgeFileTransferError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeFileTransferError';
  }
}

export function isFileRefusal(value: unknown): value is FileRefusal {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}

/** Largest request frame the tools may send: BRIDGE_MAX_PAYLOAD_SIZE minus the reserve. */
export function bridgeFrameLimit(ctx: ToolContext): number {
  const configured = ctx.config.BRIDGE_MAX_PAYLOAD_SIZE;
  const max = typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_PAYLOAD;
  return Math.max(0, max - FRAME_RESERVE_BYTES);
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stageReply(reply: unknown): Record<string, unknown> {
  return typeof reply === 'object' && reply !== null ? (reply as Record<string, unknown>) : {};
}

/** Drop a staged upload in the extension (best effort; inline refs need nothing). */
export async function abortStagedFile(ctx: ToolContext, ref: BridgeFileRef): Promise<void> {
  if (!('stagedFileId' in ref)) return;
  try {
    await ctx.bridge.call('sys.stageFile', { uploadId: ref.stagedFileId, abort: true });
  } catch {
    /* The extension store also expires abandoned uploads after its TTL. */
  }
}

async function stageChunks(
  ctx: ToolContext,
  bytes: Buffer,
  meta: { fileName: string; mimeType: string; chunkBytes: number },
): Promise<BridgeFileTransfer> {
  const total = Math.ceil(bytes.length / meta.chunkBytes);
  if (total > STAGED_MAX_CHUNKS) {
    throw new BridgeFileTransferError('FILE_TOO_LARGE', 'File needs too many staging chunks.');
  }
  const uploadId = `up_${crypto.randomBytes(12).toString('hex')}`;
  const common = {
    uploadId,
    total,
    totalBytes: bytes.length,
    fileName: meta.fileName,
    mimeType: meta.mimeType,
    sha256: sha256Hex(bytes),
  };
  let last: Record<string, unknown> = {};
  try {
    for (let seq = 0; seq < total; seq += 1) {
      const slice = bytes.subarray(seq * meta.chunkBytes, (seq + 1) * meta.chunkBytes);
      const params = { ...common, seq, dataBase64: slice.toString('base64') };
      last = stageReply(await ctx.bridge.call('sys.stageFile', params));
      if ((last.complete === true) !== (seq === total - 1)) throw new Error('Unexpected reply.');
    }
    if (last.stagedFileId !== uploadId || last.byteLength !== bytes.length) {
      throw new Error('Staged file was not confirmed.');
    }
  } catch (error) {
    await abortStagedFile(ctx, { stagedFileId: uploadId });
    throw new BridgeFileTransferError('STAGING_FAILED', `Staging failed: ${errorMessage(error)}`);
  }
  const integrity = last.integrity === 'sha256' ? 'sha256' : 'length-only';
  return { ref: { stagedFileId: uploadId }, mode: 'staged', chunks: total, integrity };
}

/**
 * Send file bytes to the extension: inline when the whole request frame fits in
 * BRIDGE_MAX_PAYLOAD_SIZE − 8 KiB, otherwise chunked through sys.stageFile at
 * ~(limit × 0.7) raw bytes per chunk. Throws BridgeFileTransferError (nothing imported).
 */
export async function transferBridgeFile(
  ctx: ToolContext,
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
  opts: { extraFrameBytes?: number } = {},
): Promise<BridgeFileTransfer> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length === 0 || buffer.length > STAGED_FILE_MAX_BYTES) {
    throw new BridgeFileTransferError(
      'FILE_TOO_LARGE',
      `File must be 1..${STAGED_FILE_MAX_BYTES} bytes (got ${buffer.length}).`,
    );
  }
  const limit = bridgeFrameLimit(ctx);
  const inline = {
    base64: buffer.toString('base64'),
    byteLength: buffer.length,
    fileName,
    mimeType,
  };
  const frame = Buffer.byteLength(JSON.stringify({ inline }), 'utf8');
  if (frame + (opts.extraFrameBytes ?? DEFAULT_EXTRA_FRAME_BYTES) <= limit) {
    return { ref: { inline }, mode: 'inline', chunks: 1 };
  }
  const chunkBytes = Math.floor((limit * CHUNK_FRAME_RATIO) / 3) * 3;
  if (chunkBytes < 3) {
    throw new BridgeFileTransferError('FILE_TOO_LARGE', 'BRIDGE_MAX_PAYLOAD_SIZE is too small.');
  }
  return stageChunks(ctx, buffer, { fileName, mimeType, chunkBytes });
}

/** Plan-named helper: just the file reference. */
export async function sendBridgeFile(
  ctx: ToolContext,
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
): Promise<BridgeFileRef> {
  return (await transferBridgeFile(ctx, bytes, fileName, mimeType)).ref;
}

// ── Local file input (ARTIFACT_DIR or base64) ────────────────────────────────

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function tooLarge(size: number, limit: number): FileRefusal {
  return { code: 'FILE_TOO_LARGE', message: `File is ${size} bytes; the limit is ${limit} bytes.` };
}

/** Open the canonical path once (no symlink follow) and read a regular file within maxBytes. */
function readBounded(target: string, maxBytes: number): Buffer | FileRefusal {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Callers pass a realpath already verified inside ARTIFACT_DIR; O_NOFOLLOW.
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) return { code: 'FILE_UNAVAILABLE', message: 'Not a regular file.' };
    if (before.size === 0) return { code: 'FILE_EMPTY', message: 'The file is empty.' };
    if (before.size > maxBytes) return tooLarge(before.size, maxBytes);
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return { code: 'FILE_UNAVAILABLE', message: 'The file changed while being read.' };
    }
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

/** Read a file inside ARTIFACT_DIR (lexical + realpath confinement). Local server only. */
export function readArtifactFile(
  ctx: ToolContext,
  relativePath: string,
  maxBytes: number,
): Buffer | FileRefusal {
  if (ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    return {
      code: 'HOSTED_FILE_UNSUPPORTED',
      message: 'filePath reads a local file; with a remote relay supply contentBase64 instead.',
    };
  }
  const artifactDir = path.resolve(ctx.config.artifactDir);
  const target = path.resolve(artifactDir, relativePath);
  if (!isInside(artifactDir, target)) {
    return { code: 'PATH_NOT_ALLOWED', message: 'filePath must stay inside ARTIFACT_DIR.' };
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Configured local artifact directory.
    const root = fs.realpathSync(artifactDir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Lexically confined to ARTIFACT_DIR above; canonical result checked below.
    const resolved = fs.realpathSync(target);
    if (!isInside(root, resolved)) {
      return { code: 'PATH_NOT_ALLOWED', message: 'filePath resolves outside ARTIFACT_DIR.' };
    }
    return readBounded(resolved, maxBytes);
  } catch {
    return { code: 'FILE_UNAVAILABLE', message: 'The file could not be read.' };
  }
}

/** Decode canonical, non-empty base64 within maxBytes. */
export function decodeBase64Content(content: string, maxBytes: number): Buffer | FileRefusal {
  if (Math.floor((content.length * 3) / 4) > maxBytes + 2)
    return tooLarge(content.length, maxBytes);
  if (content.length === 0 || !CANONICAL_BASE64.test(content)) {
    return { code: 'INVALID_BASE64', message: 'contentBase64 is not canonical base64.' };
  }
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length === 0) return { code: 'FILE_EMPTY', message: 'The file is empty.' };
  return bytes.length > maxBytes ? tooLarge(bytes.length, maxBytes) : bytes;
}

export interface ToolFileInput {
  filePath?: string;
  contentBase64?: string;
  fileName?: string;
}

export interface LoadedToolFile {
  bytes: Buffer;
  fileName: string;
  sha256: string;
}

/** Load a tool's file input (exactly one of filePath / contentBase64) and check its extension. */
export function loadToolFile(
  ctx: ToolContext,
  input: ToolFileInput,
  opts: { maxBytes: number; extensions?: readonly string[] },
): LoadedToolFile | FileRefusal {
  const fileName = input.fileName ?? path.basename(input.filePath ?? '');
  if (!fileName) return { code: 'INVALID_PARAMS', message: 'fileName is required.' };
  const extension = path.extname(fileName).toLowerCase();
  if (opts.extensions && !opts.extensions.includes(extension)) {
    return {
      code: 'FILE_EXTENSION_MISMATCH',
      message: `File must have one of these extensions: ${opts.extensions.join(', ')}.`,
    };
  }
  const bytes =
    input.contentBase64 !== undefined
      ? decodeBase64Content(input.contentBase64, opts.maxBytes)
      : readArtifactFile(ctx, input.filePath ?? '', opts.maxBytes);
  if (isFileRefusal(bytes)) return bytes;
  return { bytes, fileName, sha256: sha256Hex(bytes) };
}

// ── File results (extension → server) ────────────────────────────────────────

export interface BinaryPayload {
  base64: string;
  fileName?: string;
  mimeType?: string;
  byteLength?: number;
}

export interface DeliveredFile {
  delivery: 'file' | 'inline';
  file_name: string;
  mime_type: string;
  sha256: string;
  byte_length: number;
  file_path?: string;
  content_base64?: string;
}

/** Validate a {base64, fileName, mimeType, byteLength} bridge payload and decode it. */
export function decodeBinaryPayload(
  value: unknown,
): { payload: BinaryPayload; bytes: Buffer } | FileRefusal {
  const payload = value as BinaryPayload | null;
  const base64 = typeof payload?.base64 === 'string' ? payload.base64 : '';
  if (!base64 || !CANONICAL_BASE64.test(base64)) {
    return { code: 'EXPORT_EMPTY', message: 'The bridge returned no file payload.' };
  }
  const bytes = Buffer.from(base64, 'base64');
  if (payload?.byteLength !== undefined && payload.byteLength !== bytes.length) {
    return { code: 'EXPORT_SIZE_MISMATCH', message: 'The file payload length does not match.' };
  }
  return { payload: payload as BinaryPayload, bytes };
}

/** Keep a native file name only when it is a plain name with an extension. */
export function safeFileName(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string') return fallback;
  const base = path.basename(candidate.replace(/\\/g, '/'));
  const clean = base.replace(/[^\w.\- ()[\]]/g, '_').slice(0, 128);
  return clean && path.extname(clean) && !clean.startsWith('.') ? clean : fallback;
}

/** Write bytes inside ARTIFACT_DIR (relative or absolute target), refusing escapes and symlinks. */
export function writeArtifactFile(
  ctx: ToolContext,
  target: string,
  bytes: Uint8Array,
): { filePath: string } | FileRefusal {
  if (ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    return { code: 'HOSTED_FILE_UNSUPPORTED', message: 'Hosted servers cannot write local files.' };
  }
  const artifactDir = path.resolve(ctx.config.artifactDir);
  const filePath = path.resolve(artifactDir, target);
  if (!isInside(artifactDir, filePath)) {
    return { code: 'PATH_NOT_ALLOWED', message: 'File path must be inside ARTIFACT_DIR.' };
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Parent lexically confined to ARTIFACT_DIR above; realpath checked below.
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Configured local artifact directory.
    const root = fs.realpathSync(artifactDir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Lexically confined parent; canonical result checked below.
    const parent = fs.realpathSync(path.dirname(filePath));
    if (parent !== root && !isInside(root, parent)) {
      return { code: 'PATH_NOT_ALLOWED', message: 'File path resolves outside ARTIFACT_DIR.' };
    }
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      (fs.constants.O_NOFOLLOW ?? 0);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Parent realpath verified inside ARTIFACT_DIR; O_NOFOLLOW refuses a symlinked leaf.
    const fd = fs.openSync(filePath, flags, 0o644);
    try {
      fs.writeSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    return { filePath };
  } catch (error) {
    return {
      code: 'FILE_WRITE_FAILED',
      message: `File could not be written: ${errorMessage(error)}`,
    };
  }
}

/** Deliver a decoded bridge file: inline (bounded) or written inside ARTIFACT_DIR. */
export function deliverFile(
  ctx: ToolContext,
  file: { bytes: Buffer; fileName: string; mimeType: string },
  opts: { delivery: 'file' | 'inline'; filePath?: string; inlineMaxBytes: number },
): DeliveredFile | FileRefusal {
  const common = {
    file_name: file.fileName,
    mime_type: file.mimeType,
    sha256: sha256Hex(file.bytes),
    byte_length: file.bytes.length,
  };
  if (opts.delivery === 'inline') {
    if (file.bytes.length > opts.inlineMaxBytes) {
      return tooLarge(file.bytes.length, opts.inlineMaxBytes);
    }
    return { delivery: 'inline', ...common, content_base64: file.bytes.toString('base64') };
  }
  const written = writeArtifactFile(ctx, opts.filePath ?? file.fileName, file.bytes);
  if (isFileRefusal(written)) return written;
  return {
    delivery: 'file',
    ...common,
    file_name: path.basename(written.filePath),
    file_path: written.filePath,
  };
}
