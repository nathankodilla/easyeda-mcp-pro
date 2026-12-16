import { z } from 'zod';
import {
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
  type NativeCallOptions,
  type NativeWriteMode,
  type WriteOutcome,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
} from './native-call-target.js';
import { type ToolRegistry } from './registry.js';
import { writeModeSchema } from './transaction.js';
import type { ToolContext } from './types.js';

const CREATE_TIMEOUT_MS = 30_000;
const LIST_DEPTH = 4;

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** JSON serialization turns a trailing `undefined` into `null`; drop trailing omitted args. */
function nativeArgs(...args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const writeControls = {
  mode: nativeWriteModeSchema
    .default('preview')
    .describe('preview makes no bridge call; apply writes and requires confirmWrite=true.'),
  confirmWrite: z.boolean().optional().describe('Must be true for mode=apply.'),
  writeMode: writeModeSchema.optional(),
};

// ---------------------------------------------------------------------------
// easyeda_project_create_document
// ---------------------------------------------------------------------------

const KINDS = ['schematic', 'schematic_page', 'pcb', 'board'] as const;
type Kind = (typeof KINDS)[number];

/** Which optional parameters each kind accepts; schematic_page also requires schematicUuid. */
const ACCEPTED: Record<Kind, readonly string[]> = {
  schematic: ['boardName'],
  schematic_page: ['schematicUuid'],
  pcb: ['boardName'],
  board: ['schematicUuid', 'pcbUuid'],
};

const createInput = z
  .object({
    kind: z.enum(KINDS).describe('Document kind to create in the open project.'),
    boardName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Existing board that will own a new schematic or PCB. Omit for a free document.'),
    schematicUuid: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Schematic entity UUID (not a page UUID): parent of a new page or board link.'),
    pcbUuid: z.string().trim().min(1).optional().describe('Existing PCB UUID to link to a board.'),
    ...writeControls,
  })
  .superRefine((value, ctx) => {
    const record: Rec = value;
    for (const field of ['boardName', 'schematicUuid', 'pcbUuid']) {
      if (record[field] !== undefined && !ACCEPTED[value.kind].includes(field)) {
        ctx.addIssue({ code: 'custom', path: [field], message: `Not used by kind ${value.kind}.` });
      }
    }
    // createBoard(schematicUuid?, pcbUuid?) has no documented way to skip the first positional
    // argument; a JSON null is not a documented "omit", so a PCB-only link is refused.
    if (
      value.kind === 'board' &&
      value.pcbUuid !== undefined &&
      value.schematicUuid === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['schematicUuid'],
        message: 'board with pcbUuid also requires schematicUuid (createBoard cannot skip it).',
      });
    }
    if (value.kind === 'schematic_page' && value.schematicUuid === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['schematicUuid'],
        message: 'schematic_page requires schematicUuid.',
      });
    }
  });

type CreateInput = z.infer<typeof createInput>;

const createOutput = z.object({
  success: z.boolean(),
  status: z.enum(['preview', 'applied', 'unverified', 'rejected', 'not_applied', 'unknown']),
  ...nativeWriteEnvelopeShape,
  kind: z.enum(KINDS),
  projectUuid: z.string().optional().describe('Current project UUID, for traceability.'),
  errorCode: z.string().optional(),
  created: z.object({ id: z.string().optional(), name: z.string().optional() }).optional(),
  hint: z.string().optional(),
});
type CreateOutput = z.infer<typeof createOutput>;

interface KindSpec {
  listPath: string;
  /** Identifier native create returns and the listing exposes. */
  idOf: (item: Rec) => string | undefined;
  create: (input: CreateInput) => { path: string; args: unknown[] };
  /** Read-back ownership mismatches for the created item. */
  mismatches: (input: CreateInput, item: Rec) => string[];
}

