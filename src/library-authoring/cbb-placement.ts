/**
 * Pure planning helpers for placing a reusable circuit block (CBB, 复用模块).
 * Native contract: pro-api-types 0.4.33 (LIB_Cbb.get, SCH_PrimitiveComponent.createCbbSymbol,
 * SCH_SourcePrimitiveComponent.addCbbCircuitFromFile, PCB_PrimitiveComponent.placeCbbPcb).
 */

export type CbbTarget = 'schematic_symbol' | 'schematic_page' | 'schematic_circuit' | 'pcb';

export interface ResolvedCbbBoard {
  name?: string;
  schematicUuid?: string;
  pageUuids: string[];
  symbolUuid?: string;
  pcbUuid?: string;
}

export interface ResolvedCbb {
  uuid: string;
  libraryUuid: string;
  name?: string;
  boards: ResolvedCbbBoard[];
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function pageUuids(schematic: Rec | undefined): string[] {
  const pages = Array.isArray(schematic?.page) ? schematic.page : [];
  return pages.map((page) => (isRecord(page) ? text(page.uuid) : undefined)).filter(isText);
}

function isText(value: string | undefined): value is string {
  return value !== undefined;
}

/** IDMT_BoardItem: { name, schematic: IDMT_SchematicItem, pcb: IDMT_PcbItem }. */
function boardOf(value: unknown): ResolvedCbbBoard | undefined {
  if (!isRecord(value)) return undefined;
  const schematic = isRecord(value.schematic) ? value.schematic : undefined;
  const pcb = isRecord(value.pcb) ? value.pcb : undefined;
  const symbol = isRecord(schematic?.cbbSymbol) ? schematic.cbbSymbol : undefined;
  const board: ResolvedCbbBoard = { pageUuids: pageUuids(schematic) };
  const name = text(value.name);
  const schematicUuid = text(schematic?.uuid);
  const symbolUuid = text(symbol?.uuid);
  const pcbUuid = text(pcb?.uuid);
  if (name) board.name = name;
  if (schematicUuid) board.schematicUuid = schematicUuid;
  if (symbolUuid) board.symbolUuid = symbolUuid;
  if (pcbUuid) board.pcbUuid = pcbUuid;
  return board;
}

export type CbbRead =
  | { state: 'present'; cbb: ResolvedCbb }
  | { state: 'absent' }
  | { state: 'unreadable'; error: string };

/**
 * Classify a LIB_Cbb.get reply (ILIB_CbbItem | undefined). Only `undefined` (null over the
 * bridge) is the documented "not found"; a record must carry the requested identity.
 */
export function classifyCbbItem(item: unknown, cbbUuid: string, libraryUuid: string): CbbRead {
  if (item === undefined || item === null) return { state: 'absent' };
  if (!isRecord(item) || item.uuid !== cbbUuid) {
    return {
      state: 'unreadable',
      error: `LIB_Cbb.get(${cbbUuid}) returned a malformed or mismatched record.`,
    };
  }
  if (item.libraryUuid !== undefined && item.libraryUuid !== libraryUuid) {
    return {
      state: 'unreadable',
      error: `LIB_Cbb.get(${cbbUuid}) reported library ${String(item.libraryUuid)}, not ${libraryUuid}.`,
    };
  }
  const boards = Array.isArray(item.boards) ? item.boards : [];
  const cbb: ResolvedCbb = {
    uuid: cbbUuid,
    libraryUuid,
    boards: boards.map(boardOf).filter((board): board is ResolvedCbbBoard => !!board),
  };
  const name = text(item.name);
  if (name) cbb.name = name;
  return { state: 'present', cbb };
}

export interface InnerResolution {
  /** UUID passed to native (symbol / PCB); undefined = native default (symbol only). */
  innerUuid?: string;
  problems: string[];
  warnings: string[];
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter(isText))];
}

function resolveSymbol(cbb: ResolvedCbb, explicit: string | undefined): InnerResolution {
  const symbols = unique(cbb.boards.map((board) => board.symbolUuid));
  if (explicit === undefined) {
    return symbols.length === 1
      ? { innerUuid: symbols[0], problems: [], warnings: [] }
      : {
          problems: [],
          warnings: [
            symbols.length === 0
              ? 'CBB_SYMBOL_UNLISTED: LIB_Cbb.get lists no module symbol; native uses the module default symbol.'
              : `CBB_SYMBOL_DEFAULT: the CBB lists ${symbols.length} symbols; native uses the module default symbol. Pass innerUuid to pick one.`,
          ],
        };
  }
  if (symbols.length === 0) {
    return {
      innerUuid: explicit,
      problems: [],
      warnings: [
        'CBB_SYMBOL_UNCHECKED: LIB_Cbb.get lists no module symbol, so innerUuid could not be checked.',
      ],
    };
  }
  return symbols.includes(explicit)
    ? { innerUuid: explicit, problems: [], warnings: [] }
    : {
        problems: [`INNER_UUID_NOT_IN_CBB: symbol ${explicit} is not listed by the CBB.`],
        warnings: [],
      };
}

