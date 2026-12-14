import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  bridgeErrorCode,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  type NativeWriteMode,
  type WriteOutcome,
} from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import type { ToolContext } from './types.js';

/** Request-frame headroom kept free below BRIDGE_MAX_PAYLOAD_SIZE (envelope, guards, ids). */
const FRAME_RESERVE_BYTES = 8192;
const DEFAULT_MAX_PAYLOAD = 1_048_576;
const UPLOAD_TIMEOUT_MS = 60_000;

const FORMAT_EXTENSIONS = {
  step: ['.step', '.stp'],
  stl: ['.stl'],
  obj: ['.obj'],
} as const;

const inputSchema = z
  .object({
    libraryUuid: z.string().trim().min(1).max(128).describe('UUID of the target 3D model library.'),
    filePath: z
      .string()
      .trim()
      .min(1)
      .max(260)
      .optional()
      .describe('Model file inside ARTIFACT_DIR, as a path relative to it. Local server only.'),
    contentBase64: z
      .string()
      .min(4)
      .max(14_000_000)
      .optional()
      .describe('Model bytes as standard base64. Use instead of filePath.'),
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\\/\0]+$/, 'fileName must not contain path separators')
      .describe('Model file name including extension; must match format.'),
    format: z.enum(['step', 'stl', 'obj']).describe('Model file format.'),
    unit: z
      .enum(['mm', 'cm', 'm', 'mil', 'inch'])
      .default('mm')
      .describe('Length unit the model geometry is authored in.'),
    expectedSha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .optional()
      .describe('SHA-256 of the model bytes; the upload is refused on mismatch.'),
    mode: nativeWriteModeSchema
      .default('preview')
      .describe('preview validates locally with no bridge call; apply uploads.'),
    confirmWrite: z.boolean().optional().describe('Must be true for mode=apply.'),
    writeMode: writeModeSchema.optional(),
  })
  .refine((v) => (v.filePath === undefined) !== (v.contentBase64 === undefined), {
    path: ['filePath'],
    message: 'Provide exactly one of filePath or contentBase64.',
  });

type Input = z.infer<typeof inputSchema>;

const sourceSchema = z.object({
  fileName: z.string(),
  format: z.string(),
  unit: z.string(),
  byteLength: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  requestBytes: z.number().int().nonnegative().optional(),
  requestLimitBytes: z.number().int().nonnegative(),
});

const outputSchema = z.object({
  success: z.boolean(),
  status: z.enum(['preview', 'applied', 'unverified', 'rejected', 'not_applied', 'unknown']),
  ...nativeWriteEnvelopeShape,
  errorCode: z.string().optional(),
  source: sourceSchema,
  models: z
    .array(z.object({ uuid: z.string(), name: z.unknown().optional(), libraryUuid: z.unknown() }))
    .optional(),
  hint: z.string().optional(),
});

type Output = z.infer<typeof outputSchema>;
type Source = z.infer<typeof sourceSchema>;

const replySchema = z.object({
  uuids: z.array(z.string().min(1)).min(1),
  items: z.array(z.object({ uuid: z.string(), name: z.unknown(), libraryUuid: z.unknown() })),
  missing: z.array(z.string()),
});

interface Refusal {
  code: string;
  message: string;
}
interface Prepared {
  bytes: Buffer;
  sha256: string;
}

function isRefusal(value: Prepared | Refusal): value is Refusal {
  return 'code' in value;
}

function payloadLimit(ctx: ToolContext): number {
  const configured = ctx.config.BRIDGE_MAX_PAYLOAD_SIZE;
  const max = typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_PAYLOAD;
  return Math.max(0, max - FRAME_RESERVE_BYTES);
}

function tooLarge(size: number, limit: number): Refusal {
  return {
    code: 'MODEL_TOO_LARGE',
    message:
      `The upload request would be about ${size} bytes but the bridge limit is ${limit} bytes ` +
      `(BRIDGE_MAX_PAYLOAD_SIZE minus an ${FRAME_RESERVE_BYTES}-byte reserve). Raise ` +
      'BRIDGE_MAX_PAYLOAD_SIZE (maximum 10485760) and restart the server, or use a smaller model.',
  };
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function extensionRefusal(name: string, format: Input['format']): Refusal | undefined {
  const extension = path.extname(name).toLowerCase();
  const allowed: readonly string[] = FORMAT_EXTENSIONS[format];
  return allowed.includes(extension)
    ? undefined
    : {
        code: 'FILE_EXTENSION_MISMATCH',
        message: `A ${format} model must have one of these extensions: ${allowed.join(', ')}.`,
      };
}

/** Open the canonical path once and read it only if it is a regular file within `maxBytes`. */
function readBounded(target: string, maxBytes: number): Buffer | Refusal {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Caller verifies the canonical path is inside ARTIFACT_DIR.
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile())
      return { code: 'FILE_UNAVAILABLE', message: 'Model must be a regular file.' };
    if (base64Length(before.size) > maxBytes) {
      return tooLarge(base64Length(before.size), maxBytes);
    }
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return { code: 'FILE_UNAVAILABLE', message: 'Model file changed while being read.' };
    }
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

