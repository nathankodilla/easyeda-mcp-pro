import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  checkCbbSymbolIdentity,
  checkReturnedIds,
  classifyCbbItem,
  classifySourceError,
  inventoryAdded,
  inventoryAddedByClass,
  inventoryRemoved,
  parseCircuitPlacement,
  resolveInnerUuid,
  snapshotComplete,
  snapshotsUnchanged,
  validateIdList,
  type CircuitPlacement,
  type IdentityCheck,
  type InventorySnapshot,
  type ResolvedCbb,
} from '../library-authoring/cbb-placement.js';
import {
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isTargetGuardRefusal,
  nativePrimitiveId,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeCallOptions,
  type NativeWriteEnvelopeInput,
  type RollbackStatus,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { applyGate, describeError, refusedBeforeNative } from './native-op-runner.js';
import {
  DANGLING_GROUP_HINT,
  UNGROUPED_DANGLING_HINT,
  getOpenGroup,
  isBeginInFlight,
  isPcbCommandGroupError,
  runInPcbCommandGroup,
  type PcbCommandGroupHandle,
  type PcbCommandGroupRun,
} from './pcb-command-group.js';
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
const PCB_GROUP_NAME = 'easyeda-mcp place CBB PCB';
/** ESCH_SourceErrorCode / native persistence timeout: as ambiguous as a bridge timeout. */
const PERSIST_TIMEOUT = 'PERSIST_TIMEOUT';

/** Source writes refresh the editor snapshot asynchronously (d.ts TSCH_SourceResult). */
export const circuitSettle = { reads: 4, delayMs: 300 };

/**
 * Schematic page classes a placed module page or circuit can add (d.ts getAllPrimitiveId);
 * attributes carry net labels.
 */
const SCHEMATIC_CLASSES = [
  'SCH_PrimitiveComponent',
  'SCH_PrimitiveWire',
  'SCH_PrimitiveBus',
  'SCH_PrimitiveText',
  'SCH_PrimitiveRectangle',
  'SCH_PrimitiveCircle',
  'SCH_PrimitiveArc',
  'SCH_PrimitivePolygon',
  'SCH_PrimitiveGenericPort',
  'SCH_PrimitiveAttribute',
  'SCH_PrimitiveObject',
] as const;

/** Classes with a public delete (SCH_PrimitiveAttribute.delete is internal in 0.4.33). */
const SCHEMATIC_DELETABLE = new Set<string>(
  SCHEMATIC_CLASSES.filter((cls) => cls !== 'SCH_PrimitiveAttribute'),
);

/** PCB classes a placed module layout can add: parts, routing, copper, text and graphics. */
const PCB_CLASSES = [
  PCB_CLASS,
  'PCB_PrimitiveLine',
  'PCB_PrimitiveArc',
  'PCB_PrimitivePolyline',
  'PCB_PrimitiveVia',
  'PCB_PrimitivePad',
  'PCB_PrimitiveFill',
  'PCB_PrimitiveRegion',
  'PCB_PrimitivePour',
  'PCB_PrimitivePoured',
  'PCB_PrimitiveString',
  'PCB_PrimitiveAttribute',
  'PCB_PrimitiveDimension',
  'PCB_PrimitiveImage',
  'PCB_PrimitiveObject',
] as const;

/** Extension refusals raised before addCbbCircuitFromFile runs. */
const CIRCUIT_PRE_WRITE_CODES = new Set([
  'CBB_FILE_UNAVAILABLE',
  'CBB_SOURCE_IDENTITY_UNAVAILABLE',
]);

// ── schemas ─────────────────────────────────────────────────────────────────

type CbbTarget = 'schematic_symbol' | 'schematic_page' | 'schematic_circuit' | 'pcb';

const uuidField = z.string().trim().min(1).max(128);
const targetSchema = z.enum(['schematic_symbol', 'schematic_page', 'schematic_circuit', 'pcb']);
const schematicTargetSchema = z.enum(['schematic_page', 'schematic_symbol', 'schematic_circuit']);

const commonInputShape = {
  mode: z
    .enum(['preview', 'apply'])
    .default('preview')
    .describe(
      'preview resolves the CBB and reads state only; apply writes and needs confirmWrite.',
    ),
  cbbUuid: uuidField.describe(
    'CBB (reuse module) UUID, e.g. from easyeda_library_search kind cbb.',
  ),
  libraryUuid: uuidField.describe('Library holding the CBB.'),
  confirmWrite: z
    .literal(true)
    .optional()
    .describe('Must be the literal boolean true to allow mode=apply.'),
  expectedProjectUuid: uuidField
    .optional()
    .describe('Optional owning project UUID checked together with the pinned document.'),
};

const schematicPlaceCbbInput = z
  .object({
    ...commonInputShape,
    target: schematicTargetSchema.describe(
      'schematic_page (recommended): module page; schematic_symbol: module symbol; schematic_circuit: not implemented natively in API 0.4.33.',
    ),
    innerUuid: uuidField
      .optional()
      .describe('Optional CBB symbol / page UUID; resolved from LIB_Cbb.get when omitted.'),
    x: z.number().finite().describe('X in schematic 10 mil units. Circuit: content top-left.'),
    y: z.number().finite().describe('Y in schematic 10 mil units (Y up).'),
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
    expectedSchematicPageUuid: uuidField
      .optional()
      .describe('Expected focused page; refused if another page is focused.'),
  })
  .strict();

const pcbPlaceCbbInput = z
  .object({
    ...commonInputShape,
    innerUuid: uuidField
      .optional()
      .describe('Optional CBB PCB UUID; resolved from LIB_Cbb.get when omitted.'),
    x: z.number().finite().describe('X in mil.'),
    y: z.number().finite().describe('Y in mil.'),
    expectedPcbUuid: uuidField
      .optional()
      .describe('Expected focused PCB; refused if another PCB is focused.'),
  })
  .strict();

/** The shared request both tools map to. */
interface PlaceCbbInput {
  mode: 'preview' | 'apply';
  target: CbbTarget;
  cbbUuid: string;
  libraryUuid: string;
  innerUuid?: string | undefined;
  x: number;
  y: number;
  rotation?: 0 | 90 | 180 | 270 | undefined;
  mirror?: boolean | undefined;
  nameConflict?: 'reject' | 'rename' | undefined;
  confirmWrite?: true | undefined;
  expectedSchematicPageUuid?: string | undefined;
  expectedPcbUuid?: string | undefined;
  expectedProjectUuid?: string | undefined;
}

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
      groupName: z.string(),
      moduleName: z.string(),
      cbbUuid: z.string(),
      landingLibraryUuid: z.string(),
    })
    .optional()
    .describe('schematic_circuit: ids and group returned by the source API (group unverified).'),
  candidateIds: z
    .array(z.string())
    .optional()
    .describe('New ids seen by inventory delta: unowned candidates, never deleted.'),
  commandGroup: z
    .object({
      mechanism: z.enum(['command-group', 'external-group', 'none']),
      groupId: z.string().optional(),
      dangling: z
        .boolean()
        .optional()
        .describe('true: the outcome is unknown, so the group or PCB was left marked dangling.'),
    })
    .optional()
    .describe('pcb: the PCB command group the placement ran in.'),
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
  Pick<
    PlaceCbbOutput,
    'primitiveId' | 'placement' | 'candidateIds' | 'sourceError' | 'commandGroup'
  >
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
  schematic_symbol: ['nameConflict'],
  schematic_page: ['rotation', 'mirror', 'nameConflict'],
  schematic_circuit: ['rotation', 'mirror'],
  pcb: [],
};

