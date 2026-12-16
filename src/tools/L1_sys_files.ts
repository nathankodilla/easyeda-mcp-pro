import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  abortStagedFile,
  BridgeFileTransferError,
  decodeBinaryPayload,
  deliverFile,
  isFileRefusal,
  loadToolFile,
  safeFileName,
  STAGED_FILE_MAX_BYTES,
  transferBridgeFile,
  type BridgeFileTransfer,
  type FileRefusal,
  type LoadedToolFile,
} from './bridge-file-transfer.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  type NativeWriteMode,
  type WriteOutcome,
} from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import type { ToolContext, ToolDefinition } from './types.js';

const IMPORT_TIMEOUT_MS = 180_000;
const DRY_RUN_TIMEOUT_MS = 120_000;
const EXPORT_TIMEOUT_MS = 300_000;
const COMPARE_TIMEOUT_MS = 120_000;
const INLINE_MAX_BYTES = 1024 * 1024;
const COMPARE_ITEM_CAP = 500;
const READBACK_ITEM_CAP = 200;
const OCTET = 'application/octet-stream';

// ── Shared schemas ───────────────────────────────────────────────────────────

const uuid = z.string().trim().min(1).max(128);
const plainFileName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\\/\0]+$/, 'fileName must not contain path separators');

const fileSourceShape = {
  filePath: z
    .string()
    .trim()
    .min(1)
    .max(260)
    .optional()
    .describe('File inside ARTIFACT_DIR, as a path relative to it. Local server only.'),
  contentBase64: z
    .string()
    .min(4)
    .max(90_000_000)
    .optional()
    .describe('File bytes as canonical base64. Use instead of filePath.'),
  fileName: plainFileName
    .optional()
    .describe('File name with extension; required with contentBase64, defaults to the file name.'),
};

const applyModeShape = {
  dryRun: z
    .boolean()
    .default(false)
    .describe('Preview only: send the file and read its contents info without importing.'),
  mode: nativeWriteModeSchema
    .default('preview')
    .describe('preview validates (and optionally dry-runs) with no import; apply imports.'),
  confirmWrite: z.boolean().optional().describe('Must be true for mode=apply.'),
  writeMode: writeModeSchema.optional(),
};

type FileSource = { filePath?: string; contentBase64?: string; fileName?: string };

function exactlyOneSource(value: FileSource): boolean {
  return (value.filePath === undefined) !== (value.contentBase64 === undefined);
}

const sourceRefinement = {
  path: ['filePath'],
  message: 'Provide exactly one of filePath or contentBase64 (with fileName).',
};

function validSource(value: FileSource): boolean {
  return (
    exactlyOneSource(value) && (value.contentBase64 === undefined || value.fileName !== undefined)
  );
}

const sourceOutput = z.object({
  fileName: z.string(),
  byteLength: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  transfer: z
    .object({
      mode: z.enum(['inline', 'staged']),
      chunks: z.number().int().positive(),
      integrity: z.enum(['sha256', 'length-only']).optional(),
    })
    .optional(),
});

const importStatus = z.enum([
  'preview',
  'applied',
  'unverified',
  'not_applied',
  'unknown',
  'rejected',
]);

const importOutputShape = {
  success: z.boolean(),
  status: importStatus,
  ...nativeWriteEnvelopeShape,
  errorCode: z.string().optional(),
  source: sourceOutput,
  dryRunInfo: z.unknown().optional(),
  warnings: z.array(z.string()),
  hint: z.string().optional(),
};

type Source = z.infer<typeof sourceOutput>;
type Status = z.infer<typeof importStatus>;

interface Fields {
  success: boolean;
  status: Status;
  writeOutcome: WriteOutcome;
  verified?: boolean;
  errorCode?: string;
  errors?: string[];
  readBack?: unknown;
  hint?: string;
  dryRunInfo?: unknown;
  warnings?: string[];
}

function envelope(mode: NativeWriteMode, source: Source, fields: Fields) {
  const { success, status, errorCode, hint, dryRunInfo, warnings, ...rest } = fields;
  return {
    success,
    status,
    ...nativeWriteEnvelope({ mode, ...rest }),
    ...(errorCode ? { errorCode } : {}),
    source,
    ...(dryRunInfo !== undefined ? { dryRunInfo } : {}),
    warnings: warnings ?? [],
    ...(hint ? { hint } : {}),
  };
}

function sourceOf(name: string, loaded?: LoadedToolFile, transfer?: BridgeFileTransfer): Source {
  return {
    fileName: loaded?.fileName ?? name,
    ...(loaded ? { byteLength: loaded.bytes.length, sha256: loaded.sha256 } : {}),
    ...(transfer
      ? {
          transfer: {
            mode: transfer.mode,
            chunks: transfer.chunks,
            ...(transfer.integrity ? { integrity: transfer.integrity } : {}),
          },
        }
      : {}),
  };
}

