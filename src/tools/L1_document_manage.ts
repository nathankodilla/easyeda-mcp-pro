import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  isTargetGuardRefusal,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  type NativeCallOptions,
  type WriteOutcome,
} from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import type { ToolContext } from './types.js';

// Stream E: document_manage. Native DMT_Schematic 2567/2603/2691/2725/3000/3027/3063,
// DMT_Pcb 1953/1987/2099, DMT_Board 230/256/351 (pro-api-types@0.4.33). The project tree
// refreshes asynchronously, so every read-back waits for DMT_Project.waitForReady first and
// an unready or unreadable tree is reported as unknown, never as success or absence.

const WRITE_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 15_000;
const LIST_DEPTH = 6;
const PAGE_LIST_DEPTH = 8;

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

const nameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value && !hasControlCharacter(value), {
    message: 'Name must be trimmed and contain no control characters.',
  });
const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w.@-]+$/, 'Use the UUID reported by the project document tools.');

const KINDS = ['schematic', 'schematic_page', 'pcb', 'board'] as const;
const ACTIONS = ['rename', 'copy', 'delete', 'reorder_pages'] as const;
type Kind = (typeof KINDS)[number];
type Action = (typeof ACTIONS)[number];

const inputObject = z.object({
  kind: z.enum(KINDS).describe('Document kind in the open project.'),
  action: z.enum(ACTIONS).describe('rename, copy, delete, or reorder_pages (schematic only).'),
  uuid: idSchema.optional().describe('Target schematic, schematic page or PCB UUID.'),
  boardName: nameSchema.optional().describe('Target board name (kind board only).'),
  newName: nameSchema.optional().describe('New name for action rename.'),
  confirmName: z
    .string()
    .max(128)
    .optional()
    .describe('Delete only: must equal the current document name exactly for mode apply.'),
  targetBoardName: nameSchema
    .optional()
    .describe('Copy of a schematic or PCB: existing board that owns the copy.'),
  targetSchematicUuid: idSchema
    .optional()
    .describe('Copy of a schematic page: destination schematic. Defaults to the source parent.'),
  pageOrder: z
    .array(idSchema)
    .min(1)
    .max(200)
    .optional()
    .describe('reorder_pages: every page UUID of the schematic in the new order.'),
  mode: nativeWriteModeSchema
    .default('preview')
    .describe('preview only reads; apply writes and requires confirmWrite=true.'),
  confirmWrite: z.boolean().optional().describe('Must be true for mode=apply.'),
  writeMode: writeModeSchema.optional(),
});
type Input = z.infer<typeof inputObject>;

type Field =
  | 'uuid'
  | 'boardName'
  | 'newName'
  | 'confirmName'
  | 'targetBoardName'
  | 'targetSchematicUuid'
  | 'pageOrder';

/** Which optional fields each (kind, action) accepts. */
const FIELD_ALLOWED: Record<Field, (input: Input) => boolean> = {
  uuid: (input) => input.kind !== 'board',
  boardName: (input) => input.kind === 'board',
  newName: (input) => input.action === 'rename',
  confirmName: (input) => input.action === 'delete',
  targetBoardName: (input) =>
    input.action === 'copy' && (input.kind === 'schematic' || input.kind === 'pcb'),
  targetSchematicUuid: (input) => input.action === 'copy' && input.kind === 'schematic_page',
  pageOrder: (input) => input.action === 'reorder_pages',
};

/** Fields that must be present for a (kind, action). */
function requiredFields(input: Input): Field[] {
  const fields: Field[] = [input.kind === 'board' ? 'boardName' : 'uuid'];
  if (input.action === 'rename') fields.push('newName');
  if (input.action === 'reorder_pages') fields.push('pageOrder');
  if (input.action === 'delete' && input.mode === 'apply') fields.push('confirmName');
  return fields;
}

const inputSchema = inputObject.superRefine((value, ctx) => {
  const record: Rec = value;
  for (const field of Object.keys(FIELD_ALLOWED) as Field[]) {
    if (record[field] !== undefined && !FIELD_ALLOWED[field](value))
      ctx.addIssue({ code: 'custom', path: [field], message: `Not used here.` });
  }
  for (const field of requiredFields(value)) {
    if (record[field] === undefined)
      ctx.addIssue({ code: 'custom', path: [field], message: `Required here.` });
  }
  if (value.action === 'reorder_pages' && value.kind !== 'schematic')
    ctx.addIssue({
      code: 'custom',
      path: ['kind'],
      message: 'reorder_pages needs kind schematic.',
    });
  if (value.pageOrder && new Set(value.pageOrder).size !== value.pageOrder.length)
    ctx.addIssue({ code: 'custom', path: ['pageOrder'], message: 'Page UUIDs must be unique.' });
});

// ── Output ───────────────────────────────────────────────────────────────────

const STATUSES = [
  'preview',
  'applied',
  'unverified',
  'rejected',
  'not_applied',
  'unknown',
] as const;
const refSchema = z.object({ id: z.string().optional(), name: z.string().optional() });
const outputSchema = z.object({
  success: z.boolean(),
  status: z.enum(STATUSES),
  ...nativeWriteEnvelopeShape,
  kind: z.enum(KINDS),
  action: z.enum(ACTIONS),
  target: refSchema.optional(),
  result: refSchema.optional(),
  projectUuid: z.string().optional(),
  errorCode: z.string().optional(),
  warnings: z.array(z.string()),
  plan: z.object({ nativeCall: z.string(), args: z.array(z.unknown()) }).optional(),
  hint: z.string().optional(),
});
type Output = z.infer<typeof outputSchema>;

interface Verdict {
  writeOutcome: WriteOutcome;
  verified?: boolean;
  errorCode?: string;
  errors?: string[];
  warnings?: string[];
  result?: { id?: string; name?: string };
  readBack?: unknown;
  hint?: string;
}

function statusOf(verdict: Verdict): Output['status'] {
  if (verdict.writeOutcome === 'applied')
    return verdict.verified === true ? 'applied' : 'unverified';
  if (verdict.writeOutcome === 'not_attempted') return 'rejected';
  return verdict.writeOutcome;
}

interface Base {
  input: Input;
  projectUuid?: string;
  target?: Rec;
  plan?: NativeCall;
}