function staticProblems(input: PlaceCbbInput): string[] {
  return [
    ...unsupported(input, TARGET_ONLY_FIELDS[input.target]),
    ...applyGate(input.mode, input.confirmWrite),
  ];
}

// ── typed timeouts ──────────────────────────────────────────────────────────

/**
 * A bridge timeout or a native PERSIST_TIMEOUT result. It stays typed end to end: no further
 * native call, compensation, commit or retry follows it, and the outcome is unknown.
 */
class CbbTimeoutError extends Error {
  readonly code = 'BRIDGE_TIMEOUT';
  /** What had already happened when the call timed out (reported before the timeout). */
  readonly context: string[] = [];
  extras: Extras = {};

  constructor(where: string, cause: unknown) {
    super(
      `BRIDGE_TIMEOUT: ${where} timed out; the native outcome is unknown. No further native call, compensation or retry was attempted.`,
      { cause },
    );
    this.name = 'CbbTimeoutError';
  }
}

function isCbbTimeout(error: unknown): error is CbbTimeoutError {
  return error instanceof CbbTimeoutError;
}

function isTimeout(error: unknown): boolean {
  return isBridgeTimeout(error) || bridgeErrorCode(error) === PERSIST_TIMEOUT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A native reply carrying a structured persistence timeout (bare, error or sourceError). */
function structuredTimeout(reply: unknown): boolean {
  if (!isRecord(reply)) return false;
  return [reply, reply.error, reply.sourceError].some(
    (value) => isRecord(value) && value.code === PERSIST_TIMEOUT,
  );
}

/** Attach what already happened to a timeout escaping fn, then rethrow it. */
async function annotate<T>(
  context: readonly string[],
  extras: Extras,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isCbbTimeout(error)) {
      error.context.unshift(...context);
      error.extras = { ...extras, ...error.extras };
    }
    throw error;
  }
}

function timeoutOutput(frame: Frame, error: CbbTimeoutError): PlaceCbbOutput {
  return output(
    frame,
    { writeOutcome: 'unknown', errors: [...error.context, error.message] },
    error.extras,
  );
}

// ── shared reads ────────────────────────────────────────────────────────────

interface Run {
  ctx: ToolContext;
  frame: Frame;
  pin: PinnedTargetDocument;
  opts: NativeCallOptions;
  project?: string;
}

/** callNative with typed timeouts: a bridge timeout or a native PERSIST_TIMEOUT throws. */
async function guardedCall(
  run: Run,
  path: string,
  args: readonly unknown[],
  opts: NativeCallOptions,
): Promise<unknown> {
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, path, args, opts);
  } catch (error) {
    if (isTimeout(error)) throw new CbbTimeoutError(path, error);
    throw error;
  }
  if (structuredTimeout(reply)) {
    throw new CbbTimeoutError(`${path} (native ${PERSIST_TIMEOUT})`, reply);
  }
  return reply;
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

type ClassRead = { ok: true; ids: string[] } | { ok: false; problem: string; stop: boolean };

/** Focus moved or the bridge is gone: no later read on this document can succeed. */
function stopsReads(error: unknown): boolean {
  return isTargetGuardRefusal(error) || isBridgeNotSent(error) || isTargetDocumentError(error);
}

