import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  buildAutoRoutingProps,
  idDiff,
  isTerminalJobState,
  jobIdOf,
  normalizeJobStatus,
  placementDiff,
  placementMap,
  routeDiff,
  summarizeJobSnapshot,
  validateAutoRoute,
  type AutoRouteRequest,
  type JobStatus,
  type PlacementMap,
  type RouteCounts,
} from '../pcb-layout/auto-job-plan.js';
import {
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import {
  applyGate,
  buildOpOutput,
  confirmField,
  describeError,
  invalidResult,
  isPinned,
  isRecord,
  modeField,
  nativeOpOutputSchema,
  pinOrRefuse,
  pinnedCall,
  refuseOp,
  refusedBeforeNative,
  runNativeOp,
  TIMEOUT_READ_SKIPPED,
  type OpFrame,
} from './native-op-runner.js';
import { isBridgeTimeout } from './native-call.js';
import { outcomeUnknown, runAdmittedWrite, tryAdmitPcbWriter } from './pcb-command-group.js';
import { currentPcbProjectId } from './L1_pcb_primitives.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';

/** startAutoRouting/startAutoLayout return a job handle immediately. */
const JOB_START_TIMEOUT_MS = 30_000;
/** Schematic autoRouting/autoLayout block until done. */
const SCHEMATIC_ARRANGE_TIMEOUT_MS = 180_000;
const LIST_TIMEOUT_MS = 60_000;

const jobOutputSchema = nativeOpOutputSchema.extend({
  job: z.unknown().optional().describe('Job handle, status or bounded log snapshot.'),
  diff: z.unknown().optional().describe('Before/after board diff for a terminal job.'),
});
type JobOutput = z.infer<typeof jobOutputSchema>;

const arrangeOutputSchema = nativeOpOutputSchema.extend({
  backup: z
    .object({
      requested: z.boolean(),
      pageUuid: z.string().optional(),
      verified: z.boolean(),
      /** Whether copySchematicPage changed the design: none (refused before native or not
       * called), applied (a new page read back in the source schematic) or unknown (timeout,
       * no UUID, a UUID that existed before the copy, or an unverifiable copy). */
      mutation: z.enum(['none', 'applied', 'unknown']).optional(),
      error: z.string().optional(),
      warning: z.string().optional(),
    })
    .optional(),
  diff: z.unknown().optional(),
});
type ArrangeOutput = z.infer<typeof arrangeOutputSchema>;

// ── PCB baselines (server memory, keyed by job id) ──────────────────────────

interface JobBaseline {
  kind: 'route' | 'layout';
  pcbUuid: string;
  route?: RouteCounts;
  layout?: PlacementMap;
}

const MAX_BASELINES = 32;
const baselines = new Map<string, JobBaseline>();

function rememberBaseline(jobId: string, baseline: JobBaseline): void {
  baselines.delete(jobId);
  baselines.set(jobId, baseline);
  while (baselines.size > MAX_BASELINES) {
    const oldest = baselines.keys().next().value as string;
    baselines.delete(oldest);
  }
}

/** Test hook: forget all recorded job baselines. */
export function resetAutoJobBaselinesForTests(): void {
  baselines.clear();
}

function listTotal(value: unknown, method: string): number {
  const total = (value as { total?: unknown } | null)?.total;
  if (typeof total !== 'number') throw invalidResult(method);
  return total;
}

async function projectOf(ctx: ToolContext, pin: PinnedTargetDocument): Promise<string> {
  return currentPcbProjectId(ctx, pinnedNativeOptions(pin));
}

/** All PCB line primitives (pcb.listTracks) and vias; totals only. */
async function readRouteCounts(ctx: ToolContext, pin: PinnedTargetDocument): Promise<RouteCounts> {
  const projectId = await projectOf(ctx, pin);
  const page = withPinnedTarget({ projectId, limit: 1, offset: 0 }, pin);
  const tracks = await ctx.bridge.call('pcb.listTracks', page);
  const vias = await ctx.bridge.call('pcb.listVias', page);
  return { tracks: listTotal(tracks, 'pcb.listTracks'), vias: listTotal(vias, 'pcb.listVias') };
}

/**
 * Rows of an unpaged component listing. An inventory is evidence only when complete: a reply
 * without an items array (the extension reports an unreadable native inventory that way, or
 * throws), an explicit incomplete marker, or a total that disagrees with the rows is unreadable,
 * never an empty board or page. Rows are validated by placementMap.
 */
function componentRows(reply: unknown, method: string): unknown[] {
  if (!isRecord(reply) || !Array.isArray(reply.items)) throw invalidResult(method);
  if (reply.complete === false || reply.readable === false) throw invalidResult(method);
  if (reply.total !== undefined && reply.total !== reply.items.length) throw invalidResult(method);
  return reply.items;
}

async function readPcbPlacements(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
): Promise<PlacementMap> {
  const projectId = await projectOf(ctx, pin);
  const reply = await ctx.bridge.call('pcb.listComponents', withPinnedTarget({ projectId }, pin), {
    timeoutMs: LIST_TIMEOUT_MS,
  });
  return placementMap(componentRows(reply, 'pcb.listComponents'));
}

async function readBaseline(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  kind: 'route' | 'layout',
): Promise<JobBaseline> {
  return kind === 'route'
    ? { kind, pcbUuid: pin.uuid, route: await readRouteCounts(ctx, pin) }
    : { kind, pcbUuid: pin.uuid, layout: await readPcbPlacements(ctx, pin) };
}

function summarizeBaseline(b: JobBaseline): unknown {
  return b.route ?? { componentCount: Object.keys(b.layout ?? {}).length };
}

function diffBaselines(before: JobBaseline, after: JobBaseline): unknown {
  return before.route && after.route
    ? routeDiff(before.route, after.route)
    : placementDiff(before.layout ?? {}, after.layout ?? {});
}

// ── easyeda_pcb_auto_job ────────────────────────────────────────────────────

const autoRouteProps = z.object({
  routingNets: z.array(z.string().trim().min(1).max(256)).max(5000).optional(),
  ignoreNets: z.array(z.string().trim().min(1).max(256)).max(5000).optional(),
  layers: z.array(z.number().int()).min(1).max(32).optional().describe('Copper layer ids.'),
  cornerStyle: z.enum(['45', '90']).optional(),
  existingPrimitiveMode: z
    .enum(['keep', 'remove'])
    .optional()
    .describe('remove deletes existing tracks and vias; needs acknowledgeRoutingRemoval.'),
  optimization: z.enum(['completion', 'faster', 'ultra_fast']).optional(),
  engineConfig: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('ultra_fast only: IPCB_AutoRouteEngineConfig, passed through unchanged.'),
});

const autoJobInput = z.object({
  mode: modeField,
  action: z.enum(['start_route', 'start_layout', 'status', 'cancel', 'log']),
  jobId: z.string().trim().min(1).max(128).optional().describe('status/cancel/log: job id.'),
  props: autoRouteProps.optional().describe('start_route: autorouter options.'),
  acknowledgeRoutingRemoval: z.literal(true).optional(),
  confirmWrite: confirmField,
});
type AutoJobInput = z.infer<typeof autoJobInput>;

function startProblems(input: AutoJobInput): string[] {
  const req: AutoRouteRequest = input.props ?? {};
  const problems = input.action === 'start_route' ? validateAutoRoute(req) : [];
  if (input.action === 'start_layout' && input.props !== undefined) {
    problems.push('PROPS_NOT_SUPPORTED: start_layout takes no props.');
  }
  if (
    req.existingPrimitiveMode === 'remove' &&
    input.mode === 'apply' &&
    input.acknowledgeRoutingRemoval !== true
  ) {
    problems.push(
      'ACKNOWLEDGEMENT_REQUIRED: existingPrimitiveMode=remove needs acknowledgeRoutingRemoval=true.',
    );
  }
  return [...problems, ...applyGate(input.mode, input.confirmWrite)];
}

function startStep(input: AutoJobInput): { path: string; args: unknown[] } {
  return input.action === 'start_route'
    ? { path: 'PCB_Document.startAutoRouting', args: [buildAutoRoutingProps(input.props ?? {})] }
    : { path: 'PCB_Document.startAutoLayout', args: [] };
}

async function readStatus(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  jobId: string,
): Promise<JobStatus | undefined> {
  return normalizeJobStatus(await pinnedCall(ctx, pin, 'PCB_Document.getAutoJobStatus', [jobId]));
}

async function startedResult(
  ctx: ToolContext,
  frame: OpFrame,
  pin: PinnedTargetDocument,
  jobId: string,
  baseline: JobBaseline,
): Promise<JobOutput> {
  rememberBaseline(jobId, baseline);
  let status: JobStatus | undefined;
  let readError: string | undefined;
  let timedOut = false;
  try {
    status = await readStatus(ctx, pin, jobId);
  } catch (error) {
    readError = describeError(error, 'PCB_Document.getAutoJobStatus');
    timedOut = isBridgeTimeout(error);
  }
  const verified = status?.jobId === jobId;
  return {
    ...buildOpOutput(frame, [], {
      // A timed-out status read proves nothing about the started job: unknown, settled.
      writeOutcome: timedOut ? 'unknown' : 'applied',
      verified,
      readBack: { before: summarizeBaseline(baseline), status: status ?? null },
      errors: verified ? [] : [`READ_BACK_FAILED: ${readError ?? 'job status unavailable.'}`],
    }),
    job: { jobId, status: status ?? null },
  };
}

async function startJob(ctx: ToolContext, input: AutoJobInput, raw: unknown): Promise<JobOutput> {
  const step = startStep(input);
  const frame: OpFrame = { action: input.action, mode: input.mode, plan: [step] };
  const problems = startProblems(input);
  if (problems.length > 0) return refuseOp(frame, problems);
  const pinned = await pinOrRefuse(ctx, raw, 'pcb', frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  const kind = input.action === 'start_route' ? 'route' : 'layout';
  let baseline: JobBaseline;
  try {
    baseline = await readBaseline(ctx, pinned, kind);
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'baseline capture')]);
  }
  const readBack = { before: summarizeBaseline(baseline) };
  if (input.mode === 'preview')
    return buildOpOutput(frame, [], { writeOutcome: 'not_attempted', readBack });
  // Shared PCB writer admission immediately before the start; held through its status read.
  const admission = tryAdmitPcbWriter(pinned.uuid);
  if ('refusal' in admission) return refuseOp(frame, [admission.refusal], readBack);
  return runAdmittedWrite(admission, step.path, outcomeUnknown, () =>
    dispatchStart(ctx, frame, pinned, step, baseline),
  );
}

