import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativePrimitiveId,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeCallOptions,
  type NativeWriteEnvelopeInput,
  type NativeWriteMode,
  type RollbackStatus,
  type WriteOutcome,
} from './native-call.js';
import { isTargetDocumentError, type PinnedTargetDocument } from './native-call-target.js';
import {
  CONFIRM_REQUIRED,
  describeEditError,
  editConfirmField,
  editModeField,
  pinPcb,
  registerEditTool,
  type PinnedPcb,
} from './L1_pcb_edit.js';
import {
  DANGLING_GROUP_HINT,
  isPcbCommandGroupError,
  markDanglingIfCurrent,
  runInPcbCommandGroup,
  type CommandGroupMechanism,
  type PcbCommandGroupHandle,
  type PcbCommandGroupRun,
} from './pcb-command-group.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext } from './types.js';
import {
  PANELIZE_INVENTORY_CLASSES,
  PRIMITIVE_TYPE_CLASS,
  classifyOwnership,
  compareRequested,
  judgeModify,
  panelizeParamProblems,
  panelizeParamWarnings,
  panelizeParamsSchema,
  parsePanelizeCreateResult,
  returnedIds,
  toNativePanelizeParams,
  valuesEqual,
  type FieldComparison,
  type ModifyJudgement,
  type NativePanelizeParams,
  type Ownership,
  type PanelizeCreateParse,
} from '../pcb-layout/panelize-plan.js';

const CREATE_PATH = 'PCB_Document.createPanelize';
const MODIFY_PATH = 'PCB_Document.modifyPanelize';
const GET_ONE = 'PCB_Primitive.getPrimitiveByPrimitiveId';
const GET_MANY = 'PCB_Primitive.getPrimitivesByPrimitiveId';
/** Panelizing can copy a whole board per cell: allow a slow native call. */
const PANELIZE_TIMEOUT_MS = 120_000;
const ID_DEPTH = 4;
const GET_CHUNK = 50;
/** Cap on ids echoed in one result; counts are always exact. */
const MAX_LISTED_IDS = 500;

const ACTIONS = ['create', 'modify'] as const;
type Action = (typeof ACTIONS)[number];

// ── contract ────────────────────────────────────────────────────────────────

export const pcbPanelizeInputSchema = z.object({
  mode: editModeField,
  action: z
    .enum(ACTIONS)
    .describe('create builds a new panel; modify changes an existing panel render primitive.'),
  renderPrimitiveId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('modify only: the renderPrimitiveId a create returned.'),
  params: panelizeParamsSchema
    .default({})
    .describe(
      'IPCB_PanelizeParam fields; omitted ones keep the native default (create) or value (modify).',
    ),
  confirmWrite: editConfirmField,
});
type PanelizeInput = z.infer<typeof pcbPanelizeInputSchema>;

const idList = z.array(z.string());

export const pcbPanelizeOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  action: z.enum(ACTIONS),
  plan: z.array(z.object({ path: z.string(), args: z.array(z.unknown()) })),
  targetPcbUuid: z.string().optional(),
  params: z.record(z.string(), z.unknown()).describe('Normalized native params (mil).'),
  renderPrimitiveId: z.string().optional(),
  primitiveIds: idList.optional().describe(`Returned generated ids (first ${MAX_LISTED_IDS}).`),
  primitiveIdCount: z.number().optional(),
  ownership: z
    .object({
      baselineComplete: z.boolean(),
      freshCount: z.number(),
      notFresh: idList,
      unproven: idList,
    })
    .optional(),
  presence: z
    .object({
      renderPrimitive: z.enum(['present', 'not_found', 'unreadable']),
      presentCount: z.number(),
      absent: idList,
      unreadable: idList,
    })
    .optional(),
  comparison: z
    .array(
      z.object({ property: z.string(), verdict: z.enum(['match', 'mismatch', 'unverifiable']) }),
    )
    .optional(),
  compensation: z
    .object({ deleted: idList, remaining: idList, refused: idList, unreadable: idList })
    .optional(),
  commandGroup: z
    .object({
      mechanism: z.enum(['command-group', 'external-group', 'none']),
      groupId: z.string().optional(),
      rollbackReason: z.string().optional(),
    })
    .optional(),
  warnings: z.array(z.string()),
});
export type PcbPanelizeOutput = z.infer<typeof pcbPanelizeOutputSchema>;

interface Extras {
  action: Action;
  plan: Array<{ path: string; args: unknown[] }>;
  params: NativePanelizeParams;
  pinned?: PinnedTargetDocument;
  renderPrimitiveId?: string;
  primitiveIds?: string[];
  ownership?: PcbPanelizeOutput['ownership'];
  presence?: PcbPanelizeOutput['presence'];
  comparison?: FieldComparison[];
  compensation?: PcbPanelizeOutput['compensation'];
  commandGroup?: PcbPanelizeOutput['commandGroup'];
  warnings: string[];
}

