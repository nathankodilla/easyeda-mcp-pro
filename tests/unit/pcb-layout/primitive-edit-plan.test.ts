import { describe, expect, it } from 'vitest';
import {
  PRIMITIVE_PROPERTY_SCHEMAS,
  checkPadPairReadBack,
  classifyDeletion,
  compareEdit,
  diffNameSets,
  dimensionCoordinateProblem,
  fieldVerdict,
  isFillLayer,
  isLineLayer,
  normalizeNetlistText,
  normalizePadPairGroups,
  padHoleSchema,
  padHoleTuple,
  padPairGroupsEqual,
  padShapeSchema,
  padShapeTuple,
  planPadPairStep,
  polygonSourceOf,
  preflightPadPair,
  PRIMITIVE_PROPERTY_SCHEMAS,
  requestedStateEqual,
  restoreProperties,
  stateKey,
  toNativeProperties,
  validateDeleteRequest,
  validatePadPairRequest,
  valuesMatch,
} from '../../../src/pcb-layout/primitive-edit-plan.js';

describe('primitive edit property schemas', () => {
  it('limits component edits to lock, BOM and identity fields', () => {
    const schema = PRIMITIVE_PROPERTY_SCHEMAS.component;
    expect(schema.safeParse({ designator: 'R1', addIntoBom: false }).success).toBe(true);
    expect(schema.safeParse({ manufacturer: null, supplierId: 'C123' }).success).toBe(true);
    expect(schema.safeParse({ x: 10 }).success).toBe(false);
    expect(schema.safeParse({ otherProperty: {} }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
  });

  it('validates layers and angles per kind', () => {
    expect(PRIMITIVE_PROPERTY_SCHEMAS.line.safeParse({ layer: 12 }).success).toBe(false);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.line.safeParse({ layer: 11 }).success).toBe(true);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.arc.safeParse({ arcAngle: 360 }).success).toBe(false);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.region.safeParse({ ruleType: [3] }).success).toBe(false);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.region.safeParse({ ruleType: [2, 9] }).success).toBe(true);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.fill.safeParse({ fillMode: 1 }).success).toBe(false);
    expect(
      PRIMITIVE_PROPERTY_SCHEMAS.dimension.safeParse({ coordinateSet: [1, 2, 3] }).success,
    ).toBe(false);
    expect(PRIMITIVE_PROPERTY_SCHEMAS.via.safeParse({ viaType: 3 }).success).toBe(false);
    expect(isLineLayer(56)).toBe(true);
    expect(isFillLayer(12)).toBe(true);
    expect(isFillLayer(11)).toBe(false);
  });
});

describe('dimensionCoordinateProblem (R3 #19)', () => {
  const six = [0, 0, 1, 1, 2, 2];
  const eight = [0, 0, 1, 1, 2, 2, 3, 3];

  it('validates the count against the patch type, else the existing type', () => {
    expect(
      dimensionCoordinateProblem({ dimensionType: 'Length Dimension', coordinateSet: six }),
    ).toMatch(/^DIMENSION_COORDINATES_INVALID/);
    expect(
      dimensionCoordinateProblem({ dimensionType: 'Length Dimension', coordinateSet: eight }),
    ).toBeUndefined();
    const radius = { DimensionType: 'Radius Dimension', CoordinateSet: six };
    expect(dimensionCoordinateProblem({ coordinateSet: eight }, radius)).toMatch(/INVALID/);
    expect(dimensionCoordinateProblem({ coordinateSet: six }, radius)).toBeUndefined();
    expect(dimensionCoordinateProblem({ dimensionType: 'Length Dimension' }, radius)).toMatch(
      /INVALID/,
    );
    expect(dimensionCoordinateProblem({ lineWidth: 5 } as never, radius)).toBeUndefined();
  });

  it('refuses when the effective type or existing set is unreadable', () => {
    expect(dimensionCoordinateProblem({ coordinateSet: six })).toMatch(/^DIMENSION_TYPE_UNKNOWN/);
    expect(
      dimensionCoordinateProblem({ coordinateSet: six }, { DimensionType: 'constructor' }),
    ).toMatch(/^DIMENSION_TYPE_UNKNOWN/);
    expect(
      dimensionCoordinateProblem({ dimensionType: 'Radius Dimension' }, { CoordinateSet: null }),
    ).toMatch(/^DIMENSION_COORDINATES_UNREADABLE/);
  });
});

