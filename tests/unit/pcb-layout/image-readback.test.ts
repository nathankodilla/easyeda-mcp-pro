import { describe, expect, it } from 'vitest';
import { imageReadBackProblems } from '../../../src/pcb-layout/image-readback.js';

const base = { x: 10, y: 20, layer: 3 };

describe('imageReadBackProblems (R2 F10)', () => {
  it('accepts a read-back equal to every requested field', () => {
    const readBack = { ...base, width: 400, height: 200, rotation: -90, mirror: true, lock: false };
    expect(
      imageReadBackProblems(
        { ...base, width: 400, height: 200, rotation: 270, mirror: true, lock: false },
        readBack,
      ),
    ).toEqual([]);
  });

  it('ignores fields that were not requested', () => {
    expect(imageReadBackProblems(base, { ...base, width: 1, mirror: false })).toEqual([]);
  });

  it('reports mismatched width, height and mirror', () => {
    const problems = imageReadBackProblems(
      { ...base, width: 400, height: 200, mirror: true },
      { ...base, width: 380, height: 200, mirror: false },
    );
    expect(problems).toEqual([
      'READ_BACK_MISMATCH: width is 380, requested 400.',
      'READ_BACK_MISMATCH: mirror is false, requested true.',
    ]);
  });

  it('reports unreported requested fields and a missing read-back', () => {
    expect(imageReadBackProblems({ ...base, height: 5 }, { ...base, height: null })).toEqual([
      'READ_BACK_FIELD_MISSING: requested height was not reported.',
    ]);
    expect(imageReadBackProblems(base, undefined)).toEqual([
      'READ_BACK_MISSING: the created image state was not reported.',
    ]);
  });
});