/** One class id list. A timeout throws; any other failure or a malformed list is a gap. */
async function readClass(run: Run, cls: string): Promise<ClassRead> {
  const path = `${cls}.getAllPrimitiveId`;
  let reply: unknown;
  try {
    reply = await guardedCall(run, path, [], {
      ...run.opts,
      maxDepth: ID_DEPTH,
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (isCbbTimeout(error)) throw error;
    return { ok: false, problem: describeError(error, path), stop: stopsReads(error) };
  }
  const check = validateIdList(reply);
  return check.ok ? check : { ok: false, problem: `${path} ${check.problem}.`, stop: false };
}

/** Every class's ids, with completeness tracked separately from the ids. */
async function readSnapshot(run: Run, classes: readonly string[]): Promise<InventorySnapshot> {
  const snapshot: InventorySnapshot = { inventory: {}, gaps: [] };
  for (const [index, cls] of classes.entries()) {
    const read = await readClass(run, cls);
    if (read.ok) {
      snapshot.inventory[cls] = read.ids;
      continue;
    }
    snapshot.gaps.push(read.problem);
    if (read.stop) {
      snapshot.stopped = true;
      snapshot.gaps.push(...classes.slice(index + 1).map((rest) => `${rest} was not read.`));
      break;
    }
  }
  return snapshot;
}

function inventoryEvidence(
  before: InventorySnapshot,
  after: InventorySnapshot,
): Record<string, unknown> {
  const gaps = [...before.gaps, ...after.gaps];
  return {
    complete: gaps.length === 0,
    ...(gaps.length > 0 ? { gaps } : {}),
    candidatesByClass: inventoryAddedByClass(before.inventory, after.inventory),
  };
}

function vanishedWarnings(before: InventorySnapshot, after: InventorySnapshot): string[] {
  const missing = inventoryRemoved(before.inventory, after.inventory);
  return missing.length > 0
    ? [`BASELINE_CHANGED: ${missing.join(', ')} vanished from the inventory during the call.`]
    : [];
}

/**
 * Full inventory read after an unacknowledged or rejected write. not_applied only when both
 * inventories are complete and equal; otherwise unknown with the candidates.
 */
async function probeAll(
  run: Run,
  base: InventorySnapshot,
  errors: string[],
  mayClaimNotApplied: boolean,
  extras: Extras = {},
): Promise<PlaceCbbOutput> {
  const after = await annotate(errors, extras, () =>
    readSnapshot(run, Object.keys(base.inventory)),
  );
  run.frame.warnings.push(...vanishedWarnings(base, after));
  const unchanged = snapshotsUnchanged(base, after);
  const incomplete =
    mayClaimNotApplied && !(snapshotComplete(base) && snapshotComplete(after))
      ? [
          'INVENTORY_INCOMPLETE: not every class read back valid, so an unchanged page is not proven.',
        ]
      : [];
  return output(
    run.frame,
    {
      writeOutcome: mayClaimNotApplied && unchanged ? 'not_applied' : 'unknown',
      readBack: inventoryEvidence(base, after),
      errors: [...errors, ...incomplete],
    },
    { ...extras, candidateIds: inventoryAdded(base.inventory, after.inventory) },
  );
}

/**
 * After a write timeout: the one diagnostic read, the component list, then stop. It can
 * never prove not_applied.
 */
async function writeTimedOut(
  run: Run,
  base: InventorySnapshot,
  message: string,
  extras: Extras = {},
): Promise<PlaceCbbOutput> {
  const cls = run.frame.input.target === 'pcb' ? PCB_CLASS : SYMBOL_CLASS;
  const before = base.inventory[cls];
  if (before === undefined) {
    return output(run.frame, { writeOutcome: 'unknown', errors: [message] }, extras);
  }
  let read: ClassRead;
  try {
    read = await readClass(run, cls);
  } catch (error) {
    if (!isCbbTimeout(error)) throw error;
    return output(run.frame, { writeOutcome: 'unknown', errors: [message, error.message] }, extras);
  }
  if (!read.ok) {
    return output(
      run.frame,
      { writeOutcome: 'unknown', errors: [message, `READ_BACK_FAILED: ${read.problem}`] },
      extras,
    );
  }
  const known = new Set(before);
  return output(
    run.frame,
    {
      writeOutcome: 'unknown',
      readBack: { beforeCount: before.length, afterCount: read.ids.length },
      errors: [message],
    },
    { ...extras, candidateIds: read.ids.filter((id) => !known.has(id)) },
  );
}

/** A write that threw: refused before native, timed out, or failed after dispatch. */
function writeThrown(
  run: Run,
  base: InventorySnapshot,
  error: unknown,
  path: string,
): Promise<PlaceCbbOutput> {
  const message = describeError(error, path);
  if (refusedBeforeNative(error)) return Promise.resolve(refuse(run.frame, [message]));
  if (isTimeout(error)) return writeTimedOut(run, base, message);
  return probeAll(run, base, [message], false);
}

function planStep(run: Run): PlanStep {
  const [step] = run.frame.plan;
  if (!step) throw new Error('PLAN_MISSING: no native step was planned.');
  return step;
}

/** Native true: candidates are the new ids in the post-write inventory, never deleted. */
async function acknowledged(
  run: Run,
  base: InventorySnapshot,
  label: string,
  unowned: string,
): Promise<PlaceCbbOutput> {
  const after = await annotate([`${label} returned true.`], {}, () =>
    readSnapshot(run, Object.keys(base.inventory)),
  );
  run.frame.warnings.push(...vanishedWarnings(base, after));
  const readBack = inventoryEvidence(base, after);
  const candidateIds = inventoryAdded(base.inventory, after.inventory);
  if (candidateIds.length === 0) {
    return output(run.frame, {
      writeOutcome: 'unknown',
      readBack,
      errors: [
        `NATIVE_TRUE_NO_NEW_PRIMITIVE: ${label} returned true but no new primitive id appeared.`,
      ],
    });
  }
  run.frame.warnings.push(unowned);
  if (!snapshotComplete(base) || !snapshotComplete(after)) {
    run.frame.warnings.push(
      'INVENTORY_INCOMPLETE: some classes did not read back valid; candidateIds may be partial.',
    );
  }
  return output(
    run.frame,
    { writeOutcome: 'applied', verified: false, readBack, errors: [] },
    { candidateIds },
  );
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

/**
 * A getter value that was not observed: the extension serializes an undefined getter as null
 * and a throwing one as an `ERROR: ...` string. Never compared as state.
 */
function unobservable(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.startsWith('ERROR:'))
  );
}

function checkSymbolState(input: PlaceCbbInput, state: Record<string, unknown>): SymbolCheck {
  const expected: Record<string, unknown> = { X: input.x, Y: input.y };
  if (input.rotation !== undefined) expected.Rotation = input.rotation;
  if (input.mirror !== undefined) expected.Mirror = input.mirror;
  const check: SymbolCheck = { problems: [], unverified: [] };
  for (const [key, want] of Object.entries(expected)) {
    const got = state[key];
    if (unobservable(got)) check.unverified.push(`${key} was not reported`);
    else if (!sameValue(key, got, want))
      check.problems.push(`${key} is ${String(got)}, expected ${String(want)}`);
  }
  return check;
}

/**
 * Ownership of a symbol read-back: primitive id and CBB references (checkCbbSymbolIdentity)
 * plus ComponentType, which must read back as a CBB symbol (d.ts ESCH_PrimitiveComponentType
 * CBB_SYMBOL = 'block_symbol'). A contradictory type contradicts ownership; a missing or
 * unobservable one leaves it unproven. Either way compensation is suppressed.
 */
function symbolOwnership(run: Run, id: string, state: Record<string, unknown>): IdentityCheck {
  const { input } = run.frame;
  const identity = checkCbbSymbolIdentity(state, {
    primitiveId: id,
    libraryUuid: input.libraryUuid,
    cbbUuid: input.cbbUuid,
    ...(run.frame.innerUuid !== undefined ? { symbolUuid: run.frame.innerUuid } : {}),
  });
  const type = state.ComponentType;
  const contradictions = [...identity.contradictions];
  const unavailable = [...identity.unavailable];
  if (unobservable(type)) unavailable.push('ComponentType was not reported');
  else if (type !== CBB_SYMBOL_TYPE) {
    contradictions.push(
      `ComponentType is ${JSON.stringify(type) ?? 'undefined'}, expected ${CBB_SYMBOL_TYPE}`,
    );
  }
  let verdict: IdentityCheck['verdict'] = 'match';
  if (contradictions.length > 0) verdict = 'contradict';
  else if (unavailable.length > 0) verdict = 'unavailable';
  return { verdict, contradictions, unavailable };
}

interface Compensation {
  rollback: RollbackStatus;
  errors: string[];
  unchanged: boolean;
}

const failedUndo = (errors: string[]): Compensation => ({
  rollback: 'failed',
  unchanged: false,
  errors,
});

async function compensateSymbol(
  run: Run,
  before: readonly string[],
  id: string,
): Promise<Compensation> {
  try {
    const reply = await guardedCall(run, `${SYMBOL_CLASS}.delete`, [[id]], run.opts);
    if (reply !== true) {
      return failedUndo([
        `COMPENSATION_REJECTED: delete(${id}) returned ${JSON.stringify(reply) ?? 'undefined'}.`,
      ]);
    }
  } catch (error) {
    return failedUndo([
      isCbbTimeout(error) ? error.message : describeError(error, 'compensating delete'),
    ]);
  }
  let read: ClassRead;
  try {
    read = await readClass(run, SYMBOL_CLASS);
  } catch (error) {
    if (!isCbbTimeout(error)) throw error;
    return failedUndo([`COMPENSATION_UNVERIFIED: ${error.message}`]);
  }
  if (!read.ok) return failedUndo([`COMPENSATION_UNVERIFIED: ${read.problem}`]);
  if (read.ids.includes(id)) return failedUndo([`COMPENSATION_UNVERIFIED: ${id} is still listed.`]);
  const unchanged = snapshotsUnchanged(
    { inventory: { [SYMBOL_CLASS]: before }, gaps: [] },
    { inventory: { [SYMBOL_CLASS]: read.ids }, gaps: [] },
  );
  return { rollback: 'compensated', unchanged, errors: [] };
}

/** get(id) read-back: a timeout throws (unknown); any other failure is unverified. */
async function readSymbol(
  run: Run,
  id: string,
): Promise<{ state?: Record<string, unknown>; error?: string }> {
  try {
    const state = nativeState(await guardedCall(run, `${SYMBOL_CLASS}.get`, [id], run.opts));
    return state ? { state } : { error: `${id} did not read back.` };
  } catch (error) {
    if (isCbbTimeout(error)) throw error;
    return { error: describeError(error, `${SYMBOL_CLASS}.get`) };
  }
}

function identityText(identity: IdentityCheck): string {
  return [...identity.contradictions, ...identity.unavailable].join('; ');
}

function symbolMatched(
  run: Run,
  id: string,
  readBack: unknown,
  identity: IdentityCheck,
  check: SymbolCheck,
): PlaceCbbOutput {
  const unverified = [...identity.unavailable, ...check.unverified];
  run.frame.warnings.push(...unverified.map((u) => `READ_BACK_UNVERIFIED: ${u}.`));
  return output(
    run.frame,
    { writeOutcome: 'applied', verified: unverified.length === 0, readBack, errors: [] },
    { primitiveId: id },
  );
}

async function verifySymbol(
  run: Run,
  before: readonly string[],
  id: string,
): Promise<PlaceCbbOutput> {
  const extras: Extras = { primitiveId: id };
  const read = await annotate([`createCbbSymbol returned fresh id ${id}.`], extras, () =>
    readSymbol(run, id),
  );
  if (!read.state) {
    return output(
      run.frame,
      {
        writeOutcome: 'applied',
        verified: false,
        readBack: { primitiveId: id },
        errors: [`READ_BACK_FAILED: ${read.error ?? `${id} did not read back.`}`],
      },
      extras,
    );
  }
  const identity = symbolOwnership(run, id, read.state);
  const check = checkSymbolState(run.frame.input, read.state);
  const readBack = { primitiveId: id, state: read.state };
  if (identity.verdict === 'contradict') {
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        readBack,
        errors: [
          `READ_BACK_IDENTITY_MISMATCH: get(${id}) does not read back as this CBB symbol (${identityText(identity)}); nothing was deleted.`,
        ],
      },
      extras,
    );
  }
  if (check.problems.length === 0) return symbolMatched(run, id, readBack, identity, check);
  const mismatch = `READ_BACK_MISMATCH: ${check.problems.join('; ')}.`;
  if (identity.verdict !== 'match') {
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        readBack,
        errors: [
          mismatch,
          `OWNERSHIP_UNPROVEN: ${identityText(identity)}; the symbol is not compensated.`,
        ],
      },
      extras,
    );
  }
  // Compensate only by the exact fresh id this call returned, read back as this CBB symbol.
  const undo = await compensateSymbol(run, before, id);
  return output(
    run.frame,
    {
      writeOutcome: undo.rollback === 'compensated' && undo.unchanged ? 'not_applied' : 'unknown',
      rollback: undo.rollback,
      readBack,
      errors: [mismatch, ...undo.errors],
    },
    extras,
  );
}

