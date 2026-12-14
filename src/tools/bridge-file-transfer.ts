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

/** Value of one standard-alphabet base64 character code, or -1. */
function base64Value(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  return code === 47 ? 63 : -1; // /
}

/**
 * Decoded length of canonical padded base64 (standard alphabet, length % 4 === 0, at most two
 * '=' only at the end, zero unused pad bits), or undefined. A single linear scan: no regex,
 * so multi-megabyte payloads cannot overflow the regex backtracking stack. Mirrors
 * canonicalBase64Length in easyeda-bridge-extension/src/bridge-file.ts.
 */
export function canonicalBase64Length(base64: string): number | undefined {
  if (base64.length % 4 !== 0) return undefined;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const body = base64.length - padding;
  for (let index = 0; index < body; index += 1) {
    if (base64Value(base64.charCodeAt(index)) < 0) return undefined;
  }
  if (padding > 0 && (base64Value(base64.charCodeAt(body - 1)) & (padding === 2 ? 15 : 3)) !== 0) {
    return undefined;
  }
  return (base64.length / 4) * 3 - padding;
}

/** True for non-empty canonical base64 (see canonicalBase64Length). */
export function isCanonicalBase64(value: string): boolean {
  return value.length > 0 && canonicalBase64Length(value) !== undefined;
}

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

/** Same file (device + inode) as compared with bigint stats, so 64-bit inodes stay exact. */
function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * After opening `target` (a realpath inside `root`), prove the descriptor is that path: the
 * path still canonicalizes to itself inside root and its lstat matches the fd's dev/ino. This
 * closes the realpath-then-open race (a component swapped for a link between the two).
 */
function openedIsTarget(fd: number, root: string, target: string): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Re-canonicalizing a path already verified inside ARTIFACT_DIR.
  const again = fs.realpathSync(target);
  if (again !== target || !isInside(root, again)) return false;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Same verified path; compared with the open descriptor.
  return sameFile(fs.fstatSync(fd, { bigint: true }), fs.lstatSync(again, { bigint: true }));
}

function readAll(fd: number, size: number): Buffer {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < buffer.length) {
    const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  return offset === size ? buffer : buffer.subarray(0, offset);
}

/** Open the canonical path once (no symlink follow) and read a regular file within maxBytes. */
function readBounded(root: string, target: string, maxBytes: number): Buffer | FileRefusal {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Callers pass a realpath already verified inside ARTIFACT_DIR; O_NOFOLLOW; identity re-checked after open.
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    if (!openedIsTarget(fd, root, target)) {
      return { code: 'FILE_UNAVAILABLE', message: 'The file changed while being opened.' };
    }
    const before = fs.fstatSync(fd);
    if (!before.isFile()) return { code: 'FILE_UNAVAILABLE', message: 'Not a regular file.' };
    if (before.size === 0) return { code: 'FILE_EMPTY', message: 'The file is empty.' };
    if (before.size > maxBytes) return tooLarge(before.size, maxBytes);
    const buffer = readAll(fd, before.size);
    const after = fs.fstatSync(fd);
    if (
      buffer.length !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs
    ) {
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
    return readBounded(root, resolved, maxBytes);
  } catch {
    return { code: 'FILE_UNAVAILABLE', message: 'The file could not be read.' };
  }
}

