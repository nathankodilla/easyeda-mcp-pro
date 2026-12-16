import crypto from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  MAX_IMAGE_BYTES,
  POUR_FILL_METHODS,
  boundsMatch,
  findPolygonSource,
  isCopperLayer,
  isImageLayer,
  parseImageHeader,
  pourBounds,
  pourGeometryIssues,
  pourNameWithNonce,
  pourPolygonSource,
  sourceBounds,
  type ImageHeader,
  type PourGeometry,
  type PourRectangle,
} from '../pcb-layout/pour-plan.js';
import { imageReadBackProblems } from '../pcb-layout/image-readback.js';
import { isFileRefusal, readArtifactFile } from './bridge-file-transfer.js';
import { currentPcbProjectId } from './L1_pcb_primitives.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  rollbackStatusSchema,
  type NativeWriteMode,
  type RollbackStatus,
  type WriteOutcome,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import {
  DANGLING_GROUP_HINT,
  UNGROUPED_DANGLING_HINT,
  admitPcbWriter,
  getOpenGroup,
  isBeginInFlight,
  isPcbCommandGroupError,
  markDanglingIfCurrent,
  reserveExternalWriter,
  reserveGroup,
  type GroupReservation,
  type PcbWriterAdmission,
  type WriterReservation,
} from './pcb-command-group.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import { type ToolContext, type ToolDefinition } from './types.js';

// ── Shared ─────────────────────────────────────────────────────────────────