function definedOnly(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function cap(ids: readonly string[]): string[] {
  return ids.slice(0, MAX_LISTED_IDS);
}

function output(envelope: NativeWriteEnvelopeInput, x: Extras): PcbPanelizeOutput {
  const ids = x.primitiveIds;
  return {
    ...nativeWriteEnvelope(envelope),
    action: x.action,
    plan: x.plan,
    params: x.params,
    ...definedOnly({
      targetPcbUuid: x.pinned?.uuid,
      renderPrimitiveId: x.renderPrimitiveId,
      primitiveIds: ids ? cap(ids) : undefined,
      primitiveIdCount: ids?.length,
      ownership: x.ownership,
      presence: x.presence,
      comparison: x.comparison,
      compensation: x.compensation,
      commandGroup: x.commandGroup,
    }),
    warnings: x.warnings,
  };
}

function refuse(mode: NativeWriteMode, errors: string[], x: Extras): PcbPanelizeOutput {
  return output({ mode, writeOutcome: 'not_attempted', errors }, x);
}

function groupInfo(run: {
  mechanism: CommandGroupMechanism;
  groupId?: string;
  rollbackReason?: string;
}): NonNullable<Extras['commandGroup']> {
  return definedOnly({
    mechanism: run.mechanism,
    groupId: run.groupId,
    rollbackReason: run.rollbackReason,
  }) as NonNullable<Extras['commandGroup']>;
}

function listText(ids: readonly string[]): string {
  const shown = ids.slice(0, 10).join(', ');
  return ids.length > 10 ? `${shown} (+${ids.length - 10} more)` : shown;
}

// ── shared native reads ─────────────────────────────────────────────────────

interface Inventory {
  ids: Set<string>;
  complete: boolean;
  errors: string[];
}

async function addClassIds(
  ctx: ToolContext,
  cls: string,
  opts: NativeCallOptions,
  into: Set<string>,
): Promise<string | undefined> {
  const where = `${cls}.getAllPrimitiveId`;
  try {
    const ids = await callNative(ctx, where, [], { ...opts, maxDepth: ID_DEPTH });
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      return `NATIVE_RESULT_INVALID: ${where} returned an unexpected shape.`;
    }
    for (const id of ids as string[]) into.add(id);
    return undefined;
  } catch (err) {
    return describeEditError(err, where);
  }
}

/** Union of every primitive class inventory; incomplete when any class read fails. */
async function readInventory(
  ctx: ToolContext,
  opts: NativeCallOptions,
  stopOnError: boolean,
): Promise<Inventory> {
  const inventory: Inventory = { ids: new Set(), complete: true, errors: [] };
  for (const cls of PANELIZE_INVENTORY_CLASSES) {
    const error = await addClassIds(ctx, cls, opts, inventory.ids);
    if (error === undefined) continue;
    inventory.complete = false;
    inventory.errors.push(error);
    if (stopOnError) break;
  }
  return inventory;
}

interface Presence {
  /** Present ids → their EPCB_PrimitiveType (undefined when not exposed). */
  types: Map<string, string | undefined>;
  absent: string[];
  unreadable: string[];
}

type ChunkRead = { found: Map<string, string | undefined> } | { error: string; timedOut: boolean };

function primitiveType(item: unknown): string | undefined {
  const type = nativeState(item)?.PrimitiveType;
  return typeof type === 'string' ? type : undefined;
}

async function readChunk(
  ctx: ToolContext,
  opts: NativeCallOptions,
  chunk: string[],
): Promise<ChunkRead> {
  try {
    const reply = await callNative(ctx, GET_MANY, [chunk], { ...opts, maxDepth: ID_DEPTH });
    if (!Array.isArray(reply)) {
      return { error: `NATIVE_RESULT_INVALID: ${GET_MANY} returned no array.`, timedOut: false };
    }
    const found = new Map<string, string | undefined>();
    for (const item of reply) {
      const id = nativePrimitiveId(item);
      if (id !== undefined) found.set(id, primitiveType(item));
    }
    return { found };
  } catch (err) {
    return { error: describeEditError(err, GET_MANY), timedOut: isBridgeTimeout(err) };
  }
}

/** Type-agnostic presence read-back; a timeout stops further reads (rest unreadable). */
async function readPresence(
  ctx: ToolContext,
  opts: NativeCallOptions,
  ids: readonly string[],
): Promise<Presence & { errors: string[] }> {
  const presence = { types: new Map(), absent: [], unreadable: [], errors: [] } as Presence & {
    errors: string[];
  };
  for (let i = 0; i < ids.length; i += GET_CHUNK) {
    const chunk = ids.slice(i, i + GET_CHUNK);
    const read = await readChunk(ctx, opts, chunk);
    if ('error' in read) {
      presence.errors.push(read.error);
      presence.unreadable.push(...(read.timedOut ? ids.slice(i) : chunk));
      if (read.timedOut) break;
      continue;
    }
    for (const id of chunk) {
      if (read.found.has(id)) presence.types.set(id, read.found.get(id));
      else presence.absent.push(id);
    }
  }
  return presence;
}

type RenderRead =
  | { status: 'present'; state: Record<string, unknown> }
  | { status: 'not_found' }
  | { status: 'unreadable'; error: string };

