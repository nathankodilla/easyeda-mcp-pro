import { describe, expect, it } from 'vitest';
import {
  buildCreateDeviceArgs,
  buildCreateFootprintArgs,
  buildCreateSymbolArgs,
  buildDeviceLinkArgs,
  buildDeviceProperty,
  buildFootprintLinkArgs,
  checkDeviceItem,
  checkDeviceLink,
  checkEditorDocument,
  checkFootprintLink,
  checkNamedItem,
  checkSymbolItem,
  createDeviceInputSchema,
  createFootprintInputSchema,
  createSymbolInputSchema,
  deviceFootprintUuid,
  deviceModelUuid,
  deviceSymbolUuid,
  getItemInputSchema,
  link3dModelInputSchema,
  mergeLibraries,
  openInEditorInputSchema,
  preservationChecks,
} from '../../../src/library-authoring/catalog.js';

const LIB = 'lib-1';

describe('catalog input schemas', () => {
  it('defaults to preview and requires confirmWrite for apply', () => {
    const preview = createFootprintInputSchema.parse({ libraryUuid: LIB, name: 'FP' });
    expect(preview.mode).toBe('preview');
    expect(
      createFootprintInputSchema.safeParse({ libraryUuid: LIB, name: 'FP', mode: 'apply' }).success,
    ).toBe(false);
    expect(
      createFootprintInputSchema.safeParse({
        libraryUuid: LIB,
        name: 'FP',
        mode: 'apply',
        confirmWrite: true,
      }).success,
    ).toBe(true);
  });

  it.each([
    { name: '' },
    { name: ' padded ' },
    { name: 'x'.repeat(129) },
    { name: 'bad\u0007name' },
    { libraryUuid: 'bad uuid!' },
    { extra: true },
    { classification: Array.from({ length: 9 }, () => 'a') },
  ])('rejects invalid footprint input %j', (patch) => {
    expect(
      createFootprintInputSchema.safeParse({ libraryUuid: LIB, name: 'FP', ...patch }).success,
    ).toBe(false);
  });

  it('defaults symbolType to 2 and bounds it', () => {
    expect(createSymbolInputSchema.parse({ libraryUuid: LIB, name: 'S' }).symbolType).toBe(2);
    expect(
      createSymbolInputSchema.safeParse({ libraryUuid: LIB, name: 'S', symbolType: 0 }).success,
    ).toBe(false);
  });

  it('accepts only ELIB_SymbolType members', () => {
    const parse = (symbolType: number) =>
      createSymbolInputSchema.safeParse({ libraryUuid: LIB, name: 'S', symbolType }).success;
    for (const ok of [2, 17, 18, 19, 20, 21, 22, 25, 31]) expect(parse(ok)).toBe(true);
    for (const bad of [1, 3, 16, 23, 24, 30, 32, 64]) expect(parse(bad)).toBe(false);
  });

  it('requires a symbol reference for devices', () => {
    expect(createDeviceInputSchema.safeParse({ libraryUuid: LIB, name: 'D' }).success).toBe(false);
  });

  it('rejects geometry for devices and models', () => {
    const base = { uuid: 'u', libraryUuid: LIB, includeGeometry: true };
    expect(getItemInputSchema.safeParse({ ...base, kind: 'device' }).success).toBe(false);
    expect(getItemInputSchema.safeParse({ ...base, kind: 'footprint' }).success).toBe(true);
  });

  it('rejects clearing a footprint 3D model but allows clearing a device one', () => {
    const base = { uuid: 'u', libraryUuid: LIB, model3d: null };
    expect(link3dModelInputSchema.safeParse({ ...base, target: 'footprint' }).success).toBe(false);
    expect(link3dModelInputSchema.safeParse({ ...base, target: 'device' }).success).toBe(true);
  });

  it('limits the editor kinds', () => {
    expect(
      openInEditorInputSchema.safeParse({ kind: 'device', uuid: 'u', libraryUuid: LIB }).success,
    ).toBe(false);
  });
});

