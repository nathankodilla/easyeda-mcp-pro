import { describe, expect, it, vi } from 'vitest';
import {
  createLibraryEditorOperations,
  expectedWizardCount,
} from '../src/library-editor-operations.js';
import { checkFocus, editorKindOf, focusMatches } from '../src/library-editor-focus.js';
import { FOOTPRINT_PRIMITIVES } from '../src/footprint-editor-primitives.js';
import { SYMBOL_PRIMITIVES } from '../src/symbol-editor-primitives.js';

type Primitive = { primitiveId: string; state: Record<string, unknown> };
type Native = (...args: unknown[]) => unknown;

const FOOTPRINT_DOC = {
  documentType: 4,
  uuid: 'fp1',
  tabId: 'tab-1',
  parentLibraryUuid: 'lib1',
};
const SYMBOL_DOC = { documentType: 2, uuid: 'sym1', tabId: 'tab-2', parentLibraryUuid: 'lib1' };
const FOOTPRINT_TARGET = { kind: 'footprint', uuid: 'fp1', libraryUuid: 'lib1' };
const SYMBOL_TARGET = { kind: 'symbol', uuid: 'sym1', libraryUuid: 'lib1' };

const CLASSES = [
  'PCB_PrimitivePad',
  'PCB_PrimitiveLine',
  'PCB_PrimitiveArc',
  'PCB_PrimitiveString',
  'PCB_PrimitiveRegion',
  'SCH_PrimitivePin',
  'SCH_PrimitiveRectangle',
  'SCH_PrimitiveText',
  'SCH_PrimitiveCircle',
  'SCH_PrimitivePolygon',
];

function stateFor(cls: string, args: unknown[]): Record<string, unknown> {
  if (cls === 'PCB_PrimitivePad') {
    return {
      PadNumber: args[1],
      X: args[2],
      Y: args[3],
      Layer: args[0],
      Pad: args[5],
      Hole: args[7],
      HoleRotation: args[10],
    };
  }
  if (cls === 'SCH_PrimitivePin') return { PinNumber: args[2], X: args[0], Y: args[1] };
  return { Layer: args[1] };
}

function bridgeError(code: string, message: string, suggestion: string): Error {
  return Object.assign(new Error(message), { code, suggestion });
}

function makeRuntime(initialFocus: Record<string, unknown> | undefined = FOOTPRINT_DOC) {
  let focus = initialFocus;
  let next = 1;
  const store = new Map<string, Map<string, Primitive>>(CLASSES.map((cls) => [cls, new Map()]));
  const natives: Record<string, Native> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => focus,
    'LIB_Footprint.generateFootprintByWizard': () => true,
    'LIB_Symbol.generateSymbolByWizard': () => true,
    'PCB_Document.save': () => true,
    'SCH_Document.save': () => true,
  };
  for (const cls of CLASSES) {
    const items = store.get(cls)!;
    natives[`${cls}.create`] = (...args: unknown[]) => {
      const primitive = { primitiveId: `${cls}-${next++}`, state: stateFor(cls, args) };
      items.set(primitive.primitiveId, primitive);
      return primitive;
    };
    natives[`${cls}.delete`] = (ids: unknown) => {
      for (const id of ids as string[]) items.delete(id);
      return true;
    };
    natives[`${cls}.getAll`] = () => [...items.values()];
  }
  const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
    const native = natives[paths[0]];
    if (!native) throw bridgeError('METHOD_NOT_FOUND', `No EasyEDA API for ${paths[0]}`, '');
    return native(...args);
  });
  const operations = createLibraryEditorOperations({
    callFirst,
    readFirstPath: <T>(paths: readonly string[]) => natives[paths[0]] as T | undefined,
    createBridgeError: bridgeError,
    extractPrimitiveId: (value) => String((value as Primitive | undefined)?.primitiveId ?? ''),
    readState: (obj, key) => (obj as Primitive | undefined)?.state?.[key],
    isRecord: (value): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null,
  });
  const calls = (suffix: string) =>
    callFirst.mock.calls.filter(([paths]) => String(paths[0]).endsWith(suffix));
  return {
    operations,
    callFirst,
    natives,
    store,
    calls,
    setFocus: (value: Record<string, unknown> | undefined) => {
      focus = value;
    },
  };
}