async function readRender(
  ctx: ToolContext,
  opts: NativeCallOptions,
  id: string,
): Promise<RenderRead> {
  try {
    const reply = await callNative(ctx, GET_ONE, [id], opts);
    const state = nativeState(reply);
    const stateId = nativePrimitiveId(reply);
    if (state && (stateId === undefined || stateId === id)) return { status: 'present', state };
    if (reply === null || reply === undefined) return { status: 'not_found' };
    return {
      status: 'unreadable',
      error: `NATIVE_RESULT_INVALID: ${GET_ONE}(${id}) returned another primitive or shape.`,
    };
  } catch (err) {
    return { status: 'unreadable', error: describeEditError(err, GET_ONE) };
  }
}

function stateOf(read: RenderRead): Record<string, unknown> | undefined {
  return read.status === 'present' ? read.state : undefined;
}

// ── shared write plumbing ───────────────────────────────────────────────────

interface WriteStage {
  writeSent: boolean;
}

const GUARD_REFUSALS = new Set([
  'TARGET_DOCUMENT_MISMATCH',
  'TARGET_PROJECT_MISMATCH',
  'CONTEXT_UNAVAILABLE',
]);

function writeNotSent(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  return (
    isBridgeNotSent(err) ||
    isNativeUnavailable(err) ||
    (code !== undefined && GUARD_REFUSALS.has(code))
  );
}

async function sendWrite(
  ctx: ToolContext,
  pin: PinnedPcb,
  stage: WriteStage,
  call: { path: string; args: unknown[] },
): Promise<{ reply: unknown } | { error: unknown }> {
  try {
    stage.writeSent = true;
    const opts = { ...pin.opts, timeoutMs: PANELIZE_TIMEOUT_MS };
    return { reply: await callNative(ctx, call.path, call.args, opts) };
  } catch (err) {
    // A timeout or native throw propagates: the command group runner owns that outcome.
    if (!writeNotSent(err)) throw err;
    stage.writeSent = false;
    return { error: err };
  }
}

interface Probe {
  read(): Promise<{ unchanged?: boolean; readBack: unknown; error?: string }>;
}

/** One post-state read: not_applied only when it proves the pre-state, never after a timeout. */
async function probedFailure(
  probe: Probe,
  message: string,
  mayClaimNotApplied: boolean,
  rollback: RollbackStatus | undefined,
  x: Extras,
): Promise<PcbPanelizeOutput> {
  const probed = await probe.read();
  const unchanged = probed.unchanged === true;
  const effective = rollback === 'compensated' && !unchanged ? 'partial' : rollback;
  return output(
    {
      mode: 'apply',
      writeOutcome: mayClaimNotApplied && unchanged ? 'not_applied' : 'unknown',
      readBack: probed.readBack,
      ...(effective !== undefined ? { rollback: effective } : {}),
      errors: [message, ...(probed.error ? [probed.error] : [])],
    },
    x,
  );
}

/** Map an error thrown out of runInPcbCommandGroup to an honest result. */
async function handleRunError(
  err: unknown,
  stage: WriteStage,
  probe: Probe,
  x: Extras,
): Promise<PcbPanelizeOutput> {
  if (isPcbCommandGroupError(err)) {
    const info = { ...x, commandGroup: groupInfo(err) };
    const message = `${err.code}: ${err.message}`;
    if (err.writeOutcome === 'not_attempted') return refuse('apply', [message], info);
    const rolledBack = err.code === 'COMMAND_GROUP_ROLLED_BACK';
    return probedFailure(probe, message, rolledBack, err.rollback, info);
  }
  if (!stage.writeSent || writeNotSent(err) || isTargetDocumentError(err)) {
    return refuse('apply', [describeEditError(err, 'panelize write')], x);
  }
  const message = describeEditError(err, 'panelize write');
  return probedFailure(probe, message, !isBridgeTimeout(err), undefined, x);
}

/** After a requested native group rollback, read back once and grade it. */
async function gradeGroupRollback(
  run: PcbCommandGroupRun<unknown>,
  probe: Probe,
  reasons: string[],
  x: Extras,
): Promise<PcbPanelizeOutput> {
  const probed = await probe.read();
  const undone = run.rollback === 'compensated' && probed.unchanged === true;
  const rollback: RollbackStatus =
    run.rollback === 'compensated' && !undone ? 'partial' : run.rollback;
  const errors = [...reasons, ...(probed.error ? [probed.error] : [])];
  if (run.rollback === 'failed')
    errors.push(`COMMAND_GROUP_ROLLBACK_FAILED: ${DANGLING_GROUP_HINT}`);
  return output(
    {
      mode: 'apply',
      writeOutcome: undone ? 'not_applied' : 'unknown',
      readBack: probed.readBack,
      rollback,
      errors,
    },
    { ...x, commandGroup: groupInfo(run) },
  );
}

// ── prepare ─────────────────────────────────────────────────────────────────

function issuesText(error: z.ZodError): string {
  return `INVALID_INPUT: ${error.issues
    .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
    .join('; ')}`;
}

function rawField(raw: unknown, key: string): unknown {
  return typeof raw === 'object' && raw !== null
    ? (raw as Record<string, unknown>)[key]
    : undefined;
}