async function applySymbol(run: Run, base: InventorySnapshot): Promise<PlaceCbbOutput> {
  const step = planStep(run);
  const before = base.inventory[SYMBOL_CLASS] ?? [];
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: SYMBOL_TIMEOUT_MS,
    });
  } catch (error) {
    return writeThrown(run, base, error, step.path);
  }
  if (structuredTimeout(reply)) {
    return writeTimedOut(run, base, `BRIDGE_TIMEOUT: ${step.path} returned ${PERSIST_TIMEOUT}.`);
  }
  const id = nativePrimitiveId(reply);
  if (id === undefined) {
    const message = `NATIVE_UNDEFINED: ${step.path} returned no primitive; a native undefined is never success.`;
    return probeAll(run, base, [message], true);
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

/**
 * What the extension resolved about the landing project (schematic-cbb-operations.ts): the
 * project it addressed (sourceIdentity.projectUuid) and its own landingLibraryUuid check.
 */
interface LandingEvidence {
  sourceProject?: string;
  landingMatches?: boolean;
}

type CircuitReply =
  | ({ kind: 'placed'; placement: CircuitPlacement } & LandingEvidence)
  | { kind: 'error'; code: string; message: string }
  | { kind: 'invalid' };

function parseCircuitReply(reply: unknown): CircuitReply {
  if (!isRecord(reply)) return { kind: 'invalid' };
  if (reply.placed === false && isRecord(reply.sourceError)) {
    const { code, message } = reply.sourceError;
    if (typeof code === 'string' && code !== '') {
      return { kind: 'error', code, message: typeof message === 'string' ? message : '' };
    }
  }
  const placement = reply.placed === true ? parseCircuitPlacement(reply.value) : undefined;
  return placement ? { kind: 'placed', placement, ...landingEvidence(reply) } : { kind: 'invalid' };
}

function landingEvidence(reply: Record<string, unknown>): LandingEvidence {
  const identity = isRecord(reply.sourceIdentity) ? reply.sourceIdentity : {};
  const project = identity.projectUuid;
  return {
    ...(typeof project === 'string' && project.trim() !== '' && project.trim() === project
      ? { sourceProject: project }
      : {}),
    ...(typeof reply.landingMatchesProject === 'boolean'
      ? { landingMatches: reply.landingMatchesProject }
      : {}),
  };
}

function circuitThrown(run: Run, base: InventorySnapshot, error: unknown): Promise<PlaceCbbOutput> {
  const code = bridgeErrorCode(error);
  if (code !== undefined && CIRCUIT_PRE_WRITE_CODES.has(code)) {
    return Promise.resolve(refuse(run.frame, [describeError(error, CIRCUIT_METHOD)]));
  }
  return writeThrown(run, base, error, CIRCUIT_METHOD);
}

function circuitSourceError(
  run: Run,
  base: InventorySnapshot,
  reply: Extract<CircuitReply, { kind: 'error' }>,
): Promise<PlaceCbbOutput> {
  const { kind, meaning } = classifySourceError(reply.code);
  const sourceError = { code: reply.code, message: reply.message, meaning };
  const text = `SOURCE_${reply.code}: ${meaning}. ${reply.message}`.trim();
  // A persistence timeout is as ambiguous as a bridge timeout: one diagnostic read only.
  if (reply.code === PERSIST_TIMEOUT) return writeTimedOut(run, base, text, { sourceError });
  return probeAll(run, base, [text], kind === 'rejected', { sourceError });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function settleCircuit(
  run: Run,
  base: InventorySnapshot,
  ids: readonly string[],
): Promise<InventorySnapshot> {
  let last: InventorySnapshot = { inventory: {}, gaps: ['inventory not read'] };
  for (let attempt = 0; attempt < circuitSettle.reads; attempt += 1) {
    if (attempt > 0) await sleep(circuitSettle.delayMs);
    last = await readSnapshot(run, Object.keys(base.inventory));
    if (checkReturnedIds(ids, base.inventory, last.inventory).unmapped.length === 0) return last;
  }
  return last;
}

interface Deleted {
  failed: string[];
  done: number;
  errors: string[];
  timeout?: CbbTimeoutError;
}

/** Delete class by class; the first timeout stops every further call. */
async function deleteMapped(run: Run, mapped: Record<string, string[]>): Promise<Deleted> {
  const result: Deleted = { failed: [], done: 0, errors: [] };
  for (const [cls, ids] of Object.entries(mapped)) {
    try {
      const reply = await guardedCall(run, `${cls}.delete`, [ids], run.opts);
      if (reply === true) result.done += 1;
      else {
        result.failed.push(cls);
        result.errors.push(
          `COMPENSATION_REJECTED: ${cls}.delete returned ${JSON.stringify(reply) ?? 'undefined'}.`,
        );
      }
    } catch (error) {
      if (isCbbTimeout(error)) return { ...result, timeout: error };
      result.failed.push(cls);
      result.errors.push(describeError(error, `${cls}.delete`));
    }
  }
  return result;
}

function partialOrFailed(deleted: Deleted): RollbackStatus {
  return deleted.done > 0 ? 'partial' : 'failed';
}

async function compensateCircuit(
  run: Run,
  base: InventorySnapshot,
  mapped: Record<string, string[]>,
  reason: string,
  extras: Extras,
): Promise<PlaceCbbOutput> {
  const blocked = Object.keys(mapped).filter((cls) => !SCHEMATIC_DELETABLE.has(cls));
  if (blocked.length > 0) {
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        rollback: 'failed',
        errors: [
          reason,
          `COMPENSATION_UNAVAILABLE: ${blocked.join(', ')} have no public delete; nothing was deleted.`,
        ],
      },
      extras,
    );
  }
  const deleted = await deleteMapped(run, mapped);
  if (deleted.timeout) {
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        rollback: partialOrFailed(deleted),
        errors: [reason, ...deleted.errors, deleted.timeout.message],
      },
      extras,
    );
  }
  let after: InventorySnapshot;
  try {
    after = await readSnapshot(run, Object.keys(base.inventory));
  } catch (error) {
    if (!isCbbTimeout(error)) throw error;
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        rollback: partialOrFailed(deleted),
        errors: [reason, ...deleted.errors, error.message],
      },
      extras,
    );
  }
  const owned = Object.values(mapped).flat();
  const gone =
    checkReturnedIds(owned, base.inventory, after.inventory).unmapped.length === owned.length;
  // Absence is proven only by a class that read back after the deletes.
  const allRead = Object.keys(mapped).every((cls) => after.inventory[cls] !== undefined);
  let rollback: RollbackStatus = partialOrFailed(deleted);
  if (gone && allRead && deleted.failed.length === 0) rollback = 'compensated';
  return output(
    run.frame,
    {
      writeOutcome:
        rollback === 'compensated' && snapshotsUnchanged(base, after) ? 'not_applied' : 'unknown',
      rollback,
      readBack: inventoryEvidence(base, after),
      errors: [
        reason,
        ...deleted.errors,
        ...after.gaps.map((gap) => `READ_BACK_INCOMPLETE: ${gap}`),
      ],
    },
    extras,
  );
}

