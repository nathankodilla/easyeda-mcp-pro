import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import { registerLibraryEditorTools } from '../../../src/tools/L1_library_editor.js';
import {
  footprintPrimitiveSchema,
  footprintWizardParamsSchema,
  symbolPrimitiveSchema,
  symbolWizardParamsSchema,
  toNativeFootprintPrimitive,
  toNativeSymbolPrimitive,
} from '../../../src/library-authoring/editor-schemas.js';
import {
  MIL_PER_MM,
  convertLengths,
  rectRoundRatio,
  toMil,
} from '../../../src/library-authoring/units.js';

const FP = { footprintUuid: 'fp1', libraryUuid: 'lib1' };
const SYM = { symbolUuid: 'sym1', libraryUuid: 'lib1' };
const FOOTPRINT_TARGET = { kind: 'footprint', uuid: 'fp1', libraryUuid: 'lib1' };
const smdPad = { kind: 'pad_smd', number: '1', x: 1, y: -1, shape: 'rect', w: 1.5, h: 1 };

type Result = {
  isError?: boolean;
  structuredContent?: Record<string, any>;
  content: Array<{ text: string }>;
};

function timeoutError(): Error {
  return Object.assign(new Error('Bridge call library.editorApply timed out'), {
    code: 'BRIDGE_TIMEOUT',
  });
}

