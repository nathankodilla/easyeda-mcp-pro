import { describe, expect, it } from 'vitest';
import {
  classifySourceUpdate,
  compareSources,
  detectSourceFormat,
  normalizeSource,
  sha256Hex,
  sourceArtifactName,
  validateSourceText,
} from '../../../src/library-authoring/source-edit.js';

const BASE = '["DOCTYPE","FOOTPRINT","1.1"]\n["PAD","e1",1,2]\n';
const NEXT = '["DOCTYPE","FOOTPRINT","1.1"]\n["PAD","e1",3,4]\n';

describe('source format and normalisation', () => {
  it('detects json, line-delimited json and text', () => {
    expect(detectSourceFormat('{"a":1}')).toBe('json');
    expect(detectSourceFormat(BASE)).toBe('ndjson');
    expect(detectSourceFormat('hello\nworld')).toBe('text');
  });

  it('ignores key order, whitespace and line endings', () => {
    expect(normalizeSource('{"b":1, "a":[1,2]}')).toBe(
      normalizeSource('{\n "a": [1, 2],\n "b": 1\n}'),
    );
    expect(normalizeSource(BASE.replace(/\n/g, '\r\n'))).toBe(normalizeSource(BASE));
    expect(normalizeSource('x  \ny\n\n')).toBe('x\ny');
  });

  it('compares exactly and after normalisation', () => {
    const formatting = compareSources(BASE, BASE.replace(/,/g, ', '));
    expect(formatting).toMatchObject({ identical: false, normalizedEqual: true });
    const real = compareSources(BASE, NEXT);
    expect(real).toMatchObject({
      identical: false,
      normalizedEqual: false,
      changedLines: 1,
      firstDifferenceLine: 2,
    });
    expect(compareSources(BASE, BASE).identical).toBe(true);
  });

  it('validates replacement text', () => {
    expect(validateSourceText('  ')).toHaveLength(1);
    expect(validateSourceText('a\0b')).toHaveLength(1);
    expect(validateSourceText(BASE)).toEqual([]);
  });

  it('names artifacts without path characters', () => {
    const name = sourceArtifactName(
      'symbol',
      '../evil/uuid',
      'backup',
      'a'.repeat(64),
      new Date(0),
    );
    expect(name).not.toMatch(/[\\/:]/);
    expect(name.endsWith('.esym')).toBe(true);
    expect(name).toContain('-backup-');
  });
});

describe('classifySourceUpdate', () => {
  const base = { baseSha256: sha256Hex(BASE), desiredSource: NEXT };

  it('verifies only true plus a matching re-read', () => {
    expect(classifySourceUpdate({ ...base, native: true, afterSource: NEXT })).toMatchObject({
      writeOutcome: 'applied',
      verified: true,
      status: 'applied',
    });
  });

  it('reports a hash difference as applied but unverified with a diff note', () => {
    const verdict = classifySourceUpdate({
      ...base,
      native: true,
      afterSource: NEXT.replace(/,/g, ', '),
    });
    expect(verdict).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
      errorCode: 'SOURCE_HASH_MISMATCH',
    });
    expect(verdict.comparison?.normalizedEqual).toBe(true);
    expect(verdict.notes[0]).toMatch(/formatting/);
  });

  it('keeps true with an unchanged or unreadable source unknown', () => {
    expect(classifySourceUpdate({ ...base, native: true, afterSource: BASE }).writeOutcome).toBe(
      'unknown',
    );
    expect(classifySourceUpdate({ ...base, native: true }).writeOutcome).toBe('unknown');
  });

  it('reports not_applied only when false/undefined and the re-read equals the base', () => {
    expect(classifySourceUpdate({ ...base, native: false, afterSource: BASE })).toMatchObject({
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_UPDATE_FAILED',
    });
    expect(classifySourceUpdate({ ...base, native: null, afterSource: BASE }).writeOutcome).toBe(
      'not_applied',
    );
    expect(classifySourceUpdate({ ...base, native: undefined }).writeOutcome).toBe('unknown');
    expect(classifySourceUpdate({ ...base, native: false, afterSource: NEXT }).writeOutcome).toBe(
      'unknown',
    );
  });
});