describe('pad tuples', () => {
  it('builds TPCB_PrimitivePadShape tuples with RECT corner as a ratio', () => {
    expect(padShapeTuple(padShapeSchema.parse({ type: 'rect', width: 60, height: 40 }))).toEqual([
      'RECT',
      60,
      40,
      0,
    ]);
    expect(
      padShapeTuple(padShapeSchema.parse({ type: 'rect', width: 60, height: 40, cornerRatio: 50 })),
    ).toEqual(['RECT', 60, 40, 50]);
    expect(padShapeTuple({ type: 'oval', width: 80, height: 50 })).toEqual(['OVAL', 80, 50]);
    expect(padShapeTuple({ type: 'regular_polygon', diameter: 50, sides: 6 })).toEqual([
      'NGON',
      50,
      6,
    ]);
    expect(
      padShapeSchema.safeParse({ type: 'rect', width: 1, height: 1, cornerRatio: 101 }).success,
    ).toBe(false);
  });

  it('builds hole tuples: SLOT is width then overall length', () => {
    expect(padHoleTuple({ type: 'round', diameter: 35 })).toEqual(['ROUND', 35]);
    expect(padHoleTuple({ type: 'square', side: 30 })).toEqual(['RECT', 30]);
    expect(padHoleTuple({ type: 'slot', width: 20, length: 60 })).toEqual(['SLOT', 20, 60]);
    expect(padHoleTuple({ type: 'round_rect', width: 20, length: 40, cornerRadius: 5 })).toEqual([
      'ROUND_RECT',
      20,
      40,
      5,
    ]);
    expect(padHoleSchema.safeParse({ type: 'slot', width: 60, length: 20 }).success).toBe(false);
    expect(
      padHoleSchema.safeParse({ type: 'round_rect', width: 20, length: 40, cornerRadius: 11 })
        .success,
    ).toBe(false);
  });

  it('converts modify properties to native shapes and tags polygons', () => {
    expect(
      toNativeProperties({
        pad: { type: 'ellipse', width: 10, height: 10 },
        hole: null,
        complexPolygon: ['R', 0, 0, 10, 10, 0, 0],
        net: undefined,
      }),
    ).toEqual({
      pad: ['ELLIPSE', 10, 10],
      hole: null,
      complexPolygon: { $polygon: ['R', 0, 0, 10, 10, 0, 0] },
    });
    // d.ts accepts only IPCB_Polygon for region/pour/fill/polyline: never send a complex one.
    expect(() => toNativeProperties({ polygon: [[0, 0, 'L', 1, 1, 2, 0]] })).toThrow(
      /Multi-contour/,
    );
  });

  it('rejects nested multi-contour sources for region, pour and fill (F7)', () => {
    const nested = [
      ['R', 0, 0, 10, 10, 0, 0],
      ['R', 2, -2, 2, 2, 0, 0],
    ];
    for (const kind of ['region', 'pour', 'fill'] as const) {
      expect(
        PRIMITIVE_PROPERTY_SCHEMAS[kind].safeParse({ complexPolygon: nested }).success,
        kind,
      ).toBe(false);
      expect(
        PRIMITIVE_PROPERTY_SCHEMAS[kind].safeParse({ complexPolygon: nested[0] }).success,
        kind,
      ).toBe(true);
    }
  });

  it('restores a one-contour nested before-state flat and refuses a multi-contour one', () => {
    const one = restoreProperties(['complexPolygon'], {
      ComplexPolygon: { complexPolygon: [['R', 0, 0, 1, 1, 0, 0]] },
    });
    const many = restoreProperties(['complexPolygon'], {
      ComplexPolygon: {
        complexPolygon: [
          ['R', 0, 0, 1, 1, 0, 0],
          ['R', 5, 5, 1, 1, 0, 0],
        ],
      },
    });
    expect(one).toEqual({
      properties: { complexPolygon: { $polygon: ['R', 0, 0, 1, 1, 0, 0] } },
      missing: [],
    });
    expect(many).toEqual({ properties: {}, missing: ['complexPolygon'] });
  });
});

