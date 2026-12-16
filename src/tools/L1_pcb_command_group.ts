import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  NATIVE_API_CONTRACT,
  callNative,
  isBridgeNotSent,
  isNativeUnavailable,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeWriteEnvelopeInput,
  type NativeWriteMode,
} from './native-call.js';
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
  PCB_COMMAND_GROUP_PATHS,
  UNGROUPED_DANGLING_HINT,
  activeWriterCount,
  getOpenGroup,
  isBeginInFlight,
  markDangling,
  recordBegin,
  recordClosed,
  reserveClose,
  reserveGroup,
  reserveHistory,
  ungroupedWriterCount,
  type CloseReservation,
  type TrackedCommandGroup,
} from './pcb-command-group.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext } from './types.js';

const ACTIONS = [
  'status',
  'begin',
  'commit',
  'rollback',
  'undo_last',
  'redo_last',
  'forget',
] as const;
type Action = (typeof ACTIONS)[number];

const DEFAULT_GROUP_NAME = 'easyeda-mcp group';
const NO_GETTER_NOTE =
  'EasyEDA exposes no getter for command groups, so this result cannot be read back.';
const FORGET_NOTE =
  'Only the server record was cleared; no EasyEDA call was made. A native command group may ' +
  'still be open in EasyEDA (it allows one at a time): inspect the PCB.';

export const pcbCommandGroupInputSchema = z.object({
  mode: editModeField,
  action: z
    .enum(ACTIONS)
    .describe(
      'status reads server tracking; begin/commit/rollback manage a native group; undo_last/redo_last ' +
        'act on the last committed group; forget clears a dangling server record only.',
    ),
  name: z.string().trim().min(1).max(64).optional().describe('Group name for begin.'),
  groupId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Group id for commit/rollback; defaults to the tracked group.'),
  confirmWrite: editConfirmField,
});
type CommandGroupInput = z.infer<typeof pcbCommandGroupInputSchema>;

const trackedGroupSchema = z.object({
  pcbUuid: z.string(),
  groupId: z.string().optional(),
  name: z.string(),
  owner: z.enum(['external', 'internal', 'ungrouped-write']),
  state: z.enum(['open', 'dangling']),
  openedAt: z.number(),
  danglingReason: z.string().optional(),
  closing: z.enum(['commit', 'rollback']).optional(),
});

export const pcbCommandGroupOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  action: z.enum(ACTIONS),
  targetPcbUuid: z.string().optional(),
  plan: z.array(z.object({ path: z.string(), args: z.array(z.unknown()) })),
  trackedGroup: trackedGroupSchema.nullable(),
  serverRecordCleared: z.boolean().optional(),
  warnings: z.array(z.string()),
});
type CommandGroupOutput = z.infer<typeof pcbCommandGroupOutputSchema>;

interface Step {
  path: string;
  args: unknown[];
}

interface GroupCall {
  ctx: ToolContext;
  pin: PinnedPcb;
  input: CommandGroupInput;
  tracked: TrackedCommandGroup | undefined;
  step?: Step;
}

function output(
  action: Action,
  envelope: NativeWriteEnvelopeInput,
  extra: {
    pin?: PinnedPcb;
    step?: Step;
    serverRecordCleared?: boolean;
    warnings?: string[];
  } = {},
): CommandGroupOutput {
  const pcbUuid = extra.pin?.pinned.uuid;
  return {
    ...nativeWriteEnvelope(envelope),
    action,
    ...(pcbUuid ? { targetPcbUuid: pcbUuid } : {}),
    plan: extra.step ? [extra.step] : [],
    trackedGroup: pcbUuid ? (getOpenGroup(pcbUuid) ?? null) : null,
    ...(extra.serverRecordCleared !== undefined
      ? { serverRecordCleared: extra.serverRecordCleared }
      : {}),
    warnings: extra.warnings ?? [],
  };
}

function refuse(call: Pick<GroupCall, 'input' | 'pin' | 'step'>, errors: string[]) {
  return output(
    call.input.action,
    { mode: call.input.mode, writeOutcome: 'not_attempted', errors },
    { pin: call.pin, step: call.step },
  );
}

/** Native call outcome: true / other reply / thrown before send / thrown after send. */
type CallResult =
  | { kind: 'reply'; reply: unknown }
  | { kind: 'not_sent'; error: unknown }
  | { kind: 'failed'; error: unknown };

