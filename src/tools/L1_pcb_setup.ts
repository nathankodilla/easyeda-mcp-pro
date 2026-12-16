import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  NATIVE_API_CONTRACT,
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  isTargetGuardRefusal,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type WriteOutcome,
} from './native-call.js';
import { currentPcbProjectId } from './L1_pcb_primitives.js';
import {
  DANGLING_GROUP_HINT,
  UNGROUPED_DANGLING_HINT,
  admitPcbWriter,
  isPcbCommandGroupError,
  type PcbWriterAdmission,
} from './pcb-command-group.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import {
  NET_GROUP_PATHS,
  buildFanoutOptions,
  checkClearRoutingReadBack,
  checkCopperLayerReadBack,
  checkCustomLayerReadBack,
  checkDiffPairReadBack,
  checkFanoutReadBack,
  checkNetGroupReadBack,
  copperLayerState,
  countCopperTrackRows,
  customLayers,
  freshCustomLayerProblems,
  normalizeDiffPairs,
  normalizeCopperLayerCount,
  normalizeLayers,
  normalizeNetGroups,
  planDiffPairSteps,
  planNetGroupSteps,
  preflightCopperLayerChange,
  preflightCustomLayer,
  preflightDiffPair,
  preflightFanout,
  preflightNetGroup,
  validateCopperLayerTarget,
  type CopperLayerState,
  type DiffPairItem,
  type DiffPairRequest,
  type FanoutRequest,
  type LayerItem,
  type NativeStepPlan,
  type NetGroupItem,
  type NetGroupKind,
  type NetGroupRequest,
  type RoutingCounts,
} from '../pcb-layout/net-group-plan.js';

/** Bridge timeout for native calls that can be slow (layer rebuild, fanout, clear routing). */
const SLOW_NATIVE_TIMEOUT_MS = 60_000;

// ── shared output contract ──────────────────────────────────────────────────

const plannedStepSchema = z.object({ path: z.string(), args: z.array(z.unknown()) });

const setupOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  plan: z
    .array(plannedStepSchema)
    .describe('Ordered native calls this request maps to (placeholders for dependent values).'),
  preflight: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
});
type SetupOutput = z.infer<typeof setupOutputSchema>;

const modeField = z
  .enum(['preview', 'apply'])
  .default('preview')
  .describe('preview reads state and validates only; apply writes and needs confirmWrite=true.');
const confirmField = z
  .literal(true)
  .optional()
  .describe('Must be the literal boolean true to allow mode=apply.');

// ── shared write runner ─────────────────────────────────────────────────────

/** The PCB every native call of one tool invocation is pinned to. */
type PinTarget = Pick<PinnedTargetDocument, 'uuid' | 'documentType'>;

interface SetupStep<S = unknown> {
  path: string;
  args: (previous: unknown[]) => unknown[];
  /** True when the native return value counts as acknowledged (false/undefined never does). */
  accept: (result: unknown) => boolean;
  timeoutMs?: number;
  /**
   * Optional check run before this step is dispatched (after the earlier steps were
   * acknowledged). A returned problem, or any throw (a timeout stays typed), stops the run
   * with nothing sent for this step: a dependent mutation never runs on unproven input.
   */
  gate?: (ctx: ToolContext, target: PinTarget, previous: unknown[], before: S) => Promise<string[]>;
}

interface SetupOp<S> {
  mode: 'preview' | 'apply';
  /** Problems detectable without any bridge call; checked first. */
  staticProblems: string[];
  /** Every read carries the pinned PCB UUID (extension focused-document guard). */
  readState: (ctx: ToolContext, target: PinTarget) => Promise<S>;
  /**
   * Optional diagnostic read after a bridge timeout. It must issue exactly ONE native call;
   * without it a timed-out write gets no read-back at all (the outcome is unknown anyway).
   */
  timeoutReadState?: (ctx: ToolContext, target: PinTarget) => Promise<S>;
  /** Problems detectable from the before-state. */
  preflight: (before: S) => string[];
  steps: SetupStep<S>[];
  /** Read-back mismatches between the request and the after-state (empty = verified). */
  check: (before: S, after: S, results: unknown[]) => string[];
  summarize: (state: S) => unknown;
}