describe('read-back comparison', () => {
  it('matches numbers within 0.01 mil, angles modulo 360 and blanks', () => {
    expect(valuesMatch(10, 10.005)).toBe(true);
    expect(valuesMatch(10, 10.02)).toBe(false);
    expect(valuesMatch(0, 360, 'rotation')).toBe(true);
    expect(valuesMatch(-90, 270.004, 'rotation')).toBe(true);
    expect(valuesMatch('', null)).toBe(true);
    expect(valuesMatch(null, '')).toBe(true);
    expect(valuesMatch([2, 5], [5, 2], 'ruleType')).toBe(true);
    expect(valuesMatch(['RECT', 60, 40, 0], ['RECT', 60, 40, 0.001])).toBe(true);
    expect(valuesMatch({ topSolderMask: 2 }, { topSolderMask: 2, bottomSolderMask: 1 })).toBe(true);
  });

  it('grades fields as match, unchanged, mismatch or unverifiable', () => {
    const before = {
      StartX: 0,
      LineWidth: 10,
      ComplexPolygon: { polygon: ['R', 0, 0, 5, 5, 0, 0] },
    };
    expect(fieldVerdict('startX', 5, before, { StartX: 5 })).toBe('match');
    expect(fieldVerdict('startX', 5, before, { StartX: 0 })).toBe('unchanged');
    expect(fieldVerdict('startX', 5, before, { StartX: 7 })).toBe('mismatch');
    const polygon = { $polygon: ['R', 0, 0, 10, 10, 0, 0] };
    expect(
      fieldVerdict('complexPolygon', polygon, before, {
        ComplexPolygon: { complexPolygon: [['R', 0, 0, 10, 10, 0, 0]] },
      }),
    ).toBe('match');
    expect(
      fieldVerdict('complexPolygon', polygon, before, {
        ComplexPolygon: { polygon: [0, 0, 'L', 10, 0, 10, 10, 0, 10] },
      }),
    ).toBe('unverifiable');
    expect(fieldVerdict('complexPolygon', polygon, before, before)).toBe('unchanged');
    expect(fieldVerdict('complexPolygon', polygon, before, { ComplexPolygon: '[MaxDepth]' })).toBe(
      'unverifiable',
    );
  });

  it('summarises a comparison and checks post equals pre', () => {
    const result = compareEdit(
      { startX: 5, lineWidth: 12 },
      { StartX: 0, LineWidth: 10 },
      {
        StartX: 5,
        LineWidth: 10,
      },
    );
    expect(result.mismatches).toEqual(['lineWidth']);
    expect(requestedStateEqual(['startX'], { StartX: 1 }, { StartX: 1.001 })).toBe(true);
    expect(requestedStateEqual(['net'], { Net: null }, { Net: '' })).toBe(true);
    expect(stateKey('designRuleBlindViaName')).toBe('DesignRuleBlindViaName');
    expect(polygonSourceOf({ __class: 'x' })).toBeUndefined();
  });

  it('builds restore properties from the snapshot and reports what it cannot restore', () => {
    const restored = restoreProperties(['net', 'designator', 'complexPolygon', 'pad', 'x'], {
      Net: null,
      Designator: null,
      ComplexPolygon: { polygon: ['R', 0, 0, 1, 1, 0, 0] },
      Pad: null,
      X: 'ERROR: boom',
    });
    expect(restored.properties).toEqual({
      net: '',
      designator: null,
      complexPolygon: { $polygon: ['R', 0, 0, 1, 1, 0, 0] },
    });
    expect(restored.missing).toEqual(['pad', 'x']);
  });
});

describe('deletion classification', () => {
  it('needs a consistent readable inventory before calling absence a deletion', () => {
    const before = new Set(['a', 'b', 'c']);
    expect(classifyDeletion(['a', 'b'], before, new Set(['c']), new Set()).statuses).toEqual({
      a: 'deleted',
      b: 'deleted',
    });
    expect(classifyDeletion(['a'], before, new Set(['b', 'c', 'a']), new Set()).statuses).toEqual({
      a: 'present',
    });
    const empty = classifyDeletion(['a'], before, new Set(), new Set());
    expect(empty).toEqual({ statuses: { a: 'unreadable' }, inventoryConsistent: false });
    expect(classifyDeletion(['a'], before, undefined, new Set()).statuses).toEqual({
      a: 'unreadable',
    });
    expect(classifyDeletion(['a'], before, new Set(['b', 'c']), new Set(['a'])).statuses).toEqual({
      a: 'present',
    });
  });

  it('validates duplicate ids and expected counts', () => {
    expect(validateDeleteRequest(['a', 'a'], 2)[0]).toContain('DUPLICATE_IDS');
    expect(validateDeleteRequest(['a'], 2)[0]).toContain('EXPECTED_COUNT_MISMATCH');
    expect(validateDeleteRequest(['a', 'b'], 2)).toEqual([]);
  });
});

describe('netlist helpers', () => {
  it('normalises line endings and diffs net sets', () => {
    expect(normalizeNetlistText('a \r\nb\t\r\n')).toBe('a\nb');
    expect(diffNameSets(['GND', 'VCC'], ['GND', 'SIG'])).toEqual({
      added: ['SIG'],
      removed: ['VCC'],
      unchangedCount: 1,
    });
  });
});