function buildOutput(base: Base, verdict: Verdict, preview = false): Output {
  const verified = verdict.writeOutcome === 'applied' && verdict.verified === true;
  const targetName = base.target ? nameOf(base.input.kind, base.target) : undefined;
  return {
    success: preview ? (verdict.errors ?? []).length === 0 : verified,
    status: preview ? 'preview' : statusOf(verdict),
    ...nativeWriteEnvelope({
      mode: base.input.mode,
      writeOutcome: verdict.writeOutcome,
      verified,
      readBack: verdict.readBack,
      errors: verdict.errors,
    }),
    kind: base.input.kind,
    action: base.input.action,
    target: { id: targetId(base.input), ...(targetName ? { name: targetName } : {}) },
    ...(verdict.result ? { result: verdict.result } : {}),
    ...(base.projectUuid ? { projectUuid: base.projectUuid } : {}),
    ...(verdict.errorCode ? { errorCode: verdict.errorCode } : {}),
    warnings: verdict.warnings ?? [],
    ...(base.plan ? { plan: { nativeCall: base.plan.path, args: base.plan.args } } : {}),
    ...(verdict.hint ? { hint: verdict.hint } : {}),
  };
}

function rejected(base: Base, errorCode: string, text: string, warnings?: string[]): Output {
  return buildOutput(base, {
    writeOutcome: 'not_attempted',
    errorCode,
    errors: [text],
    warnings,
  });
}

// ── Kind table ───────────────────────────────────────────────────────────────

interface NativeCall {
  path: string;
  args: unknown[];
}

interface KindSpec {
  listPath: string;
  idOf(item: Rec): string | undefined;
  /** UUIDs that, when focused, make deleting this item unsafe; undefined when malformed. */
  protectedIds(item: Rec): string[] | undefined;
  rename(id: string, name: string): NativeCall;
  copy(id: string, input: Input, item: Rec): NativeCall;
  remove(id: string): NativeCall;
  copyMismatches(input: Input, source: Rec, copy: Rec): string[];
}

const TRUNCATED = new Set(['[MaxDepth]', '[Circular]']);

/**
 * An observed identity: non-blank, not truncated by the serializer, and not the `ERROR: ...`
 * string the extension substitutes for a throwing getter (api-introspection.ts).
 */
function observedId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || TRUNCATED.has(value)) return undefined;
  return value.startsWith('ERROR:') ? undefined : value;
}

function uniqueIds(ids: ReadonlyArray<string | undefined>): string[] | undefined {
  if (!ids.every((id) => id !== undefined)) return undefined;
  return new Set(ids).size === ids.length ? (ids as string[]) : undefined;
}

/** Page UUIDs of a schematic record; undefined when the page list or any entry is malformed
 * or duplicated, so it can establish neither which pages exist nor that they survived. */
function pageIds(schematic: unknown): string[] | undefined {
  if (!isRec(schematic) || !Array.isArray(schematic.page)) return undefined;
  return uniqueIds(schematic.page.map((page) => (isRec(page) ? observedId(page.uuid) : undefined)));
}

/** An absent child is fine; a present child without a UUID is indeterminate. */
function childUuid(item: Rec, key: string): string[] | undefined {
  const child = item[key];
  if (child === undefined || child === null) return [];
  const id = isRec(child) ? observedId(child.uuid) : undefined;
  return id === undefined ? undefined : [id];
}

const uuidOf = (item: Rec): string[] | undefined => {
  const id = observedId(item.uuid);
  return id === undefined ? undefined : [id];
};

function allIds(...parts: Array<string[] | undefined>): string[] | undefined {
  return parts.every((part) => part !== undefined) ? parts.flat() : undefined;
}

/** A board's schematic with its pages and, for a reuse module, its module symbol. */
function boardSchematicIds(schematic: unknown): string[] | undefined {
  if (schematic === undefined || schematic === null) return [];
  if (!isRec(schematic)) return undefined;
  return allIds(uuidOf(schematic), pageIds(schematic), childUuid(schematic, 'cbbSymbol'));
}

function boardProtectedIds(item: Rec): string[] | undefined {
  return allIds(childUuid(item, 'pcb'), boardSchematicIds(item.schematic));
}

function boardMismatch(input: Input, copy: Rec): string[] {
  if (input.targetBoardName === undefined || copy.parentBoardName === input.targetBoardName)
    return [];
  return [`Copy parentBoardName is ${String(copy.parentBoardName)}, not ${input.targetBoardName}.`];
}

const KIND_SPECS: Record<Kind, KindSpec> = {
  schematic: {
    listPath: 'DMT_Schematic.getAllSchematicsInfo',
    idOf: (item) => str(item.uuid),
    // A reuse-module schematic also takes its module symbol with it (d.ts 3006).
    protectedIds: (item) => allIds(uuidOf(item), pageIds(item), childUuid(item, 'cbbSymbol')),
    rename: (id, name) => ({ path: 'DMT_Schematic.modifySchematicName', args: [id, name] }),
    copy: (id, input) => ({
      path: 'DMT_Schematic.copySchematic',
      args: [id, input.targetBoardName],
    }),
    remove: (id) => ({ path: 'DMT_Schematic.deleteSchematic', args: [id] }),
    copyMismatches: (input, _source, copy) => boardMismatch(input, copy),
  },
  schematic_page: {
    listPath: 'DMT_Schematic.getAllSchematicPagesInfo',
    idOf: (item) => str(item.uuid),
    protectedIds: uuidOf,
    rename: (id, name) => ({ path: 'DMT_Schematic.modifySchematicPageName', args: [id, name] }),
    // Without a target the native copy uses the *focused* schematic; always pass one.
    copy: (id, input, item) => ({
      path: 'DMT_Schematic.copySchematicPage',
      args: [id, input.targetSchematicUuid ?? str(item.parentSchematicUuid)],
    }),
    remove: (id) => ({ path: 'DMT_Schematic.deleteSchematicPage', args: [id] }),
    copyMismatches: (input, source, copy) => {
      const want = input.targetSchematicUuid ?? source.parentSchematicUuid;
      return copy.parentSchematicUuid === want
        ? []
        : [`Copy parentSchematicUuid is ${String(copy.parentSchematicUuid)}, not ${String(want)}.`];
    },
  },
  pcb: {
    listPath: 'DMT_Pcb.getAllPcbsInfo',
    idOf: (item) => str(item.uuid),
    protectedIds: uuidOf,
    rename: (id, name) => ({ path: 'DMT_Pcb.modifyPcbName', args: [id, name] }),
    copy: (id, input) => ({ path: 'DMT_Pcb.copyPcb', args: [id, input.targetBoardName] }),
    remove: (id) => ({ path: 'DMT_Pcb.deletePcb', args: [id] }),
    copyMismatches: (input, _source, copy) => boardMismatch(input, copy),
  },
  board: {
    listPath: 'DMT_Board.getAllBoardsInfo',
    idOf: (item) => str(item.name),
    protectedIds: boardProtectedIds,
    rename: (id, name) => ({ path: 'DMT_Board.modifyBoardName', args: [id, name] }),
    copy: (id) => ({ path: 'DMT_Board.copyBoard', args: [id] }),
    remove: (id) => ({ path: 'DMT_Board.deleteBoard', args: [id] }),
    copyMismatches: () => [],
  },
};

