import { z } from 'zod';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import {
  NATIVE_API_CONTRACT,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  isTargetGuardRefusal,
  nativePrimitiveId,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  trimTrailingUndefined,
  writeOutcomeSchema,
  type NativeCallOptions,
  type NativeWriteMode,
  type WriteOutcome,
} from './native-call.js';
import { writeModeSchema } from './transaction.js';
import {
  DANGLING_GROUP_HINT,
  UNGROUPED_DANGLING_HINT,
  admitPcbWriter,
  isPcbCommandGroupError,
  type PcbWriterAdmission,
} from './pcb-command-group.js';
import {
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';

/** Read-back tolerance for native PCB coordinates and widths (mil). */
const MIL_TOLERANCE = 0.01;
/** PCB_PrimitiveComponent.create resolves slowly (or never) on some runtimes. */
export const COMPONENT_CREATE_TIMEOUT_MS = 30_000;
/** Remediation kept from the v2 fail-closed stub: the schematic-sync path. */
export const PCB_PLACE_COMPONENT_REMEDIATION =
  'Place the component in the schematic with addIntoPcb enabled, run ' +
  'easyeda_schematic_sync_to_pcb, confirm the native import dialog, then reposition it with ' +
  'easyeda_pcb_modify_component.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function inRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

/**
 * Native project UUID for pcb.list* reads: the extension scopes every pcb.list* call to
 * a projectId and refuses the read without one.
 */
export async function currentPcbProjectId(
  ctx: ToolContext,
  guard: NativeCallOptions = {},
): Promise<string> {
  const info = await callNative(ctx, 'DMT_Project.getCurrentProjectInfo', [], guard);
  const uuid = isRecord(info) ? info.uuid : undefined;
  if (typeof uuid !== 'string' || !uuid.trim()) {
    throw new Error('Focused PCB project UUID is unavailable; PCB read aborted.');
  }
  return uuid;
}

// ── Registry controls ──────────────────────────────────────────────────────

const CONTROL_KEYS = new Set([
  'expectedPcbUuid',
  'expectedSchematicPageUuid',
  'expectedProjectUuid',
  'writeMode',
]);

/** Split registry-injected document guards from the domain input; guards are forwarded. */
function splitControls(input: unknown): {
  body: Record<string, unknown>;
  guard: NativeCallOptions;
} {
  const record = isRecord(input) ? input : {};
  const body = Object.fromEntries(Object.entries(record).filter(([key]) => !CONTROL_KEYS.has(key)));
  const pcb = record.expectedPcbUuid;
  return { body, guard: typeof pcb === 'string' && pcb ? { expectedPcbUuid: pcb } : {} };
}

function requestedMode(body: Record<string, unknown>): NativeWriteMode {
  return body.mode === 'apply' ? 'apply' : 'preview';
}

function issuesText(error: z.ZodError): string {
  return `Invalid input: ${error.issues.map((issue) => issue.message).join('; ')}`;
}

const CONFIRM_REQUIRED = 'CONFIRM_WRITE_REQUIRED: mode=apply requires confirmWrite=true.';

// ── Shared schema fragments ────────────────────────────────────────────────

const milCoordinate = (label: string) =>
  z.number().finite().describe(`${label} in native PCB mil (1 mil = 0.0254 mm).`);
const applyModeField = nativeWriteModeSchema
  .default('preview')
  .describe(
    'preview returns the native plan without any bridge write; apply writes and reads back.',
  );
const confirmWriteField = z
  .literal(true)
  .optional()
  .describe('Must be the literal boolean true when mode is apply.');
/** Registry write-transaction control (plan/preview/verify); stripped before domain parsing. */
const registryWriteModeField = writeModeSchema.optional();

/** TPCB_LayersOfLine: copper, inner, custom, silk/mask/paste/assembly, outline, document, mechanical, drill drawing. */
const LINE_LAYERS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 56]);
export function isPcbLineLayer(layer: number): boolean {
  return LINE_LAYERS.has(layer) || inRange(layer, 15, 44) || inRange(layer, 71, 100);
}
/** TPCB_LayersOfDimension: silkscreens, document, mechanical, custom. */
const DIMENSION_LAYERS = new Set([3, 4, 13, 14]);
function isDimensionLayer(layer: number): boolean {
  return DIMENSION_LAYERS.has(layer) || inRange(layer, 71, 100);
}

const nativePlanSchema = z.object({ path: z.string(), args: z.array(z.unknown()) });
type NativePlan = z.infer<typeof nativePlanSchema>;

export const pcbPrimitiveCreateOutputSchema = z.object({
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  primitiveId: z.string().optional(),
  plan: nativePlanSchema.optional(),
});
type CreateOutput = z.infer<typeof pcbPrimitiveCreateOutputSchema>;

interface CreateResultExtra {
  verified?: boolean;
  errors?: string[];
  readBack?: unknown;
  primitiveId?: string;
  plan?: NativePlan;
}

function createResult(
  mode: NativeWriteMode,
  writeOutcome: WriteOutcome,
  extra: CreateResultExtra = {},
): CreateOutput {
  const envelope = nativeWriteEnvelope({
    mode,
    writeOutcome,
    verified: extra.verified,
    readBack: extra.readBack,
    errors: extra.errors,
  });
  return {
    success: envelope.verified,
    ...envelope,
    ...(extra.primitiveId !== undefined ? { primitiveId: extra.primitiveId } : {}),
    ...(extra.plan !== undefined ? { plan: extra.plan } : {}),
  };
}

// ── Generic native create with read-back (arc, dimension) ──────────────────

type ExpectedValue = number | string | readonly number[];