/** pcb.addPour runs begin → create → verify → rebuild → commit/rollback in one RPC. */
export const POUR_TIMEOUT_MS = 120_000;
export const REBUILD_POURS_TIMEOUT_MS = 120_000;
export const IMAGE_TIMEOUT_MS = 60_000;
const FRAME_RESERVE_BYTES = 8192;
const DEFAULT_MAX_PAYLOAD = 1_048_576;
const CONFIRM_REQUIRED = 'CONFIRM_WRITE_REQUIRED: mode=apply requires confirmWrite=true.';
const CONTROL_KEYS = new Set([
  'expectedPcbUuid',
  'expectedSchematicPageUuid',
  'expectedProjectUuid',
  'writeMode',
]);
/** Extension refusals raised before any native write. */
const PRE_WRITE_CODES = new Set([
  'INVALID_PARAMS',
  'NATIVE_API_UNAVAILABLE',
  'NET_NOT_FOUND',
  'LAYER_NOT_AVAILABLE',
  'GEOMETRY_INVALID',
  'GEOMETRY_OUTSIDE_BOARD',
  'PREFLIGHT_UNAVAILABLE',
  'INVENTORY_UNREADABLE',
  'POUR_BUSY',
  'POUR_NOT_FOUND',
  'POUR_LAYER_STRATEGY_REQUIRED',
  'RECONCILIATION_REQUIRED',
  'COMMAND_GROUP_STATE_UNKNOWN',
  'IMAGE_TRACE_FAILED',
  'PAYLOAD_TOO_LARGE',
  'STAGED_FILE_NOT_FOUND',
  'TARGET_DOCUMENT_MISMATCH',
  'TARGET_PROJECT_MISMATCH',
  'CONTEXT_UNAVAILABLE',
  'PROJECT_INACTIVE',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function issuesText(error: z.ZodError): string {
  return `Invalid input: ${error.issues.map((issue) => issue.message).join('; ')}`;
}

function stripControls(input: unknown): Record<string, unknown> {
  const record = isRecord(input) ? input : {};
  return Object.fromEntries(Object.entries(record).filter(([key]) => !CONTROL_KEYS.has(key)));
}

function requestedMode(body: Record<string, unknown>): NativeWriteMode {
  return body.mode === 'apply' ? 'apply' : 'preview';
}

/** True when the failure provably happened before any native write. */
function failedBeforeWrite(err: unknown): boolean {
  if (isTargetDocumentError(err) || isBridgeNotSent(err) || isNativeUnavailable(err)) return true;
  const code = bridgeErrorCode(err);
  return code !== undefined && PRE_WRITE_CODES.has(code);
}

function prefixedError(err: unknown): string {
  const code = bridgeErrorCode(err) ?? (isTargetDocumentError(err) ? err.code : undefined);
  const text = errorText(err);
  return code && !text.startsWith(code) ? `${code}: ${text}` : text;
}

/**
 * Shared writer admission (pcb-command-group.ts) for a write that opens no group of its own:
 * the admission, or the refusal text (nothing was sent). Call immediately before dispatch.
 */
function admitWriter(pcbUuid: string): PcbWriterAdmission | { refusal: string; code: string } {
  try {
    return admitPcbWriter(pcbUuid);
  } catch (err) {
    if (!isPcbCommandGroupError(err)) throw err;
    return { refusal: `${err.code}: ${err.message}`, code: err.code };
  }
}

/**
 * An unknown verdict leaves the joined user group dangling, or (ungrouped) records an
 * 'ungrouped-write' dangling marker so no begin can absorb a late write.
 */
function settleAdmission<T extends { writeOutcome: WriteOutcome; errors: string[] }>(
  admission: PcbWriterAdmission,
  out: T,
  what: string,
): T {
  if (out.writeOutcome !== 'unknown') return out;
  if (!admission.settleAmbiguous(`${what} outcome unknown`)) return out;
  const hint = admission.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  return { ...out, errors: [...out.errors, hint] };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

const milCoordinate = (label: string) =>
  z.number().finite().describe(`${label} in native PCB mil (1 mil = 0.0254 mm).`);
const modeField = nativeWriteModeSchema
  .default('preview')
  .describe('preview performs no design write; apply writes and reads back.');
const confirmWriteField = z
  .literal(true)
  .optional()
  .describe('Must be the literal boolean true when mode is apply.');
const copperLayerField = z
  .number()
  .int()
  .refine(isCopperLayer, { message: 'layer must be a copper layer: 1, 2 or inner 15-44.' })
  .describe('Copper layer id: TOP=1, BOTTOM=2, inner layers 15-44.');

// ── easyeda_pcb_add_pour ───────────────────────────────────────────────────

const pointSchema = z.object({ x: milCoordinate('X'), y: milCoordinate('Y') }).strict();
const rectangleSchema = z
  .object({
    x: milCoordinate('Top-left X'),
    y: milCoordinate('Top-left Y'),
    width: z.number().finite().positive().describe('Width in mil, extending to +X.'),
    height: z.number().finite().positive().describe('Height in mil, extending to -Y.'),
  })
  .strict();

export const pcbAddPourInputSchema = z
  .object({
    mode: modeField,
    netName: z.string().trim().min(1).max(255).describe('Exact net name present on the PCB.'),
    layer: copperLayerField,
    rectangle: rectangleSchema
      .optional()
      .describe('Rectangular outline; (x, y) is the top-left corner.'),
    polygon: z
      .array(pointSchema)
      .min(3)
      .max(512)
      .optional()
      .describe('Simple polygon of 3-512 vertices in mil; closure is implicit.'),
    fillMethod: z.enum(POUR_FILL_METHODS).default('solid').describe('Pour fill method.'),
    preserveSilos: z.boolean().default(false).describe('Keep isolated copper islands.'),
    pourName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (name) => ![...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f),
        {
          message: 'pourName must not contain control characters',
        },
      )
      .optional()
      .describe('Pour name; a reconciliation suffix mcp-<8 hex> is always appended.'),
    priority: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .optional()
      .describe('Requested pour priority; the canvas may reorder it (reported as a warning).'),
    lineWidth: z
      .number()
      .finite()
      .positive()
      .max(1000)
      .optional()
      .describe('Outline width in mil.'),
    lock: z.boolean().optional().describe('Lock the pour primitive.'),
    allowUnfilled: z
      .boolean()
      .default(false)
      .describe('Keep the pour when no copper fill could be generated (outcome created_unfilled).'),
    confirmWrite: confirmWriteField,
    writeMode: writeModeSchema.optional(),
  })
  .strict()
  .refine((v) => (v.rectangle === undefined) !== (v.polygon === undefined), {
    path: ['rectangle'],
    message: 'Provide exactly one of rectangle or polygon.',
  });

type PourInput = z.infer<typeof pcbAddPourInputSchema>;

const pourOutcomeSchema = z.enum([
  'created_filled',
  'created_unfilled',
  'rolled_back',
  'not_created',
  'unknown',
]);
type PourOutcome = z.infer<typeof pourOutcomeSchema>;

const pourPlanSchema = z.object({
  path: z.literal('PCB_PrimitivePour.create'),
  geometry: z.enum(['rectangle', 'polygon']),
  polygonSource: z.array(z.union([z.string(), z.number()])),
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  fillMethod: z.enum(POUR_FILL_METHODS),
  preserveSilos: z.boolean(),
  rebuild: z.string(),
});
type PourPlan = z.infer<typeof pourPlanSchema>;

export const pcbAddPourOutputSchema = z.object({
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  outcome: pourOutcomeSchema.optional(),
  /** The extension's commitCommandGroup timed out; the group is dangling. */
  commitTimedOut: z.literal(true).optional(),
  /** What the pour would have reported had the commit not timed out. Never an applied verdict. */
  uncommittedOutcome: pourOutcomeSchema.optional(),
  pourId: z.string().optional(),
  pourName: z.string().optional(),
  nonce: z.string().optional(),
  persisted: z.literal(false),
  plan: pourPlanSchema.optional(),
  liveReadiness: z.record(z.string(), z.unknown()).optional(),
  capabilities: z.record(z.string(), z.boolean()).optional(),
  commandGroup: z.record(z.string(), z.unknown()).optional(),
  rebuild: z.array(z.unknown()).optional(),
  fill: z.unknown().optional(),
  effective: z.unknown().optional(),
  collateralPourIds: z.array(z.string()).optional(),
  boardGeometry: z.unknown().optional(),
  warnings: z.array(z.string()),
});
type PourOutput = z.infer<typeof pcbAddPourOutputSchema>;

type PourExtra = Partial<Omit<PourOutput, keyof typeof nativeWriteEnvelopeShape | 'persisted'>> & {
  verified?: boolean;
  readBack?: unknown;
  rollback?: RollbackStatus;
  errors?: string[];
};

function pourResult(
  mode: NativeWriteMode,
  outcome: WriteOutcome,
  extra: PourExtra = {},
): PourOutput {
  const { verified, readBack, rollback, errors, success, warnings, ...rest } = extra;
  const envelope = nativeWriteEnvelope({
    mode,
    writeOutcome: outcome,
    verified,
    readBack,
    rollback,
    errors,
  });
  return {
    success: success ?? envelope.verified,
    ...envelope,
    persisted: false,
    warnings: warnings ?? [],
    ...rest,
  };
}

function pourGeometry(input: PourInput): PourGeometry {
  return input.rectangle
    ? { kind: 'rectangle', rectangle: input.rectangle }
    : { kind: 'polygon', points: input.polygon ?? [] };
}

export function buildPourPlan(input: PourInput): PourPlan | string[] {
  const geometry = pourGeometry(input);
  const issues = pourGeometryIssues(geometry);
  if (issues.length > 0) return issues;
  return {
    path: 'PCB_PrimitivePour.create',
    geometry: geometry.kind,
    polygonSource: pourPolygonSource(geometry),
    bounds: pourBounds(geometry),
    fillMethod: input.fillMethod,
    preserveSilos: input.preserveSilos,
    rebuild:
      'In one bridge RPC: command group (if available), create, read back, rebuildCopperRegions by id then by layer, ' +
      'success only when Poured copper is attributed to the new pour, else rollback.',
  };
}

function summarizeProbe(probe: unknown, layer: number): Record<string, unknown> {
  const p = isRecord(probe) ? probe : {};
  const geometry = isRecord(p.boardGeometry) ? p.boardGeometry : undefined;
  const outside = geometry?.status === 'outside-board' || geometry?.intersection === 'outside';
  // The zone probe verifies only TOP/BOTTOM; apply re-checks every layer in the extension.
  const layerVerified = layer <= 2 ? p.layerVerified === true : null;
  const blockers = [
    ...(p.activePcb === true ? [] : ['active-pcb-unverified']),
    ...(p.netVerified === true ? [] : ['net-not-in-active-pcb']),
    ...(layerVerified === false ? ['copper-layer-unverified'] : []),
    ...(outside ? ['outline-outside-board'] : []),
  ];
  return {
    available: true,
    activePcb: p.activePcb === true,
    netVerified: p.netVerified === true,
    layerVerified,
    boardGeometry: geometry ?? null,
    blockers,
  };
}

async function liveReadiness(
  ctx: ToolContext,
  raw: unknown,
  input: PourInput,
  plan: PourPlan,
): Promise<Record<string, unknown>> {
  try {
    const pinned = await pinTargetDocument(ctx, raw, 'pcb');
    const projectId = await currentPcbProjectId(ctx, pinnedNativeOptions(pinned));
    const probe = await ctx.bridge.call(
      'pcb.zonePreflight',
      withPinnedTarget(
        { netName: input.netName, layer: input.layer, rectangle: plan.bounds, projectId },
        pinned,
      ),
    );
    return summarizeProbe(probe, input.layer);
  } catch (err) {
    return {
      available: false,
      blockers: ['live-preflight-unavailable'],
      error: prefixedError(err),
    };
  }
}

type GroupMode =
  | { external: true; groupId: string; writer: WriterReservation }
  | { external: false; reservation: GroupReservation }
  | { refusal: string };

const POUR_GROUP_BUSY =
  'COMMAND_GROUP_BUSY: another PCB write, command-group begin or close is in flight on this PCB.';

/**
 * Must run synchronously (no await) between the tracker read and the reservation. An
 * established user group (open, with a native id, not closing) is joined under a writer
 * reservation (held until the reply settles, so the group cannot be closed underneath the
 * pour; review R4 #6); anything in flight is refused. Otherwise the PCB is reserved as an internal group for the whole pcb.addPour
 * RPC (the extension may open its own command group), so no explicit begin or other grouped
 * writer can interleave; the reservation is released or turned dangling on the reply.
 */
function commandGroupMode(pcbUuid: string, pourName: string): GroupMode {
  const tracked = getOpenGroup(pcbUuid);
  if (!tracked) {
    const reservation = reserveGroup(pcbUuid, pourName, 'internal');
    return reservation ? { external: false, reservation } : { refusal: POUR_GROUP_BUSY };
  }
  if (tracked.state === 'dangling') {
    return {
      refusal: `COMMAND_GROUP_DANGLING: ${tracked.danglingReason ?? 'unknown state'}. ${DANGLING_GROUP_HINT}`,
    };
  }
  if (tracked.owner === 'internal' || tracked.closing || isBeginInFlight(tracked)) {
    return { refusal: POUR_GROUP_BUSY };
  }
  return tracked.groupId !== undefined
    ? {
        external: true,
        groupId: tracked.groupId,
        writer: reserveExternalWriter(pcbUuid, tracked.groupId),
      }
    : { refusal: POUR_GROUP_BUSY };
}

function pourBridgeParams(input: PourInput, pourName: string, external: boolean) {
  return {
    netName: input.netName,
    layer: input.layer,
    ...(input.rectangle ? { rectangle: input.rectangle } : { points: input.polygon }),
    fillMethod: input.fillMethod,
    preserveSilos: input.preserveSilos,
    pourName,
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.lineWidth !== undefined ? { lineWidth: input.lineWidth } : {}),
    ...(input.lock !== undefined ? { lock: input.lock } : {}),
    allowUnfilled: input.allowUnfilled,
    ...(external ? { commandGroup: 'external' } : {}),
  };
}

function geometryMatch(state: Record<string, unknown>, bounds: PourRectangle): boolean | null {
  const source = findPolygonSource(state.ComplexPolygon);
  const found = source ? sourceBounds(source) : undefined;
  return found ? boundsMatch(found, bounds) : null;
}

/** Exactly one read-back after an unacknowledged pcb.addPour: find pours by nonce. */
async function reconcileByNonce(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  input: PourInput,
  plan: PourPlan,
  nonce: string,
): Promise<Record<string, unknown>> {
  try {
    const pours = await callNative(
      ctx,
      'PCB_PrimitivePour.getAll',
      [input.netName, input.layer],
      pinnedNativeOptions(pinned, { maxDepth: 8 }),
    );
    if (!Array.isArray(pours)) return { readable: false, nonce };
    const matches = pours
      .map(nativeState)
      .filter(
        (s): s is Record<string, unknown> =>
          typeof s?.PourName === 'string' && s.PourName.includes(nonce),
      )
      .map((s) => ({
        primitiveId: s.PrimitiveId ?? null,
        pourName: s.PourName,
        geometryMatches: geometryMatch(s, plan.bounds),
      }));
    return { readable: true, nonce, matches };
  } catch (err) {
    return { readable: false, nonce, error: errorText(err) };
  }
}

interface PourAttempt {
  ctx: ToolContext;
  pinned: PinnedTargetDocument;
  input: PourInput;
  plan: PourPlan;
  nonce: string;
  pourName: string;
  group: Exclude<GroupMode, { refusal: string }>;
}

/**
 * Feed the pcb.addPour verdict back into the shared tracker. reason undefined = the reply
 * settled every command group: an internal reservation is released. Otherwise the
 * reservation (or the joined user group, by its original id) becomes dangling.
 */
function settleGroup(attempt: PourAttempt, reason: string | undefined, groupId?: string): void {
  const group = attempt.group;
  if (!group.external) {
    if (reason === undefined) group.reservation.release();
    else group.reservation.dangling(reason, groupId);
    return;
  }
  if (reason !== undefined) markDanglingIfCurrent(attempt.pinned.uuid, group.groupId, reason);
}

/**
 * Tracker verdict for a thrown pcb.addPour: only a pre-write refusal settles the group. Any
 * later failure leaves an internal group possibly open and a joined user group with unknown
 * content, so either becomes dangling.
 */
function failureGroupReason(err: unknown): string | undefined {
  if (failedBeforeWrite(err)) {
    return bridgeErrorCode(err) === 'COMMAND_GROUP_STATE_UNKNOWN' ? errorText(err) : undefined;
  }
  if (isBridgeTimeout(err)) return `pcb.addPour timed out: ${errorText(err)}`;
  return `pcb.addPour failed: ${errorText(err)}`;
}

async function pourFailure(attempt: PourAttempt, err: unknown): Promise<PourOutput> {
  const base = { plan: attempt.plan, nonce: attempt.nonce, pourName: attempt.pourName };
  settleGroup(attempt, failureGroupReason(err));
  if (failedBeforeWrite(err)) {
    return pourResult('apply', 'not_attempted', { ...base, errors: [prefixedError(err)] });
  }
  const timedOut = isBridgeTimeout(err);
  const readBack = await reconcileByNonce(
    attempt.ctx,
    attempt.pinned,
    attempt.input,
    attempt.plan,
    attempt.nonce,
  );
  const hint = timedOut
    ? 'pcb.addPour timed out; the extension may still be finishing (it rolls back or commits its own command group). Outcome unknown: inspect the PCB by the pour-name nonce before any retry; no automatic rollback or retry was attempted.'
    : 'pcb.addPour failed after it may have written. Inspect the PCB by the pour-name nonce before any retry.';
  return pourResult('apply', 'unknown', { ...base, readBack, errors: [prefixedError(err), hint] });
}

const OUTCOME_WRITE: Record<PourOutcome, WriteOutcome> = {
  created_filled: 'applied',
  created_unfilled: 'applied',
  rolled_back: 'not_applied',
  not_created: 'not_applied',
  unknown: 'unknown',
};

const TIMEOUT_FLAGS = [
  'timedOut',
  'groupTimedOut',
  'commitTimedOut',
  'createTimedOut',
  'rebuildTimedOut',
  'deleteTimedOut',
  'compensationTimedOut',
] as const;
const TIMEOUT_STATUS_KEYS = ['nativeStatus', 'state', 'status'] as const;

/** Any timeout signal: the extension's own flags or a native/group status of 'timeout'. */
function timedOutSignal(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.closeTimedOut === 'commit' || value.closeTimedOut === 'rollback') return true;
  return (
    TIMEOUT_FLAGS.some((key) => value[key] === true) ||
    TIMEOUT_STATUS_KEYS.some((key) => value[key] === 'timeout')
  );
}