/** Decode canonical, non-empty base64 within maxBytes. */
export function decodeBase64Content(content: string, maxBytes: number): Buffer | FileRefusal {
  if (Math.floor((content.length * 3) / 4) > maxBytes + 2)
    return tooLarge(content.length, maxBytes);
  if (!isCanonicalBase64(content)) {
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
  if (!isCanonicalBase64(base64)) {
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

const MAX_UNIQUE_NAME_ATTEMPTS = 1000;

function outsideArtifactDir(): FileRefusal {
  return { code: 'PATH_NOT_ALLOWED', message: 'File path resolves outside ARTIFACT_DIR.' };
}

/*
 * Artifact creation below ARTIFACT_DIR (R2 F12). Node exposes no openat/mkdirat or directory
 * handles (and nothing equivalent on Windows), so creation cannot be anchored to a verified
 * directory descriptor. What is done instead:
 * - directories are created one component at a time; immediately before each mkdir the parent
 *   is re-checked (lstat: not a link/junction; realpath: unchanged), and after it the new
 *   directory must canonicalize to exactly `parent/segment`;
 * - files are created O_CREAT|O_EXCL|O_NOFOLLOW and the descriptor identity is re-checked;
 * - when a post-check fails, the directory or file this call just created is removed (a file
 *   only if the path still names the created descriptor; a directory only while empty).
 * Residual race: a parent swapped for a link between the last re-check and the mkdir/open
 * syscall can still create one empty directory or empty file outside ARTIFACT_DIR; it is
 * removed best-effort and the write is refused, so no bytes are written outside. Running
 * with an ARTIFACT_DIR whose chain is not writable by other local users closes this window.
 */

/** The path is a real directory (not a link/junction) that still canonicalizes to itself. */
function isStableRealDirectory(dir: string): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- A realpath previously verified inside ARTIFACT_DIR.
  const stat = fs.lstatSync(dir);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Same verified path, re-canonicalized.
  return stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(dir) === dir;
}

/** mkdir one level; true when this call created it (false when it already existed). */
function makeDirectory(next: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Parent re-verified inside ARTIFACT_DIR just before; result re-checked by the caller.
    fs.mkdirSync(next);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function removeCreatedDirectory(dir: string): void {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Removes only the (still empty) directory this call just created.
    fs.rmdirSync(dir);
  } catch {
    // Best effort: a non-empty or vanished directory is left alone.
  }
}

/** Create or accept `current/segment`; its canonical path, or a refusal. */
function childDirectory(root: string, current: string, segment: string): string | FileRefusal {
  if (!isStableRealDirectory(current)) return outsideArtifactDir();
  const next = path.join(current, segment);
  const created = makeDirectory(next);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Canonicalized and checked against ARTIFACT_DIR below.
  const real = fs.realpathSync(next);
  const confined = isInside(root, real) && (!created || real === next);
  if (!confined) {
    if (created) removeCreatedDirectory(next);
    return outsideArtifactDir();
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Verified realpath inside ARTIFACT_DIR.
  if (!fs.statSync(real).isDirectory()) {
    return { code: 'PATH_NOT_ALLOWED', message: `${segment} is not a directory.` };
  }
  return real;
}

/**
 * Canonical directory for `relativeDir` below the real ARTIFACT_DIR `root`. Every existing
 * component is realpath-checked inside root, and each missing component is created one level
 * at a time directly below a re-verified real path (see the residual-race note above).
 */
function ensureRealDirectory(root: string, relativeDir: string): string | FileRefusal {
  let current = root;
  for (const segment of relativeDir.split(path.sep).filter(Boolean)) {
    const next = childDirectory(root, current, segment);
    if (isFileRefusal(next)) return next;
    current = next;
  }
  return current;
}

function fileExists(filePath: string): FileRefusal {
  return {
    code: 'FILE_EXISTS',
    message: `Refusing to overwrite existing artifact ${filePath}; choose a new file name.`,
  };
}

/** `name.ext` → `name-<n>.ext`. */
function numberedName(baseName: string, attempt: number): string {
  if (attempt === 0) return baseName;
  const extension = path.extname(baseName);
  return `${baseName.slice(0, baseName.length - extension.length)}-${attempt}${extension}`;
}

/** O_CREAT|O_EXCL (never overwrites, never follows a planted leaf link) + O_NOFOLLOW. */
const CREATE_NEW_FLAGS =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW ?? 0);

/** Create a brand-new file under the verified real directory; undefined when the name exists. */
function createNewFile(
  realDir: string,
  baseName: string,
  unique: boolean,
): { fd: number; filePath: string } | undefined {
  const attempts = unique ? MAX_UNIQUE_NAME_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const filePath = path.join(realDir, numberedName(baseName, attempt));
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- realDir is a realpath verified inside ARTIFACT_DIR; O_EXCL + O_NOFOLLOW; identity re-checked after open.
      return { fd: fs.openSync(filePath, CREATE_NEW_FLAGS, 0o644), filePath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return undefined;
}

function safeIdentityCheck(fd: number, root: string, filePath: string): boolean {
  try {
    return openedIsTarget(fd, root, filePath);
  } catch {
    return false;
  }
}

/** Remove a file this call created, only while the path still names that same file. */
function removeCreatedFile(filePath: string, identity: fs.BigIntStats): void {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Compared with the descriptor identity before any unlink.
    if (sameFile(identity, fs.lstatSync(filePath, { bigint: true }))) fs.unlinkSync(filePath);
  } catch {
    // Best effort: a vanished or replaced path is left alone.
  }
}

/**
 * Write into the newly created file after re-checking its identity; on a failed check the
 * (empty) file is closed and removed and false is returned.
 */
function writeCreated(
  root: string,
  created: { fd: number; filePath: string },
  bytes: Uint8Array,
): boolean {
  let stray: fs.BigIntStats | undefined;
  try {
    if (safeIdentityCheck(created.fd, root, created.filePath)) writeAll(created.fd, bytes);
    else stray = fs.fstatSync(created.fd, { bigint: true });
  } finally {
    fs.closeSync(created.fd);
  }
  if (stray) removeCreatedFile(created.filePath, stray);
  return stray === undefined;
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

/**
 * Write bytes to a NEW file inside ARTIFACT_DIR (relative or absolute target), refusing
 * escapes, links and existing files (an artifact — e.g. a rollback backup — is never
 * overwritten). With `uniqueName` an existing name gets a `-<n>` suffix instead of a refusal.
 */
export function writeArtifactFile(
  ctx: ToolContext,
  target: string,
  bytes: Uint8Array,
  opts: { uniqueName?: boolean } = {},
): { filePath: string } | FileRefusal {
  if (ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    return { code: 'HOSTED_FILE_UNSUPPORTED', message: 'Hosted servers cannot write local files.' };
  }
  const artifactDir = path.resolve(ctx.config.artifactDir);
  const lexical = path.resolve(artifactDir, target);
  if (!isInside(artifactDir, lexical)) {
    return { code: 'PATH_NOT_ALLOWED', message: 'File path must be inside ARTIFACT_DIR.' };
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- The configured ARTIFACT_DIR itself.
    fs.mkdirSync(artifactDir, { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Configured local artifact directory.
    const root = fs.realpathSync(artifactDir);
    const realDir = ensureRealDirectory(root, path.relative(artifactDir, path.dirname(lexical)));
    if (isFileRefusal(realDir)) return realDir;
    const created = createNewFile(realDir, path.basename(lexical), opts.uniqueName === true);
    if (!created) return fileExists(lexical);
    if (!writeCreated(root, created, bytes)) return outsideArtifactDir();
    // Report the caller-facing (lexical) path; only the chosen basename may differ.
    return { filePath: path.join(path.dirname(lexical), path.basename(created.filePath)) };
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
  // A caller-chosen filePath is never overwritten (FILE_EXISTS); a default name derived from
  // the native file name gets a numbered suffix instead, so repeated exports keep working.
  const written = writeArtifactFile(ctx, opts.filePath ?? file.fileName, file.bytes, {
    uniqueName: opts.filePath === undefined,
  });
  if (isFileRefusal(written)) return written;
  return {
    delivery: 'file',
    ...common,
    file_name: path.basename(written.filePath),
    file_path: written.filePath,
  };
}