/**
 * The project the source API must land the module in (d.ts: landing = project): the pinned
 * project, else the one the extension addressed. `warning` = landing ownership unproven.
 */
function landingCheck(
  run: Run,
  placement: CircuitPlacement,
  evidence: LandingEvidence,
): { problem?: string; warning?: string } {
  const { sourceProject } = evidence;
  if (run.project !== undefined && sourceProject !== undefined && sourceProject !== run.project) {
    return {
      problem: `SOURCE_PROJECT_MISMATCH: the extension addressed project ${sourceProject}, not the pinned project ${run.project}; nothing was deleted.`,
    };
  }
  const project = run.project ?? sourceProject;
  const landed = placement.landingLibraryUuid;
  if (evidence.landingMatches === false || (project !== undefined && landed !== project)) {
    return {
      problem: `LANDING_LIBRARY_MISMATCH: the module landed in ${landed}, not the project ${project ?? 'the extension resolved'}; nothing was deleted.`,
    };
  }
  if (project === undefined) {
    return {
      warning: `LANDING_LIBRARY_UNCHECKED: no project identity is known, so landingLibraryUuid ${landed} was not compared.`,
    };
  }
  return {};
}

const GROUP_UNVERIFIED =
  'GROUP_UNVERIFIED: no native API reads reuse-block groups, so groupId and groupName are native-reported only.';