function rejected(mode: NativeWriteMode, source: Source, refusal: FileRefusal) {
  return envelope(mode, source, {
    success: false,
    status: 'rejected',
    writeOutcome: 'not_attempted',
    errorCode: refusal.code,
    errors: [refusal.message],
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PRE_NATIVE_CODES = new Set([
  'INVALID_PARAMS',
  'STAGED_FILE_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'CONVERSION_FAILED',
]);

/** Outcome of a single import RPC that threw. */
function importErrorOutcome(error: unknown): { outcome: WriteOutcome; code: string } {
  const code = bridgeErrorCode(error);
  if (isNativeUnavailable(error))
    return { outcome: 'not_attempted', code: 'NATIVE_API_UNAVAILABLE' };
  if (isBridgeNotSent(error) || (code && PRE_NATIVE_CODES.has(code))) {
    return { outcome: 'not_attempted', code: code ?? 'BRIDGE_NOT_SENT' };
  }
  return {
    outcome: 'unknown',
    code: isBridgeTimeout(error) ? 'BRIDGE_TIMEOUT' : (code ?? 'IMPORT_OUTCOME_UNKNOWN'),
  };
}

interface Prepared {
  loaded: LoadedToolFile;
  transfer: BridgeFileTransfer;
  source: Source;
}

/** Load and transfer the input file; a refusal means nothing reached the extension. */
async function prepareFile(
  ctx: ToolContext,
  input: FileSource,
  extensions?: readonly string[],
): Promise<Prepared | { refusal: FileRefusal; source: Source }> {
  const name = input.fileName ?? input.filePath ?? 'file';
  const loaded = loadToolFile(ctx, input, { maxBytes: STAGED_FILE_MAX_BYTES, extensions });
  if (isFileRefusal(loaded)) return { refusal: loaded, source: sourceOf(name) };
  try {
    const transfer = await transferBridgeFile(ctx, loaded.bytes, loaded.fileName, OCTET);
    return { loaded, transfer, source: sourceOf(name, loaded, transfer) };
  } catch (error) {
    const code = error instanceof BridgeFileTransferError ? error.code : 'STAGING_FAILED';
    return { refusal: { code, message: messageOf(error) }, source: sourceOf(name, loaded) };
  }
}

/** Preview without dryRun: local validation only, no bridge call at all. */
function localPreview(ctx: ToolContext, input: FileSource, extensions?: readonly string[]) {
  const name = input.fileName ?? input.filePath ?? 'file';
  const loaded = loadToolFile(ctx, input, { maxBytes: STAGED_FILE_MAX_BYTES, extensions });
  if (isFileRefusal(loaded)) return rejected('preview', sourceOf(name), loaded);
  return envelope('preview', sourceOf(name, loaded), {
    success: true,
    status: 'preview',
    writeOutcome: 'not_attempted',
  });
}

async function dryRun(
  ctx: ToolContext,
  prepared: Prepared,
  method: string,
  params: Record<string, unknown>,
) {
  try {
    const reply = (await ctx.bridge.call(
      method,
      { ...params, file: prepared.transfer.ref },
      { timeoutMs: DRY_RUN_TIMEOUT_MS },
    )) as Record<string, unknown> | null;
    return envelope('preview', prepared.source, {
      success: true,
      status: 'preview',
      writeOutcome: 'not_attempted',
      dryRunInfo: reply ?? null,
    });
  } catch (error) {
    await abortStagedFile(ctx, prepared.transfer.ref);
    return envelope('preview', prepared.source, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: bridgeErrorCode(error) ?? 'DRY_RUN_FAILED',
      errors: [messageOf(error)],
    });
  }
}

async function importFailure(ctx: ToolContext, prepared: Prepared, error: unknown, hint: string) {
  const { outcome, code } = importErrorOutcome(error);
  if (outcome === 'not_attempted') await abortStagedFile(ctx, prepared.transfer.ref);
  return envelope('apply', prepared.source, {
    success: false,
    status: outcome === 'not_attempted' ? 'rejected' : 'unknown',
    writeOutcome: outcome,
    errorCode: code,
    errors: [messageOf(error)],
    ...(outcome === 'unknown' ? { hint } : {}),
  });
}

function timeoutMs(ctx: ToolContext, ms: number): number {
  return Math.max(ctx.config.bridgeTimeoutMs, ms);
}

// ── easyeda_project_import ───────────────────────────────────────────────────

const PROJECT_FILE_TYPES = [
  'JLCEDA',
  'JLCEDA Pro',
  'EasyEDA',
  'EasyEDA Pro',
  'Allegro',
  'OrCAD',
  'EAGLE',
  'KiCad',
  'PADS',
  'LTspice',
  'Altium Designer',
  'Protel',
] as const;

const ALTIUM_TYPES: readonly string[] = ['Altium Designer', 'Protel'];

const LIBRARY_OVERWRITE_REFUSAL =
  'easyeda_project_import cannot overwrite existing libraries ' +
  '(updateExistingLibrariesWithTheSameName must be false or omitted). Use ' +
  'easyeda_library_import to overwrite same-name library items.';

const projectImportInput = z
  .object({
    ...fileSourceShape,
    fileType: z.enum(PROJECT_FILE_TYPES).optional().describe('Source format of the project file.'),
    saveTo: z
      .discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('new_project'),
            teamUuid: uuid.describe('Owner team UUID of the new project.'),
            folderUuid: uuid.optional(),
            name: z.string().trim().min(1).max(128).optional(),
            friendlyName: z.string().trim().min(1).max(128).optional(),
            description: z.string().max(1024).optional(),
            collaborationMode: z.enum(['free', 'strict']).optional(),
          })
          .strict(),
        z.object({ kind: z.literal('existing_project'), projectUuid: uuid }).strict(),
      ])
      .optional()
      .describe('Import into a new project or into an existing project (by UUID).'),
    props: z
      .object({
        importOption: z
          .enum(['ImportDocument', 'ExtractLibraries', 'ImportDocumentExtractLibraries'])
          .optional(),
        viaSolderMaskExpansion: z.enum(['cover', 'custom']).optional(),
        boardOutlineSource: z.enum(['keepout', 'mechanical']).optional(),
        schematicObjectStyle: z.enum(['system', 'custom']).optional(),
        associateFootprint: z.boolean().optional(),
        associate3DModel: z.boolean().optional(),
        importFootprintNotesLayer: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe('Native import options (ISYS_FileManagerImportProjectOptions values).'),
    librariesImport: z
      .object({
        ownerTeamUuid: uuid,
        deviceClassification: z.array(z.string().max(128)).max(8).optional(),
        symbolClassification: z.array(z.string().max(128)).max(8).optional(),
        footprintClassification: z.array(z.string().max(128)).max(8).optional(),
        createDeviceForSingleSymbol: z.boolean().optional(),
        // codex-r3 #8: overwriting same-name team libraries is a library mutation this
        // project-scoped, non-destructive tool is not authorized for; only false is accepted.
        updateExistingLibrariesWithTheSameName: z
          .literal(false, { error: LIBRARY_OVERWRITE_REFUSAL })
          .optional()
          .describe(
            'Only false is accepted. To overwrite same-name library items, import the ' +
              'library with easyeda_library_import (library scope, destructive).',
          ),
      })
      .strict()
      .optional()
      .describe(
        'Library extraction settings; extracted library items are not read back or verified. ' +
          'Known gap: tool scopes are checked per tool, not per call, so extracting new items ' +
          'into a team library needs only project write scope. Prefer easyeda_library_import ' +
          '(library scope) for .elibz/.elibz2, Altium or T/DISA library files.',
      ),
    ...applyModeShape,
  })
  .refine(validSource, sourceRefinement);