const KIND_SPECS: Record<Kind, KindSpec> = {
  schematic: {
    listPath: 'DMT_Schematic.getAllSchematicsInfo',
    idOf: (item) => str(item.uuid),
    create: (input) => ({
      path: 'DMT_Schematic.createSchematic',
      args: nativeArgs(input.boardName),
    }),
    mismatches: (input, item) =>
      input.boardName !== undefined && item.parentBoardName !== input.boardName
        ? [`parentBoardName is ${String(item.parentBoardName)}, expected ${input.boardName}`]
        : [],
  },
  schematic_page: {
    listPath: 'DMT_Schematic.getAllSchematicPagesInfo',
    idOf: (item) => str(item.uuid),
    create: (input) => ({ path: 'DMT_Schematic.createSchematicPage', args: [input.schematicUuid] }),
    mismatches: (input, item) =>
      item.parentSchematicUuid !== input.schematicUuid
        ? [`page parentSchematicUuid is ${String(item.parentSchematicUuid)}`]
        : [],
  },
  pcb: {
    listPath: 'DMT_Pcb.getAllPcbsInfo',
    idOf: (item) => str(item.uuid),
    create: (input) => ({ path: 'DMT_Pcb.createPcb', args: nativeArgs(input.boardName) }),
    mismatches: (input, item) =>
      input.boardName !== undefined && item.parentBoardName !== input.boardName
        ? [`parentBoardName is ${String(item.parentBoardName)}, expected ${input.boardName}`]
        : [],
  },
  board: {
    listPath: 'DMT_Board.getAllBoardsInfo',
    idOf: (item) => str(item.name),
    create: (input) => ({
      path: 'DMT_Board.createBoard',
      args: nativeArgs(input.schematicUuid, input.pcbUuid),
    }),
    mismatches: (input, item) => {
      const linked = (key: 'schematic' | 'pcb', want?: string): string[] => {
        const child = item[key];
        const got = isRec(child) ? child.uuid : undefined;
        return want !== undefined && got !== want ? [`board ${key} is ${String(got)}`] : [];
      };
      return [...linked('schematic', input.schematicUuid), ...linked('pcb', input.pcbUuid)];
    },
  },
};

/** Preflight checks (path, args, label) for referenced documents that must exist. */
function referencePreflights(input: CreateInput): Array<[string, unknown[], string]> {
  const checks: Array<[string, unknown[], string]> = [];
  if (input.kind !== 'board' && input.boardName !== undefined) {
    checks.push(['DMT_Board.getBoardInfo', [input.boardName], `board ${input.boardName}`]);
  }
  if (input.schematicUuid !== undefined) {
    checks.push(['DMT_Schematic.getSchematicInfo', [input.schematicUuid], 'schematic']);
  }
  if (input.pcbUuid !== undefined) {
    checks.push(['DMT_Pcb.getPcbInfo', [input.pcbUuid], 'PCB']);
  }
  return checks;
}

async function listItems(ctx: ToolContext, kind: Kind): Promise<Rec[]> {
  const value = await callNative(ctx, KIND_SPECS[kind].listPath, [], { maxDepth: LIST_DEPTH });
  const path = KIND_SPECS[kind].listPath;
  if (!Array.isArray(value)) throw new Error(`${path} returned no list.`);
  // Every row must carry its identity: a malformed or duplicated row makes the listing
  // unreadable rather than silently shorter (an unreadable inventory is never absence).
  const ids = value.map((row) => (isRec(row) ? KIND_SPECS[kind].idOf(row) : undefined));
  if (ids.some((id) => id === undefined) || new Set(ids).size !== ids.length)
    throw new Error(`${path} returned a malformed or duplicated row; the listing is unreadable.`);
  return [...(value as Rec[])];
}

function idsOf(kind: Kind, items: Rec[]): string[] {
  return items.map(KIND_SPECS[kind].idOf).filter((id): id is string => id !== undefined);
}

function createResult(
  input: CreateInput,
  fields: {
    success: boolean;
    status: CreateOutput['status'];
    writeOutcome: WriteOutcome;
    verified?: boolean;
    errorCode?: string;
    errors?: string[];
    created?: CreateOutput['created'];
    readBack?: unknown;
    hint?: string;
  },
): CreateOutput {
  const { success, status, errorCode, created, hint, ...envelope } = fields;
  return {
    success,
    status,
    kind: input.kind,
    ...nativeWriteEnvelope({ mode: input.mode, ...envelope }),
    ...(errorCode ? { errorCode } : {}),
    ...(created ? { created } : {}),
    ...(hint ? { hint } : {}),
  };
}