async function verifyCircuit(
  run: Run,
  base: InventorySnapshot,
  reply: Extract<CircuitReply, { kind: 'placed' }>,
): Promise<PlaceCbbOutput> {
  const { placement } = reply;
  const extras: Extras = { placement };
  const after = await annotate(
    [`${CIRCUIT_METHOD} returned ${placement.primitiveIds.length} primitive ids.`],
    extras,
    () => settleCircuit(run, base, placement.primitiveIds),
  );
  const check = checkReturnedIds(placement.primitiveIds, base.inventory, after.inventory);
  const landing = landingCheck(run, placement, reply);
  const readBack = {
    mapped: check.mapped,
    unmapped: check.unmapped,
    stale: check.stale,
    groupVerified: false,
    ...inventoryEvidence(base, after),
  };
  const unknown = (errors: string[]) =>
    output(run.frame, { writeOutcome: 'unknown', readBack, errors }, extras);
  if (landing.problem) return unknown([landing.problem]);
  if (check.unmapped.length > 0) {
    const gaps = [...base.gaps, ...after.gaps];
    const detail = gaps.length > 0 ? ` Unreadable: ${gaps.join(' ')}` : '';
    return unknown([
      `RETURNED_IDS_UNREADABLE: ${check.unmapped.join(', ')} do not read back on the pinned page with a baseline, so they cannot be mapped; nothing was deleted.${detail}`,
    ]);
  }
  if (check.stale.length > 0) {
    const stale = `RETURNED_ID_NOT_FRESH: ${check.stale.join(', ')} existed before the placement`;
    // Compensation needs proven landing ownership: an unchecked landing deletes nothing.
    if (landing.warning) {
      return unknown([`${stale}; nothing was deleted.`, `OWNERSHIP_UNPROVEN: ${landing.warning}`]);
    }
    const reason = `${stale}; only the fresh returned ids are deleted.`;
    return compensateCircuit(run, base, check.mapped, reason, extras);
  }
  run.frame.warnings.push(GROUP_UNVERIFIED, ...(landing.warning ? [landing.warning] : []));
  return output(
    run.frame,
    {
      writeOutcome: 'applied',
      verified: false,
      readBack: { ...readBack, idsVerified: true },
      errors: [],
    },
    extras,
  );
}

function circuitParams(run: Run): Record<string, unknown> {
  const { input } = run.frame;
  return withPinnedTarget(
    {
      cbbUuid: input.cbbUuid,
      libraryUuid: input.libraryUuid,
      x: input.x,
      y: input.y,
      nameConflict: input.nameConflict ?? 'reject',
      ...(run.project !== undefined ? { expectedProjectUuid: run.project } : {}),
    },
    run.pin,
  );
}

async function applyCircuit(run: Run, base: InventorySnapshot): Promise<PlaceCbbOutput> {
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
    const message = `NATIVE_RESULT_INVALID: ${CIRCUIT_METHOD} returned no complete circuit result; the outcome is unknown.`;
    return probeAll(run, base, [message], false);
  }
  return verifyCircuit(run, base, parsed);
}

// ── schematic_page ──────────────────────────────────────────────────────────

/** Page and PCB refs; reimportWhenNameRepeated defaults to true natively and can re-import
 * over the project's existing module copy: always false. */
function moduleArgs(input: PlaceCbbInput, inner: string | undefined): unknown[] {
  return [
    { libraryUuid: input.libraryUuid, cbbUuid: input.cbbUuid, uuid: inner ?? '' },
    input.x,
    input.y,
    { reimportWhenNameRepeated: false },
  ];
}

const PAGE_UNOWNED =
  'OWNERSHIP_UNPROVEN: placeCbbSchematicPage returns only a boolean; candidateIds are new ids seen on the pinned page after the call, not proven to be this placement, and are never deleted.';

async function applyPage(run: Run, base: InventorySnapshot): Promise<PlaceCbbOutput> {
  const step = planStep(run);
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: PAGE_TIMEOUT_MS,
    });
  } catch (error) {
    return writeThrown(run, base, error, step.path);
  }
  if (structuredTimeout(reply)) {
    return writeTimedOut(run, base, `BRIDGE_TIMEOUT: ${step.path} returned ${PERSIST_TIMEOUT}.`);
  }
  if (reply !== true) {
    const message = `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(reply) ?? 'undefined'}.`;
    return probeAll(run, base, [message], true);
  }
  return acknowledged(run, base, 'placeCbbSchematicPage', PAGE_UNOWNED);
}

// ── pcb ─────────────────────────────────────────────────────────────────────

const PCB_UNOWNED =
  'OWNERSHIP_UNPROVEN: placeCbbPcb returns only a boolean; candidateIds are new ids seen on the PCB after the call, not proven to be this placement, and are never deleted.';

/** Inside the command group: a timeout or a lost target throws so the group settles it. */
function pcbThrownInGroup(
  run: Run,
  base: InventorySnapshot,
  error: unknown,
  path: string,
): Promise<PlaceCbbOutput> {
  if (isTimeout(error)) throw new CbbTimeoutError(path, error);
  if (stopsReads(error)) throw error;
  if (refusedBeforeNative(error)) {
    return Promise.resolve(refuse(run.frame, [describeError(error, path)]));
  }
  return probeAll(run, base, [describeError(error, path)], false);
}

