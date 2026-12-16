import { describe, expect, it } from 'vitest';
import {
  buildFanoutOptions,
  checkClearRoutingReadBack,
  checkCustomLayerReadBack,
  checkDiffPairReadBack,
  checkFanoutReadBack,
  checkNetGroupReadBack,
  copperLayerState,
  countCopperLayers,
  countCopperTrackRows,
  freshCustomLayerProblems,
  isCopperLayerId,
  normalizeCopperLayerCount,
  normalizeDiffPairs,
  normalizeLayers,
  normalizeNetGroups,
  planDiffPairSteps,
  planNetGroupSteps,
  preflightCopperLayerChange,
  preflightCustomLayer,
  preflightDiffPair,
  preflightNetGroup,
  validateCopperLayerTarget,
  type NetGroupRequest,
} from '../../../src/pcb-layout/net-group-plan.js';

describe('net group planning', () => {
  it('maps each action to the matching native call for both kinds', () => {
    const base = { name: 'G', nets: ['A'], newName: 'H' };
    const paths = (kind: NetGroupRequest['kind'], action: NetGroupRequest['action']) =>
      planNetGroupSteps({ kind, action, ...base }).map((s) => s.path);
    expect(paths('net_class', 'create')).toEqual(['PCB_Drc.createNetClass']);
    expect(paths('net_class', 'rename')).toEqual(['PCB_Drc.modifyNetClassName']);
    expect(paths('equal_length_group', 'remove_nets')).toEqual([
      'PCB_Drc.removeNetFromEqualLengthNetGroup',
    ]);
    expect(paths('equal_length_group', 'delete')).toEqual(['PCB_Drc.deleteEqualLengthNetGroup']);
  });

  it('copies net arrays and defaults color to null', () => {
    const nets = ['A'];
    const [step] = planNetGroupSteps({ kind: 'net_class', action: 'create', name: 'G', nets });
    expect(step?.args).toEqual(['G', ['A'], null]);
    expect(step?.args[1]).not.toBe(nets);
  });

  it('normalises only well-formed group lists', () => {
    expect(normalizeNetGroups([{ name: 'a', nets: ['x'], color: null }])).toEqual([
      { name: 'a', nets: ['x'] },
    ]);
    expect(normalizeNetGroups([{ name: 'a', nets: [1] }])).toBeUndefined();
    expect(normalizeNetGroups({})).toBeUndefined();
  });

  it('preflights against existing groups and known nets', () => {
    const existing = [{ name: 'P', nets: ['A'] }];
    const req = (r: Partial<NetGroupRequest>): NetGroupRequest => ({
      kind: 'net_class',
      action: 'create',
      name: 'N',
      ...r,
    });
    expect(preflightNetGroup(req({ nets: ['A'] }), existing, ['A'])).toEqual([]);
    expect(preflightNetGroup(req({ nets: ['Z'] }), existing, ['A'])[0]).toContain('UNKNOWN_NET');
    expect(preflightNetGroup(req({ name: 'P' }), existing, ['A'])[0]).toContain('GROUP_EXISTS');
    expect(preflightNetGroup(req({ action: 'delete', name: 'Q' }), existing, [])[0]).toContain(
      'GROUP_NOT_FOUND',
    );
    expect(
      preflightNetGroup(req({ action: 'rename', name: 'P', newName: 'P' }), existing, []).join(),
    ).toContain('NO_CHANGE');
  });

  it('does not reserve the default name for equal-length groups', () => {
    const problems = preflightNetGroup(
      { kind: 'equal_length_group', action: 'create', name: 'default', nets: [] },
      [],
      [],
    );
    expect(problems).toEqual([]);
  });

  it('checks read-back for every action', () => {
    const before = [{ name: 'P', nets: ['A', 'B'] }];
    const mk = (action: NetGroupRequest['action'], extra: Partial<NetGroupRequest> = {}) =>
      ({ kind: 'net_class', action, name: 'P', ...extra }) as NetGroupRequest;
    expect(checkNetGroupReadBack(mk('delete'), before, [])).toEqual([]);
    expect(checkNetGroupReadBack(mk('delete'), before, before)).toHaveLength(1);
    expect(
      checkNetGroupReadBack(mk('remove_nets', { nets: ['A'] }), before, [
        { name: 'P', nets: ['B'] },
      ]),
    ).toEqual([]);
    expect(
      checkNetGroupReadBack(mk('add_nets', { nets: ['C'] }), before, [
        { name: 'P', nets: ['A', 'B', 'C'] },
      ]),
    ).toEqual([]);
    expect(checkNetGroupReadBack(mk('add_nets', { nets: ['C'] }), before, before)).toHaveLength(1);
    expect(
      checkNetGroupReadBack(mk('rename', { newName: 'Q' }), before, [
        { name: 'Q', nets: ['A', 'B'] },
      ]),
    ).toEqual([]);
    expect(
      checkNetGroupReadBack(mk('rename', { newName: 'Q' }), before, [{ name: 'Q', nets: ['A'] }]),
    ).toContain('Member nets changed during rename.');
    expect(checkNetGroupReadBack(mk('create', { name: 'Z', nets: ['A'] }), before, before)).toEqual(
      ['"Z" is not present after create.'],
    );
  });
});