async function dispatchStart(
  ctx: ToolContext,
  frame: OpFrame,
  pinned: PinnedTargetDocument,
  step: { path: string; args: unknown[] },
  baseline: JobBaseline,
): Promise<JobOutput> {
  const readBack = { before: summarizeBaseline(baseline) };
  let result: unknown;
  try {
    result = await pinnedCall(ctx, pinned, step.path, step.args, {
      timeoutMs: JOB_START_TIMEOUT_MS,
    });
  } catch (error) {
    return buildOpOutput(frame, [], {
      writeOutcome: refusedBeforeNative(error) ? 'not_attempted' : 'unknown',
      readBack,
      errors: [describeError(error, step.path)],
    });
  }
  const jobId = jobIdOf(result);
  if (jobId === undefined) {
    return buildOpOutput(frame, [], {
      writeOutcome: 'unknown',
      readBack: { ...readBack, result: result ?? null },
      errors: [
        `NATIVE_REJECTED: ${step.path} returned no job handle; a job may or may not be running. Inspect the board before retrying.`,
      ],
    });
  }
  return startedResult(ctx, frame, pinned, jobId, baseline);
}

function readFrame(input: AutoJobInput, path: string): OpFrame {
  return { action: input.action, mode: input.mode, plan: [{ path, args: [input.jobId ?? ''] }] };
}

