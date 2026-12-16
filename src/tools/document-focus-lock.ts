import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per bridge-session readers/writer lock over EasyEDA editor focus.
 *
 * A call that temporarily switches the focused tab (targetDocumentUuid,
 * easyeda_read_across_documents) holds it exclusively; every other document-scoped call
 * holds it shared, so an untargeted call never runs while focus is parked on another tab.
 * Waiters are served in FIFO order (a queued writer blocks later readers), each with a
 * bounded wait. A call nested inside a holder (same async context, same scope) reuses the
 * held lock instead of deadlocking on itself.
 *
 * Focus epoch: when a targeted switch cannot restore AND confirm the previous focus (restore
 * failed, or was suppressed after a timeout), the scope is marked unconfirmed and its epoch
 * advances. A shared (implicit-target) call then refuses with FOCUS_RESTORE_FAILED while the
 * scope is unconfirmed, or when it was queued under an older epoch, instead of running on
 * whichever document happens to be focused. Calls with an explicit target (targeted calls,
 * exclusive focus-changing tools, and expectedPcbUuid / expectedSchematicPageUuid calls for
 * every bridge request the guard pins) still run, and a call that confirms focus clears the
 * state (advancing the epoch again).
 */

export type FocusLockMode = 'shared' | 'exclusive';

export class DocumentFocusBusyError extends Error {
  readonly code: 'DOCUMENT_FOCUS_BUSY' | 'FOCUS_RESTORE_FAILED' = 'DOCUMENT_FOCUS_BUSY';

  constructor(
    readonly mode: FocusLockMode,
    readonly timeoutMs: number,
    reason = 'timed out',
  ) {
    super(
      `DOCUMENT_FOCUS_BUSY: could not acquire the ${mode} document-focus lock (${reason} after ${timeoutMs} ms); another call is switching or using EasyEDA document focus. Nothing was attempted; retry later.`,
    );
    this.name = 'DocumentFocusBusyError';
  }
}

export function isDocumentFocusBusyError(err: unknown): err is DocumentFocusBusyError {
  return err instanceof DocumentFocusBusyError;
}

/** Implicit-target call refused because editor focus is unconfirmed: nothing was attempted. */
export class DocumentFocusUnconfirmedError extends DocumentFocusBusyError {
  override readonly code = 'FOCUS_RESTORE_FAILED';

  constructor(
    mode: FocusLockMode,
    readonly reason: string,
  ) {
    super(mode, 0, reason);
    this.message = `FOCUS_RESTORE_FAILED: ${reason} This call has no explicit target document, so it was refused instead of running on whichever document is focused. Nothing was attempted; pass targetDocumentUuid (or expectedPcbUuid / expectedSchematicPageUuid) to confirm focus, then retry.`;
    this.name = 'DocumentFocusUnconfirmedError';
  }
}

interface Waiter {
  mode: FocusLockMode;
  grant: () => void;
}

class FocusLock {
  readers = 0;
  writer = false;
  readonly queue: Waiter[] = [];

  idle(): boolean {
    return this.readers === 0 && !this.writer && this.queue.length === 0;
  }

  drain(): void {
    for (let head = this.queue.at(0); head !== undefined; head = this.queue.at(0)) {
      if (head.mode === 'exclusive') {
        if (this.readers > 0 || this.writer) return;
        this.writer = true;
      } else {
        if (this.writer) return;
        this.readers += 1;
      }
      this.queue.shift();
      head.grant();
    }
  }

  release(mode: FocusLockMode): void {
    if (mode === 'exclusive') this.writer = false;
    else this.readers -= 1;
    this.drain();
  }
}

const locks = new Map<string, FocusLock>();

interface FocusState {
  epoch: number;
  /** Why focus is unconfirmed; undefined once a call confirmed it again. */
  unconfirmed?: string;
}

/** Per-scope focus epoch; kept while unconfirmed even when the lock itself is idle. */
const focusStates = new Map<string, FocusState>();

interface Hold {
  scope: string;
  mode: FocusLockMode;
  /** Focus epoch of the scope when this call asked for the lock. */
  epoch: number;
}

const held = new AsyncLocalStorage<Hold>();

function focusEpoch(scope: string): number {
  return focusStates.get(scope)?.epoch ?? 0;
}

function dropIdleState(scope: string): void {
  if (locks.has(scope)) return;
  if (focusStates.get(scope)?.unconfirmed === undefined) focusStates.delete(scope);
}

let lockTimeoutMs = 60_000;

