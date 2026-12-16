import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import { newIds } from '../pcb-layout/auto-job-plan.js';
import {
  isBridgeTimeout,
  nativePrimitiveId,
  nativeState,
  type WriteOutcome,
} from './native-call.js';
import { type PinnedTargetDocument } from './native-call-target.js';
import {
  applyGate,
  buildOpOutput,
  confirmField,
  describeError,
  invalidResult,
  isPinned,
  modeField,
  nativeOpOutputSchema,
  pinOrRefuse,
  pinnedCall,
  refuseOp,
  refusedBeforeNative,
  type NativeOpOutput,
  type OpFrame,
} from './native-op-runner.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const CREATE_TIMEOUT_MS = 30_000;

const nullableText = z.string().trim().min(1).max(64).optional();

const connectorInput = z.object({
  mode: modeField,
  kind: z.enum(['off_page', 'short_circuit_flag', 'generic_port']),
  x: z.number().finite().describe('Schematic X (native units, passed through unconverted).'),
  y: z.number().finite().describe('Schematic Y (native units, passed through unconverted).'),
  rotation: z
    .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
    .optional()
    .describe('Rotation in degrees; native default when omitted.'),
  mirror: z.boolean().optional().describe('off_page / short_circuit_flag only.'),
  direction: z.enum(['IN', 'OUT', 'BI']).optional().describe('off_page: connector direction.'),
  net: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe('off_page: net name (same name on other pages connects).'),
  value: z.string().trim().min(1).max(256).optional().describe('generic_port: net name.'),
  width: z.number().positive().optional().describe('generic_port: width.'),
  height: z.number().positive().optional().describe('generic_port: height.'),
  ioType: z.enum(['unspecified', 'input', 'output', 'bidirectional']).optional(),
  harnessType: z.string().trim().max(64).optional(),
  strokeWidth: z.number().positive().optional(),
  strokeStyle: z.enum(['solid', 'dashed', 'dotted', 'dotdashed']).optional(),
  strokeColor: nullableText,
  fillColor: nullableText,
  fontColor: nullableText,
  fontFamily: nullableText,
  fontSize: z.number().positive().optional(),
  textAlign: z.enum(['left', 'center', 'right']).optional(),
  confirmWrite: confirmField,
});
type ConnectorInput = z.infer<typeof connectorInput>;

interface ConnectorSpec {
  /** Native class whose get / getAllPrimitiveId reads the created primitive back. */
  readClass: string;
  listArgs: unknown[];
  create: string;
  args: (input: ConnectorInput) => unknown[];
  validate: (input: ConnectorInput) => string[];
  /** Expected read-back state fields beyond X/Y: every supplied, contract-readable one. */
  expected: (input: ConnectorInput) => Record<string, unknown>;
}

function supplied(pairs: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  return Object.fromEntries(pairs.filter(([, value]) => value !== undefined));
}

/** ISCH_PrimitiveComponent getState_Rotation / getState_Mirror (d.ts 0.4.33). */
function placementExpected(input: ConnectorInput): Record<string, unknown> {
  return supplied([
    ['Rotation', input.rotation],
    ['Mirror', input.mirror],
  ]);
}

/** ISCH_PrimitiveGenericPort getState_* for each create() optional (d.ts 0.4.33). */
const GENERIC_PORT_STATE: Record<(typeof GENERIC_PORT_OPTIONALS)[number], string> = {
  width: 'Width',
  height: 'Height',
  ioType: 'IoType',
  harnessType: 'HarnessType',
  strokeWidth: 'StrokeWidth',
  strokeStyle: 'StrokeStyle',
  strokeColor: 'StrokeColor',
  fillColor: 'FillColor',
  fontColor: 'FontColor',
  fontFamily: 'FontFamily',
  fontSize: 'FontSize',
  textAlign: 'TextAlign',
};

function genericPortExpected(input: ConnectorInput): Record<string, unknown> {
  return supplied([
    ['Value', input.value],
    ['Rotation', input.rotation],
    ...GENERIC_PORT_OPTIONALS.map((key) => [GENERIC_PORT_STATE[key], input[key]] as const),
  ]);
}

