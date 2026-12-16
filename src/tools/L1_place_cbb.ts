import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  checkReturnedIds,
  classifyCbbItem,
  classifySourceError,
  inventoriesEqual,
  inventoryAdded,
  inventoryAddedByClass,
  resolveInnerUuid,
  type ClassInventory,
  type ResolvedCbb,
} from '../library-authoring/cbb-placement.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeTimeout,
  isNativeUnavailable,
  nativePrimitiveId,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeCallOptions,
  type NativeWriteEnvelopeInput,
  type RollbackStatus,
} from './native-call.js';
import {
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { applyGate, describeError, refusedBeforeNative } from './native-op-runner.js';
import { getOpenGroup } from './pcb-command-group.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const READ_TIMEOUT_MS = 30_000;
const SYMBOL_TIMEOUT_MS = 60_000;
const PCB_TIMEOUT_MS = 120_000;
const PAGE_TIMEOUT_MS = 120_000;
/** Above the extension's own CBB file fetch deadline, so a slow fetch refuses cleanly. */
const CIRCUIT_TIMEOUT_MS = 180_000;
const CBB_READ_DEPTH = 8;
const ID_DEPTH = 3;
const COORD_TOLERANCE = 1e-6;
const CBB_SYMBOL_TYPE = 'block_symbol';
const CIRCUIT_METHOD = 'schematic.placeCbbCircuit';
const SYMBOL_CLASS = 'SCH_PrimitiveComponent';
const PCB_CLASS = 'PCB_PrimitiveComponent';

/** Source writes refresh the editor snapshot asynchronously (d.ts TSCH_SourceResult). */
export const circuitSettle = { reads: 4, delayMs: 300 };

/** Schematic page classes whose ids a placed circuit can own (d.ts getAllPrimitiveId). */
const CIRCUIT_CLASSES = [
  'SCH_PrimitiveComponent',
  'SCH_PrimitiveWire',
  'SCH_PrimitiveBus',
  'SCH_PrimitiveText',
  'SCH_PrimitiveRectangle',
  'SCH_PrimitiveCircle',
  'SCH_PrimitiveArc',
  'SCH_PrimitivePolygon',
  'SCH_PrimitiveGenericPort',
] as const;

/** Classes a placed CBB page can add to the pinned page; attributes carry net labels. */
const PAGE_CLASSES = [...CIRCUIT_CLASSES, 'SCH_PrimitiveAttribute'] as const;

/** Extension refusals raised before addCbbCircuitFromFile runs. */
const CIRCUIT_PRE_WRITE_CODES = new Set([
  'CBB_FILE_UNAVAILABLE',
  'CBB_SOURCE_IDENTITY_UNAVAILABLE',
]);

// ── schemas ─────────────────────────────────────────────────────────────────

const uuidField = z.string().trim().min(1).max(128);
const targetSchema = z.enum(['schematic_symbol', 'schematic_page', 'schematic_circuit', 'pcb']);

const placeCbbInput = z.object({
  mode: z
    .enum(['preview', 'apply'])
    .default('preview')
    .describe(
      'preview resolves the CBB and reads state only; apply writes and needs confirmWrite.',
    ),
  target: targetSchema.describe(
    'schematic_page (recommended): module page; schematic_symbol: module symbol; schematic_circuit: not implemented natively in API 0.4.33; pcb: module PCB.',
  ),
  cbbUuid: uuidField.describe(
    'CBB (reuse module) UUID, e.g. from easyeda_library_search kind cbb.',
  ),
  libraryUuid: uuidField.describe('Library holding the CBB.'),
  innerUuid: uuidField
    .optional()
    .describe(
      'Optional CBB symbol / schematic / PCB UUID; resolved from LIB_Cbb.get when omitted.',
    ),
  x: z.number().finite().describe('X: schematic 10 mil units, PCB mil. Circuit: content top-left.'),
  y: z.number().finite().describe('Y: schematic 10 mil units (Y up), PCB mil.'),
  rotation: z
    .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
    .optional()
    .describe('schematic_symbol only.'),
  mirror: z.boolean().optional().describe('schematic_symbol only.'),
  nameConflict: z
    .enum(['reject', 'rename'])
    .optional()
    .describe(
      'schematic_circuit only; default reject. rename creates module_N (next free number).',
    ),
  confirmWrite: z
    .literal(true)
    .optional()
    .describe('Must be the literal boolean true to allow mode=apply.'),
  expectedSchematicPageUuid: uuidField
    .optional()
    .describe('Schematic targets: expected focused page; refused if another page is focused.'),
  expectedPcbUuid: uuidField
    .optional()
    .describe('pcb target: expected focused PCB; refused if another PCB is focused.'),
  expectedProjectUuid: uuidField
    .optional()
    .describe('Optional owning project UUID checked together with the pinned document.'),
});
type PlaceCbbInput = z.infer<typeof placeCbbInput>;
type CbbTarget = z.infer<typeof targetSchema>;

const planStepSchema = z.object({ path: z.string(), args: z.array(z.unknown()) });

const placeCbbOutput = z.object({
  ...nativeWriteEnvelopeShape,
  target: targetSchema,
  plan: z.array(planStepSchema).describe('Native or bridge calls the request maps to.'),
  preflight: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
  cbb: z
    .object({
      uuid: z.string(),
      libraryUuid: z.string(),
      name: z.string().optional(),
      boards: z.array(
        z.object({
          name: z.string().optional(),
          schematicUuid: z.string().optional(),
          pageUuids: z.array(z.string()),
          symbolUuid: z.string().optional(),
          pcbUuid: z.string().optional(),
        }),
      ),
    })
    .optional()
    .describe('CBB as resolved by LIB_Cbb.get.'),
  innerUuid: z.string().optional().describe('Resolved inner symbol / schematic / PCB UUID.'),
  pinnedDocument: z
    .object({ uuid: z.string(), documentType: z.number().int(), source: z.string() })
    .optional(),
  primitiveId: z.string().optional().describe('schematic_symbol: created primitive id.'),
  placement: z
    .object({
      primitiveIds: z.array(z.string()),
      groupId: z.string(),
      groupName: z.string().optional(),
      moduleName: z.string().optional(),
      cbbUuid: z.string().optional(),
      landingLibraryUuid: z.string().optional(),
    })
    .optional()
    .describe('schematic_circuit: ids and group returned by the source API.'),
  candidateIds: z
    .array(z.string())
    .optional()
    .describe('New ids seen by inventory delta: unowned candidates, never deleted.'),
  sourceError: z.object({ code: z.string(), message: z.string(), meaning: z.string() }).optional(),
  warnings: z.array(z.string()),
});
type PlaceCbbOutput = z.infer<typeof placeCbbOutput>;
type PlanStep = z.infer<typeof planStepSchema>;

// ── output frame ────────────────────────────────────────────────────────────

interface Frame {
  input: PlaceCbbInput;
  plan: PlanStep[];
  cbb?: ResolvedCbb;
  innerUuid?: string;
  pin?: PinnedTargetDocument;
  warnings: string[];
}

type Extras = Partial<
  Pick<PlaceCbbOutput, 'primitiveId' | 'placement' | 'candidateIds' | 'sourceError'>
> & { problems?: string[] };

function output(
  frame: Frame,
  envelope: Omit<NativeWriteEnvelopeInput, 'mode'>,
  extras: Extras = {},
): PlaceCbbOutput {
  const { problems = [], ...rest } = extras;
  return {
    ...nativeWriteEnvelope({ ...envelope, mode: frame.input.mode }),
    target: frame.input.target,
    plan: frame.plan,
    preflight: { ok: problems.length === 0, problems },
    ...(frame.cbb ? { cbb: frame.cbb } : {}),
    ...(frame.innerUuid !== undefined ? { innerUuid: frame.innerUuid } : {}),
    ...(frame.pin
      ? {
          pinnedDocument: {
            uuid: frame.pin.uuid,
            documentType: frame.pin.documentType,
            source: frame.pin.source,
          },
        }
      : {}),
    ...rest,
    warnings: [...frame.warnings],
  };
}

function refuse(frame: Frame, problems: string[]): PlaceCbbOutput {
  return output(frame, { writeOutcome: 'not_attempted', errors: problems }, { problems });
}

// ── static validation ───────────────────────────────────────────────────────

function unsupported(input: PlaceCbbInput, keys: Array<keyof PlaceCbbInput>): string[] {
  const given = keys.filter((key) => input[key] !== undefined);
  return given.length > 0
    ? [`UNSUPPORTED_FIELDS: ${given.join(', ')} do not apply to target ${input.target}.`]
    : [];
}

const TARGET_ONLY_FIELDS: Record<CbbTarget, Array<keyof PlaceCbbInput>> = {
  schematic_symbol: ['nameConflict', 'expectedPcbUuid'],
  schematic_page: ['rotation', 'mirror', 'nameConflict', 'expectedPcbUuid'],
  schematic_circuit: ['rotation', 'mirror', 'expectedPcbUuid'],
  pcb: ['rotation', 'mirror', 'nameConflict', 'expectedSchematicPageUuid'],
};

function staticProblems(input: PlaceCbbInput): string[] {
  return [
    ...unsupported(input, TARGET_ONLY_FIELDS[input.target]),
    ...applyGate(input.mode, input.confirmWrite),
  ];
}

// ── shared reads ────────────────────────────────────────────────────────────

interface Run {
  ctx: ToolContext;
  frame: Frame;
  pin: PinnedTargetDocument;
  opts: NativeCallOptions;
}

function invalidShape(path: string): Error {
  return Object.assign(new Error(`${path} returned an unexpected shape.`), {
    code: 'NATIVE_RESULT_INVALID',
  });
}

async function resolveCbb(ctx: ToolContext, frame: Frame): Promise<string[]> {
  const { cbbUuid, libraryUuid, target, innerUuid } = frame.input;
  let reply: unknown;
  try {
    // Library read: never carries the pinned document guard.
    reply = await callNative(ctx, 'LIB_Cbb.get', [cbbUuid, libraryUuid], {
      maxDepth: CBB_READ_DEPTH,
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch (error) {
    return [describeError(error, 'LIB_Cbb.get')];
  }
  const read = classifyCbbItem(reply, cbbUuid, libraryUuid);
  if (read.state === 'absent') {
    return [`CBB_NOT_FOUND: LIB_Cbb.get found no CBB ${cbbUuid} in library ${libraryUuid}.`];
  }
  if (read.state === 'unreadable') return [`CBB_UNREADABLE: ${read.error}`];
  frame.cbb = read.cbb;
  const inner = resolveInnerUuid(target, read.cbb, innerUuid);
  if (inner.innerUuid !== undefined) frame.innerUuid = inner.innerUuid;
  frame.warnings.push(...inner.warnings);
  return inner.problems;
}

async function readIds(run: Run, cls: string): Promise<string[]> {
  const path = `${cls}.getAllPrimitiveId`;
  const ids = await callNative(run.ctx, path, [], {
    ...run.opts,
    maxDepth: ID_DEPTH,
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw invalidShape(path);
  return ids as string[];
}

async function tryReadIds(run: Run, cls: string): Promise<{ ids?: string[]; error?: string }> {
  try {
    return { ids: await readIds(run, cls) };
  } catch (error) {
    return { error: describeError(error, `${cls}.getAllPrimitiveId`) };
  }
}

interface Delta {
  candidates: string[];
  missing: string[];
  unchanged: boolean;
}

function delta(before: readonly string[], after: readonly string[]): Delta {
  const known = new Set(before);
  const now = new Set(after);
  const candidates = [...now].filter((id) => !known.has(id));
  const missing = [...known].filter((id) => !now.has(id));
  return { candidates, missing, unchanged: candidates.length === 0 && missing.length === 0 };
}

function baselineWarnings(d: Delta): string[] {
  return d.missing.length > 0
    ? [`BASELINE_CHANGED: ${d.missing.join(', ')} vanished from the inventory during the call.`]
    : [];
}

/** One single-list read after a failed or unacknowledged single-class write. */
async function probeSingle(
  run: Run,
  cls: string,
  before: readonly string[],
  message: string,
  mayClaimNotApplied: boolean,
): Promise<PlaceCbbOutput> {
  const read = await tryReadIds(run, cls);
  if (!read.ids) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      errors: [message, read.error ?? 'READ_BACK_FAILED: inventory unreadable.'],
    });
  }
  const d = delta(before, read.ids);
  run.frame.warnings.push(...baselineWarnings(d));
  return output(
    run.frame,
    {
      writeOutcome: mayClaimNotApplied && d.unchanged ? 'not_applied' : 'unknown',
      readBack: { beforeCount: before.length, afterCount: read.ids.length },
      errors: [message],
    },
    { candidateIds: d.candidates },
  );
}

function thrownWrite(
  run: Run,
  error: unknown,
  where: string,
  probe: () => Promise<PlaceCbbOutput>,
): Promise<PlaceCbbOutput> {
  if (refusedBeforeNative(error)) {
    return Promise.resolve(refuse(run.frame, [describeError(error, where)]));
  }
  return probe();
}

// ── schematic_symbol ────────────────────────────────────────────────────────

function symbolArgs(input: PlaceCbbInput, inner: string | undefined): unknown[] {
  const ref = {
    libraryUuid: input.libraryUuid,
    cbbUuid: input.cbbUuid,
    ...(inner !== undefined ? { uuid: inner } : {}),
  };
  // An omitted middle argument would reach native as JSON null; send 0 when mirror is set.
  if (input.mirror !== undefined) return [ref, input.x, input.y, input.rotation ?? 0, input.mirror];
  if (input.rotation !== undefined) return [ref, input.x, input.y, input.rotation];
  return [ref, input.x, input.y];
}

function sameValue(key: string, got: unknown, want: unknown): boolean {
  if (typeof want !== 'number') return got === want;
  if (typeof got !== 'number') return false;
  if (key !== 'Rotation') return Math.abs(got - want) <= COORD_TOLERANCE;
  const d = (((got - want) % 360) + 360) % 360;
  return d <= COORD_TOLERANCE || 360 - d <= COORD_TOLERANCE;
}

interface SymbolCheck {
  problems: string[];
  unverified: string[];
}

function checkSymbolState(input: PlaceCbbInput, state: Record<string, unknown>): SymbolCheck {
  const expected: Record<string, unknown> = { X: input.x, Y: input.y };
  if (input.rotation !== undefined) expected.Rotation = input.rotation;
  if (input.mirror !== undefined) expected.Mirror = input.mirror;
  const check: SymbolCheck = { problems: [], unverified: [] };
  for (const [key, want] of Object.entries(expected)) {
    const got = state[key];
    if (got === undefined || got === null) check.unverified.push(`${key} was not reported`);
    else if (!sameValue(key, got, want))
      check.problems.push(`${key} is ${String(got)}, expected ${String(want)}`);
  }
  if (state.ComponentType !== CBB_SYMBOL_TYPE) {
    check.unverified.push(
      `ComponentType is ${String(state.ComponentType)}, expected ${CBB_SYMBOL_TYPE}`,
    );
  }
  return check;
}

async function compensateSymbol(
  run: Run,
  before: readonly string[],
  id: string,
): Promise<{ rollback: RollbackStatus; errors: string[]; unchanged: boolean }> {
  try {
    const reply = await callNative(run.ctx, `${SYMBOL_CLASS}.delete`, [[id]], run.opts);
    if (reply !== true) {
      return {
        rollback: 'failed',
        unchanged: false,
        errors: [
          `COMPENSATION_REJECTED: delete(${id}) returned ${JSON.stringify(reply) ?? 'undefined'}.`,
        ],
      };
    }
  } catch (error) {
    return {
      rollback: 'failed',
      unchanged: false,
      errors: [describeError(error, 'compensating delete')],
    };
  }
  const read = await tryReadIds(run, SYMBOL_CLASS);
  if (read.ids && !read.ids.includes(id)) {
    return { rollback: 'compensated', unchanged: delta(before, read.ids).unchanged, errors: [] };
  }
  return {
    rollback: 'failed',
    unchanged: false,
    errors: [`COMPENSATION_UNVERIFIED: ${read.error ?? `${id} is still listed.`}`],
  };
}

async function verifySymbol(
  run: Run,
  before: readonly string[],
  id: string,
): Promise<PlaceCbbOutput> {
  let state: Record<string, unknown> | undefined;
  let readError: string | undefined;
  try {
    state = nativeState(await callNative(run.ctx, `${SYMBOL_CLASS}.get`, [id], run.opts));
  } catch (error) {
    readError = describeError(error, `${SYMBOL_CLASS}.get`);
  }
  if (!state) {
    return output(
      run.frame,
      {
        writeOutcome: 'applied',
        verified: false,
        readBack: { primitiveId: id },
        errors: [`READ_BACK_FAILED: ${readError ?? `${id} did not read back.`}`],
      },
      { primitiveId: id },
    );
  }
  const check = checkSymbolState(run.frame.input, state);
  const readBack = { primitiveId: id, state };
  if (check.problems.length === 0) {
    run.frame.warnings.push(...check.unverified.map((u) => `READ_BACK_UNVERIFIED: ${u}.`));
    return output(
      run.frame,
      { writeOutcome: 'applied', verified: check.unverified.length === 0, readBack, errors: [] },
      { primitiveId: id },
    );
  }
  // Compensate only by the exact fresh id this call returned.
  const undo = await compensateSymbol(run, before, id);
  return output(
    run.frame,
    {
      writeOutcome: undo.rollback === 'compensated' && undo.unchanged ? 'not_applied' : 'unknown',
      rollback: undo.rollback,
      readBack,
      errors: [`READ_BACK_MISMATCH: ${check.problems.join('; ')}.`, ...undo.errors],
    },
    { primitiveId: id },
  );
}

async function applySymbol(run: Run, before: readonly string[]): Promise<PlaceCbbOutput> {
  const [step] = run.frame.plan;
  if (!step) throw new Error('PLAN_MISSING: no native step was planned.');
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: SYMBOL_TIMEOUT_MS,
    });
  } catch (error) {
    const message = describeError(error, step.path);
    return thrownWrite(run, error, step.path, () =>
      probeSingle(run, SYMBOL_CLASS, before, message, false),
    );
  }
  const id = nativePrimitiveId(reply);
  if (id === undefined) {
    const message = `NATIVE_UNDEFINED: ${step.path} returned no primitive; a native undefined is never success.`;
    return probeSingle(run, SYMBOL_CLASS, before, message, true);
  }
  if (before.includes(id)) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      readBack: { primitiveId: id },
      errors: [
        `RETURNED_ID_NOT_FRESH: ${step.path} returned ${id}, which existed before the call; it is not treated as created and never deleted.`,
      ],
    });
  }
  return verifySymbol(run, before, id);
}

