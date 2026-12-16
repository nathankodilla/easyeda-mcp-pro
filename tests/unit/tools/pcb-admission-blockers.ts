import { expect } from 'vitest';
import { markDangling, recordBegin, reserveClose } from '../../../src/tools/pcb-command-group.js';
import { isPcbWriteRequest } from '../../../src/tools/pcb-writer-admission.js';

/**
 * Tracker states in which the shared PCB writer admission must refuse a write on `pcbUuid`
 * before anything is sent: another writer's internal group, a dangling group (unknown
 * content) and a commit/rollback in flight on the user's open group.
 */
export const ADMISSION_BLOCKERS: Array<[string, (pcbUuid: string) => void]> = [
  [
    "another write's internal group",
    (pcbUuid) => {
      recordBegin(pcbUuid, 'g-internal', 'other writer', 'internal');
    },
  ],
  [
    'a dangling group',
    (pcbUuid) => {
      markDangling(pcbUuid, 'earlier write timed out', { name: 'x', owner: 'internal' });
    },
  ],
  [
    'a close in flight',
    (pcbUuid) => {
      recordBegin(pcbUuid, 'g-user', 'user group', 'external');
      const reservation = reserveClose(pcbUuid, 'commit', 'g-user', {
        name: 'user group',
        owner: 'external',
      });
      expect(reservation).toBeDefined();
    },
  ],
];

/** The bridge requests that could have written the PCB (pcb.* writes, api.call non-getters). */
export function pcbWritesIn(calls: ReadonlyArray<readonly unknown[]>): string[] {
  return calls
    .filter(([method, params]) => isPcbWriteRequest(String(method), params))
    .map(([method, params]) =>
      method === 'api.call' ? String((params as { path?: unknown })?.path) : String(method),
    );
}

/**
 * Await a handler call that the admission must refuse: either a thrown refusal or a returned
 * result, and in both cases the COMMAND_GROUP_* refusal text.
 */
export async function admissionRefusal(run: () => Promise<unknown>): Promise<string> {
  try {
    const out = await run();
    const text = JSON.stringify(out);
    expect(text).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
    return text;
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    expect(text).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
    expect(err).toMatchObject({ writeOutcome: 'not_attempted' });
    return text;
  }
}
