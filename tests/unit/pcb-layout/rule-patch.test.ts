import { describe, expect, it } from 'vitest';
import {
  applyMergePatch,
  canonicalJson,
  checkRuleDocument,
  deepEqualJson,
  diffJson,
  findReservedKeys,
  findTruncationMarkers,
  proposeRuleDocument,
  sha256Json,
  unwrapRuleConfiguration,
} from '../../../src/pcb-layout/rule-patch.js';

describe('applyMergePatch (RFC 7396)', () => {
  // Examples from RFC 7396 appendix A.
  const cases: Array<[unknown, unknown, unknown]> = [
    [{ a: 'b' }, { a: 'c' }, { a: 'c' }],
    [{ a: 'b' }, { b: 'c' }, { a: 'b', b: 'c' }],
    [{ a: 'b' }, { a: null }, {}],
    [{ a: 'b', b: 'c' }, { a: null }, { b: 'c' }],
    [{ a: ['b'] }, { a: 'c' }, { a: 'c' }],
    [{ a: 'c' }, { a: ['b'] }, { a: ['b'] }],
    [{ a: { b: 'c' } }, { a: { b: 'd', c: null } }, { a: { b: 'd' } }],
    [{ a: [{ b: 'c' }] }, { a: [1] }, { a: [1] }],
    [
      ['a', 'b'],
      ['c', 'd'],
      ['c', 'd'],
    ],
    [{ a: 'b' }, ['c'], ['c']],
    [{ a: 'foo' }, null, null],
    [{ a: 'foo' }, 'bar', 'bar'],
    [{ e: null }, { a: 1 }, { e: null, a: 1 }],
    [[1, 2], { a: 'b', c: null }, { a: 'b' }],
    [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
  ];
  it.each(cases)('patches %j with %j', (target, patch, expected) => {
    expect(applyMergePatch(target, patch)).toEqual(expected);
  });

  it('does not mutate its inputs', () => {
    const target = { a: { b: 1 } };
    const patch = { a: { c: 2 } };
    const result = applyMergePatch(target, patch) as { a: Record<string, number> };
    result.a.d = 3;
    expect(target).toEqual({ a: { b: 1 } });
    expect(patch).toEqual({ a: { c: 2 } });
  });

  it('keeps a __proto__ key as an own property instead of changing the prototype', () => {
    const patch = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    const result = applyMergePatch({}, patch) as Record<string, unknown>;
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(findReservedKeys(result)).toEqual(['/__proto__']);
  });
});

describe('deepEqualJson / canonicalJson / sha256Json', () => {
  it('compares structurally with order-sensitive arrays', () => {
    expect(deepEqualJson({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(deepEqualJson([1, 2], [2, 1])).toBe(false);
    expect(deepEqualJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(deepEqualJson(null, undefined)).toBe(false);
    expect(deepEqualJson(undefined, undefined)).toBe(true);
  });

  it('hashes key order independently', () => {
    expect(canonicalJson({ b: 1, a: [true, null] })).toBe('{"a":[true,null],"b":1}');
    expect(sha256Json({ b: 1, a: 2 })).toBe(sha256Json({ a: 2, b: 1 }));
    expect(sha256Json({ a: 1 })).not.toBe(sha256Json({ a: 2 }));
  });
});

describe('diffJson', () => {
  it('lists leaf changes as JSON pointers', () => {
    const diff = diffJson(
      { Track: { min: 6, max: 100 }, 'a/b': 1, list: [1, 2, 3] },
      { Track: { min: 8, max: 100 }, extra: true, list: [1, 9] },
    );
    expect(diff.total).toBe(5);
    expect(diff.truncated).toBe(false);
    expect(diff.entries).toEqual([
      { path: '/Track/min', op: 'replace', before: 6, after: 8 },
      { path: '/a~1b', op: 'remove', before: 1 },
      { path: '/extra', op: 'add', after: true },
      { path: '/list/1', op: 'replace', before: 2, after: 9 },
      { path: '/list/2', op: 'remove', before: 3 },
    ]);
  });

  it('caps listed entries but counts all', () => {
    const before = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i]));
    const after = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i + 1]));
    const diff = diffJson(before, after, 3);
    expect(diff.total).toBe(10);
    expect(diff.entries).toHaveLength(3);
    expect(diff.truncated).toBe(true);
  });

  it('reports a type change at the root', () => {
    expect(diffJson({ a: 1 }, [1]).entries).toEqual([
      { path: '', op: 'replace', before: { a: 1 }, after: [1] },
    ]);
  });
});