// ── schematic_circuit ───────────────────────────────────────────────────────

interface InventoryRead {
  inventory: ClassInventory;
  unavailable: string[];
}

/** Baseline: a class whose getter is missing in this runtime is skipped (its ids stay unmapped). */
async function readClassBaseline(run: Run, classes: readonly string[]): Promise<InventoryRead> {
  const result: InventoryRead = { inventory: {}, unavailable: [] };
  for (const cls of classes) {
    try {
      result.inventory[cls] = await readIds(run, cls);
    } catch (error) {
      if (!isNativeUnavailable(error)) throw error;
      result.unavailable.push(cls);
    }
  }
  return result;
}

async function readCircuitAfter(run: Run, classes: readonly string[]): Promise<ClassInventory> {
  const inventory: ClassInventory = {};
  for (const cls of classes) inventory[cls] = await readIds(run, cls);
  return inventory;
}

async function tryReadCircuitAfter(
  run: Run,
  classes: readonly string[],
): Promise<{ inventory?: ClassInventory; error?: string }> {
  try {
    return { inventory: await readCircuitAfter(run, classes) };
  } catch (error) {
    return { error: describeError(error, 'schematic inventory read-back') };
  }
}

interface CircuitPlacement {
  primitiveIds: string[];
  groupId: string;
  groupName?: string;
  moduleName?: string;
  cbbUuid?: string;
  landingLibraryUuid?: string;
}

