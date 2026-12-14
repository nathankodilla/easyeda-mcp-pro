import { z } from 'zod';

/**
 * Pure schemas, native-argument builders and read-back comparators for the library catalog
 * authoring tools. No bridge or tool-runtime imports: the tool layer owns all I/O.
 * Contract: pro-api-types@0.4.33 (LIB_* classes act on library items, not on the open document).
 */

// ── Shared primitives ────────────────────────────────────────────────────────

const IDENTIFIER_PATTERN = /^[\w.@-]+$/;

function hasControlCharacter(value: string, allowLineBreaks: boolean): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    if (allowLineBreaks && (code === 9 || code === 10 || code === 13)) return false;
    return code < 32 || code === 127;
  });
}

export const uuidSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(IDENTIFIER_PATTERN, 'Use the UUID string returned by the library tools.');
const itemNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value && !hasControlCharacter(value, false), {
    message: 'Name must be trimmed and contain no control characters.',
  });
const textSchema = z
  .string()
  .max(2000)
  .refine((value) => !hasControlCharacter(value, true), {
    message: 'Text must not contain control characters.',
  });
const classificationSchema = z.array(z.string().min(1).max(128)).max(8);

export const itemRefSchema = z.strictObject({ uuid: uuidSchema, libraryUuid: uuidSchema });
export const modelRefSchema = z.strictObject({
  uuid: uuidSchema,
  libraryUuid: uuidSchema,
  name: itemNameSchema.optional(),
});