/** Name of the command-group close that timed out, if any. */
function groupTimeoutStage(group: unknown): string | undefined {
  if (!timedOutSignal(group)) return undefined;
  const action = isRecord(group) ? group.closeTimedOut : undefined;
  return typeof action === 'string' ? `command-group ${action}` : 'command group';
}

/** Per-stage timeout records the extension may attach (besides `timedOutStages`). */
function nestedTimeoutStages(r: Record<string, unknown>): string[] {
  const nested: Array<[string, unknown]> = [
    ['create', r.create],
    ['fill', r.fill],
    ['compensation', r.compensation],
    ['rollback read-back', r.rollbackReadBack],
  ];
  const stages = nested.filter(([, value]) => timedOutSignal(value)).map(([name]) => name);
  if (Array.isArray(r.rebuild) && r.rebuild.some(timedOutSignal)) stages.push('rebuild');
  if (r.commitTimedOut === true) stages.push('commit');
  return stages;
}

/**
 * Every timed-out stage of a pcb.addPour / pcb.addImage reply, by name: the extension's
 * `timedOutStages`, a timed-out group close and nested stage records. A bare top-level
 * `timedOut` / `nativeStatus:'timeout'` without a named stage is still a timeout.
 */
export function replyTimeoutStages(r: Record<string, unknown>): string[] {
  const stages = new Set([...stringList(r.timedOutStages), ...nestedTimeoutStages(r)]);
  const group = groupTimeoutStage(r.commandGroup);
  if (group) stages.add(group);
  if (stages.size === 0 && timedOutSignal(r)) stages.add('unnamed native step');
  return [...stages];
}

/**
 * Why the reply leaves a command group unsettled, decided only after every timeout signal of
 * the reply was examined (review R4 #11). Inside a joined user group, any stage timeout or an
 * unknown outcome leaves that group dangling: its content is no longer known.
 */