type CircuitReply =
  | { kind: 'placed'; placement: CircuitPlacement }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(record: Record<string, unknown>, key: string): Record<string, string> {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? { [key]: value } : {};
}

function placementOf(value: unknown): CircuitPlacement | undefined {
  if (!isRecord(value)) return undefined;
  const ids = value.primitiveIds;
  const valid =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === 'string' && id.trim() !== '') &&
    new Set(ids).size === ids.length;
  if (!valid || typeof value.groupId !== 'string' || value.groupId.trim() === '') return undefined;
  return {
    primitiveIds: ids as string[],
    groupId: value.groupId,
    ...optionalText(value, 'groupName'),
    ...optionalText(value, 'moduleName'),
    ...optionalText(value, 'cbbUuid'),
    ...optionalText(value, 'landingLibraryUuid'),
  };
}

function parseCircuitReply(reply: unknown): CircuitReply {
  if (!isRecord(reply)) return { kind: 'invalid' };
  if (reply.placed === false && isRecord(reply.sourceError)) {
    const { code, message } = reply.sourceError;
    if (typeof code === 'string' && code !== '') {
      return { kind: 'error', code, message: typeof message === 'string' ? message : '' };
    }
  }
  const placement = reply.placed === true ? placementOf(reply.value) : undefined;
  return placement ? { kind: 'placed', placement } : { kind: 'invalid' };
}