describe('differential pair planning', () => {
  it('maps actions to native calls', () => {
    expect(
      planDiffPairSteps({ action: 'create', name: 'U', positiveNet: 'P', negativeNet: 'N' }),
    ).toEqual([{ path: 'PCB_Drc.createDifferentialPair', args: ['U', 'P', 'N'] }]);
    expect(planDiffPairSteps({ action: 'set_nets', name: 'U', negativeNet: 'M' })).toEqual([
      { path: 'PCB_Drc.modifyDifferentialPairNegativeNet', args: ['U', 'M'] },
    ]);
    expect(planDiffPairSteps({ action: 'rename', name: 'U', newName: 'V' })[0]?.path).toBe(
      'PCB_Drc.modifyDifferentialPairName',
    );
  });

  it('normalises arrays and records, rejecting malformed entries', () => {
    const item = { name: 'U', positiveNet: 'P', negativeNet: 'N' };
    expect(normalizeDiffPairs([item])).toEqual([item]);
    expect(normalizeDiffPairs({ U: { positiveNet: 'P', negativeNet: 'N' } })).toEqual([item]);
    expect(normalizeDiffPairs([{ name: 'U' }])).toBeUndefined();
    expect(normalizeDiffPairs('x')).toBeUndefined();
  });

  it('preflights and checks read-back', () => {
    const pairs = [{ name: 'U', positiveNet: 'P', negativeNet: 'N' }];
    expect(
      preflightDiffPair(
        { action: 'create', name: 'V', positiveNet: 'P', negativeNet: 'Q' },
        pairs,
        ['P', 'Q', 'N'],
      ).join(),
    ).toContain('NET_IN_OTHER_PAIR');
    expect(preflightDiffPair({ action: 'delete', name: 'X' }, pairs, [])[0]).toContain(
      'PAIR_NOT_FOUND',
    );
    expect(preflightDiffPair({ action: 'delete', name: 'U' }, pairs, [])).toEqual([]);
    expect(checkDiffPairReadBack({ action: 'delete', name: 'U' }, pairs, [])).toEqual([]);
    expect(
      checkDiffPairReadBack({ action: 'set_nets', name: 'U', positiveNet: 'Q' }, pairs, pairs),
    ).toEqual(['positiveNet is "P", expected "Q".']);
    expect(
      checkDiffPairReadBack({ action: 'rename', name: 'U', newName: 'V' }, pairs, [
        { name: 'V', positiveNet: 'P', negativeNet: 'N' },
      ]),
    ).toEqual([]);
  });
});