async function send(call: GroupCall, step: Step): Promise<CallResult> {
  try {
    return {
      kind: 'reply',
      reply: await callNative(call.ctx, step.path, step.args, call.pin.opts),
    };
  } catch (error) {
    const notSent = isBridgeNotSent(error) || isNativeUnavailable(error);
    return notSent ? { kind: 'not_sent', error } : { kind: 'failed', error };
  }
}

function unknownAfterFailure(call: GroupCall, step: Step, message: string, dangle: boolean) {
  if (dangle) {
    markDangling(call.pin.pinned.uuid, message, {
      name: call.tracked?.name ?? call.input.name ?? DEFAULT_GROUP_NAME,
      owner: 'external',
    });
  }
  return output(
    call.input.action,
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      errors: [message, ...(dangle ? [DANGLING_GROUP_HINT] : [])],
    },
    { pin: call.pin, step },
  );
}

function readGroupId(reply: unknown): string | undefined {
  const id =
    typeof reply === 'object' && reply !== null && !Array.isArray(reply)
      ? (reply as Record<string, unknown>).groupId
      : undefined;
  return typeof id === 'string' && id.trim() !== '' ? id : undefined;
}

// ── per-action planning ────────────────────────────────────────────────────

const BEGIN_IN_FLIGHT =
  'COMMAND_GROUP_BUSY: a command-group begin is in flight on this PCB; retry after it settles.';

function closingProblem(tracked: TrackedCommandGroup): string {
  return (
    `COMMAND_GROUP_BUSY: a ${tracked.closing ?? 'close'} of command group ` +
    `${tracked.groupId ?? 'unknown'} is in flight on this PCB; retry after it settles.`
  );
}

/** A PCB write that joined this group generation is still running. */
function writersProblem(pcbUuid: string, groupId: string | undefined): string[] {
  const writers = activeWriterCount(pcbUuid, groupId);
  if (writers === 0) return [];
  return [
    `COMMAND_GROUP_BUSY: ${writers} PCB write(s) running inside command group ${groupId ?? 'unknown'}; retry after they settle.`,
  ];
}

interface ActionPlan {
  step?: Step;
  problems: string[];
}

const HISTORY_IN_FLIGHT =
  'COMMAND_GROUP_BUSY: an undo/redo of the last command group is in flight on this PCB; retry after it settles.';

function openGroupProblem(tracked: TrackedCommandGroup | undefined): string[] {
  if (!tracked) return [];
  if (tracked.closing) return [closingProblem(tracked)];
  if (isBeginInFlight(tracked)) {
    return [tracked.owner === 'ungrouped-write' ? HISTORY_IN_FLIGHT : BEGIN_IN_FLIGHT];
  }
  return [
    `COMMAND_GROUP_${tracked.state === 'dangling' ? 'DANGLING' : 'OPEN'}: a ${tracked.state} group ` +
      `"${tracked.name}" is tracked on this PCB; commit, roll back or forget it first.`,
  ];
}

/** An ungrouped PCB write is still in flight: a new group would absorb it (review R5 #5). */
function ungroupedProblem(pcbUuid: string): string[] {
  const writers = ungroupedWriterCount(pcbUuid);
  if (writers === 0) return [];
  return [
    `COMMAND_GROUP_BUSY: ${writers} ungrouped PCB write(s) still in flight on this PCB; a new group would absorb them. Retry after they settle.`,
  ];
}

function beginProblems(tracked: TrackedCommandGroup | undefined, pcbUuid: string): string[] {
  const open = openGroupProblem(tracked);
  return open.length > 0 ? open : ungroupedProblem(pcbUuid);
}

function planBegin(
  input: CommandGroupInput,
  tracked: TrackedCommandGroup | undefined,
  pcbUuid: string,
): ActionPlan {
  return {
    step: { path: PCB_COMMAND_GROUP_PATHS.begin, args: [input.name ?? DEFAULT_GROUP_NAME] },
    problems: beginProblems(tracked, pcbUuid),
  };
}