/** Bounded wait for the lock; tests shorten it. Returns the previous value. */
export function setDocumentFocusLockTimeoutMs(timeoutMs: number): number {
  const previous = lockTimeoutMs;
  lockTimeoutMs = timeoutMs;
  return previous;
}

function lockFor(scope: string): FocusLock {
  let lock = locks.get(scope);
  if (!lock) {
    lock = new FocusLock();
    locks.set(scope, lock);
  }
  return lock;
}

function acquire(scope: string, mode: FocusLockMode): Promise<() => void> {
  const lock = lockFor(scope);
  return new Promise((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lock.release(mode);
      if (lock.idle()) locks.delete(scope);
      dropIdleState(scope);
    };
    const timeoutMs = lockTimeoutMs;
    const waiter: Waiter = {
      mode,
      grant: () => {
        clearTimeout(timer);
        resolve(release);
      },
    };
    const timer = setTimeout(() => {
      const index = lock.queue.indexOf(waiter);
      if (index < 0) return;
      lock.queue.splice(index, 1);
      lock.drain();
      if (lock.idle()) locks.delete(scope);
      reject(new DocumentFocusBusyError(mode, timeoutMs));
    }, timeoutMs);
    lock.queue.push(waiter);
    lock.drain();
  });
}

/**
 * Run fn holding the focus lock of `scope` in `mode`. Nested calls in the same async
 * context reuse a held lock; an exclusive request nested in a shared hold is refused
 * (upgrading would deadlock).
 */
export async function withDocumentFocusLock<T>(
  scope: string,
  mode: FocusLockMode,
  fn: () => Promise<T>,
): Promise<T> {
  const current = held.getStore();
  if (current?.scope === scope) {
    if (mode === 'exclusive' && current.mode === 'shared') {
      throw new DocumentFocusBusyError(mode, 0, 'cannot switch focus inside a shared hold');
    }
    return fn();
  }
  const epoch = focusEpoch(scope);
  const release = await acquire(scope, mode);
  try {
    return await held.run({ scope, mode, epoch }, fn);
  } finally {
    release();
  }
}

/** True while the current async context holds the exclusive lock of `scope`. */
export function holdsExclusiveDocumentFocus(scope: string): boolean {
  const current = held.getStore();
  return current?.scope === scope && current.mode === 'exclusive';
}

/**
 * Mark the held scope's focus as unconfirmed: a temporary switch could not restore and confirm
 * the previous focus. Later implicit-target calls refuse until a call confirms focus.
 */
export function markDocumentFocusUnconfirmed(reason: string): void {
  const hold = held.getStore();
  if (hold === undefined) return;
  const state = focusStates.get(hold.scope) ?? { epoch: 0 };
  state.epoch += 1;
  state.unconfirmed = reason;
  focusStates.set(hold.scope, state);
}

/** A call explicitly confirmed the focused document: clear an unconfirmed state. */
export function confirmDocumentFocus(): void {
  const hold = held.getStore();
  const state = hold === undefined ? undefined : focusStates.get(hold.scope);
  if (hold === undefined || state?.unconfirmed === undefined) return;
  state.unconfirmed = undefined;
  state.epoch += 1;
  hold.epoch = state.epoch;
}

/** Why the held scope's focus is unconfirmed, if it is. */
export function documentFocusUnconfirmedReason(): string | undefined {
  const hold = held.getStore();
  return hold === undefined ? undefined : focusStates.get(hold.scope)?.unconfirmed;
}

/**
 * The refusal an implicit-target call (shared hold, no enforceably pinned document) gets when
 * focus is unconfirmed or changed state while it was queued; undefined when focus is usable.
 * Exclusive holders choose their own focus.
 */
export function implicitDocumentFocusRefusal(): DocumentFocusUnconfirmedError | undefined {
  const hold = held.getStore();
  if (hold?.mode !== 'shared') return undefined;
  const state = focusStates.get(hold.scope);
  if (state === undefined) return undefined;
  if (state.unconfirmed !== undefined) {
    return new DocumentFocusUnconfirmedError(hold.mode, state.unconfirmed);
  }
  if (state.epoch !== hold.epoch) {
    return new DocumentFocusUnconfirmedError(
      hold.mode,
      'Editor focus was lost and re-confirmed by another call while this call waited.',
    );
  }
  return undefined;
}

/** Throw implicitDocumentFocusRefusal(), if any. */
export function assertImplicitDocumentFocusUsable(): void {
  const refusal = implicitDocumentFocusRefusal();
  if (refusal) throw refusal;
}

/** Test hook: forget every focus epoch and unconfirmed state. */
export function resetDocumentFocusStates(): void {
  focusStates.clear();
}