const smdPad = {
  kind: 'pad',
  layer: 1,
  number: '1',
  x: 10,
  y: 20,
  rotation: 90,
  pad: ['RECT', 60, 40, 0],
  hole: null,
  plated: false,
};
const thtPad = {
  kind: 'pad',
  layer: 12,
  number: '2',
  x: 100,
  y: 0,
  rotation: 0,
  pad: ['ELLIPSE', 80, 80],
  hole: ['ROUND', 35],
  plated: true,
};
const silkLine = { kind: 'line', layer: 3, x1: 0, y1: 0, x2: 50, y2: 0, width: 6 };

function addFootprint(primitives: unknown[]) {
  return { ...FOOTPRINT_TARGET, operation: 'add_primitives', primitives };
}

describe('library editor focus guard', () => {
  it('requires documentType, uuid and parent library to all match', async () => {
    expect(editorKindOf(FOOTPRINT_DOC)).toBe('footprint');
    expect(editorKindOf(SYMBOL_DOC)).toBe('symbol');
    expect(editorKindOf({ documentType: 3 })).toBeUndefined();
    // Review L5: every EDMT symbol editor type maps to symbol, consistent with catalog.ts.
    for (const documentType of [2, 17, 18, 19, 20, 21, 22, 25]) {
      expect(editorKindOf({ documentType })).toBe('symbol');
    }
    for (const documentType of [31, 7, 32, 1, 12, 15]) {
      expect(editorKindOf({ documentType })).toBeUndefined();
    }
    expect(focusMatches({ ...SYMBOL_DOC, documentType: 18 }, SYMBOL_TARGET as never)).toBe(true);
    const target = { kind: 'footprint' as const, uuid: 'fp1', libraryUuid: 'lib1' };
    expect(focusMatches(FOOTPRINT_DOC, target)).toBe(true);
    expect(focusMatches({ ...FOOTPRINT_DOC, parentLibraryUuid: 'lib2' }, target)).toBe(false);
    expect(focusMatches({ ...FOOTPRINT_DOC, documentType: 3 }, target)).toBe(false);
    expect(focusMatches(null, target)).toBe(false);
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(checkFocus(failing, target)).resolves.toEqual({
      ok: false,
      document: null,
      error: 'boom',
    });
  });
});

describe('library editor primitive tables', () => {
  it('maps footprint descriptors onto the exact native create signatures', () => {
    // create(layer, padNumber, x, y, rotation, pad, net, hole, holeOffsetX, holeOffsetY,
    //        holeRotation, metallization, padType)
    expect(FOOTPRINT_PRIMITIVES.pad.args(smdPad)).toEqual([
      1,
      '1',
      10,
      20,
      90,
      ['RECT', 60, 40, 0],
      '',
      null,
      0,
      0,
      0,
      false,
      0,
    ]);
    expect(FOOTPRINT_PRIMITIVES.line.args(silkLine)).toEqual(['', 3, 0, 0, 50, 0, 6, false]);
    expect(
      FOOTPRINT_PRIMITIVES.arc.args({ ...silkLine, kind: 'arc', angle: 90, width: 5 }),
    ).toEqual(['', 3, 0, 0, 50, 0, 90, 5, 1, false]);
    expect(
      FOOTPRINT_PRIMITIVES.text.args({
        layer: 3,
        x: 1,
        y: 2,
        text: 'U1',
        fontSize: 45,
        lineWidth: 6,
        alignMode: 5,
        rotation: 0,
      }),
    ).toEqual([3, 1, 2, 'U1', 'default', 45, 6, 5, 0, false, 0, false, false]);
    expect(() => FOOTPRINT_PRIMITIVES.pad.args({ ...smdPad, layer: 3 })).toThrow('layer');
    expect(() => FOOTPRINT_PRIMITIVES.pad.args({ ...smdPad, pad: ['RECT'] })).toThrow('pad');
  });

  it('maps symbol descriptors onto the exact native create signatures', () => {
    expect(
      SYMBOL_PRIMITIVES.pin.args({
        x: 0,
        y: 10,
        number: '1',
        name: 'VCC',
        rotation: 180,
        length: 20,
        shape: 'Clock',
        type: 'Power',
      }),
    ).toEqual([0, 10, '1', 'VCC', 180, 20, null, 'Clock', 'Power']);
    expect(SYMBOL_PRIMITIVES.rectangle.args({ x: 0, y: 0, width: 40, height: 60 })).toEqual([
      0,
      0,
      40,
      60,
      undefined,
      undefined,
    ]);
    expect(SYMBOL_PRIMITIVES.text.args({ x: 1, y: 2, text: 'A', fontSize: 7 })).toEqual([
      1,
      2,
      'A',
      undefined,
      null,
      null,
      7,
    ]);
    expect(SYMBOL_PRIMITIVES.circle.args({ cx: 1, cy: 2, radius: 3 })).toEqual([1, 2, 3]);
    expect(SYMBOL_PRIMITIVES.polygon.args({ points: [0, 0, 10, 0, 10, 10] })).toEqual([
      [0, 0, 10, 0, 10, 10],
    ]);
    expect(() => SYMBOL_PRIMITIVES.polygon.args({ points: [0, 0, 1] })).toThrow('points');
  });
});