describe('library editor tools', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let bridgeCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    registry = new ToolRegistry();
    registerLibraryEditorTools(registry);
    bridgeCall = vi.fn(async (method: string) =>
      method === 'library.editorState'
        ? { document: { documentType: 4, uuid: 'fp1' }, kind: 'footprint', focusMatches: true }
        : { writeOutcome: 'applied', verified: true, created: [{ id: 'p1' }], errors: [] },
    );
    context = {
      profile: 'full',
      bridge: { connected: true, call: bridgeCall as unknown as ToolContext['bridge']['call'] },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    } as ToolContext;
  });

  async function call(name: string, input: unknown): Promise<Result> {
    return (await handleRegisteredToolCall(registry.get(name)!, context, input, {})) as Result;
  }

  const applyCalls = () => bridgeCall.mock.calls.filter(([m]) => m === 'library.editorApply');

  it('registers six full-profile library editor tools with honest metadata', () => {
    const expected = {
      easyeda_library_editor_state: ['low', 'read-only', false],
      easyeda_library_footprint_add_primitives: ['high', 'design-mutation', false],
      easyeda_library_footprint_wizard: ['high', 'design-mutation', true],
      easyeda_library_symbol_add_primitives: ['high', 'design-mutation', false],
      easyeda_library_symbol_wizard: ['high', 'design-mutation', true],
      easyeda_library_editor_save: ['medium', 'design-mutation', false],
    } as const;
    for (const [name, [risk, sideEffect, destructive]] of Object.entries(expected)) {
      const tool = registry.get(name)!;
      expect(tool, name).toBeDefined();
      expect(tool.profile).toBe('full');
      expect(tool.group).toBe('library');
      expect(tool.risk).toBe(risk);
      expect(tool.sideEffect).toBe(sideEffect);
      expect(tool.evidence).toEqual(['pro-api-types', 'inferred']);
      expect(tool.annotations.destructiveHint).toBe(destructive);
      expect(tool.description).not.toMatch(/live[- ]verified|verified live/i);
      if (sideEffect === 'design-mutation') {
        expect(tool.confirmWrite).toBe(true);
        expect(tool.confirmationPolicy).toBe('apply-mode');
      }
      expect(() => z.toJSONSchema(tool.inputSchema, { io: 'input' })).not.toThrow();
    }
  });

  it('previews footprint primitives in mil without any editor write', async () => {
    const result = await call('easyeda_library_footprint_add_primitives', {
      ...FP,
      unit: 'mm',
      primitives: [
        smdPad,
        { kind: 'line', layer: 'top_silk', x1: 0, y1: 0, x2: 2.54, y2: 0, width: 0.254 },
      ],
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent!;
    expect(out).toMatchObject({
      mode: 'preview',
      writeOutcome: 'not_attempted',
      verified: false,
      evidence: { contract: 'pro-api-types@0.4.33', liveVerified: false },
      target: FOOTPRINT_TARGET,
      focus: { focusMatches: true },
    });
    expect(out.planned.primitives).toEqual([
      {
        kind: 'pad',
        layer: 1,
        number: '1',
        x: 39.3701,
        y: -39.3701,
        rotation: 0,
        pad: ['RECT', 59.0551, 39.3701, 0],
        hole: null,
        plated: false,
      },
      { kind: 'line', layer: 3, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
    ]);
    expect(applyCalls()).toHaveLength(0);
    expect(bridgeCall).toHaveBeenCalledWith('library.editorState', {
      expected: FOOTPRINT_TARGET,
      includeInventory: false,
    });
  });

  it('requires confirmWrite before applying', async () => {
    const result = await call('easyeda_library_footprint_add_primitives', {
      ...FP,
      mode: 'apply',
      primitives: [smdPad],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('CONFIRM_WRITE_REQUIRED');
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('applies footprint primitives through one editorApply call', async () => {
    const result = await call('easyeda_library_footprint_add_primitives', {
      ...FP,
      mode: 'apply',
      confirmWrite: true,
      primitives: [
        {
          kind: 'pad_tht',
          number: '2',
          x: 100,
          y: 0,
          shape: 'ellipse',
          w: 80,
          h: 80,
          hole: { type: 'round', d: 35 },
        },
      ],
    });
    expect(applyCalls()).toEqual([
      [
        'library.editorApply',
        {
          ...FOOTPRINT_TARGET,
          operation: 'add_primitives',
          primitives: [
            {
              kind: 'pad',
              layer: 12,
              number: '2',
              x: 100,
              y: 0,
              rotation: 0,
              pad: ['ELLIPSE', 80, 80],
              hole: ['ROUND', 35],
              plated: true,
              holeRotation: 0,
            },
          ],
        },
        { timeoutMs: 60_000 },
      ],
    ]);
    expect(result.structuredContent).toMatchObject({
      mode: 'apply',
      writeOutcome: 'applied',
      verified: true,
      createdIds: ['p1'],
      errors: [],
    });
  });

  it('passes extension rollback results through without claiming success', async () => {
    bridgeCall.mockResolvedValueOnce({
      writeOutcome: 'not_applied',
      verified: true,
      rollback: 'compensated',
      created: [{ id: 'p1', index: 0 }],
      errors: ['NATIVE_CREATE_FAILED: primitives[1] returned none'],
    });
    const result = await call('easyeda_library_footprint_add_primitives', {
      ...FP,
      mode: 'apply',
      confirmWrite: true,
      primitives: [smdPad],
    });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'not_applied',
      verified: false,
      rollback: 'compensated',
      errors: ['NATIVE_CREATE_FAILED: primitives[1] returned none'],
    });
  });

  it('reports NATIVE_API_UNAVAILABLE as not attempted', async () => {
    bridgeCall.mockRejectedValueOnce(
      Object.assign(new Error('library.editorApply is not implemented'), {
        code: 'UNSUPPORTED_RUNTIME',
      }),
    );
    const result = await call('easyeda_library_symbol_wizard', {
      ...SYM,
      mode: 'apply',
      confirmWrite: true,
      params: { type: 'SIP', pinsOnLeft: 4 },
    });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'not_attempted',
      verified: false,
    });
    expect(result.structuredContent!.errors[0]).toMatch(/^NATIVE_API_UNAVAILABLE/);
  });

  it('reports INVALID_PARAMS from the extension as not attempted', async () => {
    bridgeCall.mockRejectedValueOnce(
      Object.assign(new Error('library editor: bad'), { code: 'INVALID_PARAMS' }),
    );
    const result = await call('easyeda_library_editor_save', {
      ...FOOTPRINT_TARGET,
      mode: 'apply',
      confirmWrite: true,
    });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'not_attempted',
      saveStatus: 'not_saved',
    });
  });

  it('treats a timeout as unknown with exactly one read-back and no retry', async () => {
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'library.editorApply') throw timeoutError();
      return { document: { documentType: 4 }, kind: 'footprint', inventory: { pads: [] } };
    });
    const result = await call('easyeda_library_footprint_wizard', {
      ...FP,
      mode: 'apply',
      confirmWrite: true,
      params: { type: 'Chip', bodyLength: [1.9, 2.1] },
    });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'unknown',
      verified: false,
      readBack: { kind: 'footprint', inventory: { pads: [] } },
    });
    expect(result.structuredContent!.errors[0]).toMatch(/^BRIDGE_TIMEOUT/);
    expect(applyCalls()).toHaveLength(1);
    expect(bridgeCall.mock.calls.filter(([m]) => m === 'library.editorState')).toEqual([
      ['library.editorState', { expected: FOOTPRINT_TARGET, includeInventory: true }],
    ]);
  });

  it('treats an invalid extension reply as unknown', async () => {
    bridgeCall.mockResolvedValueOnce({ ok: true });
    const result = await call('easyeda_library_symbol_add_primitives', {
      ...SYM,
      mode: 'apply',
      confirmWrite: true,
      primitives: [{ kind: 'pin', x: 0, y: 0, number: '1' }],
    });
    expect(result.structuredContent).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(result.structuredContent!.errors[0]).toMatch(/NATIVE_RESULT_INVALID/);
  });

  it('passes a pending footprint wizard (native false) through as unknown', async () => {
    bridgeCall.mockResolvedValueOnce({
      operation: 'wizard',
      writeOutcome: 'unknown',
      verified: false,
      nativeResult: false,
      errors: ['WIZARD_PENDING: check EasyEDA for a pending dialog'],
    });
    const result = await call('easyeda_library_footprint_wizard', {
      ...FP,
      mode: 'apply',
      confirmWrite: true,
      params: { type: 'QFN', rowsPins: 4, columnsPins: 4, thermalPad: false },
    });
    expect(applyCalls()[0][1]).toEqual({
      ...FOOTPRINT_TARGET,
      operation: 'wizard',
      params: { type: 'QFN', rowsPins: 4, columnsPins: 4, thermalPad: false },
    });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'unknown',
      verified: false,
      errors: [expect.stringMatching(/^WIZARD_PENDING/)],
      warnings: [expect.stringMatching(/clears the editor canvas/)],
    });
  });

  it('acknowledges a save without claiming persistence', async () => {
    bridgeCall.mockResolvedValueOnce({
      operation: 'save',
      writeOutcome: 'applied',
      verified: false,
      nativeResult: true,
      persistenceVerified: false,
      errors: [],
    });
    const result = await call('easyeda_library_editor_save', {
      kind: 'symbol',
      uuid: 'sym1',
      libraryUuid: 'lib1',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(applyCalls()[0][2]).toEqual({ timeoutMs: 30_000 });
    expect(result.structuredContent).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
      saveStatus: 'saved_ack',
      persistenceVerified: false,
    });
  });

  it('reads the editor state and fails closed when the bridge method is missing', async () => {
    const state = await call('easyeda_library_editor_state', { expected: FOOTPRINT_TARGET });
    expect(state.structuredContent).toMatchObject({ kind: 'footprint', focusMatches: true });
    expect(bridgeCall).toHaveBeenCalledWith('library.editorState', {
      expected: FOOTPRINT_TARGET,
      includeInventory: true,
    });
    bridgeCall.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' }),
    );
    const missing = await call('easyeda_library_editor_state', {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('NATIVE_API_UNAVAILABLE');
  });

  it('rejects invalid inputs before any bridge call', async () => {
    const tooMany = Array.from({ length: 501 }, () => smdPad);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['easyeda_library_footprint_add_primitives', { ...FP, primitives: tooMany }],
      ['easyeda_library_footprint_add_primitives', { ...FP, primitives: [] }],
      ['easyeda_library_footprint_add_primitives', { ...FP, unit: 'inch', primitives: [smdPad] }],
      [
        'easyeda_library_footprint_add_primitives',
        { ...FP, footprintUuid: '../x', primitives: [smdPad] },
      ],
      ['easyeda_library_footprint_wizard', { ...FP, params: { type: 'QFN', rowsPins: 300 } }],
      ['easyeda_library_footprint_wizard', { ...FP, params: { type: 'Unknown' } }],
      [
        'easyeda_library_symbol_wizard',
        { ...SYM, params: { type: 'DIP', pinsOnLeft: 0, pinsOnRight: 2 } },
      ],
      ['easyeda_library_symbol_add_primitives', { ...SYM, primitives: [{ kind: 'pad_smd' }] }],
      ['easyeda_library_editor_save', { kind: 'pcb', uuid: 'a', libraryUuid: 'b' }],
    ];
    for (const [name, input] of cases) {
      const result = await call(name, input);
      expect(result.isError, `${name} ${JSON.stringify(input).slice(0, 80)}`).toBe(true);
    }
    expect(bridgeCall).not.toHaveBeenCalled();
  });
});