function preflightFailure(input: CreateInput, error: unknown, notFound?: string): CreateOutput {
  const unavailable = isNativeUnavailable(error);
  const errorCode = unavailable
    ? 'NATIVE_API_UNAVAILABLE'
    : notFound !== undefined
      ? 'REFERENCE_NOT_FOUND'
      : 'PREFLIGHT_FAILED';
  return createResult(input, {
    success: false,
    status: 'rejected',
    writeOutcome: 'not_attempted',
    errorCode,
    errors: [
      notFound !== undefined && !unavailable ? `${notFound} was not found.` : message(error),
    ],
  });
}

async function runPreflight(ctx: ToolContext, input: CreateInput): Promise<CreateOutput | Rec[]> {
  let before: Rec[];
  try {
    before = await listItems(ctx, input.kind);
  } catch (error) {
    return preflightFailure(input, error);
  }
  for (const [path, args, label] of referencePreflights(input)) {
    try {
      const found = await callNative(ctx, path, args, { maxDepth: 2 });
      if (!isRec(found)) return preflightFailure(input, new Error('missing'), label);
    } catch (error) {
      return preflightFailure(input, error);
    }
  }
  return before;
}

interface Attempt {
  returned?: string;
  error?: unknown;
}

async function attemptCreate(ctx: ToolContext, input: CreateInput): Promise<Attempt> {
  const { path, args } = KIND_SPECS[input.kind].create(input);
  try {
    const value = await callNative(ctx, path, args, { timeoutMs: CREATE_TIMEOUT_MS });
    return { returned: str(value) };
  } catch (error) {
    return { error };
  }
}

async function settleAndList(ctx: ToolContext, kind: Kind): Promise<Rec[] | undefined> {
  // The project tree refreshes asynchronously; waitForReady is best effort.
  await callNative(ctx, 'DMT_Project.waitForReady', [], { timeoutMs: CREATE_TIMEOUT_MS }).catch(
    () => undefined,
  );
  return listItems(ctx, kind).catch(() => undefined);
}

function unsentOutcome(error: unknown): boolean {
  return isNativeUnavailable(error) || isBridgeNotSent(error);
}

interface ReadBack {
  before: number;
  after: number | null;
  newIds: string[];
}

function failedAttempt(input: CreateInput, attempt: Attempt, readBack: ReadBack): CreateOutput {
  const error = attempt.error;
  if (error !== undefined && unsentOutcome(error)) {
    return createResult(input, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: isNativeUnavailable(error) ? 'NATIVE_API_UNAVAILABLE' : 'BRIDGE_NOT_SENT',
      errors: [message(error)],
    });
  }
  return createResult(input, {
    success: false,
    status: 'unknown',
    writeOutcome: 'unknown',
    errorCode:
      error !== undefined && isBridgeTimeout(error) ? 'BRIDGE_TIMEOUT' : 'CREATE_OUTCOME_UNKNOWN',
    errors: [
      error !== undefined
        ? message(error)
        : readBack.newIds.length > 0
          ? 'Native create returned nothing but a new document appeared.'
          : 'Native create returned undefined and the single listing shows no new document; the project tree refreshes asynchronously, so the outcome is unknown.',
    ],
    readBack,
    hint: 'Re-list project documents before any retry; no automatic retry was made.',
  });
}

function confirmCreated(
  input: CreateInput,
  returned: string,
  after: Rec[] | undefined,
  readBack: ReadBack,
): CreateOutput {
  const spec = KIND_SPECS[input.kind];
  // Only an identity absent before the write and listed after it proves a new document.
  const fresh = readBack.newIds.includes(returned);
  const item = after?.find((candidate) => spec.idOf(candidate) === returned);
  const created = input.kind === 'board' ? { name: returned } : { id: returned };
  if (!item || !fresh) {
    return createResult(input, {
      success: false,
      status: 'unverified',
      writeOutcome: 'unknown',
      errorCode: item ? 'CREATE_NOT_FRESH' : 'READBACK_UNCONFIRMED',
      errors: [
        item
          ? `Native create returned ${returned}, which was listed before the write; no new document is proven.`
          : 'The created document was not found in the project listing.',
      ],
      created,
      readBack,
      hint: 'The project tree updates asynchronously; list documents again before any retry.',
    });
  }
  const problems = spec.mismatches(input, item);
  return createResult(input, {
    success: problems.length === 0,
    status: problems.length === 0 ? 'applied' : 'unverified',
    writeOutcome: 'applied',
    verified: problems.length === 0,
    errors: problems,
    created,
    readBack,
  });
}