function loadFile(ctx: ToolContext, input: Input, limit: number): Buffer | Refusal {
  if (ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    return {
      code: 'HOSTED_FILE_UNSUPPORTED',
      message: 'filePath reads a local file; with a remote relay supply contentBase64 instead.',
    };
  }
  const artifactDir = path.resolve(ctx.config.artifactDir);
  const target = path.resolve(artifactDir, input.filePath ?? '');
  const refusal = extensionRefusal(target, input.format);
  if (!isInside(artifactDir, target) || refusal) {
    return (
      refusal ?? { code: 'PATH_NOT_ALLOWED', message: 'filePath must stay inside ARTIFACT_DIR.' }
    );
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Configured local artifact directory.
    const root = fs.realpathSync(artifactDir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Lexically confined above; canonical result checked below.
    const resolved = fs.realpathSync(target);
    if (!isInside(root, resolved)) {
      return { code: 'PATH_NOT_ALLOWED', message: 'filePath resolves outside ARTIFACT_DIR.' };
    }
    return readBounded(resolved, limit);
  } catch {
    return { code: 'FILE_UNAVAILABLE', message: 'The model file could not be read.' };
  }
}

function decodeContent(content: string, limit: number): Buffer | Refusal {
  if (content.length > limit) return tooLarge(content.length, limit);
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== content) {
    return {
      code: 'INVALID_BASE64',
      message: 'contentBase64 is not canonical base64 or is empty.',
    };
  }
  return bytes;
}

function loadBytes(ctx: ToolContext, input: Input, limit: number): Buffer | Refusal {
  // fileName is the name the uploaded model keeps on both paths (the bridge receives it, not
  // filePath), so it is held to the same format rule before any file read or decode.
  const nameRefusal = extensionRefusal(input.fileName, input.format);
  if (nameRefusal) return nameRefusal;
  if (input.contentBase64 === undefined) return loadFile(ctx, input, limit);
  return decodeContent(input.contentBase64, limit);
}

function prepare(ctx: ToolContext, input: Input): Prepared | Refusal {
  const bytes = loadBytes(ctx, input, payloadLimit(ctx));
  if (!Buffer.isBuffer(bytes)) return bytes;
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (input.expectedSha256 !== undefined && input.expectedSha256.toLowerCase() !== sha256) {
    return {
      code: 'SHA256_MISMATCH',
      message: `Model SHA-256 is ${sha256}, not the expected value.`,
    };
  }
  return { bytes, sha256 };
}

function bridgeParams(input: Input, bytes: Buffer): Record<string, unknown> {
  return {
    libraryUuid: input.libraryUuid,
    fileName: input.fileName,
    format: input.format,
    unit: input.unit,
    byteLength: bytes.length,
    contentBase64: bytes.toString('base64'),
  };
}

function sourceOf(input: Input, limit: number, prepared?: Prepared, requestBytes?: number): Source {
  return {
    fileName: input.fileName,
    format: input.format,
    unit: input.unit,
    ...(prepared ? { byteLength: prepared.bytes.length, sha256: prepared.sha256 } : {}),
    ...(requestBytes !== undefined ? { requestBytes } : {}),
    requestLimitBytes: limit,
  };
}

function result(
  mode: NativeWriteMode,
  source: Source,
  fields: {
    success: boolean;
    status: Output['status'];
    writeOutcome: WriteOutcome;
    verified?: boolean;
    errorCode?: string;
    errors?: string[];
    models?: Output['models'];
    hint?: string;
    readBack?: unknown;
  },
): Output {
  const { success, status, errorCode, models, hint, ...envelope } = fields;
  return {
    success,
    status,
    ...nativeWriteEnvelope({ mode, ...envelope }),
    ...(errorCode ? { errorCode } : {}),
    source,
    ...(models ? { models } : {}),
    ...(hint ? { hint } : {}),
  };
}