interface NativeCreateSpec {
  className: 'PCB_PrimitiveArc' | 'PCB_PrimitiveDimension';
  args: unknown[];
  expected: Record<string, ExpectedValue>;
  guard: NativeCallOptions;
  /** The pinned PCB the writer admission is taken on (set once pinned). */
  pcbUuid: string;
}

function valueMatches(expected: ExpectedValue, actual: unknown): boolean {
  if (typeof expected === 'number') {
    return typeof actual === 'number' && Math.abs(actual - expected) <= MIL_TOLERANCE;
  }
  // A null (undefined getter) or missing value is unobservable, never equal to ''.
  if (typeof expected === 'string') return typeof actual === 'string' && actual === expected;
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((value, index) => valueMatches(value, actual[index]))
  );
}

function stateMismatches(
  expected: Record<string, ExpectedValue>,
  state: Record<string, unknown>,
): string[] {
  return Object.entries(expected)
    .filter(([key, value]) => !valueMatches(value, state[key]))
    .map(
      ([key, value]) =>
        `Read-back ${key} is ${JSON.stringify(state[key] ?? null)}, expected ${JSON.stringify(value)}.`,
    );
}

function pickState(state: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(['PrimitiveId', ...keys].map((key) => [key, state[key] ?? null]));
}

function planFor(spec: Pick<NativeCreateSpec, 'className' | 'args'>): NativePlan {
  return { path: `${spec.className}.create`, args: trimTrailingUndefined(spec.args) };
}

/** Every entry must be a distinct non-empty id; anything else makes the inventory unreadable. */
export function validIdInventory(ids: unknown): Set<string> | undefined {
  if (!Array.isArray(ids)) return undefined;
  if (!ids.every((id) => typeof id === 'string' && id !== '')) return undefined;
  const set = new Set(ids as string[]);
  return set.size === ids.length ? set : undefined;
}

async function readPrimitiveIds(ctx: ToolContext, spec: NativeCreateSpec): Promise<Set<string>> {
  const path = `${spec.className}.getAllPrimitiveId`;
  const ids = validIdInventory(await callNative(ctx, path, [], spec.guard));
  if (!ids) {
    throw new Error(`${path} returned a missing, malformed or duplicated id list; unreadable.`);
  }
  return ids;
}

/** Additions and removals between two complete id inventories. */
export function inventoryDiff(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): { added: string[]; removed: string[] } {
  return {
    added: [...after].filter((id) => !before.has(id)),
    removed: [...before].filter((id) => !after.has(id)),
  };
}

function notAttempted(mode: NativeWriteMode, err: unknown, plan?: NativePlan): CreateOutput {
  const prefix = isNativeUnavailable(err) ? 'NATIVE_API_UNAVAILABLE: ' : '';
  return createResult(mode, 'not_attempted', { errors: [`${prefix}${errorText(err)}`], plan });
}

/** Nothing ran: refused before send, by the focused-document guard, or native missing. */
function refusedBeforeWrite(err: unknown): boolean {
  return isBridgeNotSent(err) || isNativeUnavailable(err) || isTargetGuardRefusal(err);
}

/** One read-back after an unacknowledged create. Never retries the write. */
async function reconcileCreate(
  ctx: ToolContext,
  spec: NativeCreateSpec,
  before: Set<string>,
  timedOut: boolean,
  errors: string[],
): Promise<CreateOutput> {
  const plan = planFor(spec);
  try {
    const after = await readPrimitiveIds(ctx, spec);
    const { added, removed } = inventoryDiff(before, after);
    // not_applied only when the complete post-inventory equals the pre-inventory.
    const unchanged = added.length === 0 && removed.length === 0;
    const readBack = {
      readable: true,
      beforeCount: before.size,
      afterCount: after.size,
      candidatePrimitiveIds: added,
      removedPrimitiveIds: removed,
    };
    if (removed.length > 0)
      errors.push(`Pre-write primitive(s) disappeared: ${removed.join(', ')}.`);
    const outcome = unchanged && !timedOut ? 'not_applied' : 'unknown';
    return createResult('apply', outcome, { errors, readBack, plan });
  } catch (err) {
    return createResult('apply', 'unknown', {
      errors: [...errors, `Read-back failed: ${errorText(err)}`],
      readBack: { readable: false, beforeCount: before.size },
      plan,
    });
  }
}

async function createFailure(
  ctx: ToolContext,
  spec: NativeCreateSpec,
  before: Set<string>,
  err: unknown,
): Promise<CreateOutput> {
  if (refusedBeforeWrite(err)) return notAttempted('apply', err, planFor(spec));
  const timedOut = isBridgeTimeout(err);
  const message = timedOut
    ? `${errorText(err)}. Write outcome unknown; inspect the PCB before any retry.`
    : errorText(err);
  return reconcileCreate(ctx, spec, before, timedOut, [message]);
}

/** The read-back must report exactly the requested primitive id before any property counts. */
export function readBackIdentityError(
  className: string,
  primitiveId: string,
  state: Record<string, unknown>,
): string | undefined {
  const readId = state.PrimitiveId;
  if (readId === primitiveId) return undefined;
  return readId === undefined || readId === null || readId === ''
    ? `READ_BACK_IDENTITY_MISSING: ${className}.get(${primitiveId}) reported no PrimitiveId; the read-back is inconclusive.`
    : `READ_BACK_IDENTITY_MISMATCH: ${className}.get(${primitiveId}) returned primitive ${JSON.stringify(readId)}; the read-back is inconclusive.`;
}