function unsettledGroupReason(
  attempt: PourAttempt,
  r: Record<string, unknown>,
  outcome: PourOutcome,
  timedOut: string[],
): string | undefined {
  if (timedOut.length > 0) {
    return `pcb.addPour timed out in: ${timedOut.join(', ')}; it may still complete`;
  }
  const group = isRecord(r.commandGroup) ? r.commandGroup : undefined;
  if (group?.state === 'dangling') return 'pcb.addPour could not close its command group';
  // An unknown outcome is never released unsettled: a joined user group becomes dangling, and
  // the internal reservation becomes a dangling record (the pour may still exist).
  if (outcome === 'unknown') {
    return attempt.group.external
      ? 'pcb.addPour ended with an unknown outcome inside the joined command group'
      : 'pcb.addPour ended with an unknown outcome';
  }
  return undefined;
}

/**
 * created_filled is verified only when a rebuild attempt correlated the new pour's own
 * returned Poured records with the post-state (`matched: true`, `returnedPourIds` naming the
 * pour). Absent fields mean unverified (R4 #10).
 */
function fillUnverified(r: Record<string, unknown>, outcome: PourOutcome): string | undefined {
  if (outcome !== 'created_filled') return undefined;
  const pourId = typeof r.pourId === 'string' ? r.pourId : undefined;
  const attempts = Array.isArray(r.rebuild) ? r.rebuild.filter(isRecord) : [];
  const matched = attempts.some(
    (a) =>
      a.matched === true &&
      a.timedOut !== true &&
      pourId !== undefined &&
      stringList(a.returnedPourIds).includes(pourId),
  );
  return matched
    ? undefined
    : 'FILL_UNVERIFIED: no rebuild attempt correlated returned Poured records with the new pour; its copper is unverified.';
}

function mapPourReply(attempt: PourAttempt, reply: unknown): PourOutput {
  const r = isRecord(reply) ? reply : {};
  const outcome = pourOutcomeSchema.safeParse(r.outcome);
  const base = { plan: attempt.plan, nonce: attempt.nonce, pourName: attempt.pourName };
  const group = isRecord(r.commandGroup) ? r.commandGroup : undefined;
  const timedOut = replyTimeoutStages(r);
  const unsettled = outcome.success
    ? unsettledGroupReason(attempt, r, outcome.data, timedOut)
    : 'pcb.addPour returned an unrecognised result';
  settleGroup(attempt, unsettled, typeof group?.groupId === 'string' ? group.groupId : undefined);
  if (!outcome.success) {
    return pourResult('apply', 'unknown', {
      ...base,
      errors: ['pcb.addPour returned an unrecognised result.', DANGLING_GROUP_HINT],
    });
  }
  const errors = stringList(r.errors);
  if (unsettled !== undefined) errors.push(`${unsettled}.`, DANGLING_GROUP_HINT);
  // A timed-out or unclosed group, or a timed-out native step, is never an applied verdict.
  const writeOutcome =
    unsettled !== undefined || timedOut.length > 0 ? 'unknown' : OUTCOME_WRITE[outcome.data];
  const unverifiedFill = fillUnverified(r, outcome.data);
  if (unverifiedFill) errors.push(unverifiedFill);
  return pourResult('apply', writeOutcome, {
    ...base,
    ...pourReplyDetails(r),
    outcome: outcome.data,
    verified: writeOutcome === 'applied' && unverifiedFill === undefined,
    errors,
  });
}

/** Optional extension reply fields, passed through only when well-formed. */
function pourReplyDetails(r: Record<string, unknown>): PourExtra {
  const rollback = rollbackStatusSchema.safeParse(r.rollback);
  const uncommitted = pourOutcomeSchema.safeParse(r.uncommittedOutcome);
  return {
    ...(r.commitTimedOut === true ? { commitTimedOut: true as const } : {}),
    ...(uncommitted.success ? { uncommittedOutcome: uncommitted.data } : {}),
    ...(typeof r.pourId === 'string' ? { pourId: r.pourId } : {}),
    ...(rollback.success ? { rollback: rollback.data } : {}),
    ...(r.rollbackReadBack !== undefined ? { readBack: r.rollbackReadBack } : {}),
    ...(isRecord(r.capabilities)
      ? { capabilities: r.capabilities as Record<string, boolean> }
      : {}),
    ...(isRecord(r.commandGroup) ? { commandGroup: r.commandGroup } : {}),
    rebuild: Array.isArray(r.rebuild) ? r.rebuild : [],
    fill: r.fill ?? null,
    effective: r.effective ?? null,
    collateralPourIds: stringList(r.collateralPourIds),
    boardGeometry: r.boardGeometry ?? null,
    warnings: stringList(r.warnings),
  };
}

async function applyPour(
  ctx: ToolContext,
  raw: unknown,
  input: PourInput,
  plan: PourPlan,
): Promise<PourOutput> {
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, raw, 'pcb');
  } catch (err) {
    return pourResult('apply', 'not_attempted', { plan, errors: [prefixedError(err)] });
  }
  const nonce = `mcp-${crypto.randomBytes(4).toString('hex')}`;
  const pourName = pourNameWithNonce(input.pourName, nonce);
  // Synchronous from the tracker read to the reservation; held until the reply settles it.
  const group = commandGroupMode(pinned.uuid, pourName);
  if ('refusal' in group)
    return pourResult('apply', 'not_attempted', { plan, errors: [group.refusal] });
  const attempt: PourAttempt = { ctx, pinned, input, plan, nonce, pourName, group };
  try {
    return await sendPour(attempt);
  } finally {
    if (group.external) group.writer.release();
  }
}

async function sendPour(attempt: PourAttempt): Promise<PourOutput> {
  let reply: unknown;
  try {
    reply = await attempt.ctx.bridge.call(
      'pcb.addPour',
      withPinnedTarget(
        pourBridgeParams(attempt.input, attempt.pourName, attempt.group.external),
        attempt.pinned,
      ),
      { timeoutMs: POUR_TIMEOUT_MS },
    );
  } catch (err) {
    return pourFailure(attempt, err);
  }
  return mapPourReply(attempt, reply);
}

export async function handlePcbAddPour(ctx: ToolContext, raw: unknown): Promise<PourOutput> {
  const body = stripControls(raw);
  const parsed = pcbAddPourInputSchema.safeParse(body);
  if (!parsed.success) {
    return pourResult(requestedMode(body), 'not_attempted', { errors: [issuesText(parsed.error)] });
  }
  const input = parsed.data;
  const plan = buildPourPlan(input);
  if (Array.isArray(plan)) return pourResult(input.mode, 'not_attempted', { errors: plan });
  if (input.mode === 'preview') {
    const readiness = await liveReadiness(ctx, raw, input, plan);
    return pourResult('preview', 'not_attempted', {
      success: true,
      plan,
      liveReadiness: readiness,
    });
  }
  if (input.confirmWrite !== true) {
    return pourResult('apply', 'not_attempted', { plan, errors: [CONFIRM_REQUIRED] });
  }
  return applyPour(ctx, raw, input, plan);
}

// ── handlePcbRebuildPours (wired later into easyeda_pcb_rebuild_copper) ─────