function actionProblems(input: PanelizeInput, params: NativePanelizeParams): string[] {
  const problems = panelizeParamProblems(params);
  if (input.action === 'create' && input.renderPrimitiveId !== undefined) {
    problems.push('INVALID_INPUT: renderPrimitiveId is only valid for action modify.');
  }
  if (input.action === 'modify' && input.renderPrimitiveId === undefined) {
    problems.push('INVALID_INPUT: action modify needs renderPrimitiveId.');
  }
  if (input.action === 'modify' && Object.keys(params).length === 0) {
    problems.push('INVALID_INPUT: action modify needs at least one params field to change.');
  }
  return problems;
}

function planFor(input: PanelizeInput, params: NativePanelizeParams) {
  return input.action === 'create'
    ? [{ path: CREATE_PATH, args: [params] }]
    : [{ path: MODIFY_PATH, args: [input.renderPrimitiveId, params] }];
}

interface Prepared {
  input: PanelizeInput;
  pin: PinnedPcb;
  extras: Extras;
}

function emptyExtras(raw: unknown): Extras {
  const action = rawField(raw, 'action') === 'modify' ? 'modify' : 'create';
  return { action, plan: [], params: {}, warnings: [] };
}

async function prepare(ctx: ToolContext, raw: unknown): Promise<Prepared | PcbPanelizeOutput> {
  const mode: NativeWriteMode = rawField(raw, 'mode') === 'apply' ? 'apply' : 'preview';
  const parsed = pcbPanelizeInputSchema.safeParse(raw);
  if (!parsed.success) return refuse(mode, [issuesText(parsed.error)], emptyExtras(raw));
  const input = parsed.data;
  const params = toNativePanelizeParams(input.params);
  const extras: Extras = {
    action: input.action,
    plan: planFor(input, params),
    params,
    warnings: panelizeParamWarnings(params),
  };
  if (input.action === 'modify') {
    extras.renderPrimitiveId = input.renderPrimitiveId;
    extras.warnings.push(
      'MODIFY_RENDER_ONLY: modifyPanelize changes only the panel render primitive, not the primitives create generated.',
    );
  }
  const problems = actionProblems(input, params);
  if (input.mode === 'apply' && input.confirmWrite !== true) problems.push(CONFIRM_REQUIRED);
  if (problems.length > 0) return refuse(input.mode, problems, extras);
  const pin = await pinPcb(ctx, raw);
  if (typeof pin === 'string') return refuse(input.mode, [pin], extras);
  return { input, pin, extras: { ...extras, pinned: pin.pinned } };
}

// ── create ──────────────────────────────────────────────────────────────────

interface CreateContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  params: NativePanelizeParams;
  baseline: Inventory;
  stage: WriteStage;
  extras: Extras;
}

interface Compensation {
  deleted: string[];
  remaining: string[];
  refused: string[];
  unreadable: string[];
  errors: string[];
}

type OkParse = Extract<PanelizeCreateParse, { kind: 'ok' }>;

type CreateResult =
  | { status: 'not_sent'; error: unknown }
  | {
      status: 'created';
      parsed: OkParse;
      ownership: Ownership;
      presence: Presence;
      render: RenderRead;
    }
  | {
      status: 'rejected';
      reason: string;
      parsed: PanelizeCreateParse;
      ownership: Ownership;
      presence?: Presence;
      rolledBack: boolean;
      compensation?: Compensation;
    };

function newIdsOf(after: Inventory, baseline: Inventory) {
  const added = [...after.ids].filter((id) => !baseline.ids.has(id));
  const missing = [...baseline.ids].filter((id) => !after.ids.has(id));
  return { added, missing };
}

/** One inventory sweep, stopping at the first failed class read; never a retry. */
type ProbeRead = Awaited<ReturnType<Probe['read']>>;

async function probeInventory(cc: CreateContext): Promise<ProbeRead> {
  if (!cc.baseline.complete) {
    return {
      readBack: {},
      error: 'POST_STATE_NOT_COMPARABLE: the baseline inventory was incomplete.',
    };
  }
  const after = await readInventory(cc.ctx, cc.pin.opts, true);
  if (!after.complete) return { readBack: {}, error: after.errors[0] };
  const { added, missing } = newIdsOf(after, cc.baseline);
  return {
    unchanged: added.length === 0 && missing.length === 0,
    readBack: {
      newPrimitiveIds: cap(added),
      ...(missing.length > 0 ? { missingBaselineIds: cap(missing) } : {}),
    },
  };
}

/** The inventory cannot see a render primitive: an identified one must read back as gone. */
async function withRenderCheck(
  cc: CreateContext,
  renderId: string,
  probed: ProbeRead,
): Promise<ProbeRead> {
  const render = await readRender(cc.ctx, cc.pin.opts, renderId);
  const readBack = {
    ...(probed.readBack as Record<string, unknown>),
    renderPrimitive: render.status,
  };
  if (render.status === 'not_found') return { ...probed, readBack };
  const error =
    render.status === 'present'
      ? `RENDER_PRIMITIVE_PRESENT: ${renderId} still reads back.`
      : render.error;
  return { unchanged: false, readBack, error };
}