type ProjectImportInput = z.infer<typeof projectImportInput>;

const projectOutput = z.object({
  ...importOutputShape,
  project: z
    .object({
      uuid: z.string(),
      friendlyName: z.unknown().optional(),
      teamUuid: z.unknown().optional(),
      folderUuid: z.unknown().optional(),
    })
    .optional(),
});

const briefProject = z.object({ uuid: z.string().min(1) }).passthrough();

function nativeSaveTo(saveTo: ProjectImportInput['saveTo']): Record<string, unknown> | undefined {
  if (!saveTo) return undefined;
  if (saveTo.kind === 'existing_project') {
    return { operation: 'Existing Project', existingProjectUuid: saveTo.projectUuid };
  }
  const mode = saveTo.collaborationMode;
  return {
    operation: 'New Project',
    newProjectOwnerTeamUuid: saveTo.teamUuid,
    newProjectOwnerFolderUuid: saveTo.folderUuid,
    newProjectName: saveTo.name,
    newProjectFriendlyName: saveTo.friendlyName,
    newProjectDescription: saveTo.description,
    // EDMT_ProjectCollaborationMode: STRICT = 3, FREE = 1.
    newProjectCollaborationMode: mode === undefined ? undefined : mode === 'strict' ? 3 : 1,
  };
}

const EXTRACTING_OPTIONS: readonly string[] = [
  'ExtractLibraries',
  'ImportDocumentExtractLibraries',
];

/**
 * True when the import may also write library items (codex-r3 #8). The project read-back does
 * not cover them, so such an import is never reported as verified.
 */
function requestsLibraryExtraction(input: ProjectImportInput): boolean {
  return (
    input.librariesImport !== undefined ||
    EXTRACTING_OPTIONS.includes(input.props?.importOption ?? '')
  );
}

function projectWarnings(input: ProjectImportInput): string[] {
  const warnings: string[] = [];
  const altiumOnly = input.props?.viaSolderMaskExpansion ?? input.props?.boardOutlineSource;
  if (altiumOnly !== undefined && !ALTIUM_TYPES.includes(input.fileType ?? '')) {
    warnings.push(
      'viaSolderMaskExpansion/boardOutlineSource only apply to Altium Designer or Protel.',
    );
  }
  if (requestsLibraryExtraction(input)) {
    warnings.push(
      'Library extraction was requested; extracted library items are not read back, so only ' +
        'the imported project was confirmed and the import is not reported as verified.',
    );
  }
  return warnings;
}

const PROJECT_HINT =
  'Run easyeda_project_list and look for the imported project before any retry. ' +
  'No automatic retry was made.';

/** The returned project was read back and is the requested target. */
function projectConfirmed(
  input: ProjectImportInput,
  project: ReturnType<typeof briefProject.safeParse>,
  rawReadBack: unknown,
): boolean {
  const readBack = briefProject.safeParse(rawReadBack);
  const expected =
    input.saveTo?.kind === 'existing_project' ? input.saveTo.projectUuid : project.data?.uuid;
  return (
    project.success &&
    readBack.success &&
    readBack.data.uuid === project.data.uuid &&
    project.data.uuid === expected
  );
}