/** An ungrouped-write marker has no native group to commit or roll back. */
function notAGroupProblem(tracked: TrackedCommandGroup | undefined): string[] {
  return tracked?.owner === 'ungrouped-write'
    ? [
        'COMMAND_GROUP_NOT_A_GROUP: the tracked record is an ungrouped-write marker, not a native group; inspect the PCB, then use forget.',
      ]
    : [];
}

function closeProblems(input: CommandGroupInput, tracked?: TrackedCommandGroup): string[] {
  if (tracked?.closing) return [closingProblem(tracked)];
  if (tracked?.owner === 'internal' && tracked.state === 'open') {
    return ['COMMAND_GROUP_BUSY: a PCB write tool owns the open group; wait for it to finish.'];
  }
  if (isBeginInFlight(tracked)) return [BEGIN_IN_FLIGHT];
  if (tracked?.state === 'open' && input.groupId && input.groupId !== tracked.groupId) {
    return [`GROUP_ID_MISMATCH: the tracked open group id is ${tracked.groupId ?? 'unknown'}.`];
  }
  if (!input.groupId && !tracked?.groupId) {
    return ['NO_GROUP_ID: no tracked group id; pass groupId, or use forget for a dangling record.'];
  }
  return [];
}

/** Writers that block a close: joined writers of this generation, then ungrouped writers. */
function closeWritersProblem(pcbUuid: string, groupId: string | undefined): string[] {
  const joined = writersProblem(pcbUuid, groupId);
  return joined.length > 0 ? joined : ungroupedProblem(pcbUuid);
}

function planClose(path: string) {
  return (input: CommandGroupInput, tracked: TrackedCommandGroup | undefined, pcbUuid: string) => {
    // A writer that joined this group generation, or any outstanding ungrouped writer (whose
    // unknown outcome must stay recordable), blocks the close until it settles (review R6 #5).
    const busy = closeWritersProblem(pcbUuid, tracked?.groupId ?? input.groupId);
    const problems =
      busy.length > 0 ? busy : [...notAGroupProblem(tracked), ...closeProblems(input, tracked)];
    const groupId = input.groupId ?? tracked?.groupId;
    const plan: ActionPlan = { problems, ...(groupId ? { step: { path, args: [groupId] } } : {}) };
    return plan;
  };
}

function planHistory(path: string) {
  return (
    _input: CommandGroupInput,
    tracked: TrackedCommandGroup | undefined,
    pcbUuid: string,
  ): ActionPlan => ({
    step: { path, args: [] },
    problems: beginProblems(tracked, pcbUuid),
  });
}

/** forget clears only a dangling record that no close or joined writer is still using. */
function planForget(
  _input: CommandGroupInput,
  tracked: TrackedCommandGroup | undefined,
  pcbUuid: string,
): ActionPlan {
  if (!tracked) return { problems: ['NO_TRACKED_GROUP: nothing is tracked for this PCB.'] };
  if (tracked.closing) return { problems: [closingProblem(tracked)] };
  if (tracked.state !== 'dangling') {
    return {
      problems: [
        `COMMAND_GROUP_NOT_DANGLING: group "${tracked.name}" is ${tracked.state}; forget clears a dangling record only. Commit or roll it back instead.`,
      ],
    };
  }
  return { problems: writersProblem(pcbUuid, tracked.groupId) };
}

// ── per-action apply ───────────────────────────────────────────────────────

async function applyBegin(call: GroupCall, step: Step): Promise<CommandGroupOutput> {
  // Same synchronous reservation as internal grouped writers (pcb-command-group.ts), taken
  // before the native begin is sent; ambiguous failures below replace it with a dangling record.
  const uuid = call.pin.pinned.uuid;
  const reservation = reserveGroup(uuid, String(step.args[0]), 'external');
  if (!reservation) {
    const problems = beginProblems(getOpenGroup(uuid), uuid);
    return refuse(call, problems.length > 0 ? problems : [BEGIN_IN_FLIGHT]);
  }
  const result = await send(call, step);
  if (result.kind === 'not_sent') {
    reservation.release();
    return refuse(call, [describeEditError(result.error, step.path)]);
  }
  if (result.kind === 'failed') {
    return unknownAfterFailure(call, step, describeEditError(result.error, step.path), true);
  }
  const groupId = readGroupId(result.reply);
  if (!groupId) {
    return unknownAfterFailure(
      call,
      step,
      'COMMAND_GROUP_STATE_UNKNOWN: begin returned no group id.',
      true,
    );
  }
  recordBegin(call.pin.pinned.uuid, groupId, String(step.args[0]), 'external');
  return output(
    'begin',
    { mode: 'apply', writeOutcome: 'applied', readBack: { groupId }, errors: [] },
    { pin: call.pin, step, warnings: [NO_GETTER_NOTE] },
  );
}