async function verifyCreated(
  ctx: ToolContext,
  spec: NativeCreateSpec,
  primitiveId: string,
): Promise<CreateOutput> {
  const plan = planFor(spec);
  let state: Record<string, unknown> | undefined;
  try {
    state = nativeState(await callNative(ctx, `${spec.className}.get`, [primitiveId], spec.guard));
  } catch (err) {
    return createResult('apply', 'unknown', {
      primitiveId,
      plan,
      errors: [`Read-back failed: ${errorText(err)}`],
    });
  }
  if (!state) {
    return createResult('apply', 'unknown', {
      primitiveId,
      plan,
      errors: [`${spec.className}.get returned no primitive for ${primitiveId}.`],
    });
  }
  const identityError = readBackIdentityError(spec.className, primitiveId, state);
  if (identityError) {
    // A missing or different identity proves nothing about the created primitive.
    return createResult('apply', 'unknown', {
      primitiveId,
      plan,
      readBack: pickState(state, Object.keys(spec.expected)),
      errors: [identityError],
    });
  }
  const errors = stateMismatches(spec.expected, state);
  return createResult('apply', 'applied', {
    primitiveId,
    plan,
    verified: errors.length === 0,
    readBack: pickState(state, Object.keys(spec.expected)),
    errors,
  });
}

// ── Shared PCB writer admission ────────────────────────────────────────────

/**
 * Shared writer admission (pcb-command-group.ts) for a PCB write that opens no group:
 * synchronous, immediately before the native dispatch. Returns the refusal text when a
 * dangling, internal, closing or in-flight group holds the PCB (nothing was sent).
 */
export function admitPcbWrite(pcbUuid: string): PcbWriterAdmission | { refusal: string } {
  try {
    return admitPcbWriter(pcbUuid);
  } catch (err) {
    if (!isPcbCommandGroupError(err)) throw err;
    return { refusal: `${err.code}: ${err.message}` };
  }
}

/**
 * Run the admitted write through its verification, settle an ambiguous verdict (unknown
 * outcome, or a thrown error after admission) BEFORE the reservation is released, and
 * append the dangling hint when a marker was recorded.
 */
export async function runAdmittedPcbWrite<T extends { errors: string[] }>(
  admission: PcbWriterAdmission,
  what: string,
  ambiguous: (out: T) => boolean,
  write: () => Promise<T>,
): Promise<T> {
  try {
    const out = await write();
    if (!ambiguous(out) || !admission.settleAmbiguous(`${what} outcome unknown`)) return out;
    const hint = admission.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
    return { ...out, errors: [...out.errors, `COMMAND_GROUP_DANGLING: ${hint}`] };
  } catch (err) {
    admission.settleAmbiguous(`${what} failed: ${errorText(err)}`);
    throw err;
  } finally {
    admission.release();
  }
}

async function runNativeCreate(ctx: ToolContext, spec: NativeCreateSpec): Promise<CreateOutput> {
  let before: Set<string>;
  try {
    before = await readPrimitiveIds(ctx, spec);
  } catch (err) {
    return notAttempted('apply', err, planFor(spec));
  }
  const admission = admitPcbWrite(spec.pcbUuid);
  if ('refusal' in admission) {
    return createResult('apply', 'not_attempted', {
      errors: [admission.refusal],
      plan: planFor(spec),
    });
  }
  return runAdmittedPcbWrite(
    admission,
    `${spec.className}.create`,
    (result) => result.writeOutcome === 'unknown',
    () => createAndVerify(ctx, spec, before),
  );
}

async function createAndVerify(
  ctx: ToolContext,
  spec: NativeCreateSpec,
  before: Set<string>,
): Promise<CreateOutput> {
  let created: unknown;
  try {
    created = await callNative(ctx, `${spec.className}.create`, spec.args, spec.guard);
  } catch (err) {
    return createFailure(ctx, spec, before, err);
  }
  const primitiveId = nativePrimitiveId(created);
  if (primitiveId && before.has(primitiveId)) {
    // Not attributable to this call: native may hand back an existing primitive.
    return createResult('apply', 'unknown', {
      primitiveId,
      plan: planFor(spec),
      readBack: { beforeCount: before.size, stalePrimitiveId: primitiveId },
      errors: [
        `CREATE_NOT_FRESH: ${spec.className}.create returned ${primitiveId}, which was listed before the write.`,
      ],
    });
  }
  if (primitiveId) return verifyCreated(ctx, spec, primitiveId);
  return reconcileCreate(ctx, spec, before, false, [
    `${spec.className}.create returned no primitive; a native undefined result is never success.`,
  ]);
}

async function dispatchCreate(
  ctx: ToolContext,
  mode: NativeWriteMode,
  confirmWrite: true | undefined,
  spec: Omit<NativeCreateSpec, 'pcbUuid'>,
): Promise<CreateOutput> {
  if (mode === 'preview') {
    return { ...createResult('preview', 'not_attempted', { plan: planFor(spec) }), success: true };
  }
  if (confirmWrite !== true)
    return createResult('apply', 'not_attempted', { errors: [CONFIRM_REQUIRED] });
  // Pin the PCB before the first native call; every later call carries it, so a focused
  // footprint/symbol editor or a tab switch is refused by the extension guard.
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, spec.guard, 'pcb');
  } catch (err) {
    return notAttempted('apply', err, planFor(spec));
  }
  return runNativeCreate(ctx, {
    ...spec,
    guard: pinnedNativeOptions(pinned, spec.guard),
    pcbUuid: pinned.uuid,
  });
}

// ── easyeda_pcb_add_arc ────────────────────────────────────────────────────