function renderPlan<S>(steps: readonly SetupStep<S>[]): NativeStepPlan[] {
  return steps.map((step) => ({ path: step.path, args: step.args([]) }));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stable "CODE: message" string for a bridge/native failure. */
function describeError(err: unknown, where: string): string {
  if (isNativeUnavailable(err)) {
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime or extension build. ${errorText(err)}`;
  }
  if (isBridgeNotSent(err)) {
    return `BRIDGE_NOT_SENT: ${errorText(err)} The request did not reach EasyEDA.`;
  }
  if (isTargetDocumentError(err)) return errorText(err);
  if (isTargetGuardRefusal(err)) {
    return `${bridgeErrorCode(err)}: ${errorText(err)}. Refused by the focused-document guard before ${where} ran; no write attempted.`;
  }
  if (isBridgeTimeout(err)) {
    return `BRIDGE_TIMEOUT: ${where} timed out; the native outcome is unknown. Read state back before any retry. It was not retried.`;
  }
  if (bridgeErrorCode(err) === 'NATIVE_RESULT_INVALID') {
    return `NATIVE_RESULT_INVALID: ${errorText(err)}`;
  }
  return `NATIVE_CALL_FAILED: ${where}: ${errorText(err)}`;
}

function buildOutput(
  op: { mode: 'preview' | 'apply' },
  plan: NativeStepPlan[],
  problems: readonly string[],
  envelope: Parameters<typeof nativeWriteEnvelope>[0],
): SetupOutput {
  return {
    ...nativeWriteEnvelope(envelope),
    plan,
    preflight: { ok: problems.length === 0, problems: [...problems] },
  };
}

export interface StepRun {
  results: unknown[];
  /** 'gated': the step's gate stopped the run before it was dispatched. */
  failure?: { index: number; kind: 'rejected' | 'threw' | 'gated'; error: unknown };
}

/** The gate's verdict: undefined to proceed, otherwise the error that stopped the run. */
async function runGate<S>(
  ctx: ToolContext,
  step: SetupStep<S>,
  target: PinTarget,
  results: unknown[],
  before: S,
): Promise<unknown> {
  if (!step.gate) return undefined;
  try {
    const problems = await step.gate(ctx, target, results, before);
    return problems.length > 0 ? problems.join(' ') : undefined;
  } catch (error) {
    return error;
  }
}

async function executeSteps<S>(
  ctx: ToolContext,
  steps: readonly SetupStep<S>[],
  target: PinTarget,
  before: S,
): Promise<StepRun> {
  const results: unknown[] = [];
  for (const [index, step] of steps.entries()) {
    const stopped = await runGate(ctx, step, target, results, before);
    if (stopped !== undefined)
      return { results, failure: { index, kind: 'gated', error: stopped } };
    try {
      const result = await callNative(
        ctx,
        step.path,
        step.args(results),
        pinnedNativeOptions(
          target,
          step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {},
        ),
      );
      results.push(result);
      if (!step.accept(result)) {
        return { results, failure: { index, kind: 'rejected', error: result } };
      }
    } catch (error) {
      return { results, failure: { index, kind: 'threw', error } };
    }
  }
  return { results };
}

/** Post-write read; `timedOut` keeps a read-back timeout typed instead of "no state". */
interface ReadAfter<S> {
  state?: S;
  error?: string;
  timedOut?: boolean;
}

async function readAfter<S>(
  ctx: ToolContext,
  read: (ctx: ToolContext, target: PinTarget) => Promise<S>,
  target: PinTarget,
): Promise<ReadAfter<S>> {
  try {
    return { state: await read(ctx, target) };
  } catch (error) {
    return { error: describeError(error, 'read-back'), timedOut: isBridgeTimeout(error) };
  }
}

export const SETUP_TIMEOUT_READ_SKIPPED =
  'READ_BACK_SKIPPED: the write timed out, so no multi-call read-back was made; read the state before any retry.';

/** One read-back, never a retry; a timeout gets at most one single-call diagnostic read. */
function readAfterRun<S>(
  ctx: ToolContext,
  op: SetupOp<S>,
  target: PinTarget,
  run: StepRun,
): Promise<ReadAfter<S>> {
  if (notSent(run)) return Promise.resolve({});
  const failure = run.failure;
  // A timed-out write or gate read stops all further multi-call reads.
  if (failure === undefined || failure.kind === 'rejected' || !isBridgeTimeout(failure.error)) {
    return readAfter(ctx, op.readState, target);
  }
  return op.timeoutReadState
    ? readAfter(ctx, op.timeoutReadState, target)
    : Promise.resolve({ error: SETUP_TIMEOUT_READ_SKIPPED });
}

function failureMessage<S>(step: SetupStep<S>, run: StepRun): string {
  const failure = run.failure;
  if (!failure) return '';
  if (failure.kind === 'threw') return describeError(failure.error, step.path);
  if (failure.kind === 'gated') {
    const why =
      typeof failure.error === 'string'
        ? failure.error
        : describeError(failure.error, `the check before ${step.path}`);
    return `WRITE_STOPPED: ${step.path} was not sent: ${why}`;
  }
  return `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(failure.error) ?? 'undefined'} instead of an acknowledgement.`;
}

/** The write definitely never reached the native layer. */
function notSent(run: StepRun): boolean {
  const failure = run.failure;
  return (
    failure !== undefined &&
    failure.kind === 'threw' &&
    failure.index === 0 &&
    (isBridgeNotSent(failure.error) ||
      isNativeUnavailable(failure.error) ||
      isTargetGuardRefusal(failure.error))
  );
}

/**
 * not_applied only when native explicitly refused (false/undefined/no acknowledgement) AND
 * the post-state was read and deep-equals the pre-state. Anything else (unreadable
 * post-state, any change, a timeout or native exception whose job may still land) is
 * unknown; the caller reports both states. Exported for unit tests.
 */
export function failureOutcome<S>(run: StepRun, before: S, after: S | undefined): WriteOutcome {
  if (notSent(run)) return 'not_attempted';
  if (after === undefined || run.failure?.kind !== 'rejected') return 'unknown';
  return isDeepStrictEqual(before, after) ? 'not_applied' : 'unknown';
}

function applyFailure<S>(
  op: SetupOp<S>,
  run: StepRun,
  before: S,
  after: ReadAfter<S>,
  plan: NativeStepPlan[],
): SetupOutput {
  const failure = run.failure as NonNullable<StepRun['failure']>;
  const step = op.steps[failure.index] as SetupStep<S>;
  const errors = [failureMessage(step, run)];
  if (failure.index > 0) {
    errors.push(
      `PARTIAL_WRITE: ${failure.index} of ${op.steps.length} native call(s) were acknowledged before the failure; inspect read-back.`,
    );
  }
  if (after.error) errors.push(after.error);
  return buildOutput(op, plan, [], {
    mode: 'apply',
    writeOutcome: failureOutcome(run, before, after.state),
    readBack: {
      before: op.summarize(before),
      ...(after.state !== undefined ? { after: op.summarize(after.state) } : {}),
      results: run.results,
    },
    errors,
  });
}

function applySuccess<S>(
  op: SetupOp<S>,
  run: StepRun,
  before: S,
  after: ReadAfter<S>,
  plan: NativeStepPlan[],
): SetupOutput {
  if (after.state === undefined) {
    // A timed-out read-back leaves the post-state unknown even after an acknowledgement.
    return buildOutput(op, plan, [], {
      mode: 'apply',
      writeOutcome: after.timedOut ? 'unknown' : 'applied',
      verified: false,
      readBack: { before: op.summarize(before), results: run.results },
      errors: [`READ_BACK_FAILED: ${after.error ?? 'no state'} Native acknowledged the write.`],
    });
  }
  const mismatches = op.check(before, after.state, run.results);
  return buildOutput(op, plan, [], {
    mode: 'apply',
    writeOutcome: mismatches.length === 0 ? 'applied' : 'unknown',
    verified: mismatches.length === 0,
    readBack: {
      before: op.summarize(before),
      after: op.summarize(after.state),
      results: run.results,
    },
    errors: mismatches.map((m) => `READ_BACK_MISMATCH: ${m}`),
  });
}

async function runAndVerify<S>(
  ctx: ToolContext,
  op: SetupOp<S>,
  before: S,
  plan: NativeStepPlan[],
  target: PinTarget,
): Promise<SetupOutput> {
  const run = await executeSteps(ctx, op.steps, target, before);
  // One read-back, never a retry: a timeout or native error may follow a committed write.
  const after = await readAfterRun(ctx, op, target, run);
  return run.failure
    ? applyFailure(op, run, before, after, plan)
    : applySuccess(op, run, before, after, plan);
}

/**
 * An unknown verdict leaves the joined user group dangling, or (ungrouped) records an
 * 'ungrouped-write' dangling marker so no begin can absorb a late write.
 */
function settleSetup(admission: PcbWriterAdmission, out: SetupOutput, what: string): SetupOutput {
  if (out.writeOutcome !== 'unknown') return out;
  if (!admission.settleAmbiguous(`${what} outcome unknown`)) return out;
  const hint = admission.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  return { ...out, errors: [...out.errors, `COMMAND_GROUP_DANGLING: ${hint}`] };
}

/**
 * Shared PCB writer admission (pcb-command-group.ts), taken synchronously right before the
 * first native write and held through the read-back and the settlement of an ambiguous
 * verdict. Refused (nothing sent) while a dangling, internal, closing or in-flight group
 * holds the PCB; joins an open user group under a reservation of that generation.
 */
async function applyOp<S>(
  ctx: ToolContext,
  op: SetupOp<S>,
  before: S,
  plan: NativeStepPlan[],
  target: PinTarget,
): Promise<SetupOutput> {
  let admission: PcbWriterAdmission;
  try {
    admission = admitPcbWriter(target.uuid);
  } catch (error) {
    if (!isPcbCommandGroupError(error)) throw error;
    return refusal(op, plan, [`${error.code}: ${error.message}`]);
  }
  const what = op.steps[0]?.path ?? 'PCB setup write';
  try {
    return settleSetup(admission, await runAndVerify(ctx, op, before, plan, target), what);
  } catch (error) {
    admission.settleAmbiguous(`${what} failed: ${errorText(error)}`);
    throw error;
  } finally {
    admission.release();
  }
}

function refusal<S>(
  op: SetupOp<S>,
  plan: NativeStepPlan[],
  problems: string[],
  readBack?: unknown,
): SetupOutput {
  return buildOutput(op, plan, problems, {
    mode: op.mode,
    writeOutcome: 'not_attempted',
    ...(readBack !== undefined ? { readBack } : {}),
    errors: problems,
  });
}

/**
 * Pin the target PCB before the first bridge call (preview reads state too), then run.
 * `raw` is the unparsed handler input: the registry's expectedPcbUuid control is stripped
 * by the domain schema, so it is read from there.
 */
async function runSetupOp<S>(ctx: ToolContext, op: SetupOp<S>, raw: unknown): Promise<SetupOutput> {
  const plan = renderPlan(op.steps);
  if (op.staticProblems.length > 0) return refusal(op, plan, op.staticProblems);
  let target: PinTarget;
  let before: S;
  try {
    target = await pinTargetDocument(ctx, raw, 'pcb');
    before = await op.readState(ctx, target);
  } catch (error) {
    return refusal(op, plan, [describeError(error, 'pre-write state read')]);
  }
  const problems = op.preflight(before);
  const summary = { before: op.summarize(before) };
  if (problems.length > 0) return refusal(op, plan, problems, summary);
  if (op.mode === 'preview') {
    return buildOutput(op, plan, [], {
      mode: 'preview',
      writeOutcome: 'not_attempted',
      readBack: summary,
      errors: [],
    });
  }
  return applyOp(ctx, op, before, plan, target);
}

function applyGate(mode: 'preview' | 'apply', confirm: true | undefined): string[] {
  return mode === 'apply' && confirm !== true
    ? ['CONFIRM_WRITE_REQUIRED: mode=apply needs confirmWrite=true.']
    : [];
}

// ── native state readers ────────────────────────────────────────────────────

function invalidResult(path: string): Error {
  return Object.assign(new Error(`${path} returned an unexpected shape.`), {
    code: 'NATIVE_RESULT_INVALID',
  });
}

async function readLayers(ctx: ToolContext, target: PinTarget): Promise<LayerItem[]> {
  const layers = normalizeLayers(
    await callNative(ctx, 'PCB_Layer.getAllLayers', [], pinnedNativeOptions(target)),
  );
  if (!layers) throw invalidResult('PCB_Layer.getAllLayers');
  return layers;
}

const COPPER_COUNT_PATH = 'PCB_Layer.getTheNumberOfCopperLayers';

/** `getTheNumberOfCopperLayers` is @alpha: ONLY a genuinely missing method (capability
 * unavailable) falls back to counting enabled SIGNAL/PLANE copper layers from the layer
 * list. A malformed reply (null, non-integer, out of range) is NATIVE_RESULT_INVALID, and a
 * timeout, guard refusal or native throw propagates typed: none is a capability gap, so no
 * fallback, no further native call and (in preflight) no write follows it. */
async function readNativeCopperCount(
  ctx: ToolContext,
  target: PinTarget,
): Promise<number | undefined> {
  let raw: unknown;
  try {
    raw = await callNative(ctx, COPPER_COUNT_PATH, [], pinnedNativeOptions(target));
  } catch (error) {
    if (!isNativeUnavailable(error)) throw error;
    return undefined;
  }
  const count = normalizeCopperLayerCount(raw);
  if (count === undefined) throw invalidResult(COPPER_COUNT_PATH);
  return count;
}

async function readCopperLayerState(
  ctx: ToolContext,
  target: PinTarget,
): Promise<CopperLayerState> {
  const layers = await readLayers(ctx, target);
  return copperLayerState(layers, await readNativeCopperCount(ctx, target));
}

/** Single-call diagnostic after a timeout: the count derived from the layer list only. */
async function readCopperLayerStateAfterTimeout(
  ctx: ToolContext,
  target: PinTarget,
): Promise<CopperLayerState> {
  return copperLayerState(await readLayers(ctx, target), undefined);
}

async function readNetNames(ctx: ToolContext, target: PinTarget): Promise<string[]> {
  const opts = pinnedNativeOptions(target);
  let raw: unknown;
  try {
    raw = await callNative(ctx, 'PCB_Net.getAllNetsName', [], opts);
  } catch (error) {
    if (!isNativeUnavailable(error)) throw error;
    raw = await callNative(ctx, 'PCB_Net.getAllNetName', [], opts);
  }
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string')) {
    throw invalidResult('PCB_Net.getAllNetsName');
  }
  return raw as string[];
}

async function readNetGroups(
  ctx: ToolContext,
  kind: NetGroupKind,
  target: PinTarget,
): Promise<NetGroupItem[]> {
  const path = NET_GROUP_PATHS[kind].list;
  const groups = normalizeNetGroups(await callNative(ctx, path, [], pinnedNativeOptions(target)));
  if (!groups) throw invalidResult(path);
  return groups;
}

async function readDiffPairs(ctx: ToolContext, target: PinTarget): Promise<DiffPairItem[]> {
  const path = 'PCB_Drc.getAllDifferentialPairs';
  const pairs = normalizeDiffPairs(await callNative(ctx, path, [], pinnedNativeOptions(target)));
  if (!pairs) throw invalidResult(path);
  return pairs;
}

function totalOf(value: unknown, method: string): number {
  const total = (value as { total?: unknown } | null)?.total;
  if (typeof total !== 'number') throw invalidResult(method);
  return total;
}

const TRACK_PAGE_SIZE = 1_000;
/** Upper bound on line rows enumerated for a copper count; larger boards fail closed. */
const MAX_TRACK_ROWS = 50_000;

function trackPage(value: unknown): { total: number; items: unknown[] } {
  const items = (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw invalidResult('pcb.listTracks');
  return { total: totalOf(value, 'pcb.listTracks'), items };
}

/** Copper track segments only: pcb.listTracks lists every PCB_PrimitiveLine, including
 * silkscreen, board-outline and document lines, so rows are paged and filtered by layer. */
async function countCopperTracks(
  ctx: ToolContext,
  projectId: string,
  target: PinTarget,
): Promise<number> {
  let copper = 0;
  let seen = 0;
  let total: number | undefined;
  while (total === undefined || seen < total) {
    const params = withPinnedTarget({ projectId, limit: TRACK_PAGE_SIZE, offset: seen }, target);
    const page = trackPage(await ctx.bridge.call<typeof params, unknown>('pcb.listTracks', params));
    if (total !== undefined && page.total !== total) {
      throw invalidResult('pcb.listTracks (total changed across pages)');
    }
    total = page.total;
    if (total > MAX_TRACK_ROWS) throw invalidResult(`pcb.listTracks (over ${MAX_TRACK_ROWS} rows)`);
    if (page.items.length === 0 && seen < total) throw invalidResult('pcb.listTracks (short page)');
    copper += countCopperTrackRows(page.items);
    seen += page.items.length;
  }
  return copper;
}

/** The extension rejects pcb.list* reads that do not name the focused project. */
async function readRoutingCounts(
  ctx: ToolContext,
  target: PinTarget,
  projectId?: string,
): Promise<RoutingCounts> {
  const scope = projectId ?? (await currentPcbProjectId(ctx, pinnedNativeOptions(target)));
  const page = withPinnedTarget({ projectId: scope, limit: 1, offset: 0 }, target);
  const tracks = await countCopperTracks(ctx, scope, target);
  // Vias are always copper (multi-layer), so the native total is the copper count.
  const vias = await ctx.bridge.call<typeof page, unknown>('pcb.listVias', page);
  return { tracks, vias: totalOf(vias, 'pcb.listVias') };
}

// ── tool 1: copper layer count ──────────────────────────────────────────────

const copperLayerInput = z.object({
  mode: modeField,
  layerCount: z
    .number()
    .int()
    .min(2)
    .max(32)
    .describe('Target copper layer count: an even number from 2 to 32.'),
  allowReduction: z
    .boolean()
    .default(false)
    .describe('Must be true to lower the count; reducing can discard inner copper layers.'),
  confirmWrite: confirmField,
});

function copperLayerOp(input: z.infer<typeof copperLayerInput>): SetupOp<CopperLayerState> {
  const target = input.layerCount;
  return {
    mode: input.mode,
    staticProblems: [
      ...validateCopperLayerTarget(target),
      ...applyGate(input.mode, input.confirmWrite),
    ],
    readState: readCopperLayerState,
    timeoutReadState: readCopperLayerStateAfterTimeout,
    preflight: (state) =>
      preflightCopperLayerChange(state.copperLayerCount, target, input.allowReduction),
    steps: [
      {
        path: 'PCB_Layer.setTheNumberOfCopperLayers',
        args: () => [target],
        accept: (r) => r === true,
        timeoutMs: SLOW_NATIVE_TIMEOUT_MS,
      },
    ],
    check: (_before, after) => checkCopperLayerReadBack(target, after),
    summarize: (state) => ({
      copperLayerCount: state.copperLayerCount,
      copperLayerCountSource: state.source,
      layerCount: state.layers.length,
    }),
  };
}

// ── tool 2: custom layer ────────────────────────────────────────────────────

const customLayerInput = z.object({
  mode: modeField,
  name: z.string().trim().min(1).max(64).optional().describe('Optional name for the new layer.'),
  confirmWrite: confirmField,
});

/**
 * Before the rename touches the id addCustomLayer returned: the id must be a well-formed
 * custom layer id absent from the baseline (checked first, with no native call), and a
 * fresh layer read must show it as a CUSTOM layer. A stale or malformed id is never renamed.
 */
async function freshCustomLayerGate(
  ctx: ToolContext,
  target: PinTarget,
  previous: unknown[],
  before: LayerItem[],
): Promise<string[]> {
  const stale = freshCustomLayerProblems(before, previous[0]);
  if (stale.length > 0) return stale.map((p) => `CREATE_NOT_FRESH: ${p}`);
  const current = await readLayers(ctx, target);
  return freshCustomLayerProblems(before, previous[0], current).map(
    (p) => `CREATED_LAYER_UNREADABLE: ${p}`,
  );
}

function customLayerSteps(name: string | undefined): SetupStep<LayerItem[]>[] {
  const steps: SetupStep<LayerItem[]>[] = [
    {
      path: 'PCB_Layer.addCustomLayer',
      args: () => [],
      accept: (r) => typeof r === 'number',
    },
  ];
  if (name !== undefined) {
    steps.push({
      path: 'PCB_Layer.modifyLayer',
      args: (prev) => [prev[0] ?? '<new layer id>', { name }],
      // The d.ts types the return as boolean, its doc text as the modified item.
      accept: (r) => r !== false && r !== null && r !== undefined,
      gate: freshCustomLayerGate,
    });
  }
  return steps;
}

function customLayerOp(input: z.infer<typeof customLayerInput>): SetupOp<LayerItem[]> {
  return {
    mode: input.mode,
    staticProblems: applyGate(input.mode, input.confirmWrite),
    readState: readLayers,
    timeoutReadState: readLayers,
    preflight: (layers) => preflightCustomLayer(input.name, layers),
    steps: customLayerSteps(input.name),
    check: (before, after, results) =>
      checkCustomLayerReadBack(before, after, results[0], input.name),
    summarize: (layers) => ({
      layerCount: layers.length,
      customLayers: customLayers(layers).map((l) => ({ id: l.id, name: l.name })),
    }),
  };
}

// ── tools 3 + 5: net classes and equal-length groups ────────────────────────

const colorSchema = z
  .object({
    r: z.number().int().min(0).max(255),
    g: z.number().int().min(0).max(255),
    b: z.number().int().min(0).max(255),
    alpha: z.number().min(0).max(1),
  })
  .nullable()
  .optional()
  .describe('Display color for create; omitted means no color.');

const netNameList = z.array(z.string().trim().min(1).max(256)).max(1000);

const netGroupInput = z.object({
  mode: modeField,
  action: z.enum(['create', 'delete', 'rename', 'add_nets', 'remove_nets']),
  name: z.string().trim().min(1).max(128).describe('Existing group name (new name for create).'),
  newName: z.string().trim().min(1).max(128).optional().describe('Required for rename.'),
  nets: netNameList
    .optional()
    .describe('Net names: members for create, nets to add or remove otherwise.'),
  color: colorSchema,
  confirmWrite: confirmField,
});

interface NetGroupState {
  groups: NetGroupItem[];
  nets: string[];
}

function netGroupOp(
  kind: NetGroupKind,
  input: z.infer<typeof netGroupInput>,
): SetupOp<NetGroupState> {
  const req: NetGroupRequest = { kind, ...input };
  return {
    mode: input.mode,
    staticProblems: applyGate(input.mode, input.confirmWrite),
    readState: async (ctx, target) => ({
      groups: await readNetGroups(ctx, kind, target),
      nets: await readNetNames(ctx, target),
    }),
    preflight: (s) => preflightNetGroup(req, s.groups, s.nets),
    steps: planNetGroupSteps(req).map((planned) => ({
      path: planned.path,
      args: () => planned.args,
      accept: (r) => r === true,
    })),
    check: (before, after) => checkNetGroupReadBack(req, before.groups, after.groups),
    summarize: (s) => ({ groups: s.groups, netCount: s.nets.length }),
  };
}

// ── tool 4: differential pairs ──────────────────────────────────────────────

const diffPairInput = z.object({
  mode: modeField,
  action: z.enum(['create', 'delete', 'rename', 'set_nets']),
  name: z.string().trim().min(1).max(128),
  newName: z.string().trim().min(1).max(128).optional().describe('Required for rename.'),
  positiveNet: z.string().trim().min(1).max(256).optional(),
  negativeNet: z.string().trim().min(1).max(256).optional(),
  confirmWrite: confirmField,
});

interface DiffPairState {
  pairs: DiffPairItem[];
  nets: string[];
}

function diffPairOp(input: z.infer<typeof diffPairInput>): SetupOp<DiffPairState> {
  const req: DiffPairRequest = input;
  return {
    mode: input.mode,
    staticProblems: applyGate(input.mode, input.confirmWrite),
    readState: async (ctx, target) => ({
      pairs: await readDiffPairs(ctx, target),
      nets: await readNetNames(ctx, target),
    }),
    preflight: (s) => preflightDiffPair(req, s.pairs, s.nets),
    steps: planDiffPairSteps(req).map((planned) => ({
      path: planned.path,
      args: () => planned.args,
      accept: (r) => r === true,
    })),
    check: (before, after) => checkDiffPairReadBack(req, before.pairs, after.pairs),
    summarize: (s) => ({ pairs: s.pairs, netCount: s.nets.length }),
  };
}

// ── tool 6: fanout ──────────────────────────────────────────────────────────

const FANOUT_TYPES = [
  'BGA',
  'ViaInPad',
  'Top',
  'Bottom',
  'Left',
  'Right',
  'UpperLeft',
  'LowerLeft',
  'UpperRight',
  'LowerRight',
  'Outward',
  'Inward',
  'OutOrIn',
] as const;

const fanoutInput = z.object({
  mode: modeField,
  componentIds: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(64)
    .describe('PCB component primitive ids from the PCB component list.'),
  fanoutType: z.enum(FANOUT_TYPES),
  operationType: z.enum(['Add', 'Remove']).optional().describe('Native default is Add.'),
  bgaFanoutDirect: z.enum(['45', '90']).optional(),
  viaPadSpacingType: z.enum(['PadCenter', 'Custom']).optional(),
  viaPadSpacing: z.number().positive().optional().describe('Native units; for Custom spacing.'),
  minChannelSpace: z.number().positive().optional(),
  includeNoNet: z.boolean().optional(),
  fanoutOuter2Rows: z.boolean().optional(),
  ignoreDRC: z.boolean().optional(),
  track: z
    .object({
      widthRuleType: z.enum(['FollowRule', 'Custom']),
      width: z.number().positive().optional(),
    })
    .optional(),
  via: z
    .object({
      type: z.enum(['Through', 'Blind']),
      blindName: z.string().trim().min(1).optional(),
      sizeType: z.enum(['FollowRule', 'Custom']),
      outsideDiameter: z.number().positive().optional(),
      insideDiameter: z.number().positive().optional(),
    })
    .optional(),
  confirmWrite: confirmField,
});

interface FanoutState {
  counts: RoutingCounts;
  componentIds: string[];
}

async function readComponentIds(
  ctx: ToolContext,
  projectId: string,
  target: PinTarget,
): Promise<string[]> {
  const params = withPinnedTarget({ projectId }, target);
  const reply = await ctx.bridge.call<typeof params, unknown>('pcb.listComponents', params);
  const items = (reply as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw invalidResult('pcb.listComponents');
  // A short page, blank or repeated identity makes the inventory unreadable, never shorter.
  if (totalOf(reply, 'pcb.listComponents') !== items.length) {
    throw invalidResult('pcb.listComponents (incomplete inventory)');
  }
  const ids = items.map((item) => (item as { primitiveId?: unknown } | null)?.primitiveId);
  if (!ids.every((id): id is string => typeof id === 'string' && id !== '')) {
    throw invalidResult('pcb.listComponents (blank primitiveId)');
  }
  if (new Set(ids).size !== ids.length) {
    throw invalidResult('pcb.listComponents (duplicated primitiveId)');
  }
  return ids;
}

function fanoutAccepted(result: unknown): boolean {
  return (result as { accepted?: unknown } | null)?.accepted === true;
}

function fanoutOp(input: z.infer<typeof fanoutInput>): SetupOp<FanoutState> {
  const { mode, confirmWrite, ...rest } = input;
  const req: FanoutRequest = rest;
  const options = buildFanoutOptions(req);
  return {
    mode,
    staticProblems: applyGate(mode, confirmWrite),
    readState: async (ctx, target) => {
      const projectId = await currentPcbProjectId(ctx, pinnedNativeOptions(target));
      return {
        counts: await readRoutingCounts(ctx, target, projectId),
        componentIds: await readComponentIds(ctx, projectId, target),
      };
    },
    preflight: (s) => preflightFanout(req, s.componentIds),
    steps: [
      {
        path: 'PCB_Document.fanout',
        args: () => [options],
        accept: fanoutAccepted,
        timeoutMs: SLOW_NATIVE_TIMEOUT_MS,
      },
    ],
    check: (before, after) =>
      checkFanoutReadBack(req.operationType ?? 'Add', before.counts, after.counts),
    summarize: (s) => ({ ...s.counts, componentCount: s.componentIds.length }),
  };
}

// ── tool 7: clear routing ───────────────────────────────────────────────────

const clearRoutingInput = z.object({
  mode: modeField,
  scope: z
    .literal('all')
    .default('all')
    .describe(
      'Only all is exposed: the native net and connection scopes act on a prior editor selection.',
    ),
  acknowledgeRoutingLoss: z
    .literal(true)
    .optional()
    .describe('Must be true for mode=apply: all routed tracks and vias may be removed.'),
  confirmWrite: confirmField,
});

function clearRoutingOp(input: z.infer<typeof clearRoutingInput>): SetupOp<RoutingCounts> {
  const staticProblems = applyGate(input.mode, input.confirmWrite);
  if (input.mode === 'apply' && input.acknowledgeRoutingLoss !== true) {
    staticProblems.push(
      'ACKNOWLEDGEMENT_REQUIRED: mode=apply removes routing and needs acknowledgeRoutingLoss=true.',
    );
  }
  return {
    mode: input.mode,
    staticProblems,
    readState: (ctx, target) => readRoutingCounts(ctx, target),
    preflight: (c) =>
      c.tracks === 0 && c.vias === 0 ? ['NOTHING_TO_CLEAR: no tracks or vias exist.'] : [],
    steps: [
      {
        path: 'PCB_Document.clearRouting',
        args: () => ['all'],
        accept: (r) => r === true,
        timeoutMs: SLOW_NATIVE_TIMEOUT_MS,
      },
    ],
    check: (before, after) => checkClearRoutingReadBack(before, after),
    summarize: (c) => ({ ...c }),
  };
}

// ── registration ────────────────────────────────────────────────────────────

type SetupRegistry = Pick<ToolRegistry, 'register'>;

interface SetupToolMeta {
  name: string;
  title: string;
  description: string;
  risk: 'medium' | 'high';
  destructive: boolean;
}

function registerSetupTool<I extends z.ZodType>(
  registry: SetupRegistry,
  meta: SetupToolMeta,
  inputSchema: I,
  run: (ctx: ToolContext, input: z.infer<I>, raw: unknown) => Promise<SetupOutput>,
): void {
  const definition: ToolDefinition<I, typeof setupOutputSchema> = {
    name: meta.name,
    title: meta.title,
    description: meta.description,
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: meta.risk,
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: meta.destructive,
      idempotentHint: false,
    },
    inputSchema,
    outputSchema: setupOutputSchema,
    handler: async (ctx, input) => run(ctx, inputSchema.parse(input) as z.infer<I>, input),
  };
  registry.register(definition);
}

function registerLayerTools(registry: SetupRegistry): void {
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_set_copper_layer_count',
      title: 'Set PCB copper layer count',
      description:
        `Preview or apply the PCB copper layer count (even, 2 to 32) via ${NATIVE_API_CONTRACT}. ` +
        'Lowering the count can discard inner copper and needs allowReduction. Apply needs ' +
        'confirmWrite, then compares layer read-back.',
      risk: 'high',
      destructive: true,
    },
    copperLayerInput,
    (ctx, input, raw) => runSetupOp(ctx, copperLayerOp(input), raw),
  );
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_add_custom_layer',
      title: 'Add PCB custom layer',
      description:
        'Preview or apply adding one custom PCB layer, optionally named. Apply needs confirmWrite ' +
        'and checks the layer list afterwards. Fails when the custom layer limit or the name is taken.',
      risk: 'medium',
      destructive: false,
    },
    customLayerInput,
    (ctx, input, raw) => runSetupOp(ctx, customLayerOp(input), raw),
  );
}

function registerGroupTools(registry: SetupRegistry): void {
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_manage_net_class',
      title: 'Manage PCB net classes',
      description:
        'Preview or apply create, delete, rename, add_nets or remove_nets on a PCB net class. ' +
        'Net names are checked against the board first. Apply needs confirmWrite and compares ' +
        'the net class list afterwards.',
      risk: 'high',
      destructive: true,
    },
    netGroupInput,
    (ctx, input, raw) => runSetupOp(ctx, netGroupOp('net_class', input), raw),
  );
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_manage_differential_pair',
      title: 'Manage PCB differential pairs',
      description:
        'Preview or apply create, delete, rename or set_nets on a PCB differential pair. Net ' +
        'names are checked against the board first. Apply needs confirmWrite and compares ' +
        'the pair list afterwards.',
      risk: 'high',
      destructive: true,
    },
    diffPairInput,
    (ctx, input, raw) => runSetupOp(ctx, diffPairOp(input), raw),
  );
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_manage_equal_length_group',
      title: 'Manage PCB equal-length groups',
      description:
        'Preview or apply create, delete, rename, add_nets or remove_nets on a PCB equal-length ' +
        'net group. Net names are checked against the board first. Apply needs confirmWrite and ' +
        'compares the group list afterwards.',
      risk: 'high',
      destructive: true,
    },
    netGroupInput,
    (ctx, input, raw) => runSetupOp(ctx, netGroupOp('equal_length_group', input), raw),
  );
}

function registerRoutingTools(registry: SetupRegistry): void {
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_fanout',
      title: 'Fan out PCB component pads',
      description:
        'Preview or apply batch fanout of vias and stubs for listed PCB components. The native ' +
        'call only acknowledges a job, so read-back compares track and via totals. Apply needs ' +
        'confirmWrite; Remove deletes fanout copper.',
      risk: 'high',
      destructive: true,
    },
    fanoutInput,
    (ctx, input, raw) => runSetupOp(ctx, fanoutOp(input), raw),
  );
  registerSetupTool(
    registry,
    {
      name: 'easyeda_pcb_clear_routing',
      title: 'Clear all PCB routing',
      description:
        'Preview or apply removal of all routed tracks and vias on the focused PCB. Apply needs ' +
        'confirmWrite and acknowledgeRoutingLoss, and compares track and via totals before and ' +
        'after. Only the all scope is exposed; routing is not recoverable here.',
      risk: 'high',
      destructive: true,
    },
    clearRoutingInput,
    (ctx, input, raw) => runSetupOp(ctx, clearRoutingOp(input), raw),
  );
}

/** PCB layer, net-class, differential-pair, equal-length and routing setup tools. */
export function registerPcbSetupTools(registry: Pick<ToolRegistry, 'register'>): void {
  registerLayerTools(registry);
  registerGroupTools(registry);
  registerRoutingTools(registry);
}