describe('library editor add_primitives', () => {
  it('creates pads with the d.ts argument order and verifies the read-back', async () => {
    const rt = makeRuntime();
    const result = (await rt.operations.editorApply(addFootprint([smdPad, thtPad]))) as Record<
      string,
      unknown
    >;
    expect(rt.callFirst).toHaveBeenCalledWith(
      ['PCB_PrimitivePad.create'],
      1,
      '1',
      10,
      20,
      90,
      ['RECT', 60, 40, 0],
      '',
      null,
      0,
      0,
      0,
      false,
      0,
    );
    expect(rt.callFirst).toHaveBeenCalledWith(
      ['PCB_PrimitivePad.create'],
      12,
      '2',
      100,
      0,
      0,
      ['ELLIPSE', 80, 80],
      '',
      ['ROUND', 35],
      0,
      0,
      0,
      true,
      0,
    );
    expect(result).toMatchObject({
      operation: 'add_primitives',
      writeOutcome: 'applied',
      verified: true,
      errors: [],
      untrackedIds: [],
      focusBefore: FOOTPRINT_DOC,
      focusAfter: FOOTPRINT_DOC,
    });
    expect(result.created).toHaveLength(2);
    expect(rt.calls('.delete')).toHaveLength(0);
  });

  it('rejects a focus mismatch before any native write', async () => {
    const rt = makeRuntime({ ...FOOTPRINT_DOC, uuid: 'other' });
    const result = await rt.operations.editorApply(addFootprint([smdPad]));
    expect(result).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
    expect((result as { errors: string[] }).errors[0]).toMatch(/LIBRARY_EDITOR_FOCUS_MISMATCH/);
    expect(rt.calls('.create')).toHaveLength(0);
    expect(rt.calls('.getAll')).toHaveLength(0);
  });

  it('rejects a symbol tab when a footprint write is requested', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    const result = await rt.operations.editorApply(addFootprint([smdPad]));
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(rt.calls('.create')).toHaveLength(0);
  });

  it('reports unknown and skips compensation when focus changes after a write', async () => {
    const rt = makeRuntime();
    const create = rt.natives['PCB_PrimitivePad.create'];
    rt.natives['PCB_PrimitivePad.create'] = (...args: unknown[]) => {
      rt.setFocus({ ...FOOTPRINT_DOC, uuid: 'fp2' });
      return create(...args);
    };
    const result = await rt.operations.editorApply(addFootprint([smdPad]));
    expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect((result as { errors: string[] }).errors[0]).toMatch(/FOCUS_CHANGED/);
    expect(rt.calls('.delete')).toHaveLength(0);
  });

  it('treats an undefined native create as failure and deletes what it created', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitiveLine.create'] = () => undefined;
    const result = (await rt.operations.editorApply(addFootprint([smdPad, silkLine]))) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({
      writeOutcome: 'not_applied',
      verified: false,
      rollback: 'compensated',
      remainingIds: [],
    });
    expect((result.errors as string[])[0]).toMatch(/NATIVE_CREATE_FAILED: primitives\[1\]/);
    expect(rt.calls('PCB_PrimitivePad.delete')).toEqual([
      [['PCB_PrimitivePad.delete'], ['PCB_PrimitivePad-1']],
    ]);
    expect(rt.store.get('PCB_PrimitivePad')!.size).toBe(0);
  });

  it('compensates a mid-batch native throw', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitiveLine.create'] = () => {
      throw new Error('canvas refused');
    };
    const result = (await rt.operations.editorApply(addFootprint([smdPad, silkLine]))) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
    expect((result.errors as string[])[0]).toMatch(/canvas refused/);
  });

  it('compensates a read-back mismatch', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitivePad.create'] = () => {
      const state = { PadNumber: '9', X: 10, Y: 20, Pad: ['RECT', 60, 40, 0], Hole: null };
      const primitive = { primitiveId: 'pad-x', state };
      rt.store.get('PCB_PrimitivePad')!.set('pad-x', primitive);
      return primitive;
    };
    const result = (await rt.operations.editorApply(addFootprint([smdPad]))) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
    expect(result.errors).toEqual(['READ_BACK_MISMATCH: primitives[0].number']);
  });

  it('reports failed rollback and unknown outcome when deletes do not take effect', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitiveLine.create'] = () => undefined;
    rt.natives['PCB_PrimitivePad.delete'] = () => false;
    const result = await rt.operations.editorApply(addFootprint([smdPad, silkLine]));
    expect(result).toMatchObject({
      writeOutcome: 'unknown',
      rollback: 'failed',
      remainingIds: ['PCB_PrimitivePad-1'],
    });
  });

  it('fails closed when a native create method is missing', async () => {
    const rt = makeRuntime();
    delete rt.natives['PCB_PrimitiveArc.create'];
    const result = await rt.operations.editorApply(
      addFootprint([{ ...silkLine, kind: 'arc', angle: 90 }]),
    );
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect((result as { errors: string[] }).errors[0]).toMatch(
      /NATIVE_API_UNAVAILABLE: PCB_PrimitiveArc.create/,
    );
    expect(rt.calls('.create')).toHaveLength(0);
  });

  it('rejects invalid descriptors before any native call', async () => {
    const rt = makeRuntime();
    await expect(
      rt.operations.editorApply(addFootprint([smdPad, { ...silkLine, width: 'wide' }])),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: /primitives\[1\]\.width/ });
    await expect(rt.operations.editorApply(addFootprint([{ kind: 'pin' }]))).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    await expect(rt.operations.editorApply(addFootprint([]))).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    await expect(
      rt.operations.editorApply({ ...FOOTPRINT_TARGET, uuid: '../x', operation: 'save' }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      rt.operations.editorApply({ ...FOOTPRINT_TARGET, operation: 'delete' }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(rt.callFirst).not.toHaveBeenCalled();
  });

  it('creates symbol pins and verifies pin numbers', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    const result = await rt.operations.editorApply({
      ...SYMBOL_TARGET,
      operation: 'add_primitives',
      primitives: [
        { kind: 'pin', x: 0, y: 0, number: '1', name: 'A', rotation: 0 },
        { kind: 'rectangle', x: 10, y: 10, width: 40, height: 40 },
      ],
    });
    expect(result).toMatchObject({ writeOutcome: 'applied', verified: true });
    expect(rt.callFirst).toHaveBeenCalledWith(
      ['SCH_PrimitivePin.create'],
      0,
      0,
      '1',
      'A',
      0,
      undefined,
      null,
      undefined,
      undefined,
    );
  });
});