export const pcbAddArcInputSchema = z
  .object({
    mode: applyModeField,
    layer: z
      .number()
      .int()
      .refine(isPcbLineLayer, { message: 'layer must be a TPCB_LayersOfLine id.' })
      .describe('Line layer id: TOP=1, BOTTOM=2, inner 15-44, silkscreen 3/4, document 13, etc.'),
    startX: milCoordinate('Arc start X'),
    startY: milCoordinate('Arc start Y'),
    endX: milCoordinate('Arc end X'),
    endY: milCoordinate('Arc end Y'),
    arcAngle: z
      .number()
      .finite()
      .refine((angle) => angle !== 0 && Math.abs(angle) < 360, {
        message: 'arcAngle must satisfy 0 < |arcAngle| < 360; full circles are not supported.',
      })
      .describe('Arc sweep angle in degrees, 0 < |arcAngle| < 360.'),
    width: z
      .number()
      .finite()
      .positive()
      .optional()
      .describe('Line width in mil; omitted uses the layer default width.'),
    netName: z.string().max(255).default('').describe('Net name; empty string means no net.'),
    confirmWrite: confirmWriteField,
    writeMode: registryWriteModeField,
  })
  .strict()
  .refine((arc) => arc.startX !== arc.endX || arc.startY !== arc.endY, {
    message: 'Arc start and end points must differ.',
  });

async function handlePcbAddArc(ctx: ToolContext, input: unknown): Promise<CreateOutput> {
  const { body, guard } = splitControls(input);
  const parsed = pcbAddArcInputSchema.safeParse(body);
  if (!parsed.success) {
    return createResult(requestedMode(body), 'not_attempted', {
      errors: [issuesText(parsed.error)],
    });
  }
  const arc = parsed.data;
  return dispatchCreate(ctx, arc.mode, arc.confirmWrite, {
    className: 'PCB_PrimitiveArc',
    args: [
      arc.netName,
      arc.layer,
      arc.startX,
      arc.startY,
      arc.endX,
      arc.endY,
      arc.arcAngle,
      arc.width,
    ],
    guard,
    expected: {
      Net: arc.netName,
      Layer: arc.layer,
      StartX: arc.startX,
      StartY: arc.startY,
      EndX: arc.endX,
      EndY: arc.endY,
      ArcAngle: arc.arcAngle,
      ...(arc.width !== undefined ? { LineWidth: arc.width } : {}),
    },
  });
}

// ── easyeda_pcb_add_dimension ──────────────────────────────────────────────

const DIMENSION_TYPES = {
  length: 'Length Dimension',
  radius: 'Radius Dimension',
  protractor: 'Protractor Dimension',
} as const;

const DIMENSION_OPTIONAL_ORDER = ['layer', 'unit', 'lineWidth', 'precision'] as const;

export const pcbAddDimensionInputSchema = z
  .object({
    mode: applyModeField,
    type: z
      .enum(['length', 'radius', 'protractor'])
      .describe('EPCB_PrimitiveDimensionType: length, radius or protractor (angle).'),
    coordinates: z
      .array(z.number().finite())
      .describe(
        'Native mil coordinate set. length: 8 numbers (measured point 1, arrow end 1, arrow end 2, measured point 2). radius: 6 (point on arc, leader end, label corner). protractor: 6 (edge 1 end, angle centre, edge 2 end).',
      ),
    layer: z
      .number()
      .int()
      .refine(isDimensionLayer, { message: 'layer must be a TPCB_LayersOfDimension id.' })
      .optional()
      .describe(
        'Dimension layer: TOP_SILKSCREEN=3, BOTTOM_SILKSCREEN=4, DOCUMENT=13, MECHANICAL=14, custom 71-100.',
      ),
    unit: z.enum(['mm', 'cm', 'inch', 'mil']).optional().describe('Display unit of the label.'),
    lineWidth: z.number().finite().positive().optional().describe('Line width in mil.'),
    precision: z.number().int().min(0).max(4).optional().describe('Label decimal places, 0-4.'),
    confirmWrite: confirmWriteField,
    writeMode: registryWriteModeField,
  })
  .strict()
  .refine((dim) => dim.coordinates.length === (dim.type === 'length' ? 8 : 6), {
    message: 'length dimensions need 8 coordinates; radius and protractor need 6.',
    path: ['coordinates'],
  })
  .refine(
    (dim) => {
      const firstMissing = DIMENSION_OPTIONAL_ORDER.findIndex((key) => dim[key] === undefined);
      return (
        firstMissing === -1 ||
        DIMENSION_OPTIONAL_ORDER.slice(firstMissing).every((key) => dim[key] === undefined)
      );
    },
    {
      message:
        'Optional native arguments are positional: give layer before unit, unit before lineWidth, lineWidth before precision.',
    },
  );

type PcbAddDimensionInput = z.infer<typeof pcbAddDimensionInputSchema>;

function dimensionExpected(dim: PcbAddDimensionInput): Record<string, ExpectedValue> {
  const optional: Array<[string, ExpectedValue | undefined]> = [
    ['Layer', dim.layer],
    ['Unit', dim.unit],
    ['LineWidth', dim.lineWidth],
    ['Precision', dim.precision],
  ];
  return {
    DimensionType: DIMENSION_TYPES[dim.type],
    CoordinateSet: dim.coordinates,
    ...Object.fromEntries(optional.filter(([, value]) => value !== undefined)),
  };
}

async function handlePcbAddDimension(ctx: ToolContext, input: unknown): Promise<CreateOutput> {
  const { body, guard } = splitControls(input);
  const parsed = pcbAddDimensionInputSchema.safeParse(body);
  if (!parsed.success) {
    return createResult(requestedMode(body), 'not_attempted', {
      errors: [issuesText(parsed.error)],
    });
  }
  const dim = parsed.data;
  return dispatchCreate(ctx, dim.mode, dim.confirmWrite, {
    className: 'PCB_PrimitiveDimension',
    args: [
      DIMENSION_TYPES[dim.type],
      dim.coordinates,
      dim.layer,
      dim.unit,
      dim.lineWidth,
      dim.precision,
    ],
    guard,
    expected: dimensionExpected(dim),
  });
}