function projectReply(input: ProjectImportInput, prepared: Prepared, raw: unknown) {
  const reply = (raw ?? {}) as { project?: unknown; readBack?: unknown };
  const warnings = projectWarnings(input);
  const base = { readBack: reply.readBack ?? null, warnings };
  if (reply.project === null || reply.project === undefined) {
    // The native API documents undefined as a failed import, but the project list was not read
    // before/after, so a partial import cannot be ruled out: unknown, never not_applied.
    return envelope('apply', prepared.source, {
      ...base,
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      errorCode: 'IMPORT_RETURNED_UNDEFINED',
      errors: [
        'importProjectByProjectFile returned undefined (documented as a failed import); the ' +
          'project list was not re-read, so a partial import is not ruled out.',
      ],
      hint: PROJECT_HINT,
    });
  }
  const project = briefProject.safeParse(reply.project);
  const confirmed = projectConfirmed(input, project, reply.readBack);
  return {
    ...envelope('apply', prepared.source, {
      ...base,
      success: confirmed,
      status: confirmed ? 'applied' : 'unverified',
      writeOutcome: confirmed ? 'applied' : 'unknown',
      // Verification covers only what was read back: the project, never extracted libraries.
      verified: confirmed && !requestsLibraryExtraction(input),
      ...(confirmed
        ? {}
        : {
            errorCode: 'READBACK_UNCONFIRMED',
            errors: ['DMT_Project.getProjectInfo did not confirm the imported project.'],
            hint: PROJECT_HINT,
          }),
    }),
    ...(project.success ? { project: project.data } : {}),
  };
}

async function importProject(ctx: ToolContext, raw: unknown) {
  const input = projectImportInput.parse(raw);
  if (input.mode === 'preview' && !input.dryRun) return localPreview(ctx, input);
  const prepared = await prepareFile(ctx, input);
  if ('refusal' in prepared) return rejected(input.mode, prepared.source, prepared.refusal);
  if (input.mode === 'preview') return dryRun(ctx, prepared, 'sys.importProject', { dryRun: true });
  const params = {
    file: prepared.transfer.ref,
    fileType: input.fileType,
    props: input.props,
    saveTo: nativeSaveTo(input.saveTo),
    librariesImport: input.librariesImport,
  };
  try {
    const reply = await ctx.bridge.call('sys.importProject', params, {
      timeoutMs: timeoutMs(ctx, IMPORT_TIMEOUT_MS),
    });
    return projectReply(input, prepared, reply);
  } catch (error) {
    return importFailure(ctx, prepared, error, PROJECT_HINT);
  }
}

// ── easyeda_library_import ───────────────────────────────────────────────────

const libraryImportInput = z
  .object({
    ...fileSourceShape,
    libraryUuid: uuid.optional().describe('Target personal or team library UUID.'),
    projectUuid: uuid.optional().describe('Target project; imports into its project library.'),
    convertFrom: z
      .enum(['altium', 'disa'])
      .optional()
      .describe('Convert an Altium Designer or T/DISA 4001 library to EasyEDA first.'),
    ...applyModeShape,
  })
  .refine(validSource, sourceRefinement)
  .refine((v) => (v.libraryUuid === undefined) !== (v.projectUuid === undefined), {
    path: ['libraryUuid'],
    message: 'Provide exactly one of libraryUuid or projectUuid.',
  });

type LibraryImportInput = z.infer<typeof libraryImportInput>;

/** ILIB_LibraryInfo (d.ts 7100): both fields are declared, so both are required. */
const libraryItem = z.object({ uuid: z.string().min(1), name: z.string() });
const LIBRARY_KINDS = {
  devices: 'LIB_Device',
  symbols: 'LIB_Symbol',
  footprints: 'LIB_Footprint',
  models3D: 'LIB_3DModel',
  cbbs: 'LIB_Cbb',
  panelLibraries: 'LIB_PanelLibrary',
} as const;
type LibraryKind = keyof typeof LIBRARY_KINDS;

/**
 * ILIB_LibraryFileImportResult (d.ts 55608-55636). Every field is declared as required: a reply
 * missing `mode` or any item array gives no evidence about overwritten or omitted items, so it
 * fails this schema and the outcome is unknown rather than defaulted to "nothing of that kind".
 */
const importResultSchema = z.object({
  libraryUuid: z.string().min(1),
  libraryName: z.string(),
  mode: z.enum(['create', 'overwrite']),
  devices: z.array(libraryItem),
  symbols: z.array(libraryItem),
  footprints: z.array(libraryItem),
  models3D: z.array(libraryItem),
  cbbs: z.array(libraryItem),
  panelLibraries: z.array(libraryItem),
});
type ImportResult = z.infer<typeof importResultSchema>;

const libraryOutput = z.object({
  ...importOutputShape,
  library: z
    .object({
      libraryUuid: z.string(),
      libraryName: z.unknown().optional(),
      mode: z.unknown().optional(),
      counts: z.record(z.string(), z.number().int().nonnegative()),
      unresolved: z.array(z.object({ kind: z.string(), uuid: z.string() })),
    })
    .optional(),
});

const LIBRARY_HINT =
  'Search the target library (easyeda_library_list_libraries / easyeda_api_call LIB_*.search) ' +
  'for the imported items before any retry. No automatic retry was made.';

/**
 * The getter must return the item itself, owned by the import's library: every ILIB_*Item
 * declares libraryUuid, so a missing or different one is a conflicting ownership claim.
 */
type ResolveResult = 'resolved' | 'unresolved' | 'timeout';

async function resolves(
  ctx: ToolContext,
  kind: LibraryKind,
  id: string,
  lib: string,
): Promise<ResolveResult> {
  try {
    const item = await callNative(ctx, `${LIBRARY_KINDS[kind]}.get`, [id, lib], { maxDepth: 2 });
    if (typeof item !== 'object' || item === null) return 'unresolved';
    const record = item as { uuid?: unknown; libraryUuid?: unknown };
    return record.uuid === id && record.libraryUuid === lib ? 'resolved' : 'unresolved';
  } catch (error) {
    // A timeout stays typed: it stops every later read instead of reading as "missing".
    return isBridgeTimeout(error) ? 'timeout' : 'unresolved';
  }
}