describe('document checks', () => {
  it('finds truncation markers and reserved keys', () => {
    expect(findTruncationMarkers({ a: { b: '[MaxDepth]' }, c: ['[Circular]'] })).toEqual([
      '/a/b',
      '/c/0',
    ]);
    expect(findReservedKeys({ a: { __class: 'X' }, b: [{ $polygon: [] }] })).toEqual([
      '/a/__class',
      '/b/0/$polygon',
    ]);
  });

  const object = { kind: 'object' as const, allowEmpty: false, role: 'BASELINE' as const };
  it('refuses missing, wrong-type, truncated, reserved, empty and non-finite documents', () => {
    expect(checkRuleDocument(undefined, object)[0]).toMatch(/^BASELINE_UNREADABLE/);
    expect(checkRuleDocument(null, object)[0]).toMatch(/^BASELINE_UNREADABLE/);
    expect(checkRuleDocument([], object)[0]).toMatch(/^BASELINE_UNPARSEABLE/);
    expect(checkRuleDocument('x', object)[0]).toMatch(/^BASELINE_UNPARSEABLE/);
    expect(checkRuleDocument({ a: '[MaxDepth]' }, object)[0]).toMatch(/^BASELINE_TRUNCATED/);
    expect(checkRuleDocument({ a: { __class: 'Map' } }, object)[0]).toMatch(
      /^BASELINE_NOT_PLAIN_JSON/,
    );
    expect(checkRuleDocument({ a: Number.NaN }, object)[0]).toMatch(/^BASELINE_NOT_PLAIN_JSON/);
    expect(checkRuleDocument({}, object)[0]).toMatch(/^BASELINE_EMPTY/);
    expect(checkRuleDocument({}, { ...object, allowEmpty: true })).toEqual([]);
    expect(
      checkRuleDocument([], { kind: 'array', allowEmpty: false, role: 'PROPOSED' })[0],
    ).toMatch(/^PROPOSED_EMPTY/);
    expect(checkRuleDocument({ a: 1 }, object)).toEqual([]);
  });
});

describe('unwrapRuleConfiguration / proposeRuleDocument', () => {
  it('unwraps only the documented { config, name } shape', () => {
    expect(unwrapRuleConfiguration({ config: { a: 1 }, name: 'Default' })).toEqual({
      document: { a: 1 },
      name: 'Default',
      wrapped: true,
    });
    expect(unwrapRuleConfiguration({ config: { a: 1 }, other: 2 })).toEqual({
      document: { config: { a: 1 }, other: 2 },
      wrapped: false,
    });
    expect(unwrapRuleConfiguration({ a: 1 })).toEqual({ document: { a: 1 }, wrapped: false });
    expect(unwrapRuleConfiguration(null)).toBeUndefined();
  });

  it('applies a patch or copies a replacement', () => {
    const baseline = { Track: { min: 6 } };
    expect(proposeRuleDocument({ baseline, patch: { Track: { min: 8 } } })).toEqual({
      Track: { min: 8 },
    });
    const replace = [{ name: 'GND' }];
    const proposed = proposeRuleDocument({ baseline: [], replace });
    expect(proposed).toEqual(replace);
    expect(proposed).not.toBe(replace);
  });
});