async function terminalDiff(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  jobId: string,
): Promise<{ diff?: unknown; warnings: string[] }> {
  const baseline = baselines.get(jobId);
  if (!baseline) return { warnings: ['NO_BASELINE: this server did not start the job; no diff.'] };
  if (baseline.pcbUuid !== pin.uuid) {
    return { warnings: ['BASELINE_OTHER_PCB: the job was started on a different PCB; no diff.'] };
  }
  try {
    const after = await readBaseline(ctx, pin, baseline.kind);
    return {
      diff: { kind: baseline.kind, ...(diffBaselines(baseline, after) as object) },
      warnings: [],
    };
  } catch (error) {
    return { warnings: [`DIFF_UNAVAILABLE: ${describeError(error, 'after-state read')}`] };
  }
}

async function jobStatus(ctx: ToolContext, input: AutoJobInput, raw: unknown): Promise<JobOutput> {
  const frame = readFrame(input, 'PCB_Document.getAutoJobStatus');
  if (input.jobId === undefined) return refuseOp(frame, ['JOB_ID_REQUIRED: status needs jobId.']);
  const pinned = await pinOrRefuse(ctx, raw, 'pcb', frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  let status: JobStatus | undefined;
  try {
    status = await readStatus(ctx, pinned, input.jobId);
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'PCB_Document.getAutoJobStatus')]);
  }
  if (!status) {
    return refuseOp(frame, [
      `JOB_NOT_FOUND: no status for ${input.jobId} (unknown id, or the editor was reloaded).`,
    ]);
  }
  const terminal = isTerminalJobState(status.state)
    ? await terminalDiff(ctx, pinned, input.jobId)
    : { warnings: [] };
  return {
    ...buildOpOutput(frame, [], { writeOutcome: 'not_attempted' }, terminal.warnings),
    job: status,
    ...('diff' in terminal ? { diff: terminal.diff } : {}),
  };
}