function evaluate(
  input: CreateInput,
  attempt: Attempt,
  before: Rec[],
  after?: Rec[],
): CreateOutput {
  const known = new Set(idsOf(input.kind, before));
  const afterIds = after ? idsOf(input.kind, after) : undefined;
  const newIds = (afterIds ?? []).filter((id) => !known.has(id));
  const readBack = { before: known.size, after: afterIds?.length ?? null, newIds };
  if (attempt.error !== undefined) return failedAttempt(input, attempt, readBack);
  // Native undefined never proves failure: the tree refreshes asynchronously.
  if (attempt.returned === undefined) return failedAttempt(input, attempt, readBack);
  return confirmCreated(input, attempt.returned, after, readBack);
}

async function currentProjectUuid(ctx: ToolContext): Promise<string | undefined> {
  try {
    const info = await callNative(ctx, 'DMT_Project.getCurrentProjectInfo', [], { maxDepth: 2 });
    return isRec(info) ? str(info.uuid) : undefined;
  } catch {
    return undefined;
  }
}

async function createDocument(ctx: ToolContext, raw: unknown): Promise<CreateOutput> {
  const input = createInput.parse(raw);
  if (input.mode === 'preview') {
    return createResult(input, { success: true, status: 'preview', writeOutcome: 'not_attempted' });
  }
  const before = await runPreflight(ctx, input);
  if (!Array.isArray(before)) return before;
  const attempt = await attemptCreate(ctx, input);
  const skipReadBack = attempt.error !== undefined && unsentOutcome(attempt.error);
  const after = skipReadBack ? undefined : await settleAndList(ctx, input.kind);
  const projectUuid = await currentProjectUuid(ctx);
  return { ...evaluate(input, attempt, before, after), ...(projectUuid ? { projectUuid } : {}) };
}

// ---------------------------------------------------------------------------
// easyeda_schematic_add_bus
// ---------------------------------------------------------------------------

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });

const busInput = z
  .object({
    busName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (name) => !Array.from(name).some((c) => c.charCodeAt(0) < 32),
        'busName must not contain control characters',
      )
      .describe('Bus name, for example DATA[0..7].'),
    points: z
      .array(pointSchema)
      .min(2)
      .max(64)
      .describe('Connected polyline vertices; each segment must be horizontal or vertical.'),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe('Hex color such as #FF0000. Omit for the default.'),
    lineWidth: z.number().int().min(1).max(10).optional(),
    expectedSchematicPageUuid: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Expected focused schematic page UUID; the write is refused on any other page.'),
    ...writeControls,
  })
  .superRefine((value, ctx) => {
    value.points.slice(1).forEach((point, index) => {
      const prev = value.points[index];
      const horizontal = prev?.y === point.y && prev.x !== point.x;
      const vertical = prev?.x === point.x && prev.y !== point.y;
      if (!horizontal && !vertical) {
        ctx.addIssue({
          code: 'custom',
          path: ['points', index + 1],
          message: 'Each bus segment must be horizontal or vertical with non-zero length.',
        });
      }
    });
  });

type BusInput = z.infer<typeof busInput>;

const busOutput = z.object({
  success: z.boolean(),
  status: z.enum(['preview', 'applied', 'unverified', 'rejected', 'not_applied', 'unknown']),
  ...nativeWriteEnvelopeShape,
  errorCode: z.string().optional(),
  busName: z.string(),
  primitiveId: z.string().optional(),
  hint: z.string().optional(),
});
type BusOutput = z.infer<typeof busOutput>;