// ── easyeda_pcb_place_component (registered in L1_pcb_write.ts) ────────────

export const pcbPlaceComponentInputSchema = z
  .object({
    mode: applyModeField,
    component: z
      .object({
        libraryUuid: z.string().trim().min(1).max(128),
        uuid: z.string().trim().min(1).max(128),
        kind: z
          .enum(['device', 'footprint'])
          .default('device')
          .describe('Whether uuid names a library device or a library footprint.'),
      })
      .strict()
      .optional()
      .describe('Library item to place: libraryUuid plus the device or footprint uuid.'),
    footprint: z
      .string()
      .optional()
      .describe('Legacy v2 field; always rejected. Use component instead.'),
    layer: z
      .union([z.literal(1), z.literal(2)])
      .default(1)
      .describe('Component side: TOP=1, BOTTOM=2.'),
    x: milCoordinate('Placement X'),
    y: milCoordinate('Placement Y'),
    rotation: z.number().finite().default(0).describe('Rotation in degrees.'),
    confirmWrite: confirmWriteField,
    writeMode: registryWriteModeField,
  })
  .strict();

const placeWriteOutcomeSchema = z.enum([...writeOutcomeSchema.options, 'applied_unacknowledged']);
type PlaceWriteOutcome = z.infer<typeof placeWriteOutcomeSchema>;

const placedComponentSchema = z.object({
  primitiveId: z.string(),
  designator: z.unknown().optional(),
  x: z.unknown(),
  y: z.unknown(),
  layer: z.unknown(),
  rotation: z.unknown().optional(),
  footprintUuid: z.unknown().optional(),
  footprintLibraryUuid: z.unknown().optional(),
  // getState_Component() library device reference; older extensions omit both fields.
  deviceUuid: z.unknown().optional(),
  deviceLibraryUuid: z.unknown().optional(),
});
type PlacedComponent = z.infer<typeof placedComponentSchema>;

export const pcbPlaceComponentOutputSchema = z.object({
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  writeOutcome: placeWriteOutcomeSchema,
  primitiveId: z.string().optional(),
  plan: nativePlanSchema.optional(),
  libraryItem: z
    .object({
      kind: z.enum(['device', 'footprint']),
      uuid: z.string(),
      libraryUuid: z.string(),
      name: z.string().optional(),
    })
    .optional(),
  not_available: z.boolean().optional(),
  error: z.string().optional(),
  remediation: z.string().optional(),
});
type PlaceOutput = z.infer<typeof pcbPlaceComponentOutputSchema>;
type PlaceInput = z.infer<typeof pcbPlaceComponentInputSchema>;
type PlaceComponentRef = NonNullable<PlaceInput['component']>;
type LibraryItem = NonNullable<PlaceOutput['libraryItem']>;

interface PlaceResultExtra {
  verified?: boolean;
  success?: boolean;
  errors?: string[];
  readBack?: unknown;
  primitiveId?: string;
  plan?: NativePlan;
  libraryItem?: LibraryItem;
  notAvailable?: boolean;
  remediation?: boolean;
}

function placeResult(
  mode: NativeWriteMode,
  writeOutcome: PlaceWriteOutcome,
  extra: PlaceResultExtra = {},
): PlaceOutput {
  const errors = extra.errors ?? [];
  const verified = writeOutcome === 'applied' && extra.verified === true;
  return {
    success: extra.success ?? verified,
    mode,
    writeOutcome,
    verified,
    ...(extra.readBack !== undefined ? { readBack: extra.readBack } : {}),
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors,
    ...(extra.primitiveId !== undefined ? { primitiveId: extra.primitiveId } : {}),
    ...(extra.plan !== undefined ? { plan: extra.plan } : {}),
    ...(extra.libraryItem !== undefined ? { libraryItem: extra.libraryItem } : {}),
    ...(extra.notAvailable ? { not_available: true } : {}),
    ...(errors.length > 0 ? { error: errors.join(' ') } : {}),
    ...(extra.remediation ? { remediation: PCB_PLACE_COMPONENT_REMEDIATION } : {}),
  };
}

function placementPlan(input: PlaceInput, component: PlaceComponentRef): NativePlan {
  const ref =
    component.kind === 'footprint'
      ? { libraryType: '4', libraryUuid: component.libraryUuid, uuid: component.uuid }
      : { libraryUuid: component.libraryUuid, uuid: component.uuid };
  return {
    path: 'PCB_PrimitiveComponent.create',
    args: [ref, input.layer, input.x, input.y, input.rotation],
  };
}

function placeNotAttempted(mode: NativeWriteMode, err: unknown, plan?: NativePlan): PlaceOutput {
  const unavailable = isNativeUnavailable(err);
  return placeResult(mode, 'not_attempted', {
    errors: [`${unavailable ? 'NATIVE_API_UNAVAILABLE: ' : ''}${errorText(err)}`],
    plan,
    notAvailable: unavailable,
    remediation: unavailable,
  });
}