function targetId(input: Input): string {
  return input.uuid ?? input.boardName ?? '';
}

function nameOf(_kind: Kind, item: Rec): string | undefined {
  return str(item.name);
}

function findById(kind: Kind, items: readonly Rec[] | undefined, id: string): Rec | undefined {
  return items?.find((item) => KIND_SPECS[kind].idOf(item) === id);
}

/** Identity fields every row of a listing must carry; the first one is the unique key. */
const ROW_KEYS: Record<string, readonly string[]> = {
  'DMT_Schematic.getAllSchematicsInfo': ['uuid'],
  'DMT_Schematic.getAllSchematicPagesInfo': ['uuid', 'parentSchematicUuid'],
  'DMT_Pcb.getAllPcbsInfo': ['uuid'],
  'DMT_Board.getAllBoardsInfo': ['name'],
};

function validRow(row: unknown, keys: readonly string[]): row is Rec {
  return isRec(row) && keys.every((key) => observedId(row[key]) !== undefined);
}

/**
 * A listing is evidence only when every row carries its identity: a malformed, truncated or
 * duplicated row makes the whole inventory unreadable, never proof of absence.
 */
async function listItems(ctx: ToolContext, path: string, depth = LIST_DEPTH): Promise<Rec[]> {
  const value = await callNative(ctx, path, [], { maxDepth: depth });
  if (!Array.isArray(value)) throw new Error(`${path} returned no list.`);
  const keys = ROW_KEYS[path] ?? ['uuid'];
  if (!value.every((row) => validRow(row, keys)))
    throw new Error(`${path} returned a malformed row; the inventory is unreadable.`);
  const rows = [...(value as Rec[])];
  if (new Set(rows.map((row) => row[keys[0] ?? 'uuid'])).size !== rows.length)
    throw new Error(`${path} returned duplicate identities; the inventory is unreadable.`);
  return rows;
}

/**
 * Readers degrade an ordinary failure to "unreadable", but a timeout stays typed: it is
 * rethrown so the caller stops making native calls (refused before a write, unknown after).
 */
function unlessTimeout(error: unknown): undefined {
  if (isBridgeTimeout(error)) throw error;
  return undefined;
}

/** The current project UUID; undefined when unreadable. Throws on a timeout. */
async function currentProjectUuid(ctx: ToolContext): Promise<string | undefined> {
  try {
    const info = await callNative(ctx, 'DMT_Project.getCurrentProjectInfo', [], { maxDepth: 2 });
    return isRec(info) ? observedId(info.uuid) : undefined;
  } catch (error) {
    return unlessTimeout(error);
  }
}

/** Wait for the asynchronous project tree; anything but an explicit true is "not ready".
 * Throws on a timeout. */
async function waitReady(ctx: ToolContext, projectUuid: string | undefined): Promise<boolean> {
  try {
    const args = projectUuid ? [projectUuid, READY_TIMEOUT_MS] : [];
    const ready = await callNative(ctx, 'DMT_Project.waitForReady', args, {
      timeoutMs: READY_TIMEOUT_MS + 5_000,
    });
    return ready === true;
  } catch (error) {
    unlessTimeout(error);
    return false;
  }
}

// ── Preflight ────────────────────────────────────────────────────────────────

/** The complete set of documents a delete may remove, resolved before the focus check. */
interface DeletionPlan {
  /** Every UUID the delete may remove (target, its children, possible counterparts). */
  ids: string[];
  /** Counterpart listing kind (reuse-module schematic/PCB pair), if any. */
  counterpartKind?: Kind;
  /** Pre-delete counterpart rows that may be linked to the target. */
  linked: Rec[];
}

interface Context extends Base {
  target: Rec;
  before: Rec[];
  /** Delete only: resolved in preflight; focus is checked against it right before dispatch. */
  deletion?: DeletionPlan;
  /** Ordered page records of the target schematic (reorder_pages only). */
  pages?: Rec[];
  warnings: string[];
  /** Board writes only: extension guard options pinning the write to `projectUuid`. */
  guard?: NativeCallOptions;
}

type Check = { code: string; text: string } | undefined;

type Refusal = NonNullable<Check>;
type Focus = { uuid: string; documentType: unknown } | { check: Refusal };

const focusUnknown = (text: string): Refusal => ({ code: 'FOCUSED_DOCUMENT_UNKNOWN', text });

const PREFLIGHT_TIMEOUT = 'PREFLIGHT_TIMEOUT';

async function readFocus(ctx: ToolContext): Promise<Focus> {
  let info: unknown;
  try {
    info = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', [], { maxDepth: 2 });
  } catch (error) {
    if (isBridgeTimeout(error))
      return {
        check: { code: PREFLIGHT_TIMEOUT, text: `Focus read timed out: ${message(error)}` },
      };
    return { check: focusUnknown(`Focused document unreadable: ${message(error)}`) };
  }
  const uuid = isRec(info) ? observedId(info.uuid) : undefined;
  if (!isRec(info) || uuid === undefined) {
    return {
      check: focusUnknown(
        'The focused document has no readable UUID, so it cannot be compared with the target; focus another document and retry.',
      ),
    };
  }
  return { uuid, documentType: info.documentType };
}

/**
 * Native deleteSchematic/deletePcb also delete the linked counterpart and the reuse-module
 * symbol when the document belongs to a reuse module (d.ts 2079, 3006). The link is the
 * same-name module symbol in the project library, which no listing proves absent, so every
 * counterpart that *could* be linked (same name, or same parent board) is protected too.
 */
const REUSE_COUNTERPART: Partial<Record<Kind, Kind>> = { schematic: 'pcb', pcb: 'schematic' };

/** EDMT_EditorDocumentType.SYMBOL_CBB: a reuse-module symbol editor tab. */
const SYMBOL_CBB_DOCUMENT = 17;

function sameNameIgnoringCase(left: unknown, right: unknown): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase()
  );
}

function mayBeLinked(target: Rec, other: Rec): boolean {
  const board = str(target.parentBoardName);
  return (
    sameNameIgnoringCase(target.name, other.name) ||
    (board !== undefined && other.parentBoardName === board)
  );
}