describe('library editor units and schemas', () => {
  it('converts mm to mil server-side and leaves mil unchanged', () => {
    expect(MIL_PER_MM).toBeCloseTo(39.3700787, 6);
    expect(toMil(2.54, 'mm')).toBe(100);
    expect(toMil(1, 'mm')).toBe(39.3701);
    expect(toMil(12.345, 'mil')).toBe(12.345);
    expect(convertLengths({ x: 1, label: 'a' }, ['x'], 'mm')).toEqual({ x: 39.3701, label: 'a' });
  });

  it('turns a rect corner radius into the native 1/200 rounding ratio', () => {
    expect(rectRoundRatio(0, 60, 40)).toBe(0);
    expect(rectRoundRatio(10, 60, 40)).toBe(50);
    expect(rectRoundRatio(30, 60, 40)).toBe(100);
    const pad = footprintPrimitiveSchema.parse({ ...smdPad, cornerRadius: 0.25, w: 1, h: 1 });
    expect(toNativeFootprintPrimitive(pad, 'mm')).toMatchObject({
      pad: ['RECT', 39.3701, 39.3701, 50],
    });
  });

  it('builds slot holes, arcs and default text sizes', () => {
    const slot = footprintPrimitiveSchema.parse({
      kind: 'pad_tht',
      number: '1',
      x: 0,
      y: 0,
      shape: 'oval',
      w: 2,
      h: 3,
      hole: { type: 'slot', w: 1, h: 2 },
      plated: false,
    });
    expect(toNativeFootprintPrimitive(slot, 'mm')).toMatchObject({
      layer: 12,
      pad: ['OVAL', 78.7402, 118.1102],
      hole: ['SLOT', 39.3701, 78.7402],
      holeRotation: 0,
      plated: false,
    });
    // A slot wider than tall keeps native [SLOT, diameter, length >= diameter] and rotates 90.
    const wide = footprintPrimitiveSchema.parse({
      kind: 'pad_tht',
      number: '1',
      x: 0,
      y: 0,
      shape: 'oval',
      w: 3,
      h: 2,
      hole: { type: 'slot', w: 2, h: 1 },
    });
    expect(toNativeFootprintPrimitive(wide, 'mm')).toMatchObject({
      hole: ['SLOT', 39.3701, 78.7402],
      holeRotation: 90,
    });
    const round = footprintPrimitiveSchema.parse({ ...wide, hole: { type: 'round', d: 1 } });
    expect(toNativeFootprintPrimitive(round, 'mil')).toMatchObject({
      hole: ['ROUND', 1],
      holeRotation: 0,
    });
    const smd = toNativeFootprintPrimitive(footprintPrimitiveSchema.parse(smdPad), 'mil');
    expect(smd).not.toHaveProperty('holeRotation');
    const arc = footprintPrimitiveSchema.parse({
      kind: 'arc',
      layer: 'top_assembly',
      x1: 0,
      y1: 0,
      x2: 10,
      y2: 0,
      angle: -90,
      width: 5,
    });
    expect(toNativeFootprintPrimitive(arc, 'mil')).toEqual({
      kind: 'arc',
      layer: 9,
      x1: 0,
      y1: 0,
      x2: 10,
      y2: 0,
      width: 5,
      angle: -90,
    });
    const text = footprintPrimitiveSchema.parse({
      kind: 'text',
      layer: 'top_silk',
      x: 1,
      y: 1,
      text: 'REF',
    });
    expect(toNativeFootprintPrimitive(text, 'mm')).toMatchObject({
      layer: 3,
      fontSize: 45,
      lineWidth: 6,
      alignMode: 5,
    });
  });

  it('rejects primitives the native API cannot express', () => {
    const bad = [
      { ...smdPad, cornerRadius: 0.1, shape: 'oval' },
      { ...smdPad, cornerRadius: 0.6 },
      { ...smdPad, hole: { type: 'round', d: 1 } },
      { kind: 'arc', layer: 'top_silk', x1: 0, y1: 0, x2: 1, y2: 0, angle: 360, width: 1 },
      { kind: 'line', layer: 'component_shape', x1: 0, y1: 0, x2: 1, y2: 0, width: 1 },
      { kind: 'line', layer: 'top_silk', x1: 0, y1: 0, x2: 1, y2: 0, width: 0 },
      { kind: 'text', layer: 'top_silk', x: 0, y: 0, text: 'a\nb' },
    ];
    for (const value of bad) expect(footprintPrimitiveSchema.safeParse(value).success).toBe(false);
    expect(
      symbolPrimitiveSchema.safeParse({ kind: 'pin', x: 0, y: 0, number: '1', rotation: 45 })
        .success,
    ).toBe(false);
  });

  it('maps symbol primitives to native enum strings and flat polygons', () => {
    const pin = symbolPrimitiveSchema.parse({
      kind: 'pin',
      x: 0,
      y: 0,
      number: '3',
      shape: 'inverted_clock',
      type: 'open_collector',
    });
    expect(toNativeSymbolPrimitive(pin)).toMatchObject({
      shape: 'Inverted Clock',
      type: 'Open Collector',
    });
    const polygon = symbolPrimitiveSchema.parse({
      kind: 'polygon',
      points: [
        { x: 0, y: 0 },
        { x: 5, y: 5 },
      ],
    });
    expect(toNativeSymbolPrimitive(polygon)).toEqual({ kind: 'polygon', points: [0, 0, 5, 5] });
  });

  it('validates wizard parameters against the d.ts bounds', () => {
    expect(
      footprintWizardParamsSchema.safeParse({ type: 'BGA', rowsPins: 200, columnsPins: 51 })
        .success,
    ).toBe(false);
    expect(
      footprintWizardParamsSchema.safeParse({ type: 'BGA', rowsPins: 100, columnsPins: 100 })
        .success,
    ).toBe(true);
    expect(footprintWizardParamsSchema.safeParse({ type: 'DIP', pins: 7 }).success).toBe(false);
    expect(
      footprintWizardParamsSchema.safeParse({ type: 'Chip', bodyLength: 10_001 }).success,
    ).toBe(false);
    expect(footprintWizardParamsSchema.safeParse({ type: 'Chip', pins: 2 }).success).toBe(false);
    expect(
      footprintWizardParamsSchema.safeParse({ type: 'SOD', leadSpan: [1, 2], padShape: 'RECT' })
        .success,
    ).toBe(true);
    expect(footprintWizardParamsSchema.safeParse({ type: 'SOD', nested: { a: 1 } }).success).toBe(
      false,
    );
    // Former catchall types are field-specific and strict.
    const rejected = [
      { type: 'Axial', pinPitch: 'wide' },
      { type: 'Header-H', rowsPins: 1_000_000 },
      { type: 'Header-H', rowsPins: 200, columnsPins: 51 },
      { type: 'ChipArray', pins: 2001 },
      { type: 'TO-DPAK', pinLength1: 10_001 },
      { type: 'Radial', bodyDiameter: -1 },
      { type: 'E-Cap', unknownField: 1 },
      { type: 'SOT223', pins: 1.5 },
      { type: 'DFN-4', customPasteMask: { expansionSize: 0.1, corner: 3 } },
      { type: 'Axial', padShape: 'OVAL' },
      { type: 'SOD', padShape: 'ELLIPSE' },
    ];
    for (const value of rejected) {
      expect(footprintWizardParamsSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        false,
      );
    }
    const accepted = [
      { type: 'Axial', pinPitch: 10.16, pinDiameter: [0.5, 0.6], padShape: 'RECT' },
      { type: 'ChipArray', pins: 8, componentType: 'Resistance', firstPinAt: 1 },
      { type: 'Radial', bodyDiameter: 5, padExpansion: 0.2, padShape: 'ELLIPSE' },
      { type: 'DFN-4', pinSpacing: 0.65, customPasteMask: false },
      { type: 'E-Cap', leadSpan: [4, 5], pinLength: 1 },
      { type: 'Header-H', rowsPins: 2, columnsPins: 20, pinWidth1: 2.54, pinLength: 6 },
      { type: 'SOT223', pins: 4, pinWidth1: 3 },
      { type: 'TO-DPAK', pins: 3, pinLength1: [1, 2], pinWidth1: 0.8 },
    ];
    for (const value of accepted) {
      expect(footprintWizardParamsSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        true,
      );
    }
    expect(
      symbolWizardParamsSchema.safeParse({
        type: 'QFP',
        pinsOnLeft: 0,
        pinsOnRight: 0,
        pinsOnTop: 0,
        pinsOnBottom: 0,
      }).success,
    ).toBe(false);
    expect(
      symbolWizardParamsSchema.safeParse({
        type: 'DIP',
        pinsOnLeft: 4,
        pinsOnRight: 4,
        pinNumberDirection: 'rowByRow',
      }).success,
    ).toBe(true);
  });
});