describe('layer planning', () => {
  const layers = normalizeLayers([
    { id: 1, name: 'Top', type: 'SIGNAL', layerStatus: 1 },
    { id: 2, name: 'Bottom', type: 'SIGNAL', layerStatus: 1 },
    { id: 15, name: 'Inner1', type: 'SIGNAL', layerStatus: 0 },
    { id: 71, name: 'C1', type: 'CUSTOM', layerStatus: 1 },
  ])!;

  it('counts only enabled copper layers', () => {
    expect(countCopperLayers(layers)).toBe(2);
    expect(normalizeLayers([{ id: 'x' }])).toBeUndefined();
  });

  it('counts enabled internal-plane (PLANE) copper layers and ignores non-copper ids', () => {
    const sixWithPlanes = normalizeLayers([
      { id: 1, name: 'Top', type: 'SIGNAL', layerStatus: 1 },
      { id: 2, name: 'Bottom', type: 'SIGNAL', layerStatus: 1 },
      { id: 15, name: 'GND', type: 'PLANE', layerStatus: 1 },
      { id: 16, name: 'PWR', type: 'PLANE', layerStatus: 2 },
      { id: 17, name: 'In3', type: 'SIGNAL', layerStatus: 1 },
      { id: 44, name: 'In30', type: 'PLANE', layerStatus: 1 },
      { id: 18, name: 'Off', type: 'PLANE', layerStatus: 0 },
      { id: 72, name: 'C2', type: 'CUSTOM', layerStatus: 1 },
      { id: 3, name: 'Silk', type: 'SILKSCREEN', layerStatus: 1 },
    ])!;
    expect(countCopperLayers(sixWithPlanes)).toBe(6);
    expect(preflightCopperLayerChange(countCopperLayers(sixWithPlanes), 4, false)[0]).toContain(
      'REDUCTION_NOT_ACKNOWLEDGED',
    );
    expect([1, 2, 15, 30, 44].every(isCopperLayerId)).toBe(true);
    expect([3, 11, 12, 14, 45, 71, 15.5].some(isCopperLayerId)).toBe(false);
  });

  it('rejects layer statuses outside EPCB_LayerStatus (0, 1, 2) (review R7 #21)', () => {
    const row = (id: number, layerStatus: unknown) => ({
      id,
      name: `L${id}`,
      type: 'SIGNAL',
      layerStatus,
    });
    // The reproduced fallback: copper 1, 2, 15, 16 with invalid inner statuses of 99.
    expect(normalizeLayers([row(1, 1), row(2, 1), row(15, 99), row(16, 99)])).toBeUndefined();
    for (const bad of [-1, 3, 1.5, NaN, '1', null, true]) {
      expect(normalizeLayers([row(1, 1), row(2, bad)]), String(bad)).toBeUndefined();
    }
    expect(normalizeLayers([row(1, 1), row(2, 2), row(15, 0)])).toHaveLength(3);
  });

  it('rejects layer types outside EPCB_LayerType and contradictory id/type pairs (review R8 #20)', () => {
    const row = (id: number, type: unknown, layerStatus = 1) => ({
      id,
      name: `L${id}`,
      type,
      layerStatus,
    });
    // The reproduced fallback: outer copper 1, 2 and enabled inner 15, 16 with invalid types.
    expect(
      normalizeLayers([row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(15, 'BOGUS'), row(16, 'BOGUS')]),
    ).toBeUndefined();
    const contradictions: unknown[][] = [
      [row(1, 'PLANE'), row(2, 'SIGNAL')], // outer copper is SIGNAL only
      [row(1, 'SIGNAL'), row(2, 'SILKSCREEN')], // a copper id with a non-copper type
      [row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(15, 'CUSTOM')],
      [row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(72, 'SIGNAL')], // a copper type off copper ids
      [row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(3, 'PLANE')],
      [row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(15, 'signal')],
      [row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(15, null)],
    ];
    for (const rows of contradictions) {
      expect(normalizeLayers(rows), JSON.stringify(rows)).toBeUndefined();
    }
    // Disabled inner layers still need a valid inner type.
    expect(
      normalizeLayers([row(1, 'SIGNAL'), row(2, 'SIGNAL'), row(15, 'BOGUS', 0)]),
    ).toBeUndefined();
    expect(
      normalizeLayers([
        row(1, 'SIGNAL'),
        row(2, 'SIGNAL'),
        row(15, 'PLANE'),
        row(16, 'SIGNAL', 0),
        row(3, 'SILKSCREEN'),
        row(5, 'SOLDER_MASK'),
        row(7, 'PASTE_MASK'),
        row(9, 'ASSEMBLY'),
        row(11, 'OTHER'),
        row(71, 'CUSTOM'),
      ]),
    ).toHaveLength(10);
  });

  it('derives a fallback copper count only from a plausible, complete stack-up', () => {
    const row = (id: number, layerStatus = 1, type = 'SIGNAL') => ({
      id,
      name: `L${id}`,
      type,
      layerStatus,
    });
    const state = (rows: unknown[]) => copperLayerState(normalizeLayers(rows)!, undefined);
    expect(state([row(1), row(2), row(15), row(16), row(17, 0)])).toMatchObject({
      copperLayerCount: 4,
      source: 'getAllLayers',
    });
    const implausible: unknown[][] = [
      [],
      [row(3, 1, 'SILKSCREEN')],
      [row(1), row(15), row(16)],
      [row(1), row(2, 0)],
      [row(1), row(2), row(15)],
    ];
    for (const rows of implausible) {
      expect(() => state(rows), JSON.stringify(rows)).toThrow(/plausible/);
    }
    // Contradictory copper evidence never reaches the count: the list is unreadable.
    expect(normalizeLayers([row(1, 1, 'OTHER'), row(2)])).toBeUndefined();
    // The native counter still wins when it answered.
    expect(copperLayerState([], 6)).toMatchObject({
      copperLayerCount: 6,
      source: 'getTheNumberOfCopperLayers',
    });
  });

  it('accepts only a plausible native copper layer count', () => {
    expect(normalizeCopperLayerCount(6)).toBe(6);
    for (const bad of [0, 33, 2.5, '4', undefined, null]) {
      expect(normalizeCopperLayerCount(bad)).toBeUndefined();
    }
  });

  it('validates the target count', () => {
    for (const bad of [1, 3, 5, 34, 2.5, Number.NaN]) {
      expect(validateCopperLayerTarget(bad)).toHaveLength(1);
    }
    for (const good of [2, 4, 16, 32]) expect(validateCopperLayerTarget(good)).toEqual([]);
    expect(preflightCopperLayerChange(4, 2, false)[0]).toContain('REDUCTION_NOT_ACKNOWLEDGED');
    expect(preflightCopperLayerChange(4, 2, true)).toEqual([]);
    expect(preflightCopperLayerChange(4, 4, true)[0]).toContain('NO_CHANGE');
  });

  it('preflights and verifies custom layers', () => {
    expect(preflightCustomLayer('Top', layers)[0]).toContain('LAYER_NAME_EXISTS');
    expect(preflightCustomLayer(undefined, layers)).toEqual([]);
    const after = [...layers, { id: 72, name: 'Notes', type: 'CUSTOM', layerStatus: 1 }];
    expect(checkCustomLayerReadBack(layers, after, 72, 'Notes')).toEqual([]);
    expect(checkCustomLayerReadBack(layers, after, 72, 'Other')).toHaveLength(1);
    expect(checkCustomLayerReadBack(layers, layers, 72, undefined)).toEqual([
      'Layer 72 is not present after creation.',
    ]);
  });
});