async function placePcb(run: Run, base: InventorySnapshot): Promise<PlaceCbbOutput> {
  const step = planStep(run);
  let reply: unknown;
  try {
    reply = await callNative(run.ctx, step.path, step.args, {
      ...run.opts,
      timeoutMs: PCB_TIMEOUT_MS,
    });
  } catch (error) {
    return pcbThrownInGroup(run, base, error, step.path);
  }
  if (structuredTimeout(reply)) {
    throw new CbbTimeoutError(`${step.path} (native ${PERSIST_TIMEOUT})`, reply);
  }
  if (reply !== true) {
    const message = `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(reply) ?? 'undefined'}.`;
    return probeAll(run, base, [message], true);
  }
  return acknowledged(run, base, 'placeCbbPcb', PCB_UNOWNED);
}

/**
 * An unknown returned outcome (e.g. native false but new geometry appeared) is settled as
 * ambiguous: the group runner neither commits nor rolls back its own group, marks a joined
 * group dangling, or leaves an ungrouped-write marker. Unattributed candidates are never
 * deleted.
 */
async function placePcbInGroup(
  run: Run,
  base: InventorySnapshot,
  handle: PcbCommandGroupHandle,
): Promise<PlaceCbbOutput> {
  const out = await placePcb(run, base);
  if (out.writeOutcome === 'unknown') {
    handle.markAmbiguous(`placeCbbPcb outcome unknown: ${out.errors[0] ?? 'no detail'}`);
  }
  return out;
}

/** Report an ambiguous settlement: the dangling record the next PCB write will be refused on. */
function settledAmbiguous(grouped: PcbCommandGroupRun<PlaceCbbOutput>): PlaceCbbOutput {
  const info = { ...groupInfo(grouped), dangling: grouped.ambiguous?.dangling === true };
  const hint = grouped.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  const state =
    grouped.mechanism === 'command-group'
      ? `command group ${grouped.groupId ?? 'unknown'} was neither committed nor rolled back`
      : 'the PCB was marked';
  return {
    ...grouped.result,
    commandGroup: info,
    errors: [
      ...grouped.result.errors,
      `COMMAND_GROUP_DANGLING: the placement outcome is unknown, so ${state} and left dangling. ${hint}`,
    ],
  };
}

function groupInfo(run: Pick<PcbCommandGroupRun<unknown>, 'mechanism' | 'groupId'>) {
  return {
    mechanism: run.mechanism,
    ...(run.groupId !== undefined ? { groupId: run.groupId } : {}),
  };
}

/** Map an error out of runInPcbCommandGroup to an honest result (no further native call). */
function pcbGroupFailure(run: Run, error: unknown): PlaceCbbOutput {
  if (isPcbCommandGroupError(error)) {
    const cause = error.cause;
    const errors = [
      ...(isCbbTimeout(cause) ? [...cause.context, cause.message] : []),
      `${error.code}: ${error.message}`,
    ];
    const extras: Extras = { commandGroup: groupInfo(error) };
    if (error.writeOutcome === 'not_attempted') {
      return output(
        run.frame,
        { writeOutcome: 'not_attempted', errors },
        { ...extras, problems: errors },
      );
    }
    return output(
      run.frame,
      {
        writeOutcome: 'unknown',
        ...(error.rollback !== 'not_needed' ? { rollback: error.rollback } : {}),
        errors,
      },
      extras,
    );
  }
  if (isCbbTimeout(error)) return timeoutOutput(run.frame, error);
  if (refusedBeforeNative(error)) return refuse(run.frame, [describeError(error, 'placeCbbPcb')]);
  return output(run.frame, {
    writeOutcome: 'unknown',
    errors: [describeError(error, 'PCB CBB placement')],
  });
}

/**
 * Run the placement through the shared PCB writer admission: it reserves the writer (joins
 * an open external group or begins its own), and marks the group dangling on a timeout.
 */
async function applyPcb(run: Run, base: InventorySnapshot): Promise<PlaceCbbOutput> {
  let grouped: PcbCommandGroupRun<PlaceCbbOutput>;
  try {
    grouped = await runInPcbCommandGroup(
      run.ctx,
      PCB_GROUP_NAME,
      {
        pcbUuid: run.pin.uuid,
        ...(run.project !== undefined ? { expectedProjectUuid: run.project } : {}),
        timeoutMs: READ_TIMEOUT_MS,
      },
      (handle) => placePcbInGroup(run, base, handle),
    );
  } catch (error) {
    return pcbGroupFailure(run, error);
  }
  if (grouped.ambiguous) return settledAmbiguous(grouped);
  return { ...grouped.result, commandGroup: groupInfo(grouped) };
}

// ── dispatch ────────────────────────────────────────────────────────────────

interface TargetSpec {
  kind: 'schematic' | 'pcb';
  classes: readonly string[];
  /** Freshness of a returned id needs the whole baseline class list. */
  requireCompleteBaseline?: boolean;
  plan: (input: PlaceCbbInput, inner: string | undefined) => PlanStep;
  preflight?: (run: Run) => string[];
  apply: (run: Run, baseline: InventorySnapshot) => Promise<PlaceCbbOutput>;
}

function inventorySummary(base: InventorySnapshot): unknown {
  return {
    counts: Object.fromEntries(
      Object.entries(base.inventory).map(([cls, ids]) => [cls, ids.length]),
    ),
    complete: snapshotComplete(base),
    ...(base.gaps.length > 0 ? { gaps: base.gaps } : {}),
  };
}

/** Refuse cleanly while the tracked group on the PCB is in any non-open state. */
function pcbGroupPreflight(run: Run): string[] {
  const group = getOpenGroup(run.pin.uuid);
  if (group?.state === 'dangling') {
    return [
      'COMMAND_GROUP_DANGLING: a command group on this PCB is in an unknown state; resolve it with easyeda_pcb_command_group first.',
    ];
  }
  if (group?.closing !== undefined || isBeginInFlight(group)) {
    return [
      'COMMAND_GROUP_BUSY: a command group on this PCB is closing or still beginning; retry after it settles.',
    ];
  }
  return [];
}