/** A non-blank, untruncated string. */
function cleanText(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '' && !TRUNCATED.has(value);
}

/**
 * Relationship fields the counterpart match depends on: a non-blank name and, when present,
 * a non-blank board identity (d.ts IDMT_SchematicItem / IDMT_PcbItem). A row without them
 * (for example UUID-only) cannot be ruled out as linked, so it is malformed (review R5 #6).
 */
function relationFieldsValid(row: Rec): boolean {
  const board = row.parentBoardName;
  return cleanText(row.name) && (board === undefined || board === null || cleanText(board));
}

const LINKS_UNKNOWN = 'LINKED_DOCUMENTS_UNKNOWN';

/**
 * Resolve every UUID a delete may remove, before any focus check. Throws (refused as
 * LINKED_DOCUMENTS_UNKNOWN) when the counterpart listing is unreadable or any involved
 * record lacks its relationship fields; undefined when a record lists malformed children.
 */
async function resolveDeletion(
  ctx: ToolContext,
  kind: Kind,
  target: Rec,
): Promise<DeletionPlan | undefined> {
  const own = KIND_SPECS[kind].protectedIds(target);
  const other = REUSE_COUNTERPART[kind];
  if (other === undefined) return own && { ids: own, linked: [] };
  if (!relationFieldsValid(target))
    throw new Error('the target lacks a readable name or board identity.');
  const rows = await listItems(ctx, KIND_SPECS[other].listPath);
  if (!rows.every(relationFieldsValid))
    throw new Error(
      `${KIND_SPECS[other].listPath} returned a row without a name or board identity.`,
    );
  const linked = rows.filter((row) => mayBeLinked(target, row));
  const ids = allIds(own, ...linked.map((row) => KIND_SPECS[other].protectedIds(row)));
  return ids && { ids, counterpartKind: other, linked };
}

/** Focus against an already resolved deletion set; read immediately before use. */
async function focusAgainst(ctx: ToolContext, kind: Kind, deletion: DeletionPlan): Promise<Check> {
  const focus = await readFocus(ctx);
  if ('check' in focus) return focus.check;
  if (REUSE_COUNTERPART[kind] && focus.documentType === SYMBOL_CBB_DOCUMENT)
    return {
      code: 'TARGET_IS_FOCUSED',
      text: 'A reuse-module symbol is focused and deleting this document may delete it; focus another document first.',
    };
  return deletion.ids.includes(focus.uuid)
    ? {
        code: 'TARGET_IS_FOCUSED',
        text: 'The target, one of its pages, or a document its delete may also remove (reuse-module counterpart) is focused; focus another document first.',
      }
    : undefined;
}

async function resolveDeletionCheck(ctx: ToolContext, c: Context): Promise<Check> {
  let deletion: DeletionPlan | undefined;
  try {
    deletion = await resolveDeletion(ctx, c.input.kind, c.target);
  } catch (error) {
    return {
      code: isBridgeTimeout(error) ? PREFLIGHT_TIMEOUT : LINKS_UNKNOWN,
      text: `Documents this delete may also remove could not be resolved: ${message(error)}`,
    };
  }
  if (deletion === undefined)
    return focusUnknown(
      'The target or a possibly linked document lists malformed children, so focus protection cannot be checked.',
    );
  c.deletion = deletion;
  return undefined;
}

function hasTruncation(value: unknown): boolean {
  if (value === '[MaxDepth]' || value === '[Circular]') return true;
  if (Array.isArray(value)) return value.some(hasTruncation);
  return isRec(value) && Object.values(value).some(hasTruncation);
}

/** Bridge descriptors (`__class`) are refused as call arguments; strip them. */
function plainData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainData);
  if (!isRec(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.startsWith('__'))
      .map(([key, nested]) => [key, plainData(nested)]),
  );
}

async function schematicPages(ctx: ToolContext, schematicUuid: string): Promise<Rec[]> {
  const pages = await listItems(ctx, 'DMT_Schematic.getAllSchematicPagesInfo', PAGE_LIST_DEPTH);
  return pages.filter((page) => page.parentSchematicUuid === schematicUuid);
}

const idsOfPages = (pages: readonly Rec[]): string[] => pages.map((page) => String(page.uuid));

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

async function reorderPreflight(ctx: ToolContext, c: Context): Promise<Check> {
  const pages = await schematicPages(ctx, targetId(c.input));
  const current = idsOfPages(pages);
  const wanted = c.input.pageOrder ?? [];
  if (hasTruncation(pages))
    return { code: 'PREFLIGHT_FAILED', text: 'Schematic page records were truncated.' };
  if (wanted.length !== current.length || !wanted.every((id) => current.includes(id)))
    return {
      code: 'PAGE_ORDER_INVALID',
      text: `pageOrder must list exactly these pages: ${current.join(', ')}.`,
    };
  if (sameOrder(current, wanted))
    return { code: 'NO_CHANGE', text: 'pageOrder equals the current order.' };
  c.pages = pages;
  return undefined;
}

function renamePreflight(c: Context): Check {
  const newName = c.input.newName ?? '';
  if (nameOf(c.input.kind, c.target) === newName)
    return { code: 'NO_CHANGE', text: 'newName equals the current name.' };
  if (c.input.kind === 'board' && c.before.some((board) => board.name === newName))
    return { code: 'NAME_IN_USE', text: `A board named ${newName} already exists.` };
  return undefined;
}

async function copyPreflight(ctx: ToolContext, c: Context): Promise<Check> {
  if (c.input.targetBoardName !== undefined) {
    const boards = await listItems(ctx, KIND_SPECS.board.listPath);
    if (!boards.some((board) => board.name === c.input.targetBoardName))
      return { code: 'REFERENCE_NOT_FOUND', text: `Board ${c.input.targetBoardName} not found.` };
  }
  if (c.input.targetSchematicUuid !== undefined) {
    const schematics = await listItems(ctx, KIND_SPECS.schematic.listPath);
    if (!findById('schematic', schematics, c.input.targetSchematicUuid))
      return { code: 'REFERENCE_NOT_FOUND', text: 'targetSchematicUuid was not found.' };
  }
  return undefined;
}

/**
 * The complete deletion set is resolved first. Preview checks focus against it here; apply
 * checks focus once, immediately before the native delete (see apply).
 */