describe('fanout and routing helpers', () => {
  it('builds options with only supplied fields', () => {
    expect(
      buildFanoutOptions({
        componentIds: ['a'],
        fanoutType: 'BGA',
        operationType: undefined,
        via: { type: 'Through', sizeType: 'FollowRule', blindName: undefined },
      }),
    ).toEqual({
      componentIds: ['a'],
      fanoutType: 'BGA',
      via: { type: 'Through', sizeType: 'FollowRule' },
    });
  });

  it('checks fanout and clear-routing read-back', () => {
    const a = { tracks: 1, vias: 1 };
    expect(checkFanoutReadBack('Add', a, { tracks: 1, vias: 3 })).toEqual([]);
    expect(checkFanoutReadBack('Add', a, a)).toHaveLength(1);
    expect(checkFanoutReadBack('Remove', a, { tracks: 0, vias: 1 })).toEqual([]);
    expect(checkClearRoutingReadBack(a, { tracks: 0, vias: 0 })).toEqual([]);
    expect(checkClearRoutingReadBack(a, a)).toHaveLength(2);
    expect(checkClearRoutingReadBack({ tracks: 0, vias: 2 }, { tracks: 0, vias: 0 })).toEqual([]);
  });

  it('counts copper track rows only, keeping rows with an unreadable layer', () => {
    expect(
      countCopperTrackRows([
        { layer: 1 },
        { layer: 2 },
        { layer: 20 },
        { layer: 3 },
        { layer: 11 },
        { layer: 13 },
        { layer: undefined },
        null,
      ]),
    ).toBe(5);
  });
});

describe('codex-r6 #8/#18: layer and group inventory evidence', () => {
  const top = { id: 1, name: 'Top', type: 'SIGNAL', layerStatus: 1 };
  const bottom = { id: 2, name: 'Bottom', type: 'SIGNAL', layerStatus: 1 };

  it('rejects duplicate, non-integer or status-less layer entries', () => {
    expect(normalizeLayers([top, bottom])).toHaveLength(2);
    expect(normalizeLayers([top, bottom, top, bottom])).toBeUndefined();
    expect(normalizeLayers([{ ...top, id: 1.5 }])).toBeUndefined();
    expect(normalizeLayers([{ id: 1, name: 'Top', type: 'SIGNAL' }])).toBeUndefined();
  });

  it('rejects blank or repeated group and pair names', () => {
    expect(normalizeNetGroups([{ name: 'A', nets: [] }])).toHaveLength(1);
    expect(
      normalizeNetGroups([
        { name: 'A', nets: [] },
        { name: 'A', nets: ['X'] },
      ]),
    ).toBeUndefined();
    expect(normalizeNetGroups([{ name: ' ', nets: [] }])).toBeUndefined();
    const pair = { name: 'P', positiveNet: 'a', negativeNet: 'b' };
    expect(normalizeDiffPairs([pair, pair])).toBeUndefined();
  });

  it('judges a returned custom layer id against the baseline before any read', () => {
    const before = normalizeLayers([top, { id: 71, name: 'old', type: 'CUSTOM', layerStatus: 1 }])!;
    expect(freshCustomLayerProblems(before, 71)[0]).toContain('already existed');
    for (const bad of [5, 101, 72.5, '72', null, undefined]) {
      expect(freshCustomLayerProblems(before, bad)[0]).toContain('not a custom layer id');
    }
    expect(freshCustomLayerProblems(before, 72)).toEqual([]);
    expect(freshCustomLayerProblems(before, 72, before)[0]).toContain('not present');
    const after = [...before, { id: 72, name: 'Custom72', type: 'CUSTOM', layerStatus: 1 }];
    expect(freshCustomLayerProblems(before, 72, after)).toEqual([]);
    expect(checkCustomLayerReadBack(before, after, 71, undefined)[0]).toContain('already existed');
  });
});