async function preflightLibraryItem(
  ctx: ToolContext,
  component: PlaceComponentRef,
  guard: NativeCallOptions,
): Promise<LibraryItem> {
  const path = component.kind === 'footprint' ? 'LIB_Footprint.get' : 'LIB_Device.get';
  const found = await callNative(ctx, path, [component.uuid, component.libraryUuid], guard);
  if (!isRecord(found) || found.uuid !== component.uuid) {
    throw new Error(
      `LIBRARY_ITEM_NOT_FOUND: ${path} returned no ${component.kind} ${component.uuid} in library ${component.libraryUuid}.`,
    );
  }
  // The owner must be the requested library too: a matching item uuid from another library
  // is a different item, and the result never copies the requested owner over the reply.
  if (found.libraryUuid !== component.libraryUuid) {
    throw new Error(
      `LIBRARY_ITEM_MISMATCH: ${path} returned ${component.kind} ${component.uuid} owned by library ${JSON.stringify(found.libraryUuid ?? null)}, not the requested ${component.libraryUuid}. No write attempted.`,
    );
  }
  return {
    kind: component.kind,
    uuid: found.uuid,
    libraryUuid: found.libraryUuid,
    ...(typeof found.name === 'string' ? { name: found.name } : {}),
  };
}

async function listPlacedComponents(
  ctx: ToolContext,
  projectId: string,
  pinned: PinnedTargetDocument,
): Promise<PlacedComponent[]> {
  const result = await ctx.bridge.call<Record<string, unknown>, unknown>(
    'pcb.listComponents',
    withPinnedTarget({ projectId }, pinned),
  );
  const parsed = z
    .array(placedComponentSchema)
    .safeParse(isRecord(result) ? result.items : undefined);
  if (!parsed.success) throw new Error('pcb.listComponents returned an unexpected shape.');
  // The unpaged list must cover the reported total; a short page is not a complete inventory.
  if (!isRecord(result) || result.total !== parsed.data.length) {
    throw new Error('pcb.listComponents returned an incomplete inventory; unreadable.');
  }
  // A blank or repeated identity makes the inventory unreadable rather than shorter.
  if (!validIdInventory(parsed.data.map((component) => component.primitiveId))) {
    throw new Error('pcb.listComponents returned a blank or duplicated primitiveId; unreadable.');
  }
  return parsed.data;
}

function closeTo(actual: unknown, expected: number): boolean {
  return typeof actual === 'number' && Math.abs(actual - expected) <= MIL_TOLERANCE;
}

/** Read-back tolerance for component rotation (degrees). */
const ROTATION_TOLERANCE_DEG = 0.01;

/** Angle in [0, 360). */
export function normalizeDegrees(angle: number): number {
  return ((angle % 360) + 360) % 360;
}

/** Shortest angular distance check, so 360/-270/450 match 0/90/90. Missing rotation never matches. */
export function rotationMatches(actual: unknown, expected: number): boolean {
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
  const delta = Math.abs(normalizeDegrees(actual) - normalizeDegrees(expected));
  return Math.min(delta, 360 - delta) <= ROTATION_TOLERANCE_DEG;
}

/** A footprint placement must read back the requested library footprint reference. */
function footprintReferenceMatches(component: PlacedComponent, input: PlaceInput): boolean {
  const ref = input.component;
  if (ref?.kind !== 'footprint') return true;
  return component.footprintUuid === ref.uuid && component.footprintLibraryUuid === ref.libraryUuid;
}

/**
 * A device placement's read-back device reference (pcb.listComponents deviceUuid /
 * deviceLibraryUuid from getState_Component). 'unreported' when an older extension omits it
 * or a value is not a string: never proof either way, so the placement stays unverified.
 */
type DeviceIdentity = 'not_applicable' | 'match' | 'mismatch' | 'unreported';

function deviceIdentity(component: PlacedComponent, input: PlaceInput): DeviceIdentity {
  const ref = input.component;
  if (ref === undefined || ref.kind === 'footprint') return 'not_applicable';
  const { deviceUuid, deviceLibraryUuid } = component;
  if (typeof deviceUuid !== 'string' || typeof deviceLibraryUuid !== 'string') return 'unreported';
  if (deviceUuid === '' || deviceLibraryUuid === '') return 'unreported';
  return deviceUuid === ref.uuid && deviceLibraryUuid === ref.libraryUuid ? 'match' : 'mismatch';
}

const DEVICE_IDENTITY_UNREPORTED =
  'DEVICE_IDENTITY_UNVERIFIED: pcb.listComponents did not report the placed device reference ' +
  '(update the EasyEDA extension), so the device UUID could not be checked.';

function placementMatches(component: PlacedComponent, input: PlaceInput): boolean {
  return (
    footprintReferenceMatches(component, input) &&
    deviceIdentity(component, input) !== 'mismatch' &&
    closeTo(component.x, input.x) &&
    closeTo(component.y, input.y) &&
    component.layer === input.layer &&
    rotationMatches(component.rotation, input.rotation)
  );
}

/** How the native create call ended. */
type CreateStatus = 'acknowledged' | 'no_result' | 'timeout' | 'threw';

interface PlacementContext {
  input: PlaceInput;
  plan: NativePlan;
  libraryItem: LibraryItem;
  status: CreateStatus;
  returnedId?: string;
  errors: string[];
  /** Complete pre-write identity set, when known. */
  before?: ReadonlySet<string>;
}