describe('pad-pair groups', () => {
  const groups = [{ name: 'g1', padPairs: [['R1:1', 'R1:2']] as Array<[string, string]> }];

  it('normalises native groups and rejects odd shapes', () => {
    expect(normalizePadPairGroups(groups)).toEqual(groups);
    expect(normalizePadPairGroups([{ name: 'x', padPairs: [['a']] }])).toBeUndefined();
    expect(normalizePadPairGroups(null)).toBeUndefined();
  });

  it('validates and preflights requests', () => {
    expect(validatePadPairRequest({ action: 'rename', name: 'g1' })[0]).toContain(
      'MISSING_NEW_NAME',
    );
    expect(validatePadPairRequest({ action: 'add_pairs', name: 'g1', pairs: [] })[0]).toContain(
      'MISSING_PAIRS',
    );
    expect(
      validatePadPairRequest({ action: 'create', name: 'g', pairs: [['a', 'a']] })[0],
    ).toContain('INVALID_PAIR');
    expect(preflightPadPair({ action: 'create', name: 'g1' }, groups)[0]).toContain('GROUP_EXISTS');
    expect(preflightPadPair({ action: 'delete', name: 'nope' }, groups)[0]).toContain(
      'GROUP_NOT_FOUND',
    );
    expect(
      preflightPadPair({ action: 'add_pairs', name: 'g1', pairs: [['R1:2', 'R1:1']] }, groups)[0],
    ).toContain('PAIR_EXISTS');
    expect(
      preflightPadPair({ action: 'remove_pairs', name: 'g1', pairs: [['e0', 'e1']] }, groups)[0],
    ).toContain('PAIR_NOT_FOUND');
  });

  it('plans native steps and checks read-back', () => {
    expect(planPadPairStep({ action: 'rename', name: 'g1', newName: 'g2' })).toEqual({
      path: 'PCB_Drc.modifyPadPairGroupName',
      args: ['g1', 'g2'],
    });
    const added = [
      {
        name: 'g1',
        padPairs: [
          ['R1:1', 'R1:2'],
          ['e0', 'e1'],
        ] as Array<[string, string]>,
      },
    ];
    const req = {
      action: 'add_pairs' as const,
      name: 'g1',
      pairs: [['e1', 'e0']] as Array<[string, string]>,
    };
    expect(checkPadPairReadBack(req, groups, added)).toEqual([]);
    expect(checkPadPairReadBack(req, groups, groups)[0]).toContain('differ');
    expect(checkPadPairReadBack({ action: 'delete', name: 'g1' }, groups, groups)[0]).toContain(
      'still present',
    );
    expect(padPairGroupsEqual(groups, [{ name: 'g1', padPairs: [['R1:2', 'R1:1']] }])).toBe(true);
    expect(padPairGroupsEqual(groups, added)).toBe(false);
  });
});

describe('unobservable values never prove equality (review R6 #17)', () => {
  it('requires every requested field to be observable in both snapshots', () => {
    expect(requestedStateEqual(['lineWidth'], {}, {})).toBe(false);
    expect(requestedStateEqual(['lineWidth'], { LineWidth: null }, { LineWidth: null })).toBe(
      false,
    );
    expect(
      requestedStateEqual(['lineWidth'], { LineWidth: 'ERROR: x' }, { LineWidth: 'ERROR: x' }),
    ).toBe(false);
    expect(requestedStateEqual(['lineWidth'], { LineWidth: 10 }, { LineWidth: 10 })).toBe(true);
    // A legitimately nullable field may read back null.
    expect(
      requestedStateEqual(['manufacturer'], { Manufacturer: null }, { Manufacturer: null }),
    ).toBe(true);
  });

  it('grades a hidden or failed read-back field unverifiable, not unchanged or matched', () => {
    expect(fieldVerdict('lineWidth', 12, {}, {})).toBe('unverifiable');
    expect(fieldVerdict('lineWidth', 12, { LineWidth: 10 }, { LineWidth: 'ERROR: x' })).toBe(
      'unverifiable',
    );
    expect(fieldVerdict('manufacturer', null, { Manufacturer: 'A' }, {})).toBe('unverifiable');
  });

  it('never restores from a truncated before value', () => {
    expect(restoreProperties(['lineWidth'], { LineWidth: '[Circular]' }).missing).toEqual([
      'lineWidth',
    ]);
  });
});
