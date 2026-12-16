import { z } from 'zod';
import {
  type ToolRegistry,
  isToolScopeAllowedByServer,
  remoteRiskForTool,
  sideEffectForTool,
} from './registry.js';
import type { ToolContext, ToolDefinition } from './types.js';
import {
  READ_ACROSS_DOCUMENTS_TOOL,
  type DocumentDomain,
  documentDomainForTool,
  domainAccepts,
} from './document-scope.js';
import {
  DOCUMENT_SWITCH_RESULT,
  type FocusSnapshot,
  type ProjectDocument,
  type TimeoutTracker,
  documentScopePermitted,
  documentSwitchReportFor,
  documentTypeVisible,
  executeTargeted,
  isTargetDocumentSwitchError,
  listProjectPcbs,
  listProjectSchematicPages,
  readCurrentProjectUuid,
  readFocusedDocument,
  settleSwitchedFocus,
  targetDomainPermitted,
  trackTimeouts,
} from './document-targeting.js';
import { isDocumentFocusBusyError } from './document-focus-lock.js';

/** Upper bound on documents per call; scopes with more are truncated and say so. */
export const MAX_DOCUMENTS = 20;

const RESERVED_ARGUMENT_KEYS = [
  'targetDocumentUuid',
  'restoreFocus',
  'expectedPcbUuid',
  'expectedSchematicPageUuid',
  'confirmWrite',
] as const;

const inputSchema = z.object({
  toolName: z
    .string()
    .regex(/^easyeda_[a-z0-9_]+$/)
    .describe('Registered read-only schematic or PCB tool to run on each document.'),
  arguments: z
    .record(z.string(), z.unknown())
    .default({})
    .describe('Arguments for that tool, without targetDocumentUuid or expected UUIDs.'),
  documents: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(MAX_DOCUMENTS)
    .optional()
    .describe('Schematic page or PCB UUIDs of the open project (max 20). Use this or scope.'),
  scope: z
    .enum(['all_schematic_pages', 'all_pcbs'])
    .optional()
    .describe('Every schematic page or every PCB of the open project (first 20).'),
});

const documentResult = z.object({
  documentUuid: z.string(),
  name: z.string().optional(),
  documentType: z.enum(['pcb', 'schematic', 'unknown']),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  documentSwitch: DOCUMENT_SWITCH_RESULT.optional(),
});

const outputSchema = z.object({
  toolName: z.string(),
  status: z.enum(['completed', 'stopped']),
  stoppedReason: z.string().optional(),
  totalDocuments: z.number().int().nonnegative(),
  truncated: z.boolean(),
  documents: z.array(documentResult),
  focusRestore: z.object({
    switched: z.boolean(),
    previousDocumentUuid: z.string().optional(),
    restored: z.boolean(),
    restoreError: z.string().optional(),
    /** Restoration was owed but suppressed after a timed-out native call. */
    restoreSuppressed: z.boolean().optional(),
  }),
});

type Input = z.infer<typeof inputSchema>;
type DocumentResult = z.infer<typeof documentResult>;