function outcomeForSingleMatch(
  pc: PlacementContext,
  added: PlacedComponent,
  removed: string[],
): PlaceOutput {
  const extra = { plan: pc.plan, libraryItem: pc.libraryItem, primitiveId: added.primitiveId };
  const readBack = { added: [added], removed };
  const unreported = deviceIdentity(added, pc.input) === 'unreported';
  if (pc.status === 'acknowledged') {
    // A pre-write component that vanished means the post-state is not "pre + one new".
    const errors = [
      ...(removed.length === 0
        ? []
        : [`Pre-write component(s) disappeared: ${removed.join(', ')}.`]),
      ...(unreported ? [DEVICE_IDENTITY_UNREPORTED] : []),
    ];
    // An older extension that omits the device reference: applied (geometry matched) but
    // not verified, so success reflects the write and verified stays false.
    return placeResult('apply', 'applied', {
      ...extra,
      success: removed.length === 0,
      verified: removed.length === 0 && !unreported,
      readBack,
      errors,
    });
  }
  if (pc.status === 'timeout') {
    // A timed-out create may still complete later: the matching part is evidence, never
    // proof that this call applied (or finished). The candidate stays in the read-back.
    return placeResult('apply', 'unknown', {
      plan: pc.plan,
      libraryItem: pc.libraryItem,
      readBack: { ...readBack, candidatePrimitiveId: added.primitiveId },
      remediation: true,
      errors: [
        ...pc.errors,
        `CANDIDATE_UNCONFIRMED: a matching component (${added.primitiveId}) appeared after the timed-out create; it is not attributed to this call.`,
      ],
    });
  }
  return placeResult('apply', 'applied_unacknowledged', {
    ...extra,
    readBack,
    remediation: true,
    errors: [
      ...pc.errors,
      'A matching component appeared but the native create was not acknowledged; inspect it before further edits.',
    ],
  });
}

function placementErrors(pc: PlacementContext, added: PlacedComponent[], removed: string[]) {
  const errors = [...pc.errors];
  if (pc.returnedId !== undefined && pc.before?.has(pc.returnedId)) {
    errors.push(
      `CREATE_NOT_FRESH: native create returned ${pc.returnedId}, listed before the write.`,
    );
  }
  errors.push(
    added.length === 0
      ? 'No new PCB component was found by read-back.'
      : `Read-back found ${added.length} new component(s) without a unique match.`,
  );
  if (removed.length > 0) errors.push(`Pre-write component(s) disappeared: ${removed.join(', ')}.`);
  return errors;
}

/**
 * Classify the single post-create read-back from the complete additions and removals. Pure;
 * never retries. not_applied needs the post-inventory to equal the pre-inventory exactly.
 */
export function classifyPlacement(
  pc: PlacementContext,
  added: PlacedComponent[],
  removed: string[] = [],
): PlaceOutput {
  const matching = added.filter((component) => placementMatches(component, pc.input));
  const single = added.length === 1 && matching.length === 1 ? matching[0] : undefined;
  if (single && (pc.returnedId === undefined || pc.returnedId === single.primitiveId)) {
    return outcomeForSingleMatch(pc, single, removed);
  }
  const unchanged = added.length === 0 && removed.length === 0;
  const nothingNew = unchanged && (pc.status === 'no_result' || pc.status === 'threw');
  return placeResult('apply', nothingNew ? 'not_applied' : 'unknown', {
    plan: pc.plan,
    libraryItem: pc.libraryItem,
    readBack: { readable: true, added, removed },
    errors: placementErrors(pc, added, removed),
    remediation: true,
    ...(pc.returnedId !== undefined ? { primitiveId: pc.returnedId } : {}),
  });
}

async function readBackPlacement(
  pc: PlacementContext,
  ctx: ToolContext,
  scope: { projectId: string; pinned: PinnedTargetDocument },
  before: Set<string>,
) {
  try {
    const after = await listPlacedComponents(ctx, scope.projectId, scope.pinned);
    const afterIds = new Set(after.map((component) => component.primitiveId));
    return classifyPlacement(
      { ...pc, before },
      after.filter((component) => !before.has(component.primitiveId)),
      [...before].filter((id) => !afterIds.has(id)),
    );
  } catch (err) {
    return placeResult('apply', 'unknown', {
      plan: pc.plan,
      libraryItem: pc.libraryItem,
      readBack: { readable: false, beforeCount: before.size },
      remediation: true,
      errors: [...pc.errors, `Read-back failed: ${errorText(err)}`],
    });
  }
}

function createErrorStatus(err: unknown): { status: CreateStatus; message: string } {
  if (isBridgeTimeout(err)) {
    return {
      status: 'timeout',
      message:
        `PCB_PrimitiveComponent.create did not resolve within ${COMPONENT_CREATE_TIMEOUT_MS} ms ` +
        `(${errorText(err)}). It has hung on earlier runtimes; the outcome is unknown and must not be retried blindly.`,
    };
  }
  return { status: 'threw', message: errorText(err) };
}

/** What the apply path holds before the create: the pin, the item and the baseline. */
interface PlacementScope {
  pinned: PinnedTargetDocument;
  projectId: string;
  libraryItem: LibraryItem;
  before: Set<string>;
}

/**
 * Pin the PCB FIRST and keep that pin: the library resolution, the project read, the
 * baseline, the create and the read-back all run against the PCB focused at invocation (or
 * expectedPcbUuid), so a focus change during the asynchronous library lookup is refused by
 * the extension guard instead of retargeting the placement.
 */
async function preparePlacement(
  ctx: ToolContext,
  component: PlaceComponentRef,
  guard: NativeCallOptions,
): Promise<PlacementScope> {
  const pinned = await pinTargetDocument(ctx, guard, 'pcb');
  // Library reads never carry the pinned PCB uuid; the next pinned read re-checks focus.
  const libraryItem = await preflightLibraryItem(ctx, component, guard);
  const projectId = await currentPcbProjectId(ctx, pinnedNativeOptions(pinned, guard));
  const listed = await listPlacedComponents(ctx, projectId, pinned);
  const before = new Set(listed.map((placed) => placed.primitiveId));
  return { pinned, projectId, libraryItem, before };
}