function resolveCircuit(cbb: ResolvedCbb, explicit: string | undefined): InnerResolution {
  const schematics = unique(cbb.boards.map((board) => board.schematicUuid));
  const warnings =
    schematics.length > 1
      ? [
          `CBB_MULTI_SCHEMATIC: the CBB lists ${schematics.length} schematics; the native circuit API places the module archive and cannot select one.`,
        ]
      : [];
  if (explicit === undefined) return { problems: [], warnings };
  return schematics.includes(explicit)
    ? { innerUuid: explicit, problems: [], warnings }
    : {
        problems: [`INNER_UUID_NOT_IN_CBB: schematic ${explicit} is not listed by the CBB.`],
        warnings,
      };
}

/** A required inner UUID: the explicit one if the CBB lists it, else the single listed one. */
function resolveRequired(
  listed: string[],
  label: string,
  code: string,
  explicit: string | undefined,
): InnerResolution {
  if (explicit !== undefined) {
    return listed.includes(explicit)
      ? { innerUuid: explicit, problems: [], warnings: [] }
      : {
          problems: [`INNER_UUID_NOT_IN_CBB: ${label} ${explicit} is not listed by the CBB.`],
          warnings: [],
        };
  }
  if (listed.length === 1) return { innerUuid: listed[0], problems: [], warnings: [] };
  return {
    problems: [
      listed.length === 0
        ? `CBB_${code}_MISSING: LIB_Cbb.get lists no ${label} for this CBB.`
        : `CBB_${code}_AMBIGUOUS: the CBB lists ${listed.length} ${label}s; pass innerUuid.`,
    ],
    warnings: [],
  };
}

function resolvePcb(cbb: ResolvedCbb, explicit: string | undefined): InnerResolution {
  return resolveRequired(unique(cbb.boards.map((board) => board.pcbUuid)), 'PCB', 'PCB', explicit);
}

function resolvePage(cbb: ResolvedCbb, explicit: string | undefined): InnerResolution {
  const pages = unique(cbb.boards.flatMap((board) => board.pageUuids));
  return resolveRequired(pages, 'schematic page', 'PAGE', explicit);
}

const RESOLVERS: Record<CbbTarget, (cbb: ResolvedCbb, explicit?: string) => InnerResolution> = {
  schematic_symbol: resolveSymbol,
  schematic_page: resolvePage,
  schematic_circuit: resolveCircuit,
  pcb: resolvePcb,
};

/** Pick the inner UUID the native call needs, checked against the resolved CBB. */
export function resolveInnerUuid(
  target: CbbTarget,
  cbb: ResolvedCbb,
  explicit?: string,
): InnerResolution {
  return RESOLVERS[target](cbb, explicit);
}

/**
 * ESCH_SourceErrorCode (d.ts 0.4.33 ~3141). Source APIs report failures in the envelope and
 * never throw. 'rejected' codes are refusals of the request (not_applied once the page
 * inventory reads back unchanged); 'ambiguous' codes may follow a partial write (unknown).
 */
export type SourceErrorClass = 'rejected' | 'ambiguous';

export const SOURCE_ERROR_CODES: Readonly<
  Record<string, { kind: SourceErrorClass; meaning: string }>