export const pcbRebuildPoursInputSchema = z
  .object({
    strategy: z
      .enum(['ids', 'layer'])
      .describe('ids: rebuild the listed pours; layer: one copper layer.'),
    pourIds: z.array(z.string().trim().min(1)).min(1).max(200).optional(),
    layer: copperLayerField.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.strategy === 'ids'
        ? v.pourIds !== undefined && v.layer === undefined
        : v.layer !== undefined && v.pourIds === undefined,
    {
      path: ['strategy'],
      message: 'strategy ids needs pourIds only; strategy layer needs layer only.',
    },
  );

export const pcbRebuildPoursOutputSchema = z.object({
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  persisted: z.literal(false),
  strategy: z.enum(['ids', 'layer']).optional(),
  complete: z.boolean().optional(),
  results: z.array(z.record(z.string(), z.unknown())).optional(),
  collateralPourIds: z.array(z.string()).optional(),
  capabilities: z.record(z.string(), z.boolean()).optional(),
});
export type PcbRebuildPoursOutput = z.infer<typeof pcbRebuildPoursOutputSchema>;

function rebuildResult(
  outcome: WriteOutcome,
  extra: Partial<PcbRebuildPoursOutput> & {
    verified?: boolean;
    errors?: string[];
    readBack?: unknown;
  } = {},
): PcbRebuildPoursOutput {
  const { verified, errors, readBack, success, ...rest } = extra;
  const envelope = nativeWriteEnvelope({
    mode: 'apply',
    writeOutcome: outcome,
    verified,
    errors,
    readBack,
  });
  return { success: success ?? envelope.verified, ...envelope, persisted: false, ...rest };
}

/** Native acceptance: no thrown error and an array return (Promise<Array<IPCB_PrimitivePoured>>). */
function nativeRebuildAccepted(r: Record<string, unknown>): boolean {
  return (
    r.error === undefined &&
    typeof r.nativeReturnedCount === 'number' &&
    (r.nativeStatus === undefined || r.nativeStatus === 'ok')
  );
}

/** The native rebuild or its post-state read timed out: the rebuild may still be running. */
function rebuildTimedOut(r: Record<string, unknown>): boolean {
  return r.nativeStatus === 'timeout' || r.timedOut === true || r.readBackTimedOut === true;
}

/** Post-state equals pre-state: no target changed and no collateral source changed. */
function copperUnchanged(r: Record<string, unknown>, results: Record<string, unknown>[]): boolean {
  if (typeof r.copperChanged === 'boolean') return !r.copperChanged;
  return (
    results.every((item) => item.changed === false) && stringList(r.collateralPourIds).length === 0
  );
}

const NATIVE_REBUILD_TIMEOUT_HINT =
  'Native rebuild timed out and may still be running; outcome unknown. Inspect copper before any retry.';

function rebuildErrors(r: Record<string, unknown>, accepted: boolean): string[] {
  if (r.readBackTimedOut === true && r.nativeStatus !== 'timeout') {
    return ['Rebuild post-state read timed out; outcome unknown. Inspect copper before any retry.'];
  }
  if (rebuildTimedOut(r)) {
    const text = typeof r.error === 'string' ? `Native rebuild error: ${r.error}` : undefined;
    return [...(text ? [text] : []), NATIVE_REBUILD_TIMEOUT_HINT];
  }
  if (typeof r.error === 'string') return [`Native rebuild error: ${r.error}`];
  if (!accepted) return ['Native rebuild returned no Poured array; acceptance is unproven.'];
  return [];
}

/**
 * applied/verified only for an accepted native return with a readable post-state. A
 * rejected native call is not_applied only when the read post-state equals the pre-state;
 * otherwise (or when unreadable) unknown. Existing fill is never reported as rebuilt then.
 * A native timeout is always unknown: the rebuild may still be running after the read-back.
 */
function rebuildOutcome(
  r: Record<string, unknown>,
  results: Record<string, unknown>[],
  accepted: boolean,
): WriteOutcome {
  if (r.complete !== true || rebuildTimedOut(r)) return 'unknown';
  if (accepted) return 'applied';
  return copperUnchanged(r, results) ? 'not_applied' : 'unknown';
}

function describeUnverified(item: Record<string, unknown> | undefined, id: string): string {
  if (!item) return `${id} (no result)`;
  const reason = typeof item.reason === 'string' ? item.reason : undefined;
  return `${id} (${String(item.status ?? 'unknown')}${reason ? `: ${reason}` : ''})`;
}

/**
 * Pours not proven rebuilt (R4 #10). The extension correlates returned IPCB_PrimitivePoured
 * records by getState_PourPrimitiveId with the post-state and reports `allTargetsVerified`,
 * `unverifiedPourIds` and per-item status/reason. Verified only when allTargetsVerified is true,
 * unverifiedPourIds is a readable empty list and every target (each requested id, or every
 * reported target of a layer rebuild) has status 'rebuilt'. Absent fields mean unverified.
 */
interface RebuildGrade {
  /** Targets neither rebuilt nor settled unchanged: the outcome is unknown. */
  problems: string[];
  /** Targets whose copper read back equal to the old copper (applied, not verified). */
  unchanged: string[];
}

/**
 * A target is settled unchanged only when its item status is 'unchanged' and the extension
 * lists it in unchangedPourIds; the whole set then needs allTargetsSettled instead of
 * allTargetsVerified (z18 extension contract).
 */
function settledUnchanged(
  r: Record<string, unknown>,
  byId: Map<string, Record<string, unknown>>,
  targets: readonly string[],
): string[] {
  const listed = new Set(stringList(r.unchangedPourIds));
  return targets.filter((id) => byId.get(id)?.status === 'unchanged' && listed.has(id));
}

function rebuildSetProblem(r: Record<string, unknown>, unchanged: readonly string[]) {
  if (unchanged.length > 0) {
    if (r.allTargetsSettled !== true) return 'the extension did not report allTargetsSettled';
    if (!Array.isArray(r.unchangedPourIds))
      return 'the extension reported no unchangedPourIds list';
  } else if (r.allTargetsVerified !== true) {
    return 'the extension did not report allTargetsVerified';
  }
  return Array.isArray(r.unverifiedPourIds)
    ? undefined
    : 'the extension reported no unverifiedPourIds list';
}

function unverifiedRebuildTargets(
  r: Record<string, unknown>,
  results: Record<string, unknown>[],
  requested: readonly string[] | undefined,
): RebuildGrade {
  const byId = new Map(
    results.filter((item) => typeof item.pourId === 'string').map((i) => [i.pourId as string, i]),
  );
  const flagged = new Set(stringList(r.unverifiedPourIds));
  const targets = requested ?? [...byId.keys()];
  const unchanged = settledUnchanged(r, byId, targets);
  const problems = targets
    .filter((id) => !unchanged.includes(id))
    .filter((id) => flagged.has(id) || byId.get(id)?.status !== 'rebuilt')
    .map((id) => describeUnverified(byId.get(id), id));
  if (targets.length === 0) problems.push('no rebuild targets reported');
  const setProblem = problems.length === 0 ? rebuildSetProblem(r, unchanged) : undefined;
  if (setProblem) problems.push(setProblem);
  return { problems, unchanged };
}

/**
 * The extension's documented empty-layer no-op (d.ts 0.4.33 rebuildCopperRegionsByLayer): a
 * layer rebuild with zero pour targets on a completely read layer, either refused before any
 * native call (surface layer without copper) or reconciled after native returned [] with the
 * complete copper inventory unchanged. Every field must agree, or the reply is not a no-op.
 */
function emptyLayerNoOp(r: Record<string, unknown>, requested?: readonly string[]): boolean {
  return (
    r.noOp === true &&
    r.reason === 'no-targets' &&
    requested === undefined &&
    r.strategy === 'layer' &&
    emptyLayerEvidence(r)
  );
}

/** Complete, unchanged and target-free: no native error, timeout or collateral change. */
function emptyLayerEvidence(r: Record<string, unknown>): boolean {
  const notCalled = r.nativeStatus === 'not-called' && r.nativeReturnedCount === null;
  const reconciled = r.nativeStatus === 'ok' && r.nativeReturnedCount === 0;
  return (
    (notCalled || reconciled) &&
    r.complete === true &&
    r.copperChanged === false &&
    Array.isArray(r.results) &&
    r.results.length === 0 &&
    Array.isArray(r.collateralPourIds) &&
    r.collateralPourIds.length === 0 &&
    r.error === undefined &&
    !rebuildTimedOut(r)
  );
}

function noOpRebuild(r: Record<string, unknown>): PcbRebuildPoursOutput {
  return rebuildResult('not_applied', {
    success: true,
    strategy: 'layer',
    complete: true,
    results: [],
    collateralPourIds: [],
    ...(isRecord(r.capabilities)
      ? { capabilities: r.capabilities as Record<string, boolean> }
      : {}),
    readBack: { reason: 'no-targets', copperChanged: false },
    errors: [],
  });
}

function mapRebuildReply(reply: unknown, requested?: readonly string[]): PcbRebuildPoursOutput {
  const r = isRecord(reply) ? reply : {};
  // Zero targets on a completely read layer is the documented no-op, not an ambiguity.
  if (emptyLayerNoOp(r, requested)) return noOpRebuild(r);
  const accepted = nativeRebuildAccepted(r);
  const raw = Array.isArray(r.results) ? r.results.filter(isRecord) : [];
  const results = accepted ? raw : raw.map((item) => ({ ...item, status: 'error' }));
  const complete = r.complete === true;
  const errors = rebuildErrors(r, accepted);
  let outcome = rebuildOutcome(r, raw, accepted);
  const grade =
    outcome === 'applied'
      ? unverifiedRebuildTargets(r, results, requested)
      : { problems: [], unchanged: [] };
  if (grade.problems.length > 0) {
    // Native accepted the call, but no correlated returned record proves these were rebuilt.
    outcome = 'unknown';
    errors.push(
      `REBUILD_UNVERIFIED: ${grade.problems.join(', ')}; existing copper is not proof of a rebuild.`,
    );
  } else if (grade.unchanged.length > 0) {
    // Settled: the rebuild ran and the copper read back equal to the old copper.
    errors.push(
      `REBUILD_UNCHANGED: ${grade.unchanged.join(', ')} (unchanged-copper); the copper equals the previous fill, so the rebuild is applied but not verified.`,
    );
  }
  return rebuildResult(outcome, {
    verified: outcome === 'applied' && grade.unchanged.length === 0 && grade.problems.length === 0,
    success:
      outcome === 'applied' && errors.length === 0 && results.every((i) => i.status === 'rebuilt'),
    ...(r.strategy === 'ids' || r.strategy === 'layer' ? { strategy: r.strategy } : {}),
    complete,
    results,
    collateralPourIds: stringList(r.collateralPourIds),
    ...(isRecord(r.capabilities)
      ? { capabilities: r.capabilities as Record<string, boolean> }
      : {}),
    errors,
  });
}

const LAYER_STRATEGY_HINT =
  'Strategy ids omits inner-layer pours (rebuildCopperRegions); rebuild them with strategy layer. Nothing was written.';

function refusalHints(err: unknown): string[] {
  return bridgeErrorCode(err) === 'POUR_LAYER_STRATEGY_REQUIRED' ? [LAYER_STRATEGY_HINT] : [];
}

/** Rebuild pour copper through bridge pcb.rebuildPours with fills attributed per pour id. */
export async function handlePcbRebuildPours(
  ctx: ToolContext,
  input: unknown,
): Promise<PcbRebuildPoursOutput> {
  const parsed = pcbRebuildPoursInputSchema.safeParse(stripControls(input));
  if (!parsed.success)
    return rebuildResult('not_attempted', { errors: [issuesText(parsed.error)] });
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, input, 'pcb');
  } catch (err) {
    return rebuildResult('not_attempted', { errors: [prefixedError(err)] });
  }
  // Shared writer admission immediately before dispatch (review R5 #5): refused on a
  // dangling/internal/closing group; a joined user group is reserved and settled.
  const admission = admitWriter(pinned.uuid);
  if ('refusal' in admission)
    return rebuildResult('not_attempted', { errors: [admission.refusal] });
  try {
    const out = await sendRebuild(ctx, pinned, parsed.data);
    return settleAdmission(admission, out, 'pcb.rebuildPours');
  } finally {
    admission.release();
  }
}

