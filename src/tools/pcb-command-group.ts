import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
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
 * commitCommandGroup / rollbackCommandGroup, EDA v4.1.93+, beta). Keyed by the bridge/session
 * scope (see runInCommandGroupScope) plus the PCB document UUID. Only round-2 multi-step PCB writers use runInPcbCommandGroup; the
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
  /**
   * 'external' = opened by the easyeda_pcb_command_group tool; 'internal' = by a writer;
   * 'ungrouped-write' = a dangling marker (no native group) left by an ungrouped write whose
   * outcome is unknown: it may still land, so no begin may open a group to absorb it.
   */
  owner: 'external' | 'internal' | 'ungrouped-write';
  state: 'open' | 'dangling';
  openedAt: number;
  danglingReason?: string;
  /** Set while a commit/rollback of this group is awaiting its native reply. */
  closing?: 'commit' | 'rollback';
}

/**
 * Records keyed by scopedKey(pcbUuid): the bridge/session scope of the current tool call plus
 * the PCB UUID, so independent remote sessions never see, join, close or forget each other's
 * groups (review R4 #9). Local single-session mode uses one fixed scope.
 */
const groups = new Map<string, TrackedCommandGroup>();
/** Active external-group writers per scoped key + native group id (one generation). */
const activeWriters = new Map<string, number>();
/**
 * PCB writers admitted while no group was tracked, per scoped key. While any is in flight a
 * begin (either entry point) is refused, so a new native group can never absorb a write that
 * is still outstanding and ungrouped (review R5 #5).
 */
const ungroupedWriters = new Map<string, number>();

const LOCAL_SCOPE = 'local';
const scopeStorage = new AsyncLocalStorage<string>();

/**
 * Run fn (a tool handler) with command-group state namespaced to one bridge/session identity.
 * The registry calls this for every remote-relay invocation with the resolved session id; a
 * call outside any scope (local bridge, tests) uses the single local scope.
 */
export function runInCommandGroupScope<T>(scope: string | undefined, fn: () => T): T {
  return scope === undefined ? fn() : scopeStorage.run(scope, fn);
}

/** Scope for a remote-relay call: the resolved relay session, or a private unresolved scope. */
export function remoteCommandGroupScope(sessionId: string | undefined): string {
  return sessionId ? `remote-session:${sessionId}` : `remote-unresolved:${randomUUID()}`;
}

function scopedKey(pcbUuid: string): string {
  return `${scopeStorage.getStore() ?? LOCAL_SCOPE}\u0000${pcbUuid}`;
}

function writerKey(pcbUuid: string, groupId: string): string {
  return `${scopedKey(pcbUuid)}\u0000${groupId}`;
}

/** Writers currently running inside this generation (native id) of the tracked group. */
export function activeWriterCount(pcbUuid: string, groupId: string | undefined): number {
  return groupId === undefined ? 0 : (activeWriters.get(writerKey(pcbUuid, groupId)) ?? 0);
}

/** Ungrouped PCB writers (admitted with no tracked group) still in flight on this PCB. */
export function ungroupedWriterCount(pcbUuid: string): number {
  return ungroupedWriters.get(scopedKey(pcbUuid)) ?? 0;
}

export interface WriterReservation {
  /** Idempotent; call in `finally`. */
  release(): void;
}

function countedReservation(counts: Map<string, number>, key: string): WriterReservation {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const left = (counts.get(key) ?? 1) - 1;
      if (left > 0) counts.set(key, left);
      else counts.delete(key);
    },
  };
}

/**
 * Atomically (no await) register a writer joining external group groupId. While any writer of
 * a generation is active, that group cannot be committed, rolled back or forgotten, so a later
 * generation can never open underneath the writer (review R4 #6). Release in `finally`.
 */
export function reserveExternalWriter(pcbUuid: string, groupId: string): WriterReservation {
  return countedReservation(activeWriters, writerKey(pcbUuid, groupId));
}

/** Atomically register a writer dispatching with no group tracked (see ungroupedWriters). */
function reserveUngroupedWriter(pcbUuid: string): WriterReservation {
  return countedReservation(ungroupedWriters, scopedKey(pcbUuid));
}