/** One full inventory pass after an unacknowledged or rejected circuit placement. */
async function probeCircuit(
  run: Run,
  base: InventoryRead,
  errors: string[],
  mayClaimNotApplied: boolean,
  extras: Extras = {},
): Promise<PlaceCbbOutput> {
  const after = await tryReadCircuitAfter(run, Object.keys(base.inventory));
  if (!after.inventory) {
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        errors: [...errors, after.error ?? 'READ_BACK_FAILED: inventory unreadable.'],
      },
      extras,
    );
  }
  const unchanged = inventoriesEqual(base.inventory, after.inventory);
  return output(
    run.frame,
    { writeOutcome: mayClaimNotApplied && unchanged ? 'not_applied' : 'unknown', errors },
    { ...extras, candidateIds: inventoryAdded(base.inventory, after.inventory) },
  );
}

function circuitThrown(run: Run, base: InventoryRead, error: unknown): Promise<PlaceCbbOutput> {
  const message = describeError(error, CIRCUIT_METHOD);
  const code = bridgeErrorCode(error);
  if (refusedBeforeNative(error) || (code !== undefined && CIRCUIT_PRE_WRITE_CODES.has(code))) {
    return Promise.resolve(refuse(run.frame, [message]));
  }
  // A timeout gets at most one single-call read: the component list.
  if (isBridgeTimeout(error)) {
    return probeSingle(run, SYMBOL_CLASS, base.inventory[SYMBOL_CLASS] ?? [], message, false);
  }
  return probeCircuit(run, base, [message], false);
}