describe('catalog argument builders', () => {
  it('keeps classification positional and leaves optional trailing values undefined', () => {
    const footprint = createFootprintInputSchema.parse({ libraryUuid: LIB, name: 'F' });
    expect(buildCreateFootprintArgs(footprint)).toEqual([LIB, 'F', []]);
    const symbol = createSymbolInputSchema.parse({ libraryUuid: LIB, name: 'S', description: 'd' });
    expect(buildCreateSymbolArgs(symbol)).toEqual([LIB, 'S', [], 2, 'd']);
  });

  it('builds a device association and property object without undefined holes', () => {
    const input = createDeviceInputSchema.parse({
      libraryUuid: LIB,
      name: 'D',
      symbol: { uuid: 's', libraryUuid: LIB },
      footprint: { uuid: 'f', libraryUuid: LIB },
      designator: 'U',
      addIntoBom: true,
    });
    expect(buildCreateDeviceArgs(input)).toEqual([
      LIB,
      'D',
      [],
      { symbol: { uuid: 's', libraryUuid: LIB }, footprint: { uuid: 'f', libraryUuid: LIB } },
      '',
      { designator: 'U', addIntoBom: true },
    ]);
    const sent = JSON.parse(JSON.stringify(buildCreateDeviceArgs(input))) as unknown[];
    expect(sent).not.toContain(null);
    const plain = createDeviceInputSchema.parse({
      libraryUuid: LIB,
      name: 'D',
      symbol: { uuid: 's', libraryUuid: LIB },
    });
    expect(JSON.parse(JSON.stringify(buildCreateDeviceArgs(plain)))).toHaveLength(4);
    const bare = createDeviceInputSchema.parse({
      libraryUuid: LIB,
      name: 'D',
      symbol: { uuid: 's', libraryUuid: LIB },
    });
    expect(buildDeviceProperty(bare)).toBeUndefined();
  });

  it('re-sends current values so a modify cannot clear fields', () => {
    const model = { uuid: 'm', libraryUuid: 'ml', name: 'Model' };
    const target = { uuid: 'f', libraryUuid: LIB };
    expect(buildFootprintLinkArgs({ name: 'FP', otherProperty: { a: 1 } }, target, model)).toEqual([
      'f',
      LIB,
      'FP',
      [],
      '',
      { a: 1 },
      { name: 'Model', uuid: 'm', libraryUuid: 'ml' },
    ]);
    expect(
      JSON.parse(
        JSON.stringify(buildFootprintLinkArgs({ name: 'FP' }, target, model)),
      ) as unknown[],
    ).not.toContain(null);
    const device = { uuid: 'd', libraryUuid: LIB };
    expect(buildDeviceLinkArgs({ name: 'D', classification: ['x'] }, device, null)).toEqual([
      'd',
      LIB,
      'D',
      ['x'],
      { model3D: null },
    ]);
  });
});