async function jobLog(ctx: ToolContext, input: AutoJobInput, raw: unknown): Promise<JobOutput> {
  const frame = readFrame(input, 'PCB_Document.getAutoJobLog');
  if (input.jobId === undefined) return refuseOp(frame, ['JOB_ID_REQUIRED: log needs jobId.']);
  const pinned = await pinOrRefuse(ctx, raw, 'pcb', frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  try {
    const native = await pinnedCall(ctx, pinned, 'PCB_Document.getAutoJobLog', [input.jobId]);
    const snapshot = summarizeJobSnapshot(native);
    if (!snapshot)
      return refuseOp(frame, ['NATIVE_RESULT_INVALID: getAutoJobLog returned no snapshot.']);
    return { ...buildOpOutput(frame, [], { writeOutcome: 'not_attempted' }), job: snapshot };
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'PCB_Document.getAutoJobLog')]);
  }
}

async function cancelJob(ctx: ToolContext, input: AutoJobInput, raw: unknown): Promise<JobOutput> {
  const jobId = input.jobId ?? '';
  return runNativeOp<JobStatus | undefined>(ctx, raw, 'pcb', {
    action: 'cancel',
    mode: input.mode,
    staticProblems: [
      ...(input.jobId === undefined ? ['JOB_ID_REQUIRED: cancel needs jobId.'] : []),
      ...applyGate(input.mode, input.confirmWrite),
    ],
    readState: (c, pin) => readStatus(c, pin, jobId),
    timeoutReadState: (c, pin) => readStatus(c, pin, jobId),
    preflight: (s) => {
      if (!s) return [`JOB_NOT_FOUND: no status for ${jobId}.`];
      return isTerminalJobState(s.state) ? [`JOB_FINISHED: job is already ${s.state}.`] : [];
    },
    write: { path: 'PCB_Document.cancelAutoJob', args: [jobId], accept: (r) => r === true },
    check: (_b, after) =>
      after?.state === 'canceled'
        ? []
        : [
            `job state is ${after?.state ?? 'unknown'}; cancellation is cooperative and may still be pending.`,
          ],
    unchanged: (before, after) => before !== undefined && before.state === after?.state,
    summarize: (s) => s ?? null,
  });
}

const AUTO_JOB_ACTIONS: Record<
  AutoJobInput['action'],
  (ctx: ToolContext, input: AutoJobInput, raw: unknown) => Promise<JobOutput>