function circuitSourceError(
  run: Run,
  base: InventoryRead,
  reply: Extract<CircuitReply, { kind: 'error' }>,
): Promise<PlaceCbbOutput> {
  const { kind, meaning } = classifySourceError(reply.code);
  const sourceError = { code: reply.code, message: reply.message, meaning };
  const text = `SOURCE_${reply.code}: ${meaning}. ${reply.message}`.trim();
  return probeCircuit(run, base, [text], kind === 'rejected', { sourceError });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function settleCircuit(
  run: Run,
  base: InventoryRead,
  ids: readonly string[],
): Promise<{ inventory?: ClassInventory; error?: string }> {
  let last: { inventory?: ClassInventory; error?: string } = {};
  for (let attempt = 0; attempt < circuitSettle.reads; attempt += 1) {
    if (attempt > 0) await sleep(circuitSettle.delayMs);
    last = await tryReadCircuitAfter(run, Object.keys(base.inventory));
    if (!last.inventory) return last;
    if (checkReturnedIds(ids, base.inventory, last.inventory).unmapped.length === 0) return last;
  }
  return last;
}

async function deleteMapped(
  run: Run,
  mapped: Record<string, string[]>,
): Promise<{ failed: string[]; errors: string[] }> {
  const result = { failed: [] as string[], errors: [] as string[] };
  for (const [cls, ids] of Object.entries(mapped)) {
    try {
      const reply = await callNative(run.ctx, `${cls}.delete`, [ids], run.opts);
      if (reply !== true) {
        result.failed.push(cls);
        result.errors.push(
          `COMPENSATION_REJECTED: ${cls}.delete returned ${JSON.stringify(reply) ?? 'undefined'}.`,
        );
      }
    } catch (error) {
      result.failed.push(cls);
      result.errors.push(describeError(error, `${cls}.delete`));
    }
  }
  return result;
}

async function compensateCircuit(
  run: Run,
  base: InventoryRead,
  mapped: Record<string, string[]>,
  reason: string,
  extras: Extras,
): Promise<PlaceCbbOutput> {
  const deleted = await deleteMapped(run, mapped);
  const after = await tryReadCircuitAfter(run, Object.keys(base.inventory));
  const owned = Object.values(mapped).flat();
  const gone =
    after.inventory !== undefined &&
    checkReturnedIds(owned, base.inventory, after.inventory).unmapped.length === owned.length;
  let rollback: RollbackStatus = 'failed';
  if (gone) rollback = 'compensated';
  else if (deleted.failed.length < Object.keys(mapped).length) rollback = 'partial';
  const unchanged =
    after.inventory !== undefined && inventoriesEqual(base.inventory, after.inventory);
  return output(
    run.frame,
    {
      writeOutcome: gone && unchanged ? 'not_applied' : 'unknown',
      rollback,
      errors: [reason, ...deleted.errors, ...(after.error ? [after.error] : [])],
    },
    extras,
  );
}

async function verifyCircuit(
  run: Run,
  base: InventoryRead,
  placement: CircuitPlacement,
): Promise<PlaceCbbOutput> {
  const extras: Extras = { placement };
  const after = await settleCircuit(run, base, placement.primitiveIds);
  if (!after.inventory) {
    return output(
      run.frame,
      {
        writeOutcome: 'applied',
        verified: false,
        errors: [`READ_BACK_FAILED: ${after.error ?? 'inventory unreadable.'}`],
      },
      extras,
    );
  }
  const check = checkReturnedIds(placement.primitiveIds, base.inventory, after.inventory);
  const readBack = { mapped: check.mapped, unmapped: check.unmapped, stale: check.stale };
  if (check.stale.length === 0 && check.unmapped.length === 0) {
    return output(
      run.frame,
      { writeOutcome: 'applied', verified: true, readBack, errors: [] },
      extras,
    );
  }
  if (check.unmapped.length > 0) {
    const unavailable =
      base.unavailable.length > 0 ? ` Unreadable classes: ${base.unavailable.join(', ')}.` : '';
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        readBack,
        errors: [
          `RETURNED_IDS_UNREADABLE: ${check.unmapped.join(', ')} do not read back on the pinned page, so their primitive types cannot be mapped; nothing was deleted.${unavailable}`,
        ],
      },
      extras,
    );
  }
  const reason = `RETURNED_ID_NOT_FRESH: ${check.stale.join(', ')} existed before the placement; only the fresh returned ids are deleted.`;
  return compensateCircuit(run, base, check.mapped, reason, extras);
}