export function getOpenGroup(pcbUuid: string): TrackedCommandGroup | undefined {
  const group = groups.get(scopedKey(pcbUuid));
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
  groups.set(scopedKey(pcbUuid), group);
  return { ...group };
}

/**
 * Forget the tracked group. With groupId, only if it matches. Never while a writer of that
 * generation is active. Returns whether one was removed.
 */
export function recordClosed(pcbUuid: string, groupId?: string): boolean {
  const key = scopedKey(pcbUuid);
  const group = groups.get(key);
  if (!group || (groupId !== undefined && group.groupId !== groupId)) return false;
  if (activeWriterCount(pcbUuid, group.groupId) > 0) return false;
  groups.delete(key);
  return true;
}

/** Mark the group (or an unknown-id group) dangling: state must be inspected by the user. */
export function markDangling(
  pcbUuid: string,
  reason: string,
  unknownGroup?: { name: string; owner: TrackedCommandGroup['owner'] },
): TrackedCommandGroup {
  const key = scopedKey(pcbUuid);
  const existing = groups.get(key);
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
  groups.set(key, group);
  return { ...group };
}

/**
 * Mark the tracked group dangling only while it is still the group with this native id;
 * a later group on the same PCB is never touched by a stale completion.
 */
export function markDanglingIfCurrent(pcbUuid: string, groupId: string, reason: string): boolean {
  const key = scopedKey(pcbUuid);
  const group = groups.get(key);
  if (group?.groupId !== groupId) return false;
  const { closing: _closing, ...rest } = group;
  groups.set(key, { ...rest, state: 'dangling', danglingReason: reason });
  return true;
}

export interface CloseReservation {
  /** The native close returned true: forget the group, only if this reservation still holds. */
  closed(): boolean;
  /** The close failed or its outcome is unknown: mark dangling, only if still held. */
  dangling(reason: string): boolean;
  /** Nothing was sent: restore the previous record, only if still held. */
  release(): void;
}

/**
 * Atomically (no await) reserve a commit/rollback of groupId. While held, the record carries
 * `closing`; joins, forgets, begins and other closes on this PCB are refused. Every completion
 * transition is conditional on this reservation (record identity) and so on the original group
 * id. Returns undefined when a begin, another close or a history operation is in flight, when a
 * different open group is tracked, while a writer that joined this group is still running,
 * while any ungrouped PCB writer is outstanding (its unknown outcome must be able to leave a
 * marker that no close completion can erase; review R6 #5), or when the record is an
 * ungrouped-write marker (no native group to close).
 * With no record, a placeholder is tracked for the duration of the close.
 */
/** Whether a close must be refused now (see reserveClose). */
function closeRefused(
  key: string,
  existing: TrackedCommandGroup | undefined,
  groupId: string,
): boolean {
  if ((ungroupedWriters.get(key) ?? 0) > 0 || existing?.owner === 'ungrouped-write') return true;
  if (existing?.closing || isBeginInFlight(existing)) return true;
  return existing?.state === 'open' && existing.groupId !== groupId;
}

export function reserveClose(
  pcbUuid: string,
  action: 'commit' | 'rollback',
  groupId: string,
  fallback: { name: string; owner: TrackedCommandGroup['owner'] },
): CloseReservation | undefined {
  const key = scopedKey(pcbUuid);
  const existing = groups.get(key);
  if (closeRefused(key, existing, groupId)) return undefined;
  if (activeWriterCount(pcbUuid, existing?.groupId ?? groupId) > 0) return undefined;
  const record: TrackedCommandGroup = existing
    ? { ...existing, groupId: existing.groupId ?? groupId, closing: action }
    : { pcbUuid, groupId, ...fallback, state: 'open', openedAt: Date.now(), closing: action };
  groups.set(key, record);
  const held = () => groups.get(key) === record;
  return {
    closed() {
      if (!held()) return false;
      groups.delete(key);
      return true;
    },
    dangling(reason) {
      if (!held()) return false;
      const { closing: _closing, ...rest } = record;
      groups.set(key, { ...rest, state: 'dangling', danglingReason: reason });
      return true;
    },
    release() {
      if (!held()) return;
      if (existing) groups.set(key, existing);
      else groups.delete(key);
    },
  };
}