> = {
  PROJECT_NOT_FOUND: { kind: 'rejected', meaning: 'project not found or not loaded' },
  SCHEMATIC_NOT_FOUND: { kind: 'rejected', meaning: 'no schematic with that name' },
  BOARD_NOT_FOUND: { kind: 'rejected', meaning: 'no board with that name' },
  PCB_NOT_FOUND: { kind: 'rejected', meaning: 'no PCB with that name' },
  PAGE_NOT_FOUND: { kind: 'rejected', meaning: 'no page with that name in the schematic' },
  PRIMITIVE_NOT_FOUND: { kind: 'rejected', meaning: 'primitive id not found' },
  PRIMITIVE_TYPE_MISMATCH: { kind: 'rejected', meaning: 'primitive has another type' },
  DEVICE_NOT_FOUND: { kind: 'rejected', meaning: 'device not found in the library' },
  DEVICE_AMBIGUOUS: { kind: 'rejected', meaning: 'device name matches several items' },
  LIB_FILE_MULTI_OBJECTS: { kind: 'rejected', meaning: 'library file holds several objects' },
  LIB_FILE_NO_PLACEABLE_OBJECT: { kind: 'rejected', meaning: 'library file has nothing to place' },
  CBB_FILE_INVALID: { kind: 'rejected', meaning: 'not a usable CBB archive' },
  CBB_IMPORT_FAILED: {
    kind: 'ambiguous',
    meaning: 'importing the module into the project library failed',
  },
  CBB_NAME_CONFLICT: {
    kind: 'rejected',
    meaning: 'the project already has a different module with this name; use nameConflict=rename',
  },
  CBB_PLACE_REJECTED: {
    kind: 'rejected',
    meaning: 'target canvas refused (read-only, self-nesting or wrong type)',
  },
  DUPLICATE_DESIGNATOR: { kind: 'rejected', meaning: 'designator already used on the page' },
  DESIGNATOR_INVALID: { kind: 'rejected', meaning: 'invalid designator' },
  ATTRIBUTE_KEY_NOT_FOUND: { kind: 'rejected', meaning: 'attribute key not on the device' },
  PIN_NOT_FOUND: { kind: 'rejected', meaning: 'pin not found' },
  WIRE_GEOMETRY_INVALID: { kind: 'rejected', meaning: 'invalid wire geometry' },
  NET_NOT_FOUND: { kind: 'rejected', meaning: 'net not found' },
  REGION_INVALID: { kind: 'rejected', meaning: 'empty region' },
  PARAM_REQUIRED: { kind: 'rejected', meaning: 'a required parameter is missing' },
  PARAM_CONFLICT: { kind: 'rejected', meaning: 'conflicting parameters (e.g. cbbUuid vs archive)' },
  PARAM_INVALID: { kind: 'rejected', meaning: 'a parameter value is not allowed' },
  REPLACE_REJECTED: { kind: 'rejected', meaning: 'replacement refused' },
  GROUP_NOT_FOUND: { kind: 'rejected', meaning: 'group id not found' },
  NET_CONFLICT: { kind: 'rejected', meaning: 'would merge named nets' },
  NO_CONNECT_BLOCKED: { kind: 'rejected', meaning: 'blocked by a no-connect marker' },
  NOT_IMPLEMENTED: {
    kind: 'rejected',
    meaning: 'the native API is a placeholder in this EasyEDA build and writes nothing',
  },
  INTERNAL_ERROR: { kind: 'ambiguous', meaning: 'internal native error' },
  PERSIST_TIMEOUT: { kind: 'ambiguous', meaning: 'persistence queue timed out' },
  PERSIST_FAILED: { kind: 'ambiguous', meaning: 'the last persistence failed' },
};

export function classifySourceError(code: string): { kind: SourceErrorClass; meaning: string } {
  const known = Object.hasOwn(SOURCE_ERROR_CODES, code) ? SOURCE_ERROR_CODES[code] : undefined;
  return known ?? { kind: 'ambiguous', meaning: 'undocumented source error code' };
}

/** Inventory keyed by native class. */
export type ClassInventory = Record<string, readonly string[]>;

export interface ReturnedIdCheck {
  /** Returned ids that existed in a baseline inventory: never owned, never deleted. */
  stale: string[];
  /** Fresh returned ids per native class that lists them after the write. */
  mapped: Record<string, string[]>;
  /** Fresh returned ids no class lists after the write. */
  unmapped: string[];
}

/** Classify the ids a placement returned against baseline and post-write inventories. */
export function checkReturnedIds(
  ids: readonly string[],
  before: ClassInventory,
  after: ClassInventory,
): ReturnedIdCheck {
  const baseline = new Set(Object.values(before).flat());
  const result: ReturnedIdCheck = { stale: [], mapped: {}, unmapped: [] };
  for (const id of ids) {
    if (baseline.has(id)) {
      result.stale.push(id);
      continue;
    }
    const owner = Object.keys(after).find((cls) => after[cls]?.includes(id));
    if (owner === undefined) result.unmapped.push(id);
    else (result.mapped[owner] ??= []).push(id);
  }
  return result;
}

/** Exact equality of two class inventories (same classes, same id sets). */
export function inventoriesEqual(before: ClassInventory, after: ClassInventory): boolean {
  const keys = Object.keys(before);
  if (keys.length !== Object.keys(after).length) return false;
  return keys.every((cls) => {
    const left = new Set(before[cls]);
    const right = after[cls];
    return right !== undefined && right.length === left.size && right.every((id) => left.has(id));
  });
}

/** Ids present after but not before, per class (classes with none are omitted). */
export function inventoryAddedByClass(
  before: ClassInventory,
  after: ClassInventory,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [cls, ids] of Object.entries(after)) {
    const known = new Set(before[cls] ?? []);
    const added = [...new Set(ids)].filter((id) => !known.has(id));
    if (added.length > 0) result[cls] = added;
  }
  return result;
}

/** Ids present after but not before, across all classes. */
export function inventoryAdded(before: ClassInventory, after: ClassInventory): string[] {
  const baseline = new Set(Object.values(before).flat());
  return [...new Set(Object.values(after).flat())].filter((id) => !baseline.has(id));
}