function circuitParams(run: Run): Record<string, unknown> {
  const { input } = run.frame;
  const project = input.expectedProjectUuid ?? run.pin.projectUuid;
  return withPinnedTarget(
    {
      cbbUuid: input.cbbUuid,
      libraryUuid: input.libraryUuid,
      x: input.x,
      y: input.y,
      nameConflict: input.nameConflict ?? 'reject',
      ...(project !== undefined ? { expectedProjectUuid: project } : {}),
    },
    run.pin,
  );
}

async function applyCircuit(run: Run, base: InventoryRead): Promise<PlaceCbbOutput> {
  let reply: unknown;
  try {
    reply = await run.ctx.bridge.call(CIRCUIT_METHOD, circuitParams(run), {
      timeoutMs: CIRCUIT_TIMEOUT_MS,
    });
  } catch (error) {
    return circuitThrown(run, base, error);
  }
  const parsed = parseCircuitReply(reply);
  if (parsed.kind === 'error') return circuitSourceError(run, base, parsed);
  if (parsed.kind === 'invalid') {
    const message = `NATIVE_RESULT_INVALID: ${CIRCUIT_METHOD} returned no usable ids or group; the outcome is unknown.`;
    return probeCircuit(run, base, [message], false);
  }
  return verifyCircuit(run, base, parsed.placement);
}

// ── schematic_page ──────────────────────────────────────────────────────────

function pageArgs(input: PlaceCbbInput, inner: string | undefined): unknown[] {
  // reimportWhenNameRepeated defaults to true natively and can re-import over the project's
  // existing module copy: always false.
  return [
    { libraryUuid: input.libraryUuid, cbbUuid: input.cbbUuid, uuid: inner ?? '' },
    input.x,
    input.y,
    { reimportWhenNameRepeated: false },
  ];
}

const PAGE_UNOWNED =
  'OWNERSHIP_UNPROVEN: placeCbbSchematicPage returns only a boolean; candidateIds are new ids seen on the pinned page after the call, not proven to be this placement, and are never deleted.';