async function deletePreflight(ctx: ToolContext, c: Context): Promise<Check> {
  const unresolved = await resolveDeletionCheck(ctx, c);
  if (unresolved) return unresolved;
  if (c.input.mode === 'preview' && c.deletion) {
    const focus = await focusAgainst(ctx, c.input.kind, c.deletion);
    if (focus) return focus;
  }
  const current = nameOf(c.input.kind, c.target);
  if (c.input.confirmName === current) return undefined;
  const text = `confirmName must equal the current name ${JSON.stringify(current ?? '')}.`;
  if (c.input.mode === 'apply') return { code: 'CONFIRM_NAME_MISMATCH', text };
  c.warnings.push(`Apply will need confirmName. ${text}`);
  return undefined;
}

const DELETE_WARNINGS: Partial<Record<Kind, string>> = {
  schematic:
    'Deleting a schematic linked to a reuse module also deletes its linked PCB and module symbol.',
  pcb: 'Deleting a PCB linked to a reuse module also deletes its linked schematic and module symbol.',
  board: 'Deleting a board removes the board grouping; check its schematic and PCB afterwards.',
};

const PREFLIGHT: Record<Action, (ctx: ToolContext, c: Context) => Promise<Check> | Check> = {
  rename: (_ctx, c) => renamePreflight(c),
  copy: copyPreflight,
  delete: deletePreflight,
  reorder_pages: reorderPreflight,
};

function planFor(c: Context): NativeCall {
  const spec = KIND_SPECS[c.input.kind];
  const id = targetId(c.input);
  if (c.input.action === 'rename') return spec.rename(id, c.input.newName ?? '');
  if (c.input.action === 'copy') return spec.copy(id, c.input, c.target);
  if (c.input.action === 'delete') return spec.remove(id);
  const byId = new Map((c.pages ?? []).map((page) => [String(page.uuid), page]));
  const ordered = (c.input.pageOrder ?? []).map((pageId) => plainData(byId.get(pageId)));
  return { path: 'DMT_Schematic.reorderSchematicPages', args: [id, ordered] };
}

function preflightFailureCode(error: unknown): string {
  if (isBridgeTimeout(error)) return PREFLIGHT_TIMEOUT;
  return isNativeUnavailable(error) ? 'NATIVE_API_UNAVAILABLE' : 'PREFLIGHT_FAILED';
}

/** Any preflight failure, a timeout included, refuses the write before it is sent. */
function preflightFailure(base: Base, error: unknown, warnings?: string[]): Output {
  return rejected(base, preflightFailureCode(error), message(error), warnings);
}

// ── Board project pin ────────────────────────────────────────────────────────
// DMT_Board.{modifyBoardName,copyBoard,deleteBoard} address a board by *name* in whatever
// project is current; the native API takes no project argument. The write is therefore
// pinned to the project captured at preflight in two layers:
// 1. When a PCB or schematic page of that project is focused, the call carries
//    expectedProjectUuid + that document UUID, so the extension guard
//    (document-target-guard.ts) re-reads the focused document/project right before the
//    native call and refuses on any change (TARGET_*_MISMATCH -> not_attempted).
// 2. In every case the current project is re-read immediately before the write and a
//    mismatch is refused with not_attempted.
// Residual race (documented, not closable from here): a project switch between the last
// identity read and the native call itself (inside the extension for layer 1, one bridge
// round-trip for layer 2 alone) is not detected. The post-write read-back is scoped by
// re-reading the project after listing; a changed project makes the outcome unknown.

/** Throws on a timeout; any other unreadable focus leaves the write unanchored. */
async function boardGuard(ctx: ToolContext, projectUuid: string): Promise<NativeCallOptions> {
  const info = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', [], {
    maxDepth: 2,
  }).catch(unlessTimeout);
  const guard: NativeCallOptions = { expectedProjectUuid: projectUuid };
  if (!isRec(info) || info.parentProjectUuid !== projectUuid || !observedId(info.uuid)) return {};
  if (info.documentType === 3) return { ...guard, expectedPcbUuid: String(info.uuid) };
  if (info.documentType === 1) return { ...guard, expectedSchematicPageUuid: String(info.uuid) };
  return {};
}

const UNANCHORED_BOARD_WARNING =
  'No PCB or schematic page of this project is focused, so the board write is pinned to the project only by a re-check just before the write; a project switch inside that window is not detected.';

/** Board apply only: throws on a guard-read timeout (refused by the caller). */
async function pinBoardProject(ctx: ToolContext, c: Context): Promise<void> {
  if (c.input.kind !== 'board' || c.input.mode !== 'apply' || c.projectUuid === undefined) return;
  c.guard = await boardGuard(ctx, c.projectUuid);
  if (c.guard.expectedProjectUuid === undefined) c.warnings.push(UNANCHORED_BOARD_WARNING);
}

/**
 * Name-based board writes and every (destructive) delete re-read the project immediately
 * before the write: an unreadable, timed-out or changed project refuses it.
 */
async function projectChanged(ctx: ToolContext, c: Context): Promise<Output | undefined> {
  if (c.input.kind !== 'board' && c.input.action !== 'delete') return undefined;
  let now: string | undefined;
  try {
    now = await currentProjectUuid(ctx);
  } catch (error) {
    return preflightFailure(c, error, c.warnings);
  }
  if (now !== undefined && now === c.projectUuid) return undefined;
  return rejected(
    c,
    'TARGET_PROJECT_MISMATCH',
    `The current project is now ${now ?? 'unreadable'}, not ${String(c.projectUuid)}; write refused.`,
    c.warnings,
  );
}

const PROJECT_UNKNOWN_TEXT =
  'The current project could not be read, so the write cannot be pinned to it or its read-back scoped; nothing was written.';

/** The project identity, read first. Apply refuses without it; a timeout always refuses. */
async function projectBase(ctx: ToolContext, input: Input): Promise<Base | Output> {
  let projectUuid: string | undefined;
  try {
    projectUuid = await currentProjectUuid(ctx);
  } catch (error) {
    return preflightFailure({ input }, error);
  }
  if (input.mode === 'apply' && projectUuid === undefined)
    return rejected({ input }, 'PROJECT_UNKNOWN', PROJECT_UNKNOWN_TEXT);
  return { input, projectUuid };
}

async function actionPreflight(ctx: ToolContext, c: Context): Promise<Output | undefined> {
  try {
    const check = await PREFLIGHT[c.input.action](ctx, c);
    if (check) return rejected(c, check.code, check.text, c.warnings);
    await pinBoardProject(ctx, c);
  } catch (error) {
    return preflightFailure(c, error, c.warnings);
  }
  return undefined;
}

