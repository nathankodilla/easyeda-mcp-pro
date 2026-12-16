import path from 'node:path';
import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import { isRecord, preservationChecks, uuidSchema } from '../library-authoring/catalog.js';
import {
  INLINE_SOURCE_LIMIT_BYTES,
  MAX_SOURCE_BYTES,
  SOURCE_CLASS,
  SOURCE_FILE_EXTENSIONS,
  SOURCE_KINDS,
  classifySourceUpdate,
  compareSources,
  detectSourceFormat,
  sha256Hex,
  sourceArtifactName,
  utf8ByteLength,
  validateSourceText,
  type SourceComparison,
  type SourceKind,
} from '../library-authoring/source-edit.js';
import { isFileRefusal, readArtifactFile, writeArtifactFile } from './bridge-file-transfer.js';
import {
  NATIVE_API_CONTRACT,
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeEvidenceSchema,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  type WriteOutcome,
} from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import { type ToolContext, type ToolDefinition } from './types.js';

// Stream E: library_manage. LIB_* search/delete/copy/modify and footprint/symbol document
// source get/update (pro-api-types@0.4.33 4137-4253, 4358-4458, 5497-5606, 6797-6963,
// 7802-7906, 8648-8855). Library tools never carry pinned PCB/schematic document UUIDs.

const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 30_000;
const SOURCE_WRITE_TIMEOUT_MS = 60_000;
const ITEM_DEPTH = 8;
const FRAME_RESERVE_BYTES = 8192;
const DEFAULT_MAX_PAYLOAD = 1_048_576;
const FALLBACK_PAGE_SIZE = 100;
const FALLBACK_MAX_PAGES = 5;
const SOURCE_DIR = 'library-source';
const EVIDENCE = { contract: NATIVE_API_CONTRACT, liveVerified: false } as const;

type Rec = Record<string, unknown>;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failureCode(err: unknown): string {
  if (isNativeUnavailable(err)) return 'NATIVE_API_UNAVAILABLE';
  if (isBridgeTimeout(err)) return 'BRIDGE_TIMEOUT';
  return bridgeErrorCode(err) ?? (isBridgeNotSent(err) ? 'BRIDGE_NOT_SENT' : 'NATIVE_CALL_FAILED');
}

function isUnsent(err: unknown): boolean {
  return isBridgeNotSent(err) || isNativeUnavailable(err);
}

function isHosted(ctx: ToolContext): boolean {
  return ctx.config.MCP_BRIDGE_BACKEND === 'remote_relay';
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

const itemNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value && !hasControlCharacter(value), {
    message: 'Name must be trimmed and contain no control characters.',
  });

const writeControls = {
  mode: nativeWriteModeSchema
    .default('preview')
    .describe('preview only reads; apply writes and requires confirmWrite=true.'),
  confirmWrite: z.boolean().optional().describe('Must be true for mode=apply.'),
  writeMode: writeModeSchema.optional(),
};

const ITEM_KINDS = ['footprint', 'symbol', 'device', 'model3d', 'cbb', 'panel_library'] as const;
type ItemKind = (typeof ITEM_KINDS)[number];

const ITEM_CLASS: Readonly<Record<ItemKind, string>> = {
  footprint: 'LIB_Footprint',
  symbol: 'LIB_Symbol',
  device: 'LIB_Device',
  model3d: 'LIB_3DModel',
  cbb: 'LIB_Cbb',
  panel_library: 'LIB_PanelLibrary',
};

/** symbol/device search take symbolType before the paging arguments (d.ts 5606, 8855). */
const SEARCH_HAS_SYMBOL_TYPE: Readonly<Record<ItemKind, boolean>> = {
  footprint: false,
  symbol: true,
  device: true,
  model3d: false,
  cbb: false,
  panel_library: false,
};

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

// ═════════════════════════════════════════════════════════════════════════════
// easyeda_library_search
// ═════════════════════════════════════════════════════════════════════════════

const searchInput = z
  .object({
    kind: z.enum(ITEM_KINDS).describe('Library item kind to search.'),
    key: z.string().max(128).default('').describe('Search keyword; empty lists items.'),
    libraryUuid: uuidSchema
      .optional()
      .describe('Library to search. Defaults to the system library UUID.'),
    symbolType: z
      .number()
      .int()
      .min(0)
      .max(64)
      .optional()
      .describe('symbol and device only: ELIB_SymbolType filter, for example 2 for components.'),
    page: z.number().int().min(1).max(1000).default(1),
    pageSize: z.number().int().min(1).max(100).default(20),
  })
  .refine((value) => value.symbolType === undefined || SEARCH_HAS_SYMBOL_TYPE[value.kind], {
    path: ['symbolType'],
    message: 'symbolType applies only to symbol and device searches.',
  });
type SearchInput = z.infer<typeof searchInput>;

const searchItemSchema = z.object({
  uuid: z.string(),
  libraryUuid: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  type: z.unknown().optional(),
  symbolName: z.string().optional(),
  footprintName: z.string().optional(),
  updateTimestamp: z.number().optional(),
});
type SearchItem = z.infer<typeof searchItemSchema>;

const searchOutput = z.object({
  success: z.boolean(),
  kind: z.enum(ITEM_KINDS),
  key: z.string(),
  libraryUuid: z.string().optional(),
  page: z.number(),
  pageSize: z.number(),
  items: z.array(searchItemSchema),
  count: z.number(),
  fallback: z
    .object({
      used: z.literal(true),
      reason: z.string(),
      scannedItems: z.number(),
      complete: z.boolean(),
    })
    .optional(),
  errorCode: z.string().optional(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  evidence: nativeEvidenceSchema,
  hint: z.string().optional(),
});
type SearchOutput = z.infer<typeof searchOutput>;

function projectSearchItem(item: unknown): SearchItem | undefined {
  if (!isRecord(item) || !str(item.uuid)) return undefined;
  const pick = (key: string) => (typeof item[key] === 'string' ? { [key]: item[key] } : {});
  return {
    uuid: String(item.uuid),
    ...pick('libraryUuid'),
    ...pick('name'),
    ...pick('description'),
    ...(item.type !== undefined ? { type: item.type } : {}),
    ...pick('symbolName'),
    ...pick('footprintName'),
    ...(typeof item.updateTimestamp === 'number' ? { updateTimestamp: item.updateTimestamp } : {}),
  };
}

function projectSearchList(value: unknown): SearchItem[] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    const projected = projectSearchItem(item);
    return projected ? [projected] : [];
  });
}

function searchArgs(
  input: SearchInput,
  libraryUuid: string | undefined,
  key: string,
  size: number,
  page: number,
) {
  // Interior optionals: classification [] (all, as in the d.ts examples); an omitted
  // symbolType necessarily travels as JSON null.
  const symbolType = SEARCH_HAS_SYMBOL_TYPE[input.kind] ? [input.symbolType ?? null] : [];
  return [key, libraryUuid ?? null, [], ...symbolType, size, page];
}

