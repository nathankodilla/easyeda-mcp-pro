import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  NATIVE_API_CONTRACT,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeEvidenceSchema,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeCallOptions,
  type WriteOutcome,
} from './native-call.js';
import {
  TargetDocumentError,
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { documentScopePermitted } from './document-targeting.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import { deepEqualJson } from '../pcb-layout/rule-patch.js';

// Stream D: editor_view

const MAX_IDS = 500;
const CAMERA_TOLERANCE = 1e-3;

// ── shared helpers ──────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeError(err: unknown, where: string): string {
  if (isNativeUnavailable(err)) {
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime. ${errorText(err)}`;
  }
  if (isBridgeNotSent(err))
    return `BRIDGE_NOT_SENT: ${errorText(err)} The request did not reach EasyEDA.`;
  if (isBridgeTimeout(err)) {
    return `BRIDGE_TIMEOUT: ${where} timed out; the outcome is unknown. It was not retried.`;
  }
  return `NATIVE_CALL_FAILED: ${where}: ${errorText(err)}`;
}

function invalidResult(path: string): Error {
  return Object.assign(new Error(`${path} returned an unexpected shape.`), {
    code: 'NATIVE_RESULT_INVALID',
  });
}

const guardFields = {
  expectedPcbUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Expected focused PCB UUID; refuse to act on another focused document.'),
  expectedSchematicPageUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Expected focused schematic page UUID; refuse to act on another focused document.'),
};

const idList = z.array(z.string().trim().min(1).max(256)).max(MAX_IDS);

// ── generic local-state operation runner ────────────────────────────────────

interface LocalStep {
  path: string;
  args: unknown[];
  /** True when the native return counts as acknowledged (false/undefined never do). */
  accept: (result: unknown) => boolean;
  timeoutMs?: number;
}

interface LocalOp<S> {
  steps: LocalStep[];
  /** Native getter for before/after state; absent when the API has none. */
  read?: (ctx: ToolContext) => Promise<S>;
  /**
   * Diagnostic read after a bridge timeout. It must issue exactly ONE native call; without it a
   * timed-out step gets no read-back at all (the outcome is unknown anyway).
   */
  timeoutRead?: (ctx: ToolContext) => Promise<S>;
  preflight?: (before: S) => string[];
  /** Read-back mismatches (empty = verified). Absent = the write cannot be verified. */
  check?: (after: S) => string[];
  /**
   * When the check passes but the read-back cannot attribute the change to the request,
   * the reason it stays unverified (acknowledged, applied, verified:false).
   */
  unverifiable?: (after: S) => string | undefined;
  summarize: (state: S) => unknown;
  /** Unchanged state after an unverified write proves the write did not apply. */
  comparable: boolean;
}

interface StepRun {
  results: unknown[];
  failure?: { index: number; error: unknown; rejected: boolean; path: string };
}

export interface LocalOutcome {
  writeOutcome: WriteOutcome;
  verified: boolean;
  readBack?: unknown;
  errors: string[];
  warnings: string[];
  results: unknown[];
  problems: string[];
}

/** Guarded native options; undefined pinned = focused PCB 3D preview (no guard exists). */
function targetOptions(
  pinned: PinnedTargetDocument | undefined,
  opts: NativeCallOptions = {},
): NativeCallOptions {
  return pinned ? pinnedNativeOptions(pinned, opts) : opts;
}

async function executeSteps(
  ctx: ToolContext,
  pinned: PinnedTargetDocument | undefined,
  steps: readonly LocalStep[],
): Promise<StepRun> {
  const results: unknown[] = [];
  for (const [index, step] of steps.entries()) {
    const options = targetOptions(pinned, step.timeoutMs ? { timeoutMs: step.timeoutMs } : {});
    try {
      const result = await callNative(ctx, step.path, step.args, options);
      results.push(result);
      if (!step.accept(result))
        return { results, failure: { index, error: result, rejected: true, path: step.path } };
    } catch (error) {
      return { results, failure: { index, error, rejected: false, path: step.path } };
    }
  }
  return { results };
}

function stepFailureMessage(failure: NonNullable<StepRun['failure']>): string {
  if (!failure.rejected) return describeError(failure.error, failure.path);
  return `NATIVE_REJECTED: ${failure.path} returned ${JSON.stringify(failure.error) ?? 'undefined'} instead of an acknowledgement.`;
}

function notSent(run: StepRun): boolean {
  const failure = run.failure;
  return (
    failure !== undefined &&
    !failure.rejected &&
    failure.index === 0 &&
    (isBridgeNotSent(failure.error) || isNativeUnavailable(failure.error))
  );
}

interface ReadResult<S> {
  state?: S;
  error?: string;
  /** The read-back timed out: kept typed, never treated as merely missing state. */
  timedOut?: boolean;
}

async function readSafe<S>(
  ctx: ToolContext,
  read: ((ctx: ToolContext) => Promise<S>) | undefined,
): Promise<ReadResult<S>> {
  if (!read) return {};
  try {
    return { state: await read(ctx) };
  } catch (err) {
    return { error: describeError(err, 'read-back'), timedOut: isBridgeTimeout(err) };
  }
}

export const LOCAL_TIMEOUT_READ_SKIPPED =
  'READ_BACK_SKIPPED: the call timed out, so no multi-call read-back was made; read the state before any retry.';

/** One read-back, never a retry; a timeout gets at most one single-call diagnostic read. */
function readAfterRun<S>(ctx: ToolContext, op: LocalOp<S>, run: StepRun): Promise<ReadResult<S>> {
  if (notSent(run)) return Promise.resolve({});
  const failure = run.failure;
  if (!failure || failure.rejected || !isBridgeTimeout(failure.error)) {
    return readSafe(ctx, op.read);
  }
  if (op.timeoutRead) return readSafe(ctx, op.timeoutRead);
  return Promise.resolve(op.read ? { error: LOCAL_TIMEOUT_READ_SKIPPED } : {});
}

function unchanged<S>(op: LocalOp<S>, before: S | undefined, after: ReadResult<S>): boolean {
  return (
    op.comparable &&
    before !== undefined &&
    after.state !== undefined &&
    deepEqualJson(op.summarize(before), op.summarize(after.state))
  );
}

function readBackOf<S>(op: LocalOp<S>, before: S | undefined, after: ReadResult<S>): unknown {
  if (!op.read) return undefined;
  return {
    ...(before !== undefined ? { before: op.summarize(before) } : {}),
    ...(after.state !== undefined ? { after: op.summarize(after.state) } : {}),
  };
}

function failedOutcome<S>(
  op: LocalOp<S>,
  run: StepRun,
  before: S | undefined,
  after: ReadResult<S>,
): LocalOutcome {
  const failure = run.failure as NonNullable<StepRun['failure']>;
  const errors = [stepFailureMessage(failure), ...(after.error ? [after.error] : [])];
  let writeOutcome: WriteOutcome = 'unknown';
  if (notSent(run)) writeOutcome = 'not_attempted';
  // A timed-out call may still land later: unknown even when nothing changed yet.
  else if (!isBridgeTimeout(failure.error) && unchanged(op, before, after)) {
    writeOutcome = 'not_applied';
  }
  return {
    writeOutcome,
    verified: false,
    readBack: readBackOf(op, before, after),
    errors,
    warnings: [],
    results: run.results,
    problems: [],
  };
}

function acknowledgedOutcome<S>(
  op: LocalOp<S>,
  run: StepRun,
  before: S | undefined,
  after: ReadResult<S>,
): LocalOutcome {
  const base = { readBack: readBackOf(op, before, after), results: run.results, problems: [] };
  if (!op.read || !op.check) {
    const warnings = [
      'UNVERIFIED: EasyEDA exposes no getter for this state; native acknowledged the change.',
    ];
    return { ...base, writeOutcome: 'applied', verified: false, errors: [], warnings };
  }
  if (after.state === undefined) {
    // A timed-out read-back leaves the post-state unknown even after an acknowledgement.
    return {
      ...base,
      writeOutcome: after.timedOut ? 'unknown' : 'applied',
      verified: false,
      errors: [after.error ?? 'READ_BACK_FAILED'],
      warnings: [],
    };
  }
  const mismatches = op.check(after.state);
  if (mismatches.length === 0) {
    const reason = op.unverifiable?.(after.state);
    const warnings = reason ? [`UNVERIFIED: ${reason}`] : [];
    return { ...base, writeOutcome: 'applied', verified: !reason, errors: [], warnings };
  }
  const writeOutcome: WriteOutcome = unchanged(op, before, after) ? 'not_applied' : 'unknown';
  return {
    ...base,
    writeOutcome,
    verified: false,
    errors: mismatches.map((m) => `READ_BACK_MISMATCH: ${m}`),
    warnings: [],
  };
}

function refused(problems: string[]): LocalOutcome {
  return {
    writeOutcome: 'not_attempted',
    verified: false,
    errors: problems,
    warnings: [],
    results: [],
    problems,
  };
}

export async function runLocalOp<S>(
  ctx: ToolContext,
  pinned: PinnedTargetDocument | undefined,
  op: LocalOp<S>,
): Promise<LocalOutcome> {
  let before: S | undefined;
  if (op.read) {
    try {
      before = await op.read(ctx);
    } catch (err) {
      return refused([describeError(err, 'pre-change state read')]);
    }
  }
  const problems = before !== undefined && op.preflight ? op.preflight(before) : [];
  if (problems.length > 0) return { ...refused(problems), readBack: readBackOf(op, before, {}) };
  const run = await executeSteps(ctx, pinned, op.steps);
  // One read-back, never a retry.
  const after = await readAfterRun(ctx, op, run);
  return run.failure
    ? failedOutcome(op, run, before, after)
    : acknowledgedOutcome(op, run, before, after);
}

const localOutputShape = {
  ...nativeWriteEnvelopeShape,
  action: z.string(),
  warnings: z.array(z.string()),
  preflight: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
};

function envelopeFields(outcome: LocalOutcome) {
  return {
    ...nativeWriteEnvelope({
      mode: 'apply',
      writeOutcome: outcome.writeOutcome,
      verified: outcome.verified,
      readBack: outcome.readBack,
      errors: outcome.errors,
    }),
    warnings: outcome.warnings,
    preflight: { ok: outcome.problems.length === 0, problems: outcome.problems },
  };
}

// ── selection target ────────────────────────────────────────────────────────

type SelectionDomain = 'pcb' | 'schematic';

const SELECT_CONTROL: Record<SelectionDomain, string> = {
  pcb: 'PCB_SelectControl',
  schematic: 'SCH_SelectControl',
};

function domainOf(pinned: PinnedTargetDocument): SelectionDomain {
  return pinned.documentType === 3 ? 'pcb' : 'schematic';
}

/** A native id; the extension serializes a throwing getter as an unobservable `ERROR:` string. */
function observedSelectionId(id: unknown): id is string {
  return typeof id === 'string' && id.trim() !== '' && !id.startsWith('ERROR:');
}

async function focusedSelectionTarget(ctx: ToolContext): Promise<PinnedTargetDocument> {
  let focused: unknown;
  try {
    focused = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', []);
  } catch (err) {
    throw new TargetDocumentError(
      'NO_FOCUSED_DOCUMENT',
      `Could not read the focused document (${errorText(err)}).`,
    );
  }
  const type = isRecord(focused) ? focused.documentType : undefined;
  const uuid = isRecord(focused) ? focused.uuid : undefined;
  if ((type !== 1 && type !== 3) || !observedSelectionId(uuid)) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      `Selection needs a focused PCB or schematic page (focused document type ${String(type)}).`,
    );
  }
  return { uuid, documentType: type, source: 'focused' };
}

function pinSelectionTarget(
  ctx: ToolContext,
  input: { expectedPcbUuid?: string; expectedSchematicPageUuid?: string },
): Promise<PinnedTargetDocument> {
  if (input.expectedPcbUuid !== undefined && input.expectedSchematicPageUuid !== undefined) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      'Provide at most one of expectedPcbUuid or expectedSchematicPageUuid.',
    );
  }
  if (input.expectedPcbUuid !== undefined) return pinTargetDocument(ctx, input, 'pcb');
  if (input.expectedSchematicPageUuid !== undefined)
    return pinTargetDocument(ctx, input, 'schematic');
  return focusedSelectionTarget(ctx);
}

/**
 * PCB or schematic page whose selection is read/changed; pinned for every native call. The
 * resolved document domain must be granted by the configured tool scopes (`access` scope of
 * that domain) on every entry path: expected document, targeted or implicitly focused.
 */
export async function resolveSelectionTarget(
  ctx: ToolContext,
  input: { expectedPcbUuid?: string; expectedSchematicPageUuid?: string },
  access: 'read' | 'write',
): Promise<PinnedTargetDocument> {
  const pinned = await pinSelectionTarget(ctx, input);
  if (!(await documentScopePermitted(ctx, `${domainOf(pinned)}:${access}`))) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      `The configured tool scopes do not allow selection ${access}s on this document kind. Nothing was attempted.`,
    );
  }
  return pinned;
}

async function readSelectedIds(ctx: ToolContext, pinned: PinnedTargetDocument): Promise<string[]> {
  const path = `${SELECT_CONTROL[domainOf(pinned)]}.getAllSelectedPrimitives_PrimitiveId`;
  const ids = await callNative(ctx, path, [], pinnedNativeOptions(pinned));
  // A blank or repeated id makes the selection unreadable rather than shorter.
  if (!Array.isArray(ids) || !ids.every(observedSelectionId)) throw invalidResult(path);
  if (new Set(ids).size !== ids.length) throw invalidResult(path);
  return ids as string[];
}

/**
 * Selection read-back for action=select. With clearFirst the selection must equal the requested
 * set exactly (a leftover id is a mismatch); otherwise every requested id must be selected.
 */
export function checkSelection(
  after: readonly string[],
  requested: readonly string[],
  exact: boolean,
): string[] {
  const missing = requested.filter((id) => !after.includes(id));
  const extra = exact ? sortedUnique(after).filter((id) => !requested.includes(id)) : [];
  return [
    ...(missing.length > 0 ? [`${missing.length} requested primitive(s) are not selected.`] : []),
    ...(extra.length > 0
      ? [`${extra.length} unrequested primitive(s) remain selected after clearing.`]
      : []),
  ];
}

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

function selectionView(ids: readonly string[]) {
  return { total: ids.length, ids: ids.slice(0, MAX_IDS), truncated: ids.length > MAX_IDS };
}

// ── tool 1: easyeda_get_selection ───────────────────────────────────────────

const getSelectionInput = z.object({
  includePrimitives: z
    .boolean()
    .default(false)
    .describe('Also return the serialised selected primitive objects (first `limit`).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_IDS)
    .default(MAX_IDS)
    .describe('Maximum ids/primitives returned.'),
  ...guardFields,
});
type GetSelectionInput = z.infer<typeof getSelectionInput>;

const getSelectionOutput = z.object({
  available: z.boolean(),
  domain: z.enum(['pcb', 'schematic']).optional(),
  documentUuid: z.string().optional(),
  total: z.number().int(),
  primitiveIds: z.array(z.string()),
  truncated: z.boolean(),
  primitives: z.array(z.unknown()).optional(),
  evidence: nativeEvidenceSchema,
  errors: z.array(z.string()),
});
type GetSelectionOutput = z.infer<typeof getSelectionOutput>;

function selectionUnavailable(errors: string[]): GetSelectionOutput {
  return {
    available: false,
    total: 0,
    primitiveIds: [],
    truncated: false,
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors,
  };
}

async function readSelectedPrimitives(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  limit: number,
): Promise<unknown[]> {
  const path = `${SELECT_CONTROL[domainOf(pinned)]}.getAllSelectedPrimitives`;
  const items = await callNative(ctx, path, [], pinnedNativeOptions(pinned));
  if (!Array.isArray(items)) throw invalidResult(path);
  return items.slice(0, limit);
}

async function withPrimitives(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
  output: GetSelectionOutput,
  limit: number,
): Promise<GetSelectionOutput> {
  try {
    return { ...output, primitives: await readSelectedPrimitives(ctx, pinned, limit) };
  } catch (err) {
    return { ...output, errors: [describeError(err, 'getAllSelectedPrimitives')] };
  }
}

export async function handleGetSelection(
  ctx: ToolContext,
  input: GetSelectionInput,
): Promise<GetSelectionOutput> {
  let pinned: PinnedTargetDocument;
  let ids: string[];
  try {
    pinned = await resolveSelectionTarget(ctx, input, 'read');
    ids = await readSelectedIds(ctx, pinned);
  } catch (err) {
    return selectionUnavailable([
      isTargetDocumentError(err) ? err.message : describeError(err, 'selection read'),
    ]);
  }
  const output: GetSelectionOutput = {
    available: true,
    domain: domainOf(pinned),
    documentUuid: pinned.uuid,
    total: ids.length,
    primitiveIds: ids.slice(0, input.limit),
    truncated: ids.length > input.limit,
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors: [],
  };
  return input.includePrimitives ? withPrimitives(ctx, pinned, output, input.limit) : output;
}

// ── tool 2: easyeda_select ──────────────────────────────────────────────────

const selectInput = z.object({
  action: z
    .enum(['select', 'clear', 'cross_probe'])
    .describe('select primitive ids, clear the selection, or cross_probe by designator/pin/net.'),
  primitiveIds: idList.optional().describe('action=select: primitive ids to select (1-500).'),
  clearFirst: z
    .boolean()
    .default(true)
    .describe('action=select: clear the current selection before selecting.'),
  components: idList.optional().describe('action=cross_probe: designators such as U1.'),
  pins: idList.optional().describe('action=cross_probe: designator_pin entries such as U1_1.'),
  nets: idList.optional().describe('action=cross_probe: net names.'),
  highlight: z.boolean().default(true).describe('action=cross_probe: highlight the matches.'),
  select: z.boolean().default(true).describe('action=cross_probe: select the matches.'),
  ...guardFields,
});
type SelectInput = z.infer<typeof selectInput>;

const selectOutput = z.object({
  ...localOutputShape,
  domain: z.enum(['pcb', 'schematic']).optional(),
  documentUuid: z.string().optional(),
  selection: z
    .object({ total: z.number().int(), ids: z.array(z.string()), truncated: z.boolean() })
    .optional(),
  missingIds: z.array(z.string()).optional(),
});
type SelectOutput = z.infer<typeof selectOutput>;

const isTrue = (result: unknown) => result === true;

function selectStaticProblems(input: SelectInput): string[] {
  if (input.action === 'select' && (input.primitiveIds?.length ?? 0) === 0) {
    return ['INVALID_INPUT: action=select needs primitiveIds (1-500).'];
  }
  return input.action === 'cross_probe' ? crossProbeProblems(input) : [];
}

function crossProbeProblems(input: SelectInput): string[] {
  const total =
    (input.components?.length ?? 0) + (input.pins?.length ?? 0) + (input.nets?.length ?? 0);
  const problems =
    total === 0 ? ['INVALID_INPUT: action=cross_probe needs components, pins or nets.'] : [];
  const badPins = (input.pins ?? []).filter((pin) => !/^[^_\s]+_\S+$/.test(pin));
  if (badPins.length > 0)
    problems.push(`INVALID_INPUT: pins must look like U1_1 (${badPins.slice(0, 5).join(', ')}).`);
  if (!input.highlight && !input.select)
    problems.push('INVALID_INPUT: cross_probe needs highlight or select.');
  return problems;
}

function selectOp(input: SelectInput, pinned: PinnedTargetDocument): LocalOp<string[]> {
  const control = SELECT_CONTROL[domainOf(pinned)];
  const requested = sortedUnique(input.primitiveIds ?? []);
  const clear: LocalStep = { path: `${control}.clearSelected`, args: [], accept: isTrue };
  return {
    steps: [
      ...(input.clearFirst ? [clear] : []),
      { path: `${control}.doSelectPrimitives`, args: [requested], accept: isTrue },
    ],
    read: (ctx) => readSelectedIds(ctx, pinned),
    timeoutRead: (ctx) => readSelectedIds(ctx, pinned),
    check: (after) => checkSelection(after, requested, input.clearFirst),
    summarize: sortedUnique,
    comparable: true,
  };
}

function clearOp(pinned: PinnedTargetDocument): LocalOp<string[]> {
  const control = SELECT_CONTROL[domainOf(pinned)];
  return {
    steps: [{ path: `${control}.clearSelected`, args: [], accept: isTrue }],
    read: (ctx) => readSelectedIds(ctx, pinned),
    timeoutRead: (ctx) => readSelectedIds(ctx, pinned),
    check: (after) =>
      after.length === 0 ? [] : [`${after.length} primitive(s) are still selected.`],
    summarize: sortedUnique,
    comparable: true,
  };
}

/** Cross-probe has no id-level contract: the requested components/pins/nets are not resolved
 * to primitive ids, so a changed selection cannot be attributed to them (codex-r3 #18). With
 * select=true an unchanged or empty selection is a mismatch, and a changed one is acknowledged
 * but unverified; highlight-only cannot be read back. Omitted lists are sent as []. */
function crossProbeOp(input: SelectInput, pinned: PinnedTargetDocument): LocalOp<string[]> {
  const control = SELECT_CONTROL[domainOf(pinned)];
  let before: string[] | undefined;
  const args = [
    input.components ?? [],
    input.pins ?? [],
    input.nets ?? [],
    input.highlight,
    input.select,
  ];
  return {
    steps: [{ path: `${control}.doCrossProbeSelect`, args, accept: isTrue }],
    read: async (ctx) => readSelectedIds(ctx, pinned),
    timeoutRead: async (ctx) => readSelectedIds(ctx, pinned),
    preflight: (state) => {
      before = sortedUnique(state);
      return [];
    },
    ...(input.select
      ? {
          check: (after: string[]) =>
            after.length > 0 && !deepEqualJson(sortedUnique(after), before)
              ? []
              : ['the selection did not change to a non-empty set.'],
          unverifiable: () =>
            'the selection changed, but the requested components/pins/nets were not resolved ' +
            'to primitive ids, so the new selection is not attributed to them.',
        }
      : {}),
    summarize: sortedUnique,
    comparable: input.select,
  };
}

const SELECT_OPS: Record<
  SelectInput['action'],
  (input: SelectInput, pinned: PinnedTargetDocument) => LocalOp<string[]>
> = {
  select: selectOp,
  clear: (_input, pinned) => clearOp(pinned),
  cross_probe: crossProbeOp,
};

function selectionAfter(outcome: LocalOutcome): string[] | undefined {
  const after = isRecord(outcome.readBack) ? outcome.readBack.after : undefined;
  return Array.isArray(after) ? (after as string[]) : undefined;
}

function selectResult(
  input: SelectInput,
  outcome: LocalOutcome,
  pinned?: PinnedTargetDocument,
): SelectOutput {
  const after = selectionAfter(outcome);
  const missing =
    input.action === 'select' && after
      ? sortedUnique(input.primitiveIds ?? [])
          .filter((id) => !after.includes(id))
          .slice(0, MAX_IDS)
      : [];
  return {
    ...envelopeFields(outcome),
    action: input.action,
    ...(pinned ? { domain: domainOf(pinned), documentUuid: pinned.uuid } : {}),
    ...(after ? { selection: selectionView(after) } : {}),
    ...(missing.length > 0 ? { missingIds: missing } : {}),
  };
}

export async function handleSelect(ctx: ToolContext, input: SelectInput): Promise<SelectOutput> {
  const problems = selectStaticProblems(input);
  if (problems.length > 0) return selectResult(input, refused(problems));
  let pinned: PinnedTargetDocument;
  try {
    pinned = await resolveSelectionTarget(ctx, input, 'write');
  } catch (err) {
    if (isTargetDocumentError(err)) return selectResult(input, refused([err.message]));
    throw err;
  }
  const outcome = await runLocalOp(ctx, pinned, SELECT_OPS[input.action](input, pinned));
  return selectResult(input, outcome, pinned);
}

// ── tool 3: easyeda_pcb_view ────────────────────────────────────────────────

/** TPCB_LayersInTheSelectable (d.ts 14159): copper 1-2, inner 15-44, custom 71-100 and
 * the listed technical layers. HOLE 47, COMPONENT_MODEL 52 and substrates are excluded. */
const SELECTABLE_LAYERS: ReadonlySet<number> = new Set([
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  9,
  10,
  11,
  12,
  13,
  14,
  48,
  49,
  50,
  51,
  53,
  54,
  55,
  56,
  57,
  58,
  59,
  ...Array.from({ length: 30 }, (_, i) => 15 + i),
  ...Array.from({ length: 30 }, (_, i) => 71 + i),
]);

const LAYER_STATUS = { notUsed: 0, show: 1, hidden: 2 } as const;
const COLOR_CONFIGURATION = { easyeda: 1, altium_designer: 2, pads: 3, kicad: 4 } as const;
const INACTIVE_DISPLAY_MODE = { normal: 0, gray: 1, hide: 2 } as const;

const vector3 = z.object({ x: z.number(), y: z.number(), z: z.number() });
const cameraSchema = z.object({
  position: vector3.optional(),
  target: vector3.optional(),
  up: vector3.optional(),
  scale: z.number().positive().optional(),
  isOrth: z.boolean().optional(),
});
type CameraPose = z.infer<typeof cameraSchema>;

const layerId = z
  .number()
  .int()
  .refine((id) => SELECTABLE_LAYERS.has(id), 'not a selectable PCB layer id');

const viewInput = z.object({
  action: z
    .enum([
      'layer_visibility',
      'active_layer',
      'color_configuration',
      'inactive_transparency',
      'inactive_display_mode',
      'net_highlight',
      'net_select',
      'open_3d_preview',
      'get_3d_camera',
      'set_3d_camera',
    ])
    .describe('Which PCB view state to change or read.'),
  layers: z
    .array(layerId)
    .min(1)
    .max(64)
    .optional()
    .describe('layer_visibility: EPCB_LayerId values; omit for all layers.'),
  visible: z.boolean().optional().describe('layer_visibility: show (true) or hide (false).'),
  exclusive: z
    .boolean()
    .default(false)
    .describe('layer_visibility: give every other layer the opposite visibility.'),
  layer: layerId.optional().describe('active_layer: EPCB_LayerId to make active.'),
  configuration: z
    .enum(['easyeda', 'altium_designer', 'pads', 'kicad'])
    .optional()
    .describe('color_configuration: layer colour scheme.'),
  transparency: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe('inactive_transparency: 0-100 percent.'),
  displayMode: z.enum(['normal', 'gray', 'hide']).optional().describe('inactive_display_mode.'),
  net: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe('net_highlight / net_select: net name.'),
  state: z
    .enum(['on', 'off', 'clear'])
    .optional()
    .describe('net_highlight / net_select: on or off for net, clear for all nets.'),
  camera: cameraSchema.optional().describe('set_3d_camera: fields to change (partial update).'),
  expectedPcbUuid: guardFields.expectedPcbUuid,
});
type ViewInput = z.infer<typeof viewInput>;
type ViewAction = ViewInput['action'];

const viewOutput = z.object({
  ...localOutputShape,
  pcbUuid: z.string().optional(),
  result: z.unknown().optional(),
});
type ViewOutput = z.infer<typeof viewOutput>;

interface LayerItem {
  id: number;
  layerStatus: number;
}

/** Every IPCB_LayerItem carries id and layerStatus: a malformed or repeated row makes the
 * whole listing unreadable instead of silently shorter. */
export function parseLayerItems(raw: unknown): LayerItem[] {
  if (!Array.isArray(raw)) throw invalidResult('PCB_Layer.getAllLayers');
  const items = raw.map((item) =>
    isRecord(item) && typeof item.id === 'number' && typeof item.layerStatus === 'number'
      ? { id: item.id, layerStatus: item.layerStatus }
      : undefined,
  );
  const ids = new Set(items.map((item) => item?.id));
  if (items.some((item) => item === undefined) || ids.size !== items.length)
    throw invalidResult('PCB_Layer.getAllLayers');
  return items as LayerItem[];
}

async function readLayers(ctx: ToolContext, pinned: PinnedTargetDocument): Promise<LayerItem[]> {
  return parseLayerItems(
    await callNative(ctx, 'PCB_Layer.getAllLayers', [], pinnedNativeOptions(pinned)),
  );
}

function usedSelectable(layers: readonly LayerItem[]): LayerItem[] {
  return layers.filter(
    (l) => SELECTABLE_LAYERS.has(l.id) && l.layerStatus !== LAYER_STATUS.notUsed,
  );
}

/** Problems for requested layers that are absent or unused on this board. */
export function layerPreflight(
  layers: readonly LayerItem[],
  requested: readonly number[],
): string[] {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const missing = requested.filter((id) => !byId.has(id));
  const unused = requested.filter((id) => byId.get(id)?.layerStatus === LAYER_STATUS.notUsed);
  return [
    ...(missing.length > 0 ? [`LAYER_NOT_FOUND: ${missing.join(', ')}`] : []),
    ...(unused.length > 0
      ? [`LAYER_NOT_USED: ${unused.join(', ')} are not used on this board.`]
      : []),
  ];
}

/** Layers a visibility change must touch, fixed from the pre-change read. */
export interface AffectedLayers {
  /** Layers that must end with the requested status. */
  targets: number[];
  /** Layers that must end with the opposite status (exclusive mode). */
  others: number[];
}

/**
 * The full affected layer set, captured at preflight: the requested layers, or every used
 * selectable layer for show/hide-all; exclusive adds every other used selectable layer.
 */
export function affectedLayers(
  before: readonly LayerItem[],
  requested: readonly number[] | undefined,
  exclusive: boolean,
): AffectedLayers {
  const used = usedSelectable(before).map((l) => l.id);
  const targets = requested ? [...new Set(requested)] : used;
  const others = requested && exclusive ? used.filter((id) => !targets.includes(id)) : [];
  return { targets, others };
}

/**
 * Read-back for layer_visibility: every affected layer from the preflight set must appear in
 * the post-read with the right status. A layer missing afterwards is a mismatch, never skipped
 * (codex-r4 #15); targets are not re-derived from the surviving post-read rows.
 */
export function checkLayerVisibility(
  after: readonly LayerItem[],
  affected: AffectedLayers,
  visible: boolean,
): string[] {
  const want = visible ? LAYER_STATUS.show : LAYER_STATUS.hidden;
  const other = visible ? LAYER_STATUS.hidden : LAYER_STATUS.show;
  const status = new Map(after.map((l) => [l.id, l.layerStatus]));
  const all = [...affected.targets, ...affected.others];
  const missing = all.filter((id) => !status.has(id));
  const wrong = [
    ...affected.targets.filter((id) => status.has(id) && status.get(id) !== want),
    ...affected.others.filter((id) => status.has(id) && status.get(id) !== other),
  ];
  return [
    ...(missing.length > 0
      ? [`affected layer(s) ${missing.join(', ')} missing from the read-back.`]
      : []),
    ...(wrong.length > 0 ? [`layer status differs for layer(s) ${wrong.join(', ')}.`] : []),
  ];
}

function layerSummary(layers: readonly LayerItem[]) {
  return usedSelectable(layers).map((l) => ({ id: l.id, layerStatus: l.layerStatus }));
}

function layerVisibilityOp(input: ViewInput, pinned: PinnedTargetDocument): LocalOp<LayerItem[]> {
  const visible = input.visible === true;
  const path = visible ? 'PCB_Layer.setLayerVisible' : 'PCB_Layer.setLayerInvisible';
  const args = input.layers ? [input.layers, input.exclusive] : [];
  let affected: AffectedLayers | undefined;
  return {
    steps: [{ path, args, accept: isTrue }],
    read: (ctx) => readLayers(ctx, pinned),
    timeoutRead: (ctx) => readLayers(ctx, pinned),
    preflight: (before) => {
      affected = affectedLayers(before, input.layers, input.exclusive);
      return layerPreflight(before, input.layers ?? []);
    },
    check: (after) =>
      affected ? checkLayerVisibility(after, affected, visible) : ['no preflight layer set.'],
    summarize: layerSummary,
    comparable: true,
  };
}

interface ActiveLayerState {
  layers: LayerItem[];
  current?: number;
}

async function readCurrentLayer(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
): Promise<number | undefined> {
  const current = await callNative(
    ctx,
    'PCB_Layer.getCurrentLayer',
    [],
    pinnedNativeOptions(pinned),
  );
  return isRecord(current) && typeof current.id === 'number' ? current.id : undefined;
}

async function readActiveLayer(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
): Promise<ActiveLayerState> {
  const layers = await readLayers(ctx, pinned);
  const id = await readCurrentLayer(ctx, pinned);
  return { layers, ...(id !== undefined ? { current: id } : {}) };
}

/** Single-call diagnostic after a selectLayer timeout: the current layer only. */
async function readActiveLayerAfterTimeout(
  ctx: ToolContext,
  pinned: PinnedTargetDocument,
): Promise<ActiveLayerState> {
  const id = await readCurrentLayer(ctx, pinned);
  return { layers: [], ...(id !== undefined ? { current: id } : {}) };
}

function activeLayerOp(input: ViewInput, pinned: PinnedTargetDocument): LocalOp<ActiveLayerState> {
  const layer = input.layer as number;
  return {
    steps: [{ path: 'PCB_Layer.selectLayer', args: [layer], accept: isTrue }],
    read: (ctx) => readActiveLayer(ctx, pinned),
    timeoutRead: (ctx) => readActiveLayerAfterTimeout(ctx, pinned),
    preflight: (before) => layerPreflight(before.layers, [layer]),
    check: (after) =>
      after.current === layer ? [] : [`active layer is ${String(after.current)}, not ${layer}.`],
    summarize: (state) => ({ current: state.current ?? null }),
    comparable: true,
  };
}

function unverifiedOp(path: string, args: unknown[]): LocalOp<unknown> {
  return { steps: [{ path, args, accept: isTrue }], summarize: () => null, comparable: false };
}

async function readNetNames(ctx: ToolContext, pinned: PinnedTargetDocument): Promise<string[]> {
  const raw = await callNative(ctx, 'PCB_Net.getAllNetsName', [], pinnedNativeOptions(pinned));
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string'))
    throw invalidResult('PCB_Net.getAllNetsName');
  return raw as string[];
}

const NET_PATHS = {
  net_highlight: {
    on: 'PCB_Net.highlightNet',
    off: 'PCB_Net.unhighlightNet',
    clear: 'PCB_Net.unhighlightAllNets',
  },
  net_select: {
    on: 'PCB_Net.selectNet',
    off: 'PCB_Net.unselectNet',
    clear: 'PCB_Net.unselectAllNets',
  },
} as const;

/** No getter exposes highlighted/selected nets; the net name is checked before the call. */
function netOp(input: ViewInput, pinned: PinnedTargetDocument): LocalOp<string[]> {
  const action = input.action as keyof typeof NET_PATHS;
  const state = input.state ?? 'clear';
  const path = NET_PATHS[action][state];
  const args = state === 'clear' ? [] : [input.net];
  return {
    steps: [{ path, args, accept: isTrue }],
    ...(state === 'clear'
      ? {}
      : {
          read: (ctx: ToolContext) => readNetNames(ctx, pinned),
          timeoutRead: (ctx: ToolContext) => readNetNames(ctx, pinned),
          preflight: (nets: string[]) =>
            nets.includes(input.net as string) ? [] : [`NET_NOT_FOUND: ${String(input.net)}`],
        }),
    summarize: () => null,
    comparable: false,
  };
}

function open3dOp(): LocalOp<unknown> {
  // The pinned guard proves the focused tab is the PCB, so tabId may be omitted.
  return {
    steps: [
      {
        path: 'DMT_EditorControl.openPcb3DPreview',
        args: [],
        accept: (r) => typeof r === 'string' && r.trim() !== '',
        timeoutMs: 30_000,
      },
    ],
    summarize: () => null,
    comparable: false,
  };
}

async function readCamera(
  ctx: ToolContext,
  pinned: PinnedTargetDocument | undefined,
): Promise<CameraPose> {
  const raw = await callNative(ctx, 'PCB_3DPreview.getCamera', [], targetOptions(pinned));
  if (!isRecord(raw)) {
    throw Object.assign(
      new Error('PCB_3DPreview.getCamera returned no camera; open the PCB 3D preview first.'),
      {
        code: 'NO_3D_VIEW',
      },
    );
  }
  return raw as CameraPose;
}

function close(a: unknown, b: number): boolean {
  return typeof a === 'number' && Math.abs(a - b) <= CAMERA_TOLERANCE;
}

function vectorMatches(actual: unknown, wanted: { x: number; y: number; z: number }): boolean {
  return (
    isRecord(actual) &&
    close(actual.x, wanted.x) &&
    close(actual.y, wanted.y) &&
    close(actual.z, wanted.z)
  );
}

/** Fields of the requested pose that the read-back camera does not match. */
export function cameraMismatches(after: CameraPose, wanted: CameraPose): string[] {
  const wrong: string[] = [];
  for (const key of ['position', 'target', 'up'] as const) {
    const vector = wanted[key];
    if (vector && !vectorMatches(after[key], vector)) wrong.push(key);
  }
  if (wanted.scale !== undefined && !close(after.scale, wanted.scale)) wrong.push('scale');
  if (wanted.isOrth !== undefined && after.isOrth !== wanted.isOrth) wrong.push('isOrth');
  return wrong.length === 0 ? [] : [`camera ${wrong.join(', ')} differ from the request.`];
}

/** setCamera returns void, so only the getCamera read-back can confirm it. */
function setCameraOp(
  input: ViewInput,
  pinned: PinnedTargetDocument | undefined,
): LocalOp<CameraPose> {
  const camera = input.camera as CameraPose;
  return {
    steps: [{ path: 'PCB_3DPreview.setCamera', args: [camera], accept: (r) => r !== false }],
    read: (ctx) => readCamera(ctx, pinned),
    timeoutRead: (ctx) => readCamera(ctx, pinned),
    check: (after) => cameraMismatches(after, camera),
    summarize: (state) => state,
    comparable: true,
  };
}

type ViewOpBuilder = (input: ViewInput, pinned: PinnedTargetDocument) => LocalOp<unknown>;

const VIEW_OPS: Record<Exclude<ViewAction, 'get_3d_camera'>, ViewOpBuilder> = {
  layer_visibility: layerVisibilityOp as ViewOpBuilder,
  active_layer: activeLayerOp as ViewOpBuilder,
  color_configuration: (input) =>
    unverifiedOp('PCB_Layer.setLayerColorConfiguration', [
      COLOR_CONFIGURATION[input.configuration as keyof typeof COLOR_CONFIGURATION],
    ]),
  inactive_transparency: (input) =>
    unverifiedOp('PCB_Layer.setInactiveLayerTransparency', [input.transparency]),
  inactive_display_mode: (input) =>
    unverifiedOp('PCB_Layer.setInactiveLayerDisplayMode', [
      INACTIVE_DISPLAY_MODE[input.displayMode as keyof typeof INACTIVE_DISPLAY_MODE],
    ]),
  net_highlight: netOp as ViewOpBuilder,
  net_select: netOp as ViewOpBuilder,
  open_3d_preview: open3dOp,
  set_3d_camera: setCameraOp as ViewOpBuilder,
};

const REQUIRED_FIELDS: Partial<Record<ViewAction, Array<keyof ViewInput>>> = {
  layer_visibility: ['visible'],
  active_layer: ['layer'],
  color_configuration: ['configuration'],
  inactive_transparency: ['transparency'],
  inactive_display_mode: ['displayMode'],
  net_highlight: ['state'],
  net_select: ['state'],
  set_3d_camera: ['camera'],
};

function viewStaticProblems(input: ViewInput): string[] {
  const missing = (REQUIRED_FIELDS[input.action] ?? []).filter(
    (field) => input[field] === undefined,
  );
  const problems = missing.map(
    (field) => `INVALID_INPUT: action=${input.action} needs ${String(field)}.`,
  );
  if (input.action === 'layer_visibility' && input.exclusive && !input.layers) {
    problems.push('INVALID_INPUT: exclusive needs an explicit layers list.');
  }
  const netAction = input.action === 'net_highlight' || input.action === 'net_select';
  if (netAction && input.state !== undefined && input.state !== 'clear' && !input.net) {
    problems.push(`INVALID_INPUT: state=${input.state} needs net.`);
  }
  if (input.action === 'set_3d_camera' && input.camera && Object.keys(input.camera).length === 0) {
    problems.push('INVALID_INPUT: camera needs at least one field.');
  }
  return problems;
}

const PREVIEW_TARGET_WARNING =
  'Acting on the focused PCB 3D preview tab: the focused-document guard only covers PCB and ' +
  'schematic tabs, so this call was not pinned to a document UUID.';

function viewResult(
  input: ViewInput,
  outcome: LocalOutcome,
  pinned?: PinnedTargetDocument,
  previewTarget = false,
): ViewOutput {
  const result = input.action === 'open_3d_preview' ? outcome.results[0] : undefined;
  const warnings = previewTarget ? [...outcome.warnings, PREVIEW_TARGET_WARNING] : outcome.warnings;
  return {
    ...envelopeFields({ ...outcome, warnings }),
    action: input.action,
    ...(pinned ? { pcbUuid: pinned.uuid } : {}),
    ...(typeof result === 'string' ? { result: { previewTabId: result } } : {}),
  };
}

async function getCamera(
  ctx: ToolContext,
  input: ViewInput,
  pinned: PinnedTargetDocument | undefined,
): Promise<ViewOutput> {
  const preview = pinned === undefined;
  try {
    const camera = await readCamera(ctx, pinned);
    const base = viewResult(input, refused([]), pinned, preview);
    return { ...base, result: { camera }, readBack: { camera } };
  } catch (err) {
    const message = describeError(err, 'PCB_3DPreview.getCamera');
    return viewResult(input, { ...refused([]), errors: [message] }, pinned, preview);
  }
}

/** EDMT_EditorDocumentType.PCB_3D_PREVIEW in pro-api-types 0.4.33. */
export const PCB_3D_PREVIEW_DOCUMENT_TYPE = 15;

function isFocusedPcb3dPreview(err: unknown, input: ViewInput): boolean {
  return (
    input.expectedPcbUuid === undefined &&
    isTargetDocumentError(err) &&
    err.code === 'TARGET_DOCUMENT_MISMATCH' &&
    err.details.focusedDocumentType === PCB_3D_PREVIEW_DOCUMENT_TYPE
  );
}

/**
 * Camera actions work on the focused PCB (pinned) or a focused PCB 3D preview tab
 * (undefined: the extension guard refuses preview tabs, so those calls go unguarded).
 * An explicit expectedPcbUuid always pins the PCB.
 */
async function resolveViewTarget(
  ctx: ToolContext,
  input: ViewInput,
): Promise<PinnedTargetDocument | undefined> {
  try {
    return await pinTargetDocument(ctx, input, 'pcb');
  } catch (err) {
    const camera = input.action === 'get_3d_camera' || input.action === 'set_3d_camera';
    if (camera && isFocusedPcb3dPreview(err, input)) return undefined;
    throw err;
  }
}

export async function handlePcbView(ctx: ToolContext, input: ViewInput): Promise<ViewOutput> {
  const problems = viewStaticProblems(input);
  if (problems.length > 0) return viewResult(input, refused(problems));
  let pinned: PinnedTargetDocument | undefined;
  try {
    pinned = await resolveViewTarget(ctx, input);
  } catch (err) {
    if (isTargetDocumentError(err)) return viewResult(input, refused([err.message]));
    throw err;
  }
  if (input.action === 'get_3d_camera') return getCamera(ctx, input, pinned);
  // pinned is only undefined for a camera action on a focused 3D preview tab.
  const op: LocalOp<unknown> = pinned
    ? VIEW_OPS[input.action](input, pinned)
    : (setCameraOp(input, undefined) as LocalOp<unknown>);
  const outcome = await runLocalOp(ctx, pinned, op);
  return viewResult(input, outcome, pinned, pinned === undefined);
}

// ── registration ────────────────────────────────────────────────────────────

const getSelectionTool: ToolDefinition<typeof getSelectionInput, typeof getSelectionOutput> = {
  name: 'easyeda_get_selection',
  title: 'Read the current editor selection',
  description:
    'Read the selected primitive ids on the focused PCB or schematic page (up to 500), ' +
    'optionally with serialised primitive objects. Read-only; the document kind comes from ' +
    'the focused tab or the expected UUID given.',
  profile: 'full',
  evidence: ['pro-api-types'],
  risk: 'low',
  confirmWrite: false,
  sideEffect: 'read-only',
  group: 'visual',
  version: '1.0.0',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  inputSchema: getSelectionInput,
  outputSchema: getSelectionOutput,
  handler: async (ctx, input) => handleGetSelection(ctx, input),
};

const selectTool: ToolDefinition<typeof selectInput, typeof selectOutput> = {
  name: 'easyeda_select',
  title: 'Change the editor selection',
  description:
    'Select primitive ids, clear the selection, or cross-probe by designator, pin or net on ' +
    'the focused PCB or schematic page. Changes editor selection state only, never the ' +
    'design, and reads the selected ids back afterwards.',
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  risk: 'low',
  confirmWrite: false,
  sideEffect: 'local-state-write',
  group: 'visual',
  version: '1.0.0',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  inputSchema: selectInput,
  outputSchema: selectOutput,
  handler: async (ctx, input) => handleSelect(ctx, input),
};

const pcbViewTool: ToolDefinition<typeof viewInput, typeof viewOutput> = {
  name: 'easyeda_pcb_view',
  title: 'Change PCB view state',
  description:
    'Change PCB editor view state on the focused PCB: layer visibility, active layer, colour ' +
    'scheme, inactive-layer look, net highlight or selection, 3D preview and its camera ' +
    '(camera actions also accept a focused PCB 3D preview tab). ' +
    'View state only; reads back where a getter exists, otherwise reports verified=false.',
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  risk: 'low',
  confirmWrite: false,
  sideEffect: 'local-state-write',
  group: 'pcb-write',
  version: '1.0.0',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  inputSchema: viewInput,
  outputSchema: viewOutput,
  handler: async (ctx, input) => handlePcbView(ctx, input),
};

/** Selection read/select/cross-probe and PCB view-state tools. */
export function registerEditorViewTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register(getSelectionTool);
  registry.register(selectTool);
  registry.register(pcbViewTool);
}