/** One inventory sweep (stopping at the first failed class read), then the render id. */
function inventoryProbe(cc: CreateContext, renderId?: string): Probe {
  return {
    async read() {
      const probed = await probeInventory(cc);
      if (probed.unchanged !== true || renderId === undefined) return probed;
      return withRenderCheck(cc, renderId, probed);
    },
  };
}

function renderIdOf(parsed: PanelizeCreateParse): string | undefined {
  return parsed.kind === 'undefined' ? undefined : parsed.renderPrimitiveId;
}

function groupByClass(types: Map<string, string | undefined>, refused: string[]) {
  const byClass = new Map<string, string[]>();
  for (const [id, type] of types) {
    const cls = type !== undefined ? PRIMITIVE_TYPE_CLASS[type] : undefined;
    if (cls === undefined) {
      refused.push(id);
      continue;
    }
    byClass.set(cls, [...(byClass.get(cls) ?? []), id]);
  }
  return byClass;
}

async function deleteByClass(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
  byClass: Map<string, string[]>,
  errors: string[],
): Promise<void> {
  for (const [cls, ids] of byClass) {
    try {
      const reply = await callNative(cc.ctx, `${cls}.delete`, [ids], cc.pin.opts);
      if (reply !== true) {
        errors.push(`COMPENSATION_REJECTED: ${cls}.delete returned ${JSON.stringify(reply)}.`);
      }
    } catch (err) {
      errors.push(describeEditError(err, `compensating ${cls}.delete`));
      if (!isBridgeTimeout(err)) continue;
      if (handle.mechanism === 'external-group' && handle.groupId !== undefined) {
        markDanglingIfCurrent(cc.pin.pinned.uuid, handle.groupId, 'compensating delete timed out');
      }
      return; // A timed-out delete has an unknown outcome: send nothing more.
    }
  }
}

/** Delete only proven-fresh returned ids, each through its own primitive class. */
async function compensate(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
  ownership: Ownership,
  renderId: string | undefined,
): Promise<Compensation> {
  // No primitive class deletes a panel render primitive: it is reported, never targeted.
  const targets = ownership.fresh.filter((id) => id !== renderId);
  const renderLeft = targets.length < ownership.fresh.length ? [renderId as string] : [];
  const comp: Compensation = {
    deleted: [],
    remaining: [],
    refused: [...ownership.unproven, ...renderLeft],
    unreadable: [],
    errors: [],
  };
  if (targets.length === 0) return comp;
  const typed = await readPresence(cc.ctx, cc.pin.opts, targets);
  comp.errors.push(...typed.errors);
  const byClass = groupByClass(typed.types, comp.refused);
  await deleteByClass(cc, handle, byClass, comp.errors);
  const final = await readPresence(cc.ctx, cc.pin.opts, targets);
  comp.deleted = final.absent;
  comp.remaining = [...final.types.keys()];
  comp.unreadable = final.unreadable;
  return comp;
}

function compensationStatus(comp: Compensation): RollbackStatus {
  const clean =
    comp.remaining.length === 0 && comp.unreadable.length === 0 && comp.refused.length === 0;
  if (clean) return 'compensated';
  return comp.deleted.length > 0 ? 'partial' : 'failed';
}

async function reject(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
  reason: string,
  facts: { parsed: PanelizeCreateParse; ownership: Ownership; presence?: Presence },
): Promise<CreateResult> {
  const base = { status: 'rejected' as const, reason, ...facts };
  if (handle.requestRollback(reason)) return { ...base, rolledBack: true };
  return {
    ...base,
    rolledBack: false,
    compensation: await compensate(cc, handle, facts.ownership, renderIdOf(facts.parsed)),
  };
}

function earlyRejection(parsed: PanelizeCreateParse, ownership: Ownership): string | undefined {
  if (parsed.kind === 'undefined') {
    return 'NATIVE_UNDEFINED: createPanelize returned undefined; a native undefined is never success.';
  }
  if (parsed.kind === 'malformed') {
    return `NATIVE_RESULT_INVALID: createPanelize returned a malformed result (${parsed.reason}).`;
  }
  if (ownership.stale.length > 0) {
    return `RETURNED_ID_NOT_FRESH: ${listText(ownership.stale)} existed before the call; not treated as created and never deleted.`;
  }
  return undefined;
}

async function createInGroup(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
): Promise<CreateResult> {
  const sent = await sendWrite(cc.ctx, cc.pin, cc.stage, { path: CREATE_PATH, args: [cc.params] });
  if ('error' in sent) return { status: 'not_sent', error: sent.error };
  const parsed = parsePanelizeCreateResult(sent.reply);
  const ownership = classifyOwnership(returnedIds(parsed), cc.baseline);
  const early = earlyRejection(parsed, ownership);
  if (early !== undefined || parsed.kind !== 'ok')
    return reject(cc, handle, early ?? 'NATIVE_RESULT_INVALID', { parsed, ownership });
  const presence = await readPresence(cc.ctx, cc.pin.opts, parsed.primitiveIds);
  if (presence.absent.length > 0) {
    const reason = `READ_BACK_MISSING: returned primitive ${listText(presence.absent)} did not read back as present.`;
    return reject(cc, handle, reason, { parsed, ownership, presence });
  }
  const render = await readRender(cc.ctx, cc.pin.opts, parsed.renderPrimitiveId);
  return { status: 'created', parsed, ownership, presence, render };
}