async function preflight(ctx: ToolContext, input: Input): Promise<Context | Output> {
  const base = await projectBase(ctx, input);
  if ('status' in base) return base;
  let before: Rec[];
  try {
    before = await listItems(ctx, KIND_SPECS[input.kind].listPath);
  } catch (error) {
    return preflightFailure(base, error);
  }
  const target = findById(input.kind, before, targetId(input));
  if (!target)
    return rejected(base, 'TARGET_NOT_FOUND', `${input.kind} ${targetId(input)} not found.`);
  const warnings = input.action === 'delete' && DELETE_WARNINGS[input.kind];
  const c: Context = { ...base, target, before, warnings: warnings ? [warnings] : [] };
  const refused = await actionPreflight(ctx, c);
  return refused ?? { ...c, plan: planFor(c) };
}

// ── Apply and verdicts ───────────────────────────────────────────────────────

interface Attempt {
  value?: unknown;
  error?: unknown;
}

interface Observation {
  ready: boolean;
  items?: Rec[];
  pages?: Rec[];
  /** Delete only: the counterpart listing after the delete (unreadable = undefined). */
  linked?: Rec[];
}

/**
 * One read-back pass. An unreadable step degrades to "unreadable" (never absence); a timed-out
 * step throws, so no further native call is made after it.
 */
async function observe(ctx: ToolContext, c: Context): Promise<Observation> {
  const ready = await waitReady(ctx, c.projectUuid);
  if (c.input.action === 'reorder_pages') {
    const pages = await schematicPages(ctx, targetId(c.input)).catch(unlessTimeout);
    return { ready, ...(pages ? { pages } : {}) };
  }
  const items = await listItems(ctx, KIND_SPECS[c.input.kind].listPath).catch(unlessTimeout);
  // A delete may also remove counterparts: their inventory is part of the read-back.
  const other = c.input.action === 'delete' ? c.deletion?.counterpartKind : undefined;
  const linked = other
    ? await listItems(ctx, KIND_SPECS[other].listPath).catch(unlessTimeout)
    : undefined;
  // Scope the listing to the preflight project: a listing of another project, or one whose
  // project cannot be read, proves nothing.
  const now = await currentProjectUuid(ctx);
  if (c.projectUuid === undefined || now !== c.projectUuid) return { ready };
  return { ready, ...(items ? { items } : {}), ...(linked ? { linked } : {}) };
}

const TIMEOUT_SKIPPED =
  'READ_BACK_SKIPPED: the write timed out, so the project tree was not read back; list the documents before any retry.';

const UNKNOWN_HINT =
  'The project tree refreshes asynchronously: list the documents again before any retry. No automatic retry was made.';

function unknownVerdict(text: string, readBack: unknown, errorCode = 'OUTCOME_UNKNOWN'): Verdict {
  return { writeOutcome: 'unknown', errorCode, errors: [text], readBack, hint: UNKNOWN_HINT };
}

function nativeLabel(attempt: Attempt): string {
  if (attempt.error !== undefined) return `threw (${message(attempt.error)})`;
  return attempt.value === false
    ? 'returned false'
    : `returned ${JSON.stringify(attempt.value ?? null)}`;
}

function observedRenameName(c: Context, obs: Observation): string | undefined {
  if (c.input.kind !== 'board') {
    const item = findById(c.input.kind, obs.items, targetId(c.input));
    return item ? nameOf(c.input.kind, item) : undefined;
  }
  const wanted = (c.input.newName ?? '').toLowerCase();
  const renamed = obs.items?.find((board) => str(board.name)?.toLowerCase() === wanted);
  return renamed ? str(renamed.name) : str(findById('board', obs.items, targetId(c.input))?.name);
}

const RENAME_HINTS: Partial<Record<Kind, string>> = {
  schematic:
    'EasyEDA notes that schematic rename only takes effect for an opened schematic; open one of its pages and retry.',
};

function renameVerdict(c: Context, attempt: Attempt, obs: Observation): Verdict {
  const oldName = nameOf(c.input.kind, c.target);
  const newName = c.input.newName ?? '';
  const seen = observedRenameName(c, obs);
  const readBack = { ready: obs.ready, observedName: seen ?? null };
  const matches = seen !== undefined && seen.toLowerCase() === newName.toLowerCase();
  if (attempt.value === true && obs.ready && matches) {
    const warnings = seen === newName ? [] : [`EasyEDA stored the name as ${seen}.`];
    const id = c.input.kind === 'board' ? seen : targetId(c.input);
    return {
      writeOutcome: 'applied',
      verified: true,
      readBack,
      warnings,
      result: { id, name: seen },
    };
  }
  if (attempt.value !== true && obs.ready && seen !== undefined && seen === oldName) {
    return {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_RENAME_FAILED',
      errors: [`Native rename ${nativeLabel(attempt)} and the name is unchanged.`],
      readBack,
      hint: RENAME_HINTS[c.input.kind],
    };
  }
  return unknownVerdict(
    `Native rename ${nativeLabel(attempt)}; read-back is inconclusive.`,
    readBack,
  );
}

function newIdsOf(c: Context, obs: Observation): string[] {
  const spec = KIND_SPECS[c.input.kind];
  const known = new Set(c.before.map(spec.idOf));
  return (obs.items ?? []).map(spec.idOf).filter((id): id is string => !!id && !known.has(id));
}

/** Every pre-write identity is still listed and nothing was added: full equality. */
function sameIdentities(c: Context, items: readonly Rec[]): boolean {
  const spec = KIND_SPECS[c.input.kind];
  const after = new Set(items.map(spec.idOf));
  return items.length === c.before.length && c.before.every((item) => after.has(spec.idOf(item)));
}

function copyWithoutId(c: Context, attempt: Attempt, obs: Observation, readBack: unknown): Verdict {
  if (obs.ready && obs.items !== undefined && sameIdentities(c, obs.items)) {
    return {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_COPY_FAILED',
      errors: [`Native copy ${nativeLabel(attempt)} and the document listing is unchanged.`],
      readBack,
    };
  }
  return unknownVerdict(
    `Native copy ${nativeLabel(attempt)}; read-back is inconclusive.`,
    readBack,
  );
}

