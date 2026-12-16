import { describe, expect, it } from 'vitest';
import {
  buildAutoRoutingProps,
  idDiff,
  isCopperLayerId,
  isTerminalJobState,
  jobIdOf,
  newIds,
  normalizeJobStatus,
  placementDiff,
  placementMap,
  routeDiff,
  summarizeJobSnapshot,
  validateAutoRoute,
} from '../../../src/pcb-layout/auto-job-plan.js';

describe('auto-job-plan', () => {
  it('builds IPCB_AutoRoutingProps with native enum values and omits unset fields', () => {
    expect(buildAutoRoutingProps({})).toEqual({});
    expect(
      buildAutoRoutingProps({
        routingNets: ['GND'],
        ignoreNets: ['NC'],
        layers: [1, 15],
        cornerStyle: '45',
        existingPrimitiveMode: 'keep',
        optimization: 'faster',
      }),
    ).toEqual({
      RoutingNets: ['GND'],
      ignoreNets: ['NC'],
      layers: [1, 15],
      cornerStyle: 0,
      existingPrimitiveMode: 'keep',
      optimization: 0,
    });
    expect(buildAutoRoutingProps({ optimization: 'completion' }).optimization).toBe(1);
  });

  it('validates copper layers, engine config and net overlap', () => {
    expect([1, 2, 15, 44].every(isCopperLayerId)).toBe(true);
    expect([3, 14, 45, 71].some(isCopperLayerId)).toBe(false);
    expect(validateAutoRoute({ routingNets: ['A'], ignoreNets: ['A'] })).toEqual([
      expect.stringMatching(/NET_CONFLICT/),
    ]);
    expect(validateAutoRoute({ optimization: 'ultra_fast', engineConfig: {} })).toEqual([]);
  });

  it('normalises job status and handles', () => {
    expect(
      normalizeJobStatus({
        jobId: 'j',
        state: 'failed',
        progress: 3,
        error: { code: 'E', message: 'm' },
      }),
    ).toEqual({
      jobId: 'j',
      state: 'failed',
      progress: 3,
      error: { code: 'E', message: 'm' },
    });
    expect(normalizeJobStatus({ jobId: 'j', state: 'weird' })).toBeUndefined();
    expect(normalizeJobStatus(null)).toBeUndefined();
    expect(jobIdOf({ jobId: ' ' })).toBeUndefined();
    expect(jobIdOf({ jobId: 'abc' })).toBe('abc');
    expect(isTerminalJobState('canceled')).toBe(true);
    expect(isTerminalJobState('running')).toBe(false);
  });

  it('summarises a job snapshot without raw arrays', () => {
    expect(summarizeJobSnapshot({ logs: 'x' })).toBeUndefined();
    expect(summarizeJobSnapshot({ logs: [], result: null, progress: null })).toEqual({
      logs: [],
      logCount: 0,
      truncatedLogs: false,
      result: null,
      progress: null,
    });
  });

  it('diffs route counts, placements and id lists', () => {
    expect(routeDiff({ tracks: 1, vias: 2 }, { tracks: 4, vias: 2 })).toEqual({
      tracks: { before: 1, after: 4, delta: 3 },
      vias: { before: 2, after: 2, delta: 0 },
    });
    const before = placementMap([
      { primitiveId: 'a', x: 0, y: 0 },
      { primitiveId: 'b', x: 1, y: 1, rotation: 0 },
    ]);
    expect(Object.keys(before)).toEqual(['a', 'b']);
    const after = placementMap([
      { primitiveId: 'a', x: 0, y: 0 },
      { primitiveId: 'b', x: 1, y: 1, rotation: 90 },
      { primitiveId: 'c', x: 2, y: 2 },
    ]);
    expect(placementDiff(before, after)).toMatchObject({
      moved: 1,
      movedIds: ['b'],
      added: ['c'],
      removed: [],
      truncated: false,
    });
    expect(idDiff(['w1', 'w2'], ['w2', 'w3'])).toMatchObject({ added: ['w3'], removed: ['w1'] });
    expect(newIds(['a'], ['a', 'b'])).toEqual(['b']);
  });

  it('refuses an incomplete component inventory instead of dropping rows (R4 #17)', () => {
    const malformed: unknown[] = [
      null,
      { x: 0, y: 0 },
      { primitiveId: '', x: 0, y: 0 },
      { primitiveId: 'bad', x: 'no', y: 0 },
      { primitiveId: 'U1', x: 0, y: Number.NaN },
      { primitiveId: 'U1', x: 0, y: null },
      { primitiveId: 'U1', x: 0, y: 0, rotation: 'r' },
      { primitiveId: 'U1', x: 0, y: 0, layer: Number.POSITIVE_INFINITY },
    ];
    for (const row of malformed) {
      expect(() => placementMap([{ primitiveId: 'ok', x: 0, y: 0 }, row])).toThrow(
        /INVENTORY_UNREADABLE/,
      );
    }
    expect(() =>
      placementMap([
        { primitiveId: 'U1', x: 0, y: 0 },
        { primitiveId: 'U1', x: 1, y: 1 },
      ]),
    ).toThrow(/more than once/);
    expect(Object.keys(placementMap([{ primitiveId: '__proto__', x: 0, y: 0 }]))).toEqual([
      '__proto__',
    ]);
  });
});
