import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  NATIVE_API_CONTRACT,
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
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  type PinnedTargetDocument,
} from './native-call-target.js';
import {
  DANGLING_GROUP_HINT,
  UNGROUPED_DANGLING_HINT,
  admitPcbWriter,
  getOpenGroup,
  isPcbCommandGroupError,
  runInPcbCommandGroup,
  type CommandGroupMechanism,
  type PcbCommandGroupHandle,
  type PcbCommandGroupRun,
  type PcbWriterAdmission,
} from './pcb-command-group.js';
import { INLINE_SOURCE_LIMIT_BYTES } from '../library-authoring/source-edit.js';
import { isFileRefusal, writeArtifactFile } from './bridge-file-transfer.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import {
  DELETABLE_PRIMITIVE_KINDS,
  NETLIST_TYPES,
  PRIMITIVE_CLASS,
  PRIMITIVE_PROPERTY_SCHEMAS,
  checkPadPairReadBack,
  classifyDeletion,
  compareEdit,
  dimensionCoordinateProblem,
  diffNameSets,
  isFillLayer,
  nameSetsEqual,
  normalizeNetlistText,
  normalizePadPairGroups,
  padHoleSchema,
  padHoleTuple,
  padPairGroupsEqual,
  padShapeSchema,
  padShapeTuple,
  pickRequestedState,
  planPadPairStep,
  singlePolygonInputSchema,
  preflightPadPair,
  requestedStateEqual,
  restoreProperties,
  taggedPolygon,
  toNativeProperties,
  validateDeleteRequest,
  validatePadPairRequest,
  type DeletionStatus,
  type EditComparison,
  type NativeStep,
  type NetlistType,
  type PadPairGroup,
  type PadPairRequest,
  type PrimitiveEditKind,
} from '../pcb-layout/primitive-edit-plan.js';

/** Result depth for primitive reads: polygons and pad tuples nest 3-4 levels. */
const READ_DEPTH = 8;
/** Shallow depth when only primitive ids are needed. */
const ID_DEPTH = 3;
const SLOW_TIMEOUT_MS = 60_000;
const NETLIST_TIMEOUT_MS = 120_000;
const GET_CHUNK = 50;

// ── shared output contract ──────────────────────────────────────────────────

const planStepSchema = z.object({ path: z.string(), args: z.array(z.unknown()) });

export const pcbEditOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  plan: z.array(planStepSchema).describe('Native write calls this request maps to.'),
  targetPcbUuid: z.string().optional().describe('Pinned PCB document every native call targeted.'),
  primitiveId: z.string().optional(),
  commandGroup: z
    .object({
      mechanism: z.enum(['command-group', 'external-group', 'none']),
      groupId: z.string().optional(),
      rollbackReason: z.string().optional(),
    })
    .optional(),
  comparison: z
    .array(
      z.object({
        property: z.string(),
        verdict: z.enum(['match', 'unchanged', 'mismatch', 'unverifiable']),
      }),
    )
    .optional(),
  deletion: z.record(z.string(), z.enum(['deleted', 'present', 'unreadable'])).optional(),
  backup: z
    .object({
      filePath: z.string().optional(),
      content: z.string().optional(),
      sha256: z.string(),
      byteLength: z.number(),
    })
    .optional(),
  warnings: z.array(z.string()),
});
export type PcbEditOutput = z.infer<typeof pcbEditOutputSchema>;

interface CommandGroupInfo {
  mechanism: CommandGroupMechanism;
  groupId?: string;
  rollbackReason?: string;
}

interface OutputExtras {
  plan: NativeStep[];
  pinned?: PinnedTargetDocument;
  primitiveId?: string;
  commandGroup?: CommandGroupInfo;
  comparison?: EditComparison;
  deletion?: Record<string, DeletionStatus>;
  backup?: PcbEditOutput['backup'];
  warnings?: string[];
}

function editOutput(envelope: NativeWriteEnvelopeInput, extras: OutputExtras): PcbEditOutput {
  return {
    ...nativeWriteEnvelope(envelope),
    plan: extras.plan,
    ...(extras.pinned ? { targetPcbUuid: extras.pinned.uuid } : {}),
    ...(extras.primitiveId !== undefined ? { primitiveId: extras.primitiveId } : {}),
    ...(extras.commandGroup ? { commandGroup: extras.commandGroup } : {}),
    ...(extras.comparison ? { comparison: extras.comparison.fields } : {}),
    ...(extras.deletion ? { deletion: extras.deletion } : {}),
    ...(extras.backup ? { backup: extras.backup } : {}),
    warnings: extras.warnings ?? [],
  };
}

function groupInfo(run: PcbCommandGroupRun<unknown>): CommandGroupInfo {
  return {
    mechanism: run.mechanism,
    ...(run.groupId !== undefined ? { groupId: run.groupId } : {}),
    ...(run.rollbackReason !== undefined ? { rollbackReason: run.rollbackReason } : {}),
  };
}

// ── shared helpers ──────────────────────────────────────────────────────────

export const editModeField = z
  .enum(['preview', 'apply'])
  .default('preview')
  .describe('preview reads state and validates only; apply writes and needs confirmWrite=true.');
export const editConfirmField = z
  .literal(true)
  .optional()
  .describe('Must be the literal boolean true to allow mode=apply.');
const primitiveIdField = z.string().trim().min(1).max(128).describe('Native primitive id.');