async function sendRebuild(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  input: z.infer<typeof pcbRebuildPoursInputSchema>,
): Promise<PcbRebuildPoursOutput> {
  const { strategy, pourIds, layer } = input;
  try {
    const reply = await ctx.bridge.call(
      'pcb.rebuildPours',
      withPinnedTarget(strategy === 'ids' ? { strategy, pourIds } : { strategy, layer }, pinned),
      { timeoutMs: REBUILD_POURS_TIMEOUT_MS },
    );
    return mapRebuildReply(reply, strategy === 'ids' ? pourIds : undefined);
  } catch (err) {
    if (failedBeforeWrite(err))
      return rebuildResult('not_attempted', { errors: [prefixedError(err), ...refusalHints(err)] });
    const hint = isBridgeTimeout(err)
      ? 'Rebuild timed out; outcome unknown. Inspect copper before any retry.'
      : 'Rebuild failed after it may have run; inspect copper before any retry.';
    return rebuildResult('unknown', { errors: [prefixedError(err), hint] });
  }
}

// ── easyeda_pcb_add_image ──────────────────────────────────────────────────

const traceSchema = z
  .object({
    tolerance: z.number().min(0).max(1).optional().describe('Trace tolerance 0-1.'),
    simplification: z.number().min(0).max(1).optional().describe('Simplification 0-1.'),
    smoothing: z.number().min(0).max(1.33).optional().describe('Smoothing 0-1.33.'),
    despeckling: z.number().min(0).max(5).optional().describe('Despeckling 0-5.'),
    whiteAsBackground: z.boolean().optional().describe('Treat white as background.'),
    invert: z.boolean().optional().describe('Invert the traced image.'),
  })
  .strict();

export const pcbAddImageInputSchema = z
  .object({
    mode: modeField,
    filePath: z
      .string()
      .trim()
      .min(1)
      .max(260)
      .optional()
      .describe('PNG or JPEG inside ARTIFACT_DIR, relative to it. Local server only.'),
    contentBase64: z
      .string()
      .min(4)
      .max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4)
      .optional()
      .describe('PNG or JPEG bytes as canonical base64 (at most 512 KiB decoded).'),
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\\/\0]+$/, 'fileName must not contain path separators')
      .optional()
      .describe('File name for contentBase64; defaults to the filePath base name.'),
    expectedSha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .optional(),
    x: milCoordinate('Bounding-box top-left X'),
    y: milCoordinate('Bounding-box top-left Y'),
    layer: z
      .number()
      .int()
      .refine(isImageLayer, { message: 'layer must be a TPCB_LayersOfImage id.' })
      .describe(
        'Image layer: copper 1/2/15-44, silkscreen 3/4, solder mask 5/6, assembly 9/10, document 13, mechanical 14, drill drawing 56, custom 71-100.',
      ),
    width: z.number().finite().positive().optional().describe('Placed width in mil.'),
    height: z.number().finite().positive().optional().describe('Placed height in mil.'),
    rotation: z.number().finite().min(-360).max(360).optional().describe('Rotation in degrees.'),
    mirror: z.boolean().optional().describe('Mirror horizontally.'),
    lock: z.boolean().optional().describe('Lock the image primitive.'),
    trace: traceSchema
      .optional()
      .describe('Bitmap trace options for convertImageToComplexPolygon.'),
    confirmWrite: confirmWriteField,
    writeMode: writeModeSchema.optional(),
  })
  .strict()
  .refine((v) => (v.filePath === undefined) !== (v.contentBase64 === undefined), {
    path: ['filePath'],
    message: 'Provide exactly one of filePath or contentBase64.',
  })
  .refine((v) => v.filePath !== undefined || v.fileName !== undefined, {
    path: ['fileName'],
    message: 'fileName is required with contentBase64.',
  });

