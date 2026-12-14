import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  type NativeCallOptions,
  type RollbackStatus,
  type WriteOutcome,
} from './native-call.js';
import type { ToolContext } from './types.js';

/**
 * Server-side tracking of native PCB command groups (PCB_Document.beginCommandGroup /
 * commitCommandGroup / rollbackCommandGroup, EDA v4.1.93+, beta). Keyed by PCB document
 * UUID. Only round-2 multi-step PCB writers use runInPcbCommandGroup; the
 * easyeda_pcb_command_group tool manages user-opened ("external") groups.
 *
 * Rules: a timeout inside a group leaves it dangling (never auto-rollback, outcome unknown);
 * native false from commit/rollback is a failure; begin failing without a tracked group id
 * is COMMAND_GROUP_STATE_UNKNOWN. Callers must read back after any rollback.
 */

export const PCB_COMMAND_GROUP_PATHS = {
  begin: 'PCB_Document.beginCommandGroup',
  commit: 'PCB_Document.commitCommandGroup',
  rollback: 'PCB_Document.rollbackCommandGroup',
  undoLast: 'PCB_Document.undoLastCommandGroup',
  redoLast: 'PCB_Document.redoLastCommandGroup',
} as const;

export type CommandGroupMechanism = 'command-group' | 'external-group' | 'none';

export interface TrackedCommandGroup {
  pcbUuid: string;
  /** Native group id; undefined only for a dangling group whose begin outcome is unknown. */
  groupId?: string;
  name: string;
  /** 'external' = opened by the easyeda_pcb_command_group tool; 'internal' = by a writer. */
  owner: 'external' | 'internal';
  state: 'open' | 'dangling';
  openedAt: number;
  danglingReason?: string;
}

const groups = new Map<string, TrackedCommandGroup>();

export function getOpenGroup(pcbUuid: string): TrackedCommandGroup | undefined {
  const group = groups.get(pcbUuid);
  return group ? { ...group } : undefined;
}

export function recordBegin(
  pcbUuid: string,
  groupId: string,
  name: string,
  owner: TrackedCommandGroup['owner'] = 'external',
  now: number = Date.now(),
): TrackedCommandGroup {
  const group: TrackedCommandGroup = {
    pcbUuid,
    groupId,
    name,
    owner,
    state: 'open',
    openedAt: now,
  };
  groups.set(pcbUuid, group);
  return { ...group };
}

/** Forget the tracked group. With groupId, only if it matches. Returns whether one was removed. */
export function recordClosed(pcbUuid: string, groupId?: string): boolean {
  const group = groups.get(pcbUuid);
  if (!group || (groupId !== undefined && group.groupId !== groupId)) return false;
  groups.delete(pcbUuid);
  return true;
}

/** Mark the group (or an unknown-id group) dangling: state must be inspected by the user. */
export function markDangling(
  pcbUuid: string,
  reason: string,
  unknownGroup?: { name: string; owner: TrackedCommandGroup['owner'] },
): TrackedCommandGroup {
  const existing = groups.get(pcbUuid);
  const group: TrackedCommandGroup = existing
    ? { ...existing, state: 'dangling', danglingReason: reason }
    : {
        pcbUuid,
        name: unknownGroup?.name ?? 'unknown',
        owner: unknownGroup?.owner ?? 'internal',
        state: 'dangling',
        openedAt: Date.now(),
        danglingReason: reason,
      };
  groups.set(pcbUuid, group);
  return { ...group };
}

/** Test-only: clear all tracked groups. */
export function resetPcbCommandGroupsForTests(): void {
  groups.clear();
}

export const DANGLING_GROUP_HINT =
  'Inspect the PCB, then commit or roll back the open command group with ' +
  'easyeda_pcb_command_group before any further PCB write. No automatic rollback was attempted.';

export class PcbCommandGroupError extends Error {
  readonly code: string;
  readonly mechanism: CommandGroupMechanism;
  readonly groupId: string | undefined;
  readonly writeOutcome: WriteOutcome;
  readonly rollback: RollbackStatus;
  readonly dangling: boolean;

  constructor(
    code: string,
    message: string,
    details: {
      mechanism: CommandGroupMechanism;
      groupId?: string;
      writeOutcome: WriteOutcome;
      rollback: RollbackStatus;
      dangling?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, { cause: details.cause });
    this.name = 'PcbCommandGroupError';
    this.code = code;
    this.mechanism = details.mechanism;
    this.groupId = details.groupId;
    this.writeOutcome = details.writeOutcome;
    this.rollback = details.rollback;
    this.dangling = details.dangling === true;
  }
}

export function isPcbCommandGroupError(err: unknown): err is PcbCommandGroupError {
  return err instanceof PcbCommandGroupError;
}