function placementArgs(input: ConnectorInput): unknown[] {
  // An omitted middle argument would reach native as JSON null; send 0 when mirror is set.
  if (input.mirror !== undefined) return [input.rotation ?? 0, input.mirror];
  return input.rotation !== undefined ? [input.rotation] : [];
}

const GENERIC_PORT_OPTIONALS = [
  'width',
  'height',
  'ioType',
  'harnessType',
  'strokeWidth',
  'strokeStyle',
  'strokeColor',
  'fillColor',
  'fontColor',
  'fontFamily',
  'fontSize',
  'textAlign',
] as const;

/** SCH_PrimitiveGenericPort.create: null means "native default" for each optional. */
function genericPortArgs(input: ConnectorInput): unknown[] {
  const optionals = GENERIC_PORT_OPTIONALS.map((key) => input[key] ?? null);
  let end = optionals.length;
  while (end > 0 && optionals[end - 1] === null) end -= 1;
  const tail = optionals.slice(0, end);
  const rotation = input.rotation ?? (tail.length > 0 ? 0 : undefined);
  return [input.x, input.y, input.value, ...(rotation !== undefined ? [rotation] : []), ...tail];
}

function notFor(input: ConnectorInput, keys: readonly (keyof ConnectorInput)[]): string[] {
  const given = keys.filter((key) => input[key] !== undefined);
  return given.length > 0
    ? [`UNSUPPORTED_FIELDS: ${given.join(', ')} do not apply to ${input.kind}.`]
    : [];
}

const SPECS: Record<ConnectorInput['kind'], ConnectorSpec> = {
  off_page: {
    readClass: 'SCH_PrimitiveComponent',
    listArgs: ['offPageConnector', false],
    create: 'SCH_PrimitiveComponent.createOffPageConnector',
    args: (i) => [i.direction, i.net, i.x, i.y, ...placementArgs(i)],
    validate: (i) => [
      ...(i.direction === undefined ? ['DIRECTION_REQUIRED: off_page needs direction.'] : []),
      ...(i.net === undefined ? ['NET_REQUIRED: off_page needs net.'] : []),
      ...notFor(i, ['value', ...GENERIC_PORT_OPTIONALS]),
    ],
    expected: (i) => ({ ComponentType: 'offPageConnector', Net: i.net, ...placementExpected(i) }),
  },
  short_circuit_flag: {
    readClass: 'SCH_PrimitiveComponent',
    listArgs: ['short_symbol', false],
    create: 'SCH_PrimitiveComponent.createShortCircuitFlag',
    args: (i) => [i.x, i.y, ...placementArgs(i)],
    validate: (i) => notFor(i, ['direction', 'net', 'value', ...GENERIC_PORT_OPTIONALS]),
    expected: (i) => ({ ComponentType: 'short_symbol', ...placementExpected(i) }),
  },
  generic_port: {
    readClass: 'SCH_PrimitiveGenericPort',
    listArgs: [],
    create: 'SCH_PrimitiveGenericPort.create',
    args: genericPortArgs,
    validate: (i) => [
      ...(i.value === undefined ? ['VALUE_REQUIRED: generic_port needs value.'] : []),
      ...notFor(i, ['direction', 'net', 'mirror']),
    ],
    expected: genericPortExpected,
  },
};

async function listIds(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  spec: ConnectorSpec,
): Promise<string[]> {
  const path = `${spec.readClass}.getAllPrimitiveId`;
  const ids = await pinnedCall(ctx, pin, path, spec.listArgs);
  // A non-string or repeated id makes the whole inventory unreadable, never shorter.
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id !== ''))
    throw invalidResult(path);
  if (new Set(ids).size !== ids.length) throw invalidResult(path);
  return ids as string[];
}

const COORD_TOLERANCE = 1e-6;
const DIRECTION_UNREADABLE =
  'DIRECTION_UNVERIFIED: the off-page connector direction has no state getter in the native contract.';

function sameValue(key: string, got: unknown, want: unknown): boolean {
  if (typeof want === 'number') {
    if (typeof got !== 'number') return false;
    const delta = key === 'Rotation' ? (((got - want) % 360) + 360) % 360 : Math.abs(got - want);
    return delta <= COORD_TOLERANCE || (key === 'Rotation' && 360 - delta <= COORD_TOLERANCE);
  }
  if (key.endsWith('Color') && typeof got === 'string' && typeof want === 'string')
    return got.toLowerCase() === want.toLowerCase();
  return got === want;
}