/** Test-only: clear all tracked groups. */
export function resetPcbCommandGroupsForTests(): void {
  groups.clear();
  activeWriters.clear();
  ungroupedWriters.clear();
}

export const UNGROUPED_DANGLING_HINT =
  'An ungrouped PCB write has an unknown outcome and may still land, so command-group begins and ' +
  'other PCB writes on this PCB are refused. Inspect the PCB, then clear the marker with ' +
  'easyeda_pcb_command_group action forget.';

/**
 * Record a dangling marker for an ungrouped write whose outcome is unknown. An existing
 * dangling record already blocks every begin and write and is kept. Any other record (which
 * admission should have made impossible) is replaced by a dangling copy: the replacement has a
 * new identity, so no reservation holder (close, begin, history) can release or clear it
 * afterwards. Always returns true: a marker is now tracked for this PCB.
 */
function markUngroupedDangling(pcbUuid: string, reason: string): boolean {
  const key = scopedKey(pcbUuid);
  const existing = groups.get(key);
  if (existing?.state === 'dangling') return true;
  if (existing) {
    const { closing: _closing, ...rest } = existing;
    groups.set(key, { ...rest, state: 'dangling', danglingReason: reason });
    return true;
  }
  groups.set(key, {
    pcbUuid,
    name: 'ungrouped PCB write',
    owner: 'ungrouped-write',
    state: 'dangling',
    openedAt: Date.now(),
    danglingReason: reason,
  });
  return true;
}

export interface HistoryReservation {
  /** The history call was not sent or returned true: drop the reservation, if still held. */
  release(): void;
  /** The outcome is unknown: leave an ungrouped-write dangling marker, if still held. */
  dangling(reason: string): boolean;
}

/**
 * Atomically (no await) reserve an undo/redo of the last command group (history operation).
 * Refused (undefined) while any record is tracked or any ungrouped PCB writer is outstanding.
 * While held, an open ungrouped-write record without a native id is tracked, so every begin,
 * close, forget, join and PCB write on this PCB is refused until the history call settles.
 */
export function reserveHistory(pcbUuid: string, action: string): HistoryReservation | undefined {
  const key = scopedKey(pcbUuid);
  if (groups.has(key) || (ungroupedWriters.get(key) ?? 0) > 0) return undefined;
  const record: TrackedCommandGroup = {
    pcbUuid,
    name: `${action} in flight`,
    owner: 'ungrouped-write',
    state: 'open',
    openedAt: Date.now(),
  };
  groups.set(key, record);
  const held = () => groups.get(key) === record;
  return {
    release() {
      if (held()) groups.delete(key);
    },
    dangling(reason) {
      if (!held()) return false;
      groups.set(key, {
        ...record,
        name: `${action} (outcome unknown)`,
        state: 'dangling',
        danglingReason: reason,
      });
      return true;
    },
  };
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
  /**
   * fn's returned outcome is ambiguous (e.g. writeOutcome 'unknown': a write may have landed).
   * Settled before the reservation is released, whatever the mechanism: an internal group is
   * neither committed nor rolled back but left open and dangling (takes precedence over
   * requestRollback), a joined external group is marked dangling, and an ungrouped run leaves
   * an ungrouped-write dangling marker. The run reports it in `ambiguous`.
   */
  markAmbiguous(reason: string): void;
}

export interface PcbCommandGroupRun<T> {
  result: T;
  mechanism: CommandGroupMechanism;
  /** 'compensated' only after a requested native rollback returned true. */
  rollback: RollbackStatus;
  groupId?: string;
  rollbackReason?: string;
  /** Present when fn called handle.markAmbiguous; dangling = a dangling record is now tracked. */
  ambiguous?: { reason: string; dangling: boolean };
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
type ReservedBegin =
  | { mechanism: 'none'; writer: WriterReservation }
  | { mechanism: 'command-group'; groupId: string };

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
  /** Replace the reservation with a dangling record (optionally with the native group id),
   * unless something already replaced it. */
  dangling(reason: string, groupId?: string): boolean;
}