export const CONFIRM_REQUIRED = 'CONFIRM_WRITE_REQUIRED: mode=apply needs confirmWrite=true.';

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stable "CODE: message" string for a bridge/native failure. */
export function describeEditError(err: unknown, where: string): string {
  if (isTargetDocumentError(err)) return err.message;
  if (isNativeUnavailable(err)) {
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime or extension build. ${errorText(err)}`;
  }
  if (isBridgeNotSent(err)) {
    return `BRIDGE_NOT_SENT: ${errorText(err)} The request did not reach EasyEDA.`;
  }
  if (isBridgeTimeout(err)) {
    return `BRIDGE_TIMEOUT: ${where} timed out; the native outcome is unknown. It was not retried.`;
  }
  const code = bridgeErrorCode(err);
  return `${code ?? 'NATIVE_CALL_FAILED'}: ${where}: ${errorText(err)}`;
}

function issuesText(error: z.ZodError): string {
  return `INVALID_INPUT: ${error.issues
    .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
    .join('; ')}`;
}

function rawMode(raw: unknown): NativeWriteMode {
  return typeof raw === 'object' && raw !== null && (raw as { mode?: unknown }).mode === 'apply'
    ? 'apply'
    : 'preview';
}

export interface PinnedPcb {
  pinned: PinnedTargetDocument;
  opts: NativeCallOptions;
}

/** Pin the target PCB once; every later native call carries the pinned uuid. */
export async function pinPcb(ctx: ToolContext, raw: unknown): Promise<PinnedPcb | string> {
  try {
    const pinned = await pinTargetDocument(ctx, raw, 'pcb');
    return { pinned, opts: pinnedNativeOptions(pinned, { maxDepth: READ_DEPTH }) };
  } catch (err) {
    return describeEditError(err, 'DMT_SelectControl.getCurrentDocumentInfo');
  }
}

function refuse(mode: NativeWriteMode, errors: string[], extras: OutputExtras): PcbEditOutput {
  return editOutput({ mode, writeOutcome: 'not_attempted', errors }, extras);
}

interface Prepared<T> {
  input: T;
  pin: PinnedPcb;
}

/** Parse, gate apply on confirmWrite, run static checks, then pin the PCB. */
async function prepare<T extends { mode: NativeWriteMode; confirmWrite?: true }>(
  ctx: ToolContext,
  raw: unknown,
  schema: z.ZodType<T>,
  staticChecks: (input: T) => string[] = () => [],
): Promise<Prepared<T> | PcbEditOutput> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return refuse(rawMode(raw), [issuesText(parsed.error)], { plan: [] });
  const input = parsed.data;
  const problems = staticChecks(input);
  if (input.mode === 'apply' && input.confirmWrite !== true) problems.push(CONFIRM_REQUIRED);
  if (problems.length > 0) return refuse(input.mode, problems, { plan: [] });
  const pin = await pinPcb(ctx, raw);
  if (typeof pin === 'string') return refuse(input.mode, [pin], { plan: [] });
  return { input, pin };
}

function isPrepared<T>(value: Prepared<T> | PcbEditOutput): value is Prepared<T> {
  return 'pin' in value;
}

function invalidResult(where: string): Error {
  return Object.assign(new Error(`${where} returned an unexpected shape.`), {
    code: 'NATIVE_RESULT_INVALID',
  });
}

/**
 * A native call after the write was sent (verification read-back or compensation) timed out:
 * the outcome is unknown. Thrown out of the command-group callback so the shared runner never
 * commits, rolls back or compensates, and leaves any group dangling (review R4 #8/#11). The
 * code makes isBridgeTimeout true; handleRunError maps it to unknown with no further read.
 */
class StageTimeoutError extends Error {
  readonly code = 'BRIDGE_TIMEOUT';
  readonly group: CommandGroupInfo;
  readonly rollback: RollbackStatus | undefined;

  constructor(stage: string, cause: unknown, group: CommandGroupInfo, rollback?: RollbackStatus) {
    super(
      `BRIDGE_TIMEOUT: ${stage} timed out after the write was sent; the outcome is unknown. ` +
        'No commit, rollback, compensation or retry was attempted.',
      { cause },
    );
    this.name = 'StageTimeoutError';
    this.group = group;
    this.rollback = rollback;
  }
}

function stageTimeoutOf(err: unknown): StageTimeoutError | undefined {
  if (err instanceof StageTimeoutError) return err;
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof StageTimeoutError ? cause : undefined;
}

function handleGroup(handle: Pick<PcbCommandGroupHandle, 'mechanism' | 'groupId'>) {
  return {
    mechanism: handle.mechanism,
    ...(handle.groupId !== undefined ? { groupId: handle.groupId } : {}),
  };
}

/** Inside a group callback: a timed-out read stops the run (see StageTimeoutError). */
function stopOnTimeout(
  read: { timeout?: unknown },
  stage: string,
  handle: Pick<PcbCommandGroupHandle, 'mechanism' | 'groupId'>,
): void {
  if (read.timeout !== undefined)
    throw new StageTimeoutError(stage, read.timeout, handleGroup(handle));
}

/**
 * One primitive by id. The read-back is trusted only when it identifies itself as exactly the
 * requested primitive (review R5 pattern b); a missing or different identity is unreadable.
 */
async function readState(
  ctx: ToolContext,
  cls: string,
  id: string,
  opts: NativeCallOptions,
): Promise<{ state?: Record<string, unknown>; error?: string; timeout?: unknown }> {
  try {
    const reply = await callNative(ctx, `${cls}.get`, [id], opts);
    const state = nativeState(reply);
    if (!state) return { error: `PRIMITIVE_UNREADABLE: ${cls}.get(${id}) returned nothing.` };
    const returnedId = nativePrimitiveId(reply);
    return returnedId === id
      ? { state }
      : {
          error: `PRIMITIVE_IDENTITY_MISMATCH: ${cls}.get(${id}) returned ${returnedId ?? 'no primitive id'}; the read-back is not that primitive.`,
        };
  } catch (err) {
    return {
      error: describeEditError(err, `${cls}.get`),
      ...(isBridgeTimeout(err) ? { timeout: err } : {}),
    };
  }
}

async function readIdSet(
  ctx: ToolContext,
  cls: string,
  opts: NativeCallOptions,
): Promise<Set<string>> {
  const where = `${cls}.getAllPrimitiveId`;
  const ids = await callNative(ctx, where, [], { ...opts, maxDepth: ID_DEPTH });
  if (!uniqueIdList(ids)) throw invalidResult(where);
  return new Set(ids);
}

/** Inventory evidence: an array of unique, non-blank string identities (R5 pattern c). */
function uniqueIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === 'string' && id.trim() !== '') &&
    new Set(value).size === value.length
  );
}

async function tryReadIdSet(
  ctx: ToolContext,
  cls: string,
  opts: NativeCallOptions,
): Promise<{ ids?: Set<string>; error?: string; timeout?: unknown }> {
  try {
    return { ids: await readIdSet(ctx, cls, opts) };
  } catch (err) {
    return {
      error: describeEditError(err, `${cls}.getAllPrimitiveId`),
      ...(isBridgeTimeout(err) ? { timeout: err } : {}),
    };
  }
}

function groupOptions(pin: PinnedPcb) {
  return { pcbUuid: pin.pinned.uuid };
}

/** Post-state probe used after errors and rollbacks: one read, never a retry. */
interface Probe {
  read(): Promise<ProbeResult>;
}

interface ProbeResult {
  unchanged?: boolean;
  readBack: unknown;
  error?: string;
  timeout?: unknown;
}

interface WriteStage {
  /** Set just before the first native write call. */
  writeSent: boolean;
}

/** Extension guard refusals raised before the native method runs. */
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

/** A stage timeout after the write: unknown, and no further read (the timed-out call was it). */
function stageTimeoutResult(
  err: unknown,
  timeout: StageTimeoutError,
  extras: OutputExtras,
): PcbEditOutput {
  const groupError = isPcbCommandGroupError(err) ? err : undefined;
  const commandGroup = groupError
    ? {
        mechanism: groupError.mechanism,
        ...(groupError.groupId ? { groupId: groupError.groupId } : {}),
      }
    : timeout.group;
  const errors = [timeout.message];
  if (groupError) errors.push(`${groupError.code}: ${groupError.message}`);
  else if (commandGroup.mechanism !== 'none')
    errors.push(`COMMAND_GROUP_DANGLING: ${DANGLING_GROUP_HINT}`);
  else errors.push(...ungroupedMarkerErrors(extras));
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      ...(timeout.rollback !== undefined ? { rollback: timeout.rollback } : {}),
      errors,
    },
    { ...extras, commandGroup },
  );
}

/** The ungrouped-write dangling marker a timed-out group-less write left (see pcb-command-group). */
function ungroupedMarkerErrors(extras: OutputExtras): string[] {
  const uuid = extras.pinned?.uuid;
  const marked = uuid !== undefined && getOpenGroup(uuid)?.owner === 'ungrouped-write';
  return marked ? [`COMMAND_GROUP_DANGLING: ${UNGROUPED_DANGLING_HINT}`] : [];
}

/** Map an error thrown out of runInPcbCommandGroup to an honest result. */
async function handleRunError(
  err: unknown,
  stage: WriteStage,
  probe: Probe,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  const stageTimeout = stageTimeoutOf(err);
  if (stageTimeout) return stageTimeoutResult(err, stageTimeout, extras);
  if (isPcbCommandGroupError(err)) {
    const info = {
      ...extras,
      commandGroup: { mechanism: err.mechanism, ...(err.groupId ? { groupId: err.groupId } : {}) },
    };
    const message = `${err.code}: ${err.message}`;
    if (err.writeOutcome === 'not_attempted') return refuse('apply', [message], info);
    return probedFailure(
      probe,
      message,
      err.code === 'COMMAND_GROUP_ROLLED_BACK',
      err.rollback,
      info,
    );
  }
  if (!stage.writeSent || writeNotSent(err) || isTargetDocumentError(err)) {
    return refuse('apply', [describeEditError(err, 'native write')], extras);
  }
  const timedOut = isBridgeTimeout(err);
  const out = await probedFailure(
    probe,
    describeEditError(err, 'native write'),
    !timedOut,
    undefined,
    extras,
  );
  return timedOut ? { ...out, errors: [...out.errors, ...ungroupedMarkerErrors(extras)] } : out;
}

/** One read-back after a failed write: not_applied only when post-state equals pre-state. */
async function probedFailure(
  probe: Probe,
  message: string,
  mayClaimNotApplied: boolean,
  rollback: RollbackStatus | undefined,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  return probedOutput(await probe.read(), message, mayClaimNotApplied, rollback, extras);
}

function probedOutput(
  probed: ProbeResult,
  message: string,
  mayClaimNotApplied: boolean,
  rollback: RollbackStatus | undefined,
  extras: OutputExtras,
): PcbEditOutput {
  const unchanged = probed.unchanged === true;
  const errors = [message, ...(probed.error ? [probed.error] : [])];
  const effectiveRollback = rollback === 'compensated' && !unchanged ? 'partial' : rollback;
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: mayClaimNotApplied && unchanged ? 'not_applied' : 'unknown',
      readBack: probed.readBack,
      ...(effectiveRollback !== undefined ? { rollback: effectiveRollback } : {}),
      errors,
    },
    extras,
  );
}

/** After a requested native group rollback, read back once and grade the rollback. */
async function gradeGroupRollback(
  run: PcbCommandGroupRun<unknown>,
  probe: Probe,
  reason: string,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  const probed = await probe.read();
  const undone = run.rollback === 'compensated' && probed.unchanged === true;
  let rollback: RollbackStatus = run.rollback;
  if (run.rollback === 'compensated' && !undone) rollback = 'partial';
  const errors = [reason, ...(probed.error ? [probed.error] : [])];
  if (run.rollback === 'failed')
    errors.push(`COMMAND_GROUP_ROLLBACK_FAILED: ${DANGLING_GROUP_HINT}`);
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: undone ? 'not_applied' : 'unknown',
      readBack: probed.readBack,
      rollback,
      errors,
    },
    { ...extras, commandGroup: groupInfo(run) },
  );
}

/** An unknown verdict inside a joined user group leaves that generation dangling. */
function settleEditAdmission(
  admission: PcbWriterAdmission,
  out: PcbEditOutput,
  what: string,
): PcbEditOutput {
  const ungrouped = admission.mechanism === 'none';
  const withGroup: PcbEditOutput = ungrouped
    ? out
    : { ...out, commandGroup: { mechanism: admission.mechanism, groupId: admission.groupId } };
  if (out.writeOutcome !== 'unknown') return withGroup;
  // Ungrouped: an 'ungrouped-write' dangling marker blocks begins until forget.
  if (!admission.settleAmbiguous(`${what} outcome unknown`)) return withGroup;
  const hint = ungrouped ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  return { ...withGroup, errors: [...out.errors, `COMMAND_GROUP_DANGLING: ${hint}`] };
}

/**
 * A write that may have been dispatched threw a non-timeout error (e.g. EASYEDA_API_ERROR after
 * the native call ran). In a joined external group or an ungrouped run nothing can roll it
 * back, so the one diagnostic read happens INSIDE the reserved callback and the verdict is
 * settled (markAmbiguous unless the read proves the pre-state) before the runner releases the
 * reservation (review R7 #12). Inside this run's own command group, and for a timeout (no
 * further read), the error is rethrown: the runner rolls the group back or leaves it dangling.
 */
interface ThrownWrite {
  status: 'threw';
  message: string;
  probed: ProbeResult;
}

async function settleThrownWrite(
  err: unknown,
  handle: PcbCommandGroupHandle,
  probe: Probe,
  where: string,
): Promise<ThrownWrite> {
  if (handle.mechanism === 'command-group' || isBridgeTimeout(err)) throw err;
  const probed = await probe.read();
  if (probed.timeout !== undefined) {
    throw new StageTimeoutError(
      `${where} diagnostic read-back`,
      probed.timeout,
      handleGroup(handle),
    );
  }
  return { status: 'threw', message: describeEditError(err, where), probed };
}

/** Why a thrown write leaves the run ambiguous: anything short of a proven pre-state. */
function thrownAmbiguity(result: ThrownWrite): string | undefined {
  return result.probed.unchanged === true
    ? undefined
    : `write threw after dispatch and the read-back does not prove the pre-state: ${result.message}`;
}

function thrownWriteOutput(result: ThrownWrite, extras: OutputExtras): PcbEditOutput {
  return probedOutput(result.probed, result.message, true, undefined, extras);
}

/**
 * Shared writer admission (pcb-command-group.ts) for a PCB write that opens no group:
 * synchronous, immediately before dispatch. Refused (nothing sent) on a dangling, internal,
 * closing or in-flight group; otherwise the reservation is held until the verdict is settled
 * (review R5 #5).
 */
async function runAdmitted(
  pin: PinnedPcb,
  extras: OutputExtras,
  what: string,
  dispatch: () => Promise<PcbEditOutput>,
): Promise<PcbEditOutput> {
  let admission: PcbWriterAdmission;
  try {
    admission = admitPcbWriter(pin.pinned.uuid);
  } catch (err) {
    if (!isPcbCommandGroupError(err)) throw err;
    const commandGroup = {
      mechanism: err.mechanism,
      ...(err.groupId ? { groupId: err.groupId } : {}),
    };
    return refuse('apply', [`${err.code}: ${err.message}`], { ...extras, commandGroup });
  }
  try {
    return settleEditAdmission(admission, await dispatch(), what);
  } catch (err) {
    admission.settleAmbiguous(`${what} failed: ${errorText(err)}`);
    throw err;
  } finally {
    admission.release();
  }
}

// ── easyeda_pcb_modify_primitive ────────────────────────────────────────────

function editVariant<K extends PrimitiveEditKind>(kind: K) {
  return z.object({
    kind: z.literal(kind),
    primitiveId: primitiveIdField,
    properties: PRIMITIVE_PROPERTY_SCHEMAS[kind],
  });
}

const editTargetSchema = z
  .discriminatedUnion('kind', [
    editVariant('line'),
    editVariant('arc'),
    editVariant('via'),
    editVariant('string'),
    editVariant('region'),
    editVariant('pour'),
    editVariant('fill'),
    editVariant('dimension'),
    editVariant('pad'),
    editVariant('polyline'),
    editVariant('component'),
  ])
  .describe('Primitive kind, id and the typed properties to change (mil, degrees).');

export const pcbModifyPrimitiveInputSchema = z.object({
  mode: editModeField,
  primitive: editTargetSchema,
  confirmWrite: editConfirmField,
});
type ModifyInput = z.infer<typeof pcbModifyPrimitiveInputSchema>;

interface ModifyContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  kind: PrimitiveEditKind;
  cls: string;
  id: string;
  nativeProps: Record<string, unknown>;
  keys: string[];
  before: Record<string, unknown>;
  stage: WriteStage;
  extras: OutputExtras;
}

interface RestoreOutcome {
  rollback: RollbackStatus;
  errors: string[];
  after?: Record<string, unknown>;
}

type ModifyResult =
  | { status: 'not_sent'; error: unknown }
  | ThrownWrite
  | { status: 'not_applied'; after: Record<string, unknown> }
  | { status: 'applied'; after: Record<string, unknown>; comparison: EditComparison }
  | { status: 'unacknowledged'; after: Record<string, unknown>; comparison: EditComparison }
  /** Unacknowledged write, state matches neither snapshot nor request: someone else's edit? */
  | { status: 'unattributed'; after: Record<string, unknown>; comparison: EditComparison }
  /** The reply names no primitive, or another one: nothing is attributed or restored. */
  | {
      status: 'misidentified';
      returned: string | undefined;
      after: Record<string, unknown>;
      comparison: EditComparison;
    }
  | { status: 'unverified'; acknowledged: boolean; error: string }
  | {
      status: 'mismatch';
      reason: string;
      after: Record<string, unknown>;
      comparison: EditComparison;
      restore?: RestoreOutcome;
    };

/**
 * What a native modify reply says about the requested primitive: 'none' for the documented
 * undefined (serialised as null), 'requested' only when the reply identifies exactly that
 * primitive, and 'other' for any reply that names a different primitive or none at all. Only
 * 'requested' attributes a change to this call or authorises restoring the snapshot (R6 #2).
 */
type ModifyAck = { kind: 'none' } | { kind: 'requested' } | { kind: 'other'; returned?: string };

function modifyAck(reply: unknown, id: string): ModifyAck {
  if (reply === undefined || reply === null) return { kind: 'none' };
  const returned = nativePrimitiveId(reply);
  if (returned === id) return { kind: 'requested' };
  return { kind: 'other', ...(returned !== undefined ? { returned } : {}) };
}

function modifyProbe(mc: ModifyContext): Probe {
  return {
    async read() {
      const read = await readState(mc.ctx, mc.cls, mc.id, mc.pin.opts);
      if (!read.state)
        return {
          readBack: { before: pickRequestedState(mc.keys, mc.before) },
          error: read.error,
          ...(read.timeout !== undefined ? { timeout: read.timeout } : {}),
        };
      return {
        unchanged: requestedStateEqual(mc.keys, mc.before, read.state, mc.kind),
        readBack: {
          before: pickRequestedState(mc.keys, mc.before),
          after: pickRequestedState(mc.keys, read.state),
        },
      };
    },
  };
}

async function restoreSnapshot(
  mc: ModifyContext,
  mechanism: CommandGroupMechanism,
  groupId: string | undefined,
): Promise<RestoreOutcome> {
  const { properties, missing } = restoreProperties(mc.keys, mc.before, mc.kind);
  if (missing.length > 0) {
    // Never compensate from a manufactured value: a partial restore could still clear a net
    // or name the snapshot never observed (R7 #11). Nothing is sent; the outcome is unknown.
    return {
      rollback: 'failed',
      errors: [
        `RESTORE_SKIPPED: no observable before value for ${missing.join(', ')}; the snapshot was not restored.`,
      ],
    };
  }
  const errors: string[] = [];
  const group = { mechanism, ...(groupId !== undefined ? { groupId } : {}) };
  try {
    await callNative(mc.ctx, `${mc.cls}.modify`, [mc.id, properties], mc.pin.opts);
  } catch (err) {
    // The shared runner marks only the group this run joined dangling (never a later one).
    if (isBridgeTimeout(err)) throw new StageTimeoutError('restore modify', err, group, 'failed');
    return { rollback: 'failed', errors: [...errors, describeEditError(err, 'restore modify')] };
  }
  const read = await readState(mc.ctx, mc.cls, mc.id, mc.pin.opts);
  stopOnTimeout(read, 'restore read-back', group);
  if (!read.state)
    return {
      rollback: 'failed',
      errors: [...errors, `RESTORE_READ_BACK_FAILED: ${read.error ?? ''}`],
    };
  const restored = requestedStateEqual(mc.keys, mc.before, read.state, mc.kind);
  if (!restored)
    errors.push('RESTORE_MISMATCH: read-back after restore differs from the snapshot.');
  return {
    rollback: restored ? 'compensated' : 'partial',
    errors,
    after: read.state,
  };
}

async function undoModify(
  mc: ModifyContext,
  handle: PcbCommandGroupHandle,
  reason: string,
  after: Record<string, unknown>,
  comparison: EditComparison,
): Promise<ModifyResult> {
  if (handle.requestRollback(reason)) return { status: 'mismatch', reason, after, comparison };
  const restore = await restoreSnapshot(mc, handle.mechanism, handle.groupId);
  return { status: 'mismatch', reason, after, comparison, restore };
}

/** reply; error = provably not sent; thrown = may have been dispatched (see settleThrownWrite). */
async function sendModify(
  mc: ModifyContext,
): Promise<{ reply: unknown } | { error: unknown } | { thrown: unknown }> {
  try {
    mc.stage.writeSent = true;
    return {
      reply: await callNative(mc.ctx, `${mc.cls}.modify`, [mc.id, mc.nativeProps], mc.pin.opts),
    };
  } catch (err) {
    if (!writeNotSent(err)) return { thrown: err };
    mc.stage.writeSent = false;
    return { error: err };
  }
}

async function modifyInGroup(
  mc: ModifyContext,
  handle: PcbCommandGroupHandle,
): Promise<ModifyResult> {
  const sent = await sendModify(mc);
  if ('error' in sent) return { status: 'not_sent', error: sent.error };
  if ('thrown' in sent) return settleThrownWrite(sent.thrown, handle, modifyProbe(mc), 'modify');
  const reply = modifyAck(sent.reply, mc.id);
  const ack = reply.kind === 'requested';
  const read = await readState(mc.ctx, mc.cls, mc.id, mc.pin.opts);
  stopOnTimeout(read, `${mc.cls}.get read-back`, handle);
  if (!read.state)
    return { status: 'unverified', acknowledged: ack, error: read.error ?? 'read-back failed' };
  if (reply.kind === 'other') {
    const comparison = compareEdit(mc.nativeProps, mc.before, read.state, mc.kind);
    return { status: 'misidentified', returned: reply.returned, after: read.state, comparison };
  }
  if (!ack && requestedStateEqual(mc.keys, mc.before, read.state, mc.kind)) {
    return { status: 'not_applied', after: read.state };
  }
  const comparison = compareEdit(mc.nativeProps, mc.before, read.state, mc.kind);
  if (comparison.mismatches.length === 0) {
    return { status: ack ? 'applied' : 'unacknowledged', after: read.state, comparison };
  }
  // Same ownership rule as rejected rule writes: nothing attributes this change to our
  // unacknowledged write, so neither restore the snapshot nor roll the group back (R4 #5).
  if (!ack) return { status: 'unattributed', after: read.state, comparison };
  const reason = `READ_BACK_MISMATCH: ${comparison.mismatches.join(', ')} did not take the requested value.`;
  return undoModify(mc, handle, reason, read.state, comparison);
}

function readBackOf(mc: ModifyContext, after?: Record<string, unknown>) {
  return {
    before: pickRequestedState(mc.keys, mc.before),
    ...(after ? { after: pickRequestedState(mc.keys, after) } : {}),
  };
}

function unverifiableWarnings(comparison: EditComparison): string[] {
  return comparison.unverifiable.map(
    (property) =>
      `UNVERIFIED_PROPERTY: ${property} changed but its read-back could not be matched exactly (possible native normalisation).`,
  );
}

type ModifyFinalizer = (
  mc: ModifyContext,
  run: PcbCommandGroupRun<ModifyResult>,
  extras: OutputExtras,
) => Promise<PcbEditOutput> | PcbEditOutput;

const MODIFY_FINALIZERS: Record<ModifyResult['status'], ModifyFinalizer> = {
  not_sent: (_mc, run, extras) =>
    refuse(
      'apply',
      [describeEditError((run.result as { error: unknown }).error, 'modify')],
      extras,
    ),
  threw: (_mc, run, extras) => thrownWriteOutput(run.result as ThrownWrite, extras),
  not_applied: (mc, run, extras) =>
    editOutput(
      {
        mode: 'apply',
        writeOutcome: 'not_applied',
        readBack: readBackOf(mc, (run.result as { after: Record<string, unknown> }).after),
        errors: ['NATIVE_UNDEFINED: modify returned no primitive and the read-back is unchanged.'],
      },
      extras,
    ),
  applied: (mc, run, extras) => {
    const result = run.result as Extract<ModifyResult, { status: 'applied' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'applied',
        verified: result.comparison.unverifiable.length === 0,
        readBack: readBackOf(mc, result.after),
        errors: [],
      },
      {
        ...extras,
        comparison: result.comparison,
        warnings: unverifiableWarnings(result.comparison),
      },
    );
  },
  unacknowledged: (mc, run, extras) => {
    const result = run.result as Extract<ModifyResult, { status: 'unacknowledged' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: readBackOf(mc, result.after),
        errors: [
          'NATIVE_UNDEFINED: modify returned no primitive although the read-back shows the request; a native undefined is never success.',
        ],
      },
      { ...extras, comparison: result.comparison },
    );
  },
  unattributed: (mc, run, extras) => {
    const result = run.result as Extract<ModifyResult, { status: 'unattributed' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: readBackOf(mc, result.after),
        errors: [
          'NATIVE_UNDEFINED: modify returned no primitive and the read-back matches neither the snapshot nor the request.',
          'RESTORE_SKIPPED: the write was not acknowledged, so the observed change cannot be attributed to this call (another writer may have edited it); the snapshot was not restored and no rollback was requested.',
        ],
      },
      { ...extras, comparison: result.comparison },
    );
  },
  misidentified: (mc, run, extras) => {
    const result = run.result as Extract<ModifyResult, { status: 'misidentified' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: readBackOf(mc, result.after),
        errors: [
          `NATIVE_IDENTITY_MISMATCH: modify returned ${result.returned ?? 'no primitive id'} instead of ${mc.id}; the reply does not acknowledge the requested primitive.`,
          'RESTORE_SKIPPED: the observed state cannot be attributed to this call (another writer may have edited it); the snapshot was not restored and no rollback was requested.',
        ],
      },
      { ...extras, comparison: result.comparison },
    );
  },
  unverified: (mc, run, extras) => {
    const result = run.result as Extract<ModifyResult, { status: 'unverified' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: result.acknowledged ? 'applied' : 'unknown',
        readBack: readBackOf(mc),
        errors: [`READ_BACK_FAILED: ${result.error}`],
      },
      extras,
    );
  },
  mismatch: (mc, run, extras) => finalizeModifyMismatch(mc, run, extras),
};

async function finalizeModifyMismatch(
  mc: ModifyContext,
  run: PcbCommandGroupRun<ModifyResult>,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  const result = run.result as Extract<ModifyResult, { status: 'mismatch' }>;
  const withComparison = { ...extras, comparison: result.comparison };
  if (!result.restore)
    return gradeGroupRollback(run, modifyProbe(mc), result.reason, withComparison);
  const restore = result.restore;
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: restore.rollback === 'compensated' ? 'not_applied' : 'unknown',
      readBack: {
        ...readBackOf(mc, result.after),
        ...(restore.after ? { restored: pickRequestedState(mc.keys, restore.after) } : {}),
      },
      rollback: restore.rollback,
      errors: [result.reason, ...restore.errors],
    },
    withComparison,
  );
}

async function applyModify(mc: ModifyContext): Promise<PcbEditOutput> {
  let run: PcbCommandGroupRun<ModifyResult>;
  try {
    run = await runInPcbCommandGroup(
      mc.ctx,
      `easyeda-mcp modify ${mc.cls}`,
      groupOptions(mc.pin),
      (handle) => settleInGroup(handle, modifyInGroup(mc, handle), modifyAmbiguity),
    );
  } catch (err) {
    return handleRunError(err, mc.stage, modifyProbe(mc), mc.extras);
  }
  const extras = { ...mc.extras, commandGroup: groupInfo(run) };
  return withAmbiguousSettlement(run, await MODIFY_FINALIZERS[run.result.status](mc, run, extras));
}

/**
 * Why a modify result is graded 'unknown' without a group rollback (see MODIFY_FINALIZERS), or
 * undefined. Settled inside the run, so an internal group is not committed and an external or
 * ungrouped reservation is not released unsettled.
 */
function modifyAmbiguity(result: ModifyResult): string | undefined {
  switch (result.status) {
    case 'threw':
      return thrownAmbiguity(result);
    case 'unacknowledged':
    case 'unattributed':
    case 'misidentified':
      return `modify outcome unknown (${result.status})`;
    case 'unverified':
      return result.acknowledged ? undefined : 'modify unacknowledged and read-back failed';
    case 'mismatch':
      return result.restore && result.restore.rollback !== 'compensated'
        ? 'modify read-back mismatch and the restore was not verified'
        : undefined;
    default:
      return undefined;
  }
}

/** Mark the run ambiguous (handle.markAmbiguous) when the result is graded unknown. */
async function settleInGroup<R>(
  handle: PcbCommandGroupHandle,
  pending: Promise<R>,
  ambiguity: (result: R) => string | undefined,
): Promise<R> {
  const result = await pending;
  const reason = ambiguity(result);
  if (reason !== undefined) handle.markAmbiguous(reason);
  return result;
}

/** An ambiguous run was settled before release: say which dangling record now blocks writes. */
function withAmbiguousSettlement(
  run: PcbCommandGroupRun<unknown>,
  out: PcbEditOutput,
): PcbEditOutput {
  if (!run.ambiguous?.dangling) return out;
  const hint = run.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  const state =
    run.mechanism === 'command-group'
      ? `command group ${run.groupId ?? 'unknown'} was neither committed nor rolled back`
      : 'the PCB was marked';
  return {
    ...out,
    errors: [
      ...out.errors,
      `COMMAND_GROUP_DANGLING: the outcome is unknown, so ${state} and left dangling. ${hint}`,
    ],
  };
}

/** Checks that need the existing primitive: a dimension's coordinate count vs its type. */
function modifyShapeProblem(
  primitive: ModifyInput['primitive'],
  state: Record<string, unknown>,
): string | undefined {
  if (primitive.kind !== 'dimension') return undefined;
  return dimensionCoordinateProblem(primitive.properties as Record<string, unknown>, state);
}

async function handleModifyPrimitive(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(ctx, raw, pcbModifyPrimitiveInputSchema as z.ZodType<ModifyInput>);
  if (!isPrepared(prepared)) return prepared;
  const { input, pin } = prepared;
  const cls = PRIMITIVE_CLASS[input.primitive.kind];
  const nativeProps = toNativeProperties(input.primitive.properties as Record<string, unknown>);
  const id = input.primitive.primitiveId;
  const extras: OutputExtras = {
    plan: [{ path: `${cls}.modify`, args: [id, nativeProps] }],
    pinned: pin.pinned,
    primitiveId: id,
  };
  const before = await readState(ctx, cls, id, pin.opts);
  if (!before.state) {
    return refuse(
      input.mode,
      [`PRIMITIVE_NOT_FOUND: ${before.error ?? id} No write attempted.`],
      extras,
    );
  }
  const shapeProblem = modifyShapeProblem(input.primitive, before.state);
  if (shapeProblem) return refuse(input.mode, [`${shapeProblem} No write attempted.`], extras);
  const keys = Object.keys(nativeProps);
  if (input.mode === 'preview') {
    return editOutput(
      {
        mode: 'preview',
        writeOutcome: 'not_attempted',
        readBack: { before: pickRequestedState(keys, before.state) },
      },
      extras,
    );
  }
  return applyModify({
    ctx,
    pin,
    kind: input.primitive.kind,
    cls,
    id,
    nativeProps,
    keys,
    before: before.state,
    stage: { writeSent: false },
    extras,
  });
}

// ── creates: easyeda_pcb_add_pad / easyeda_pcb_add_fill ─────────────────────

interface CreateContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  kind: PrimitiveEditKind;
  cls: string;
  args: unknown[];
  /** Modify-option-style keys with native values to compare on read-back. */
  expected: Record<string, unknown>;
  beforeIds: Set<string>;
  stage: WriteStage;
  extras: OutputExtras;
}

type CreateResult =
  | { status: 'not_sent'; error: unknown }
  | ThrownWrite
  | { status: 'created'; id: string; after: Record<string, unknown>; comparison: EditComparison }
  | { status: 'unverified'; id: string; error: string }
  | { status: 'not_created' }
  | { status: 'unidentified'; candidates?: string[]; error?: string; rolledBack: boolean }
  | {
      status: 'mismatch';
      id: string;
      reason: string;
      comparison: EditComparison;
      compensation?: { rollback: RollbackStatus; errors: string[] };
    };

/** New ids and vanished baseline ids of a validated post-create inventory. */
function inventoryDelta(
  beforeIds: Set<string>,
  after: Set<string>,
): { candidates: string[]; missing: string[]; unchanged: boolean } {
  const candidates = [...after].filter((id) => !beforeIds.has(id));
  const missing = [...beforeIds].filter((id) => !after.has(id));
  return { candidates, missing, unchanged: candidates.length === 0 && missing.length === 0 };
}

/**
 * Unchanged only when the post inventory equals the baseline exactly: "no new id" alone is
 * not proof (a baseline primitive may have vanished; review R3 #15).
 */
function createProbe(cc: CreateContext): Probe {
  return {
    async read() {
      const read = await tryReadIdSet(cc.ctx, cc.cls, cc.pin.opts);
      if (!read.ids) return { readBack: {}, error: read.error, timeout: read.timeout };
      const delta = inventoryDelta(cc.beforeIds, read.ids);
      return {
        unchanged: delta.unchanged,
        readBack: {
          candidatePrimitiveIds: delta.candidates,
          ...(delta.missing.length > 0 ? { missingBaselineIds: delta.missing } : {}),
        },
        ...(delta.missing.length > 0
          ? { error: `BASELINE_CHANGED: ${delta.missing.join(', ')} vanished from the inventory.` }
          : {}),
      };
    },
  };
}

async function deleteCreated(
  cc: CreateContext,
  id: string,
  handle: PcbCommandGroupHandle,
): Promise<{ rollback: RollbackStatus; errors: string[] }> {
  // Explicit deletion only of an id this call owns: never a baseline primitive (R3 #3).
  if (cc.beforeIds.has(id)) {
    return {
      rollback: 'failed',
      errors: [`COMPENSATION_REFUSED: ${id} existed before the create; it is never deleted.`],
    };
  }
  try {
    const reply = await callNative(cc.ctx, `${cc.cls}.delete`, [[id]], cc.pin.opts);
    if (reply !== true)
      return {
        rollback: 'failed',
        errors: [
          `COMPENSATION_REJECTED: ${cc.cls}.delete returned ${JSON.stringify(reply) ?? 'undefined'}.`,
        ],
      };
  } catch (err) {
    // A timed-out compensation may still run: surface it to the runner (group dangling).
    if (isBridgeTimeout(err)) {
      throw new StageTimeoutError('compensating delete', err, handleGroup(handle), 'failed');
    }
    return { rollback: 'failed', errors: [describeEditError(err, 'compensating delete')] };
  }
  const probed = await createProbe(cc).read();
  if (probed.timeout !== undefined) {
    throw new StageTimeoutError(
      'compensation read-back',
      probed.timeout,
      handleGroup(handle),
      'failed',
    );
  }
  if (probed.unchanged === true) return { rollback: 'compensated', errors: [] };
  return {
    rollback: 'failed',
    errors: [`COMPENSATION_UNVERIFIED: ${probed.error ?? `${id} is still listed.`}`],
  };
}

async function identifyWithoutId(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
): Promise<CreateResult> {
  const read = await tryReadIdSet(cc.ctx, cc.cls, cc.pin.opts);
  stopOnTimeout(read, `${cc.cls}.getAllPrimitiveId read-back`, handle);
  if (!read.ids) return { status: 'unidentified', error: read.error, rolledBack: false };
  const delta = inventoryDelta(cc.beforeIds, read.ids);
  if (delta.unchanged) return { status: 'not_created' };
  if (delta.candidates.length === 0) {
    return {
      status: 'unidentified',
      candidates: [],
      error: `BASELINE_CHANGED: no new id, but ${delta.missing.join(', ')} vanished from the inventory.`,
      rolledBack: false,
    };
  }
  const rolledBack = handle.requestRollback('NATIVE_UNDEFINED: create returned no primitive id.');
  return { status: 'unidentified', candidates: delta.candidates, rolledBack };
}

/** A returned id that already existed is no proof of a create: report it, never compensate. */
function staleReturnedId(id: string): CreateResult {
  return {
    status: 'unidentified',
    candidates: [],
    error: `RETURNED_ID_NOT_FRESH: create returned ${id}, which existed before the call; it is not treated as created and never deleted.`,
    rolledBack: false,
  };
}

async function createInGroup(
  cc: CreateContext,
  handle: PcbCommandGroupHandle,
): Promise<CreateResult> {
  let reply: unknown;
  try {
    cc.stage.writeSent = true;
    reply = await callNative(cc.ctx, `${cc.cls}.create`, cc.args, cc.pin.opts);
  } catch (err) {
    if (!writeNotSent(err)) return settleThrownWrite(err, handle, createProbe(cc), 'create');
    cc.stage.writeSent = false;
    return { status: 'not_sent', error: err };
  }
  const id = nativePrimitiveId(reply);
  if (!id) return identifyWithoutId(cc, handle);
  if (cc.beforeIds.has(id)) return staleReturnedId(id);
  const read = await readState(cc.ctx, cc.cls, id, cc.pin.opts);
  stopOnTimeout(read, `${cc.cls}.get read-back`, handle);
  if (!read.state) return { status: 'unverified', id, error: read.error ?? 'read-back failed' };
  const comparison = compareEdit(cc.expected, undefined, read.state, cc.kind);
  if (comparison.mismatches.length === 0)
    return { status: 'created', id, after: read.state, comparison };
  const reason = `READ_BACK_MISMATCH: ${comparison.mismatches.join(', ')} differ from the request.`;
  if (handle.requestRollback(reason)) return { status: 'mismatch', id, reason, comparison };
  return {
    status: 'mismatch',
    id,
    reason,
    comparison,
    compensation: await deleteCreated(cc, id, handle),
  };
}

type CreateFinalizer = (
  cc: CreateContext,
  run: PcbCommandGroupRun<CreateResult>,
  extras: OutputExtras,
) => Promise<PcbEditOutput> | PcbEditOutput;

const CREATE_FINALIZERS: Record<CreateResult['status'], CreateFinalizer> = {
  not_sent: (_cc, run, extras) =>
    refuse(
      'apply',
      [describeEditError((run.result as { error: unknown }).error, 'create')],
      extras,
    ),
  threw: (_cc, run, extras) => thrownWriteOutput(run.result as ThrownWrite, extras),
  created: (cc, run, extras) => {
    const result = run.result as Extract<CreateResult, { status: 'created' }>;
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'applied',
        verified: result.comparison.unverifiable.length === 0,
        readBack: pickRequestedState(Object.keys(cc.expected), result.after),
        errors: [],
      },
      {
        ...extras,
        primitiveId: result.id,
        comparison: result.comparison,
        warnings: unverifiableWarnings(result.comparison),
      },
    );
  },
  unverified: (_cc, run, extras) => {
    const result = run.result as Extract<CreateResult, { status: 'unverified' }>;
    return editOutput(
      { mode: 'apply', writeOutcome: 'applied', errors: [`READ_BACK_FAILED: ${result.error}`] },
      { ...extras, primitiveId: result.id },
    );
  },
  not_created: (_cc, _run, extras) =>
    editOutput(
      {
        mode: 'apply',
        writeOutcome: 'not_applied',
        readBack: { candidatePrimitiveIds: [] },
        errors: [
          'NATIVE_UNDEFINED: create returned no primitive and no new primitive id appeared.',
        ],
      },
      extras,
    ),
  unidentified: (cc, run, extras) => finalizeUnidentified(cc, run, extras),
  mismatch: (cc, run, extras) => finalizeCreateMismatch(cc, run, extras),
};

async function finalizeUnidentified(
  cc: CreateContext,
  run: PcbCommandGroupRun<CreateResult>,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  const result = run.result as Extract<CreateResult, { status: 'unidentified' }>;
  const reason =
    'NATIVE_UNDEFINED: create returned no primitive id; a native undefined is never success.';
  if (result.rolledBack) return gradeGroupRollback(run, createProbe(cc), reason, extras);
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      readBack: { candidatePrimitiveIds: result.candidates ?? [] },
      errors: [reason, ...(result.error ? [result.error] : [])],
    },
    extras,
  );
}

async function finalizeCreateMismatch(
  cc: CreateContext,
  run: PcbCommandGroupRun<CreateResult>,
  extras: OutputExtras,
): Promise<PcbEditOutput> {
  const result = run.result as Extract<CreateResult, { status: 'mismatch' }>;
  const withComparison = { ...extras, primitiveId: result.id, comparison: result.comparison };
  if (!result.compensation)
    return gradeGroupRollback(run, createProbe(cc), result.reason, withComparison);
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: result.compensation.rollback === 'compensated' ? 'not_applied' : 'unknown',
      rollback: result.compensation.rollback,
      errors: [result.reason, ...result.compensation.errors],
    },
    withComparison,
  );
}

interface CreateSpec {
  kind: 'pad' | 'fill';
  cls: string;
  label: string;
  args: unknown[];
  expected: Record<string, unknown>;
}

async function runCreate(
  ctx: ToolContext,
  mode: NativeWriteMode,
  pin: PinnedPcb,
  spec: CreateSpec,
): Promise<PcbEditOutput> {
  const extras: OutputExtras = {
    plan: [{ path: `${spec.cls}.create`, args: spec.args }],
    pinned: pin.pinned,
  };
  if (mode === 'preview')
    return editOutput({ mode: 'preview', writeOutcome: 'not_attempted' }, extras);
  const before = await tryReadIdSet(ctx, spec.cls, pin.opts);
  if (!before.ids)
    return refuse(
      'apply',
      [`PRE_STATE_UNREADABLE: ${before.error ?? ''} No write attempted.`],
      extras,
    );
  const cc: CreateContext = {
    ctx,
    pin,
    kind: spec.kind,
    cls: spec.cls,
    args: spec.args,
    expected: spec.expected,
    beforeIds: before.ids,
    stage: { writeSent: false },
    extras,
  };
  let run: PcbCommandGroupRun<CreateResult>;
  try {
    run = await runInPcbCommandGroup(
      ctx,
      `easyeda-mcp ${spec.label}`,
      groupOptions(pin),
      (handle) => settleInGroup(handle, createInGroup(cc, handle), createAmbiguity),
    );
  } catch (err) {
    return handleRunError(err, cc.stage, createProbe(cc), extras);
  }
  const out = await CREATE_FINALIZERS[run.result.status](cc, run, {
    ...extras,
    commandGroup: groupInfo(run),
  });
  return withAmbiguousSettlement(run, out);
}

/** Why a create result is graded 'unknown' without a group rollback, or undefined. */
function createAmbiguity(result: CreateResult): string | undefined {
  if (result.status === 'threw') return thrownAmbiguity(result);
  if (result.status === 'unidentified' && !result.rolledBack) {
    return 'create returned no attributable primitive id';
  }
  if (result.status === 'mismatch' && result.compensation) {
    return result.compensation.rollback === 'compensated'
      ? undefined
      : 'create read-back mismatch and the compensating delete was not verified';
  }
  return undefined;
}

// pad

const PAD_LAYERS = { top: 1, bottom: 2, multi: 12 } as const;

export const pcbAddPadInputSchema = z
  .object({
    mode: editModeField,
    layer: z
      .enum(['top', 'bottom', 'multi'])
      .describe('top 1 / bottom 2 SMD pad, multi 12 for a through-hole pad or NPTH hole.'),
    padNumber: z.string().trim().min(1).max(64).describe('Pad number label.'),
    x: z.number().finite().describe('Centre X in native PCB mil.'),
    y: z.number().finite().describe('Centre Y in native PCB mil.'),
    rotation: z.number().finite().default(0).describe('Rotation in degrees.'),
    shape: padShapeSchema.describe('Pad copper shape; rect cornerRatio is a ratio, not a radius.'),
    net: z.string().max(255).default('').describe('Net name; empty for no net.'),
    hole: padHoleSchema
      .optional()
      .describe(
        'Drill; required for layer multi, not allowed otherwise. Slot is width then overall length.',
      ),
    plated: z.boolean().default(true).describe('Plated hole wall; false makes an NPTH hole.'),
    confirmWrite: editConfirmField,
  })
  .refine((pad) => (pad.layer === 'multi') === (pad.hole !== undefined), {
    message: 'hole is required for layer multi and not allowed for top or bottom.',
  });
type AddPadInput = z.infer<typeof pcbAddPadInputSchema>;

export function padCreateSpec(input: AddPadInput): CreateSpec {
  const layer = PAD_LAYERS[input.layer];
  const pad = padShapeTuple(input.shape);
  const hole = input.hole ? padHoleTuple(input.hole) : null;
  const metallization = hole !== null && input.plated;
  return {
    kind: 'pad',
    cls: 'PCB_PrimitivePad',
    label: 'add pad',
    // create(layer, padNumber, x, y, rotation, pad, net, hole, holeOffsetX, holeOffsetY,
    //        holeRotation, metallization, padType NORMAL=0) — d.ts 29256.
    args: [
      layer,
      input.padNumber,
      input.x,
      input.y,
      input.rotation,
      pad,
      input.net,
      hole,
      0,
      0,
      0,
      metallization,
      0,
    ],
    expected: {
      layer,
      padNumber: input.padNumber,
      x: input.x,
      y: input.y,
      rotation: input.rotation,
      pad,
      net: input.net,
      hole,
      ...(hole !== null ? { metallization } : {}),
    },
  };
}

async function handleAddPad(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(
    ctx,
    raw,
    pcbAddPadInputSchema as unknown as z.ZodType<AddPadInput>,
  );
  if (!isPrepared(prepared)) return prepared;
  return runCreate(ctx, prepared.input.mode, prepared.pin, padCreateSpec(prepared.input));
}

// fill

export const pcbAddFillInputSchema = z.object({
  mode: editModeField,
  layer: z
    .number()
    .int()
    .refine(isFillLayer, { message: 'layer must be a TPCB_LayersOfFill id.' })
    .describe(
      'Fill layer: copper 1/2/15-44, silk/mask/paste/assembly 3-10, document 13, mechanical 14, custom 71-100, or 12 for a board cut-out.',
    ),
  polygon: singlePolygonInputSchema,
  net: z.string().max(255).default('').describe('Net name; empty for no net.'),
  fillMode: z
    .literal('solid')
    .default('solid')
    .describe(
      'EPCB_PrimitiveFillMode SOLID = 0; mesh and inner-plane modes are reserved natively.',
    ),
  lineWidth: z.number().finite().positive().optional().describe('Outline width in mil.'),
  confirmWrite: editConfirmField,
});
type AddFillInput = z.infer<typeof pcbAddFillInputSchema>;

export function fillCreateSpec(input: AddFillInput): CreateSpec {
  const polygon = taggedPolygon(input.polygon);
  return {
    kind: 'fill',
    cls: 'PCB_PrimitiveFill',
    label: 'add fill',
    // create(layer, complexPolygon, net, fillMode, lineWidth, primitiveLock) — d.ts 26861.
    args: [input.layer, polygon, input.net, 0, input.lineWidth],
    expected: {
      layer: input.layer,
      complexPolygon: polygon,
      net: input.net,
      fillMode: 0,
      ...(input.lineWidth !== undefined ? { lineWidth: input.lineWidth } : {}),
    },
  };
}

async function handleAddFill(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(
    ctx,
    raw,
    pcbAddFillInputSchema as unknown as z.ZodType<AddFillInput>,
  );
  if (!isPrepared(prepared)) return prepared;
  return runCreate(ctx, prepared.input.mode, prepared.pin, fillCreateSpec(prepared.input));
}

// ── easyeda_pcb_delete_primitives ───────────────────────────────────────────

export const pcbDeletePrimitivesInputSchema = z.object({
  mode: editModeField,
  kind: z
    .enum(DELETABLE_PRIMITIVE_KINDS)
    .describe('Primitive kind; components cannot be deleted here.'),
  primitiveIds: z.array(primitiveIdField).min(1).max(200),
  expectedCount: z
    .number()
    .int()
    .min(1)
    .max(200)
    .describe('Must equal the number of primitiveIds.'),
  confirmWrite: editConfirmField,
});
type DeleteInput = z.infer<typeof pcbDeletePrimitivesInputSchema>;

interface DeleteContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  cls: string;
  ids: string[];
  beforeIds: Set<string>;
  extras: OutputExtras;
}

/** Ids a direct get still returns, or why that read is not evidence (timeout kept typed). */
interface ReturnedRead {
  found?: Map<string, Record<string, unknown>>;
  error?: string;
  timeout?: unknown;
}

/**
 * Add one chunk's items: every item must identify itself as one of the requested ids, once.
 * The native array overload omits unmatched ids (d.ts ~28101), so a null/undefined element is
 * malformed evidence, never "absent" (review R6 #16). A valid empty array stays readable.
 * Returns an error for a malformed chunk (the whole read is then unreadable).
 */
function addReturnedChunk(
  found: Map<string, Record<string, unknown>>,
  chunk: readonly string[],
  items: unknown,
  where: string,
): string | undefined {
  if (!Array.isArray(items)) return `READ_BACK_UNREADABLE: ${where} returned no list.`;
  for (const item of items) {
    if (item === null || item === undefined)
      return `READ_BACK_UNREADABLE: ${where} returned a null element; the native list omits unmatched ids, so the read is not evidence.`;
    const id = nativePrimitiveId(item);
    if (id === undefined || !chunk.includes(id) || found.has(id))
      return `READ_BACK_UNREADABLE: ${where} returned ${id ?? 'an unidentified item'}, which is not one requested id; the read is not evidence.`;
    found.set(id, nativeState(item) ?? {});
  }
  return undefined;
}

/**
 * Map of id → shallow state for ids a direct get still returns, paged in GET_CHUNK calls.
 * A timeout stops every later chunk and stays typed; a failed or malformed chunk makes the
 * whole read unreadable (never an empty map; review R5 #7).
 */
async function readReturned(
  ctx: ToolContext,
  cls: string,
  ids: readonly string[],
  opts: NativeCallOptions,
): Promise<ReturnedRead> {
  const where = `${cls}.get`;
  const found = new Map<string, Record<string, unknown>>();
  for (let offset = 0; offset < ids.length; offset += GET_CHUNK) {
    const chunk = ids.slice(offset, offset + GET_CHUNK);
    let items: unknown;
    try {
      items = await callNative(ctx, where, [chunk], { ...opts, maxDepth: ID_DEPTH });
    } catch (err) {
      return {
        error: describeEditError(err, where),
        ...(isBridgeTimeout(err) ? { timeout: err } : {}),
      };
    }
    const problem = addReturnedChunk(found, chunk, items, where);
    if (problem) return { error: problem };
  }
  return { found };
}

function summarize(returned: Map<string, Record<string, unknown>> | undefined) {
  if (!returned) return undefined;
  return [...returned.entries()].map(([primitiveId, state]) => ({
    primitiveId,
    layer: state.Layer ?? null,
    net: state.Net ?? null,
  }));
}

/**
 * not_applied only when the post inventory was read and equals the baseline exactly (no
 * vanished and no new ids; review R4 #14) and every target is still present.
 */
function deleteOutcome(
  reply: unknown,
  failure: unknown,
  statuses: DeletionStatus[],
  inventoryUnchanged: boolean,
  verificationTimedOut: boolean,
): WriteOutcome {
  if (verificationTimedOut) return 'unknown';
  const all = (status: DeletionStatus) => statuses.every((s) => s === status);
  if (all('deleted')) return reply === true ? 'applied' : 'unknown';
  const nativeSaidNo = failure === undefined ? reply !== true : !isBridgeTimeout(failure);
  return all('present') && nativeSaidNo && inventoryUnchanged ? 'not_applied' : 'unknown';
}

function deleteErrors(
  reply: unknown,
  failure: unknown,
  statuses: DeletionStatus[],
  consistent: boolean,
): string[] {
  const errors: string[] = [];
  if (failure !== undefined) errors.push(describeEditError(failure, 'delete'));
  else if (reply !== true)
    errors.push(`NATIVE_REJECTED: delete returned ${JSON.stringify(reply) ?? 'undefined'}.`);
  if (statuses.includes('present'))
    errors.push('NOT_DELETED: some primitives are still present; see deletion.');
  if (statuses.includes('unreadable')) {
    errors.push(
      `READ_BACK_UNPROVEN: ${consistent ? '' : 'the id inventory was unreadable or lost unrelated ids; '}absence is not proof of deletion.`,
    );
  }
  return errors;
}

const GETS_SKIPPED =
  'READ_BACK_LIMITED: the delete failed or timed out, so only the id inventory was read; absence from it alone is not proof of deletion.';

interface DeleteEvidence {
  after: { ids?: Set<string>; error?: string; timeout?: unknown };
  returned: ReturnedRead;
  timedOut: boolean;
}

/**
 * One read-back, never a retry. After a timeout or native throw the delete may still be
 * running: read only the id inventory (one getAllPrimitiveId call) and skip the chunked
 * direct gets. After a returned reply, the inventory plus the direct gets (paged in GET_CHUNK
 * calls) form one logical read-back of the same targets. A verification timeout stops every
 * later call (review R5 #7).
 */
async function readDeleteEvidence(dc: DeleteContext, failure: unknown): Promise<DeleteEvidence> {
  const after = await tryReadIdSet(dc.ctx, dc.cls, dc.pin.opts);
  if (after.timeout !== undefined) return { after, returned: {}, timedOut: true };
  if (failure !== undefined) return { after, returned: { error: GETS_SKIPPED }, timedOut: false };
  const returned = await readReturned(dc.ctx, dc.cls, dc.ids, dc.pin.opts);
  return { after, returned, timedOut: returned.timeout !== undefined };
}

/** Absence is deletion only when the direct gets were read; otherwise it is unproven. */
function deletionStatuses(dc: DeleteContext, evidence: DeleteEvidence) {
  const found = evidence.returned.found;
  const classified = classifyDeletion(
    dc.ids,
    dc.beforeIds,
    evidence.after.ids,
    new Set(found?.keys() ?? []),
  );
  if (found !== undefined) return classified;
  const statuses = Object.fromEntries(
    Object.entries(classified.statuses).map(([id, status]) => [
      id,
      status === 'deleted' ? 'unreadable' : status,
    ]),
  ) as Record<string, DeletionStatus>;
  return { statuses, inventoryConsistent: classified.inventoryConsistent };
}

async function dispatchDelete(dc: DeleteContext): Promise<PcbEditOutput> {
  let reply: unknown;
  let failure: unknown;
  try {
    reply = await callNative(dc.ctx, `${dc.cls}.delete`, [dc.ids], {
      ...dc.pin.opts,
      timeoutMs: SLOW_TIMEOUT_MS,
    });
  } catch (err) {
    if (writeNotSent(err)) return refuse('apply', [describeEditError(err, 'delete')], dc.extras);
    failure = err;
  }
  const evidence = await readDeleteEvidence(dc, failure);
  const { statuses, inventoryConsistent } = deletionStatuses(dc, evidence);
  const values = Object.values(statuses);
  const afterIds = evidence.after.ids;
  const delta = afterIds ? inventoryDelta(dc.beforeIds, afterIds) : undefined;
  const outcome = deleteOutcome(
    reply,
    failure,
    values,
    delta?.unchanged === true,
    evidence.timedOut,
  );
  const readErrors = [evidence.after.error, evidence.returned.error].filter(
    (e): e is string => e !== undefined,
  );
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: outcome,
      verified: outcome === 'applied',
      readBack: {
        nativeResult: reply ?? null,
        inventoryConsistent,
        ...(delta ? { addedIds: delta.candidates, removedIds: delta.missing } : {}),
      },
      errors: [...deleteErrors(reply, failure, values, inventoryConsistent), ...readErrors],
    },
    { ...dc.extras, deletion: statuses },
  );
}

function applyDelete(dc: DeleteContext): Promise<PcbEditOutput> {
  return runAdmitted(dc.pin, dc.extras, `${dc.cls}.delete`, () => dispatchDelete(dc));
}

async function handleDeletePrimitives(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(
    ctx,
    raw,
    pcbDeletePrimitivesInputSchema as z.ZodType<DeleteInput>,
    (input) => validateDeleteRequest(input.primitiveIds, input.expectedCount),
  );
  if (!isPrepared(prepared)) return prepared;
  const { input, pin } = prepared;
  const cls = PRIMITIVE_CLASS[input.kind];
  const extras: OutputExtras = {
    plan: [{ path: `${cls}.delete`, args: [input.primitiveIds] }],
    pinned: pin.pinned,
  };
  const before = await tryReadIdSet(ctx, cls, pin.opts);
  if (!before.ids)
    return refuse(
      input.mode,
      [`PRE_STATE_UNREADABLE: ${before.error ?? ''} No write attempted.`],
      extras,
    );
  const beforeIds = before.ids;
  const missing = input.primitiveIds.filter((id) => !beforeIds.has(id));
  const resolved = await readReturned(ctx, cls, input.primitiveIds, pin.opts);
  // A timed-out preflight read may still be running: abort before any delete (review R5 #7).
  if (resolved.timeout !== undefined)
    return refuse(
      input.mode,
      [`PRE_STATE_UNREADABLE: ${resolved.error ?? ''} No write attempted.`],
      extras,
    );
  const summary = summarize(resolved.found);
  if (missing.length > 0) {
    return refuse(
      input.mode,
      [
        `PRIMITIVE_NOT_FOUND: ${missing.join(', ')} not listed by ${cls}.getAllPrimitiveId (footprint-internal primitives are never listed). No write attempted.`,
      ],
      extras,
    );
  }
  if (input.mode === 'preview') {
    return editOutput(
      { mode: 'preview', writeOutcome: 'not_attempted', readBack: { resolved: summary ?? null } },
      extras,
    );
  }
  return applyDelete({ ctx, pin, cls, ids: input.primitiveIds, beforeIds, extras });
}

// ── easyeda_pcb_manage_pad_pair_group ───────────────────────────────────────

const padRef = z.string().trim().min(1).max(128);
export const pcbPadPairGroupInputSchema = z.object({
  mode: editModeField,
  action: z.enum(['create', 'delete', 'rename', 'add_pairs', 'remove_pairs']),
  name: z.string().trim().min(1).max(128).describe('Existing group name (new name for create).'),
  newName: z.string().trim().min(1).max(128).optional().describe('Required for rename.'),
  pairs: z
    .array(z.tuple([padRef, padRef]))
    .max(500)
    .optional()
    .describe('Pad pairs: free pad primitive ids or designator:padNumber, e.g. R1:1.'),
  confirmWrite: editConfirmField,
});
type PadPairInput = z.infer<typeof pcbPadPairGroupInputSchema>;

const PAD_PAIR_GETTER = 'PCB_Drc.getAllPadPairGroups';

/** Groups, or 'no-getter' when the runtime lacks the getter. Throws on other failures. */
async function readPadPairGroups(
  ctx: ToolContext,
  opts: NativeCallOptions,
): Promise<PadPairGroup[] | 'no-getter'> {
  let raw: unknown;
  try {
    raw = await callNative(ctx, PAD_PAIR_GETTER, [], opts);
  } catch (err) {
    if (isNativeUnavailable(err)) return 'no-getter';
    throw err;
  }
  const groups = normalizePadPairGroups(raw);
  if (!groups) throw invalidResult(PAD_PAIR_GETTER);
  return groups;
}

interface PadPairRead {
  groups?: PadPairGroup[] | 'no-getter';
  error?: string;
  /** Kept typed: a timed-out read is never "no groups" (review R5 pattern a). */
  timeout?: unknown;
}

async function tryReadPadPairGroups(
  ctx: ToolContext,
  opts: NativeCallOptions,
): Promise<PadPairRead> {
  try {
    return { groups: await readPadPairGroups(ctx, opts) };
  } catch (err) {
    return {
      error: describeEditError(err, PAD_PAIR_GETTER),
      ...(isBridgeTimeout(err) ? { timeout: err } : {}),
    };
  }
}

interface PadPairContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  req: PadPairRequest;
  step: NativeStep;
  before: PadPairGroup[] | 'no-getter';
  extras: OutputExtras;
}

function padPairSuccess(pc: PadPairContext, after: PadPairRead): PcbEditOutput {
  // An acknowledged write whose verification timed out is unknown, never applied.
  if (after.timeout !== undefined) {
    return editOutput(
      { mode: 'apply', writeOutcome: 'unknown', errors: [after.error ?? 'READ_BACK_TIMEOUT'] },
      pc.extras,
    );
  }
  if (pc.before === 'no-getter' || after.groups === undefined || after.groups === 'no-getter') {
    const reason =
      after.error ??
      'NO_GETTER: PCB_Drc.getAllPadPairGroups is unavailable; the write is unverified.';
    return editOutput(
      { mode: 'apply', writeOutcome: 'applied', verified: false, errors: [reason] },
      pc.extras,
    );
  }
  const problems = checkPadPairReadBack(pc.req, pc.before, after.groups);
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: problems.length === 0 ? 'applied' : 'unknown',
      verified: problems.length === 0,
      readBack: { before: pc.before, after: after.groups },
      errors: problems.map((p) => `READ_BACK_MISMATCH: ${p}`),
    },
    pc.extras,
  );
}

function padPairFailure(
  pc: PadPairContext,
  message: string,
  mayClaimNotApplied: boolean,
  after: PadPairRead,
): PcbEditOutput {
  const readable = Array.isArray(after.groups) && Array.isArray(pc.before);
  const unchanged =
    readable && padPairGroupsEqual(pc.before as PadPairGroup[], after.groups as PadPairGroup[]);
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: mayClaimNotApplied && unchanged ? 'not_applied' : 'unknown',
      ...(readable ? { readBack: { before: pc.before, after: after.groups } } : {}),
      errors: [message, ...(after.error ? [after.error] : [])],
    },
    pc.extras,
  );
}

function applyPadPair(pc: PadPairContext): Promise<PcbEditOutput> {
  return runAdmitted(pc.pin, pc.extras, pc.step.path, () => dispatchPadPair(pc));
}

async function dispatchPadPair(pc: PadPairContext): Promise<PcbEditOutput> {
  let reply: unknown;
  try {
    reply = await callNative(pc.ctx, pc.step.path, pc.step.args, pc.pin.opts);
  } catch (err) {
    if (writeNotSent(err))
      return refuse('apply', [describeEditError(err, pc.step.path)], pc.extras);
    const after = await tryReadPadPairGroups(pc.ctx, pc.pin.opts);
    return padPairFailure(pc, describeEditError(err, pc.step.path), !isBridgeTimeout(err), after);
  }
  const after = await tryReadPadPairGroups(pc.ctx, pc.pin.opts);
  if (reply === true) return padPairSuccess(pc, after);
  return padPairFailure(
    pc,
    `NATIVE_REJECTED: ${pc.step.path} returned ${JSON.stringify(reply) ?? 'undefined'}.`,
    true,
    after,
  );
}

async function handlePadPairGroup(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(
    ctx,
    raw,
    pcbPadPairGroupInputSchema as z.ZodType<PadPairInput>,
    (input) => validatePadPairRequest(input),
  );
  if (!isPrepared(prepared)) return prepared;
  const { input, pin } = prepared;
  const req: PadPairRequest = input;
  const step = planPadPairStep(req);
  const extras: OutputExtras = { plan: [step], pinned: pin.pinned };
  const before = await tryReadPadPairGroups(ctx, pin.opts);
  if (before.groups === undefined) {
    return refuse(
      input.mode,
      [`PRE_STATE_UNREADABLE: ${before.error ?? ''} No write attempted.`],
      extras,
    );
  }
  const warnings =
    before.groups === 'no-getter'
      ? ['NO_GETTER: pad-pair groups cannot be read; preflight and read-back are skipped.']
      : [];
  const problems = before.groups === 'no-getter' ? [] : preflightPadPair(req, before.groups);
  if (problems.length > 0) return refuse(input.mode, problems, { ...extras, warnings });
  if (input.mode === 'preview') {
    return editOutput(
      { mode: 'preview', writeOutcome: 'not_attempted', readBack: { before: before.groups } },
      { ...extras, warnings },
    );
  }
  return applyPadPair({
    ctx,
    pin,
    req,
    step,
    before: before.groups,
    extras: { ...extras, warnings },
  });
}

// ── easyeda_pcb_import_netlist ──────────────────────────────────────────────

const MAX_NETLIST_CHARS = 2 * 1024 * 1024;
const FRAME_RESERVE_BYTES = 8 * 1024;
const DEFAULT_MAX_PAYLOAD = 1024 * 1024;

export const pcbImportNetlistInputSchema = z.object({
  mode: editModeField,
  netlist: z
    .string()
    .min(1)
    .max(MAX_NETLIST_CHARS)
    .describe('Netlist text, at most 2 MiB and within the bridge frame limit.'),
  type: z
    .enum(NETLIST_TYPES)
    .default('EasyEDA')
    .describe('ESYS_NetlistType of the text; the backup uses the same type.'),
  expectedNetNames: z
    .array(z.string().min(1).max(256))
    .max(20_000)
    .optional()
    .describe('Optional net names the board must have afterwards; enables exact verification.'),
  confirmWrite: editConfirmField,
});
type NetlistInput = z.infer<typeof pcbImportNetlistInputSchema>;

interface NetState {
  netlist: string;
  nets: string[];
}

async function readNetState(
  ctx: ToolContext,
  type: NetlistType,
  opts: NativeCallOptions,
): Promise<NetState> {
  const netlist = await callNative(ctx, 'PCB_Net.getNetlist', [type], {
    ...opts,
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  if (typeof netlist !== 'string') throw invalidResult('PCB_Net.getNetlist');
  const nets = await callNative(ctx, 'PCB_Net.getAllNetsName', [], opts);
  if (!uniqueIdList(nets)) throw invalidResult('PCB_Net.getAllNetsName');
  return { netlist, nets };
}

async function tryReadNetState(
  ctx: ToolContext,
  type: NetlistType,
  opts: NativeCallOptions,
): Promise<{ state?: NetState; error?: string; timeout?: unknown }> {
  try {
    return { state: await readNetState(ctx, type, opts) };
  } catch (err) {
    return {
      error: describeEditError(err, 'netlist read-back'),
      ...(isBridgeTimeout(err) ? { timeout: err } : {}),
    };
  }
}

function payloadLimit(ctx: ToolContext): number {
  const configured = ctx.config.BRIDGE_MAX_PAYLOAD_SIZE;
  return typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_PAYLOAD;
}

function netlistSizeProblems(ctx: ToolContext, input: NetlistInput): string[] {
  const bytes = Buffer.byteLength(JSON.stringify(input.netlist), 'utf8');
  const limit = payloadLimit(ctx) - FRAME_RESERVE_BYTES;
  return bytes > limit
    ? [
        `NETLIST_TOO_LARGE: ${bytes} serialised bytes exceed the ${limit}-byte bridge frame budget; raise BRIDGE_MAX_PAYLOAD_SIZE.`,
      ]
    : [];
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'pcb';
}

/**
 * Write the pre-import netlist into ARTIFACT_DIR (never overwrites) through the hardened
 * artifact writer: component-wise directory checks, O_EXCL, and descriptor identity verified
 * before any byte is written (review R3 #14).
 */
export function writeNetlistBackup(
  ctx: ToolContext,
  pcbUuid: string,
  type: NetlistType,
  text: string,
  now: Date = new Date(),
): NonNullable<PcbEditOutput['backup']> {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const buffer = Buffer.from(text, 'utf8');
  const name = `pcb-netlist-${safeName(pcbUuid)}-${safeName(type)}-${stamp}.txt`;
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const written = writeArtifactFile(ctx, path.join('netlist-backups', name), buffer);
  if (!isFileRefusal(written)) {
    return { filePath: written.filePath, sha256, byteLength: buffer.byteLength };
  }
  // Only a backend without local files (remote relay) falls back to an inline backup, with
  // library-manage's bound; confinement and race refusals always refuse the import.
  if (written.code !== 'HOSTED_FILE_UNSUPPORTED') {
    throw new Error(`${written.code}: ${written.message}`);
  }
  if (buffer.byteLength > INLINE_SOURCE_LIMIT_BYTES) {
    throw new Error(
      `BACKUP_UNAVAILABLE: a remote relay cannot keep a server backup and the ${buffer.byteLength}-byte netlist exceeds the ${INLINE_SOURCE_LIMIT_BYTES}-byte inline backup limit.`,
    );
  }
  return { content: text, sha256, byteLength: buffer.byteLength };
}

interface NetlistContext {
  ctx: ToolContext;
  pin: PinnedPcb;
  input: NetlistInput;
  before: NetState;
  extras: OutputExtras;
}

/** After a setNetlist timeout: exactly one read (net names), outcome always unknown. */
async function netlistTimedOut(nc: NetlistContext, failure: unknown): Promise<PcbEditOutput> {
  let nets: string[] | undefined;
  let readError: string | undefined;
  try {
    const raw = await callNative(nc.ctx, 'PCB_Net.getAllNetsName', [], nc.pin.opts);
    if (uniqueIdList(raw)) nets = raw;
    else readError = 'READ_BACK_FAILED: PCB_Net.getAllNetsName returned no name list.';
  } catch (err) {
    readError = describeEditError(err, 'netlist read-back');
  }
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      readBack: netReadBack(nc.before, nets ? { nets } : undefined),
      errors: [describeEditError(failure, 'PCB_Net.setNetlist'), ...(readError ? [readError] : [])],
    },
    nc.extras,
  );
}

function netReadBack(before: NetState, after: Pick<NetState, 'nets'> | undefined) {
  return {
    beforeNetCount: before.nets.length,
    ...(after
      ? { afterNetCount: after.nets.length, netDiff: diffNameSets(before.nets, after.nets) }
      : {}),
  };
}

function netlistVerification(input: NetlistInput, after: NetState): string[] {
  if (input.expectedNetNames) {
    if (nameSetsEqual(after.nets, input.expectedNetNames)) return [];
    const diff = diffNameSets(input.expectedNetNames, after.nets);
    return [
      `READ_BACK_MISMATCH: nets missing ${diff.removed.length}, unexpected ${diff.added.length} versus expectedNetNames.`,
    ];
  }
  return normalizeNetlistText(after.netlist) === normalizeNetlistText(input.netlist)
    ? []
    : [
        'UNVERIFIED: the re-read netlist text differs from the input; pass expectedNetNames for an exact net check.',
      ];
}

function netlistUnchanged(before: NetState, after: NetState | undefined): boolean {
  return (
    after !== undefined &&
    normalizeNetlistText(after.netlist) === normalizeNetlistText(before.netlist) &&
    nameSetsEqual(before.nets, after.nets)
  );
}

function applyNetlist(nc: NetlistContext): Promise<PcbEditOutput> {
  return runAdmitted(nc.pin, nc.extras, 'PCB_Net.setNetlist', () => dispatchNetlist(nc));
}

/** setNetlist acknowledged but its verification read timed out: unknown, no further call. */
function netlistVerifyTimedOut(nc: NetlistContext, error: string | undefined): PcbEditOutput {
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      readBack: netReadBack(nc.before, undefined),
      errors: [error ?? 'READ_BACK_TIMEOUT: netlist read-back timed out.'],
    },
    nc.extras,
  );
}

async function dispatchNetlist(nc: NetlistContext): Promise<PcbEditOutput> {
  let reply: unknown;
  let failure: unknown;
  try {
    reply = await callNative(nc.ctx, 'PCB_Net.setNetlist', [nc.input.type, nc.input.netlist], {
      ...nc.pin.opts,
      timeoutMs: NETLIST_TIMEOUT_MS,
    });
  } catch (err) {
    if (writeNotSent(err))
      return refuse('apply', [describeEditError(err, 'PCB_Net.setNetlist')], nc.extras);
    failure = err;
  }
  if (failure !== undefined && isBridgeTimeout(failure)) return netlistTimedOut(nc, failure);
  // getNetlist + getAllNetsName together are one logical read-back of the netlist state.
  const after = await tryReadNetState(nc.ctx, nc.input.type, nc.pin.opts);
  if (after.timeout !== undefined) return netlistVerifyTimedOut(nc, after.error);
  const readBack = netReadBack(nc.before, after.state);
  const readErrors = after.error ? [after.error] : [];
  if (failure === undefined && reply === true) {
    const problems = after.state
      ? netlistVerification(nc.input, after.state)
      : [`READ_BACK_FAILED: ${after.error ?? ''}`];
    return editOutput(
      {
        mode: 'apply',
        writeOutcome: 'applied',
        verified: problems.length === 0,
        readBack,
        errors: problems,
      },
      nc.extras,
    );
  }
  const message =
    failure !== undefined
      ? describeEditError(failure, 'PCB_Net.setNetlist')
      : `NATIVE_REJECTED: setNetlist returned ${JSON.stringify(reply) ?? 'undefined'}.`;
  // Timeouts returned above; a rejection or native throw may claim not_applied on equal state.
  return editOutput(
    {
      mode: 'apply',
      writeOutcome: netlistUnchanged(nc.before, after.state) ? 'not_applied' : 'unknown',
      readBack,
      errors: [message, ...readErrors],
    },
    nc.extras,
  );
}

async function handleImportNetlist(ctx: ToolContext, raw: unknown): Promise<PcbEditOutput> {
  const prepared = await prepare(
    ctx,
    raw,
    pcbImportNetlistInputSchema as z.ZodType<NetlistInput>,
    (input) => netlistSizeProblems(ctx, input),
  );
  if (!isPrepared(prepared)) return prepared;
  const { input, pin } = prepared;
  const extras: OutputExtras = {
    plan: [
      { path: 'PCB_Net.setNetlist', args: [input.type, `[${input.netlist.length} characters]`] },
    ],
    pinned: pin.pinned,
  };
  const before = await tryReadNetState(ctx, input.type, pin.opts);
  if (!before.state)
    return refuse(
      input.mode,
      [`PRE_STATE_UNREADABLE: ${before.error ?? ''} No backup, no write attempted.`],
      extras,
    );
  if (input.mode === 'preview') {
    return editOutput(
      {
        mode: 'preview',
        writeOutcome: 'not_attempted',
        readBack: netReadBack(before.state, undefined),
      },
      extras,
    );
  }
  let backup: NonNullable<PcbEditOutput['backup']>;
  try {
    backup = writeNetlistBackup(ctx, pin.pinned.uuid, input.type, before.state.netlist);
  } catch (err) {
    return refuse('apply', [`BACKUP_FAILED: ${errorText(err)} No write attempted.`], extras);
  }
  return applyNetlist({ ctx, pin, input, before: before.state, extras: { ...extras, backup } });
}

// ── registration ────────────────────────────────────────────────────────────

interface EditToolMeta {
  name: string;
  title: string;
  description: string;
  risk: 'medium' | 'high';
  destructive: boolean;
}

export function registerEditTool<I extends z.ZodType>(
  registry: Pick<ToolRegistry, 'register'>,
  meta: EditToolMeta,
  inputSchema: I,
  outputSchema: z.ZodType,
  handler: (ctx: ToolContext, raw: unknown) => Promise<unknown>,
): void {
  const definition: ToolDefinition<I, z.ZodType> = {
    name: meta.name,
    title: meta.title,
    description: meta.description,
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: meta.risk,
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'pcb-write',
    version: '1.0.0',
    annotations: { readOnlyHint: false, destructiveHint: meta.destructive, idempotentHint: false },
    inputSchema,
    outputSchema,
    handler: (ctx, input) => handler(ctx, input),
  };
  registry.register(definition);
}

/** PCB primitive modify/delete, pad/fill creation, pad-pair groups and netlist import tools. */
export function registerPcbEditTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  const tools: Array<
    [EditToolMeta, z.ZodType, (ctx: ToolContext, raw: unknown) => Promise<unknown>]
  > = [
    [
      {
        name: 'easyeda_pcb_modify_primitive',
        title: 'Modify a PCB primitive',
        description:
          `Preview or modify typed properties of one PCB line, arc, via, string, region, pour, fill, dimension, pad, polyline or component (${NATIVE_API_CONTRACT}). ` +
          'Apply needs confirmWrite, runs in a command group, compares read-back and rolls back a mismatch.',
        risk: 'medium',
        destructive: false,
      },
      pcbModifyPrimitiveInputSchema,
      handleModifyPrimitive,
    ],
    [
      {
        name: 'easyeda_pcb_delete_primitives',
        title: 'Delete PCB primitives',
        description:
          'Preview or delete up to 200 listed PCB primitives of one kind (not components). Apply needs confirmWrite and expectedCount, then re-reads every id; an unreadable inventory is never reported as deleted.',
        risk: 'high',
        destructive: true,
      },
      pcbDeletePrimitivesInputSchema,
      handleDeletePrimitives,
    ],
    [
      {
        name: 'easyeda_pcb_add_pad',
        title: 'Add a free PCB pad or NPTH hole',
        description:
          'Preview or add one free PCB pad: top or bottom SMD, multi-layer plated, or a non-plated hole. Units are mil. Apply needs confirmWrite and verifies the pad by read-back, undoing it on mismatch.',
        risk: 'medium',
        destructive: false,
      },
      pcbAddPadInputSchema,
      handleAddPad,
    ],
    [
      {
        name: 'easyeda_pcb_add_fill',
        title: 'Add a PCB fill',
        description:
          'Preview or add one solid PCB fill from a polygon in mil on a copper, mask, silk, document, mechanical or custom layer, or a board cut-out on layer 12. Apply needs confirmWrite and verifies by read-back.',
        risk: 'medium',
        destructive: false,
      },
      pcbAddFillInputSchema,
      handleAddFill,
    ],
    [
      {
        name: 'easyeda_pcb_manage_pad_pair_group',
        title: 'Manage PCB pad-pair groups',
        description:
          'Preview or apply create, delete, rename, add_pairs or remove_pairs on a PCB pad-pair group. Apply needs confirmWrite and compares the group list afterwards; without a native getter the result stays unverified.',
        risk: 'medium',
        destructive: true,
      },
      pcbPadPairGroupInputSchema,
      handlePadPairGroup,
    ],
    [
      {
        name: 'easyeda_pcb_import_netlist',
        title: 'Import a netlist into the PCB',
        description:
          'Preview or replace the PCB netlist from text. Apply needs confirmWrite, first saves the current netlist to the artifact directory, then compares net names before and after. This can change or drop nets.',
        risk: 'high',
        destructive: true,
      },
      pcbImportNetlistInputSchema,
      handleImportNetlist,
    ],
  ];
  for (const [meta, schema, handler] of tools) {
    registerEditTool(registry, meta, schema, pcbEditOutputSchema, handler);
  }
}
