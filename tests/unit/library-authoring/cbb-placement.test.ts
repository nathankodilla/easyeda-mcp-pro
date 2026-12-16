import { describe, expect, it } from 'vitest';
import {
  checkCbbSymbolIdentity,
  checkReturnedIds,
  inventoriesEqual,
  parseCircuitPlacement,
  snapshotsUnchanged,
  validateIdList,
} from '../../../src/library-authoring/cbb-placement.js';

describe('CBB inventory evidence', () => {
  it('accepts only unique, non-blank, trimmed id lists', () => {
    expect(validateIdList(['a', 'b'])).toEqual({ ok: true, ids: ['a', 'b'] });
    for (const bad of [undefined, 'a', ['a', 'a'], ['a', ''], [' a'], ['a', 7]]) {
      expect(validateIdList(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('never treats a duplicate-id inventory as equal', () => {
    expect(inventoriesEqual({ X: ['a', 'b'] }, { X: ['b', 'a'] })).toBe(true);
    expect(inventoriesEqual({ X: ['a', 'b'] }, { X: ['b', 'b'] })).toBe(false);
    expect(inventoriesEqual({ X: ['a'] }, { X: ['a'], Y: [] })).toBe(false);
  });

  it('proves unchanged only with complete snapshots on both sides', () => {
    const same = { inventory: { X: ['a'] }, gaps: [] };
    expect(snapshotsUnchanged(same, same)).toBe(true);
    expect(snapshotsUnchanged({ inventory: {}, gaps: ['X unavailable'] }, same)).toBe(false);
    expect(snapshotsUnchanged(same, { inventory: { X: ['a'] }, gaps: ['Y unavailable'] })).toBe(
      false,
    );
    // Two empty-but-incomplete inventories are not evidence of anything.
    const empty = { inventory: {}, gaps: ['X unavailable'] };
    expect(snapshotsUnchanged(empty, empty)).toBe(false);
  });

  it('maps a returned id only to a class read both before and after', () => {
    const check = checkReturnedIds(
      ['n1', 'n2', 'old'],
      { X: ['old'] },
      { X: ['old', 'n1'], Y: ['n2'] },
    );
    expect(check).toEqual({ stale: ['old'], mapped: { X: ['n1'] }, unmapped: ['n2'] });
  });
});

describe('CBB symbol identity', () => {
  const expected = { primitiveId: 's1', libraryUuid: 'lib', cbbUuid: 'cbb', symbolUuid: 'sym' };
  const state = {
    PrimitiveId: 's1',
    Cbb: { libraryUuid: 'lib', uuid: 'cbb' },
    CbbSymbol: { libraryUuid: 'lib', cbbUuid: 'cbb', uuid: 'sym' },
  };

  it('matches the exact primitive with consistent references', () => {
    expect(checkCbbSymbolIdentity(state, expected).verdict).toBe('match');
  });

  it.each([
    [{ PrimitiveId: 'other' }],
    [{ Cbb: { libraryUuid: 'lib', uuid: 'cbb-2' } }],
    [{ CbbSymbol: { libraryUuid: 'lib-2', cbbUuid: 'cbb', uuid: 'sym' } }],
    [{ CbbSymbol: { libraryUuid: 'lib', cbbUuid: 'cbb', uuid: 'sym-2' } }],
  ])('contradicts on %j', (patch) => {
    expect(checkCbbSymbolIdentity({ ...state, ...patch }, expected).verdict).toBe('contradict');
  });

  it('is unavailable, never a match, when a reference is missing', () => {
    const { Cbb: _cbb, ...noCbb } = state;
    expect(checkCbbSymbolIdentity(noCbb, expected).verdict).toBe('unavailable');
    const { PrimitiveId: _id, ...noId } = state;
    expect(checkCbbSymbolIdentity(noId, expected).verdict).toBe('unavailable');
  });

  it('does not require a symbol uuid when native picks the module default', () => {
    const { symbolUuid: _s, ...noSymbol } = expected;
    const state2 = { ...state, CbbSymbol: { libraryUuid: 'lib', cbbUuid: 'cbb' } };
    expect(checkCbbSymbolIdentity(state2, noSymbol).verdict).toBe('match');
  });
});

describe('CBB circuit result', () => {
  const value = {
    primitiveIds: ['a', 'b'],
    groupId: 'g1',
    groupName: 'Buck_1',
    moduleName: 'Buck',
    cbbUuid: 'cbb',
    landingLibraryUuid: 'proj',
  };

  it('accepts the complete declared shape', () => {
    expect(parseCircuitPlacement(value)).toEqual(value);
  });

  it.each([
    ['a malformed id', { primitiveIds: ['new', 7] }],
    ['no ids', { primitiveIds: [] }],
    ['a duplicate id', { primitiveIds: ['a', 'a'] }],
    ['a missing groupName', { groupName: undefined }],
    ['a blank moduleName', { moduleName: ' ' }],
    ['a missing cbbUuid', { cbbUuid: undefined }],
    ['a missing landingLibraryUuid', { landingLibraryUuid: undefined }],
  ])('rejects %s instead of filtering', (_label, patch) => {
    expect(parseCircuitPlacement({ ...value, ...patch })).toBeUndefined();
  });
});