type ImageInput = z.infer<typeof pcbAddImageInputSchema>;

const imageSourceSchema = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  byteLength: z.number().int(),
  sha256: z.string(),
  imageWidth: z.number().int(),
  imageHeight: z.number().int(),
  requestBytes: z.number().int(),
  requestLimitBytes: z.number().int(),
});
type ImageSource = z.infer<typeof imageSourceSchema>;

const imageOutcomeSchema = z.enum(['created', 'rolled_back', 'not_created', 'unknown']);

export const pcbAddImageOutputSchema = z.object({
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  outcome: imageOutcomeSchema.optional(),
  primitiveId: z.string().optional(),
  persisted: z.literal(false),
  errorCode: z.string().optional(),
  source: imageSourceSchema.optional(),
  candidateIds: z.array(z.string()).optional(),
  warnings: z.array(z.string()),
});
type ImageOutput = z.infer<typeof pcbAddImageOutputSchema>;

interface Refusal {
  code: string;
  message: string;
}

interface PreparedImage {
  bytes: Buffer;
  header: ImageHeader;
  source: ImageSource;
}

type ImageExtra = Partial<
  Omit<ImageOutput, keyof typeof nativeWriteEnvelopeShape | 'persisted'>
> & {
  verified?: boolean;
  readBack?: unknown;
  rollback?: RollbackStatus;
  errors?: string[];
};

function imageResult(
  mode: NativeWriteMode,
  outcome: WriteOutcome,
  extra: ImageExtra = {},
): ImageOutput {
  const { verified, readBack, rollback, errors, success, warnings, ...rest } = extra;
  const envelope = nativeWriteEnvelope({
    mode,
    writeOutcome: outcome,
    verified,
    readBack,
    rollback,
    errors,
  });
  return {
    success: success ?? envelope.verified,
    ...envelope,
    persisted: false,
    warnings: warnings ?? [],
    ...rest,
  };
}

function refusalResult(mode: NativeWriteMode, refusal: Refusal): ImageOutput {
  return imageResult(mode, 'not_attempted', {
    errorCode: refusal.code,
    errors: [`${refusal.code}: ${refusal.message}`],
  });
}

function isRefusal(value: unknown): value is Refusal {
  return isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string';
}

function frameLimit(ctx: ToolContext): number {
  const configured = ctx.config.BRIDGE_MAX_PAYLOAD_SIZE;
  const max = typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_PAYLOAD;
  return Math.max(0, max - FRAME_RESERVE_BYTES);
}

const IMAGE_EXTENSIONS: Record<ImageHeader['mimeType'], readonly string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
};

/** Hardened ARTIFACT_DIR reader (bridge-file-transfer.ts); image-specific checks follow. */
function loadImageFile(ctx: ToolContext, filePath: string): Buffer | Refusal {
  const bytes = readArtifactFile(ctx, filePath, MAX_IMAGE_BYTES);
  if (!isFileRefusal(bytes)) return bytes;
  if (bytes.code === 'FILE_TOO_LARGE' || bytes.code === 'FILE_EMPTY') {
    return { code: 'IMAGE_TOO_LARGE', message: `Image must be 1-${MAX_IMAGE_BYTES} bytes.` };
  }
  return bytes;
}

function decodeImage(content: string): Buffer | Refusal {
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== content) {
    return {
      code: 'INVALID_BASE64',
      message: 'contentBase64 is not canonical base64 or is empty.',
    };
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return { code: 'IMAGE_TOO_LARGE', message: `Image must be at most ${MAX_IMAGE_BYTES} bytes.` };
  }
  return bytes;
}

function imageFileName(input: ImageInput): string {
  return input.fileName ?? path.basename(input.filePath ?? 'image');
}

