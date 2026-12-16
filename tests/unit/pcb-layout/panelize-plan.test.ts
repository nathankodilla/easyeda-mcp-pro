import { describe, expect, it } from 'vitest';
import {
  PANELIZE_INVENTORY_CLASSES,
  PRIMITIVE_TYPE_CLASS,
  classInventoryDelta,
  classifyOwnership,
  compareRequested,
  crossClassConflict,
  sharedIdAllowed,
  judgeModify,
  planDeletion,
  provesUnchanged,
  validateIdInventory,
  panelizeParamProblems,
  panelizeParamWarnings,
  parsePanelizeCreateResult,
  returnedIds,
  toNativePanelizeParams,
  valuesEqual,
} from '../../../src/pcb-layout/panelize-plan.js';

describe('panelize plan', () => {
  it('maps rows/columns to native row/column and drops omitted fields', () => {
    expect(toNativePanelizeParams({ rows: 2, columns: 3, onlyOutline: undefined })).toEqual({
      row: 2,
      column: 3,
    });
  });

  it('flags centre-percent lists that disagree with their group counts', () => {
    expect(panelizeParamProblems({ stampPerRow: 2, centerPercentRow: [50] })).toHaveLength(1);
    expect(panelizeParamProblems({ stampPerColumn: 1, centerPercentCol: [50] })).toEqual([]);
    expect(panelizeParamProblems({ centerPercentRow: [25, 75] })).toEqual([]);
  });

  it('warns about content copies and ignored fields', () => {
    const text = panelizeParamWarnings({
      onlyOutline: false,
      customWidth: 1000,
      connectType: 'vCut',
      stampHoleDirection: 'vertical',
    }).join('\n');
    expect(text).toContain('ONLY_OUTLINE_FALSE');
    expect(text).toContain('CUSTOM_SIZE_IGNORED');
    expect(text).toContain('STAMP_DIRECTION_IGNORED');
    expect(
      panelizeParamWarnings({ onlyOutline: true, useCustomSize: true, customWidth: 1 }),
    ).toEqual([]);
  });

  describe('parsePanelizeCreateResult', () => {
    it('treats null and undefined as undefined', () => {
      expect(parsePanelizeCreateResult(null)).toEqual({ kind: 'undefined' });
      expect(parsePanelizeCreateResult(undefined)).toEqual({ kind: 'undefined' });
    });

    it('accepts a well-formed result', () => {
      expect(
        parsePanelizeCreateResult({ renderPrimitiveId: 'r', primitiveIds: ['a', 'b'] }),
      ).toEqual({ kind: 'ok', renderPrimitiveId: 'r', primitiveIds: ['a', 'b'] });
    });

    it.each([
      [true, 'result is a boolean'],
      [{ renderPrimitiveId: 7, primitiveIds: [] }, 'renderPrimitiveId'],
      [{ renderPrimitiveId: ' r', primitiveIds: [] }, 'renderPrimitiveId'],
      [{ renderPrimitiveId: 'r', primitiveIds: 'a' }, 'not an array'],
      [{ renderPrimitiveId: 'r', primitiveIds: ['a', 3] }, 'non-string'],
      [{ renderPrimitiveId: 'r', primitiveIds: ['a', 'a'] }, 'duplicates'],
      [{ renderPrimitiveId: 'r', primitiveIds: ['r'] }, 'also listed'],
    ])('rejects %j as malformed', (reply, reason) => {
      const parsed = parsePanelizeCreateResult(reply);
      expect(parsed.kind).toBe('malformed');
      expect((parsed as { reason: string }).reason).toContain(reason);
    });

    it('keeps the well-formed ids of a malformed result', () => {
      const parsed = parsePanelizeCreateResult({ renderPrimitiveId: 'r', primitiveIds: ['a', 3] });
      expect(returnedIds(parsed)).toEqual(['r', 'a']);
      expect(returnedIds({ kind: 'undefined' })).toEqual([]);
    });
  });

  it('classifies ownership against complete and incomplete baselines', () => {
    const ids = new Set(['old']);
    expect(classifyOwnership(['old', 'new'], { ids, complete: true })).toEqual({
      fresh: ['new'],
      stale: ['old'],
      unproven: [],
    });
    expect(classifyOwnership(['old', 'new'], { ids, complete: false })).toEqual({
      fresh: [],
      stale: ['old'],
      unproven: ['new'],
    });
  });

  it('never classifies the render primitive as fresh', () => {
    const ids = new Set(['old']);
    expect(classifyOwnership(['r', 'new'], { ids, complete: true }, 'r')).toEqual({
      fresh: ['new'],
      stale: [],
      unproven: ['r'],
    });
    expect(classifyOwnership(['old'], { ids, complete: true }, 'old').stale).toEqual(['old']);
  });

  it('derives the inventory classes from the one deletion mapping', () => {
    expect([...PANELIZE_INVENTORY_CLASSES].sort()).toEqual(
      [...new Set(Object.values(PRIMITIVE_TYPE_CLASS))].sort(),
    );
    expect(PANELIZE_INVENTORY_CLASSES).toContain('PCB_PrimitiveAttribute');
    expect(PANELIZE_INVENTORY_CLASSES).toContain('PCB_PrimitivePoured');
  });

  it('accepts only arrays of unique, non-blank, trimmed id strings', () => {
    expect(validateIdInventory(['a', 'b'])).toEqual({ ids: ['a', 'b'] });
    expect(validateIdInventory([])).toEqual({ ids: [] });
    for (const bad of [undefined, null, 'a', ['a', 'a'], ['a', ''], [' a'], ['a', 3]]) {
      expect(validateIdInventory(bad), JSON.stringify(bad)).toHaveProperty('problem');
    }
  });

  it('deletes only through a class with a complete baseline that does not list the id', () => {
    const classes = new Map([
      ['PCB_PrimitiveLine', new Set(['old-line'])],
      ['PCB_PrimitivePad', new Set<string>()],
    ]);
    const types = new Map<string, string | undefined>([
      ['l1', 'Line'],
      ['p1', 'Pad'],
      ['a1', 'Attribute'],
      ['old-line', 'Pad'],
      ['cp1', 'ComponentPad'],
      ['u1', undefined],
    ]);
    const plan = planDeletion(types, { complete: true, classes });
    expect([...plan.byClass]).toEqual([
      ['PCB_PrimitiveLine', ['l1']],
      ['PCB_PrimitivePad', ['p1']],
    ]);
    expect(plan.refused).toEqual(['a1', 'old-line', 'cp1', 'u1']);
    const incomplete = planDeletion(types, { complete: false, classes });
    expect(incomplete.byClass.size).toBe(0);
    expect(incomplete.refused).toHaveLength(types.size);
  });

  it('proves an unchanged state only when the requested fields are observable in both', () => {
    expect(provesUnchanged(['row'], { Row: 1 }, { Row: 1 })).toBe(true);
    expect(provesUnchanged(['row'], { PrimitiveId: 'r' }, { PrimitiveId: 'r' })).toBe(false);
    expect(provesUnchanged(['row'], { Row: 1 }, undefined)).toBe(false);
    expect(provesUnchanged([], { Row: 1 }, { Row: 1 })).toBe(false);
  });

  it('compares numbers with a small tolerance and structures deeply', () => {
    expect(valuesEqual(236.22, 236.2205)).toBe(true);
    expect(valuesEqual(236.22, 236.3)).toBe(false);
    expect(valuesEqual([[1, 2]], [[1, 2]])).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it('compares only the requested fields the state exposes', () => {
    expect(compareRequested({ row: 2, column: 3, flipX: true }, { Row: 2, Column: 4 })).toEqual([
      { property: 'row', verdict: 'match' },
      { property: 'column', verdict: 'mismatch' },
      { property: 'flipX', verdict: 'unverifiable' },
    ]);
    expect(compareRequested({ row: 2 }, undefined)).toEqual([
      { property: 'row', verdict: 'unverifiable' },
    ]);
  });

  describe('judgeModify', () => {
    const match = [{ property: 'row', verdict: 'match' as const }];
    const unverifiable = [{ property: 'row', verdict: 'unverifiable' as const }];
    const mismatch = [{ property: 'row', verdict: 'mismatch' as const }];

    it('verifies a true return only when every field read back equal', () => {
      expect(judgeModify(true, match, undefined, { Row: 2 })).toBe('verified');
      expect(judgeModify(true, [...match, ...unverifiable], {}, { Row: 2 })).toBe('unverified');
      expect(judgeModify(true, unverifiable, undefined, undefined)).toBe('unverified');
      expect(judgeModify(true, mismatch, {}, { Row: 1 })).toBe('mismatch');
    });

    it('calls a rejected write not_applied only on an unchanged readable state', () => {
      expect(judgeModify(false, mismatch, { Row: 1 }, { Row: 1 })).toBe('not_applied');
      expect(judgeModify(false, match, { Row: 1 }, { Row: 2 })).toBe('rejected_changed');
      expect(judgeModify(false, unverifiable, undefined, { Row: 1 })).toBe('rejected_unknown');
      expect(judgeModify(false, unverifiable, { Row: 1 }, undefined)).toBe('rejected_unknown');
      // Equal states that hide the requested field prove nothing.
      expect(judgeModify(false, unverifiable, { Id: 'r' }, { Id: 'r' })).toBe('rejected_unknown');
    });
  });

  describe('review R6 #11/#17', () => {
    it('allows only the documented Pour/Poured shared id', () => {
      expect(sharedIdAllowed('PCB_PrimitivePoured', 'PCB_PrimitivePour')).toBe(true);
      expect(sharedIdAllowed('PCB_PrimitiveFill', 'PCB_PrimitivePoured')).toBe(false);
      const classes = new Map([['PCB_PrimitivePour', new Set(['e336'])]]);
      expect(crossClassConflict('PCB_PrimitivePoured', ['e336'], classes)).toBeUndefined();
      expect(crossClassConflict('PCB_PrimitiveFill', ['e336'], classes)).toBe('e336');
    });

    it('reconciles inventories class by class, not by the union', () => {
      const before = new Map([
        ['PCB_PrimitivePour', new Set(['e336'])],
        ['PCB_PrimitivePoured', new Set(['e336'])],
      ]);
      const after = new Map([
        ['PCB_PrimitivePour', new Set(['e336'])],
        ['PCB_PrimitivePoured', new Set<string>()],
      ]);
      expect(classInventoryDelta(before, after)).toEqual({ added: [], missing: ['e336'] });
      expect(classInventoryDelta(before, before)).toEqual({ added: [], missing: [] });
    });

    it('never proves unchanged from null, getter-error or truncated fields', () => {
      expect(provesUnchanged(['row'], { Row: null }, { Row: null })).toBe(false);
      expect(provesUnchanged(['row'], { Row: 'ERROR: x' }, { Row: 'ERROR: x' })).toBe(false);
      expect(provesUnchanged(['row'], { Row: '[MaxDepth]' }, { Row: '[MaxDepth]' })).toBe(false);
      expect(
        provesUnchanged(['row', 'column'], { Row: 1, Column: null }, { Row: 1, Column: null }),
      ).toBe(false);
    });

    it('treats an unobservable read-back field as unverifiable, never a mismatch', () => {
      expect(compareRequested({ row: 2 }, { Row: null })).toEqual([
        { property: 'row', verdict: 'unverifiable' },
      ]);
      expect(compareRequested({ row: 2 }, { Row: 'ERROR: boom' })).toEqual([
        { property: 'row', verdict: 'unverifiable' },
      ]);
    });
  });
});