interface StateCheck {
  /** Read value differs from the request. */
  problems: string[];
  /** Requested field not reported by the read-back (cannot be verified). */
  missing: string[];
}

function stateMismatches(
  state: Record<string, unknown> | undefined,
  input: ConnectorInput,
  spec: ConnectorSpec,
): StateCheck {
  if (!state) return { problems: ['created primitive could not be read back.'], missing: [] };
  const problems: string[] = [];
  const missing: string[] = [];
  const expected = { X: input.x, Y: input.y, ...spec.expected(input) };
  for (const [key, want] of Object.entries(expected)) {
    const got = state[key];
    if (got === undefined || got === null) missing.push(key);
    else if (!sameValue(key, got, want))
      problems.push(`${key} is ${String(got)}, expected ${String(want)}.`);
  }
  return { problems, missing };
}

interface CreateRun {
  result?: unknown;
  error?: unknown;
}

async function readCreated(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  spec: ConnectorSpec,
  id: string,
): Promise<{ state?: Record<string, unknown>; error?: string; timedOut?: boolean }> {
  try {
    return { state: nativeState(await pinnedCall(ctx, pin, `${spec.readClass}.get`, [id])) };
  } catch (error) {
    return {
      error: describeError(error, `${spec.readClass}.get`),
      timedOut: isBridgeTimeout(error),
    };
  }
}

/** The read-back must report exactly the requested PrimitiveId before any field counts. */
function readBackIdentity(
  state: Record<string, unknown> | undefined,
  id: string,
  spec: ConnectorSpec,
): string | undefined {
  if (!state) return undefined; // handled as an unreadable primitive by stateMismatches
  const readId = state.PrimitiveId;
  if (readId === id) return undefined;
  return readId === undefined || readId === null || readId === ''
    ? `READ_BACK_IDENTITY_MISSING: ${spec.readClass}.get(${id}) reported no PrimitiveId; the read-back is inconclusive.`
    : `READ_BACK_IDENTITY_MISMATCH: ${spec.readClass}.get(${id}) returned primitive ${JSON.stringify(readId)}; the read-back is inconclusive.`;
}

async function verifyCreated(
  ctx: ToolContext,
  frame: OpFrame,
  input: ConnectorInput,
  pin: PinnedTargetDocument,
  id: string,
): Promise<NativeOpOutput> {
  const spec = SPECS[input.kind];
  const read = await readCreated(ctx, pin, spec, id);
  if (read.error) {
    // A timed-out read-back stays typed: the created primitive's state is unknown.
    return buildOpOutput(frame, [], {
      writeOutcome: read.timedOut ? 'unknown' : 'applied',
      verified: false,
      readBack: { primitiveId: id },
      errors: [`READ_BACK_FAILED: ${read.error} Native returned primitive ${id}.`],
    });
  }
  const identity = readBackIdentity(read.state, id, spec);
  if (identity) {
    // A missing or different PrimitiveId proves nothing about the created primitive.
    return buildOpOutput(frame, [], {
      writeOutcome: 'unknown',
      verified: false,
      readBack: { primitiveId: id, state: read.state ?? null },
      errors: [identity],
    });
  }
  const { problems, missing } = stateMismatches(read.state, input, spec);
  // A mismatch leaves the outcome unknown; an unreadable requested field leaves the
  // created primitive unverified. Either one prevents verified:true.
  return buildOpOutput(
    frame,
    [],
    {
      writeOutcome: problems.length === 0 ? 'applied' : 'unknown',
      verified: problems.length === 0 && missing.length === 0,
      readBack: { primitiveId: id, state: read.state ?? null },
      errors: [
        ...problems.map((p) => `READ_BACK_MISMATCH: ${p}`),
        ...missing.map((key) => `READ_BACK_FIELD_MISSING: requested ${key} was not reported.`),
      ],
    },
    input.kind === 'off_page' ? [DIRECTION_UNREADABLE] : [],
  );
}