async function acknowledgedPage(run: Run, base: InventoryRead): Promise<PlaceCbbOutput> {
  const after = await tryReadCircuitAfter(run, Object.keys(base.inventory));
  if (!after.inventory) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      errors: [
        `INVENTORY_UNREADABLE: ${after.error ?? 'inventory unreadable.'} placeCbbSchematicPage returned true.`,
      ],
    });
  }
  const byClass = inventoryAddedByClass(base.inventory, after.inventory);
  const candidateIds = inventoryAdded(base.inventory, after.inventory);
  if (candidateIds.length === 0) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      readBack: { candidatesByClass: byClass },
      errors: [
        'NATIVE_TRUE_NO_NEW_PRIMITIVE: placeCbbSchematicPage returned true but no new primitive id appeared.',
      ],
    });
  }
  run.frame.warnings.push(PAGE_UNOWNED);
  return output(
    run.frame,
    {
      writeOutcome: 'applied',
      verified: false,
      readBack: { candidatesByClass: byClass },
      errors: [],
    },
    { candidateIds },
  );
}

async function applyPage(run: Run, base: InventoryRead): Promise<PlaceCbbOutput> {
  const [step] = run.frame.plan;
  if (!step) throw new Error('PLAN_MISSING: no native step was planned.');
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: PAGE_TIMEOUT_MS,
    });
  } catch (error) {
    const message = describeError(error, step.path);
    if (refusedBeforeNative(error)) return refuse(run.frame, [message]);
    // A timeout gets at most one single-call read: the component list.
    if (isBridgeTimeout(error)) {
      return probeSingle(run, SYMBOL_CLASS, base.inventory[SYMBOL_CLASS] ?? [], message, false);
    }
    return probeCircuit(run, base, [message], false);
  }
  if (reply !== true) {
    const message = `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(reply) ?? 'undefined'}.`;
    return probeCircuit(run, base, [message], true);
  }
  return acknowledgedPage(run, base);
}

// ── pcb ─────────────────────────────────────────────────────────────────────

function pcbArgs(input: PlaceCbbInput, inner: string | undefined): unknown[] {
  // reimportWhenNameRepeated defaults to true natively and can re-import over the project's
  // existing module copy: always false.
  return [
    { libraryUuid: input.libraryUuid, cbbUuid: input.cbbUuid, uuid: inner ?? '' },
    input.x,
    input.y,
    { reimportWhenNameRepeated: false },
  ];
}

const PCB_UNOWNED =
  'OWNERSHIP_UNPROVEN: placeCbbPcb returns only a boolean; candidateIds are new component ids seen after the call, not proven to be this placement, and are never deleted.';

async function applyPcb(run: Run, before: readonly string[]): Promise<PlaceCbbOutput> {
  const [step] = run.frame.plan;
  if (!step) throw new Error('PLAN_MISSING: no native step was planned.');
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: PCB_TIMEOUT_MS,
    });
  } catch (error) {
    const message = describeError(error, step.path);
    return thrownWrite(run, error, step.path, () =>
      probeSingle(run, PCB_CLASS, before, message, false),
    );
  }
  if (reply !== true) {
    const message = `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(reply) ?? 'undefined'}.`;
    return probeSingle(run, PCB_CLASS, before, message, true);
  }
  const read = await tryReadIds(run, PCB_CLASS);
  if (!read.ids) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      errors: [
        `INVENTORY_UNREADABLE: ${read.error ?? 'inventory unreadable.'} placeCbbPcb returned true.`,
      ],
    });
  }
  const d = delta(before, read.ids);
  run.frame.warnings.push(...baselineWarnings(d));
  if (d.candidates.length === 0) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      readBack: { beforeCount: before.length, afterCount: read.ids.length },
      errors: [
        'NATIVE_TRUE_NO_NEW_COMPONENT: placeCbbPcb returned true but no new component id appeared.',
      ],
    });
  }
  run.frame.warnings.push(PCB_UNOWNED);
  return output(
    run.frame,
    {
      writeOutcome: 'applied',
      verified: false,
      readBack: { beforeCount: before.length, afterCount: read.ids.length },
      errors: [],
    },
    { candidateIds: d.candidates },
  );
}

// ── dispatch ────────────────────────────────────────────────────────────────

interface TargetSpec<B> {
  kind: 'schematic' | 'pcb';
  plan: (input: PlaceCbbInput, inner: string | undefined) => PlanStep;
  preflight?: (run: Run) => string[];
  baseline: (run: Run) => Promise<B>;
  summary: (baseline: B) => unknown;
  apply: (run: Run, baseline: B) => Promise<PlaceCbbOutput>;
}

function inventorySummary(base: InventoryRead): unknown {
  return {
    counts: Object.fromEntries(
      Object.entries(base.inventory).map(([cls, ids]) => [cls, ids.length]),
    ),
    ...(base.unavailable.length > 0 ? { unavailableClasses: base.unavailable } : {}),
  };
}