async function createAndReadBack(
  ctx: ToolContext,
  input: PlaceInput,
  plan: NativePlan,
  scope: PlacementScope,
  guard: NativeCallOptions,
): Promise<PlaceOutput> {
  const { pinned, libraryItem, before } = scope;
  const pc: PlacementContext = { input, plan, libraryItem, status: 'acknowledged', errors: [] };
  try {
    const created = await callNative(
      ctx,
      plan.path,
      plan.args,
      pinnedNativeOptions(pinned, { ...guard, timeoutMs: COMPONENT_CREATE_TIMEOUT_MS }),
    );
    pc.returnedId = nativePrimitiveId(created);
    if (pc.returnedId === undefined) {
      pc.status = 'no_result';
      pc.errors.push(
        'PCB_PrimitiveComponent.create returned no primitive; undefined is never success.',
      );
    }
  } catch (err) {
    if (refusedBeforeWrite(err)) return placeNotAttempted('apply', err, plan);
    const failure = createErrorStatus(err);
    pc.status = failure.status;
    pc.errors.push(failure.message);
  }
  return readBackPlacement(pc, ctx, { projectId: scope.projectId, pinned }, before);
}

/** Unknown, or a matching part that appeared without an acknowledged create. */
function placementAmbiguous(out: PlaceOutput): boolean {
  return out.writeOutcome === 'unknown' || out.writeOutcome === 'applied_unacknowledged';
}

async function applyPlacement(
  ctx: ToolContext,
  input: PlaceInput,
  plan: NativePlan,
  component: PlaceComponentRef,
  guard: NativeCallOptions,
): Promise<PlaceOutput> {
  let scope: PlacementScope;
  try {
    scope = await preparePlacement(ctx, component, guard);
  } catch (err) {
    return placeNotAttempted('apply', err, plan);
  }
  const admission = admitPcbWrite(scope.pinned.uuid);
  if ('refusal' in admission) {
    return placeResult('apply', 'not_attempted', {
      errors: [admission.refusal],
      plan,
      libraryItem: scope.libraryItem,
    });
  }
  const out = await runAdmittedPcbWrite(admission, plan.path, placementAmbiguous, () =>
    createAndReadBack(ctx, input, plan, scope, guard),
  );
  return { ...out, ...(out.errors.length > 0 ? { error: out.errors.join(' ') } : {}) };
}

function placementPrecheck(
  body: Record<string, unknown>,
): { input: PlaceInput; component: PlaceComponentRef } | PlaceOutput {
  const parsed = pcbPlaceComponentInputSchema.safeParse(body);
  if (!parsed.success) {
    return placeResult(requestedMode(body), 'not_attempted', {
      errors: [issuesText(parsed.error)],
    });
  }
  const input = parsed.data;
  if (input.footprint !== undefined || input.component === undefined) {
    return placeResult(input.mode, 'not_attempted', {
      notAvailable: true,
      remediation: true,
      errors: [
        'A footprint name string cannot be placed directly. Pass component with libraryUuid and the device or footprint uuid.',
      ],
    });
  }
  if (input.mode === 'apply' && input.confirmWrite !== true) {
    return placeResult('apply', 'not_attempted', { errors: [CONFIRM_REQUIRED] });
  }
  return { input, component: input.component };
}

export async function handlePcbPlaceComponent(
  ctx: ToolContext,
  raw: unknown,
): Promise<PlaceOutput> {
  const { body, guard } = splitControls(raw);
  const checked = placementPrecheck(body);
  if ('writeOutcome' in checked) return checked;
  const { input, component } = checked;
  const plan = placementPlan(input, component);
  if (input.mode === 'apply') return applyPlacement(ctx, input, plan, component, guard);
  let libraryItem: LibraryItem;
  try {
    libraryItem = await preflightLibraryItem(ctx, component, guard);
  } catch (err) {
    return placeNotAttempted(input.mode, err, plan);
  }
  return placeResult('preview', 'not_attempted', { plan, libraryItem, success: true });
}

// ── Registration ───────────────────────────────────────────────────────────

const primitiveCreateMetadata = {
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  risk: 'medium',
  confirmWrite: true,
  confirmationPolicy: 'apply-mode',
  sideEffect: 'design-mutation',
  group: 'pcb-write',
  version: '1.0.0',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  outputSchema: pcbPrimitiveCreateOutputSchema,
} satisfies Partial<ToolDefinition>;

/** PCB primitive creation tools (arc, dimension). Component placement lives in L1_pcb_write.ts. */
export function registerPcbPrimitiveTools(registry: Pick<ToolRegistry, 'register'>): void {
  registry.register({
    ...primitiveCreateMetadata,
    name: 'easyeda_pcb_add_arc',
    title: 'Add PCB arc line',
    description:
      'Preview or add a two-point arc line on a PCB layer with the beta native arc create API. ' +
      'Coordinates and width are native mil; arcAngle is nonzero and below 360 degrees in magnitude. Apply requires confirmWrite ' +
      'and verifies the created arc by native read-back.',
    inputSchema: pcbAddArcInputSchema,
    handler: handlePcbAddArc,
  });
  registry.register({
    ...primitiveCreateMetadata,
    name: 'easyeda_pcb_add_dimension',
    title: 'Add PCB dimension annotation',
    description:
      'Preview or add a length, radius or protractor dimension on a silkscreen, document, ' +
      'mechanical or custom layer. Coordinates are native mil. Apply requires confirmWrite and ' +
      'verifies type, coordinates and options by native read-back.',
    inputSchema: pcbAddDimensionInputSchema,
    handler: handlePcbAddDimension,
  });
}