describe('catalog read-back comparators', () => {
  it('mergeLibraries de-duplicates and names libraries', () => {
    const merged = mergeLibraries({ personal: 'p', project: undefined, system: 's' }, [
      { uuid: 'p', name: 'Personal' },
      { uuid: 'x', name: 'Team' },
      { nope: true },
    ]);
    expect(merged).toEqual([
      { role: 'personal', uuid: 'p', name: 'Personal' },
      { role: 'system', uuid: 's' },
      { role: 'other', uuid: 'x', name: 'Team' },
    ]);
    expect(mergeLibraries({ personal: null, project: null, system: null }, undefined)).toEqual([]);
  });

  it('checkNamedItem and checkSymbolItem report mismatches', () => {
    expect(checkNamedItem({ name: 'A' }, { name: 'A' }).mismatches).toEqual([]);
    expect(checkNamedItem({ name: 'B' }, { name: 'A' }).mismatches).toHaveLength(1);
    expect(checkNamedItem(undefined, { name: 'A' }).mismatches).toHaveLength(1);
    const described = checkNamedItem(
      { name: 'A', description: 'x' },
      { name: 'A', description: 'y' },
    );
    expect(described.mismatches).toHaveLength(1);
    const input = createSymbolInputSchema.parse({ libraryUuid: LIB, name: 'A' });
    expect(checkSymbolItem({ name: 'A', type: 2 }, input).mismatches).toEqual([]);
    expect(checkSymbolItem({ name: 'A', type: 18 }, input).mismatches).toHaveLength(1);
  });

  it('reads device association ids across legacy and v5 shapes', () => {
    expect(deviceSymbolUuid({ association: { symbol: { uuid: 's' } } })).toBe('s');
    expect(deviceSymbolUuid({ association: { symbolUuid: 's2' } })).toBe('s2');
    const symbols = { symbols: [{ uuid: 'alt' }, { uuid: 'main', isPrimary: true }] };
    expect(deviceSymbolUuid({ association: symbols })).toBe('main');
    expect(deviceFootprintUuid({ association: { footprints: [{ uuid: 'f' }] } })).toBe('f');
    expect(deviceFootprintUuid({})).toBeUndefined();
    expect(deviceModelUuid({ association: {} })).toBeUndefined();
    expect(deviceModelUuid({ association: { model3D: { uuid: 'm' } } })).toBe('m');
    expect(deviceModelUuid({ association: { model3D: null } })).toBeNull();
  });

  it('checkDeviceItem compares association and properties, warns on unreadable model', () => {
    const input = createDeviceInputSchema.parse({
      libraryUuid: LIB,
      name: 'D',
      symbol: { uuid: 's', libraryUuid: LIB },
      footprint: { uuid: 'f', libraryUuid: LIB },
      model3d: { uuid: 'm', libraryUuid: LIB },
      designator: 'U',
    });
    const good = {
      name: 'D',
      association: { symbol: { uuid: 's' }, footprint: { uuid: 'f' } },
      property: { designator: 'U' },
    };
    const ok = checkDeviceItem(good, input);
    expect(ok.mismatches).toEqual([]);
    expect(ok.warnings).toHaveLength(1);
    const bad = checkDeviceItem(
      {
        ...good,
        association: {
          symbol: { uuid: 'zzz' },
          footprint: { uuid: 'f' },
          model3D: { uuid: 'other' },
        },
      },
      input,
    );
    expect(bad.mismatches.join('\n')).toContain('symbol.uuid');
    expect(bad.mismatches.join('\n')).toContain('model3D.uuid');
    expect(bad.warnings).toEqual([]);
  });

  it('checks link read-backs', () => {
    expect(checkFootprintLink({ model3D: { uuid: 'm' } }, 'm').mismatches).toEqual([]);
    expect(checkFootprintLink({}, 'm').mismatches).toHaveLength(1);
    expect(checkDeviceLink({ association: { model3D: null } }, null).mismatches).toEqual([]);
    expect(checkDeviceLink({ association: {} }, 'm').warnings).toHaveLength(1);
    expect(checkDeviceLink(null, 'm').mismatches).toHaveLength(1);
  });

  it('preservationChecks flags changed thumbnail and association', () => {
    const before = { name: 'D', association: { symbol: { uuid: 's' }, images: ['a.png'] } };
    const same = preservationChecks('device', before, structuredClone(before));
    expect(same.every((entry) => entry.preserved)).toBe(true);
    const lost = preservationChecks('device', before, {
      name: 'D',
      association: { symbol: { uuid: 's' } },
    });
    expect(lost.filter((entry) => !entry.preserved).map((entry) => entry.field)).toEqual([
      'thumbnail',
    ]);
    expect(preservationChecks('footprint', { name: 'F' }, { name: 'G' })[0]?.preserved).toBe(false);
  });

  it('preservationChecks flags a changed device classification', () => {
    const checks = preservationChecks(
      'device',
      { name: 'D', classification: ['a'] },
      { name: 'D', classification: [] },
    );
    expect(checks.filter((entry) => !entry.preserved).map((entry) => entry.field)).toEqual([
      'classification',
    ]);
    expect(
      preservationChecks('device', { name: 'D' }, { name: 'D', classification: [] }).every(
        (e) => e.preserved,
      ),
    ).toBe(true);
  });

  it('checkEditorDocument validates type, uuid and library', () => {
    const want = { kind: 'footprint', uuid: 'u', libraryUuid: LIB } as const;
    const good = { documentType: 4, uuid: 'u', parentLibraryUuid: LIB };
    expect(checkEditorDocument(good, want)).toEqual([]);
    expect(checkEditorDocument({ documentType: 2, uuid: 'u' }, want)).toHaveLength(1);
    const other = { documentType: 4, uuid: 'x', parentLibraryUuid: 'o' };
    expect(checkEditorDocument(other, want)).toHaveLength(2);
    expect(checkEditorDocument(undefined, want)).toHaveLength(1);
    const symbol = { ...want, kind: 'symbol' } as const;
    expect(checkEditorDocument({ documentType: 2, uuid: 'u' }, symbol)).toEqual([]);
  });

  it('accepts every EDMT symbol editor document type and nothing else (review L5)', () => {
    const symbol = { kind: 'symbol', uuid: 'u', libraryUuid: LIB } as const;
    for (const documentType of [2, 17, 18, 19, 20, 21, 22, 25]) {
      expect(checkEditorDocument({ documentType, uuid: 'u' }, symbol), `${documentType}`).toEqual(
        [],
      );
    }
    // 31 is an ELIB_SymbolType with no EDMT editor document type; 7/32 are simulation symbols.
    for (const documentType of [31, 7, 32, 1, 3, 4]) {
      expect(
        checkEditorDocument({ documentType, uuid: 'u' }, symbol),
        `${documentType}`,
      ).toHaveLength(1);
    }
  });
});