export interface PcbCommandGroupOptions {
  /** Pinned PCB document UUID (pinTargetDocument); guards every native group call. */
  pcbUuid: string;
  expectedProjectUuid?: string;
  /** Timeout for each native begin/commit/rollback call. */
  timeoutMs?: number;
}

export interface PcbCommandGroupHandle {
  mechanism: CommandGroupMechanism;
  groupId?: string;
  /** Ask for rollback instead of commit after fn returns. False when this run cannot roll
   * back (mechanism 'none' / 'external-group'): use exact-id delete compensation instead. */
  requestRollback(reason: string): boolean;
}

export interface PcbCommandGroupRun<T> {
  result: T;
  mechanism: CommandGroupMechanism;
  /** 'compensated' only after a requested native rollback returned true. */
  rollback: RollbackStatus;
  groupId?: string;
  rollbackReason?: string;
}

const PRE_NATIVE_REFUSALS = new Set([
  'TARGET_DOCUMENT_MISMATCH',
  'TARGET_PROJECT_MISMATCH',
  'CONTEXT_UNAVAILABLE',
  'INVALID_PARAMS',
]);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nativeOptions(opts: PcbCommandGroupOptions): NativeCallOptions {
  return {
    expectedPcbUuid: opts.pcbUuid,
    ...(opts.expectedProjectUuid !== undefined
      ? { expectedProjectUuid: opts.expectedProjectUuid }
      : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
}

function readGroupId(value: unknown): string | undefined {
  const id =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>).groupId
      : undefined;
  return typeof id === 'string' && id.trim() !== '' ? id : undefined;
}

type BeginResult = { mechanism: 'none' } | { mechanism: 'command-group'; groupId: string };

async function beginGroup(
  ctx: ToolContext,
  name: string,
  opts: PcbCommandGroupOptions,
): Promise<BeginResult> {
  let reply: unknown;
  try {
    reply = await callNative(ctx, PCB_COMMAND_GROUP_PATHS.begin, [name], nativeOptions(opts));
  } catch (err) {
    if (isNativeUnavailable(err)) return { mechanism: 'none' };
    if (isPreNativeRefusal(err)) throw err;
    throw beginStateUnknown(name, opts, `beginCommandGroup failed: ${errorText(err)}`, err);
  }
  const groupId = readGroupId(reply);
  if (groupId === undefined) {
    throw beginStateUnknown(name, opts, 'beginCommandGroup returned no group id.', reply);
  }
  recordBegin(opts.pcbUuid, groupId, name, 'internal');
  return { mechanism: 'command-group', groupId };
}

export interface GroupReservation {
  /** Drop the reservation, unless something already replaced it. */
  release(): void;
}

/**
 * Atomically (no await) reserve the PCB as an open group whose begin is in flight, so a
 * concurrent begin from either entry point (the easyeda_pcb_command_group tool or an internal
 * grouped writer) sees it and refuses instead of racing to a second native begin. Returns
 * undefined when any group (open, dangling or reserved) is already tracked. The caller
 * replaces the reservation with recordBegin/markDangling, or releases it when nothing was
 * sent.
 */
export function reserveGroup(
  pcbUuid: string,
  name: string,
  owner: TrackedCommandGroup['owner'],
): GroupReservation | undefined {
  if (groups.has(pcbUuid)) return undefined;
  const reservation: TrackedCommandGroup = {
    pcbUuid,
    name,
    owner,
    state: 'open',
    openedAt: Date.now(),
  };
  groups.set(pcbUuid, reservation);
  return {
    release: () => {
      if (groups.get(pcbUuid) === reservation) groups.delete(pcbUuid);
    },
  };
}

/** An open tracked group without a native id is a begin still in flight. */
export function isBeginInFlight(group: TrackedCommandGroup | undefined): boolean {
  return group?.state === 'open' && group.groupId === undefined;
}

function busyError(groupId?: string): PcbCommandGroupError {
  return new PcbCommandGroupError(
    'COMMAND_GROUP_BUSY',
    'Another PCB write or command-group begin is running on this PCB; retry after it finishes.',
    {
      mechanism: 'command-group',
      ...(groupId !== undefined ? { groupId } : {}),
      writeOutcome: 'not_attempted',
      rollback: 'not_needed',
    },
  );
}

/**
 * Reserve the PCB synchronously (before the first await) as an internal open group, then
 * begin. beginGroup replaces the reservation (recordBegin/markDangling); a refusal or a
 * missing begin API releases it.
 */
async function beginReserved(
  ctx: ToolContext,
  name: string,
  opts: PcbCommandGroupOptions,
): Promise<BeginResult> {
  const reservation = reserveGroup(opts.pcbUuid, name, 'internal');
  if (!reservation) throw busyError();
  try {
    const begin = await beginGroup(ctx, name, opts);
    if (begin.mechanism === 'none') reservation.release();
    return begin;
  } catch (err) {
    reservation.release();
    throw err;
  }
}

function beginStateUnknown(
  name: string,
  opts: PcbCommandGroupOptions,
  reason: string,
  cause: unknown,
): PcbCommandGroupError {
  markDangling(opts.pcbUuid, reason, { name, owner: 'internal' });
  return new PcbCommandGroupError(
    'COMMAND_GROUP_STATE_UNKNOWN',
    `${reason} A native command group may be open without a known id. ${DANGLING_GROUP_HINT}`,
    {
      mechanism: 'command-group',
      writeOutcome: 'not_attempted',
      rollback: 'not_needed',
      dangling: true,
      cause,
    },
  );
}

type CloseOutcome = 'ok' | 'false' | 'timeout' | 'error';

async function closeGroup(
  ctx: ToolContext,
  path: string,
  groupId: string,
  opts: PcbCommandGroupOptions,
): Promise<{ outcome: CloseOutcome; error?: unknown }> {
  try {
    const reply = await callNative(ctx, path, [groupId], nativeOptions(opts));
    return { outcome: reply === true ? 'ok' : 'false' };
  } catch (err) {
    return { outcome: isBridgeTimeout(err) ? 'timeout' : 'error', error: err };
  }
}

async function rollbackInternal(
  ctx: ToolContext,
  groupId: string,
  opts: PcbCommandGroupOptions,
): Promise<{ status: RollbackStatus; detail: string }> {
  const closed = await closeGroup(ctx, PCB_COMMAND_GROUP_PATHS.rollback, groupId, opts);
  if (closed.outcome === 'ok') {
    recordClosed(opts.pcbUuid, groupId);
    return { status: 'compensated', detail: 'rollbackCommandGroup returned true' };
  }
  const detail =
    closed.outcome === 'false'
      ? 'rollbackCommandGroup returned false'
      : `rollbackCommandGroup ${closed.outcome}: ${errorText(closed.error)}`;
  markDangling(opts.pcbUuid, detail);
  return { status: 'failed', detail };
}

function makeHandle(begin: { mechanism: CommandGroupMechanism; groupId?: string }) {
  let rollbackReason: string | undefined;
  const handle: PcbCommandGroupHandle = {
    mechanism: begin.mechanism,
    ...(begin.groupId !== undefined ? { groupId: begin.groupId } : {}),
    requestRollback(reason) {
      if (begin.mechanism !== 'command-group') return false;
      rollbackReason = reason;
      return true;
    },
  };
  return { handle, rollbackReason: () => rollbackReason };
}

/** Run fn inside an already open (server-tracked, user-owned) group: never begin/commit. */
async function runInExternalGroup<T>(
  pcbUuid: string,
  group: TrackedCommandGroup,
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const { handle } = makeHandle({ mechanism: 'external-group', groupId: group.groupId });
  try {
    const result = await fn(handle);
    return { result, mechanism: 'external-group', rollback: 'not_needed', groupId: group.groupId };
  } catch (err) {
    if (isBridgeTimeout(err))
      markDangling(pcbUuid, `timeout inside external group: ${errorText(err)}`);
    throw err;
  }
}

async function runUngrouped<T>(
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const { handle } = makeHandle({ mechanism: 'none' });
  return { result: await fn(handle), mechanism: 'none', rollback: 'not_needed' };
}

function isPreNativeRefusal(err: unknown): boolean {
  const code = bridgeErrorCode(err);
  return isBridgeNotSent(err) || (code !== undefined && PRE_NATIVE_REFUSALS.has(code));
}

/**
 * A guard refusal / not-sent error inside the group means focus moved or the bridge is gone:
 * a rollback request would be refused the same way, so leave the group open and dangling.
 */
function danglingAfterRefusal(
  groupId: string,
  opts: PcbCommandGroupOptions,
  err: unknown,
): PcbCommandGroupError {
  const reason = 'focus changed or request not sent; group still open';
  markDangling(opts.pcbUuid, reason);
  return new PcbCommandGroupError(
    'COMMAND_GROUP_DANGLING',
    `${errorText(err)} (${reason}; rollback not attempted for command group ${groupId}). ${DANGLING_GROUP_HINT}`,
    {
      mechanism: 'command-group',
      groupId,
      writeOutcome: 'unknown',
      rollback: 'not_needed',
      dangling: true,
      cause: err,
    },
  );
}

async function failInsideGroup(
  ctx: ToolContext,
  groupId: string,
  opts: PcbCommandGroupOptions,
  err: unknown,
): Promise<never> {
  if (isPreNativeRefusal(err)) throw danglingAfterRefusal(groupId, opts, err);
  if (isBridgeTimeout(err)) {
    markDangling(opts.pcbUuid, `timeout inside command group: ${errorText(err)}`);
    throw new PcbCommandGroupError(
      'COMMAND_GROUP_DANGLING',
      `A native call timed out inside command group ${groupId}; outcome unknown. ${DANGLING_GROUP_HINT}`,
      {
        mechanism: 'command-group',
        groupId,
        writeOutcome: 'unknown',
        rollback: 'not_needed',
        dangling: true,
        cause: err,
      },
    );
  }
  const rolled = await rollbackInternal(ctx, groupId, opts);
  const ok = rolled.status === 'compensated';
  throw new PcbCommandGroupError(
    ok ? 'COMMAND_GROUP_ROLLED_BACK' : 'COMMAND_GROUP_ROLLBACK_FAILED',
    `${errorText(err)} (${rolled.detail}).${ok ? ' Read back to confirm.' : ` ${DANGLING_GROUP_HINT}`}`,
    {
      mechanism: 'command-group',
      groupId,
      writeOutcome: 'unknown',
      rollback: rolled.status,
      dangling: !ok,
      cause: err,
    },
  );
}

async function finishGroup<T>(
  ctx: ToolContext,
  groupId: string,
  opts: PcbCommandGroupOptions,
  result: T,
  rollbackReason: string | undefined,
): Promise<PcbCommandGroupRun<T>> {
  if (rollbackReason !== undefined) {
    const rolled = await rollbackInternal(ctx, groupId, opts);
    return { result, mechanism: 'command-group', rollback: rolled.status, groupId, rollbackReason };
  }
  const committed = await closeGroup(ctx, PCB_COMMAND_GROUP_PATHS.commit, groupId, opts);
  if (committed.outcome === 'ok') {
    recordClosed(opts.pcbUuid, groupId);
    return { result, mechanism: 'command-group', rollback: 'not_needed', groupId };
  }
  const detail =
    committed.outcome === 'false'
      ? 'commitCommandGroup returned false'
      : `commitCommandGroup ${committed.outcome}: ${errorText(committed.error)}`;
  markDangling(opts.pcbUuid, detail);
  throw new PcbCommandGroupError(
    'COMMAND_GROUP_COMMIT_FAILED',
    `${detail}; the writes ran but command group ${groupId} may still be open. ${DANGLING_GROUP_HINT}`,
    {
      mechanism: 'command-group',
      groupId,
      writeOutcome: 'unknown',
      rollback: 'not_needed',
      dangling: true,
      cause: committed.error,
    },
  );
}

/**
 * Run a multi-step PCB write inside one native command group.
 * - A server-tracked open group for this PCB → 'external-group' (no begin/commit).
 * - A dangling group → refused (COMMAND_GROUP_DANGLING, nothing attempted).
 * - beginCommandGroup missing (METHOD_NOT_FOUND / UNSUPPORTED_RUNTIME) → 'none'; caller compensates.
 * - fn throws → rollbackCommandGroup (native false → COMMAND_GROUP_ROLLBACK_FAILED);
 *   fn timeout → group left open and dangling, never rolled back.
 * - handle.requestRollback(reason) → rollback instead of commit; returns rollback status.
 */
export async function runInPcbCommandGroup<T>(
  ctx: ToolContext,
  name: string,
  opts: PcbCommandGroupOptions,
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const tracked = groups.get(opts.pcbUuid);
  if (tracked?.state === 'dangling') {
    throw new PcbCommandGroupError(
      'COMMAND_GROUP_DANGLING',
      `A command group on this PCB is in an unknown state (${tracked.danglingReason ?? 'dangling'}). ${DANGLING_GROUP_HINT}`,
      {
        mechanism: 'command-group',
        groupId: tracked.groupId,
        writeOutcome: 'not_attempted',
        rollback: 'not_needed',
        dangling: true,
      },
    );
  }
  if (tracked?.owner === 'internal' || isBeginInFlight(tracked)) throw busyError(tracked?.groupId);
  if (tracked) return runInExternalGroup(opts.pcbUuid, tracked, fn);
  const begin = await beginReserved(ctx, name, opts);
  if (begin.mechanism === 'none') return runUngrouped(fn);
  const { handle, rollbackReason } = makeHandle(begin);
  let result: T;
  try {
    result = await fn(handle);
  } catch (err) {
    return failInsideGroup(ctx, begin.groupId, opts, err);
  }
  return finishGroup(ctx, begin.groupId, opts, result, rollbackReason());
}
