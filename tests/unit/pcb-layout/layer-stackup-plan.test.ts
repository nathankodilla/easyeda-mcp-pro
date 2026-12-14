import { describe, expect, it } from 'vitest';
import {
  checkLayerModify,
  checkLock,
  deepEqual,
  isCustomLayerId,
  isInnerLayerId,
  isLayerGone,
  isSelectableLayerId,
  normalizeLayerRows,
  normalizeNetColor,
  normalizeStacking,
  preflightLayerModify,
  preflightLock,
  preflightRemoveCustom,
  sameNetColor,
  sameStackLayers,
  stackingNames,
  validateLayerModify,
} from '../../../src/pcb-layout/layer-stackup-plan.js';

const rows = normalizeLayerRows([
  { id: 1, name: 'Top', type: 'SIGNAL', color: '#FF0000', transparency: 0, locked: false },
  { id: 15, name: 'Inner1', type: 'SIGNAL', locked: true },
  { id: 71, name: 'Custom1', type: 'CUSTOM', layerStatus: 1 },
])!;

describe('layer-stackup-plan', () => {
  it('classifies layer ids from EPCB_LayerId', () => {
    expect(isInnerLayerId(15) && isInnerLayerId(44) && !isInnerLayerId(45)).toBe(true);
    expect(isCustomLayerId(71) && isCustomLayerId(100) && !isCustomLayerId(101)).toBe(true);
    expect([1, 11, 48, 56, 59].every(isSelectableLayerId)).toBe(true);
    expect([47, 52, 101, 0].some(isSelectableLayerId)).toBe(false);
  });

  it('rejects malformed layer rows', () => {
    expect(normalizeLayerRows([{ id: 'x', name: 'n' }])).toBeUndefined();
    expect(normalizeLayerRows({})).toBeUndefined();
  });

  it('checks lock preflight and read-back', () => {
    expect(preflightLock(rows, [99], true)).toEqual([expect.stringMatching(/LAYER_NOT_FOUND/)]);
    expect(preflightLock(rows, [71], true)).toEqual([expect.stringMatching(/LOCK_STATE_UNKNOWN/)]);
    expect(preflightLock(rows, [15], true)).toEqual([expect.stringMatching(/NO_CHANGE/)]);
    expect(preflightLock(rows, [1, 15], true)).toEqual([]);
    expect(checkLock(rows, [1], true)).toHaveLength(1);
  });

  it('validates and verifies layer modification', () => {
    expect(validateLayerModify({ layer: 1 })).toEqual([expect.stringMatching(/NOTHING_TO_MODIFY/)]);
    expect(validateLayerModify({ layer: 15, name: 'GND', type: 'PLANE' })).toEqual([]);
    expect(preflightLayerModify(rows, { layer: 15, name: 'Top' })).toEqual([
      expect.stringMatching(/NAME_TAKEN/),
    ]);
    expect(checkLayerModify(rows, { layer: 1, color: '#ff0000', transparency: 0 })).toEqual([]);
    expect(checkLayerModify(rows, { layer: 1, name: 'X' })).toEqual(['name is Top.']);
  });

  it('handles custom layer removal checks', () => {
    expect(preflightRemoveCustom(rows, 71)).toEqual([]);
    expect(preflightRemoveCustom(rows, 72)).toEqual([expect.stringMatching(/LAYER_NOT_FOUND/)]);
    expect(isLayerGone(rows, 71)).toBe(false);
    expect(isLayerGone(rows, 72)).toBe(true);
  });

  it('normalises and compares net colors', () => {
    const color = { r: 1, g: 2, b: 3, alpha: 0.5 };
    expect(normalizeNetColor(null)).toBeNull();
    expect(normalizeNetColor({ r: 1 })).toBeUndefined();
    expect(sameNetColor(normalizeNetColor(color), color)).toBe(true);
    expect(sameNetColor(undefined, null)).toBe(false);
    expect(sameNetColor(null, null)).toBe(true);
  });

  it('compares stacking configurations structurally', () => {
    const a = { name: 'A', list: [{ t: 1, m: 'FR4' }], layerCount: 2 };
    expect(normalizeStacking(a)).toEqual(a);
    expect(normalizeStacking({ name: 'A', list: [1], layerCount: 2 })).toBeUndefined();
    expect(stackingNames([a, { ...a, name: 'B' }])).toEqual(['A', 'B']);
    expect(sameStackLayers(a, { list: [{ m: 'FR4', t: 1 }], layerCount: 2 })).toBe(true);
    expect(sameStackLayers(a, { list: [{ m: 'FR4', t: 2 }], layerCount: 2 })).toBe(false);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });
});
