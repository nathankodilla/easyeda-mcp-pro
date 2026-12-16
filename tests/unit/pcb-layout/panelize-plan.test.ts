import { describe, expect, it } from 'vitest';
import {
  classifyOwnership,
  compareRequested,
  judgeModify,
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
    });
  });
});