/** Close failed after send: only this close's own record is marked dangling. */
function closeUnknown(
  call: GroupCall,
  step: Step,
  message: string,
  reservation: CloseReservation,
): CommandGroupOutput {
  reservation.dangling(message);
  return output(
    call.input.action,
    { mode: 'apply', writeOutcome: 'unknown', errors: [message, DANGLING_GROUP_HINT] },
    { pin: call.pin, step },
  );
}

async function applyClose(call: GroupCall, step: Step): Promise<CommandGroupOutput> {
  // Synchronous closing reservation (before the first await): joins, forgets, begins and other
  // closes are refused until this reply settles, and every transition below applies only to
  // this reservation, so a delayed reply can never close or dangle a later group.
  const reservation = reserveClose(
    call.pin.pinned.uuid,
    call.input.action === 'rollback' ? 'rollback' : 'commit',
    String(step.args[0]),
    { name: call.tracked?.name ?? DEFAULT_GROUP_NAME, owner: 'external' },
  );
  if (!reservation) {
    const uuid = call.pin.pinned.uuid;
    const current = getOpenGroup(uuid);
    const busy = closeWritersProblem(uuid, current?.groupId ?? String(step.args[0]));
    const problems =
      busy.length > 0 ? busy : [...notAGroupProblem(current), ...openGroupProblem(current)];
    return refuse(call, problems.length > 0 ? problems : [BEGIN_IN_FLIGHT]);
  }
  const result = await send(call, step);
  if (result.kind === 'not_sent') {
    reservation.release();
    return refuse(call, [describeEditError(result.error, step.path)]);
  }
  if (result.kind === 'failed') {
    return closeUnknown(call, step, describeEditError(result.error, step.path), reservation);
  }
  if (result.reply !== true) {
    const message = `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(result.reply) ?? 'undefined'}.`;
    return closeUnknown(call, step, message, reservation);
  }
  reservation.closed();
  const readHint =
    call.input.action === 'rollback'
      ? 'Read back the affected primitives to confirm the rollback.'
      : NO_GETTER_NOTE;
  return output(
    call.input.action,
    { mode: 'apply', writeOutcome: 'applied', readBack: { nativeResult: true }, errors: [] },
    { pin: call.pin, step, warnings: [readHint] },
  );
}

async function applyHistory(call: GroupCall, step: Step): Promise<CommandGroupOutput> {
  // Reserved synchronously (before the first await): refused while any group, marker or
  // ungrouped writer is tracked, and while held every begin, close, forget and PCB write on
  // this PCB is refused. An unknown outcome leaves an ungrouped-write dangling marker.
  const uuid = call.pin.pinned.uuid;
  const reservation = reserveHistory(uuid, call.input.action);
  if (!reservation) {
    const problems = beginProblems(getOpenGroup(uuid), uuid);
    return refuse(call, problems.length > 0 ? problems : [HISTORY_IN_FLIGHT]);
  }
  const result = await send(call, step);
  if (result.kind === 'not_sent') {
    reservation.release();
    return refuse(call, [describeEditError(result.error, step.path)]);
  }
  if (result.kind === 'failed' || result.reply !== true) {
    const message =
      result.kind === 'failed'
        ? describeEditError(result.error, step.path)
        : `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(result.reply) ?? 'undefined'}; nothing shows whether it ran.`;
    reservation.dangling(message);
    return output(
      call.input.action,
      { mode: 'apply', writeOutcome: 'unknown', errors: [message, UNGROUPED_DANGLING_HINT] },
      { pin: call.pin, step },
    );
  }
  reservation.release();
  return output(
    call.input.action,
    { mode: 'apply', writeOutcome: 'applied', readBack: { nativeResult: true }, errors: [] },
    { pin: call.pin, step, warnings: ['Read back the affected primitives to confirm.'] },
  );
}