function busResult(
  input: BusInput,
  fields: {
    success: boolean;
    status: BusOutput['status'];
    writeOutcome: WriteOutcome;
    verified?: boolean;
    errorCode?: string;
    errors?: string[];
    primitiveId?: string;
    readBack?: unknown;
    hint?: string;
  },
): BusOutput {
  const { success, status, errorCode, primitiveId, hint, ...envelope } = fields;
  return {
    success,
    status,
    ...nativeWriteEnvelope({ mode: input.mode as NativeWriteMode, ...envelope }),
    busName: input.busName,
    ...(errorCode ? { errorCode } : {}),
    ...(primitiveId ? { primitiveId } : {}),
    ...(hint ? { hint } : {}),
  };
}

function busIds(value: unknown): Map<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = new Map<string, unknown>();
  for (const bus of value) {
    const id = nativePrimitiveId(bus);
    // A row without an identity, or a repeated one, makes the whole inventory unreadable.
    if (id === undefined || ids.has(id)) return undefined;
    ids.set(id, nativeState(bus)?.BusName);
  }
  return ids;
}

const flatten = (points: BusInput['points']): number[] => points.flatMap((p) => [p.x, p.y]);

async function listBuses(
  ctx: ToolContext,
  guard: NativeCallOptions,
): Promise<Map<string, unknown> | undefined> {
  return busIds(await callNative(ctx, 'SCH_PrimitiveBus.getAll', [], guard));
}

function busUnknown(input: BusInput, errorCode: string, text: string, readBack?: unknown) {
  return busResult(input, {
    success: false,
    status: 'unknown',
    writeOutcome: 'unknown',
    errorCode,
    errors: [text],
    readBack,
    hint: 'Read the schematic buses back before any retry; no automatic retry was made.',
  });
}

function sameBusIds(before: Map<string, unknown>, after: Map<string, unknown>): boolean {
  return (
    before.size === after.size &&
    [...before.entries()].every(([key, name]) => after.has(key) && after.get(key) === name)
  );
}

/** No primitive returned: not_applied only when the post-list equals the pre-list exactly. */
function busWithoutId(
  input: BusInput,
  before: Map<string, unknown>,
  after: Map<string, unknown>,
  readBack: unknown,
): BusOutput {
  if (!sameBusIds(before, after)) {
    return busUnknown(
      input,
      'CREATE_OUTCOME_UNKNOWN',
      'Native create returned no bus and the bus inventory changed.',
      readBack,
    );
  }
  return busResult(input, {
    success: false,
    status: 'not_applied',
    writeOutcome: 'not_applied',
    errorCode: 'NATIVE_CREATE_FAILED',
    errors: ['SCH_PrimitiveBus.create returned no primitive and the bus inventory is unchanged.'],
    readBack,
  });
}

function busVerdict(
  input: BusInput,
  created: unknown,
  before: Map<string, unknown>,
  after: Map<string, unknown> | undefined,
): BusOutput {
  const id = nativePrimitiveId(created);
  const fresh = after ? [...after.keys()].filter((key) => !before.has(key)) : [];
  const readBack = { before: before.size, after: after?.size ?? null, newIds: fresh };
  if (id === undefined) {
    // An unreadable post-list is never proof that nothing was created.
    return after === undefined
      ? busUnknown(
          input,
          'READBACK_FAILED',
          'SCH_PrimitiveBus.create returned no primitive and the buses could not be read back.',
          readBack,
        )
      : busWithoutId(input, before, after, readBack);
  }
  if (before.has(id)) {
    // A returned id that was already listed before the write is not attributable to this
    // call: native create may hand back an existing bus without creating anything.
    return busResult(input, {
      success: false,
      status: 'unverified',
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'CREATE_NOT_FRESH',
      primitiveId: id,
      readBack,
      errors: [`SCH_PrimitiveBus.create returned ${id}, which was listed before the write.`],
      hint: 'Read the schematic buses back before any retry; no automatic retry was made.',
    });
  }
  const confirmed = after?.has(id) === true && after.get(id) === input.busName;
  return busResult(input, {
    success: confirmed,
    status: confirmed ? 'applied' : 'unverified',
    writeOutcome: 'applied',
    verified: confirmed,
    primitiveId: id,
    readBack,
    errors: confirmed ? [] : ['Bus read-back did not match the created id and name.'],
  });
}