/**
 * Atomically (no await) reserve the PCB as an open group whose begin is in flight, so a
 * concurrent begin from either entry point (the easyeda_pcb_command_group tool or an internal
 * grouped writer) sees it and refuses instead of racing to a second native begin. Returns
 * undefined when any group (open, dangling or reserved) is already tracked, or while an
 * ungrouped PCB writer is in flight (a new group would absorb its write). The caller
 * replaces the reservation with recordBegin/markDangling, or releases it when nothing was
 * sent.
 */
export function reserveGroup(
  pcbUuid: string,
  name: string,
  owner: TrackedCommandGroup['owner'],
): GroupReservation | undefined {
  const key = scopedKey(pcbUuid);
  if (groups.has(key) || (ungroupedWriters.get(key) ?? 0) > 0) return undefined;
  const reservation: TrackedCommandGroup = {
    pcbUuid,
    name,
    owner,
    state: 'open',
    openedAt: Date.now(),
  };
  groups.set(key, reservation);
  const held = () => groups.get(key) === reservation;
  return {
    release: () => {
      if (held()) groups.delete(key);
    },
    dangling: (reason, groupId) => {
      if (!held()) return false;
      groups.set(key, {
        ...reservation,
        ...(groupId !== undefined ? { groupId } : {}),
        state: 'dangling',
        danglingReason: reason,
      });
      return true;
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
 * begin. beginGroup replaces the reservation (recordBegin/markDangling); a refusal releases
 * it. A missing begin API swaps it, in the same tick, for an ungrouped-writer reservation.
 */
async function beginReserved(
  ctx: ToolContext,
  name: string,
  opts: PcbCommandGroupOptions,
): Promise<ReservedBegin> {
  const reservation = reserveGroup(opts.pcbUuid, name, 'internal');
  if (!reservation) throw busyError();
  try {
    const begin = await beginGroup(ctx, name, opts);
    if (begin.mechanism === 'command-group') return begin;
    const writer = reserveUngroupedWriter(opts.pcbUuid);
    reservation.release();
    return { mechanism: 'none', writer };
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

/** Native commit/rollback of an internal group under a closing reservation (see reserveClose). */
async function closeInternal(
  ctx: ToolContext,
  action: 'commit' | 'rollback',
  groupId: string,
  opts: PcbCommandGroupOptions,
): Promise<{ outcome: CloseOutcome; error?: unknown; detail: string }> {
  const reservation = reserveClose(opts.pcbUuid, action, groupId, {
    name: 'internal',
    owner: 'internal',
  });
  const closed = await closeGroup(ctx, PCB_COMMAND_GROUP_PATHS[action], groupId, opts);
  const name = `${action}CommandGroup`;
  if (closed.outcome === 'ok') {
    reservation?.closed();
    return { ...closed, detail: `${name} returned true` };
  }
  const detail =
    closed.outcome === 'false'
      ? `${name} returned false`
      : `${name} ${closed.outcome}: ${errorText(closed.error)}`;
  if (reservation) reservation.dangling(detail);
  else markDanglingIfCurrent(opts.pcbUuid, groupId, detail);
  return { ...closed, detail };
}

async function rollbackInternal(
  ctx: ToolContext,
  groupId: string,
  opts: PcbCommandGroupOptions,
): Promise<{ status: RollbackStatus; detail: string }> {
  const closed = await closeInternal(ctx, 'rollback', groupId, opts);
  return { status: closed.outcome === 'ok' ? 'compensated' : 'failed', detail: closed.detail };
}

function makeHandle(begin: { mechanism: CommandGroupMechanism; groupId?: string }) {
  let rollbackReason: string | undefined;
  let ambiguousReason: string | undefined;
  const handle: PcbCommandGroupHandle = {
    mechanism: begin.mechanism,
    ...(begin.groupId !== undefined ? { groupId: begin.groupId } : {}),
    requestRollback(reason) {
      if (begin.mechanism !== 'command-group') return false;
      rollbackReason = reason;
      return true;
    },
    markAmbiguous(reason) {
      ambiguousReason ??= reason;
    },
  };
  return {
    handle,
    rollbackReason: () => rollbackReason,
    ambiguousReason: () => ambiguousReason,
  };
}

/** Settle an ambiguous returned outcome (see markAmbiguous); undefined when fn did not mark it. */
function settleReturned(
  reason: string | undefined,
  settle: (reason: string) => boolean,
): { ambiguous?: { reason: string; dangling: boolean } } {
  if (reason === undefined) return {};
  return { ambiguous: { reason, dangling: settle(reason) } };
}

/**
 * Run fn inside an already open (server-tracked, user-owned) group: never begin/commit. The
 * caller has checked the record synchronously; the writer reservation is taken before the
 * first await and held until fn settles, so the group cannot be closed underneath it.
 */
/**
 * Why a PCB writer may not dispatch against this tracked group state: a dangling group
 * (unknown content), an internal group (another writer's, which may roll back), a close or
 * begin in flight, or a record without a native id. undefined = admissible (no group, or an
 * established open user group the writer joins).
 */
function writerRefusal(tracked: TrackedCommandGroup | undefined): PcbCommandGroupError | undefined {
  if (!tracked) return undefined;
  if (tracked.state === 'dangling') {
    return new PcbCommandGroupError(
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
  if (tracked.owner === 'internal' || tracked.closing || tracked.groupId === undefined)
    return busyError(tracked.groupId);
  return undefined;
}

export interface PcbWriterAdmission {
  /** 'external-group': the write lands in the user's open group `groupId`. */
  readonly mechanism: 'external-group' | 'none';
  readonly groupId?: string;
  /**
   * The dispatched write's outcome is ambiguous (timeout, unknown verdict): mark exactly the
   * joined group generation dangling, or (ungrouped) record an 'ungrouped-write' dangling
   * marker so no begin can absorb the late write. Call before release.
   */
  settleAmbiguous(reason: string): boolean;
  /** Idempotent; call in `finally`. */
  release(): void;
}

/**
 * Shared writer admission for PCB writes that do not open their own group (runInPcbCommandGroup
 * cannot wrap them). Synchronous: call immediately before the native dispatch. Refuses
 * (throws PcbCommandGroupError, writeOutcome not_attempted) on a dangling, internal, closing or
 * in-flight group. Joins an established user group under a writer reservation of that exact
 * generation (so it cannot be closed underneath the write), or reserves an ungrouped writer
 * (so no begin can absorb the outstanding write). Release in `finally`, after settling.
 */
export function admitPcbWriter(pcbUuid: string): PcbWriterAdmission {
  const tracked = getOpenGroup(pcbUuid);
  const refusal = writerRefusal(tracked);
  if (refusal) throw refusal;
  const groupId = tracked?.groupId;
  if (groupId === undefined) {
    const writer = reserveUngroupedWriter(pcbUuid);
    return {
      mechanism: 'none',
      settleAmbiguous: (reason) => markUngroupedDangling(pcbUuid, reason),
      release: () => writer.release(),
    };
  }
  const writer = reserveExternalWriter(pcbUuid, groupId);
  return {
    mechanism: 'external-group',
    groupId,
    settleAmbiguous: (reason) => markDanglingIfCurrent(pcbUuid, groupId, reason),
    release: () => writer.release(),
  };
}

/**
 * admitPcbWriter around fn: a thrown error after admission is settled as ambiguous (unless it
 * provably never reached EasyEDA) before the reservation is released. fn settles ambiguous
 * returned verdicts itself through the admission.
 */
export async function withPcbWriterAdmission<T>(
  pcbUuid: string,
  fn: (admission: PcbWriterAdmission) => Promise<T>,
): Promise<T> {
  const admission = admitPcbWriter(pcbUuid);
  try {
    return await fn(admission);
  } catch (err) {
    if (!isPreNativeRefusal(err)) admission.settleAmbiguous(`PCB write failed: ${errorText(err)}`);
    throw err;
  } finally {
    admission.release();
  }
}

/**
 * admitPcbWriter for callers that return a structured refusal instead of throwing: the
 * admission, or the refusal text and code (nothing was sent). Call immediately before dispatch.
 */
export function tryAdmitPcbWriter(
  pcbUuid: string,
): PcbWriterAdmission | { refusal: string; code: string } {
  try {
    return admitPcbWriter(pcbUuid);
  } catch (err) {
    if (!isPcbCommandGroupError(err)) throw err;
    return { refusal: `${err.code}: ${err.message}`, code: err.code };
  }
}

/** The "COMMAND_GROUP_DANGLING: ..." line for a settled ambiguous admitted write. */
export function admissionDanglingError(admission: Pick<PcbWriterAdmission, 'mechanism'>): string {
  const hint = admission.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  return `COMMAND_GROUP_DANGLING: ${hint}`;
}

/**
 * Run an admitted write through its read-back while holding the admission. An ambiguous
 * verdict (ambiguous(out), e.g. writeOutcome 'unknown') or an error thrown after admission is
 * settled BEFORE the reservation is released; a recorded marker adds the dangling hint.
 */
export async function runAdmittedWrite<T extends { errors: string[] }>(
  admission: PcbWriterAdmission,
  what: string,
  ambiguous: (out: T) => boolean,
  write: () => Promise<T>,
): Promise<T> {
  try {
    const out = await write();
    if (!ambiguous(out) || !admission.settleAmbiguous(`${what} outcome unknown`)) return out;
    return { ...out, errors: [...out.errors, admissionDanglingError(admission)] };
  } catch (err) {
    if (!isPreNativeRefusal(err)) admission.settleAmbiguous(`${what} failed: ${errorText(err)}`);
    throw err;
  } finally {
    admission.release();
  }
}

/** writeOutcome 'unknown': the default ambiguity test for runAdmittedWrite. */
export function outcomeUnknown(out: { writeOutcome?: unknown }): boolean {
  return out.writeOutcome === 'unknown';
}

/**
 * Why an error thrown out of fn in a joined external group or an ungrouped run leaves the run
 * unsettled, or undefined. fn may already have dispatched a write, so any error settles as
 * ambiguous (dangling group / ungrouped-write marker) before the reservation is released,
 * unless the error itself proves nothing reached EasyEDA (bridge not sent or a pre-native guard
 * refusal) and fn marked nothing ambiguous (review R7 #12).
 */
function thrownSettlement(
  err: unknown,
  ambiguous: string | undefined,
): { kind: 'ambiguous' | 'timeout' | 'error'; detail: string } | undefined {
  if (ambiguous !== undefined) return { kind: 'ambiguous', detail: ambiguous };
  if (isBridgeTimeout(err)) return { kind: 'timeout', detail: errorText(err) };
  if (isPreNativeRefusal(err)) return undefined;
  return { kind: 'error', detail: errorText(err) };
}

const EXTERNAL_THROWN_REASON = {
  ambiguous: 'ambiguous write inside external group',
  timeout: 'timeout inside external group',
  error: 'error inside external group after a possibly dispatched write',
} as const;

const UNGROUPED_THROWN_REASON = {
  ambiguous: 'ungrouped PCB write outcome unknown',
  timeout: 'ungrouped PCB write timed out',
  error: 'ungrouped PCB write failed after possible dispatch',
} as const;

async function runInExternalGroup<T>(
  pcbUuid: string,
  groupId: string,
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const writer = reserveExternalWriter(pcbUuid, groupId);
  const { handle, ambiguousReason } = makeHandle({ mechanism: 'external-group', groupId });
  try {
    const result = await fn(handle);
    const settled = settleReturned(ambiguousReason(), (reason) =>
      markDanglingIfCurrent(pcbUuid, groupId, `ambiguous write inside external group: ${reason}`),
    );
    return { result, mechanism: 'external-group', rollback: 'not_needed', groupId, ...settled };
  } catch (err) {
    // Settled before release (see thrownSettlement): an ambiguous mark, a timeout, or any
    // error that does not prove the write never reached EasyEDA.
    const settle = thrownSettlement(err, ambiguousReason());
    if (settle) {
      const reason = `${EXTERNAL_THROWN_REASON[settle.kind]}: ${settle.detail}`;
      markDanglingIfCurrent(pcbUuid, groupId, reason);
    }
    throw err;
  } finally {
    writer.release();
  }
}

/** No group API: fn runs under the ungrouped-writer reservation taken in beginReserved. */
async function runUngrouped<T>(
  pcbUuid: string,
  writer: WriterReservation,
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const { handle, ambiguousReason } = makeHandle({ mechanism: 'none' });
  try {
    const result = await fn(handle);
    const settled = settleReturned(ambiguousReason(), (reason) =>
      markUngroupedDangling(pcbUuid, `ungrouped PCB write outcome unknown: ${reason}`),
    );
    return { result, mechanism: 'none', rollback: 'not_needed', ...settled };
  } catch (err) {
    // Same rule as runInExternalGroup: settled before the reservation is released.
    const settle = thrownSettlement(err, ambiguousReason());
    if (settle)
      markUngroupedDangling(pcbUuid, `${UNGROUPED_THROWN_REASON[settle.kind]}: ${settle.detail}`);
    throw err;
  } finally {
    writer.release();
  }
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
  markDanglingIfCurrent(opts.pcbUuid, groupId, reason);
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
    markDanglingIfCurrent(opts.pcbUuid, groupId, `timeout inside command group: ${errorText(err)}`);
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
  settle: { rollbackReason?: string; ambiguousReason?: string },
): Promise<PcbCommandGroupRun<T>> {
  const { rollbackReason, ambiguousReason } = settle;
  if (ambiguousReason !== undefined) {
    // Never commit (that would seal an unresolved partial write) and never roll back: the
    // group's content is unknown, and a native rollback reverts whatever EasyEDA recorded since
    // begin, which this run cannot attribute. Leave it open and dangling for the user.
    const dangling = markDanglingIfCurrent(
      opts.pcbUuid,
      groupId,
      `ambiguous write inside command group: ${ambiguousReason}`,
    );
    return {
      result,
      mechanism: 'command-group',
      rollback: 'not_needed',
      groupId,
      ambiguous: { reason: ambiguousReason, dangling },
    };
  }
  if (rollbackReason !== undefined) {
    const rolled = await rollbackInternal(ctx, groupId, opts);
    return { result, mechanism: 'command-group', rollback: rolled.status, groupId, rollbackReason };
  }
  const committed = await closeInternal(ctx, 'commit', groupId, opts);
  if (committed.outcome === 'ok') {
    return { result, mechanism: 'command-group', rollback: 'not_needed', groupId };
  }
  const detail = committed.detail;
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
 * - fn throws in a joined external group or an ungrouped run → that group is marked dangling
 *   (or an ungrouped-write marker is left) before release, unless the error proves nothing was
 *   dispatched (isBridgeNotSent / pre-native guard refusal). Callers that can still read
 *   should settle possibly dispatched errors inside fn instead (see L1_pcb_edit).
 * - handle.requestRollback(reason) → rollback instead of commit; returns rollback status.
 * - handle.markAmbiguous(reason) → no commit, no rollback: the group (internal or external) is
 *   left dangling, or an ungrouped run leaves an ungrouped-write marker; see `ambiguous`.
 */
export async function runInPcbCommandGroup<T>(
  ctx: ToolContext,
  name: string,
  opts: PcbCommandGroupOptions,
  fn: (handle: PcbCommandGroupHandle) => Promise<T>,
): Promise<PcbCommandGroupRun<T>> {
  const tracked = getOpenGroup(opts.pcbUuid);
  const refusal = writerRefusal(tracked);
  if (refusal) throw refusal;
  if (tracked?.groupId !== undefined) return runInExternalGroup(opts.pcbUuid, tracked.groupId, fn);
  const begin = await beginReserved(ctx, name, opts);
  if (begin.mechanism === 'none') return runUngrouped(opts.pcbUuid, begin.writer, fn);
  const { handle, rollbackReason, ambiguousReason } = makeHandle(begin);
  let result: T;
  try {
    result = await fn(handle);
  } catch (err) {
    return failInsideGroup(ctx, begin.groupId, opts, err);
  }
  const rollback = rollbackReason();
  const ambiguous = ambiguousReason();
  return finishGroup(ctx, begin.groupId, opts, result, {
    ...(rollback !== undefined ? { rollbackReason: rollback } : {}),
    ...(ambiguous !== undefined ? { ambiguousReason: ambiguous } : {}),
  });
}