const SYMBOL_SPEC: TargetSpec<string[]> = {
  kind: 'schematic',
  plan: (input, inner) => ({
    path: `${SYMBOL_CLASS}.createCbbSymbol`,
    args: symbolArgs(input, inner),
  }),
  baseline: (run) => readIds(run, SYMBOL_CLASS),
  summary: (ids) => ({ componentCount: ids.length }),
  apply: applySymbol,
};

const CIRCUIT_SPEC: TargetSpec<InventoryRead> = {
  kind: 'schematic',
  plan: (input) => ({
    path: CIRCUIT_METHOD,
    args: [
      {
        cbbUuid: input.cbbUuid,
        libraryUuid: input.libraryUuid,
        x: input.x,
        y: input.y,
        nameConflict: input.nameConflict ?? 'reject',
      },
    ],
  }),
  baseline: (run) => readClassBaseline(run, CIRCUIT_CLASSES),
  summary: inventorySummary,
  apply: applyCircuit,
};

const PAGE_SPEC: TargetSpec<InventoryRead> = {
  kind: 'schematic',
  plan: (input, inner) => ({
    path: `${SYMBOL_CLASS}.placeCbbSchematicPage`,
    args: pageArgs(input, inner),
  }),
  baseline: (run) => readClassBaseline(run, PAGE_CLASSES),
  summary: inventorySummary,
  apply: applyPage,
};

const PCB_SPEC: TargetSpec<string[]> = {
  kind: 'pcb',
  plan: (input, inner) => ({ path: `${PCB_CLASS}.placeCbbPcb`, args: pcbArgs(input, inner) }),
  preflight: (run) =>
    getOpenGroup(run.pin.uuid)?.state === 'dangling'
      ? [
          'COMMAND_GROUP_DANGLING: a command group on this PCB is in an unknown state; resolve it with easyeda_pcb_command_group first.',
        ]
      : [],
  baseline: (run) => readIds(run, PCB_CLASS),
  summary: (ids) => ({ componentCount: ids.length }),
  apply: applyPcb,
};

const SPECS: Record<CbbTarget, TargetSpec<never>> = {
  schematic_symbol: SYMBOL_SPEC as unknown as TargetSpec<never>,
  schematic_page: PAGE_SPEC as unknown as TargetSpec<never>,
  schematic_circuit: CIRCUIT_SPEC as unknown as TargetSpec<never>,
  pcb: PCB_SPEC as unknown as TargetSpec<never>,
};

async function pin(
  ctx: ToolContext,
  frame: Frame,
  kind: 'schematic' | 'pcb',
): Promise<Run | PlaceCbbOutput> {
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, frame.input, kind);
  } catch (error) {
    return refuse(frame, [describeError(error, 'target document pin')]);
  }
  frame.pin = pinned;
  const project = frame.input.expectedProjectUuid ?? pinned.projectUuid;
  const opts = pinnedNativeOptions(
    pinned,
    project !== undefined ? { expectedProjectUuid: project } : {},
  );
  return { ctx, frame, pin: pinned, opts };
}

async function runPlaceCbb(ctx: ToolContext, input: PlaceCbbInput): Promise<PlaceCbbOutput> {
  const spec = SPECS[input.target];
  const frame: Frame = { input, plan: [], warnings: [] };
  const problems = staticProblems(input);
  if (problems.length > 0) return refuse(frame, problems);
  const cbbProblems = await resolveCbb(ctx, frame);
  frame.plan = [spec.plan(input, frame.innerUuid)];
  if (cbbProblems.length > 0) return refuse(frame, cbbProblems);
  const run = await pin(ctx, frame, spec.kind);
  if (!('pin' in run && 'opts' in run)) return run;
  const preflight = spec.preflight?.(run) ?? [];
  if (preflight.length > 0) return refuse(frame, preflight);
  let baseline: never;
  try {
    baseline = await spec.baseline(run);
  } catch (error) {
    return refuse(frame, [
      `PRE_STATE_UNREADABLE: ${describeError(error, 'baseline inventory')} No write attempted.`,
    ]);
  }
  if (input.mode === 'preview') {
    return output(frame, {
      writeOutcome: 'not_attempted',
      readBack: { before: spec.summary(baseline) },
      errors: [],
    });
  }
  return spec.apply(run, baseline);
}

/** Place a reusable circuit block (CBB) symbol, circuit or PCB. */
export function registerPlaceCbbTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  const definition: ToolDefinition<typeof placeCbbInput, typeof placeCbbOutput> = {
    name: 'easyeda_place_cbb',
    title: 'Place a reusable circuit block (CBB)',
    description:
      'Place a CBB symbol, schematic page (recommended schematic target), PCB or circuit on the pinned ' +
      'page or PCB; preview resolves inner UUIDs without writing. Circuit is a stub until EasyEDA ' +
      'implements it. Page and PCB send reimportWhenNameRepeated false and only report candidate ids.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'medium',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'project',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: placeCbbInput,
    outputSchema: placeCbbOutput,
    handler: async (ctx, input) => runPlaceCbb(ctx, placeCbbInput.parse(input)),
  };
  registry.register(definition);
}