async function addBus(ctx: ToolContext, raw: unknown): Promise<BusOutput> {
  const input = busInput.parse(raw);
  if (input.mode === 'preview') {
    return busResult(input, { success: true, status: 'preview', writeOutcome: 'not_attempted' });
  }
  let guard: NativeCallOptions;
  let before: Map<string, unknown> | undefined;
  try {
    // Pin the schematic page once (input expectation, else the focused document must be a
    // page); the pre-read, the create and the read-back all carry the same page UUID.
    guard = pinnedNativeOptions(await pinTargetDocument(ctx, input, 'schematic'));
    before = await listBuses(ctx, guard);
  } catch (error) {
    return busResult(input, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: busPreflightCode(error),
      errors: [message(error)],
    });
  }
  if (before === undefined) {
    return busResult(input, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: 'PREFLIGHT_FAILED',
      errors: ['SCH_PrimitiveBus.getAll returned no list; the focused page could not be read.'],
    });
  }
  let created: unknown;
  try {
    created = await callNative(
      ctx,
      'SCH_PrimitiveBus.create',
      [input.busName, flatten(input.points), input.color, input.lineWidth],
      { ...guard, timeoutMs: CREATE_TIMEOUT_MS },
    );
  } catch (error) {
    return busFailure(ctx, input, before, guard, error);
  }
  return busVerdict(input, created, before, await listBuses(ctx, guard).catch(() => undefined));
}

function busPreflightCode(error: unknown): string {
  if (isTargetDocumentError(error)) return error.code;
  if (isTargetGuardRefusal(error)) return 'TARGET_DOCUMENT_MISMATCH';
  return isNativeUnavailable(error) ? 'NATIVE_API_UNAVAILABLE' : 'PREFLIGHT_FAILED';
}

function busRefusalCode(error: unknown): string {
  if (isNativeUnavailable(error)) return 'NATIVE_API_UNAVAILABLE';
  if (isTargetGuardRefusal(error)) return 'TARGET_DOCUMENT_MISMATCH';
  return 'BRIDGE_NOT_SENT';
}

async function busFailure(
  ctx: ToolContext,
  input: BusInput,
  before: Map<string, unknown>,
  guard: NativeCallOptions,
  error: unknown,
): Promise<BusOutput> {
  if (unsentOutcome(error) || isTargetGuardRefusal(error)) {
    return busResult(input, {
      success: false,
      status: 'rejected',
      writeOutcome: 'not_attempted',
      errorCode: busRefusalCode(error),
      errors: [message(error)],
    });
  }
  const after = await listBuses(ctx, guard).catch(() => undefined);
  const fresh = after ? [...after.keys()].filter((key) => !before.has(key)) : [];
  const text =
    after === undefined
      ? `${message(error)} The buses could not be read back, so absence is not proven.`
      : message(error);
  return busUnknown(
    input,
    isBridgeTimeout(error) ? 'BRIDGE_TIMEOUT' : 'CREATE_OUTCOME_UNKNOWN',
    text,
    { before: before.size, after: after?.size ?? null, newIds: fresh },
  );
}

/** Project document creation and schematic bus tools. */
export function registerDocumentCreateTools(registry: Pick<ToolRegistry, 'register'>): void {
  registry.register({
    name: 'easyeda_project_create_document',
    title: 'Create a schematic, page, PCB or board',
    description:
      'Preview or create a schematic, schematic page, PCB or board in the open project. Apply ' +
      'needs confirmWrite, checks referenced documents first, then lists project documents to ' +
      'confirm the new one. A timeout is reported as unknown and never retried.',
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
    inputSchema: createInput,
    outputSchema: createOutput,
    handler: createDocument,
  });

  registry.register({
    name: 'easyeda_schematic_add_bus',
    title: 'Add a schematic bus',
    description:
      'Preview or add a named bus polyline to the focused schematic page. Segments must be ' +
      'horizontal or vertical and coordinates pass through unconverted. Apply needs confirmWrite ' +
      'and reads the buses back to confirm the new id and name.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'medium',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'schematic',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: busInput,
    outputSchema: busOutput,
    handler: addBus,
  });
}