const SPECS: Record<CbbTarget, TargetSpec> = {
  schematic_symbol: {
    kind: 'schematic',
    classes: [SYMBOL_CLASS],
    requireCompleteBaseline: true,
    plan: (input, inner) => ({
      path: `${SYMBOL_CLASS}.createCbbSymbol`,
      args: symbolArgs(input, inner),
    }),
    apply: applySymbol,
  },
  schematic_page: {
    kind: 'schematic',
    classes: SCHEMATIC_CLASSES,
    plan: (input, inner) => ({
      path: `${SYMBOL_CLASS}.placeCbbSchematicPage`,
      args: moduleArgs(input, inner),
    }),
    apply: applyPage,
  },
  schematic_circuit: {
    kind: 'schematic',
    classes: SCHEMATIC_CLASSES,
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
    apply: applyCircuit,
  },
  pcb: {
    kind: 'pcb',
    classes: PCB_CLASSES,
    plan: (input, inner) => ({ path: `${PCB_CLASS}.placeCbbPcb`, args: moduleArgs(input, inner) }),
    preflight: pcbGroupPreflight,
    apply: applyPcb,
  },
};

async function pin(
  ctx: ToolContext,
  frame: Frame,
  kind: 'schematic' | 'pcb',
): Promise<Run | PlaceCbbOutput> {
  let pinned: PinnedTargetDocument;
  try {
    // An explicit pin keeps its project identity too (review R6 #19).
    pinned = await pinTargetDocument(ctx, frame.input, kind, { resolveProject: true });
  } catch (error) {
    return refuse(frame, [describeError(error, 'target document pin')]);
  }
  frame.pin = pinned;
  const wanted = frame.input.expectedProjectUuid;
  if (wanted !== undefined && pinned.projectUuid !== undefined && wanted !== pinned.projectUuid) {
    return refuse(frame, [
      `TARGET_PROJECT_MISMATCH: the pinned document belongs to project ${pinned.projectUuid}, not ${wanted}. No write attempted.`,
    ]);
  }
  const project = wanted ?? pinned.projectUuid;
  const opts = pinnedNativeOptions(
    pinned,
    project !== undefined ? { expectedProjectUuid: project } : {},
  );
  return { ctx, frame, pin: pinned, opts, ...(project !== undefined ? { project } : {}) };
}

function isRun(value: Run | PlaceCbbOutput): value is Run {
  return 'pin' in value && 'opts' in value;
}

/** Baseline inventory, read after the pin. A timeout or a lost target refuses the write. */
async function readBaseline(
  run: Run,
  spec: TargetSpec,
): Promise<InventorySnapshot | PlaceCbbOutput> {
  let base: InventorySnapshot;
  try {
    base = await readSnapshot(run, spec.classes);
  } catch (error) {
    const text = isCbbTimeout(error) ? error.message : describeError(error, 'baseline inventory');
    return refuse(run.frame, [`PRE_STATE_UNREADABLE: ${text} No write attempted.`]);
  }
  const lost = base.stopped === true || Object.keys(base.inventory).length === 0;
  if (base.gaps.length > 0 && (spec.requireCompleteBaseline || lost)) {
    return refuse(run.frame, [`PRE_STATE_UNREADABLE: ${base.gaps.join(' ')} No write attempted.`]);
  }
  if (base.gaps.length > 0) {
    run.frame.warnings.push(
      `INVENTORY_INCOMPLETE: ${base.gaps.join(' ')} not_applied cannot be proven for this placement.`,
    );
  }
  return base;
}

async function applyOrPreview(
  run: Run,
  spec: TargetSpec,
  base: InventorySnapshot,
): Promise<PlaceCbbOutput> {
  if (run.frame.input.mode === 'preview') {
    return output(run.frame, {
      writeOutcome: 'not_attempted',
      readBack: { before: inventorySummary(base) },
      errors: [],
    });
  }
  try {
    return await spec.apply(run, base);
  } catch (error) {
    if (isCbbTimeout(error)) return timeoutOutput(run.frame, error);
    throw error;
  }
}

async function runPlaceCbb(ctx: ToolContext, input: PlaceCbbInput): Promise<PlaceCbbOutput> {
  const spec = SPECS[input.target];
  const frame: Frame = { input, plan: [spec.plan(input, input.innerUuid)], warnings: [] };
  const problems = staticProblems(input);
  if (problems.length > 0) return refuse(frame, problems);
  // Pin first and keep it: every later document call carries the pinned guard, so focus moving
  // while the library resolves refuses instead of retargeting the write.
  const run = await pin(ctx, frame, spec.kind);
  if (!isRun(run)) return run;
  const cbbProblems = await resolveCbb(ctx, frame);
  frame.plan = [spec.plan(input, frame.innerUuid)];
  if (cbbProblems.length > 0) return refuse(frame, cbbProblems);
  const preflight = spec.preflight?.(run) ?? [];
  if (preflight.length > 0) return refuse(frame, preflight);
  const base = await readBaseline(run, spec);
  if (!('inventory' in base)) return base;
  return applyOrPreview(run, spec, base);
}

// ── registration ────────────────────────────────────────────────────────────

const sharedMetadata = {
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  risk: 'medium',
  sideEffect: 'design-mutation',
  confirmWrite: true,
  confirmationPolicy: 'apply-mode',
  version: '1.0.0',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  outputSchema: placeCbbOutput,
} satisfies Partial<ToolDefinition>;

/** Place a reusable circuit block (CBB): one tool per design domain, so each needs its scope. */
export function registerPlaceCbbTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register({
    ...sharedMetadata,
    name: 'easyeda_schematic_place_cbb',
    title: 'Place a reusable circuit block (CBB) on a schematic page',
    description:
      'Place a CBB schematic page (recommended), symbol or circuit on the pinned schematic page; ' +
      'preview resolves inner UUIDs without writing. Circuit is a stub until EasyEDA implements ' +
      'it. Page placement sends reimportWhenNameRepeated false and only reports candidate ids.',
    group: 'schematic',
    inputSchema: schematicPlaceCbbInput,
    handler: async (ctx, input) => runPlaceCbb(ctx, schematicPlaceCbbInput.parse(input)),
  });
  registry.register({
    ...sharedMetadata,
    name: 'easyeda_pcb_place_cbb',
    title: 'Place a reusable circuit block (CBB) on a PCB',
    description:
      'Place a CBB PCB layout on the pinned PCB inside the shared PCB command-group admission; ' +
      'preview resolves the inner PCB UUID without writing. Sends reimportWhenNameRepeated ' +
      'false and only reports candidate ids.',
    group: 'pcb-write',
    inputSchema: pcbPlaceCbbInput,
    handler: async (ctx, input) =>
      runPlaceCbb(ctx, { ...pcbPlaceCbbInput.parse(input), target: 'pcb' }),
  });
}
