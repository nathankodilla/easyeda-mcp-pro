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
 */

export type FocusLockMode = 'shared' | 'exclusive';

export class DocumentFocusBusyError extends Error {
  readonly code = 'DOCUMENT_FOCUS_BUSY';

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
const held = new AsyncLocalStorage<{ scope: string; mode: FocusLockMode }>();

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
  const release = await acquire(scope, mode);
  try {
    return await held.run({ scope, mode }, fn);
  } finally {
    release();
  }
}

/** True while the current async context holds the exclusive lock of `scope`. */
export function holdsExclusiveDocumentFocus(scope: string): boolean {
  const current = held.getStore();
  return current?.scope === scope && current.mode === 'exclusive';
}