function ownershipSummary(cc: CreateContext, ownership: Ownership): Extras['ownership'] {
  return {
    baselineComplete: cc.baseline.complete,
    freshCount: ownership.fresh.length,
    notFresh: cap(ownership.stale),
    unproven: cap(ownership.unproven),
  };
}

function presenceSummary(presence: Presence, render?: RenderRead): Extras['presence'] {
  return {
    renderPrimitive: render?.status ?? 'unreadable',
    presentCount: presence.types.size,
    absent: cap(presence.absent),
    unreadable: cap(presence.unreadable),
  };
}

function idsOf(parsed: PanelizeCreateParse): Pick<Extras, 'renderPrimitiveId' | 'primitiveIds'> {
  if (parsed.kind === 'undefined') return {};
  return definedOnly({
    renderPrimitiveId: parsed.renderPrimitiveId,
    primitiveIds: parsed.primitiveIds,
  }) as Pick<Extras, 'renderPrimitiveId' | 'primitiveIds'>;
}

function createdWarnings(cc: CreateContext, result: Extract<CreateResult, { status: 'created' }>) {
  const warnings: string[] = [];
  if (result.render.status !== 'present') {
    warnings.push(
      `RENDER_PRIMITIVE_UNCONFIRMED: ${GET_ONE} did not return the render primitive (${result.render.status}); ${
        result.render.status === 'unreadable' ? result.render.error : 'it may not be exposed'
      }.`,
    );
  }
  if (result.presence.unreadable.length > 0) {
    warnings.push(
      `READ_BACK_PARTIAL: ${result.presence.unreadable.length} generated ids could not be read back.`,
    );
  }
  if (result.ownership.unproven.length > 0) {
    warnings.push(`FRESHNESS_UNPROVEN: baseline incomplete (${cc.baseline.errors[0] ?? ''}).`);
  }
  return warnings;
}

function finalizeCreated(
  cc: CreateContext,
  result: Extract<CreateResult, { status: 'created' }>,
  x: Extras,
): PcbPanelizeOutput {
  const warnings = createdWarnings(cc, result);
  return output(
    {
      mode: 'apply',
      writeOutcome: 'applied',
      verified: warnings.length === 0,
      readBack: {
        renderPrimitive: result.render.status,
        presentPrimitiveCount: result.presence.types.size,
      },
      errors: [],
    },
    {
      ...x,
      ...idsOf(result.parsed),
      ownership: ownershipSummary(cc, result.ownership),
      presence: presenceSummary(result.presence, result.render),
      warnings: [...x.warnings, ...warnings],
    },
  );
}

const RENDER_LEFT =
  'RENDER_PRIMITIVE_LEFT: no native API deletes a panel render primitive and no command group could roll it back; remove the panel in EasyEDA.';
const RENDER_CAP: Record<RollbackStatus, RollbackStatus> = {
  compensated: 'partial',
  not_needed: 'failed',
  partial: 'partial',
  failed: 'failed',
};

async function finalizeCompensated(
  cc: CreateContext,
  result: Extract<CreateResult, { status: 'rejected' }>,
  x: Extras,
): Promise<PcbPanelizeOutput> {
  const comp = result.compensation as Compensation;
  const needed = result.ownership.fresh.length > 0 || comp.refused.length > 0;
  let rollback: RollbackStatus = needed ? compensationStatus(comp) : 'not_needed';
  // Any non-undefined result may have left a panel render primitive behind.
  const renderMayRemain = result.parsed.kind !== 'undefined';
  if (renderMayRemain) rollback = RENDER_CAP[rollback];
  const probed =
    rollback === 'failed' || rollback === 'partial' ? undefined : await inventoryProbe(cc).read();
  const unchanged = probed?.unchanged === true;
  if (rollback === 'compensated' && !unchanged) rollback = 'partial';
  return output(
    {
      mode: 'apply',
      writeOutcome: unchanged ? 'not_applied' : 'unknown',
      ...(probed ? { readBack: probed.readBack } : {}),
      rollback,
      errors: [
        result.reason,
        ...(renderMayRemain ? [RENDER_LEFT] : []),
        ...comp.errors,
        ...(probed?.error ? [probed.error] : []),
      ],
    },
    {
      ...x,
      compensation: {
        deleted: cap(comp.deleted),
        remaining: cap(comp.remaining),
        refused: cap(comp.refused),
        unreadable: cap(comp.unreadable),
      },
    },
  );
}