function copyVerdict(c: Context, attempt: Attempt, obs: Observation): Verdict {
  const returned = str(attempt.value);
  const newIds = newIdsOf(c, obs);
  const readBack = {
    ready: obs.ready,
    before: c.before.length,
    after: obs.items?.length ?? null,
    newIds,
  };
  if (returned === undefined) return copyWithoutId(c, attempt, obs, readBack);
  if (findById(c.input.kind, c.before, returned)) {
    // The returned identity existed before the copy (for example the source itself).
    return {
      ...unknownVerdict(
        `Native copy returned ${returned}, which was listed before the copy; no new document is proven.`,
        readBack,
        'COPY_NOT_FRESH',
      ),
      result: { id: returned },
    };
  }
  const copy = findById(c.input.kind, obs.items, returned);
  if (!copy || !obs.ready) {
    return {
      ...unknownVerdict(
        'The copy was not confirmed by the project listing.',
        readBack,
        'READBACK_UNCONFIRMED',
      ),
      result: { id: returned },
    };
  }
  const problems = KIND_SPECS[c.input.kind].copyMismatches(c.input, c.target, copy);
  return {
    writeOutcome: 'applied',
    verified: problems.length === 0,
    errors: problems,
    readBack,
    result: { id: returned, name: nameOf(c.input.kind, copy) },
  };
}

/** Both inventories are readable, duplicate-free and hold exactly the same identities. */
function sameMembers(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  if (left === undefined || right === undefined) return false;
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== left.length || b.size !== right.length || a.size !== b.size) return false;
  return [...a].every((id) => b.has(id)) && [...b].every((id) => a.has(id));
}

/** Fields the counterpart and parent relationships are discovered from (d.ts IDMT_*Item). */
const RELATION_FIELDS = [
  'itemType',
  'name',
  'parentProjectUuid',
  'parentBoardName',
  'parentSchematicUuid',
] as const;

/** An observed relationship value: an absent optional field is null; an `ERROR: ...`,
 * truncated, blank or structured value is unobservable (undefined), never "unchanged". */
function observedField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  return observedId(value);
}

type Relation = [role: string, id: string, fields: Array<string | null>];

/** One typed identity with its relationship fields; a page must name its parent schematic. */
function relationOf(role: string, item: unknown, idKey = 'uuid'): Relation | undefined {
  if (!isRec(item)) return undefined;
  const id = observedId(item[idKey]);
  const fields = RELATION_FIELDS.map((key) => observedField(item[key]));
  if (id === undefined || fields.some((field) => field === undefined)) return undefined;
  if (role === 'page' && fields[RELATION_FIELDS.indexOf('parentSchematicUuid')] === null)
    return undefined;
  return [role, id, fields as Array<string | null>];
}

function joinRelations(...parts: Array<Relation[] | undefined>): Relation[] | undefined {
  return parts.every((part) => part !== undefined) ? parts.flat() : undefined;
}

/** An absent optional child contributes nothing; a present one must be readable. */
function optionalChild(item: Rec, key: string, read: (child: unknown) => Relation[] | undefined) {
  const child = item[key];
  return child === undefined || child === null ? [] : read(child);
}

function one(role: string, item: unknown): Relation[] | undefined {
  const relation = relationOf(role, item);
  return relation && [relation];
}

/** Typed ownership of a reuse-module symbol (d.ts ILIB_SymbolItem): owning library, owning
 * CBB and symbol type are required evidence; libraryType is compared when present. */
const CBB_SYMBOL_OWNERSHIP = ['libraryUuid', 'cbbUuid', 'type', 'name'] as const;
const CBB_SYMBOL_OPTIONAL = ['libraryType'] as const;

/** A reuse-module symbol with its typed ownership; missing ownership evidence is unreadable. */
function cbbSymbolRelation(symbol: unknown): Relation[] | undefined {
  if (!isRec(symbol)) return undefined;
  const id = observedId(symbol.uuid);
  const owned = CBB_SYMBOL_OWNERSHIP.map((key) => observedField(symbol[key]));
  const optional = CBB_SYMBOL_OPTIONAL.map((key) => observedField(symbol[key]));
  if (id === undefined || owned.some((field) => field === undefined || field === null))
    return undefined;
  if (optional.some((field) => field === undefined)) return undefined;
  return [['cbbSymbol', id, [...owned, ...optional] as Array<string | null>]];
}

/** A schematic, every page with its parent schematic, and its reuse-module symbol. */
function schematicRelations(item: unknown): Relation[] | undefined {
  if (!isRec(item) || !Array.isArray(item.page)) return undefined;
  return joinRelations(
    one('schematic', item),
    ...item.page.map((page) => one('page', page)),
    optionalChild(item, 'cbbSymbol', cbbSymbolRelation),
  );
}

/** Typed child identities and parent relationships of one listed row, recursively. */
const RELATIONS: Record<Kind, (item: Rec) => Relation[] | undefined> = {
  schematic: schematicRelations,
  schematic_page: (item) => one('page', item),
  pcb: (item) => one('pcb', item),
  // Board members keep their roles: a PCB and schematic swapping places is a change.
  board: (item) => {
    const board = relationOf('board', item, 'name');
    return joinRelations(
      board && [board],
      optionalChild(item, 'pcb', (pcb) => one('pcb', pcb)),
      optionalChild(item, 'schematic', schematicRelations),
    );
  },
};

/** Readable, with unique typed identities, and exactly the same relations on both sides. */
function sameRelationTree(kind: Kind, before: Rec, now: Rec): boolean {
  const keys = (row: Rec) => {
    const relations = RELATIONS[kind](row);
    if (!relations) return undefined;
    const ids = relations.map(([role, id]) => JSON.stringify([role, id]));
    return new Set(ids).size === ids.length ? relations.map((r) => JSON.stringify(r)) : undefined;
  };
  return sameMembers(keys(before), keys(now));
}

/** The row is still listed with the same relationship fields and exactly the same typed
 * children and their parent relationships (pages, module symbol, board members). */
function rowPreserved(kind: Kind, before: Rec, after: readonly Rec[] | undefined): boolean {
  const spec = KIND_SPECS[kind];
  const id = spec.idOf(before);
  const now = id === undefined ? undefined : findById(kind, after, id);
  return now !== undefined && sameRelationTree(kind, before, now);
}

/** The counterpart rows that may be linked to the target now, recomputed from the post-delete
 * listing; undefined when a row cannot be ruled out (missing relationship fields). */
function linkedNow(target: Rec, rows: readonly Rec[]): Rec[] | undefined {
  return rows.every(relationFieldsValid)
    ? rows.filter((row) => mayBeLinked(target, row))
    : undefined;
}

/**
 * Every affected inventory equals its pre-delete state: the target with its children, and the
 * possibly linked counterpart set recomputed after the delete equals the pre-delete set in both
 * directions with every member unchanged. Unreadable or unresolved evidence is never
 * preservation.
 */