async function resolveLibrary(ctx: ToolContext, input: SearchInput, warnings: string[]) {
  if (input.libraryUuid) return input.libraryUuid;
  try {
    const system = str(await callNative(ctx, 'LIB_LibrariesList.getSystemLibraryUuid', []));
    if (system) return system;
  } catch {
    /* reported below */
  }
  warnings.push('The system library UUID could not be resolved; searched the native default.');
  return undefined;
}

async function runSearch(
  ctx: ToolContext,
  input: SearchInput,
  libraryUuid: string | undefined,
  key: string,
  size: number,
  page: number,
): Promise<unknown> {
  return callNative(
    ctx,
    `${ITEM_CLASS[input.kind]}.search`,
    searchArgs(input, libraryUuid, key, size, page),
    { timeoutMs: READ_TIMEOUT_MS, maxDepth: 4 },
  );
}

function matchesKey(item: SearchItem, key: string): boolean {
  const needle = key.toLowerCase();
  return [item.name, item.description].some((text) => text?.toLowerCase().includes(needle));
}

interface FallbackResult {
  items: SearchItem[];
  scanned: number;
  complete: boolean;
}

/** Empty-key scan filtered client-side (LIB_Footprint.search with a key can be flaky). */
async function footprintFallback(
  ctx: ToolContext,
  input: SearchInput,
  libraryUuid: string | undefined,
): Promise<FallbackResult> {
  const matches: SearchItem[] = [];
  let scanned = 0;
  for (let page = 1; page <= FALLBACK_MAX_PAGES; page += 1) {
    const batch = projectSearchList(
      await runSearch(ctx, input, libraryUuid, '', FALLBACK_PAGE_SIZE, page),
    );
    scanned += batch.length;
    matches.push(...batch.filter((item) => matchesKey(item, input.key)));
    if (batch.length < FALLBACK_PAGE_SIZE) return { items: matches, scanned, complete: true };
  }
  return { items: matches, scanned, complete: false };
}

function searchBase(input: SearchInput, libraryUuid: string | undefined, warnings: string[]) {
  return {
    kind: input.kind,
    key: input.key,
    ...(libraryUuid ? { libraryUuid } : {}),
    page: input.page,
    pageSize: input.pageSize,
    warnings,
    evidence: EVIDENCE,
  };
}

function searchFailure(
  input: SearchInput,
  libraryUuid: string | undefined,
  warnings: string[],
  err: unknown,
): SearchOutput {
  const code = failureCode(err);
  return {
    ...searchBase(input, libraryUuid, warnings),
    success: false,
    items: [],
    count: 0,
    errorCode: code,
    errors: [`${code}: ${errorText(err)}`],
    ...(code === 'DOCUMENT_NOT_READY'
      ? { hint: 'The library list is still initialising; retry in a few seconds.' }
      : {}),
  };
}

function needsFallback(input: SearchInput, outcome: { value?: unknown; error?: unknown }) {
  if (input.kind !== 'footprint' || input.key.trim() === '') return undefined;
  const err = outcome.error;
  if (err !== undefined) return isUnsent(err) || isBridgeTimeout(err) ? undefined : errorText(err);
  if (!Array.isArray(outcome.value)) return 'the keyed search returned no list';
  return outcome.value.length === 0 ? 'the keyed search returned no items' : undefined;
}

async function withFallback(
  ctx: ToolContext,
  input: SearchInput,
  libraryUuid: string | undefined,
  warnings: string[],
  reason: string,
): Promise<SearchOutput> {
  const result = await footprintFallback(ctx, input, libraryUuid);
  const start = (input.page - 1) * input.pageSize;
  const items = result.items.slice(start, start + input.pageSize);
  warnings.push(
    `LIB_Footprint.search with a non-empty key was unreliable (${reason}); scanned ${result.scanned} items with an empty key and filtered names and descriptions locally.` +
      (result.complete ? '' : ' The scan stopped early, so matches may be missing.'),
  );
  return {
    ...searchBase(input, libraryUuid, warnings),
    success: true,
    items,
    count: items.length,
    fallback: { used: true, reason, scannedItems: result.scanned, complete: result.complete },
    errors: [],
  };
}