function finalizeRejected(
  cc: CreateContext,
  run: PcbCommandGroupRun<CreateResult>,
  x: Extras,
): Promise<PcbPanelizeOutput> {
  const result = run.result as Extract<CreateResult, { status: 'rejected' }>;
  const withFacts: Extras = {
    ...x,
    ...idsOf(result.parsed),
    ownership: ownershipSummary(cc, result.ownership),
    ...(result.presence ? { presence: presenceSummary(result.presence) } : {}),
  };
  if (result.rolledBack)
    return gradeGroupRollback(
      run,
      inventoryProbe(cc, renderIdOf(result.parsed)),
      [result.reason],
      withFacts,
    );
  return finalizeCompensated(cc, result, withFacts);
}

async function finalizeCreate(
  cc: CreateContext,
  run: PcbCommandGroupRun<CreateResult>,
): Promise<PcbPanelizeOutput> {
  const x = { ...cc.extras, commandGroup: groupInfo(run) };
  const result = run.result;
  if (result.status === 'not_sent') {
    return refuse('apply', [describeEditError(result.error, CREATE_PATH)], x);
  }
  if (result.status === 'created') return finalizeCreated(cc, result, x);
  return finalizeRejected(cc, run, x);
}

async function applyCreate(prepared: Prepared, ctx: ToolContext): Promise<PcbPanelizeOutput> {
  const { pin, extras } = prepared;
  const baseline = await readInventory(ctx, pin.opts, false);
  const cc: CreateContext = {
    ctx,
    pin,
    params: extras.params,
    baseline,
    stage: { writeSent: false },
    extras,
  };
  let run: PcbCommandGroupRun<CreateResult>;
  try {
    run = await runInPcbCommandGroup(
      ctx,
      'easyeda-mcp panelize',
      { pcbUuid: pin.pinned.uuid },
      (h) => createInGroup(cc, h),
    );
  } catch (err) {
    return handleRunError(err, cc.stage, inventoryProbe(cc), extras);
  }
  return finalizeCreate(cc, run);
}

// ── modify ──────────────────────────────────────────────────────────────────

interface ModifyContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  id: string;
  params: NativePanelizeParams;
  before: RenderRead;
  stage: WriteStage;
  extras: Extras;
}

type ModifyResult =
  | { status: 'not_sent'; error: unknown }
  | {
      status: 'done';
      reply: unknown;
      after: RenderRead;
      comparison: FieldComparison[];
      judgement: ModifyJudgement;
      rolledBack: boolean;
    };

const ROLLBACK_REASONS: Partial<Record<ModifyJudgement, string>> = {
  mismatch: 'READ_BACK_MISMATCH: a requested field read back with a different value.',
  rejected_changed:
    'NATIVE_FALSE_STATE_CHANGED: modifyPanelize did not return true but the render primitive changed.',
};

function renderReadBack(before: RenderRead, after?: RenderRead) {
  return {
    before: stateOf(before) ?? null,
    ...(after ? { after: stateOf(after) ?? null, renderPrimitive: after.status } : {}),
  };
}

function renderProbe(mc: ModifyContext): Probe {
  return {
    async read() {
      const after = await readRender(mc.ctx, mc.pin.opts, mc.id);
      const before = stateOf(mc.before);
      const state = stateOf(after);
      const comparable = before !== undefined && state !== undefined;
      return {
        ...(comparable ? { unchanged: valuesEqual(before, state) } : {}),
        readBack: renderReadBack(mc.before, after),
        ...(after.status === 'unreadable' ? { error: after.error } : {}),
      };
    },
  };
}

async function modifyInGroup(
  mc: ModifyContext,
  handle: PcbCommandGroupHandle,
): Promise<ModifyResult> {
  const sent = await sendWrite(mc.ctx, mc.pin, mc.stage, {
    path: MODIFY_PATH,
    args: [mc.id, mc.params],
  });
  if ('error' in sent) return { status: 'not_sent', error: sent.error };
  const after = await readRender(mc.ctx, mc.pin.opts, mc.id);
  const comparison = compareRequested(mc.params, stateOf(after));
  const judgement = judgeModify(
    sent.reply === true,
    comparison,
    stateOf(mc.before),
    stateOf(after),
  );
  const reason = ROLLBACK_REASONS[judgement];
  const rolledBack = reason !== undefined && handle.requestRollback(reason);
  return { status: 'done', reply: sent.reply, after, comparison, judgement, rolledBack };
}

type DoneModify = Extract<ModifyResult, { status: 'done' }>;

function unverifiableFields(result: DoneModify): string[] {
  return result.comparison.filter((f) => f.verdict === 'unverifiable').map((f) => f.property);
}

function replyText(reply: unknown): string {
  return JSON.stringify(reply) ?? 'undefined';
}

type ModifyFinalizer = (
  mc: ModifyContext,
  run: PcbCommandGroupRun<ModifyResult>,
  result: DoneModify,
  x: Extras,
) => PcbPanelizeOutput | Promise<PcbPanelizeOutput>;

function applied(
  mc: ModifyContext,
  result: DoneModify,
  verified: boolean,
  x: Extras,
): PcbPanelizeOutput {
  const fields = unverifiableFields(result);
  const warnings = verified
    ? []
    : [
        `APPLIED_UNVERIFIED: modifyPanelize returned true but ${
          result.after.status === 'present'
            ? `the render state does not expose ${fields.join(', ')}`
            : `the render primitive state is ${result.after.status}`
        }; not verified.`,
      ];
  return output(
    {
      mode: 'apply',
      writeOutcome: 'applied',
      verified,
      readBack: renderReadBack(mc.before, result.after),
      errors: [],
    },
    { ...x, warnings: [...x.warnings, ...warnings] },
  );
}