interface ItemReadBack {
  counts: Record<string, number>;
  unresolved: Array<{ kind: string; uuid: string }>;
  checked: number;
  /** A LIB_*.get timed out; no later item was read. */
  timedOut: boolean;
  /** The native result names the same item uuid twice within a kind. */
  duplicated: boolean;
}

function importedItems(result: ImportResult) {
  return (Object.keys(LIBRARY_KINDS) as LibraryKind[]).flatMap((kind) =>
    result[kind].map((item) => ({ kind, uuid: item.uuid })),
  );
}

function hasDuplicateItems(result: ImportResult): boolean {
  return (Object.keys(LIBRARY_KINDS) as LibraryKind[]).some(
    (kind) => new Set(result[kind].map((item) => item.uuid)).size !== result[kind].length,
  );
}

/** Every imported item must resolve via LIB_*.get; unreadable is never proof of import. */
async function readBackItems(ctx: ToolContext, result: ImportResult): Promise<ItemReadBack> {
  const counts: Record<string, number> = Object.fromEntries(
    (Object.keys(LIBRARY_KINDS) as LibraryKind[]).map((kind) => [kind, result[kind].length]),
  );
  const items = importedItems(result);
  const unresolved: Array<{ kind: string; uuid: string }> = [];
  let timedOut = false;
  for (const [index, item] of items.entries()) {
    const status =
      timedOut || index >= READBACK_ITEM_CAP
        ? 'unresolved'
        : await resolves(ctx, item.kind, item.uuid, result.libraryUuid);
    if (status === 'timeout') timedOut = true;
    if (status !== 'resolved') unresolved.push(item);
  }
  return {
    counts,
    unresolved,
    checked: items.length,
    timedOut,
    duplicated: hasDuplicateItems(result),
  };
}

/** Why the read-back does not confirm the import, if so. */
function libraryFailure(
  input: LibraryImportInput,
  result: ImportResult,
  readBack: ItemReadBack,
): string | undefined {
  if (input.libraryUuid !== undefined && input.libraryUuid !== result.libraryUuid) {
    return 'Import landed in a different library.';
  }
  if (readBack.duplicated) return 'The native import result lists a duplicated item uuid.';
  if (readBack.timedOut) {
    return 'BRIDGE_TIMEOUT: a LIB_*.get read-back timed out; later items were not read and the import is unconfirmed.';
  }
  if (readBack.unresolved.length > 0) return 'Some imported items did not resolve via LIB_*.get.';
  return unverifiableReason(result, readBack.checked);
}

/**
 * Why a native import result cannot be fully verified, if so. ILIB_LibraryFileImportResult lists
 * only NEW items: with mode 'overwrite' the overwritten items are invisible, and an empty result
 * proves nothing was read back (e.g. every item collided and was overwritten).
 */
function unverifiableReason(result: ImportResult, checked: number): string | undefined {
  if (result.mode === 'overwrite') {
    return 'The import overwrote existing items, which the native result does not list; they were not verified.';
  }
  if (checked === 0) return 'The native result lists no new items, so nothing could be read back.';
  return undefined;
}

function libraryWarnings(result: ImportResult, checked: number): string[] {
  const warnings: string[] = [];
  if (result.mode === 'overwrite') {
    warnings.push('Overwritten items are not listed by the native result and were not verified.');
  }
  if (checked === 0) warnings.push('The native result lists no new items.');
  if (checked > READBACK_ITEM_CAP) {
    warnings.push(`Only the first ${READBACK_ITEM_CAP} items were read back.`);
  }
  return warnings;
}

async function libraryReply(
  ctx: ToolContext,
  input: LibraryImportInput,
  prepared: Prepared,
  raw: unknown,
) {
  const reply = (raw ?? {}) as { result?: unknown };
  if (reply.result === null || reply.result === undefined) {
    // Documented as a failed import, but the target library was not re-read: unknown.
    return envelope('apply', prepared.source, {
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      errorCode: 'IMPORT_RETURNED_UNDEFINED',
      errors: [
        'The native library import returned undefined (documented as a failed import); the ' +
          'library was not re-read, so a partial import is not ruled out.',
      ],
      hint: LIBRARY_HINT,
    });
  }
  const parsed = importResultSchema.safeParse(reply.result);
  if (!parsed.success) {
    return envelope('apply', prepared.source, {
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      errorCode: 'IMPORT_REPLY_INVALID',
      errors: ['The native import result did not match ILIB_LibraryFileImportResult.'],
      readBack: reply.result,
      hint: LIBRARY_HINT,
    });
  }
  const result = parsed.data;
  const readBack = await readBackItems(ctx, result);
  const { counts, unresolved, checked } = readBack;
  const failure = libraryFailure(input, result, readBack);
  const confirmed = failure === undefined;
  return {
    ...envelope('apply', prepared.source, {
      success: confirmed,
      status: confirmed ? 'applied' : 'unverified',
      writeOutcome: confirmed ? 'applied' : 'unknown',
      verified: confirmed,
      warnings: libraryWarnings(result, checked),
      ...(confirmed
        ? {}
        : { errorCode: 'READBACK_UNCONFIRMED', errors: [failure], hint: LIBRARY_HINT }),
    }),
    library: {
      libraryUuid: result.libraryUuid,
      libraryName: result.libraryName,
      mode: result.mode,
      counts,
      unresolved,
    },
  };
}

const ELIBZ = ['.elibz', '.elibz2'];