> = {
  start_route: startJob,
  start_layout: startJob,
  status: jobStatus,
  cancel: cancelJob,
  log: jobLog,
};

// ── easyeda_schematic_auto_arrange ──────────────────────────────────────────

const arrangeInput = z.object({
  mode: modeField,
  action: z.enum(['route', 'layout']),
  uuids: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(2000)
    .optional()
    .describe('Object UUIDs to include; omitted means the whole page.'),
  backupPage: z
    .boolean()
    .default(true)
    .describe(
      'Copy the page with DMT_Schematic.copySchematicPage before the write. The copy stays in the same schematic and duplicates designators: delete it after review.',
    ),
  confirmWrite: confirmField,
});
type ArrangeInput = z.infer<typeof arrangeInput>;

interface SchematicInventory {
  wires: string[];
  components: PlacementMap;
}

async function readSchematicInventory(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
): Promise<SchematicInventory> {
  const wires = await pinnedCall(ctx, pin, 'SCH_PrimitiveWire.getAllPrimitiveId');
  if (!Array.isArray(wires) || !wires.every((w) => typeof w === 'string')) {
    throw invalidResult('SCH_PrimitiveWire.getAllPrimitiveId');
  }
  const reply = await ctx.bridge.call(
    'schematic.listComponents',
    withPinnedTarget({ scope: 'focused' }, pin),
    { timeoutMs: LIST_TIMEOUT_MS },
  );
  return {
    wires: wires as string[],
    components: placementMap(componentRows(reply, 'schematic.listComponents')),
  };
}

function inventoryDiff(before: SchematicInventory, after: SchematicInventory) {
  return {
    wires: idDiff(before.wires, after.wires),
    components: placementDiff(before.components, after.components),
  };
}

/**
 * Auto-arrange moves components but never adds or removes them, so a component identity set
 * that differs before/after means the read-back is inconsistent (for example an unreadable
 * component listed as absent), not that the layout changed.
 */
function componentsConsistent(before: SchematicInventory, after: SchematicInventory): boolean {
  const diff = placementDiff(before.components, after.components);
  return diff.added.length === 0 && diff.removed.length === 0;
}

function inventoryChanged(before: SchematicInventory, after: SchematicInventory): boolean {
  const diff = inventoryDiff(before, after);
  return diff.wires.added.length > 0 || diff.wires.removed.length > 0 || diff.components.moved > 0;
}

function summarizeInventory(s: SchematicInventory): unknown {
  return { wireCount: s.wires.length, componentCount: Object.keys(s.components).length };
}

function arrangeStep(input: ArrangeInput): { path: string; args: unknown[] } {
  const props = input.uuids ? [{ uuids: input.uuids }] : [];
  return {
    path: input.action === 'route' ? 'SCH_Document.autoRouting' : 'SCH_Document.autoLayout',
    args: props,
  };
}

type Backup = NonNullable<ArrangeOutput['backup']>;

interface PageSnapshot {
  /** Every page UUID in the project before the copy. */
  ids: Set<string>;
  /** Schematic that owns the pinned page: the copy must land there. */
  parentSchematicUuid: string;
}

function pageRow(row: unknown): { uuid: string; parent: string } | undefined {
  if (!isRecord(row)) return undefined;
  const { uuid, parentSchematicUuid: parent } = row;
  if (typeof uuid !== 'string' || uuid === '' || typeof parent !== 'string' || parent === '')
    return undefined;
  return { uuid, parent };
}

/** Page identities before the copy; any malformed row makes freshness unprovable. */
async function snapshotPages(ctx: ToolContext, pin: PinnedTargetDocument): Promise<PageSnapshot> {
  const path = 'DMT_Schematic.getAllSchematicPagesInfo';
  const raw = await pinnedCall(ctx, pin, path);
  const rows = Array.isArray(raw) ? raw.map(pageRow) : [undefined];
  const ids = new Set(rows.map((row) => row?.uuid ?? ''));
  const source = rows.find((row) => row?.uuid === pin.uuid);
  if (rows.some((row) => row === undefined) || ids.size !== rows.length || !source)
    throw invalidResult(`${path} (malformed rows or no pinned page)`);
  return { ids, parentSchematicUuid: source.parent };
}