/** No id from native (or a throw): one id-list read decides not_applied vs unknown. */
async function unresolvedCreate(
  ctx: ToolContext,
  frame: OpFrame,
  spec: ConnectorSpec,
  pin: PinnedTargetDocument,
  before: string[],
  run: CreateRun,
): Promise<NativeOpOutput> {
  const errors = [
    run.error !== undefined
      ? describeError(run.error, spec.create)
      : `NATIVE_REJECTED: ${spec.create} returned ${JSON.stringify(run.result) ?? 'undefined'}.`,
  ];
  if (run.error !== undefined && refusedBeforeNative(run.error)) {
    return buildOpOutput(frame, [], { writeOutcome: 'not_attempted', errors });
  }
  let after: string[] | undefined;
  try {
    after = await listIds(ctx, pin, spec);
  } catch (error) {
    errors.push(describeError(error, 'read-back'));
  }
  const added = after ? newIds(before, after) : [];
  const unchanged = after !== undefined && added.length === 0 && after.length === before.length;
  const writeOutcome: WriteOutcome =
    run.error === undefined && unchanged ? 'not_applied' : 'unknown';
  return buildOpOutput(frame, [], {
    writeOutcome,
    readBack: {
      beforeCount: before.length,
      ...(after ? { afterCount: after.length, newIds: added } : {}),
    },
    errors,
  });
}

async function applyCreate(
  ctx: ToolContext,
  frame: OpFrame,
  input: ConnectorInput,
  pin: PinnedTargetDocument,
  before: string[],
): Promise<NativeOpOutput> {
  const spec = SPECS[input.kind];
  const run: CreateRun = {};
  try {
    run.result = await pinnedCall(ctx, pin, spec.create, spec.args(input), {
      timeoutMs: CREATE_TIMEOUT_MS,
    });
  } catch (error) {
    run.error = error;
  }
  const id = run.error === undefined ? nativePrimitiveId(run.result) : undefined;
  if (id === undefined) return unresolvedCreate(ctx, frame, spec, pin, before, run);
  return before.includes(id)
    ? staleCreate(frame, spec, id, before)
    : verifyCreated(ctx, frame, input, pin, id);
}

/** A returned id already listed before the write is not attributable to this call. */
function staleCreate(
  frame: OpFrame,
  spec: ConnectorSpec,
  id: string,
  before: string[],
): NativeOpOutput {
  return buildOpOutput(frame, [], {
    writeOutcome: 'unknown',
    verified: false,
    readBack: { primitiveId: id, beforeCount: before.length },
    errors: [
      `CREATE_NOT_FRESH: ${spec.create} returned ${id}, which was listed before the write; no new primitive is proven.`,
    ],
  });
}

async function runConnector(
  ctx: ToolContext,
  input: ConnectorInput,
  raw: unknown,
): Promise<NativeOpOutput> {
  const spec = SPECS[input.kind];
  const frame: OpFrame = {
    action: input.kind,
    mode: input.mode,
    plan: [{ path: spec.create, args: spec.args(input) }],
  };
  const problems = [...spec.validate(input), ...applyGate(input.mode, input.confirmWrite)];
  if (problems.length > 0) return refuseOp(frame, problems);
  const pinned = await pinOrRefuse(ctx, raw, 'schematic', frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  let before: string[];
  try {
    before = await listIds(ctx, pinned, spec);
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'pre-write id list')]);
  }
  if (input.mode === 'preview') {
    return buildOpOutput(frame, [], {
      writeOutcome: 'not_attempted',
      readBack: { beforeCount: before.length },
    });
  }
  return applyCreate(ctx, frame, input, pinned, before);
}

/** Schematic off-page connector, short-circuit flag and port tools. */
export function registerSchematicConnectorTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  const definition: ToolDefinition<typeof connectorInput, typeof nativeOpOutputSchema> = {
    name: 'easyeda_schematic_add_connector',
    title: 'Add a schematic connector',
    description:
      'Preview or add an off-page connector (alpha API), a short-circuit flag or a generic net ' +
      'port to the pinned schematic page. Coordinates pass through unconverted. Apply needs ' +
      'confirmWrite and reads the created primitive back by id.',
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
    inputSchema: connectorInput,
    outputSchema: nativeOpOutputSchema,
    handler: async (ctx, input) => runConnector(ctx, connectorInput.parse(input), input),
  };
  registry.register(definition);
}