function libraryTarget(input: LibraryImportInput): Record<string, string> {
  return input.libraryUuid
    ? { libraryUuid: input.libraryUuid }
    : { projectUuid: input.projectUuid ?? '' };
}

async function importLibrary(ctx: ToolContext, raw: unknown) {
  const input = libraryImportInput.parse(raw);
  const extensions = input.convertFrom ? undefined : ELIBZ;
  if (input.mode === 'preview' && !input.dryRun) return localPreview(ctx, input, extensions);
  const prepared = await prepareFile(ctx, input, extensions);
  if ('refusal' in prepared) return rejected(input.mode, prepared.source, prepared.refusal);
  if (input.mode === 'preview') {
    return input.convertFrom
      ? dryRun(ctx, prepared, 'sys.convertLibrary', { from: input.convertFrom })
      : dryRun(ctx, prepared, 'sys.importLibrary', { ...libraryTarget(input), dryRun: true });
  }
  const params = {
    file: prepared.transfer.ref,
    ...libraryTarget(input),
    ...(input.convertFrom ? { convertFrom: input.convertFrom } : {}),
  };
  try {
    const reply = await ctx.bridge.call('sys.importLibrary', params, {
      timeoutMs: timeoutMs(ctx, IMPORT_TIMEOUT_MS),
    });
    return await libraryReply(ctx, input, prepared, reply);
  } catch (error) {
    return importFailure(ctx, prepared, error, LIBRARY_HINT);
  }
}

// ── easyeda_export_source_file ───────────────────────────────────────────────

const EXPORT_KINDS = [
  'project',
  'document',
  'schematic',
  'project_by_uuid',
  'device',
  'symbol',
  'footprint',
  'cbb',
  'panel_library',
] as const;
type ExportKind = (typeof EXPORT_KINDS)[number];
const LIBRARY_EXPORTS: readonly ExportKind[] = ['device', 'symbol', 'footprint', 'panel_library'];
const FOCUSED_EXPORTS: readonly ExportKind[] = ['project', 'document', 'schematic'];

const exportInput = z
  .object({
    kind: z
      .enum(EXPORT_KINDS)
      .describe('What to export; project/document/schematic use the focused one.'),
    uuid: uuid.optional().describe('Project, item or CBB UUID (kind dependent).'),
    uuids: z.array(uuid).min(1).max(100).optional().describe('Several library items of one kind.'),
    libraryUuid: uuid.optional().describe('Library of the item; omitted means the system library.'),
    fileName: plainFileName.optional(),
    fileType: z.enum(['epro', 'epro2', 'elibz', 'elibz2']).optional(),
    templateSchematicUuid: uuid.optional().describe('cbb only.'),
    templatePcbUuid: uuid.optional().describe('cbb only.'),
    delivery: z
      .enum(['file', 'inline'])
      .optional()
      .describe('file writes inside ARTIFACT_DIR (local default); inline returns base64 (≤1 MiB).'),
    filePath: z
      .string()
      .trim()
      .min(1)
      .max(260)
      .optional()
      .describe(
        'File delivery only: new destination inside ARTIFACT_DIR; an existing file is refused (FILE_EXISTS). Omitted: a free name is chosen.',
      ),
  })
  .strict();
type ExportInput = z.infer<typeof exportInput>;