describe('library editor wizard and save', () => {
  const wizard = { ...FOOTPRINT_TARGET, operation: 'wizard', params: { type: 'Chip' } };

  it('reports unknown when the footprint wizard returns false (a dialog may be pending)', async () => {
    const rt = makeRuntime();
    rt.natives['LIB_Footprint.generateFootprintByWizard'] = () => false;
    const result = (await rt.operations.editorApply(wizard)) as Record<string, unknown>;
    expect(result).toMatchObject({
      operation: 'wizard',
      writeOutcome: 'unknown',
      verified: false,
      nativeResult: false,
      counts: { before: 0, after: 0 },
    });
    expect((result.errors as string[])[0]).toMatch(
      /^WIZARD_PENDING: .*pending confirmation dialog/,
    );
    expect(rt.callFirst).toHaveBeenCalledWith(['LIB_Footprint.generateFootprintByWizard'], {
      type: 'Chip',
    });
  });

  it('reports not_applied for a false symbol wizard only when both counts were read', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    const symbolWizard = {
      ...SYMBOL_TARGET,
      operation: 'wizard',
      params: { type: 'SIP', pinsOnLeft: 2 },
    };
    rt.natives['LIB_Symbol.generateSymbolByWizard'] = () => false;
    expect(await rt.operations.editorApply(symbolWizard)).toMatchObject({
      writeOutcome: 'not_applied',
      counts: { before: 0, after: 0 },
    });
    rt.natives['SCH_PrimitivePin.getAll'] = () => undefined;
    expect(await rt.operations.editorApply(symbolWizard)).toMatchObject({
      writeOutcome: 'unknown',
      counts: { before: -1, after: -1 },
    });
  });

  it('re-checks focus after the count read and before the wizard call', async () => {
    const rt = makeRuntime();
    const getAll = rt.natives['PCB_PrimitivePad.getAll'];
    rt.natives['PCB_PrimitivePad.getAll'] = () => {
      rt.setFocus({ ...FOOTPRINT_DOC, uuid: 'fp2' });
      return getAll();
    };
    const result = await rt.operations.editorApply(wizard);
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(rt.calls('generateFootprintByWizard')).toHaveLength(0);
  });

  it('requires pads after a true wizard result', async () => {
    const rt = makeRuntime();
    expect(await rt.operations.editorApply(wizard)).toMatchObject({
      writeOutcome: 'unknown',
      nativeResult: true,
    });
    rt.natives['LIB_Footprint.generateFootprintByWizard'] = () => {
      rt.natives['PCB_PrimitivePad.create'](1, '1', 0, 0);
      return true;
    };
    // Chip fixes no pad count in its params: applied, but never verified.
    const chip = (await rt.operations.editorApply(wizard)) as Record<string, unknown>;
    expect(chip).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
      expectedCount: null,
      counts: { before: 0, after: 1 },
    });
    expect((chip.errors as string[])[0]).toMatch(/^COUNT_UNVERIFIED/);
  });

  function padsWizard(rt: ReturnType<typeof makeRuntime>, pads: number) {
    rt.natives['LIB_Footprint.generateFootprintByWizard'] = () => {
      rt.store.get('PCB_PrimitivePad')!.clear();
      for (let i = 1; i <= pads; i += 1) rt.natives['PCB_PrimitivePad.create'](1, String(i), 0, 0);
      return true;
    };
  }

  it('verifies a wizard only when the pad count equals the count derived from params', async () => {
    const rt = makeRuntime();
    const dip = { ...FOOTPRINT_TARGET, operation: 'wizard', params: { type: 'DIP', pins: 8 } };
    padsWizard(rt, 8);
    expect(await rt.operations.editorApply(dip)).toMatchObject({
      writeOutcome: 'applied',
      verified: true,
      expectedCount: 8,
      counts: { before: 0, after: 8 },
      errors: [],
    });
    padsWizard(rt, 7);
    const short = (await rt.operations.editorApply(dip)) as Record<string, unknown>;
    expect(short).toMatchObject({ writeOutcome: 'applied', verified: false, expectedCount: 8 });
    expect((short.errors as string[])[0]).toMatch(/^READ_BACK_MISMATCH: 7 .* expected 8/);
  });

  it('verifies a symbol wizard against the summed side pin counts', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    const qfp = {
      ...SYMBOL_TARGET,
      operation: 'wizard',
      params: { type: 'QFP', pinsOnLeft: 2, pinsOnRight: 2, pinsOnTop: 1, pinsOnBottom: 1 },
    };
    const pinsWizard = (pins: number) => {
      rt.natives['LIB_Symbol.generateSymbolByWizard'] = () => {
        rt.store.get('SCH_PrimitivePin')!.clear();
        for (let i = 1; i <= pins; i += 1) rt.natives['SCH_PrimitivePin.create'](0, 0, String(i));
        return true;
      };
    };
    pinsWizard(6);
    expect(await rt.operations.editorApply(qfp)).toMatchObject({
      writeOutcome: 'applied',
      verified: true,
      expectedCount: 6,
    });
    pinsWizard(5);
    expect(await rt.operations.editorApply(qfp)).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
    });
  });

  it('reports unknown when a wizard changes the canvas but returns false', async () => {
    const rt = makeRuntime();
    rt.natives['LIB_Footprint.generateFootprintByWizard'] = () => {
      rt.natives['PCB_PrimitivePad.create'](1, '1', 0, 0);
      return false;
    };
    expect(await rt.operations.editorApply(wizard)).toMatchObject({ writeOutcome: 'unknown' });
  });

  it('checks focus before the symbol wizard', async () => {
    const rt = makeRuntime(FOOTPRINT_DOC);
    const result = await rt.operations.editorApply({
      ...SYMBOL_TARGET,
      operation: 'wizard',
      params: { type: 'DIP', pinsOnLeft: 4, pinsOnRight: 4 },
    });
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(rt.calls('generateSymbolByWizard')).toHaveLength(0);
    await expect(
      rt.operations.editorApply({ ...SYMBOL_TARGET, operation: 'wizard', params: {} }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('acknowledges a save without claiming persistence', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    const result = await rt.operations.editorApply({ ...SYMBOL_TARGET, operation: 'save' });
    expect(result).toMatchObject({
      operation: 'save',
      writeOutcome: 'applied',
      verified: false,
      nativeResult: true,
      persistenceVerified: false,
    });
    expect(rt.calls('SCH_Document.save')).toHaveLength(1);
    rt.natives['SCH_Document.save'] = () => false;
    expect(await rt.operations.editorApply({ ...SYMBOL_TARGET, operation: 'save' })).toMatchObject({
      writeOutcome: 'not_applied',
    });
    rt.natives['SCH_Document.save'] = () => {
      throw new Error('upload failed');
    };
    expect(await rt.operations.editorApply({ ...SYMBOL_TARGET, operation: 'save' })).toMatchObject({
      writeOutcome: 'unknown',
      errors: ['NATIVE_FAILED: upload failed'],
    });
  });

  it('reports an unreadable focus as not attempted', async () => {
    const rt = makeRuntime();
    delete rt.natives['DMT_SelectControl.getCurrentDocumentInfo'];
    const result = await rt.operations.editorApply({ ...FOOTPRINT_TARGET, operation: 'save' });
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect((result as { errors: string[] }).errors[0]).toMatch(/FOCUS_UNAVAILABLE/);
    expect(rt.calls('PCB_Document.save')).toHaveLength(0);
  });
});

describe('expectedWizardCount', () => {
  it.each([
    ['footprint', { type: 'DIP', pins: 14 }, 14],
    ['footprint', { type: 'SOT23', pins: 5 }, 5],
    ['footprint', { type: 'BGA', rowsPins: 4, columnsPins: 6 }, 24],
    ['footprint', { type: 'Header-H', rowsPins: 2, columnsPins: 10 }, 20],
    ['footprint', { type: 'Header-V', rowsPins: 1, columnsPins: 3 }, 3],
    ['footprint', { type: 'SOIC_SOP', pins: 8, thermalPad: false }, 8],
    ['symbol', { type: 'DIP', pinsOnLeft: 4, pinsOnRight: 4 }, 8],
    ['symbol', { type: 'QFP', pinsOnLeft: 1, pinsOnRight: 2, pinsOnTop: 3, pinsOnBottom: 4 }, 10],
    ['symbol', { type: 'SIP', pinsOnLeft: 7 }, 7],
  ] as const)('%s %o -> %d', (kind, params, expected) => {
    expect(expectedWizardCount(kind, params)).toBe(expected);
  });

  it.each([
    ['footprint', { type: 'DIP' }],
    ['footprint', { type: 'BGA', rowsPins: 4 }],
    ['footprint', { type: 'SOIC_SOP', pins: 8 }],
    ['footprint', { type: 'SOIC_SOP', pins: 8, thermalPad: { thermalPadWidth: 1 } }],
    ['footprint', { type: 'QFN', rowsPins: 4, columnsPins: 4 }],
    ['footprint', { type: 'Chip' }],
    ['footprint', { type: 'toString' }],
    ['symbol', { type: 'DIP', pinsOnLeft: 4 }],
    ['symbol', { type: 'SIP', pinsOnLeft: 1.5 }],
  ] as const)('%s %o is not determinable', (kind, params) => {
    expect(expectedWizardCount(kind, params as Record<string, unknown>)).toBeUndefined();
  });
});

describe('library editor state', () => {
  it('summarises the focused footprint inventory and focus match', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitivePad.create'](1, 'A1', 5, 6);
    rt.natives['PCB_PrimitiveRegion.getAll'] = () => {
      throw new Error('not here');
    };
    const state = await rt.operations.editorState({ expected: FOOTPRINT_TARGET });
    expect(state).toMatchObject({
      document: FOOTPRINT_DOC,
      kind: 'footprint',
      focusMatches: true,
      inventory: {
        pads: [{ id: 'PCB_PrimitivePad-1', padNumber: 'A1', x: 5, y: 6, layer: 1 }],
        lines: [],
        regions: null,
      },
      errors: ['regions: not here'],
    });
  });

  it('omits inventory on request and for non-library tabs', async () => {
    const rt = makeRuntime();
    expect(await rt.operations.editorState({ includeInventory: false })).toEqual({
      document: FOOTPRINT_DOC,
      kind: 'footprint',
    });
    rt.setFocus({ documentType: 3, uuid: 'pcb' });
    expect(await rt.operations.editorState({ expected: SYMBOL_TARGET })).toEqual({
      document: { documentType: 3, uuid: 'pcb' },
      kind: null,
      focusMatches: false,
    });
    rt.setFocus(undefined);
    expect(await rt.operations.editorState({})).toEqual({ document: null, kind: null });
  });
});

