/**
 * One dispatcher-owned latch shared by every copper write: legacy pcb.rebuildCopper,
 * class-level pcb.rebuildPours and pcb.addPour. A server-side timeout does not stop a
 * running native write, so no copper write may start while another runs, and none may
 * start after a write ended without complete verification (reconnect/reload to clear).
 */
export interface CopperWriteLatch {
  /** A native copper write is running in this dispatcher. */
  inProgress: boolean;
  /** A native copper write ended unverified (native error, timeout, unreadable read-back). */
  requiresReconciliation: boolean;
}

export function createCopperWriteLatch(): CopperWriteLatch {
  return { inProgress: false, requiresReconciliation: false };
}