function refuse(message: string): never {
  throw new Error(`READ_ACROSS_REFUSED: ${message}`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Read-only by every metadata signal, so remote read approval also covers it. */
function isReadOnlyTool(tool: ToolDefinition): boolean {
  return (
    !tool.confirmWrite &&
    sideEffectForTool(tool) === 'read-only' &&
    remoteRiskForTool(tool) === 'read' &&
    tool.annotations.readOnlyHint === true
  );
}

function configuredScopes(ctx: ToolContext): string {
  return typeof ctx.config.TOOL_SCOPES === 'string' ? ctx.config.TOOL_SCOPES : '*';
}

function resolveInnerTool(registry: ToolRegistry, ctx: ToolContext, input: Input) {
  const name = input.toolName;
  if (name === READ_ACROSS_DOCUMENTS_TOOL) refuse('it cannot run itself.');
  const tool = registry.getEnabledTools().find((entry) => entry.name === name);
  if (!tool) refuse(`${name} is not a registered tool enabled in this profile.`);
  const domain = documentDomainForTool(tool);
  if (domain === undefined) refuse(`${name} does not act on a schematic page or PCB.`);
  if (!isReadOnlyTool(tool)) refuse(`${name} is not a low-risk read-only tool.`);
  if (!isToolScopeAllowedByServer(tool, configuredScopes(ctx))) {
    refuse(`${name} is not allowed by the configured tool scopes.`);
  }
  const reserved = RESERVED_ARGUMENT_KEYS.filter((key) => key in input.arguments);
  if (reserved.length > 0) refuse(`arguments must not contain ${reserved.join(', ')}.`);
  if ((input.documents === undefined) === (input.scope === undefined)) {
    refuse('give exactly one of documents or scope.');
  }
  return { tool, domain };
}

function scopeDomain(scope: Input['scope']): 'pcb' | 'schematic' {
  return scope === 'all_pcbs' ? 'pcb' : 'schematic';
}

/** Document kinds the configured TOOL_SCOPES may read; others are never listed or named. */
interface ReadableKinds {
  pcb: boolean;
  schematic: boolean;
}

async function readableKinds(ctx: ToolContext, input: Input): Promise<ReadableKinds> {
  const kinds = {
    pcb: await documentScopePermitted(ctx, 'pcb:read'),
    schematic: await documentScopePermitted(ctx, 'schematic:read'),
  };
  if (input.scope !== undefined && !kinds[scopeDomain(input.scope)]) {
    refuse(`${input.scope} is not allowed by the configured tool scopes.`);
  }
  return kinds;
}

async function projectCatalog(ctx: ToolContext, kinds: ReadableKinds): Promise<ProjectDocument[]> {
  try {
    const projectUuid = await readCurrentProjectUuid(ctx);
    if (projectUuid === undefined) refuse('no EasyEDA project is open.');
    return [
      ...(kinds.schematic ? await listProjectSchematicPages(ctx) : []),
      ...(kinds.pcb ? await listProjectPcbs(ctx, projectUuid) : []),
    ];
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('READ_ACROSS_REFUSED')) throw err;
    return refuse(`the documents of the open project could not be listed (${errorMessage(err)}).`);
  }
}

function requestedDocuments(input: Input, domain: DocumentDomain, catalog: ProjectDocument[]) {
  if (input.scope !== undefined) {
    const wanted = scopeDomain(input.scope);
    if (domain !== 'either' && domain !== wanted) {
      refuse(
        `${input.toolName} acts on a ${domain === 'pcb' ? 'PCB' : 'schematic page'}, not ${input.scope}.`,
      );
    }
    return catalog
      .filter((doc) => (doc.documentType === 3 ? 'pcb' : 'schematic') === wanted)
      .map((doc) => doc.uuid);
  }
  return [...new Set(input.documents)];
}

const KIND = { 1: 'schematic', 3: 'pcb' } as const;

function entryFor(uuid: string, doc: ProjectDocument | undefined): DocumentResult {
  return {
    documentUuid: uuid,
    ...(doc?.name ? { name: doc.name } : {}),
    documentType: doc ? KIND[doc.documentType] : 'unknown',
    ok: false,
  };
}

/** Catalog entries exist only for readable kinds, so a miss names nothing it may not read. */
async function precheck(
  ctx: ToolContext,
  tool: ToolDefinition,
  doc: ProjectDocument | undefined,
  uuid: string,
  domain: DocumentDomain,
) {
  if (!doc) {
    return {
      code: 'not_found',
      message: `${uuid} is not a schematic page or PCB of the open project that this server may read.`,
    };
  }
  if (!domainAccepts(domain, doc.documentType)) {
    return { code: 'domain_mismatch', message: `${uuid} is a ${KIND[doc.documentType]} document.` };
  }
  if (!(await targetDomainPermitted(ctx, tool, doc.documentType))) {
    return {
      code: 'not_permitted',
      message: `The configured tool scopes do not allow ${tool.name} on ${uuid}.`,
    };
  }
  return undefined;
}

/** The target pin, selectors and expected UUIDs are reconciled centrally by executeTargeted. */
function innerArguments(input: Input, doc: ProjectDocument) {
  return { ...input.arguments, targetDocumentUuid: doc.uuid, restoreFocus: false };
}

interface RunOutcome {
  entry: DocumentResult;
  switched: boolean;
  /** Switching or lock failure: focus is in an unknown state, stop switching. */
  fatal?: string;
  /** A native call timed out or reported an unknown outcome. */
  timedOut?: boolean;
}

const TIMEOUT_STOP = 'a native call timed out; no further native call was made.';

async function runOnDocument(
  ctx: ToolContext,
  tool: ToolDefinition,
  input: Input,
  doc: ProjectDocument,
): Promise<RunOutcome> {
  const entry = entryFor(doc.uuid, doc);
  const parsed = tool.inputSchema.safeParse(innerArguments(input, doc));
  if (!parsed.success) {
    return {
      entry: { ...entry, error: { code: 'INVALID_INPUT', message: parsed.error.message } },
      switched: false,
    };
  }
  try {
    const raw =
      tool.preflightRefusal?.(ctx, parsed.data) ??
      (await executeTargeted(ctx, tool, parsed.data, { restoreFocus: false }));
    const output = tool.outputSchema.safeParse(raw);
    const report = DOCUMENT_SWITCH_RESULT.safeParse(
      (raw as Record<string, unknown> | undefined)?.documentSwitch,
    );
    const switched = report.success && report.data.switched;
    const timedOut = report.success && report.data.timedOut === true;
    return output.success
      ? { entry: { ...entry, ok: true, result: output.data }, switched, timedOut }
      : {
          entry: {
            ...entry,
            error: { code: 'TOOL_OUTPUT_INVALID', message: output.error.message },
          },
          switched,
          timedOut,
        };
  } catch (err) {
    return failedRun(entry, err);
  }
}

function failedRun(entry: DocumentResult, err: unknown): RunOutcome {
  const documentSwitch = documentSwitchReportFor(err);
  const switched = documentSwitch?.switched === true;
  const code = isTargetDocumentSwitchError(err)
    ? err.reason
    : isDocumentFocusBusyError(err)
      ? err.code
      : 'TOOL_EXECUTION';
  const failed = {
    ...entry,
    error: { code, message: errorMessage(err) },
    ...(documentSwitch ? { documentSwitch } : {}),
  };
  const fatal =
    (isTargetDocumentSwitchError(err) && err.switchAttempted) || isDocumentFocusBusyError(err)
      ? `${code} on ${entry.documentUuid}; further switching is unsafe.`
      : undefined;
  return {
    entry: failed,
    switched,
    ...(fatal ? { fatal } : {}),
    ...(documentSwitch?.timedOut === true ? { timedOut: true } : {}),
  };
}

interface Plan {
  tool: ToolDefinition;
  domain: DocumentDomain;
  input: Input;
  catalog: ProjectDocument[];
}

interface RunState {
  documents: DocumentResult[];
  switched: boolean;
  stoppedReason?: string;
}

async function runAll(tracker: TimeoutTracker, plan: Plan, uuids: string[], run: RunState) {
  for (const uuid of uuids) {
    if (tracker.timedOut) run.stoppedReason ??= TIMEOUT_STOP;
    const doc = plan.catalog.find((entry) => entry.uuid === uuid);
    const blocked = run.stoppedReason
      ? { code: 'skipped', message: `Not run: ${run.stoppedReason}` }
      : await precheck(tracker.ctx, plan.tool, doc, uuid, plan.domain);
    if (blocked || !doc) {
      run.documents.push({ ...entryFor(uuid, doc), error: blocked });
      continue;
    }
    const outcome = await runOnDocument(tracker.ctx, plan.tool, plan.input, doc);
    run.documents.push(outcome.entry);
    run.switched ||= outcome.switched;
    if (outcome.timedOut) tracker.noteTimeout();
    run.stoppedReason ??= outcome.fatal ?? (tracker.timedOut ? TIMEOUT_STOP : undefined);
  }
}

/** Previous focus: kept private for restoration; reports name it only when `visible`. */
interface PreviousFocus {
  focus?: FocusSnapshot;
  visible: boolean;
}

/** Restore the original focus once (suppressed after a timeout; unconfirmed on failure). */
async function restoreOnce(tracker: TimeoutTracker, previous: PreviousFocus, switched: boolean) {
  const named = previous.visible && previous.focus !== undefined;
  const base = { switched, ...(named ? { previousDocumentUuid: previous.focus?.uuid } : {}) };
  if (!switched) return { ...base, restored: false };
  return { ...base, ...(await settleSwitchedFocus(tracker, previous.focus)) };
}

/** A run that may switch away from a tab it could not re-activate is refused up front. */
function assertRestorable(previous: FocusSnapshot | undefined, uuids: string[]): void {
  if (previous?.tabId !== undefined || uuids.every((uuid) => uuid === previous?.uuid)) return;
  refuse(
    'the previously focused tab could not be read, so focus could not be restored afterwards (no_restorable_previous_tab); nothing was switched.',
  );
}

async function readPreviousFocus(tracker: TimeoutTracker): Promise<FocusSnapshot | undefined> {
  try {
    return await readFocusedDocument(tracker.ctx);
  } catch (err) {
    if (tracker.timedOut) refuse(`reading the focused document timed out (${errorMessage(err)}).`);
    return undefined;
  }
}

async function readAcrossDocuments(registry: ToolRegistry, ctx: ToolContext, input: Input) {
  const { tool, domain } = resolveInnerTool(registry, ctx, input);
  const kinds = await readableKinds(ctx, input);
  const tracker = trackTimeouts(ctx);
  const focus = await readPreviousFocus(tracker);
  const previous = { focus, visible: await documentTypeVisible(ctx, focus?.documentType) };
  const catalog = await projectCatalog(tracker.ctx, kinds);
  const requested = requestedDocuments(input, domain, catalog);
  const uuids = requested.slice(0, MAX_DOCUMENTS);
  assertRestorable(focus, uuids);
  const run: RunState = { documents: [], switched: false };
  try {
    await runAll(tracker, { tool, domain, input, catalog }, uuids, run);
  } catch (err) {
    // Unexpected failure mid-run: focus may be parked on another document.
    tracker.noteError(err);
    await restoreOnce(tracker, previous, true);
    throw err;
  }
  return {
    toolName: tool.name,
    status: run.stoppedReason ? ('stopped' as const) : ('completed' as const),
    ...(run.stoppedReason ? { stoppedReason: run.stoppedReason } : {}),
    totalDocuments: requested.length,
    truncated: requested.length > uuids.length,
    documents: run.documents,
    focusRestore: await restoreOnce(tracker, previous, run.switched),
  };
}

export function registerDocumentTargetingTools(registry: ToolRegistry): void {
  registry.register({
    name: READ_ACROSS_DOCUMENTS_TOOL,
    title: 'Run a read-only tool across schematic pages or PCBs',
    description:
      'Run one read-only schematic or PCB tool on several documents of the open project (listed UUIDs or all pages or PCBs, max 20). Each document is focused in turn, then the original tab is re-activated once; opened tabs stay open. Refuses write tools.',
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'low',
    sideEffect: 'read-only',
    confirmWrite: false,
    group: 'project',
    version: '1.0.0',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema,
    outputSchema,
    handler: async (ctx, raw) => readAcrossDocuments(registry, ctx, inputSchema.parse(raw)),
  } satisfies ToolDefinition<typeof inputSchema, typeof outputSchema>);
}