async function handleSearch(ctx: ToolContext, raw: unknown): Promise<SearchOutput> {
  const input = searchInput.parse(raw);
  const warnings: string[] = [];
  const libraryUuid = await resolveLibrary(ctx, input, warnings);
  let outcome: { value?: unknown; error?: unknown };
  try {
    outcome = {
      value: await runSearch(ctx, input, libraryUuid, input.key, input.pageSize, input.page),
    };
  } catch (error) {
    outcome = { error };
  }
  const reason = needsFallback(input, outcome);
  try {
    if (reason !== undefined) return await withFallback(ctx, input, libraryUuid, warnings, reason);
  } catch (error) {
    return searchFailure(input, libraryUuid, warnings, error);
  }
  if (outcome.error !== undefined)
    return searchFailure(input, libraryUuid, warnings, outcome.error);
  if (!Array.isArray(outcome.value)) {
    return searchFailure(
      input,
      libraryUuid,
      warnings,
      Object.assign(new Error('Native search returned no list.'), {
        code: 'SEARCH_RESULT_INVALID',
      }),
    );
  }
  const items = projectSearchList(outcome.value);
  return {
    ...searchBase(input, libraryUuid, warnings),
    success: true,
    items,
    count: items.length,
    errors: [],
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Shared write result
// ═════════════════════════════════════════════════════════════════════════════

const STATUSES = [
  'preview',
  'applied',
  'unverified',
  'rejected',
  'not_applied',
  'unknown',
] as const;
type Status = (typeof STATUSES)[number];

interface Verdict {
  writeOutcome: WriteOutcome;
  verified?: boolean;
  errorCode?: string;
  errors?: string[];
  warnings?: string[];
  readBack?: unknown;
  hint?: string;
}

function statusOf(verdict: Verdict, preview: boolean): Status {
  if (preview) return 'preview';
  if (verdict.writeOutcome === 'applied')
    return verdict.verified === true ? 'applied' : 'unverified';
  if (verdict.writeOutcome === 'not_attempted') return 'rejected';
  return verdict.writeOutcome;
}

function envelope(mode: 'preview' | 'apply', verdict: Verdict, preview = false) {
  const verified = verdict.writeOutcome === 'applied' && verdict.verified === true;
  const errors = verdict.errors ?? [];
  return {
    success: preview ? errors.length === 0 : verified,
    status: statusOf(verdict, preview),
    ...nativeWriteEnvelope({
      mode,
      writeOutcome: verdict.writeOutcome,
      verified,
      readBack: verdict.readBack,
      errors,
    }),
    ...(verdict.errorCode ? { errorCode: verdict.errorCode } : {}),
    warnings: verdict.warnings ?? [],
    ...(verdict.hint ? { hint: verdict.hint } : {}),
  };
}

function refusal(errorCode: string, text: string, warnings?: string[]): Verdict {
  return { writeOutcome: 'not_attempted', errorCode, errors: [text], warnings };
}

const UNKNOWN_HINT = 'Read the library item back before any retry; no automatic retry was made.';

function unknownVerdict(text: string, readBack: unknown, errorCode = 'OUTCOME_UNKNOWN'): Verdict {
  return { writeOutcome: 'unknown', errorCode, errors: [text], readBack, hint: UNKNOWN_HINT };
}

function nativeLabel(value: unknown, error: unknown): string {
  if (error !== undefined) return `threw (${errorText(error)})`;
  return value === false ? 'returned false' : `returned ${JSON.stringify(value ?? null)}`;
}

// ═════════════════════════════════════════════════════════════════════════════
// easyeda_library_manage_item
// ═════════════════════════════════════════════════════════════════════════════

const ITEM_ACTIONS = ['delete', 'copy', 'rename'] as const;
type ItemAction = (typeof ITEM_ACTIONS)[number];

const manageInput = z
  .object({
    kind: z.enum(ITEM_KINDS).describe('Library item kind.'),
    action: z.enum(ITEM_ACTIONS).describe('delete, copy to another library, or rename.'),
    uuid: uuidSchema.describe('Item UUID.'),
    libraryUuid: uuidSchema.describe('Library that owns the item.'),
    confirmName: z
      .string()
      .max(128)
      .optional()
      .describe('delete only: must equal the current item name exactly for mode apply.'),
    newName: itemNameSchema.optional().describe('rename: new name. copy: optional copy name.'),
    targetLibraryUuid: uuidSchema.optional().describe('copy only: destination library UUID.'),
    ...writeControls,
  })
  .superRefine((value, ctx) => {
    const issue = (field: string, text: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message: text });
    if (value.confirmName !== undefined && value.action !== 'delete')
      issue('confirmName', 'Only used by delete.');
    if (value.action === 'delete' && value.mode === 'apply' && value.confirmName === undefined)
      issue('confirmName', 'delete apply requires confirmName.');
    if (value.newName !== undefined && value.action === 'delete')
      issue('newName', 'Not used by delete.');
    if (value.action === 'rename' && value.newName === undefined)
      issue('newName', 'Required for rename.');
    if ((value.targetLibraryUuid !== undefined) !== (value.action === 'copy'))
      issue('targetLibraryUuid', 'Required for copy and only used by copy.');
  });
type ManageInput = z.infer<typeof manageInput>;

const manageOutput = z.object({
  success: z.boolean(),
  status: z.enum(STATUSES),
  ...nativeWriteEnvelopeShape,
  kind: z.enum(ITEM_KINDS),
  action: z.enum(ITEM_ACTIONS),
  uuid: z.string(),
  libraryUuid: z.string(),
  currentName: z.string().optional(),
  result: z
    .object({
      uuid: z.string().optional(),
      libraryUuid: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  preservation: z.array(z.object({ field: z.string(), preserved: z.boolean() })).optional(),
  errorCode: z.string().optional(),
  warnings: z.array(z.string()),
  plan: z.object({ nativeCall: z.string(), args: z.array(z.unknown()) }).optional(),
  hint: z.string().optional(),
});
type ManageOutput = z.infer<typeof manageOutput>;

interface ManageContext {
  input: ManageInput;
  before: Rec;
  warnings: string[];
  /**
   * copy: identities a well-formed target-library search listed before the write. Positive
   * evidence only (a returned UUID listed here is not fresh); never a complete baseline.
   */
  preTargetIds?: Set<string>;
  /** delete apply: whether a well-formed name search listed the item before the write. */
  preDeleteListed?: boolean;
}

type ManageExtras = Pick<ManageOutput, 'result' | 'preservation' | 'plan'>;

function manageOutputOf(
  input: ManageInput,
  verdict: Verdict,
  extras: ManageExtras & { currentName?: string } = {},
  preview = false,
): ManageOutput {
  return {
    ...envelope(input.mode, verdict, preview),
    kind: input.kind,
    action: input.action,
    uuid: input.uuid,
    libraryUuid: input.libraryUuid,
    ...extras,
  };
}

async function getLibraryItem(ctx: ToolContext, kind: ItemKind, uuid: string, libraryUuid: string) {
  return callNative(ctx, `${ITEM_CLASS[kind]}.get`, [uuid, libraryUuid], {
    maxDepth: ITEM_DEPTH,
    timeoutMs: READ_TIMEOUT_MS,
  });
}

type ItemRead =
  { state: 'present'; item: Rec } | { state: 'absent' } | { state: 'unreadable'; error: string };

/**
 * get() documents `undefined` (null over the bridge) as "not found": that is the only absence
 * signal. A record must carry the requested identity; anything else is unreadable.
 */
function classifyItem(item: unknown, uuid: string, libraryUuid: string): ItemRead {
  if (item === undefined || item === null) return { state: 'absent' };
  const library = isRecord(item) ? item.libraryUuid : undefined;
  if (isRecord(item) && item.uuid === uuid && (library === undefined || library === libraryUuid))
    return { state: 'present', item };
  return {
    state: 'unreadable',
    error: `get(${uuid}) returned a malformed or mismatched record; absence is not proven.`,
  };
}

async function readItem(
  ctx: ToolContext,
  kind: ItemKind,
  uuid: string,
  libraryUuid: string,
): Promise<ItemRead> {
  try {
    return classifyItem(await getLibraryItem(ctx, kind, uuid, libraryUuid), uuid, libraryUuid);
  } catch (error) {
    return { state: 'unreadable', error: errorText(error) };
  }
}

/**
 * One keyed search page, or undefined when it is unusable: a non-list or any row without an
 * identity. Search results are paged and may be unindexed, so an empty or short list is
 * never proof that an item is absent; only identities it does list count as evidence.
 */
async function searchIdentities(
  ctx: ToolContext,
  kind: ItemKind,
  libraryUuid: string,
  name: string,
): Promise<SearchItem[] | undefined> {
  try {
    const found = await callNative(ctx, `${ITEM_CLASS[kind]}.search`, [name, libraryUuid], {
      timeoutMs: READ_TIMEOUT_MS,
      maxDepth: 4,
    });
    if (!Array.isArray(found)) return undefined;
    const items = found.map(projectSearchItem);
    return items.every((item) => item !== undefined) ? (items as SearchItem[]) : undefined;
  } catch {
    return undefined;
  }
}

function itemPlan(input: ManageInput): { path: string; args: unknown[] } {
  const cls = ITEM_CLASS[input.kind];
  if (input.action === 'delete')
    return { path: `${cls}.delete`, args: [input.uuid, input.libraryUuid] };
  if (input.action === 'rename')
    return { path: `${cls}.modify`, args: [input.uuid, input.libraryUuid, input.newName] };
  // copy(uuid, lib, target, targetClassification?, newName?): [] keeps the classification slot
  // explicit only when a name follows it.
  const tail = input.newName !== undefined ? [[], input.newName] : [];
  return {
    path: `${cls}.copy`,
    args: [input.uuid, input.libraryUuid, input.targetLibraryUuid, ...tail],
  };
}

/** Capture target-library identities for the copy name and refuse a known name clash. */
async function copyTargetCheck(ctx: ToolContext, c: ManageContext): Promise<Verdict | undefined> {
  const name = c.input.newName ?? str(c.before.name);
  const hits = name
    ? await searchIdentities(ctx, c.input.kind, c.input.targetLibraryUuid ?? '', name)
    : undefined;
  if (hits === undefined) {
    c.warnings.push('The target library could not be searched; name clashes were not checked.');
    return undefined;
  }
  c.preTargetIds = new Set(hits.map((item) => item.uuid));
  if (c.input.newName !== undefined && hits.some((item) => item.name === c.input.newName))
    return refusal(
      'NAME_IN_USE',
      `The target library already has an item named ${c.input.newName}.`,
    );
  return undefined;
}

async function managePreflightCheck(
  ctx: ToolContext,
  c: ManageContext,
): Promise<Verdict | undefined> {
  const name = str(c.before.name);
  if (c.input.action === 'delete' && c.input.confirmName !== name) {
    const text = `confirmName must equal the current name ${JSON.stringify(name ?? '')}.`;
    if (c.input.mode === 'apply') return refusal('CONFIRM_NAME_MISMATCH', text);
    c.warnings.push(`Apply will need confirmName. ${text}`);
  }
  if (c.input.action === 'rename' && c.input.newName === name)
    return refusal('NO_CHANGE', 'newName equals the current name.');
  if (c.input.action === 'copy') {
    const clash = await copyTargetCheck(ctx, c);
    if (clash) return clash;
  }
  if (c.input.action === 'delete')
    c.warnings.push('References from devices, designs or other libraries are not checked.');
  return undefined;
}

const OTHER_PRESERVED: ReadonlyArray<[string, (item: Rec) => unknown]> = [
  ['description', (item) => item.description],
  ['classification', (item) => item.classification ?? []],
];

function preservedAfterRename(kind: ItemKind, before: Rec, after: Rec) {
  if (kind === 'device' || kind === 'footprint')
    return preservationChecks(kind, before, after).filter((check) => check.field !== 'name');
  return OTHER_PRESERVED.map(([field, read]) => ({
    field,
    preserved: JSON.stringify(read(before) ?? null) === JSON.stringify(read(after) ?? null),
  }));
}

interface ItemAttempt {
  value?: unknown;
  error?: unknown;
}

async function renameVerdict(ctx: ToolContext, c: ManageContext, attempt: ItemAttempt) {
  const after = await readItem(ctx, c.input.kind, c.input.uuid, c.input.libraryUuid);
  const seen = after.state === 'present' ? str(after.item.name) : undefined;
  const readBack = { state: after.state, observedName: seen ?? null };
  const newName = c.input.newName ?? '';
  const label = nativeLabel(attempt.value, attempt.error);
  if (
    attempt.value === true &&
    after.state === 'present' &&
    seen?.toLowerCase() === newName.toLowerCase()
  ) {
    const preservation = preservedAfterRename(c.input.kind, c.before, after.item);
    const lost = preservation.filter((check) => !check.preserved).map((check) => check.field);
    const warnings = [
      ...(seen === newName ? [] : [`EasyEDA stored the name as ${seen}.`]),
      ...(lost.length > 0
        ? [`Fields changed by the rename: ${lost.join(', ')}. Not repaired automatically.`]
        : []),
    ];
    const verdict: Verdict = {
      writeOutcome: 'applied',
      verified: lost.length === 0,
      readBack,
      warnings,
    };
    return { verdict, extras: { preservation, result: { uuid: c.input.uuid, name: seen } } };
  }
  if (attempt.value !== true && after.state === 'present' && seen === str(c.before.name)) {
    const verdict: Verdict = {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_RENAME_FAILED',
      errors: [`Native modify ${label} and the name is unchanged.`],
      readBack,
    };
    return { verdict, extras: {} };
  }
  return {
    verdict: unknownVerdict(`Native modify ${label}; read-back is inconclusive.`, readBack),
    extras: {},
  };
}

async function deleteVerdict(ctx: ToolContext, c: ManageContext, attempt: ItemAttempt) {
  const after = await readItem(ctx, c.input.kind, c.input.uuid, c.input.libraryUuid);
  const label = nativeLabel(attempt.value, attempt.error);
  if (attempt.value === true && after.state === 'absent') {
    // get() returning nothing is the only native absence signal. Corroboration is identity
    // based: a well-formed name search listed this UUID before the delete and not after.
    const corroborated = c.preDeleteListed === true && (await stillListed(ctx, c)) === false;
    const readBack = { state: after.state, searchCorroborated: corroborated };
    const warnings = corroborated
      ? []
      : [
          'Absence was observed through get() only; no name search listed the item before the delete and dropped it after.',
        ];
    return {
      verdict: { writeOutcome: 'applied', verified: corroborated, readBack, warnings } as Verdict,
      extras: {},
    };
  }
  const readBack = { state: after.state };
  if (attempt.value !== true && after.state === 'present') {
    const verdict: Verdict = {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_DELETE_FAILED',
      errors: [`Native delete ${label} and the item still reads back.`],
      readBack,
    };
    return { verdict, extras: {} };
  }
  return {
    verdict: unknownVerdict(`Native delete ${label}; read-back is inconclusive.`, readBack),
    extras: {},
  };
}

/**
 * Whether a well-formed name search lists the item's UUID; undefined when the search is
 * unusable or returned nothing (a zero-match page can be an unindexed search, not absence).
 */
async function stillListed(ctx: ToolContext, c: ManageContext): Promise<boolean | undefined> {
  const name = str(c.before.name);
  const hits = name
    ? await searchIdentities(ctx, c.input.kind, c.input.libraryUuid, name)
    : undefined;
  return hits && hits.length > 0 ? hits.some((item) => item.uuid === c.input.uuid) : undefined;
}

const COPY_FRESHNESS_UNPROVEN =
  'COPY_FRESHNESS_UNPROVEN: the target library has no complete inventory, so the returned UUID cannot be shown to be a new item rather than an existing one; inspect it before relying on the copy.';

async function copyVerdict(ctx: ToolContext, c: ManageContext, attempt: ItemAttempt) {
  const target = c.input.targetLibraryUuid ?? '';
  const label = nativeLabel(attempt.value, attempt.error);
  const returned = str(attempt.value);
  if (returned === undefined) return copyWithoutId(c, label);
  const result = { uuid: returned, libraryUuid: target };
  if (returned === c.input.uuid || c.preTargetIds?.has(returned) === true) {
    const text = `Native copy returned ${returned}, an identity that existed before the copy; no new item is proven.`;
    return {
      verdict: unknownVerdict(text, { uuid: returned }, 'COPY_NOT_FRESH'),
      extras: { result },
    };
  }
  const after = await readItem(ctx, c.input.kind, returned, target);
  const readBack = { state: after.state, uuid: returned };
  if (after.state !== 'present') {
    return {
      verdict: unknownVerdict(
        'The returned copy UUID did not read back.',
        readBack,
        'READBACK_UNCONFIRMED',
      ),
      extras: { result },
    };
  }
  const name = str(after.item.name);
  const nameOk = c.input.newName === undefined || name === c.input.newName;
  // No native API lists a library's complete inventory: search is keyed, paged and may lag its
  // index, so a pre-copy search that missed the returned UUID does not prove it is new. The
  // returned UUID stays as evidence, but freshness (and therefore verification) is unproven.
  const verdict: Verdict = {
    writeOutcome: 'applied',
    verified: false,
    readBack,
    errors: [
      ...(nameOk ? [] : [`Copy is named ${String(name)}, not ${c.input.newName}.`]),
      COPY_FRESHNESS_UNPROVEN,
    ],
  };
  return { verdict, extras: { result: { ...result, ...(name ? { name } : {}) } } };
}

/**
 * Without a returned UUID there is no identity to read back, and a keyed search cannot prove
 * that nothing was created (equal match counts are not evidence): always unknown.
 */
function copyWithoutId(c: ManageContext, label: string) {
  return {
    verdict: unknownVerdict(
      `Native copy ${label}; with no returned UUID the target library cannot prove absence of a copy.`,
      { preTargetIdentities: c.preTargetIds?.size ?? null },
    ),
    extras: {},
  };
}

const ITEM_VERDICTS: Record<
  ItemAction,
  (
    ctx: ToolContext,
    c: ManageContext,
    attempt: ItemAttempt,
  ) => Promise<{ verdict: Verdict; extras: ManageExtras }>
> = {
  rename: renameVerdict,
  delete: deleteVerdict,
  copy: copyVerdict,
};

function timeoutVerdict(error: unknown): Verdict {
  return unknownVerdict(
    errorText(error),
    { skipped: 'READ_BACK_SKIPPED: the write timed out; read the item back before any retry.' },
    'BRIDGE_TIMEOUT',
  );
}

async function manageApply(
  ctx: ToolContext,
  c: ManageContext,
  plan: { path: string; args: unknown[] },
) {
  const base = {
    currentName: str(c.before.name),
    plan: { nativeCall: plan.path, args: plan.args },
  };
  if (c.input.action === 'delete') c.preDeleteListed = (await stillListed(ctx, c)) === true;
  let attempt: ItemAttempt;
  try {
    attempt = {
      value: await callNative(ctx, plan.path, plan.args, { timeoutMs: WRITE_TIMEOUT_MS }),
    };
  } catch (error) {
    if (isUnsent(error))
      return manageOutputOf(
        c.input,
        refusal(failureCode(error), errorText(error), c.warnings),
        base,
      );
    attempt = { error };
  }
  // A timeout is always unknown; its multi-call read-back (get plus search) is skipped.
  const { verdict: final, extras } =
    attempt.error !== undefined && isBridgeTimeout(attempt.error)
      ? { verdict: timeoutVerdict(attempt.error), extras: {} }
      : await ITEM_VERDICTS[c.input.action](ctx, c, attempt);
  return manageOutputOf(
    c.input,
    { ...final, warnings: [...c.warnings, ...(final.warnings ?? [])] },
    { ...base, ...extras },
  );
}

async function handleManage(ctx: ToolContext, raw: unknown): Promise<ManageOutput> {
  const input = manageInput.parse(raw);
  if (input.mode === 'apply' && input.confirmWrite !== true)
    return manageOutputOf(
      input,
      refusal('CONFIRM_WRITE_REQUIRED', 'Apply requires confirmWrite=true.'),
    );
  const before = await readItem(ctx, input.kind, input.uuid, input.libraryUuid);
  if (before.state !== 'present') {
    return before.state === 'absent'
      ? manageOutputOf(
          input,
          refusal(
            'ITEM_NOT_FOUND',
            `No ${input.kind} ${input.uuid} in library ${input.libraryUuid}.`,
          ),
        )
      : manageOutputOf(input, refusal('PREFLIGHT_FAILED', before.error));
  }
  const c: ManageContext = { input, before: before.item, warnings: [] };
  const plan = itemPlan(input);
  const extras = {
    currentName: str(before.item.name),
    plan: { nativeCall: plan.path, args: plan.args },
  };
  const rejectedBy = await managePreflightCheck(ctx, c);
  if (rejectedBy) return manageOutputOf(input, { ...rejectedBy, warnings: c.warnings }, extras);
  if (input.mode === 'preview')
    return manageOutputOf(
      input,
      { writeOutcome: 'not_attempted', warnings: c.warnings },
      extras,
      true,
    );
  return manageApply(ctx, c, plan);
}

// ═════════════════════════════════════════════════════════════════════════════
// Artifact file helpers (safe-path pattern from L1_library_model3d.ts)
// ═════════════════════════════════════════════════════════════════════════════

interface Refusal {
  code: string;
  message: string;
}

function isRefusal(value: unknown): value is Refusal {
  return isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string';
}

function payloadLimit(ctx: ToolContext): number {
  const configured = ctx.config.BRIDGE_MAX_PAYLOAD_SIZE;
  const max = typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_PAYLOAD;
  return Math.max(0, max - FRAME_RESERVE_BYTES);
}

/**
 * Read a replacement source through the hardened ARTIFACT_DIR reader (bridge-file-transfer.ts:
 * lexical + realpath confinement, O_NOFOLLOW, fd identity re-check), then apply the
 * source-specific extension and strict UTF-8 checks.
 */
function readSourceFile(ctx: ToolContext, relative: string, maxBytes: number): string | Refusal {
  if (isHosted(ctx))
    return {
      code: 'HOSTED_FILE_UNSUPPORTED',
      message: 'sourcePath reads a local file; with a remote relay pass source instead.',
    };
  if (!SOURCE_FILE_EXTENSIONS.includes(path.extname(relative).toLowerCase()))
    return {
      code: 'FILE_EXTENSION_MISMATCH',
      message: `sourcePath must end with ${SOURCE_FILE_EXTENSIONS.join(', ')}.`,
    };
  const bytes = readArtifactFile(ctx, relative, maxBytes);
  if (isFileRefusal(bytes)) {
    return bytes.code === 'FILE_TOO_LARGE'
      ? { code: 'SOURCE_TOO_LARGE', message: `Source file exceeds ${maxBytes} bytes.` }
      : bytes;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { code: 'FILE_UNAVAILABLE', message: 'Source file is not valid UTF-8.' };
  }
}

interface WrittenFile {
  filePath: string;
  relativePath: string;
}

/**
 * Write a new (never overwritten) file under ARTIFACT_DIR/library-source via the hardened
 * writeArtifactFile: ARTIFACT_DIR is realpath-verified first, the library-source folder is
 * created only directly beneath that verified real path and re-verified, and the file is
 * created exclusively (O_EXCL + O_NOFOLLOW, identity re-checked) so a link/junction can never
 * redirect directory creation or the write outside ARTIFACT_DIR.
 */
function writeSourceArtifact(
  ctx: ToolContext,
  fileName: string,
  text: string,
): WrittenFile | Refusal {
  // writeArtifactFile never throws: failures come back as FileRefusal codes.
  const written = writeArtifactFile(
    ctx,
    path.join(SOURCE_DIR, path.basename(fileName)),
    Buffer.from(text, 'utf8'),
  );
  if (isFileRefusal(written)) return { code: written.code, message: written.message };
  return {
    filePath: written.filePath,
    relativePath: path.relative(path.resolve(ctx.config.artifactDir), written.filePath),
  };
}

/**
 * Error text for a failed source read. pro-api-types 0.4.33 documents (LIB_Symbol
 * getDocumentSource example) that the symbol Promise does not settle in that version, so a
 * symbol read that times out is explained instead of looking like a transient bridge failure.
 */
function sourceReadErrorText(kind: SourceKind, error: unknown): string {
  const text = errorText(error);
  if (kind !== 'symbol' || !isBridgeTimeout(error)) return text;
  return `${text} LIB_Symbol.getDocumentSource is documented not to settle in EasyEDA Pro API 0.4.33; symbol sources are unavailable until a version that resolves it. Footprint sources are unaffected.`;
}

async function readSource(ctx: ToolContext, kind: SourceKind, uuid: string, libraryUuid: string) {
  const value = await callNative(
    ctx,
    `${SOURCE_CLASS[kind]}.getDocumentSource`,
    [uuid, libraryUuid],
    {
      timeoutMs: READ_TIMEOUT_MS,
    },
  );
  return typeof value === 'string' ? value : undefined;
}

// ═════════════════════════════════════════════════════════════════════════════
// easyeda_library_get_source
// ═════════════════════════════════════════════════════════════════════════════

const DELIVERIES = ['file', 'inline', 'both'] as const;
type Delivery = (typeof DELIVERIES)[number];

const getSourceInput = z.object({
  kind: z.enum(SOURCE_KINDS).describe('footprint (efoo) or symbol (esym).'),
  uuid: uuidSchema.describe('Footprint or symbol UUID.'),
  libraryUuid: uuidSchema.describe('Library that owns the item.'),
  delivery: z
    .enum(DELIVERIES)
    .optional()
    .describe(
      'file writes into the artifact folder; inline returns text up to 256 KiB; both does both.',
    ),
});
type GetSourceInput = z.infer<typeof getSourceInput>;

const getSourceOutput = z.object({
  success: z.boolean(),
  kind: z.enum(SOURCE_KINDS),
  uuid: z.string(),
  libraryUuid: z.string(),
  delivery: z.enum(DELIVERIES),
  sha256: z.string().optional(),
  byteLength: z.number().optional(),
  format: z.enum(['json', 'ndjson', 'text']).optional(),
  filePath: z.string().optional(),
  relativePath: z.string().optional(),
  source: z.string().optional(),
  errorCode: z.string().optional(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  evidence: nativeEvidenceSchema,
});
type GetSourceOutput = z.infer<typeof getSourceOutput>;

type GetSourceBase = Pick<GetSourceOutput, 'kind' | 'uuid' | 'libraryUuid' | 'delivery'>;
type GetSourceFacts = Pick<GetSourceOutput, 'sha256' | 'byteLength' | 'format'>;

function getSourceFailure(
  base: GetSourceBase,
  errorCode: string,
  text: string,
  extra: GetSourceFacts = {},
): GetSourceOutput {
  return {
    ...base,
    ...extra,
    success: false,
    errorCode,
    errors: [text],
    warnings: [],
    evidence: EVIDENCE,
  };
}

function deliverInline(delivery: Delivery, bytes: number, text: string, warnings: string[]) {
  if (delivery === 'file') return {};
  if (bytes <= INLINE_SOURCE_LIMIT_BYTES) return { source: text };
  if (delivery === 'both')
    warnings.push(
      `Source is larger than ${INLINE_SOURCE_LIMIT_BYTES} bytes; returned as a file only.`,
    );
  return {};
}

async function handleGetSource(ctx: ToolContext, raw: unknown): Promise<GetSourceOutput> {
  const input: GetSourceInput = getSourceInput.parse(raw);
  const delivery: Delivery = input.delivery ?? (isHosted(ctx) ? 'inline' : 'file');
  const base: GetSourceBase = {
    kind: input.kind,
    uuid: input.uuid,
    libraryUuid: input.libraryUuid,
    delivery,
  };
  if (delivery !== 'inline' && isHosted(ctx))
    return getSourceFailure(
      base,
      'HOSTED_FILE_UNSUPPORTED',
      'A remote relay cannot write server files; use delivery inline.',
    );
  let text: string | undefined;
  try {
    text = await readSource(ctx, input.kind, input.uuid, input.libraryUuid);
  } catch (error) {
    return getSourceFailure(base, failureCode(error), sourceReadErrorText(input.kind, error));
  }
  if (text === undefined)
    return getSourceFailure(
      base,
      'SOURCE_NOT_FOUND',
      'getDocumentSource returned no source for this item.',
    );
  const sha256 = sha256Hex(text);
  const byteLength = utf8ByteLength(text);
  const facts = { sha256, byteLength, format: detectSourceFormat(text) };
  if (delivery === 'inline' && byteLength > INLINE_SOURCE_LIMIT_BYTES)
    return getSourceFailure(
      base,
      'SOURCE_TOO_LARGE_FOR_INLINE',
      `Source is ${byteLength} bytes; inline delivery is limited to ${INLINE_SOURCE_LIMIT_BYTES}. Use delivery file.`,
      facts,
    );
  const warnings: string[] = [];
  let written: WrittenFile | undefined;
  if (delivery !== 'inline') {
    const result = writeSourceArtifact(
      ctx,
      sourceArtifactName(input.kind, input.uuid, 'source', sha256, new Date()),
      text,
    );
    if (isRefusal(result)) return getSourceFailure(base, result.code, result.message, facts);
    written = result;
  }
  return {
    ...base,
    ...facts,
    success: true,
    ...(written ?? {}),
    ...deliverInline(delivery, byteLength, text, warnings),
    errors: [],
    warnings,
    evidence: EVIDENCE,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// easyeda_library_update_source
// ═════════════════════════════════════════════════════════════════════════════

const sha256Schema = z.string().regex(/^[0-9a-fA-F]{64}$/, 'Use a 64-character hex SHA-256.');

const updateSourceInput = z
  .object({
    kind: z.enum(SOURCE_KINDS).describe('footprint (efoo) or symbol (esym).'),
    uuid: uuidSchema.describe('Footprint or symbol UUID.'),
    libraryUuid: uuidSchema.describe('Library that owns the item.'),
    sourcePath: z
      .string()
      .trim()
      .min(1)
      .max(260)
      .optional()
      .describe('Replacement source file inside ARTIFACT_DIR, relative to it. Local server only.'),
    source: z.string().min(1).max(MAX_SOURCE_BYTES).optional().describe('Replacement source text.'),
    expectedBaseSha256: sha256Schema.describe(
      'SHA-256 of the current source, from easyeda_library_get_source; refused if it changed.',
    ),
    expectedNewSha256: sha256Schema.optional().describe('Optional SHA-256 of the replacement.'),
    ...writeControls,
  })
  .refine((value) => (value.sourcePath === undefined) !== (value.source === undefined), {
    path: ['sourcePath'],
    message: 'Provide exactly one of sourcePath or source.',
  });
type UpdateSourceInput = z.infer<typeof updateSourceInput>;

const backupSchema = z.object({
  sha256: z.string(),
  filePath: z.string().optional(),
  relativePath: z.string().optional(),
  content: z.string().optional(),
});

const updateSourceOutput = z.object({
  success: z.boolean(),
  status: z.enum([...STATUSES, 'unchanged']),
  ...nativeWriteEnvelopeShape,
  kind: z.enum(SOURCE_KINDS),
  uuid: z.string(),
  libraryUuid: z.string(),
  baseSha256: z.string().optional(),
  newSha256: z.string().optional(),
  afterSha256: z.string().optional(),
  byteLength: z.number().optional(),
  diff: z.unknown().optional(),
  backup: backupSchema.optional(),
  errorCode: z.string().optional(),
  warnings: z.array(z.string()),
  hint: z.string().optional(),
});
type UpdateSourceOutput = z.infer<typeof updateSourceOutput>;
type Backup = z.infer<typeof backupSchema>;

interface SourcePlan {
  input: UpdateSourceInput;
  base: string;
  baseSha256: string;
  next: string;
  newSha256: string;
  diff: SourceComparison;
}

type UpdateExtras = Partial<
  Pick<
    UpdateSourceOutput,
    'baseSha256' | 'newSha256' | 'afterSha256' | 'byteLength' | 'diff' | 'backup'
  >
>;

function updateOutputOf(
  input: UpdateSourceInput,
  verdict: Verdict,
  extras: UpdateExtras = {},
  preview = false,
): UpdateSourceOutput {
  return {
    ...envelope(input.mode, verdict, preview),
    kind: input.kind,
    uuid: input.uuid,
    libraryUuid: input.libraryUuid,
    ...extras,
  };
}

function frameBytes(input: UpdateSourceInput, text: string): number {
  const path = `${SOURCE_CLASS[input.kind]}.updateDocumentSource`;
  return Buffer.byteLength(
    JSON.stringify({ path, args: [input.uuid, input.libraryUuid, text] }),
    'utf8',
  );
}

function loadReplacement(ctx: ToolContext, input: UpdateSourceInput): string | Refusal {
  const limit = Math.min(MAX_SOURCE_BYTES, payloadLimit(ctx));
  const text = input.source ?? readSourceFile(ctx, input.sourcePath ?? '', limit);
  if (isRefusal(text)) return text;
  const problems = validateSourceText(text);
  if (problems.length > 0) return { code: 'SOURCE_INVALID', message: problems.join(' ') };
  const sha = sha256Hex(text);
  if (input.expectedNewSha256 !== undefined && input.expectedNewSha256.toLowerCase() !== sha)
    return {
      code: 'SHA256_MISMATCH',
      message: `Replacement SHA-256 is ${sha}, not expectedNewSha256.`,
    };
  const bytes = frameBytes(input, text);
  if (bytes > payloadLimit(ctx))
    return {
      code: 'SOURCE_TOO_LARGE',
      message: `The update request would be ${bytes} bytes; the bridge limit is ${payloadLimit(ctx)}. Raise BRIDGE_MAX_PAYLOAD_SIZE (maximum 10485760) and restart the server.`,
    };
  return text;
}

async function planSourceUpdate(
  ctx: ToolContext,
  input: UpdateSourceInput,
): Promise<SourcePlan | Verdict> {
  const next = loadReplacement(ctx, input);
  if (isRefusal(next)) return refusal(next.code, next.message);
  let base: string | undefined;
  try {
    base = await readSource(ctx, input.kind, input.uuid, input.libraryUuid);
  } catch (error) {
    return refusal(failureCode(error), sourceReadErrorText(input.kind, error));
  }
  if (base === undefined)
    return refusal('SOURCE_UNREADABLE', 'The current source could not be read.');
  const baseSha256 = sha256Hex(base);
  if (baseSha256 !== input.expectedBaseSha256.toLowerCase())
    return refusal(
      'BASE_SHA_MISMATCH',
      `The current source SHA-256 is ${baseSha256}; it changed since it was read. Get the source again.`,
    );
  if (detectSourceFormat(base) !== 'text' && detectSourceFormat(next) === 'text')
    return refusal(
      'SOURCE_FORMAT_MISMATCH',
      'The current source is JSON but the replacement does not parse as JSON.',
    );
  return {
    input,
    base,
    baseSha256,
    next,
    newSha256: sha256Hex(next),
    diff: compareSources(base, next),
  };
}

function planExtras(plan: SourcePlan): UpdateExtras {
  return {
    baseSha256: plan.baseSha256,
    newSha256: plan.newSha256,
    byteLength: utf8ByteLength(plan.next),
    diff: plan.diff,
  };
}

function writeBackup(ctx: ToolContext, plan: SourcePlan): Backup | Refusal {
  const sha256 = plan.baseSha256;
  if (isHosted(ctx)) {
    return utf8ByteLength(plan.base) <= INLINE_SOURCE_LIMIT_BYTES
      ? { sha256, content: plan.base }
      : {
          code: 'BACKUP_UNAVAILABLE',
          message: 'A remote relay cannot keep a server backup of a source this large.',
        };
  }
  const name = sourceArtifactName(plan.input.kind, plan.input.uuid, 'backup', sha256, new Date());
  const written = writeSourceArtifact(ctx, name, plan.base);
  return isRefusal(written)
    ? { code: 'BACKUP_FAILED', message: written.message }
    : { sha256, ...written };
}

async function rereadSource(
  ctx: ToolContext,
  input: UpdateSourceInput,
): Promise<string | undefined> {
  try {
    return await readSource(ctx, input.kind, input.uuid, input.libraryUuid);
  } catch {
    return undefined;
  }
}

async function applySourceUpdate(
  ctx: ToolContext,
  plan: SourcePlan,
  backup: Backup,
): Promise<UpdateSourceOutput> {
  const { input } = plan;
  const extras = { ...planExtras(plan), backup };
  let native: unknown;
  let error: unknown;
  try {
    native = await callNative(
      ctx,
      `${SOURCE_CLASS[input.kind]}.updateDocumentSource`,
      [input.uuid, input.libraryUuid, plan.next],
      { timeoutMs: SOURCE_WRITE_TIMEOUT_MS },
    );
  } catch (caught) {
    if (isUnsent(caught))
      return updateOutputOf(input, refusal(failureCode(caught), errorText(caught)), extras);
    error = caught;
  }
  const after = await rereadSource(ctx, input);
  const verdict = classifySourceUpdate({
    native,
    baseSha256: plan.baseSha256,
    desiredSource: plan.next,
    afterSource: after,
  });
  const readBack = {
    afterSha256: verdict.afterSha256 ?? null,
    ...(verdict.comparison ? { comparison: verdict.comparison } : {}),
  };
  const afterExtras = {
    ...extras,
    ...(verdict.afterSha256 ? { afterSha256: verdict.afterSha256 } : {}),
  };
  if (error !== undefined) {
    const code = isBridgeTimeout(error) ? 'BRIDGE_TIMEOUT' : failureCode(error);
    return updateOutputOf(
      input,
      unknownVerdict(`${code}: ${errorText(error)}`, readBack, code),
      afterExtras,
    );
  }
  return updateOutputOf(
    input,
    {
      writeOutcome: verdict.writeOutcome,
      verified: verdict.verified,
      errorCode: verdict.errorCode,
      errors: verdict.writeOutcome === 'applied' && verdict.verified ? [] : verdict.notes,
      warnings: verdict.writeOutcome === 'applied' && !verdict.verified ? verdict.notes : [],
      readBack,
      ...(verdict.writeOutcome === 'unknown'
        ? {
            hint: `Get the source again before any retry; the backup is at ${backup.relativePath ?? 'the backup field'}.`,
          }
        : {}),
    },
    afterExtras,
  );
}

async function handleUpdateSource(ctx: ToolContext, raw: unknown): Promise<UpdateSourceOutput> {
  const input = updateSourceInput.parse(raw);
  if (input.mode === 'apply' && input.confirmWrite !== true)
    return updateOutputOf(
      input,
      refusal('CONFIRM_WRITE_REQUIRED', 'Apply requires confirmWrite=true.'),
    );
  const plan = await planSourceUpdate(ctx, input);
  if (!('next' in plan)) return updateOutputOf(input, plan);
  if (plan.newSha256 === plan.baseSha256) {
    return {
      ...updateOutputOf(input, { writeOutcome: 'not_attempted' }, planExtras(plan), true),
      status: 'unchanged',
    };
  }
  if (input.mode === 'preview')
    return updateOutputOf(input, { writeOutcome: 'not_attempted' }, planExtras(plan), true);
  const backup = writeBackup(ctx, plan);
  if (isRefusal(backup))
    return updateOutputOf(input, refusal(backup.code, backup.message), planExtras(plan));
  return applySourceUpdate(ctx, plan, backup);
}

// ═════════════════════════════════════════════════════════════════════════════
// Registration
// ═════════════════════════════════════════════════════════════════════════════

/** Library search, item management and source get/update tools. */
export function registerLibraryManageTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  const common = { profile: 'full', group: 'library', version: '1.0.0' } as const;
  const highWrite = {
    ...common,
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
  } as const satisfies Partial<ToolDefinition>;

  registry.register({
    ...common,
    name: 'easyeda_library_search',
    title: 'Search library footprints, symbols, devices and more',
    description:
      'Search footprints, symbols, devices, 3D models, reuse modules or panel libraries by keyword with paging. Read-only. A keyed footprint search that fails or returns nothing falls back to an empty-key scan filtered locally and says so.',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'low',
    sideEffect: 'read-only',
    confirmWrite: false,
    annotations: READ_ANNOTATIONS,
    inputSchema: searchInput,
    outputSchema: searchOutput,
    handler: handleSearch,
  });

  registry.register({
    ...highWrite,
    name: 'easyeda_library_manage_item',
    title: 'Delete, copy or rename a library item',
    description:
      'Preview or delete, copy or rename a library footprint, symbol, device, 3D model, reuse module or panel library. Apply needs confirmWrite; delete also needs confirmName equal to the current name. Every write is read back with get and never retried.',
    evidence: ['pro-api-types', 'inferred'],
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: manageInput,
    outputSchema: manageOutput,
    handler: handleManage,
  });

  registry.register({
    ...common,
    name: 'easyeda_library_get_source',
    title: 'Export a footprint or symbol document source',
    description:
      'Export a footprint or symbol 3.0 document source with its SHA-256 (expectedBaseSha256 for easyeda_library_update_source). delivery file writes a new artifact in ARTIFACT_DIR/library-source; inline returns up to 256 KiB. No design changes. Symbol reads time out on API 0.4.33 (native never settles).',
    evidence: ['pro-api-types'],
    risk: 'low',
    sideEffect: 'artifact-write',
    confirmWrite: false,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: getSourceInput,
    outputSchema: getSourceOutput,
    handler: handleGetSource,
  });

  registry.register({
    ...highWrite,
    name: 'easyeda_library_update_source',
    title: 'Replace a footprint or symbol document source',
    description:
      'Preview or replace the document source of a library footprint or symbol from an artifact file or text. Apply needs confirmWrite and expectedBaseSha256 matching the current source, writes a backup first, then re-reads the source and compares hashes. Symbols need a source read, which times out on API 0.4.33.',
    evidence: ['pro-api-types', 'inferred'],
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: updateSourceInput,
    outputSchema: updateSourceOutput,
    handler: handleUpdateSource,
  });
}