export const ITEM_KINDS = ['footprint', 'symbol', 'device', 'model3d'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** Native class per item kind. */
export const KIND_CLASS: Readonly<Record<ItemKind, string>> = {
  footprint: 'LIB_Footprint',
  symbol: 'LIB_Symbol',
  device: 'LIB_Device',
  model3d: 'LIB_3DModel',
};

/** Editor document types for library items (IDMT_EditorDocumentItem.documentType). */
export const FOOTPRINT_DOCUMENT_TYPE = 4;
/** Symbol editor documents in EDMT_EditorDocumentType (pro-api-types 0.4.33): SYMBOL_COMPONENT=2,
 * SYMBOL_CBB=17, NET_FLAG=18, NET_PORT=19, DRAWING=20, NON_ELECTRICAL=21,
 * SHORT_CIRCUIT_FLAG=22, OFF_PAGE_CONNECTOR_FLAG=25. ELIB_SymbolType 31 (differential-pairs
 * flag) has no editor document type, so a type-31 symbol is never treated as an open symbol
 * editor (open_in_editor stays unverified; editor tools refuse). Keep in sync with
 * SYMBOL_EDITOR_DOCUMENT_TYPES in easyeda-bridge-extension/src/library-editor-focus.ts. */
export const SYMBOL_DOCUMENT_TYPES: readonly number[] = [2, 17, 18, 19, 20, 21, 22, 25];

const writeControls = {
  mode: z.enum(['preview', 'apply']).default('preview'),
  confirmWrite: z.boolean().optional(),
  writeMode: z.enum(['plan', 'preview', 'apply', 'verify']).optional(),
};

/** `apply` is only valid with an explicit confirmWrite=true. */
export function requireConfirmedApply(input: { mode: string; confirmWrite?: boolean }): boolean {
  return input.mode !== 'apply' || input.confirmWrite === true;
}
const CONFIRM_MESSAGE = { path: ['confirmWrite'], message: 'Apply requires confirmWrite=true.' };

// ── Input schemas ────────────────────────────────────────────────────────────

export const listLibrariesInputSchema = z.strictObject({});

export const getItemInputSchema = z
  .strictObject({
    kind: z.enum(ITEM_KINDS),
    uuid: uuidSchema,
    libraryUuid: uuidSchema,
    includeGeometry: z.boolean().default(false),
  })
  .refine(
    (input) => !input.includeGeometry || input.kind === 'footprint' || input.kind === 'symbol',
    {
      path: ['includeGeometry'],
      message: 'Geometry is only available for footprint and symbol items.',
    },
  );

const createBase = {
  libraryUuid: uuidSchema,
  name: itemNameSchema,
  description: textSchema.optional(),
  classification: classificationSchema.optional(),
  ...writeControls,
};

export const createFootprintInputSchema = z
  .strictObject(createBase)
  .refine(requireConfirmedApply, CONFIRM_MESSAGE);

/** ELIB_SymbolType members (pro-api-types): COMPONENT 2, CBB_SYMBOL 17, NET_FLAG 18, NET_PORT 19,
 * DRAWING 20, NON_ELECTRICAL 21, SHORT_CIRCUIT_FLAG 22, OFF_PAGE_CONNECTOR 25,
 * DIFFERENTIAL_PAIRS_FLAG 31. Each maps to the same EDMT editor document type except 31,
 * which has none (see SYMBOL_DOCUMENT_TYPES); creating one is allowed, editing it is not. */
export const SYMBOL_TYPES = [2, 17, 18, 19, 20, 21, 22, 25, 31] as const;
const symbolTypeSchema = z
  .number()
  .int()
  .refine((value) => (SYMBOL_TYPES as readonly number[]).includes(value), {
    message: `symbolType must be one of ${SYMBOL_TYPES.join(', ')} (ELIB_SymbolType).`,
  })
  .default(2);

export const createSymbolInputSchema = z
  .strictObject({ ...createBase, symbolType: symbolTypeSchema })
  .refine(requireConfirmedApply, CONFIRM_MESSAGE);

export const createDeviceInputSchema = z
  .strictObject({
    ...createBase,
    symbol: itemRefSchema,
    footprint: itemRefSchema.optional(),
    model3d: itemRefSchema.optional(),
    designator: itemNameSchema.optional(),
    addIntoBom: z.boolean().optional(),
    addIntoPcb: z.boolean().optional(),
    manufacturer: itemNameSchema.optional(),
    manufacturerId: itemNameSchema.optional(),
    supplierId: itemNameSchema.optional(),
  })
  .refine(requireConfirmedApply, CONFIRM_MESSAGE);

export const link3dModelInputSchema = z
  .strictObject({
    target: z.enum(['footprint', 'device']),
    uuid: uuidSchema,
    libraryUuid: uuidSchema,
    model3d: modelRefSchema.nullable(),
    ...writeControls,
  })
  .refine(requireConfirmedApply, CONFIRM_MESSAGE)
  .refine((input) => !(input.target === 'footprint' && input.model3d === null), {
    path: ['model3d'],
    message:
      'LIB_Footprint.modify has no documented way to clear a footprint 3D model (null is not accepted by the native signature); only linking is supported for footprints.',
  });

export const openInEditorInputSchema = z.strictObject({
  kind: z.enum(['footprint', 'symbol']),
  uuid: uuidSchema,
  libraryUuid: uuidSchema,
});

export type CreateFootprintInput = z.infer<typeof createFootprintInputSchema>;
export type CreateSymbolInput = z.infer<typeof createSymbolInputSchema>;
export type CreateDeviceInput = z.infer<typeof createDeviceInputSchema>;
export type Link3dModelInput = z.infer<typeof link3dModelInputSchema>;

// ── Small value helpers ──────────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function pickDefined(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

// ── Library list ─────────────────────────────────────────────────────────────

export interface LibraryEntry {
  role: 'personal' | 'project' | 'system' | 'other';
  uuid: string;
  name?: string;
}

/** Combine the role getters and getAllLibrariesList() into one de-duplicated list. */
export function mergeLibraries(
  roles: Readonly<Record<'personal' | 'project' | 'system', unknown>>,
  all: unknown,
): LibraryEntry[] {
  const entries: LibraryEntry[] = [];
  const seen = new Set<string>();
  for (const role of ['personal', 'project', 'system'] as const) {
    const uuid = str(roles[role]);
    if (uuid && !seen.has(uuid)) {
      seen.add(uuid);
      entries.push({ role, uuid });
    }
  }
  for (const item of Array.isArray(all) ? all : []) {
    const uuid = isRecord(item) ? str(item.uuid) : undefined;
    if (!uuid) continue;
    const name = isRecord(item) ? str(item.name) : undefined;
    const existing = entries.find((entry) => entry.uuid === uuid);
    if (existing) existing.name = name ?? existing.name;
    else {
      seen.add(uuid);
      entries.push({ role: 'other', uuid, ...(name ? { name } : {}) });
    }
  }
  return entries;
}

// ── Native argument builders ─────────────────────────────────────────────────
// Positional optional arguments in the middle of a list would become JSON null (which many
// native setters read as "clear"), so interior optionals get explicit neutral defaults
// ([] classification, '' description) and trailing undefined values are dropped entirely.

function trimTrailingUndefined(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

export function buildCreateFootprintArgs(input: CreateFootprintInput): unknown[] {
  return trimTrailingUndefined([
    input.libraryUuid,
    input.name,
    input.classification ?? [],
    input.description,
  ]);
}

export function buildCreateSymbolArgs(input: CreateSymbolInput): unknown[] {
  return trimTrailingUndefined([
    input.libraryUuid,
    input.name,
    input.classification ?? [],
    input.symbolType,
    input.description,
  ]);
}

export function buildDeviceAssociation(input: CreateDeviceInput): Record<string, unknown> {
  const ref = (item: { uuid: string; libraryUuid: string } | undefined) =>
    item ? { uuid: item.uuid, libraryUuid: item.libraryUuid } : undefined;
  return pickDefined({
    symbol: ref(input.symbol),
    footprint: ref(input.footprint),
    model3D: ref(input.model3d),
  });
}

export function buildDeviceProperty(input: CreateDeviceInput): Record<string, unknown> | undefined {
  const property = pickDefined({
    designator: input.designator,
    addIntoBom: input.addIntoBom,
    addIntoPcb: input.addIntoPcb,
    manufacturer: input.manufacturer,
    manufacturerId: input.manufacturerId,
    supplierId: input.supplierId,
  });
  return Object.keys(property).length > 0 ? property : undefined;
}

export function buildCreateDeviceArgs(input: CreateDeviceInput): unknown[] {
  const property = buildDeviceProperty(input);
  return trimTrailingUndefined([
    input.libraryUuid,
    input.name,
    input.classification ?? [],
    buildDeviceAssociation(input),
    // A property object after an omitted description would leave an interior null.
    input.description ?? (property === undefined ? undefined : ''),
    property,
  ]);
}

export interface ResolvedModelRef {
  uuid: string;
  libraryUuid: string;
  name: string;
}

/** modify() overwrites every positional field it is given, so existing values are re-sent
 * unchanged (null description = clear nothing when none exists). */
export function buildFootprintLinkArgs(
  current: Record<string, unknown>,
  input: { uuid: string; libraryUuid: string },
  model: ResolvedModelRef,
): unknown[] {
  return [
    input.uuid,
    input.libraryUuid,
    current.name,
    current.classification ?? [],
    typeof current.description === 'string' ? current.description : '',
    isRecord(current.otherProperty) ? current.otherProperty : {},
    { name: model.name, uuid: model.uuid, libraryUuid: model.libraryUuid },
  ];
}

export function buildDeviceLinkArgs(
  current: Record<string, unknown>,
  input: { uuid: string; libraryUuid: string },
  model: ResolvedModelRef | null,
): unknown[] {
  const model3D = model ? { uuid: model.uuid, libraryUuid: model.libraryUuid } : null;
  // modify() overwrites classification, so the device's actual classification is re-sent.
  return [input.uuid, input.libraryUuid, current.name, current.classification ?? [], { model3D }];
}

// ── Read-back comparators ────────────────────────────────────────────────────

export interface ReadBackCheck {
  mismatches: string[];
  warnings: string[];
}

function expectEqual(
  mismatches: string[],
  field: string,
  actual: unknown,
  expected: unknown,
): void {
  if (actual !== expected) {
    mismatches.push(
      `${field}: expected ${JSON.stringify(expected)}, read back ${JSON.stringify(actual)}`,
    );
  }
}

/** Name (and description when requested) must survive a get() read-back. */
export function checkNamedItem(
  item: unknown,
  expected: { name: string; description?: string },
): ReadBackCheck {
  const mismatches: string[] = [];
  if (!isRecord(item)) return { mismatches: ['read-back returned no item'], warnings: [] };
  expectEqual(mismatches, 'name', item.name, expected.name);
  if (expected.description !== undefined)
    expectEqual(mismatches, 'description', item.description, expected.description);
  return { mismatches, warnings: [] };
}

export function checkSymbolItem(item: unknown, input: CreateSymbolInput): ReadBackCheck {
  const check = checkNamedItem(item, input);
  if (isRecord(item) && item.type !== input.symbolType)
    check.mismatches.push(`type: expected ${input.symbolType}, read back ${String(item.type)}`);
  return check;
}

function primaryIdOf(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined;
  const records = list.filter(isRecord);
  const primary = records.find((entry) => entry.isPrimary === true) ?? records[0];
  return primary ? str(primary.uuid) : undefined;
}

function associationOf(item: unknown): Record<string, unknown> {
  return isRecord(item) && isRecord(item.association) ? item.association : {};
}

export function deviceSymbolUuid(item: unknown): string | undefined {
  const assoc = associationOf(item);
  const symbol = isRecord(assoc.symbol) ? str(assoc.symbol.uuid) : undefined;
  return primaryIdOf(assoc.symbols) ?? symbol ?? str(assoc.symbolUuid);
}

export function deviceFootprintUuid(item: unknown): string | undefined {
  const assoc = associationOf(item);
  const footprint = isRecord(assoc.footprint) ? str(assoc.footprint.uuid) : undefined;
  return primaryIdOf(assoc.footprints) ?? footprint ?? str(assoc.footprintUuid);
}

/** LIB_Device.get does not declare model3D on ILIB_DeviceAssociationItem; read it only when a
 * runtime happens to expose it. `undefined` means "not readable". */
export function deviceModelUuid(item: unknown): string | undefined | null {
  const assoc = associationOf(item);
  if (!('model3D' in assoc)) return undefined;
  return isRecord(assoc.model3D) ? (str(assoc.model3D.uuid) ?? null) : null;
}

export const MODEL3D_UNREADABLE_WARNING =
  'The 3D model association cannot be read back: ILIB_DeviceItem.association has no model3D field in pro-api-types 0.4.33. Confirm it in the EasyEDA device editor.';

const PROPERTY_FIELDS = [
  'designator',
  'addIntoBom',
  'addIntoPcb',
  'manufacturer',
  'manufacturerId',
  'supplierId',
] as const;

export function checkDeviceItem(item: unknown, input: CreateDeviceInput): ReadBackCheck {
  const check = checkNamedItem(item, input);
  if (!isRecord(item)) return check;
  expectEqual(check.mismatches, 'symbol.uuid', deviceSymbolUuid(item), input.symbol.uuid);
  if (input.footprint)
    expectEqual(
      check.mismatches,
      'footprint.uuid',
      deviceFootprintUuid(item),
      input.footprint.uuid,
    );
  const property = isRecord(item.property) ? item.property : {};
  for (const field of PROPERTY_FIELDS) {
    if (input[field] !== undefined)
      expectEqual(check.mismatches, field, property[field], input[field]);
  }
  if (input.model3d) check.warnings.push(...model3dWarnings(item, input.model3d.uuid, check));
  return check;
}

function model3dWarnings(item: unknown, expected: string | null, check: ReadBackCheck): string[] {
  const actual = deviceModelUuid(item);
  if (actual === undefined) return [MODEL3D_UNREADABLE_WARNING];
  expectEqual(check.mismatches, 'model3D.uuid', actual, expected);
  return [];
}

/** Footprint read-back after a link: the 3D model uuid must match (null = none). */
export function checkFootprintLink(item: unknown, modelUuid: string): ReadBackCheck {
  const mismatches: string[] = [];
  if (!isRecord(item)) return { mismatches: ['read-back returned no footprint'], warnings: [] };
  const model = isRecord(item.model3D) ? str(item.model3D.uuid) : undefined;
  expectEqual(mismatches, 'model3D.uuid', model, modelUuid);
  return { mismatches, warnings: [] };
}

/** Device read-back after a link: model checked only when readable. */
export function checkDeviceLink(item: unknown, modelUuid: string | null): ReadBackCheck {
  const check: ReadBackCheck = { mismatches: [], warnings: [] };
  if (!isRecord(item)) return { mismatches: ['read-back returned no device'], warnings: [] };
  check.warnings.push(...model3dWarnings(item, modelUuid, check));
  return check;
}

export interface PreservationCheck {
  field: string;
  preserved: boolean;
}

function canonical(value: unknown): string {
  return JSON.stringify(value ?? null);
}

const DEVICE_PRESERVED_FIELDS: ReadonlyArray<[string, (item: unknown) => unknown]> = [
  ['name', (item) => (isRecord(item) ? item.name : undefined)],
  ['description', (item) => (isRecord(item) ? item.description : undefined)],
  ['classification', (item) => (isRecord(item) ? (item.classification ?? []) : undefined)],
  ['symbol', deviceSymbolUuid],
  ['footprint', deviceFootprintUuid],
  ['thumbnail', (item) => associationOf(item).images],
];

const FOOTPRINT_PRESERVED_FIELDS: ReadonlyArray<[string, (item: unknown) => unknown]> = [
  ['name', (item) => (isRecord(item) ? item.name : undefined)],
  ['description', (item) => (isRecord(item) ? item.description : undefined)],
  ['classification', (item) => (isRecord(item) ? item.classification : undefined)],
];

/** Compare fields that a 3D link must not change (L1_library.ts notes thumbnail loss on
 * 3.2.206 after Device writes). Never repaired automatically. */
export function preservationChecks(
  target: 'footprint' | 'device',
  before: unknown,
  after: unknown,
): PreservationCheck[] {
  const fields = target === 'device' ? DEVICE_PRESERVED_FIELDS : FOOTPRINT_PRESERVED_FIELDS;
  return fields.map(([field, read]) => ({
    field,
    preserved: canonical(read(before)) === canonical(read(after)),
  }));
}

/** Editor-document expectation for open_in_editor read-back. */
export function checkEditorDocument(
  info: unknown,
  expected: { kind: 'footprint' | 'symbol'; uuid: string; libraryUuid: string },
): string[] {
  if (!isRecord(info)) return ['No focused editor document was reported.'];
  const problems: string[] = [];
  const types = expected.kind === 'footprint' ? [FOOTPRINT_DOCUMENT_TYPE] : SYMBOL_DOCUMENT_TYPES;
  if (typeof info.documentType !== 'number' || !types.includes(info.documentType))
    problems.push(`documentType ${String(info.documentType)} is not a ${expected.kind} editor`);
  if (info.uuid !== expected.uuid) problems.push(`focused uuid ${String(info.uuid)} differs`);
  const parent = str(info.parentLibraryUuid);
  if (parent !== undefined && parent !== expected.libraryUuid)
    problems.push(`focused library ${parent} differs`);
  return problems;
}
