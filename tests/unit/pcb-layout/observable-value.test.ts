import { describe, expect, it } from 'vitest';
import {
  isObservableValue,
  isUnobservableMarker,
  observedEqual,
} from '../../../src/pcb-layout/observable-value.js';

describe('observable native values (review R6 #17)', () => {
  it('rejects missing, null-for-undefined, getter-error and truncation values', () => {
    expect(isObservableValue(undefined)).toBe(false);
    expect(isObservableValue(null)).toBe(false);
    expect(isObservableValue('ERROR: TypeError: boom')).toBe(false);
    expect(isObservableValue('[MaxDepth]')).toBe(false);
    expect(isObservableValue('[Circular]')).toBe(false);
    expect(isObservableValue('[Function getState_X]')).toBe(false);
    expect(isObservableValue(Number.NaN)).toBe(false);
    expect(isObservableValue(['L', 0, '[MaxDepth]'])).toBe(false);
    expect(isObservableValue({ polygon: ['ERROR: x'] })).toBe(false);
  });

  it('accepts ordinary values and a null only for a nullable field', () => {
    expect(isObservableValue(0)).toBe(true);
    expect(isObservableValue('')).toBe(true);
    expect(isObservableValue(false)).toBe(true);
    expect(isObservableValue(['R', 0, 0, 10, 10, null])).toBe(true);
    expect(isObservableValue(null, true)).toBe(true);
    expect(isUnobservableMarker('ERRORS')).toBe(false);
  });

  it('proves equality only when every key is observable in both snapshots', () => {
    const read = (state: Record<string, unknown>, key: string) => state[key];
    const equal = (_key: string, a: unknown, b: unknown) => a === b;
    expect(observedEqual(['A'], read, { A: 1 }, { A: 1 }, { equal })).toBe(true);
    expect(observedEqual(['A'], read, {}, {}, { equal })).toBe(false);
    expect(observedEqual(['A'], read, { A: null }, { A: null }, { equal })).toBe(false);
    expect(
      observedEqual(['A'], read, { A: null }, { A: null }, { equal, nullable: () => true }),
    ).toBe(true);
    expect(observedEqual(['A'], read, { A: 'ERROR: x' }, { A: 'ERROR: x' }, { equal })).toBe(false);
    expect(observedEqual([], read, {}, {}, { equal })).toBe(false);
  });
});