describe('library editor write safety', () => {
  const pad2 = { ...smdPad, number: '2', x: 30 };
  type Reply = Record<string, unknown> & { errors: string[] };

  it('stops before the next create when focus moves to another footprint mid-batch', async () => {
    const rt = makeRuntime();
    const create = rt.natives['PCB_PrimitivePad.create'];
    rt.natives['PCB_PrimitivePad.create'] = (...args: unknown[]) => {
      const created = create(...args);
      rt.setFocus({ ...FOOTPRINT_DOC, uuid: 'fp2' });
      return created;
    };
    const result = (await rt.operations.editorApply(addFootprint([smdPad, pad2]))) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(result.errors[0]).toMatch(/LIBRARY_EDITOR_FOCUS_CHANGED/);
    expect(result.created).toHaveLength(1);
    expect(rt.calls('.create')).toHaveLength(1);
    expect(rt.calls('.delete')).toHaveLength(0);
  });

  it('re-checks focus after the snapshot and writes nothing when it moved', async () => {
    const rt = makeRuntime();
    const getAll = rt.natives['PCB_PrimitivePad.getAll'];
    rt.natives['PCB_PrimitivePad.getAll'] = () => {
      rt.setFocus({ ...FOOTPRINT_DOC, uuid: 'fp2' });
      return getAll();
    };
    const result = await rt.operations.editorApply(addFootprint([smdPad]));
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(rt.calls('.create')).toHaveLength(0);
  });

  it('stops compensation without deleting when focus moves before a delete', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitiveLine.create'] = () => undefined;
    const getAll = rt.natives['PCB_PrimitivePad.getAll'];
    let reads = 0;
    rt.natives['PCB_PrimitivePad.getAll'] = () => {
      // 1: snapshot before, 2: snapshot after; then leave the tab.
      if (++reads === 2) rt.setFocus({ ...FOOTPRINT_DOC, uuid: 'fp2' });
      return getAll();
    };
    const result = (await rt.operations.editorApply(addFootprint([smdPad, silkLine]))) as Reply;
    expect(result).toMatchObject({
      writeOutcome: 'unknown',
      rollback: 'failed',
      remainingIds: ['PCB_PrimitivePad-1'],
    });
    expect(result.errors).toContain('LIBRARY_EDITOR_FOCUS_CHANGED: stopped; read back');
    expect(rt.calls('.delete')).toHaveLength(0);
  });

  it('never trusts or deletes a pre-existing id returned by native create', async () => {
    const rt = makeRuntime();
    const old = { primitiveId: 'pad-old', state: { PadNumber: '7', X: 0, Y: 0 } };
    rt.store.get('PCB_PrimitivePad')!.set('pad-old', old);
    rt.natives['PCB_PrimitivePad.create'] = () => old;
    const result = (await rt.operations.editorApply(addFootprint([smdPad]))) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'unknown', created: [] });
    expect(result.errors[0]).toMatch(/NATIVE_CREATE_UNTRUSTED: primitives\[0\].*pad-old/);
    expect(rt.calls('.delete')).toHaveLength(0);
    expect(rt.store.get('PCB_PrimitivePad')!.has('pad-old')).toBe(true);
  });

  it('rejects a duplicate id from a second create and compensates only the first', async () => {
    const rt = makeRuntime();
    const create = rt.natives['PCB_PrimitivePad.create'];
    let first: unknown;
    rt.natives['PCB_PrimitivePad.create'] = (...args: unknown[]) => (first ??= create(...args));
    const result = (await rt.operations.editorApply(addFootprint([smdPad, pad2]))) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'unknown', rollback: 'compensated' });
    expect(result.errors[0]).toMatch(/NATIVE_CREATE_UNTRUSTED: primitives\[1\]/);
    expect(rt.calls('PCB_PrimitivePad.delete')).toEqual([
      [['PCB_PrimitivePad.delete'], ['PCB_PrimitivePad-1']],
    ]);
  });

  it('never treats an unreadable inventory after a failed delete as proof of absence', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitiveLine.create'] = () => undefined;
    rt.natives['PCB_PrimitivePad.delete'] = () => {
      rt.natives['PCB_PrimitivePad.getAll'] = () => undefined;
      rt.natives['PCB_PrimitiveLine.getAll'] = () => undefined;
      return false;
    };
    const result = (await rt.operations.editorApply(addFootprint([smdPad, silkLine]))) as Reply;
    expect(result).toMatchObject({
      writeOutcome: 'unknown',
      rollback: 'failed',
      remainingIds: ['PCB_PrimitivePad-1'],
    });
    expect(result.errors).toContain('ROLLBACK_UNREAD: PCB_PrimitivePad');
    expect(rt.store.get('PCB_PrimitivePad')!.size).toBe(1);
  });

  it('refuses to start when the initial inventory is unreadable', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitivePad.getAll'] = () => undefined;
    const result = (await rt.operations.editorApply(addFootprint([smdPad]))) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(result.errors[0]).toMatch(/READ_FAILED: PCB_PrimitivePad.getAll unreadable/);
    expect(rt.calls('.create')).toHaveLength(0);
  });

  it('reports a non-array state inventory as unreadable, not empty', async () => {
    const rt = makeRuntime();
    rt.natives['PCB_PrimitivePad.getAll'] = () => undefined;
    expect(await rt.operations.editorState({})).toMatchObject({
      inventory: { pads: null, lines: [] },
      errors: ['pads: unreadable'],
    });
  });

  it('reports a partial rollback when symbol texts had to be deleted', async () => {
    const rt = makeRuntime(SYMBOL_DOC);
    rt.natives['SCH_PrimitivePin.create'] = () => undefined;
    const result = (await rt.operations.editorApply({
      ...SYMBOL_TARGET,
      operation: 'add_primitives',
      primitives: [
        { kind: 'text', x: 0, y: 0, text: 'A' },
        { kind: 'pin', x: 0, y: 0, number: '1' },
      ],
    })) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'unknown', rollback: 'partial' });
    expect(result.errors).toContain(
      'ROLLBACK_UNVERIFIED: SCH_PrimitiveText.delete is not durably verified',
    );
    expect(rt.calls('SCH_PrimitiveText.delete')).toHaveLength(1);
  });

  it('passes slot hole rotation and verifies pad shape, hole and hole rotation', async () => {
    const slotPad = { ...thtPad, hole: ['SLOT', 30, 60], holeRotation: 90 };
    expect(FOOTPRINT_PRIMITIVES.pad.args(slotPad)[10]).toBe(90);
    const rt = makeRuntime();
    expect(await rt.operations.editorApply(addFootprint([slotPad]))).toMatchObject({
      writeOutcome: 'applied',
      verified: true,
    });
    const create = rt.natives['PCB_PrimitivePad.create'];
    // A runtime that ignores holeRotation and clamps the slot is caught by read-back.
    rt.natives['PCB_PrimitivePad.create'] = (...args: unknown[]) => {
      const native = [...args];
      native[7] = ['SLOT', 30, 30];
      native[10] = 0;
      return create(...native);
    };
    const result = (await rt.operations.editorApply(addFootprint([slotPad]))) as Reply;
    expect(result).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
    expect(result.errors).toEqual([
      'READ_BACK_MISMATCH: primitives[0].hole',
      'READ_BACK_MISMATCH: primitives[0].holeRotation',
    ]);
    rt.natives['PCB_PrimitivePad.create'] = (...args: unknown[]) => {
      const native = [...args];
      native[5] = ['ELLIPSE', 80, 70];
      return create(...native);
    };
    expect(((await rt.operations.editorApply(addFootprint([slotPad]))) as Reply).errors).toEqual([
      'READ_BACK_MISMATCH: primitives[0].pad',
    ]);
  });
});
