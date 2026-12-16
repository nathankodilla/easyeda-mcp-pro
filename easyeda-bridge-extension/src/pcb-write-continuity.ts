import type { ApiRuntime } from './api-runtime.js';
import { documentIdentity } from './zone-outline-evidence.js';

/** Expected PCB identity the dispatcher verified once before a compound write. */
export interface PcbFocusPin {
  pcbUuid: string;
  projectUuid?: string;
}

export const FOCUS_LOST =
  'The focused PCB changed or could not be verified mid-operation; stopped without further native calls.';

export function readPcbFocusPin(params: Record<string, unknown>): PcbFocusPin | undefined {
  const pcb = params.expectedPcbUuid;
  if (typeof pcb !== 'string' || !pcb) return undefined;
  const project = params.expectedProjectUuid;
  return {
    pcbUuid: pcb,
    ...(typeof project === 'string' && project ? { projectUuid: project } : {}),
  };
}

/** The PCB focused right now as a pin, or undefined when focus is unreadable or not a PCB. */
export async function currentPcbFocusPin(
  readFirstPath: ApiRuntime['readFirstPath'],
): Promise<PcbFocusPin | undefined> {
  let identity: string | undefined;
  try {
    identity = await documentIdentity(readFirstPath);
  } catch {
    return undefined;
  }
  if (!identity) return undefined;
  const [projectUuid, pcbUuid] = JSON.parse(identity) as [string, string];
  return { pcbUuid, projectUuid };
}

/** Re-read native focus before a later native step. No pin means no caller expectation. */
export async function pcbFocusHeld(
  readFirstPath: ApiRuntime['readFirstPath'],
  pin: PcbFocusPin | undefined,
): Promise<boolean> {
  if (!pin) return true;
  let identity: string | undefined;
  try {
    identity = await documentIdentity(readFirstPath);
  } catch {
    return false;
  }
  if (!identity) return false;
  const [project, pcb] = JSON.parse(identity) as [string, string];
  return pcb === pin.pcbUuid && (pin.projectUuid === undefined || project === pin.projectUuid);
}

/** Same classification as the server's isBridgeTimeout: the native call may still finish. */
export function isNativeTimeout(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  if (code === 'TIMEOUT' || code === 'BRIDGE_TIMEOUT') return true;
  return /timed out/i.test(error instanceof Error ? error.message : String(error));
}