function rejectedOutcome(
  mc: ModifyContext,
  result: DoneModify,
  writeOutcome: WriteOutcome,
  errors: string[],
  x: Extras,
): PcbPanelizeOutput {
  return output(
    { mode: 'apply', writeOutcome, readBack: renderReadBack(mc.before, result.after), errors },
    x,
  );
}

function undoneOrNot(
  mc: ModifyContext,
  run: PcbCommandGroupRun<ModifyResult>,
  result: DoneModify,
  x: Extras,
): Promise<PcbPanelizeOutput> | PcbPanelizeOutput {
  const reason = ROLLBACK_REASONS[result.judgement] as string;
  if (result.rolledBack) return gradeGroupRollback(run, renderProbe(mc), [reason], x);
  return rejectedOutcome(
    mc,
    result,
    'unknown',
    [
      reason,
      `NOT_RESTORED: no rollback-capable command group (mechanism ${run.mechanism}); the render primitive was left as read back.`,
    ],
    x,
  );
}

const MODIFY_FINALIZERS: Record<ModifyJudgement, ModifyFinalizer> = {
  verified: (mc, _run, result, x) => applied(mc, result, true, x),
  unverified: (mc, _run, result, x) => applied(mc, result, false, x),
  not_applied: (mc, _run, result, x) =>
    rejectedOutcome(
      mc,
      result,
      'not_applied',
      [`NATIVE_FALSE: modifyPanelize returned ${replyText(result.reply)}; render state unchanged.`],
      x,
    ),
  rejected_unknown: (mc, _run, result, x) =>
    rejectedOutcome(
      mc,
      result,
      'unknown',
      [
        `NATIVE_FALSE: modifyPanelize returned ${replyText(result.reply)} and the render state could not be compared before and after.`,
      ],
      x,
    ),
  mismatch: undoneOrNot,
  rejected_changed: undoneOrNot,
};

async function applyModify(mc: ModifyContext): Promise<PcbPanelizeOutput> {
  let run: PcbCommandGroupRun<ModifyResult>;
  try {
    run = await runInPcbCommandGroup(
      mc.ctx,
      'easyeda-mcp modify panelize',
      { pcbUuid: mc.pin.pinned.uuid },
      (h) => modifyInGroup(mc, h),
    );
  } catch (err) {
    return handleRunError(err, mc.stage, renderProbe(mc), mc.extras);
  }
  const x = { ...mc.extras, commandGroup: groupInfo(run) };
  const result = run.result;
  if (result.status === 'not_sent') {
    return refuse('apply', [describeEditError(result.error, MODIFY_PATH)], x);
  }
  return MODIFY_FINALIZERS[result.judgement](mc, run, result, {
    ...x,
    comparison: result.comparison,
  });
}

async function runModify(prepared: Prepared, ctx: ToolContext): Promise<PcbPanelizeOutput> {
  const { input, pin, extras } = prepared;
  const id = input.renderPrimitiveId as string;
  const before = await readRender(ctx, pin.opts, id);
  const x: Extras = { ...extras };
  if (before.status !== 'present') {
    x.warnings = [
      ...x.warnings,
      `RENDER_STATE_UNREADABLE: ${GET_ONE}(${id}) is ${before.status}; the result can be applied but not verified.`,
    ];
  }
  if (input.mode === 'preview') {
    return output(
      { mode: 'preview', writeOutcome: 'not_attempted', readBack: renderReadBack(before) },
      x,
    );
  }
  return applyModify({
    ctx,
    pin,
    id,
    params: extras.params,
    before,
    stage: { writeSent: false },
    extras: x,
  });
}

// ── entry ───────────────────────────────────────────────────────────────────

async function handlePanelize(ctx: ToolContext, raw: unknown): Promise<PcbPanelizeOutput> {
  const prepared = await prepare(ctx, raw);
  if (!('pin' in prepared)) return prepared;
  if (prepared.input.action === 'modify') return runModify(prepared, ctx);
  if (prepared.input.mode === 'preview') {
    return output({ mode: 'preview', writeOutcome: 'not_attempted' }, prepared.extras);
  }
  return applyCreate(prepared, ctx);
}

/** easyeda_pcb_panelize: create or modify a PCB panel (alpha native API). */
export function registerPcbPanelizeTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registerEditTool(
    registry,
    {
      name: 'easyeda_pcb_panelize',
      title: 'Panelize the PCB',
      description:
        'Preview or apply PCB panelization through an alpha native API: create a rows by columns panel with V-cut or stamp-hole joins, rails, tooling holes and fiducials, or modify a panel. Lengths in mil. Apply needs confirmWrite. onlyOutline false copies the board contents.',
      risk: 'medium',
      destructive: false,
    },
    pcbPanelizeInputSchema,
    pcbPanelizeOutputSchema,
    handlePanelize,
  );
}
