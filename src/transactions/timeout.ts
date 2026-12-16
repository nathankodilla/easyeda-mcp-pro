/**
 * Typed-timeout classification for transaction hooks. A bridge timeout (including the
 * invocation-wide BRIDGE_TIMEOUT_LOCKED refusal that follows one, and a native structured
 * PERSIST_TIMEOUT) leaves the native outcome unknown: no further restore/compensation
 * mutation may follow it. Mirrors src/tools/native-call.ts isBridgeTimeout, which this
 * foundation layer may not import.
 */

const TIMEOUT_CODES = new Set([
  'BRIDGE_TIMEOUT',
  'BRIDGE_TIMEOUT_LOCKED',
  'TIMEOUT',
  'PERSIST_TIMEOUT',
  'REMOTE_EXTENSION_TIMEOUT',
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function timeoutCode(value: unknown): boolean {
  return typeof value === 'string' && TIMEOUT_CODES.has(value);
}

function relayTimeout(err: Record<string, unknown>): boolean {
  const failure = record(err.failure);
  return !!failure && (timeoutCode(failure.code) || timeoutCode(failure.extensionErrorCode));
}

function ownTimeout(err: Record<string, unknown>): boolean {
  if (timeoutCode(err.code) || relayTimeout(err)) return true;
  if (err.writeOutcome === 'unknown' || err.timedOut === true) return true;
  const details = record(err.details);
  if (details?.timedOut === true || details?.writeOutcome === 'unknown') return true;
  return typeof err.message === 'string' && /timed out/i.test(err.message);
}

/** True when the error (or any error in its cause chain) is a typed timeout/unknown outcome. */
export function isTransactionTimeout(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth += 1) {
    const value = record(current);
    if (!value) return false;
    if (ownTimeout(value)) return true;
    current = value.cause;
  }
  return false;
}

/** Thrown instead of dispatching any native hook after a timeout in the same operation. */
export class TransactionTimeoutLatchedError extends Error {
  readonly code = 'BRIDGE_TIMEOUT_LOCKED';
  readonly writeOutcome = 'unknown';
  constructor() {
    super(
      'A native call in this transactional operation timed out; no further native call was sent.',
    );
    this.name = 'TransactionTimeoutLatchedError';
  }
}

/**
 * Per-operation dispatch boundary: once any hook call times out, every later hook call
 * refuses before reaching the bridge, so no restore/compensation mutation can follow.
 */
export class TimeoutLatch {
  private latched = false;

  get timedOut(): boolean {
    return this.latched;
  }

  note(err: unknown): void {
    if (isTransactionTimeout(err)) this.latched = true;
  }

  async run<T>(call: () => Promise<T>): Promise<T> {
    if (this.latched) throw new TransactionTimeoutLatchedError();
    try {
      return await call();
    } catch (err) {
      this.note(err);
      throw err;
    }
  }
}