function checkImage(input: ImageInput, bytes: Buffer, limit: number): PreparedImage | Refusal {
  const header = parseImageHeader(bytes);
  if (!header) {
    return {
      code: 'UNSUPPORTED_IMAGE',
      message: 'Only PNG or JPEG up to 8192x8192 pixels is supported.',
    };
  }
  const fileName = imageFileName(input);
  if (!IMAGE_EXTENSIONS[header.mimeType].includes(path.extname(fileName).toLowerCase())) {
    return {
      code: 'FILE_EXTENSION_MISMATCH',
      message: `fileName extension does not match ${header.mimeType}.`,
    };
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (input.expectedSha256 !== undefined && input.expectedSha256.toLowerCase() !== sha256) {
    return {
      code: 'SHA256_MISMATCH',
      message: `Image SHA-256 is ${sha256}, not the expected value.`,
    };
  }
  const requestBytes = Math.ceil(bytes.length / 3) * 4 + 1024;
  if (requestBytes > limit) {
    return {
      code: 'PAYLOAD_TOO_LARGE',
      message: `The request would be about ${requestBytes} bytes; the bridge limit is ${limit}. Raise BRIDGE_MAX_PAYLOAD_SIZE or use a smaller image.`,
    };
  }
  const source: ImageSource = {
    fileName,
    mimeType: header.mimeType,
    byteLength: bytes.length,
    sha256,
    imageWidth: header.width,
    imageHeight: header.height,
    requestBytes,
    requestLimitBytes: limit,
  };
  return { bytes, header, source };
}

export function prepareImage(ctx: ToolContext, input: ImageInput): PreparedImage | Refusal {
  const bytes =
    input.contentBase64 !== undefined
      ? decodeImage(input.contentBase64)
      : loadImageFile(ctx, input.filePath ?? '');
  return Buffer.isBuffer(bytes) ? checkImage(input, bytes, frameLimit(ctx)) : bytes;
}

function imageBridgeParams(input: ImageInput, prepared: PreparedImage) {
  const { source } = prepared;
  const optional = {
    width: input.width,
    height: input.height,
    rotation: input.rotation,
    mirror: input.mirror,
    lock: input.lock,
  };
  return {
    file: {
      inline: {
        base64: prepared.bytes.toString('base64'),
        byteLength: source.byteLength,
        fileName: source.fileName,
        mimeType: source.mimeType,
      },
    },
    imageWidth: source.imageWidth,
    imageHeight: source.imageHeight,
    x: input.x,
    y: input.y,
    layer: input.layer,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
    ...(input.trace ? { trace: input.trace } : {}),
  };
}

/** A complete image inventory: unique, non-blank string ids, else it is unreadable. */
async function readImageIds(ctx: ToolContext, pinned: PinnedTargetDocument): Promise<string[]> {
  const ids = await callNative(
    ctx,
    'PCB_PrimitiveImage.getAllPrimitiveId',
    [],
    pinnedNativeOptions(pinned),
  );
  if (!Array.isArray(ids))
    throw new Error('PCB_PrimitiveImage.getAllPrimitiveId returned no id array.');
  if (
    !ids.every((id) => typeof id === 'string' && id.trim() !== '') ||
    new Set(ids).size !== ids.length
  )
    throw new Error(
      'PCB_PrimitiveImage.getAllPrimitiveId returned blank, non-string or duplicate ids; the inventory is unreadable.',
    );
  return ids as string[];
}

async function imageFailure(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  before: Set<string>,
  source: ImageSource,
  err: unknown,
): Promise<ImageOutput> {
  if (failedBeforeWrite(err)) {
    return imageResult('apply', 'not_attempted', { source, errors: [prefixedError(err)] });
  }
  const errors = [
    prefixedError(err),
    'Image write outcome unknown; inspect the PCB before any retry.',
  ];
  try {
    const after = await readImageIds(ctx, pinned);
    const candidateIds = after.filter((id) => !before.has(id));
    return imageResult('apply', 'unknown', {
      source,
      candidateIds,
      readBack: { candidateIds },
      errors,
    });
  } catch (readErr) {
    return imageResult('apply', 'unknown', {
      source,
      errors: [...errors, `Read-back failed: ${errorText(readErr)}`],
    });
  }
}

const IMAGE_OUTCOME_WRITE: Record<z.infer<typeof imageOutcomeSchema>, WriteOutcome> = {
  created: 'applied',
  rolled_back: 'not_applied',
  not_created: 'not_applied',
  unknown: 'unknown',
};

function mapImageReply(reply: unknown, source: ImageSource): ImageOutput {
  const r = isRecord(reply) ? reply : {};
  const outcome = imageOutcomeSchema.safeParse(r.outcome);
  if (!outcome.success) {
    return imageResult('apply', 'unknown', {
      source,
      errors: ['pcb.addImage returned an unrecognised result.'],
    });
  }
  const errors = stringList(r.errors);
  const rollback = rollbackStatusSchema.safeParse(r.rollback);
  const timedOut = replyTimeoutStages(r);
  if (timedOut.length > 0) {
    errors.push(
      `pcb.addImage timed out in: ${timedOut.join(', ')}; outcome unknown. Inspect the PCB before any retry.`,
    );
  }
  const writeOutcome = timedOut.length > 0 ? 'unknown' : IMAGE_OUTCOME_WRITE[outcome.data];
  return imageResult('apply', writeOutcome, {
    source,
    outcome: outcome.data,
    verified: writeOutcome === 'applied' && errors.length === 0,
    ...(typeof r.primitiveId === 'string' ? { primitiveId: r.primitiveId } : {}),
    ...(r.readBack !== undefined ? { readBack: r.readBack } : {}),
    ...(rollback.success ? { rollback: rollback.data } : {}),
    ...(Array.isArray(r.candidateIds) ? { candidateIds: stringList(r.candidateIds) } : {}),
    warnings: stringList(r.warnings),
    errors,
  });
}

async function applyImage(
  ctx: ToolContext,
  raw: unknown,
  input: ImageInput,
  prepared: PreparedImage,
): Promise<ImageOutput> {
  const source = prepared.source;
  let pinned: PinnedTargetDocument;
  let before: Set<string>;
  try {
    pinned = await pinTargetDocument(ctx, raw, 'pcb');
    before = new Set(await readImageIds(ctx, pinned));
  } catch (err) {
    return imageResult('apply', 'not_attempted', { source, errors: [prefixedError(err)] });
  }
  // Shared writer admission immediately before dispatch (review R5 #5): a dangling, internal,
  // closing or in-flight group refuses; a user group is joined under a writer reservation and
  // dangled on an unknown outcome; with no group, a begin cannot absorb the outstanding write.
  const admission = admitWriter(pinned.uuid);
  if ('refusal' in admission) {
    return imageResult('apply', 'not_attempted', {
      source,
      errorCode: admission.code,
      errors: [admission.refusal],
    });
  }
  try {
    const out = await sendImage(ctx, pinned, before, input, prepared);
    return settleAdmission(admission, out, 'pcb.addImage');
  } finally {
    admission.release();
  }
}

async function sendImage(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  before: Set<string>,
  input: ImageInput,
  prepared: PreparedImage,
): Promise<ImageOutput> {
  try {
    const reply = await ctx.bridge.call(
      'pcb.addImage',
      withPinnedTarget(imageBridgeParams(input, prepared), pinned),
      { timeoutMs: IMAGE_TIMEOUT_MS },
    );
    return checkImageReadBack(mapImageReply(reply, prepared.source), input);
  } catch (err) {
    return imageFailure(ctx, pinned, before, prepared.source, err);
  }
}

/** An applied image is verified only when every requested property read back equal. */
function checkImageReadBack(out: ImageOutput, input: ImageInput): ImageOutput {
  if (out.writeOutcome !== 'applied') return out;
  const { x, y, layer, width, height, rotation, mirror, lock } = input;
  const request = { x, y, layer, width, height, rotation, mirror, lock };
  const problems = imageReadBackProblems(request, out.readBack);
  if (problems.length === 0) return out;
  return { ...out, success: false, verified: false, errors: [...out.errors, ...problems] };
}

export async function handlePcbAddImage(ctx: ToolContext, raw: unknown): Promise<ImageOutput> {
  const body = stripControls(raw);
  const parsed = pcbAddImageInputSchema.safeParse(body);
  if (!parsed.success) {
    return imageResult(requestedMode(body), 'not_attempted', {
      errors: [issuesText(parsed.error)],
    });
  }
  const input = parsed.data;
  const prepared = prepareImage(ctx, input);
  if (isRefusal(prepared)) return refusalResult(input.mode, prepared);
  if (input.mode === 'preview') {
    return imageResult('preview', 'not_attempted', { success: true, source: prepared.source });
  }
  if (input.confirmWrite !== true) {
    return imageResult('apply', 'not_attempted', {
      source: prepared.source,
      errors: [CONFIRM_REQUIRED],
    });
  }
  return applyImage(ctx, raw, input, prepared);
}

// ── Registration ───────────────────────────────────────────────────────────

const pourWriteMetadata = {
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  confirmWrite: true,
  confirmationPolicy: 'apply-mode',
  sideEffect: 'design-mutation',
  group: 'pcb-write',
  version: '1.0.0',
} satisfies Partial<ToolDefinition>;

/** Copper pour creation and pour rebuild tools (bridge pcb.addPour / pcb.rebuildPours), PCB image placement (pcb.addImage). */
export function registerPcbPourTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register({
    ...pourWriteMetadata,
    name: 'easyeda_pcb_add_pour',
    title: 'Add PCB copper pour',
    description:
      'Preview or add a rectangular or polygon copper pour on a net and copper layer. Apply needs confirmWrite; ' +
      'it creates, reads back and rebuilds copper in one bridge call and keeps the pour only when copper fill ' +
      'is attributed to it, else rolls back. Not saved.',
    risk: 'high',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: pcbAddPourInputSchema,
    outputSchema: pcbAddPourOutputSchema,
    handler: handlePcbAddPour,
  });
  registry.register({
    ...pourWriteMetadata,
    name: 'easyeda_pcb_add_image',
    title: 'Add PCB image',
    description:
      'Preview or add a PNG or JPEG image (ARTIFACT_DIR file or base64, at most 512 KiB) traced into a PCB image ' +
      'primitive at x, y in mil. Apply needs confirmWrite and verifies exactly one new image by read-back.',
    risk: 'medium',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: pcbAddImageInputSchema,
    outputSchema: pcbAddImageOutputSchema,
    handler: handlePcbAddImage,
  });
}