const exportOutput = z.object({
  kind: z.string(),
  exported: z.boolean(),
  delivery: z.enum(['file', 'inline']).optional(),
  file_path: z.string().optional(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
  content_base64: z.string().optional(),
  byte_length: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  error: z.string().optional(),
  error_code: z.string().optional(),
});

const EXPORT_RULES: Array<[(i: ExportInput) => boolean, string]> = [
  [(i) => i.uuid !== undefined && i.uuids !== undefined, 'Use uuid or uuids, not both.'],
  [
    (i) => FOCUSED_EXPORTS.includes(i.kind) && (i.uuid ?? i.uuids ?? i.libraryUuid) !== undefined,
    'This kind exports the focused item and takes no uuid.',
  ],
  [
    (i) => (i.kind === 'project_by_uuid' || i.kind === 'cbb') && i.uuid === undefined,
    'uuid is required.',
  ],
  [
    (i) => LIBRARY_EXPORTS.includes(i.kind) && (i.uuid ?? i.uuids) === undefined,
    'uuid or uuids is required.',
  ],
  [
    (i) => !LIBRARY_EXPORTS.includes(i.kind) && i.uuids !== undefined,
    'uuids only applies to library item kinds.',
  ],
  [
    (i) => i.kind !== 'cbb' && (i.templateSchematicUuid ?? i.templatePcbUuid) !== undefined,
    'Templates only apply to cbb.',
  ],
  [
    (i) =>
      i.fileType !== undefined &&
      LIBRARY_EXPORTS.includes(i.kind) !== i.fileType.startsWith('elibz'),
    'fileType does not match the kind.',
  ],
  [
    (i) => i.delivery === 'inline' && i.filePath !== undefined,
    'Inline delivery does not accept filePath.',
  ],
];

function exportRuleError(input: ExportInput): string | undefined {
  return EXPORT_RULES.find(([broken]) => broken(input))?.[1];
}

function exportFailure(kind: string, error: string, code?: string) {
  return { kind, exported: false, error, ...(code ? { error_code: code } : {}) };
}

function defaultExportName(input: ExportInput): string {
  const ext = input.fileType ?? (LIBRARY_EXPORTS.includes(input.kind) ? 'elibz' : 'epro');
  const base = input.fileName ?? `${input.kind}${input.uuid ? `-${input.uuid.slice(0, 32)}` : ''}`;
  return `${base.replace(/[^\w.-]/g, '_')}.${ext}`;
}

async function exportSourceFile(ctx: ToolContext, raw: unknown) {
  const input = exportInput.parse(raw);
  const ruleError = exportRuleError(input);
  if (ruleError) return exportFailure(input.kind, ruleError, 'INVALID_PARAMS');
  const hosted = ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay';
  const delivery = input.delivery ?? (hosted ? 'inline' : 'file');
  if (delivery === 'file' && hosted) {
    return exportFailure(
      input.kind,
      'Hosted servers can only deliver inline.',
      'HOSTED_FILE_UNSUPPORTED',
    );
  }
  const { delivery: _d, filePath, ...params } = input;
  try {
    const result = await ctx.bridge.call('sys.exportFile', params, {
      timeoutMs: timeoutMs(ctx, EXPORT_TIMEOUT_MS),
    });
    const decoded = decodeBinaryPayload(result);
    if (isFileRefusal(decoded)) return exportFailure(input.kind, decoded.message, decoded.code);
    const fileName = safeFileName(decoded.payload.fileName, defaultExportName(input));
    const mimeType = decoded.payload.mimeType ?? OCTET;
    const delivered = deliverFile(
      ctx,
      { bytes: decoded.bytes, fileName, mimeType },
      { delivery, filePath, inlineMaxBytes: INLINE_MAX_BYTES },
    );
    if (isFileRefusal(delivered))
      return exportFailure(input.kind, delivered.message, delivered.code);
    return { kind: input.kind, exported: true, ...delivered };
  } catch (error) {
    return exportFailure(input.kind, messageOf(error), bridgeErrorCode(error));
  }
}

// ── easyeda_compare_designs ──────────────────────────────────────────────────

const compareSource = z.union([uuid, z.object({ projectUuid: uuid, documentUuid: uuid }).strict()]);

const compareInput = z
  .object({
    kind: z.enum(['netlist', 'schematic', 'pcb']),
    first: compareSource.describe(
      'Document UUID in the current project, or another project source.',
    ),
    second: compareSource,
    pcbOptions: z
      .object({
        unit: z.enum(['mil', 'mm', 'inch', 'cm']).default('mil'),
        deviation: z.number().finite().nonnegative().optional(),
        comparisonSize: z.number().finite().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .refine(
    (v) => v.kind !== 'schematic' || (typeof v.first === 'string' && typeof v.second === 'string'),
    {
      path: ['first'],
      message: 'Schematic comparison takes two schematic UUIDs.',
    },
  )
  .refine((v) => v.kind === 'pcb' || v.pcbOptions === undefined, {
    path: ['pcbOptions'],
    message: 'pcbOptions only applies to kind=pcb.',
  });
type CompareInput = z.infer<typeof compareInput>;

const diffItem = z.object({
  type: z.string(),
  object: z.string(),
  netlist1Name: z.array(z.string()),
  netlist2Name: z.array(z.string()),
});

const compareOutput = z.object({
  kind: z.string(),
  total: z.number().int().nonnegative().optional(),
  truncated: z.boolean(),
  identical: z.boolean().optional(),
  documentsVerified: z.boolean().optional(),
  note: z.string().optional(),
  differences: z.array(diffItem).optional(),
  data: z.unknown().optional(),
  evidence: z.object({ contract: z.string(), liveVerified: z.literal(false) }),
});

function nativeCompareSource(kind: CompareInput['kind'], value: CompareInput['first']): unknown {
  if (typeof value === 'string') return value;
  return kind === 'pcb'
    ? { projectUuid: value.projectUuid, pcbUuid: value.documentUuid }
    : { projectUuid: value.projectUuid, documentUuid: value.documentUuid };
}

const netlistReply = z.object({
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
  differences: z.array(diffItem),
});
const responseReply = z.object({ truncated: z.boolean(), data: z.unknown() });

function compareError(code: string, message: string): Error {
  return Object.assign(
    new Error(`${code}: ${message} A failed comparison is not proof of identical designs.`),
    { code },
  );
}

function compareResult(kind: CompareInput['kind'], raw: unknown) {
  const evidence = { contract: 'pro-api-types@0.4.33', liveVerified: false as const };
  if (kind === 'netlist') {
    const reply = netlistReply.safeParse(raw);
    if (!reply.success)
      throw compareError('COMPARE_REPLY_INVALID', 'Unexpected netlist comparison reply.');
    const differences = reply.data.differences.slice(0, COMPARE_ITEM_CAP);
    const truncated = reply.data.truncated || reply.data.differences.length > COMPARE_ITEM_CAP;
    // Differences prove non-identical; an empty diff alone does not prove identical (see
    // withNetlistIdentity, which checks that both documents exist first).
    return {
      kind,
      total: reply.data.total,
      truncated,
      ...(reply.data.total > 0 ? { identical: false } : {}),
      differences,
      evidence,
    };
  }
  const reply = responseReply.safeParse(raw);
  if (!reply.success || reply.data.data === undefined || reply.data.data === null) {
    throw compareError('COMPARE_REPLY_INVALID', 'The comparison returned no data.');
  }
  return { kind, truncated: reply.data.truncated, data: reply.data.data, evidence };
}

/**
 * 'verified' only when the compared schematic/PCB document is read back by UUID (and project).
 * A timeout stays typed and stops every later read; it is never "try the other kind".
 */
async function compareDocumentExists(
  ctx: ToolContext,
  source: CompareInput['first'],
): Promise<'verified' | 'unverified' | 'timeout'> {
  const uuid = typeof source === 'string' ? source : source.documentUuid;
  const project = typeof source === 'string' ? undefined : source.projectUuid;
  for (const path of ['DMT_Pcb.getPcbInfo', 'DMT_Schematic.getSchematicInfo']) {
    try {
      const info = (await callNative(ctx, path, [uuid], { maxDepth: 2 })) as {
        uuid?: unknown;
        parentProjectUuid?: unknown;
      } | null;
      if (info?.uuid === uuid) {
        return project === undefined || info.parentProjectUuid === project
          ? 'verified'
          : 'unverified';
      }
    } catch (error) {
      if (isBridgeTimeout(error)) return 'timeout';
      /* Unreadable is not proof of existence: try the other document kind. */
    }
  }
  return 'unverified';
}

const DOCUMENT_READ_TIMEOUT_NOTE =
  'No differences reported, but a document read-back timed out (no further reads were made), ' +
  'so the designs are not confirmed identical.';

/**
 * An empty native netlist diff is reported as identical only when both source documents were
 * read back; otherwise (e.g. a mistyped UUID the native tool silently compares as empty) it is
 * just "no differences reported".
 */
async function withNetlistIdentity(
  ctx: ToolContext,
  input: CompareInput,
  result: ReturnType<typeof compareResult>,
) {
  if (input.kind !== 'netlist' || !('total' in result) || result.total !== 0) return result;
  const first = await compareDocumentExists(ctx, input.first);
  const second = first === 'verified' ? await compareDocumentExists(ctx, input.second) : first;
  if (second === 'verified') return { ...result, identical: true, documentsVerified: true };
  return {
    ...result,
    documentsVerified: false,
    note:
      second === 'timeout'
        ? DOCUMENT_READ_TIMEOUT_NOTE
        : 'No differences reported, but both documents could not be read back by UUID, so the designs are not confirmed identical.',
  };
}

async function compareDesigns(ctx: ToolContext, raw: unknown) {
  const input = compareInput.parse(raw);
  const params: Record<string, unknown> = {
    kind: input.kind,
    first: nativeCompareSource(input.kind, input.first),
    second: nativeCompareSource(input.kind, input.second),
  };
  if (input.pcbOptions) {
    const { unit, ...rest } = input.pcbOptions;
    params.options = { valUnit: unit, ...rest };
  }
  let reply: unknown;
  try {
    reply = await ctx.bridge.call('sys.compare', params, {
      timeoutMs: timeoutMs(ctx, COMPARE_TIMEOUT_MS),
    });
  } catch (error) {
    throw compareError(bridgeErrorCode(error) ?? 'COMPARE_FAILED', messageOf(error));
  }
  return withNetlistIdentity(ctx, input, compareResult(input.kind, reply));
}

// ── Registration ─────────────────────────────────────────────────────────────

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const TOOLS: ToolDefinition[] = [
  {
    name: 'easyeda_project_import',
    title: 'Import a project file into EasyEDA',
    description:
      'Preview or import a project file (EasyEDA, Altium, KiCad, EAGLE, PADS, ...) from ' +
      'ARTIFACT_DIR or base64 into a new or existing project. Apply needs confirmWrite, reads the ' +
      'project back, never retries; a timeout is unknown. Never overwrites libraries. Gap: ' +
      'extracted library items need only project scope, unverified.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'project',
    version: '1.0.0',
    annotations: writeAnnotations,
    inputSchema: projectImportInput,
    outputSchema: projectOutput,
    handler: importProject,
  },
  {
    name: 'easyeda_library_import',
    title: 'Import a library file into a library',
    description:
      'Preview or import an .elibz/.elibz2 library file (optionally converted from Altium or ' +
      'T/DISA first) into a personal/team library or a project library; same-name items are ' +
      'overwritten. Apply needs confirmWrite, reads every new item back (overwrites stay ' +
      'unverified) and never retries after a timeout.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'library',
    version: '1.0.0',
    // Same-name items in the target library are overwritten in place (native mode 'overwrite').
    annotations: { ...writeAnnotations, destructiveHint: true },
    inputSchema: libraryImportInput,
    outputSchema: libraryOutput,
    handler: importLibrary,
  },
  {
    name: 'easyeda_export_source_file',
    title: 'Export an EasyEDA source file',
    description:
      'Export the focused project, document or schematic, a project by UUID, library items or a ' +
      'CBB as an EasyEDA source file (epro/elibz). Unencrypted only. Writes into ARTIFACT_DIR ' +
      'or returns up to 1 MiB inline.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'low',
    sideEffect: 'artifact-write',
    confirmWrite: false,
    group: 'export',
    version: '1.0.0',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: exportInput,
    outputSchema: exportOutput,
    handler: exportSourceFile,
  },
  {
    name: 'easyeda_compare_designs',
    title: 'Compare two netlists, schematics or PCBs',
    description:
      'Compare two netlists, schematics or PCBs with the native comparison tool. Differences are ' +
      'capped at 500 items with a truncated flag; a failed comparison is an error, and an empty ' +
      'netlist diff is identical only if both documents read back. Read-only.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'low',
    sideEffect: 'read-only',
    confirmWrite: false,
    group: 'project',
    version: '1.0.0',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: compareInput,
    outputSchema: compareOutput,
    handler: compareDesigns,
  },
];

/** Project/library import, source-file export and design compare tools (bridge sys.*). */
export function registerSysFileTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  for (const tool of TOOLS) registry.register(tool);
}