function searchHint(input: Input): string {
  return (
    `Search library ${input.libraryUuid} for a model named ${input.fileName} ` +
    '(easyeda_library_get_item or easyeda_api_call LIB_3DModel.search) before any retry. ' +
    'No automatic retry was made.'
  );
}

const PRE_NATIVE_CODES = new Set(['INVALID_PARAMS', 'MODEL_SIZE_MISMATCH', 'MODEL_TOO_LARGE']);

function failureResult(input: Input, source: Source, error: unknown): Output {
  const code = bridgeErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const fail = (
    outcome: WriteOutcome,
    status: Output['status'],
    errorCode: string,
    hint?: string,
  ) =>
    result(input.mode, source, {
      success: false,
      status,
      writeOutcome: outcome,
      errorCode,
      errors: [message],
      ...(hint ? { hint } : {}),
    });
  if (isNativeUnavailable(error))
    return fail('not_attempted', 'rejected', 'NATIVE_API_UNAVAILABLE');
  if (isBridgeNotSent(error) || (code && PRE_NATIVE_CODES.has(code))) {
    return fail('not_attempted', 'rejected', code ?? 'BRIDGE_NOT_SENT');
  }
  if (code === 'NATIVE_CREATE_FAILED') return fail('not_applied', 'not_applied', code);
  const errorCode = isBridgeTimeout(error) ? 'BRIDGE_TIMEOUT' : (code ?? 'UPLOAD_OUTCOME_UNKNOWN');
  return fail('unknown', 'unknown', errorCode, searchHint(input));
}

function replyResult(input: Input, source: Source, raw: unknown): Output {
  const reply = replySchema.safeParse(raw);
  if (!reply.success) {
    return result(input.mode, source, {
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      errorCode: 'UPLOAD_REPLY_INVALID',
      errors: ['The extension reply did not match the upload contract.'],
      hint: searchHint(input),
    });
  }
  const { uuids, items, missing } = reply.data;
  const confirmed = missing.length === 0 && items.length === uuids.length;
  return result(input.mode, source, {
    success: confirmed,
    status: confirmed ? 'applied' : 'unverified',
    writeOutcome: confirmed ? 'applied' : 'unknown',
    verified: confirmed,
    models: items,
    readBack: reply.data,
    errors: confirmed ? [] : [`Read-back did not confirm model uuids: ${missing.join(', ')}`],
    ...(confirmed ? {} : { errorCode: 'READBACK_UNCONFIRMED', hint: searchHint(input) }),
  });
}

async function upload(ctx: ToolContext, raw: unknown): Promise<Output> {
  const input = inputSchema.parse(raw);
  const limit = payloadLimit(ctx);
  const prepared = prepare(ctx, input);
  if (isRefusal(prepared)) {
    return result(input.mode, sourceOf(input, limit), {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: prepared.code,
      errors: [prepared.message],
    });
  }
  const params = bridgeParams(input, prepared.bytes);
  const requestBytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
  const source = sourceOf(input, limit, prepared, requestBytes);
  if (requestBytes > limit) {
    const refusal = tooLarge(requestBytes, limit);
    return result(input.mode, source, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: refusal.code,
      errors: [refusal.message],
    });
  }
  if (input.mode === 'preview') {
    return result('preview', source, {
      success: true,
      status: 'preview',
      writeOutcome: 'not_attempted',
    });
  }
  try {
    const timeoutMs = Math.max(ctx.config.bridgeTimeoutMs, UPLOAD_TIMEOUT_MS);
    const reply = await ctx.bridge.call('library.upload3dModel', params, { timeoutMs });
    return replyResult(input, source, reply);
  } catch (error) {
    return failureResult(input, source, error);
  }
}

/** 3D model upload tools (easyeda_library_*), bridge library.upload3dModel. */
export function registerLibraryModel3dTools(registry: Pick<ToolRegistry, 'register'>): void {
  registry.register({
    name: 'easyeda_library_upload_3d_model',
    title: 'Upload a 3D model into a library',
    description:
      'Preview or upload a STEP, STL or OBJ model into a 3D model library from a file inside ' +
      'the artifact folder or base64 content. Apply needs confirmWrite, refuses oversized or ' +
      'hash-mismatched input, reads each created model back and never retries after a timeout.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'library',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema,
    outputSchema,
    handler: upload,
  });
}
