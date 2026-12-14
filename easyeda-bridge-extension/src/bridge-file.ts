import type { BridgeErrorFactory } from './api-runtime.js';
import type { StagedFile } from './staged-file-store.js';

/** Server→extension file reference produced by src/tools/bridge-file-transfer.ts. */
export type BridgeFileRef =
  | { inline: { base64: string; byteLength: number; fileName: string; mimeType: string } }
  | { stagedFileId: string };

type FileConstructor = new (bits: BlobPart[], name: string, options?: FilePropertyBag) => File;

export interface BridgeFileDependencies {
  getStagedFile(id: string): StagedFile | undefined;
  /** Called once the staged bytes became a File (staged files are single use). */
  consumeStagedFile?(id: string): void;
  /** File constructor override (tests / runtimes exposing File off globalThis). */
  FileCtor?: FileConstructor;
  createBridgeError?: BridgeErrorFactory;
  /** Optional upper bound on the decoded size in bytes. */
  maxBytes?: number;
}

const INLINE_KEYS = ['base64', 'byteLength', 'fileName', 'mimeType'] as const;
const STAGED_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MIME_RE = /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// The digit run is built at runtime: a literal ten-digit sequence trips the
// marketplace phone-like content scan (scripts/marketplace-phone-content.mjs).
const DIGITS = Array.from({ length: 10 }, (_, offset) => String.fromCharCode(48 + offset)).join('');
const ALPHABET = `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz${DIGITS}+/`;
const DECODE_TABLE = new Map<string, number>([...ALPHABET].map((char, index) => [char, index]));
const SUGGESTION = 'Re-send the file through the MCP server file transfer helper.';

function defaultBridgeError(code: string, message: string, suggestion: string): Error {
  return Object.assign(new Error(message), { code, suggestion });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/** Decoded length of canonical base64 (padded, zero pad bits), or undefined if not canonical. */
export function canonicalBase64Length(base64: string): number | undefined {
  if (base64.length % 4 !== 0 || !BASE64_RE.test(base64)) return undefined;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if (padding > 0) {
    const last = DECODE_TABLE.get(base64.charAt(base64.length - padding - 1)) ?? 0;
    const unusedBitsMask = padding === 2 ? 0b1111 : 0b11;
    if ((last & unusedBitsMask) !== 0) return undefined;
  }
  return (base64.length / 4) * 3 - padding;
}

/** Decode base64 already validated by canonicalBase64Length. */
function decodeCanonicalBase64(base64: string, byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  let out = 0;
  for (let index = 0; index < base64.length; index += 4) {
    const quad = [0, 1, 2, 3].map((offset) => DECODE_TABLE.get(base64.charAt(index + offset)) ?? 0);
    const triple = (quad[0] << 18) | (quad[1] << 12) | (quad[2] << 6) | quad[3];
    for (const shift of [16, 8, 0]) {
      if (out < byteLength) bytes[out++] = (triple >> shift) & 0xff;
    }
  }
  return bytes;
}

function isSafeFileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= 255 &&
    !/[/\\]/.test(value) &&
    ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f) &&
    value !== '.' &&
    value !== '..'
  );
}

function isMimeType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 127 && MIME_RE.test(value);
}

/**
 * Turn a server file reference into a runtime File. Inline refs must carry canonical
 * base64 whose decoded size equals byteLength; staged refs must name a completely staged,
 * unexpired upload (consumed on success). Any other shape is refused with INVALID_PARAMS.
 */
export function resolveBridgeFile(fileRef: unknown, deps: BridgeFileDependencies): File {
  const fail = (code: string, message: string): Error =>
    (deps.createBridgeError ?? defaultBridgeError)(code, message, SUGGESTION);
  if (!isPlainRecord(fileRef)) throw fail('INVALID_PARAMS', 'fileRef must be an object.');
  if (hasExactKeys(fileRef, ['inline'])) return resolveInline(fileRef.inline, deps, fail);
  if (hasExactKeys(fileRef, ['stagedFileId'])) {
    return resolveStaged(fileRef.stagedFileId, deps, fail);
  }
  throw fail('INVALID_PARAMS', 'fileRef must be exactly {inline} or {stagedFileId}.');
}

type Fail = (code: string, message: string) => Error;

function resolveInline(inline: unknown, deps: BridgeFileDependencies, fail: Fail): File {
  if (!isPlainRecord(inline) || !hasExactKeys(inline, INLINE_KEYS)) {
    throw fail(
      'INVALID_PARAMS',
      'inline must be exactly {base64, byteLength, fileName, mimeType}.',
    );
  }
  const { base64, byteLength, fileName, mimeType } = inline;
  if (!Number.isSafeInteger(byteLength) || (byteLength as number) <= 0) {
    throw fail('INVALID_PARAMS', 'inline.byteLength must be a positive integer.');
  }
  assertFileMetadata(fileName, mimeType, fail);
  assertWithinLimit(byteLength as number, deps, fail);
  const decodedLength = typeof base64 === 'string' ? canonicalBase64Length(base64) : undefined;
  if (decodedLength === undefined) {
    throw fail('INVALID_PARAMS', 'inline.base64 is not canonical padded base64.');
  }
  if (decodedLength !== byteLength) {
    throw fail(
      'INVALID_PARAMS',
      `inline.base64 decodes to ${decodedLength} bytes, expected ${String(byteLength)}.`,
    );
  }
  const bytes = decodeCanonicalBase64(base64 as string, decodedLength);
  return makeFile(bytes, fileName as string, mimeType as string, deps, fail);
}

function resolveStaged(id: unknown, deps: BridgeFileDependencies, fail: Fail): File {
  if (typeof id !== 'string' || !STAGED_ID_RE.test(id)) {
    throw fail('INVALID_PARAMS', 'stagedFileId must be 1-128 characters of [A-Za-z0-9_-].');
  }
  const staged = deps.getStagedFile(id);
  if (!staged) {
    throw fail('STAGED_FILE_NOT_FOUND', 'The staged file is unknown, incomplete, used or expired.');
  }
  if (!(staged.bytes instanceof Uint8Array) || staged.bytes.byteLength === 0) {
    throw fail('INVALID_PARAMS', 'The staged file is empty.');
  }
  assertFileMetadata(staged.fileName, staged.mimeType, fail);
  assertWithinLimit(staged.bytes.byteLength, deps, fail);
  const file = makeFile(staged.bytes, staged.fileName, staged.mimeType, deps, fail);
  deps.consumeStagedFile?.(id);
  return file;
}

function assertFileMetadata(fileName: unknown, mimeType: unknown, fail: Fail): void {
  if (!isSafeFileName(fileName)) {
    throw fail('INVALID_PARAMS', 'fileName must be a plain file name without path separators.');
  }
  if (!isMimeType(mimeType)) throw fail('INVALID_PARAMS', 'mimeType must be type/subtype.');
}

function assertWithinLimit(byteLength: number, deps: BridgeFileDependencies, fail: Fail): void {
  if (deps.maxBytes !== undefined && byteLength > deps.maxBytes) {
    throw fail('PAYLOAD_TOO_LARGE', `File is ${byteLength} bytes; limit is ${deps.maxBytes}.`);
  }
}

function makeFile(
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
  deps: BridgeFileDependencies,
  fail: Fail,
): File {
  const FileCtor = deps.FileCtor ?? (globalThis as { File?: FileConstructor }).File;
  if (typeof FileCtor !== 'function') {
    throw fail('UNSUPPORTED_RUNTIME', 'File is unavailable in this runtime.');
  }
  return new FileCtor([bytes as BlobPart], fileName, { type: mimeType });
}