async function backupPage(ctx: ToolContext, pin: PinnedTargetDocument): Promise<Backup> {
  let snapshot: PageSnapshot;
  try {
    snapshot = await snapshotPages(ctx, pin);
  } catch (error) {
    return {
      requested: true,
      verified: false,
      mutation: 'none',
      error: `BACKUP_FRESHNESS_UNPROVABLE: ${describeError(error, 'page list before copy')}`,
    };
  }
  let copied: unknown;
  try {
    copied = await pinnedCall(ctx, pin, 'DMT_Schematic.copySchematicPage', [pin.uuid], {
      timeoutMs: LIST_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      requested: true,
      verified: false,
      mutation: refusedBeforeNative(error) ? 'none' : 'unknown',
      error: describeError(error, 'copySchematicPage'),
    };
  }
  if (typeof copied !== 'string' || copied.trim() === '') {
    // No UUID is not proof that no page was created: the copy state is unknown.
    return {
      requested: true,
      verified: false,
      mutation: 'unknown',
      error: 'BACKUP_FAILED: copySchematicPage returned no page UUID.',
    };
  }
  return verifyBackup(ctx, pin, copied, snapshot);
}

/** The returned page must be new (absent before the copy) and live in the source schematic. */
async function backupProblem(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  copied: string,
  snapshot: PageSnapshot,
): Promise<string | undefined> {
  if (snapshot.ids.has(copied))
    return `BACKUP_NOT_FRESH: copySchematicPage returned ${copied}, a page that existed before the copy.`;
  const info = await pinnedCall(ctx, pin, 'DMT_Schematic.getSchematicPageInfo', [copied]);
  if (!isRecord(info) || info.uuid !== copied)
    return 'BACKUP_UNVERIFIED: the copied page could not be read back.';
  if (info.parentSchematicUuid !== snapshot.parentSchematicUuid)
    return `BACKUP_UNVERIFIED: the copied page belongs to ${String(info.parentSchematicUuid)}, not ${snapshot.parentSchematicUuid}.`;
  return undefined;
}

async function verifyBackup(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  copied: string,
  snapshot: PageSnapshot,
): Promise<Backup> {
  let error: string | undefined;
  try {
    error = await backupProblem(ctx, pin, copied, snapshot);
  } catch (caught) {
    error = describeError(caught, 'getSchematicPageInfo');
  }
  return {
    requested: true,
    pageUuid: copied,
    verified: error === undefined,
    mutation: error === undefined ? 'applied' : 'unknown',
    ...(error !== undefined ? { error } : {}),
    warning: BACKUP_PAGE_WARNING,
  };
}

/** A backup that was required but not verified: refuse, or unknown if a copy may exist. */
function backupFailure(frame: OpFrame, backup: Backup): ArrangeOutput {
  const reason = `BACKUP_REQUIRED: ${backup.error ?? 'backup unverified'} Arrange not attempted.`;
  if (backup.mutation === 'none') return { ...refuseOp(frame, [reason]), backup };
  return {
    ...buildOpOutput(frame, [], {
      writeOutcome: 'unknown',
      readBack: { backup },
      errors: [
        reason,
        'BACKUP_STATE_UNKNOWN: copySchematicPage may have created a duplicate page in this ' +
          'schematic; list the pages before any retry. It was not retried.',
      ],
    }),
    backup,
  };
}

/** A verified backup copy is a design change even when the arrange step was refused. */
function withBackupMutation(
  backup: Backup,
  outcome: { writeOutcome: WriteOutcomeValue; verified: boolean },
  errors: string[],
): { writeOutcome: WriteOutcomeValue; verified: boolean; errors: string[] } {
  if (backup.mutation !== 'applied' || outcome.writeOutcome !== 'not_attempted')
    return { ...outcome, errors };
  return {
    writeOutcome: 'applied',
    verified: false,
    errors: [
      ...errors,
      `PARTIAL_APPLIED: backup page ${backup.pageUuid ?? ''} was created; the arrange step was not attempted.`,
    ],
  };
}

type WriteOutcomeValue = 'not_attempted' | 'applied' | 'not_applied' | 'unknown';

/** copySchematicPage(page) without a target copies into the SAME schematic (d.ts 2725). */
const BACKUP_PAGE_WARNING =
  'BACKUP_DUPLICATES_DESIGNATORS: the backup page is a copy inside the same schematic; its ' +
  'components duplicate designators and join the netlist/PCB sync until the page is deleted.';

/** The inventory covers wires and schematic.listComponents (BOM components) only. */
const PARTIAL_INVENTORY_NOTE =
  'PARTIAL_INVENTORY: the read-back covers wire ids and BOM component positions only; ' +
  'other objects (net flags, ports, text, wire geometry) may have changed.';

interface ArrangeRun {
  result?: unknown;
  error?: unknown;
}

function arrangeOutcome(
  run: ArrangeRun,
  before: SchematicInventory,
  after: SchematicInventory | undefined,
): { writeOutcome: WriteOutcomeValue; verified: boolean } {
  if (run.error !== undefined) {
    return {
      writeOutcome: refusedBeforeNative(run.error) ? 'not_attempted' : 'unknown',
      verified: false,
    };
  }
  const acknowledged = run.result !== undefined && run.result !== null && run.result !== false;
  const changed =
    after !== undefined && componentsConsistent(before, after) && inventoryChanged(before, after);
  // An observed change in a consistent inventory proves a write. Without one, the partial
  // inventory (wire ids + BOM positions) proves neither an acknowledged no-op nor an
  // unapplied write: unknown.
  if (acknowledged && changed) return { writeOutcome: 'applied', verified: true };
  return { writeOutcome: 'unknown', verified: false };
}

function inconsistentAfter(
  before: SchematicInventory,
  after: SchematicInventory | undefined,
): boolean {
  return after !== undefined && !componentsConsistent(before, after);
}

function arrangeErrors(
  step: { path: string },
  run: ArrangeRun,
  outcome: { writeOutcome: string; verified: boolean },
  afterError: string | undefined,
  inconsistent = false,
): string[] {
  const errors: string[] = [];
  if (run.error !== undefined) errors.push(describeError(run.error, step.path));
  else if (run.result === undefined || run.result === null || run.result === false) {
    errors.push(
      `NATIVE_REJECTED: ${step.path} returned ${JSON.stringify(run.result) ?? 'undefined'}.`,
    );
  }
  if (afterError) errors.push(afterError);
  if (inconsistent) {
    errors.push(
      'INVENTORY_INCONSISTENT: components were added or removed between the reads; auto-arrange only moves components, so the read-back is not trusted.',
    );
  } else if (outcome.writeOutcome === 'unknown' && run.error === undefined && !afterError) {
    errors.push(
      'NO_CHANGE_OBSERVED: wire ids and BOM component positions are unchanged.',
      PARTIAL_INVENTORY_NOTE,
    );
  }
  return errors;
}

async function readAfterInventory(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
): Promise<{ state?: SchematicInventory; error?: string }> {
  try {
    return { state: await readSchematicInventory(ctx, pin) };
  } catch (error) {
    return { error: describeError(error, 'read-back') };
  }
}

/** Inventory read-back takes two calls, so a timed-out arrange is not read back at all. */
async function arrangeReadBack(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  run: ArrangeRun,
): Promise<{ state?: SchematicInventory; error?: string }> {
  if (run.error === undefined) return readAfterInventory(ctx, pin);
  if (refusedBeforeNative(run.error)) return {};
  return isBridgeTimeout(run.error)
    ? { error: TIMEOUT_READ_SKIPPED }
    : readAfterInventory(ctx, pin);
}

async function applyArrange(
  ctx: ToolContext,
  frame: OpFrame,
  input: ArrangeInput,
  pin: PinnedTargetDocument,
  before: SchematicInventory,
): Promise<ArrangeOutput> {
  const backup: Backup = input.backupPage
    ? await backupPage(ctx, pin)
    : { requested: false, verified: false };
  if (input.backupPage && !backup.verified) return backupFailure(frame, backup);
  const step = arrangeStep(input);
  const run: ArrangeRun = {};
  try {
    run.result = await pinnedCall(ctx, pin, step.path, step.args, {
      timeoutMs: SCHEMATIC_ARRANGE_TIMEOUT_MS,
    });
  } catch (error) {
    run.error = error;
  }
  const after = await arrangeReadBack(ctx, pin, run);
  const outcome = arrangeOutcome(run, before, after.state);
  return {
    ...buildOpOutput(frame, [], {
      ...withBackupMutation(
        backup,
        outcome,
        arrangeErrors(step, run, outcome, after.error, inconsistentAfter(before, after.state)),
      ),
      readBack: {
        before: summarizeInventory(before),
        ...(after.state ? { after: summarizeInventory(after.state) } : {}),
        result: run.result ?? null,
      },
    }),
    backup,
    ...(after.state ? { diff: inventoryDiff(before, after.state) } : {}),
  };
}

async function runArrange(
  ctx: ToolContext,
  input: ArrangeInput,
  raw: unknown,
): Promise<ArrangeOutput> {
  const step = arrangeStep(input);
  const plan = input.backupPage
    ? [{ path: 'DMT_Schematic.copySchematicPage', args: ['<pinned page>'] }, step]
    : [step];
  const frame: OpFrame = { action: input.action, mode: input.mode, plan };
  const gate = applyGate(input.mode, input.confirmWrite);
  if (gate.length > 0) return refuseOp(frame, gate);
  const pinned = await pinOrRefuse(ctx, raw, 'schematic', frame);
  if (!isPinned(pinned)) return pinned;
  frame.pin = pinned;
  let before: SchematicInventory;
  try {
    before = await readSchematicInventory(ctx, pinned);
  } catch (error) {
    return refuseOp(frame, [describeError(error, 'pre-write inventory read')]);
  }
  if (input.mode === 'preview') {
    return buildOpOutput(frame, [], {
      writeOutcome: 'not_attempted',
      readBack: { before: summarizeInventory(before) },
    });
  }
  return applyArrange(ctx, frame, input, pinned, before);
}

// ── registration ────────────────────────────────────────────────────────────

/** PCB auto-route/auto-layout job and schematic auto-arrange tools. */
export function registerPcbJobsTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  const common = {
    profile: 'full' as const,
    evidence: ['pro-api-types', 'inferred'] as Array<'pro-api-types' | 'inferred'>,
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    version: '1.0.0',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  } satisfies Partial<ToolDefinition>;
  const autoJob: ToolDefinition<typeof autoJobInput, typeof jobOutputSchema> = {
    ...common,
    name: 'easyeda_pcb_auto_job',
    title: 'Run PCB auto-route or auto-layout jobs',
    description:
      'Start a beta PCB auto-route or auto-layout job (apply needs confirmWrite), or read its ' +
      'status, log or cancel it. Start records track/via counts or component positions; a ' +
      'finished status returns the before/after diff. Results are not reverted automatically.',
    group: 'pcb-write',
    inputSchema: autoJobInput,
    outputSchema: jobOutputSchema,
    handler: async (ctx, input) => {
      const parsed = autoJobInput.parse(input);
      return AUTO_JOB_ACTIONS[parsed.action](ctx, parsed, input);
    },
  };
  registry.register(autoJob);
  const arrange: ToolDefinition<typeof arrangeInput, typeof arrangeOutputSchema> = {
    ...common,
    name: 'easyeda_schematic_auto_arrange',
    title: 'Auto-route or auto-layout a schematic page',
    description:
      'Preview or apply beta schematic auto-route or auto-layout on the pinned page. Not ' +
      'reversible through the API: by default the page is copied first as a backup. Apply ' +
      'needs confirmWrite and diffs wires and component positions before and after.',
    group: 'schematic',
    inputSchema: arrangeInput,
    outputSchema: arrangeOutputSchema,
    handler: async (ctx, input) => runArrange(ctx, arrangeInput.parse(input), input),
  };
  registry.register(arrange);
}