function deletionPreserved(c: Context, obs: Observation): boolean | null {
  if (obs.items === undefined || !c.deletion) return null;
  if (!rowPreserved(c.input.kind, c.target, obs.items)) return false;
  const other = c.deletion.counterpartKind;
  if (other === undefined) return true;
  if (obs.linked === undefined) return null;
  const now = linkedNow(c.target, obs.linked);
  if (now === undefined) return null;
  const idsOf = (rows: readonly Rec[]) => rows.map((row) => KIND_SPECS[other].idOf(row) ?? '');
  if (!sameMembers(idsOf(c.deletion.linked), idsOf(now))) return false;
  return c.deletion.linked.every((row) => rowPreserved(other, row, now));
}

function deleteVerdict(c: Context, attempt: Attempt, obs: Observation): Verdict {
  const present = findById(c.input.kind, obs.items, targetId(c.input)) !== undefined;
  const readable = obs.items !== undefined;
  const preserved = deletionPreserved(c, obs);
  const readBack = {
    ready: obs.ready,
    readable,
    present: readable ? present : null,
    affectedPreserved: preserved,
  };
  if (attempt.value === true && obs.ready && readable && !present) {
    return { writeOutcome: 'applied', verified: true, readBack };
  }
  // A rejected delete is not_applied only when every affected inventory is unchanged.
  if (attempt.value !== true && obs.ready && preserved === true) {
    return {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_DELETE_FAILED',
      errors: [`Native delete ${nativeLabel(attempt)} and the document is still listed.`],
      readBack,
    };
  }
  return unknownVerdict(
    `Native delete ${nativeLabel(attempt)}; read-back is inconclusive.`,
    readBack,
  );
}

function reorderVerdict(c: Context, attempt: Attempt, obs: Observation): Verdict {
  const order = obs.pages ? idsOfPages(obs.pages) : undefined;
  const readBack = { ready: obs.ready, order: order ?? null };
  if (attempt.value === true && obs.ready && order && sameOrder(order, c.input.pageOrder ?? []))
    return { writeOutcome: 'applied', verified: true, readBack };
  if (attempt.value !== true && obs.ready && order && sameOrder(order, idsOfPages(c.pages ?? []))) {
    return {
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_REORDER_FAILED',
      errors: [`Native reorder ${nativeLabel(attempt)} and the page order is unchanged.`],
      readBack,
    };
  }
  return unknownVerdict(
    `Native reorder ${nativeLabel(attempt)}; read-back is inconclusive.`,
    readBack,
  );
}

const VERDICTS: Record<Action, (c: Context, attempt: Attempt, obs: Observation) => Verdict> = {
  rename: renameVerdict,
  copy: copyVerdict,
  delete: deleteVerdict,
  reorder_pages: reorderVerdict,
};

async function attemptWrite(ctx: ToolContext, plan: NativeCall, c: Context): Promise<Attempt> {
  try {
    const opts = { ...c.guard, timeoutMs: WRITE_TIMEOUT_MS };
    return { value: await callNative(ctx, plan.path, plan.args, opts) };
  } catch (error) {
    return { error };
  }
}

function notSentCode(error: unknown): string | undefined {
  if (isNativeUnavailable(error)) return 'NATIVE_API_UNAVAILABLE';
  if (isBridgeNotSent(error)) return 'BRIDGE_NOT_SENT';
  return isTargetGuardRefusal(error) ? bridgeErrorCode(error) : undefined;
}

/** Delete: focus against the resolved deletion set, read immediately before dispatch. */
async function focusBeforeDelete(ctx: ToolContext, c: Context): Promise<Output | undefined> {
  if (c.input.action !== 'delete') return undefined;
  if (!c.deletion)
    return rejected(c, LINKS_UNKNOWN, 'The deletion set was not resolved.', c.warnings);
  const check = await focusAgainst(ctx, c.input.kind, c.deletion);
  return check ? rejected(c, check.code, check.text, c.warnings) : undefined;
}

const READ_BACK_TIMEOUT =
  'READ_BACK_TIMEOUT: a read-back call timed out, so no further native call was made; list the documents before any retry.';

/** One read-back, never a retry; a timed-out read-back step stops it and is unknown. */
async function readBackVerdict(ctx: ToolContext, c: Context, attempt: Attempt): Promise<Verdict> {
  let obs: Observation;
  try {
    obs = await observe(ctx, c);
  } catch (error) {
    if (!isBridgeTimeout(error)) throw error;
    return unknownVerdict(
      `Native ${c.input.action} ${nativeLabel(attempt)}; read-back timed out: ${message(error)}`,
      { timedOut: READ_BACK_TIMEOUT },
      'BRIDGE_TIMEOUT',
    );
  }
  return VERDICTS[c.input.action](c, attempt, obs);
}

async function apply(ctx: ToolContext, c: Context): Promise<Output> {
  const plan = c.plan ?? planFor(c);
  const moved = await projectChanged(ctx, c);
  if (moved) return moved;
  const focused = await focusBeforeDelete(ctx, c);
  if (focused) return focused;
  const attempt = await attemptWrite(ctx, plan, c);
  const error = attempt.error;
  const notSent = error !== undefined ? notSentCode(error) : undefined;
  if (notSent) return rejected(c, notSent, message(error), c.warnings);
  // A timeout is always unknown: the multi-call read-back (readiness, listing, project) is
  // skipped rather than reported.
  const verdict =
    error !== undefined && isBridgeTimeout(error)
      ? unknownVerdict(message(error), { skipped: TIMEOUT_SKIPPED }, 'BRIDGE_TIMEOUT')
      : await readBackVerdict(ctx, c, attempt);
  return buildOutput(c, { ...verdict, warnings: [...c.warnings, ...(verdict.warnings ?? [])] });
}

async function manageDocument(ctx: ToolContext, raw: unknown): Promise<Output> {
  const input = inputSchema.parse(raw);
  if (input.mode === 'apply' && input.confirmWrite !== true)
    return rejected({ input }, 'CONFIRM_WRITE_REQUIRED', 'Apply requires confirmWrite=true.');
  const c = await preflight(ctx, input);
  if (!('before' in c)) return c;
  if (input.mode === 'preview')
    return buildOutput(c, { writeOutcome: 'not_attempted', warnings: c.warnings }, true);
  return apply(ctx, c);
}

/** Project document rename/copy/delete/reorder tools. */
export function registerDocumentManageTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register({
    name: 'easyeda_project_manage_document',
    title: 'Rename, copy, delete or reorder project documents',
    description:
      'Preview or rename, copy, delete a schematic, schematic page, PCB or board, or reorder schematic pages. Apply needs confirmWrite; delete also needs confirmName equal to the current name and refuses the focused document. Read-back waits for the project tree; inconclusive results are unknown.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'project',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema,
    outputSchema,
    handler: manageDocument,
  });
}