function applyForget(call: GroupCall): CommandGroupOutput {
  // Only the dangling record that was planned against (same group id, no joined writer);
  // planForget refused closing, open and in-use ones.
  const cleared = recordClosed(call.pin.pinned.uuid, call.tracked?.groupId);
  return output(
    'forget',
    { mode: 'apply', writeOutcome: 'not_attempted', errors: [] },
    { pin: call.pin, serverRecordCleared: cleared, warnings: [FORGET_NOTE] },
  );
}

interface ActionSpec {
  plan: (
    input: CommandGroupInput,
    tracked: TrackedCommandGroup | undefined,
    pcbUuid: string,
  ) => ActionPlan;
  apply: (call: GroupCall, step: Step) => Promise<CommandGroupOutput> | CommandGroupOutput;
}

const ACTION_SPECS: Record<Exclude<Action, 'status'>, ActionSpec> = {
  begin: { plan: planBegin, apply: applyBegin },
  commit: { plan: planClose(PCB_COMMAND_GROUP_PATHS.commit), apply: applyClose },
  rollback: { plan: planClose(PCB_COMMAND_GROUP_PATHS.rollback), apply: applyClose },
  undo_last: { plan: planHistory(PCB_COMMAND_GROUP_PATHS.undoLast), apply: applyHistory },
  redo_last: { plan: planHistory(PCB_COMMAND_GROUP_PATHS.redoLast), apply: applyHistory },
  forget: { plan: planForget, apply: (call) => applyForget(call) },
};

function rawMode(raw: unknown): NativeWriteMode {
  return typeof raw === 'object' && raw !== null && (raw as { mode?: unknown }).mode === 'apply'
    ? 'apply'
    : 'preview';
}

async function handleCommandGroup(ctx: ToolContext, raw: unknown): Promise<CommandGroupOutput> {
  const parsed = pcbCommandGroupInputSchema.safeParse(raw);
  if (!parsed.success) {
    const action = (raw as { action?: unknown } | null)?.action;
    return output(ACTIONS.includes(action as Action) ? (action as Action) : 'status', {
      mode: rawMode(raw),
      writeOutcome: 'not_attempted',
      errors: [`INVALID_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`],
    });
  }
  const input = parsed.data;
  if (input.action !== 'status' && input.mode === 'apply' && input.confirmWrite !== true) {
    return output(input.action, {
      mode: 'apply',
      writeOutcome: 'not_attempted',
      errors: [CONFIRM_REQUIRED],
    });
  }
  const pin = await pinPcb(ctx, raw);
  if (typeof pin === 'string') {
    return output(input.action, { mode: input.mode, writeOutcome: 'not_attempted', errors: [pin] });
  }
  if (input.action === 'status') {
    return output(
      'status',
      { mode: input.mode, writeOutcome: 'not_attempted', errors: [] },
      { pin },
    );
  }
  const tracked = getOpenGroup(pin.pinned.uuid);
  const spec = ACTION_SPECS[input.action];
  const plan = spec.plan(input, tracked, pin.pinned.uuid);
  const call: GroupCall = { ctx, pin, input, tracked, ...(plan.step ? { step: plan.step } : {}) };
  if (plan.problems.length > 0) return refuse(call, plan.problems);
  if (input.mode === 'preview') {
    return output(
      input.action,
      { mode: 'preview', writeOutcome: 'not_attempted', errors: [] },
      { pin, step: plan.step },
    );
  }
  return spec.apply(call, plan.step ?? { path: 'server-memory', args: [] });
}

/** Native PCB command group tool (begin/commit/rollback/undo/redo/status). */
export function registerPcbCommandGroupTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registerEditTool(
    registry,
    {
      name: 'easyeda_pcb_command_group',
      title: 'Manage the PCB native command group',
      description:
        `Status, begin, commit, roll back, undo or redo a native PCB command group (${NATIVE_API_CONTRACT}, beta). ` +
        'Writes need mode apply and confirmWrite. Rollback and undo discard edits. forget clears a dangling server record only.',
      // High: rollback/undo_last discard an unbounded set of edits, and undo_last undoes the
      // last committed native group, which need not be one this server opened.
      risk: 'high',
      destructive: true,
    },
    pcbCommandGroupInputSchema,
    pcbCommandGroupOutputSchema,
    handleCommandGroup,
  );
}
