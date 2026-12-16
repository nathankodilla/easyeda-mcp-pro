import { z } from 'zod';
import type { ToolContext, ToolDefinition } from './types.js';
import { callNative, isBridgeTimeout } from './native-call.js';
import {
  type DocumentDomain,
  type TargetDocumentType,
  documentDomainForTool,
  domainAccepts,
} from './document-scope.js';
import {
  assertImplicitDocumentFocusUsable,
  confirmDocumentFocus,
  isDocumentFocusBusyError,
  markDocumentFocusUnconfirmed,
} from './document-focus-lock.js';

/**
 * Registry-level document targeting: run a document-scoped tool against any schematic page
 * or PCB of the open project by temporarily focusing it. Flow (see executeTargeted):
 * read focus and project, validate the target (domain, configured scopes, selectors), open +
 * activate + waitForDocumentReady, re-read focus, run the tool with the existing
 * expectedPcbUuid/expectedSchematicPageUuid guard pinned to the target, then re-activate the
 * previous tab. Tabs are never closed. The caller holds the exclusive document-focus lock
 * (document-focus-lock.ts); a restore that cannot be confirmed marks focus unconfirmed there.
 * After a typed timeout (or an unknown-outcome result) the wrapper makes no further native
 * call: no focus re-check, no restoration, no fallback lookup.
 */

/** Bounded wait for a freshly opened document to load. */
export const TARGET_READY_TIMEOUT_MS = 15_000;

export const TARGET_CONTROL_SHAPE = {
  targetDocumentUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Run against this schematic page or PCB of the open project: it is focused for the call (its tab may stay open), then the previous tab is re-activated.',
    ),
  restoreFocus: z
    .boolean()
    .optional()
    .describe(
      'With targetDocumentUuid: re-activate the previously focused tab afterwards (default true).',
    ),
};

export const DOCUMENT_TARGET_RESULT = z.object({
  uuid: z.string(),
  name: z.string(),
  documentType: z.enum(['pcb', 'schematic']),
  projectUuid: z.string().trim().min(1).optional(),
});

export const DOCUMENT_SWITCH_RESULT = z.object({
  switched: z.boolean(),
  targetDocumentUuid: z.string(),
  targetDocumentType: z.enum(['pcb', 'schematic']).optional(),
  targetName: z.string().optional(),
  previousDocumentUuid: z.string().optional(),
  focusConfirmed: z.boolean(),
  focusHeldAfterRun: z.boolean().optional(),
  restored: z.boolean(),
  restoreError: z.string().optional(),
  /** A native call timed out (or reported an unknown outcome): no further native call was made. */
  timedOut: z.boolean().optional(),
  /** Restoration was owed but suppressed after a timeout. */
  restoreSuppressed: z.boolean().optional(),
});

export type DocumentSwitchReport = z.infer<typeof DOCUMENT_SWITCH_RESULT>;

export type TargetSwitchReason =
  | 'conflicting_expected_document'
  | 'conflicting_selector'
  | 'focus_unreadable'
  | 'project_unavailable'
  | 'project_mismatch'
  | 'not_found'
  | 'not_permitted'
  | 'domain_mismatch'
  | 'validation_unavailable'
  | 'open_failed'
  | 'activate_failed'
  | 'ready_timeout'
  | 'focus_not_confirmed'
  | 'artifact_guard_unavailable'
  | 'not_document_scoped';

/** Refusal before the tool ran: writeOutcome is always not_attempted. */
export class TargetDocumentSwitchError extends Error {
  readonly code = 'TARGET_DOCUMENT_SWITCH_FAILED';
  readonly writeOutcome = 'not_attempted';

  constructor(
    readonly reason: TargetSwitchReason,
    message: string,
    /** True once openDocument was called: editor focus may have moved. */
    readonly switchAttempted = false,
  ) {
    super(`TARGET_DOCUMENT_SWITCH_FAILED (${reason}): ${message} The tool was not run.`);
    this.name = 'TargetDocumentSwitchError';
  }
}

export function isTargetDocumentSwitchError(err: unknown): err is TargetDocumentSwitchError {
  return err instanceof TargetDocumentSwitchError;
}

const reports = new WeakMap<object, DocumentSwitchReport>();

/** The documentSwitch report attached to an error thrown by a targeted call, if any. */
export function documentSwitchReportFor(err: unknown): DocumentSwitchReport | undefined {
  return typeof err === 'object' && err !== null ? reports.get(err) : undefined;
}

function attachReport(err: unknown, report: DocumentSwitchReport): void {
  if (typeof err === 'object' && err !== null) reports.set(err, report);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Typed timeout tracking ──────────────────────────────────────────────────

function isTimeoutCode(value: unknown): boolean {
  return typeof value === 'string' && /TIMEOUT/.test(value);
}

/** A handler result that admits a timeout or an unknown outcome. */
export function resultSignalsUnknownOutcome(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.writeOutcome === 'unknown' || value.outcome === 'unknown') return true;
  if (value.outcomeUnknown === true || value.timedOut === true) return true;
  if (isTimeoutCode(value.code) || isTimeoutCode(value.errorCode)) return true;
  return isRecord(value.error) && isTimeoutCode(value.error.code);
}

/** A thrown failure that admits a timeout or an unknown outcome (not our own refusals). */
function errorSignalsUnknownOutcome(err: unknown): boolean {
  if (isTargetDocumentSwitchError(err) || isDocumentFocusBusyError(err)) return false;
  if (isBridgeTimeout(err)) return true;
  return isRecord(err) && err.writeOutcome === 'unknown';
}

export interface TimeoutTracker {
  /** Context whose bridge records every typed timeout. */
  readonly ctx: ToolContext;
  readonly timedOut: boolean;
  noteError(err: unknown): void;
  noteResult(value: unknown): void;
  noteTimeout(): void;
}

/**
 * Track typed timeouts across one invocation: every bridge timeout through `ctx`, plus caught
 * handler failures and structured unknown-outcome results reported via note*.
 */
export function trackTimeouts(ctx: ToolContext): TimeoutTracker {
  let timedOut = false;
  const bridge = ctx.bridge;
  const tracked: ToolContext = {
    ...ctx,
    bridge: {
      ...bridge,
      call: async <TParams, TResult>(
        method: string,
        params?: TParams,
        opts?: { timeoutMs?: number; traceparent?: string },
      ): Promise<TResult> => {
        try {
          return await bridge.call<TParams, TResult>(method, params, opts);
        } catch (err) {
          if (isBridgeTimeout(err)) timedOut = true;
          throw err;
        }
      },
    },
  };
  return {
    ctx: tracked,
    get timedOut() {
      return timedOut;
    },
    noteError: (err) => {
      if (errorSignalsUnknownOutcome(err)) timedOut = true;
    },
    noteResult: (value) => {
      if (resultSignalsUnknownOutcome(value)) timedOut = true;
    },
    noteTimeout: () => {
      timedOut = true;
    },
  };
}

// ── Focus and project documents ─────────────────────────────────────────────

export interface FocusSnapshot {
  uuid: string;
  documentType: unknown;
  tabId?: string;
  projectUuid?: string;
}

/** DMT_SelectControl.getCurrentDocumentInfo, or undefined when nothing is focused. */
export async function readFocusedDocument(ctx: ToolContext): Promise<FocusSnapshot | undefined> {
  const focused = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', []);
  const uuid = isRecord(focused) ? nonEmpty(focused.uuid) : undefined;
  if (!isRecord(focused) || uuid === undefined) return undefined;
  return {
    uuid,
    documentType: focused.documentType,
    tabId: nonEmpty(focused.tabId),
    projectUuid: nonEmpty(focused.parentProjectUuid),
  };
}

/** UUID of the open project (DMT_Project.getCurrentProjectInfo). */
export async function readCurrentProjectUuid(ctx: ToolContext): Promise<string | undefined> {
  const project = await callNative(ctx, 'DMT_Project.getCurrentProjectInfo', []);
  return isRecord(project) ? nonEmpty(project.uuid) : undefined;
}

export interface ProjectDocument {
  uuid: string;
  name: string;
  documentType: TargetDocumentType;
}

/**
 * Document inventory rows as evidence: every row must be a record with a non-blank, unique
 * uuid, otherwise the inventory is incomplete and cannot prove membership or absence.
 */
function inventoryRows(value: unknown, source: string): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error(`${source} returned no list.`);
  const seen = new Set<string>();
  for (const row of value) {
    const uuid = isRecord(row) ? nonEmpty(row.uuid) : undefined;
    if (uuid === undefined || seen.has(uuid)) {
      throw new Error(`${source} returned an incomplete inventory (blank or duplicate uuid).`);
    }
    seen.add(uuid);
  }
  return value as Array<Record<string, unknown>>;
}

function allPcbs(ctx: ToolContext): Promise<Array<Record<string, unknown>>> {
  return callNative(ctx, 'DMT_Pcb.getAllPcbsInfo', []).then((pcbs) =>
    inventoryRows(pcbs, 'DMT_Pcb.getAllPcbsInfo'),
  );
}

/** PCBs of the open project (DMT_Pcb.getAllPcbsInfo filtered by parentProjectUuid). */
export async function listProjectPcbs(
  ctx: ToolContext,
  projectUuid: string,
): Promise<ProjectDocument[]> {
  return (await allPcbs(ctx))
    .filter((pcb) => pcb.parentProjectUuid === projectUuid)
    .map((pcb) => ({
      uuid: pcb.uuid as string,
      name: nonEmpty(pcb.name) ?? '',
      documentType: 3 as const,
    }));
}

/** Schematic pages of the open project (DMT_Schematic.getAllSchematicPagesInfo). */
export async function listProjectSchematicPages(ctx: ToolContext): Promise<ProjectDocument[]> {
  const pages = await callNative(ctx, 'DMT_Schematic.getAllSchematicPagesInfo', []);
  return inventoryRows(pages, 'DMT_Schematic.getAllSchematicPagesInfo').map((page) => ({
    uuid: page.uuid as string,
    name: nonEmpty(page.name) ?? '',
    documentType: 1 as const,
  }));
}

function lookupUnavailable(detail: string): TargetDocumentSwitchError {
  return new TargetDocumentSwitchError(
    'validation_unavailable',
    `The target document type could not be established (${detail}).`,
  );
}

/**
 * DMT_Pcb.getPcbInfo (d.ts: IDMT_PcbItem | undefined). Undefined is a definite "not a PCB".
 * A timeout refuses with no fallback lookup; any other exception is settled against the
 * complete PCB inventory before falling through to the schematic pages.
 */
async function pcbInfo(
  ctx: ToolContext,
  uuid: string,
): Promise<Record<string, unknown> | undefined> {
  let pcb: unknown;
  try {
    pcb = await callNative(ctx, 'DMT_Pcb.getPcbInfo', [uuid]);
  } catch (err) {
    if (isBridgeTimeout(err)) throw lookupUnavailable(`DMT_Pcb.getPcbInfo timed out`);
    return pcbFromInventory(ctx, uuid, err);
  }
  if (pcb === undefined || pcb === null) return undefined;
  if (!isRecord(pcb) || pcb.uuid !== uuid) {
    throw lookupUnavailable('DMT_Pcb.getPcbInfo returned a different or malformed document');
  }
  return pcb;
}

async function pcbFromInventory(
  ctx: ToolContext,
  uuid: string,
  cause: unknown,
): Promise<Record<string, unknown> | undefined> {
  let pcbs: Array<Record<string, unknown>>;
  try {
    pcbs = await allPcbs(ctx);
  } catch (err) {
    throw lookupUnavailable(`DMT_Pcb.getPcbInfo failed: ${message(cause)}; ${message(err)}`);
  }
  return pcbs.find((pcb) => pcb.uuid === uuid);
}

/** Identify the target as a PCB or schematic page of the open project, or refuse. */
async function resolveTargetDocument(
  ctx: ToolContext,
  uuid: string,
  projectUuid: string,
): Promise<ProjectDocument> {
  const pcb = await pcbInfo(ctx, uuid);
  if (pcb) {
    if (pcb.parentProjectUuid !== projectUuid) {
      throw new TargetDocumentSwitchError(
        'project_mismatch',
        `PCB ${uuid} does not belong to the open project ${projectUuid}.`,
      );
    }
    return { uuid, name: nonEmpty(pcb.name) ?? '', documentType: 3 };
  }
  let pages: ProjectDocument[];
  try {
    pages = await listProjectSchematicPages(ctx);
  } catch (err) {
    throw new TargetDocumentSwitchError(
      'validation_unavailable',
      `Could not list the schematic pages of the open project (${message(err)}).`,
    );
  }
  const page = pages.find((entry) => entry.uuid === uuid);
  if (page) return page;
  throw new TargetDocumentSwitchError(
    'not_found',
    `${uuid} is not a schematic page or PCB of the open project ${projectUuid}.`,
  );
}

const KIND: Record<TargetDocumentType, 'pcb' | 'schematic'> = { 1: 'schematic', 3: 'pcb' };

function domainLabel(domain: DocumentDomain): string {
  if (domain === 'pcb') return 'a PCB';
  return domain === 'schematic' ? 'a schematic page' : 'a schematic page or PCB';
}

interface TargetRequest {
  uuid: string;
  domain: DocumentDomain;
  expectedPcbUuid?: unknown;
  expectedSchematicPageUuid?: unknown;
  expectedProjectUuid?: unknown;
  /** Permission and selector checks on the resolved target, before any switch. */
  vet?: (target: ProjectDocument) => Promise<void>;
}

function assertNoConflictingExpectation(request: TargetRequest, type?: TargetDocumentType): void {
  const { uuid, expectedPcbUuid: pcb, expectedSchematicPageUuid: page } = request;
  const conflict =
    (pcb !== undefined && (pcb !== uuid || type === 1)) ||
    (page !== undefined && (page !== uuid || type === 3));
  if (conflict) {
    throw new TargetDocumentSwitchError(
      'conflicting_expected_document',
      'expectedPcbUuid/expectedSchematicPageUuid must name the same document as targetDocumentUuid.',
    );
  }
}

async function readFocusOrRefuse(ctx: ToolContext): Promise<FocusSnapshot | undefined> {
  try {
    return await readFocusedDocument(ctx);
  } catch (err) {
    throw new TargetDocumentSwitchError(
      'focus_unreadable',
      `Could not read the focused EasyEDA document (${message(err)}).`,
    );
  }
}

async function projectOrRefuse(ctx: ToolContext, request: TargetRequest): Promise<string> {
  let projectUuid: string | undefined;
  try {
    projectUuid = await readCurrentProjectUuid(ctx);
  } catch (err) {
    throw new TargetDocumentSwitchError(
      'project_unavailable',
      `Could not read the open project (${message(err)}).`,
    );
  }
  if (projectUuid === undefined) {
    throw new TargetDocumentSwitchError('project_unavailable', 'No EasyEDA project is open.');
  }
  if (request.expectedProjectUuid !== undefined && request.expectedProjectUuid !== projectUuid) {
    throw new TargetDocumentSwitchError(
      'project_mismatch',
      'expectedProjectUuid does not match the open project.',
    );
  }
  return projectUuid;
}

function focusedTarget(
  focus: FocusSnapshot | undefined,
  uuid: string,
): TargetDocumentType | undefined {
  if (focus?.uuid !== uuid) return undefined;
  return focus.documentType === 1 || focus.documentType === 3 ? focus.documentType : undefined;
}

export interface SwitchState {
  previous?: FocusSnapshot;
  /** openDocument was called: the previous tab must be re-activated. */
  attempted: boolean;
  target?: ProjectDocument;
  /** Tab of the target, read back from the confirmed focus. */
  targetTabId?: string;
}

async function openActivateAndWait(ctx: ToolContext, uuid: string): Promise<void> {
  const step = async (reason: TargetSwitchReason, run: () => Promise<boolean>, what: string) => {
    let ok = false;
    let detail = '';
    try {
      ok = await run();
    } catch (err) {
      detail = ` (${message(err)})`;
    }
    if (!ok) throw new TargetDocumentSwitchError(reason, `${what}${detail}.`, true);
  };
  let tabId: string | undefined;
  await step(
    'open_failed',
    async () => {
      tabId = nonEmpty(await callNative(ctx, 'DMT_EditorControl.openDocument', [uuid]));
      return tabId !== undefined;
    },
    'DMT_EditorControl.openDocument returned no tab id',
  );
  await step(
    'activate_failed',
    async () => (await callNative(ctx, 'DMT_EditorControl.activateDocument', [tabId])) === true,
    'DMT_EditorControl.activateDocument did not confirm the switch',
  );
  await step(
    'ready_timeout',
    async () =>
      (await callNative(
        ctx,
        'DMT_EditorControl.waitForDocumentReady',
        [tabId, TARGET_READY_TIMEOUT_MS],
        { timeoutMs: TARGET_READY_TIMEOUT_MS + 10_000 },
      )) === true,
    `The target document was not ready within ${TARGET_READY_TIMEOUT_MS} ms`,
  );
}

async function targetFromFocus(
  ctx: ToolContext,
  request: TargetRequest,
  focus: FocusSnapshot | undefined,
  projectUuid: string,
): Promise<ProjectDocument> {
  const focusedType = focusedTarget(focus, request.uuid);
  return focusedType !== undefined && focus?.projectUuid === projectUuid
    ? { uuid: request.uuid, name: '', documentType: focusedType }
    : resolveTargetDocument(ctx, request.uuid, projectUuid);
}

async function confirmSwitched(
  ctx: ToolContext,
  target: ProjectDocument,
  projectUuid: string,
  state: SwitchState,
): Promise<void> {
  let after: FocusSnapshot | undefined;
  try {
    after = await readFocusedDocument(ctx);
  } catch {
    after = undefined;
  }
  if (
    focusedTarget(after, target.uuid) !== target.documentType ||
    after?.projectUuid !== projectUuid
  ) {
    throw new TargetDocumentSwitchError(
      'focus_not_confirmed',
      'After switching, the focused document is not the target.',
      true,
    );
  }
  state.targetTabId = after.tabId;
}

/**
 * Validate the target and focus it. Fills `state` as it goes so the caller can restore the
 * previous tab even when this throws. Throws TargetDocumentSwitchError on any failure.
 */
export async function focusTargetDocument(
  ctx: ToolContext,
  request: TargetRequest,
  state: SwitchState,
): Promise<ProjectDocument> {
  assertNoConflictingExpectation(request);
  const focus = await readFocusOrRefuse(ctx);
  state.previous = focus;
  const projectUuid = await projectOrRefuse(ctx, request);
  const target = await targetFromFocus(ctx, request, focus, projectUuid);
  await request.vet?.(target);
  if (!domainAccepts(request.domain, target.documentType)) {
    throw new TargetDocumentSwitchError(
      'domain_mismatch',
      `${request.uuid} is a ${KIND[target.documentType] === 'pcb' ? 'PCB' : 'schematic page'}, but this tool needs ${domainLabel(request.domain)}.`,
    );
  }
  assertNoConflictingExpectation(request, target.documentType);
  state.target = target;
  if (focusedTarget(focus, request.uuid) !== undefined) {
    state.targetTabId = focus?.tabId;
    return target;
  }
  state.attempted = true;
  await openActivateAndWait(ctx, request.uuid);
  await confirmSwitched(ctx, target, projectUuid, state);
  return target;
}

/** Re-activate the previously focused tab and confirm it by read-back. */
export async function restorePreviousFocus(
  ctx: ToolContext,
  previous: FocusSnapshot | undefined,
): Promise<{ restored: boolean; restoreError?: string }> {
  if (previous?.tabId === undefined) {
    return { restored: false, restoreError: 'No previously focused tab was recorded.' };
  }
  try {
    const activated = await callNative(ctx, 'DMT_EditorControl.activateDocument', [previous.tabId]);
    if (activated !== true) {
      return { restored: false, restoreError: 'activateDocument did not confirm the restore.' };
    }
    const now = await readFocusedDocument(ctx);
    return now?.uuid === previous.uuid
      ? { restored: true }
      : { restored: false, restoreError: 'Focus was not confirmed on the previous document.' };
  } catch (err) {
    return { restored: false, restoreError: message(err) };
  }
}

export const RESTORE_SUPPRESSED_ERROR =
  'Restoration was suppressed after a timed-out or unknown-outcome native call; focus may still be on the target. Untargeted document calls are refused until a targeted call confirms focus.';

/**
 * Settle focus after a switch: restore and confirm it, or (after a timeout, or a failed
 * restore) mark it unconfirmed so queued implicit-target calls refuse.
 */
export async function settleSwitchedFocus(
  tracker: TimeoutTracker,
  previous: FocusSnapshot | undefined,
): Promise<{ restored: boolean; restoreError?: string; restoreSuppressed?: boolean }> {
  if (tracker.timedOut) {
    markDocumentFocusUnconfirmed(
      'A targeted switch timed out, so the previous focus was not restored.',
    );
    return { restored: false, restoreError: RESTORE_SUPPRESSED_ERROR, restoreSuppressed: true };
  }
  const outcome = await restorePreviousFocus(tracker.ctx, previous);
  if (outcome.restored) confirmDocumentFocus();
  else {
    markDocumentFocusUnconfirmed(
      `A targeted switch could not restore and confirm the previous focus (${outcome.restoreError ?? 'unconfirmed'}).`,
    );
  }
  return outcome;
}

// ── Document-domain permissions (configured TOOL_SCOPES) ─────────────────────

type RegistryModule = typeof import('./registry.js');
let registryModule: Promise<RegistryModule> | undefined;

/** Lazy: registry.ts imports this module, so a static import would be circular. */
function loadRegistry(): Promise<RegistryModule> {
  registryModule ??= import('./registry.js');
  return registryModule;
}

const PROBE_TOOL: ToolDefinition = {
  name: 'easyeda_document_domain_probe',
  title: 'probe',
  description: 'probe',
  profile: 'full',
  evidence: ['inferred'],
  risk: 'low',
  confirmWrite: false,
  group: 'board',
  version: '1.0.0',
  annotations: {},
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  handler: () => Promise.resolve({}),
};

const DOMAIN_SCOPE_PROBES: Readonly<Record<string, { group: string; confirmWrite: boolean }>> = {
  'pcb:read': { group: 'board', confirmWrite: false },
  'pcb:write': { group: 'pcb-write', confirmWrite: true },
  'schematic:read': { group: 'schematic', confirmWrite: false },
  'schematic:write': { group: 'schematic', confirmWrite: true },
};

function configuredScopes(ctx: ToolContext): string {
  return typeof ctx.config.TOOL_SCOPES === 'string' ? ctx.config.TOOL_SCOPES : '*';
}

/** Whether the configured TOOL_SCOPES grant one document-domain scope (e.g. 'pcb:read'). */
export async function documentScopePermitted(ctx: ToolContext, scope: string): Promise<boolean> {
  const probe = Object.hasOwn(DOMAIN_SCOPE_PROBES, scope) ? DOMAIN_SCOPE_PROBES[scope] : undefined;
  if (probe === undefined) return false;
  const { isToolScopeAllowedByServer } = await loadRegistry();
  return isToolScopeAllowedByServer({ ...PROBE_TOOL, ...probe }, configuredScopes(ctx));
}

/**
 * Whether the configured scopes let `tool` act on a document of this type: among the tool's
 * own required scopes, those of the target's domain must be granted. Tools whose scopes name
 * no document domain (exports) are governed by their own authorization only.
 */
export async function targetDomainPermitted(
  ctx: ToolContext,
  tool: ToolDefinition,
  documentType: TargetDocumentType,
): Promise<boolean> {
  const { getRequiredToolScopes } = await loadRegistry();
  const prefix = `${KIND[documentType]}:`;
  const own = getRequiredToolScopes(tool).filter((scope) => scope.startsWith(prefix));
  for (const scope of own) if (await documentScopePermitted(ctx, scope)) return true;
  return own.length === 0;
}

// ── Handler input: which controls the original handler schema declares ──────

const EXPECTED_KEYS = ['expectedPcbUuid', 'expectedSchematicPageUuid'] as const;

let injectedControls: Promise<Record<string, unknown>> | undefined;

/**
 * The expected*Uuid schemas the registry adds to document write tools that do not declare
 * them (registry withDocumentControls). A key whose schema is one of these was not declared
 * by the original handler schema, so a strict handler would reject it.
 */
function registryInjectedControls(): Promise<Record<string, unknown>> {
  injectedControls ??= loadRegistry().then(({ ToolRegistry }) => {
    const probe = new ToolRegistry();
    probe.register({
      ...PROBE_TOOL,
      name: 'easyeda_pcb_control_probe',
      confirmWrite: true,
      group: 'pcb-write',
    });
    const schema = probe.get('easyeda_pcb_control_probe')?.inputSchema;
    return schema instanceof z.ZodObject ? { ...schema.shape } : {};
  });
  return injectedControls;
}

/** True when the tool's original (pre-registry) input schema declares `key`. */
export async function handlerDeclares(tool: ToolDefinition, key: string): Promise<boolean> {
  if (!(tool.inputSchema instanceof z.ZodObject)) return false;
  const own: unknown = tool.inputSchema.shape[key];
  if (own === undefined) return false;
  if (!(EXPECTED_KEYS as readonly string[]).includes(key)) return true;
  return own !== (await registryInjectedControls())[key];
}

function isStrictObject(schema: z.ZodType): boolean {
  return schema instanceof z.ZodObject && schema.def.catchall?._zod.def.type === 'never';
}

/**
 * Targeted handler input without the expected*Uuid pin a strict original handler schema does
 * not declare (it would reject it as an unrecognized key). The bridge guard still receives the
 * pin from the controls, so the handler's admission pin, read from the focused document
 * through the guarded bridge, can only be the target.
 */
async function handlerInputFor(tool: ToolDefinition, input: unknown): Promise<unknown> {
  if (!isRecord(input) || !isStrictObject(tool.inputSchema)) return input;
  const present = EXPECTED_KEYS.filter((key) => input[key] !== undefined);
  if (present.length === 0) return input;
  const rest = { ...input };
  for (const key of present) if (!(await handlerDeclares(tool, key))) delete rest[key];
  return rest;
}

// ── Guarded execution (expectedPcbUuid / expectedSchematicPageUuid) ───────────

/** Guarded native evidence must never identify a different document than the caller selected. */
function verifiedTargetDocumentEvidence(
  value: unknown,
  expectedPcbUuid: unknown,
  expectedSchematicPageUuid: unknown,
  expectedProjectUuid: unknown,
) {
  const parsed = DOCUMENT_TARGET_RESULT.safeParse(value);
  const expectedType = expectedPcbUuid !== undefined ? 'pcb' : 'schematic';
  const expectedUuid = expectedPcbUuid ?? expectedSchematicPageUuid;
  if (
    !parsed.success ||
    parsed.data.uuid !== expectedUuid ||
    parsed.data.documentType !== expectedType ||
    (expectedProjectUuid !== undefined && parsed.data.projectUuid !== expectedProjectUuid) ||
    !parsed.data.name.trim()
  ) {
    throw new Error('TARGET_DOCUMENT_EVIDENCE_MISMATCH: selected document could not be verified.');
  }
  return parsed.data;
}

async function assertGuardSupport(ctx: ToolContext, expectedProjectUuid: unknown): Promise<void> {
  const status = rawRecord(await ctx.bridge.call('system.getStatus', {}));
  if (status.documentTargetGuard !== true) {
    throw new Error(
      'TARGET_DOCUMENT_GUARD_UNAVAILABLE: active extension does not support focused-document write guards; update and restart the EasyEDA extension. No write attempted.',
    );
  }
  if (expectedProjectUuid !== undefined && status.documentProjectGuard !== true) {
    throw new Error(
      'TARGET_PROJECT_GUARD_UNAVAILABLE: active extension does not support focused-project guards; update and restart it. No write attempted.',
    );
  }
}

function rawRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

type GuardKind = 'pcb' | 'schematic';
type RouteKind = GuardKind | 'either';

const pcbRoute = (): RouteKind => 'pcb';

/**
 * Focus-dependent bridge routes the extension guard verifies (mirror of
 * easyeda-bridge-extension/src/document-target-guard.ts FOCUS_DEPENDENT_ROUTES): each accepts
 * an expectation of the listed kind, is rechecked around the native call and returns
 * targetDocument evidence, which the wrapper then requires. export.designFile's kind follows
 * the file kind; the extension refuses a mismatched expectation, so either is forwarded.
 * Keep in sync: tests/unit/tools/document-targeting.test.ts compares the two tables.
 */
export const FOCUS_DEPENDENT_ROUTES: Readonly<
  Record<string, (params: Record<string, unknown>) => RouteKind>
> = {
  'board.getDimensions': pcbRoute,
  'board.getDesignRules': pcbRoute,
  'board.getFeatures': pcbRoute,
  'board.getStackup': pcbRoute,
  'board.listLayers': pcbRoute,
  'board.exportGerbers': pcbRoute,
  'board.export3d': pcbRoute,
  'board.preview3d': pcbRoute,
  'export.pickPlace': pcbRoute,
  'export.odb': pcbRoute,
  'export.pdf': (params) => (params.what === 'schematic' ? 'schematic' : 'pcb'),
  'export.netlist': () => 'either',
  'export.designFile': () => 'either',
  'pcb.exportBom': pcbRoute,
  'pcb.exportRouteContext': pcbRoute,
  'pcb.zonePreflight': pcbRoute,
};

function focusRoute(method: string) {
  return Object.hasOwn(FOCUS_DEPENDENT_ROUTES, method) ? FOCUS_DEPENDENT_ROUTES[method] : undefined;
}

/** Whether the extension guard can verify a `kind` expectation on `method`. */
export function guardSupportsRoute(
  method: string,
  kind: GuardKind,
  params: Record<string, unknown> = {},
): boolean {
  if (method === 'api.call') return true;
  const routed = focusRoute(method)?.(params);
  if (routed === undefined) return method.startsWith(`${kind}.`);
  return routed === 'either' || routed === kind;
}

function guardedParams(
  method: string,
  params: unknown,
  controls: Record<string, unknown>,
): { params: Record<string, unknown>; guarded: boolean } {
  const { expectedPcbUuid, expectedSchematicPageUuid, expectedProjectUuid } = controls;
  const base = rawRecord(params);
  const pcb = expectedPcbUuid !== undefined && guardSupportsRoute(method, 'pcb', base);
  const page =
    expectedSchematicPageUuid !== undefined && guardSupportsRoute(method, 'schematic', base);
  const guarded = pcb || page;
  return {
    params: {
      ...base,
      ...(pcb ? { expectedPcbUuid } : {}),
      ...(page ? { expectedSchematicPageUuid } : {}),
      ...(guarded && expectedProjectUuid !== undefined ? { expectedProjectUuid } : {}),
    },
    guarded,
  };
}

interface GuardedRunOptions {
  /** Refuse every bridge route the extension cannot guard (artifact-writing tools). */
  guardedRoutesOnly?: boolean;
}

interface GuardedRun {
  result: unknown;
  targetDocument?: z.infer<typeof DOCUMENT_TARGET_RESULT>;
  /** First bridge route refused because the guard cannot cover it. */
  refusedRoute?: string;
  /** Any bridge request was sent (beyond the guard capability check). */
  dispatched: boolean;
  /** The handler threw after a route was refused (settled by the artifact check). */
  thrown?: unknown;
}

function unguardedRouteError(method: string): Error {
  return new Error(
    `TARGET_ROUTE_UNGUARDED: ${method} cannot carry the target-document guard, so it was not sent.`,
  );
}

async function guardedRun(
  context: ToolContext,
  tool: ToolDefinition,
  controls: Record<string, unknown>,
  handlerInput: unknown,
  options: GuardedRunOptions = {},
): Promise<GuardedRun> {
  const { expectedPcbUuid, expectedSchematicPageUuid, expectedProjectUuid } = controls;
  const bridge = context.bridge;
  await assertGuardSupport(context, expectedProjectUuid);
  const run: GuardedRun = { result: undefined, dispatched: false };
  const wrapped: ToolContext = {
    ...context,
    bridge: {
      ...bridge,
      call: async <TParams, TResult>(
        method: string,
        params?: TParams,
        opts?: { timeoutMs?: number; traceparent?: string },
      ): Promise<TResult> => {
        const request = guardedParams(method, params, controls);
        if (options.guardedRoutesOnly && !request.guarded) {
          run.refusedRoute ??= method;
          throw unguardedRouteError(method);
        }
        run.dispatched = true;
        const result = await bridge.call<Record<string, unknown>, TResult>(
          method,
          request.params,
          opts,
        );
        const evidence = isRecord(result) ? result.targetDocument : undefined;
        if (evidence !== undefined || (request.guarded && focusRoute(method) !== undefined)) {
          // A guarded focus-dependent route must prove the target; no evidence never passes.
          run.targetDocument = verifiedTargetDocumentEvidence(
            evidence,
            expectedPcbUuid,
            expectedSchematicPageUuid,
            expectedProjectUuid,
          );
        }
        return result;
      },
    },
  };
  try {
    run.result = await tool.handler(wrapped, handlerInput);
  } catch (err) {
    if (run.refusedRoute === undefined) throw err;
    run.thrown = err;
  }
  return run;
}

function withEvidence(run: GuardedRun): unknown {
  return run.targetDocument && isRecord(run.result)
    ? { ...run.result, targetDocument: run.targetDocument }
    : run.result;
}

/**
 * Run the tool handler; when the parsed input carries expectedPcbUuid /
 * expectedSchematicPageUuid every bridge route the extension guard supports (pcb.* /
 * schematic.* / api.call / FOCUS_DEPENDENT_ROUTES) is guarded and the verified targetDocument
 * evidence is added to the result. Without an explicit document, an implicit-target call
 * refuses while editor focus is unconfirmed (document-focus-lock.ts).
 */
export async function executeGuardedHandler(
  context: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
): Promise<unknown> {
  const controls = rawRecord(parsed);
  const { expectedPcbUuid, expectedSchematicPageUuid } = controls;
  if (expectedPcbUuid === undefined && expectedSchematicPageUuid === undefined) {
    assertImplicitDocumentFocusUsable();
    return tool.handler(context, parsed);
  }
  const run = await guardedRun(context, tool, controls, parsed);
  if (run.targetDocument) confirmDocumentFocus();
  return withEvidence(run);
}

// ── Targeted execution ──────────────────────────────────────────────────────

const TARGET_CONTROL_KEYS = ['targetDocumentUuid', 'restoreFocus'] as const;

/** Parsed input without the registry-only targeting controls. */
export function withoutTargetControls(parsed: unknown): unknown {
  if (!isRecord(parsed) || !TARGET_CONTROL_KEYS.some((key) => key in parsed)) return parsed;
  const rest = { ...parsed };
  for (const key of TARGET_CONTROL_KEYS) delete rest[key];
  return rest;
}

export function targetDocumentUuidOf(parsed: unknown): string | undefined {
  return isRecord(parsed) ? nonEmpty(parsed.targetDocumentUuid) : undefined;
}

function declaresKey(tool: ToolDefinition, key: string): boolean {
  return tool.inputSchema instanceof z.ZodObject && key in tool.inputSchema.shape;
}

function scopeAccepts(tool: ToolDefinition, value: string): boolean {
  if (!(tool.inputSchema instanceof z.ZodObject)) return false;
  const scope: unknown = tool.inputSchema.shape.scope;
  return scope instanceof z.ZodType && scope.safeParse(value).success;
}

function selectorConflict(detail: string, switchAttempted = false): TargetDocumentSwitchError {
  return new TargetDocumentSwitchError('conflicting_selector', detail, switchAttempted);
}

/** Schematic read scope (focused | page | all_pages): a targeted call reads the target page. */
function focusedReadScope(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  target: ProjectDocument,
): Record<string, unknown> {
  if (!scopeAccepts(tool, 'focused') || !scopeAccepts(tool, 'all_pages')) return input;
  if (input.scope === 'all_pages') {
    throw selectorConflict(
      "scope 'all_pages' reads every page; a targeted call reads only the target page.",
    );
  }
  if (input.pageUuid !== undefined && input.pageUuid !== target.uuid) {
    throw selectorConflict('pageUuid names a different page than targetDocumentUuid.');
  }
  const { pageUuid: _page, ...rest } = input;
  return { ...rest, scope: 'focused' };
}

/** Document-kind scope (export PDF: schematic | board) must name the target's kind. */
function documentKindScope(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  target: ProjectDocument,
): Record<string, unknown> {
  if (!scopeAccepts(tool, 'board') || !scopeAccepts(tool, 'schematic')) return input;
  const wanted = target.documentType === 3 ? 'board' : 'schematic';
  if (input.scope !== wanted) {
    throw selectorConflict(`scope must be '${wanted}' for this target document.`);
  }
  return input;
}

/** An independent PCB selector must name the target PCB. */
function samePcbId(tool: ToolDefinition, input: Record<string, unknown>, target: ProjectDocument) {
  if (declaresKey(tool, 'pcbId') && input.pcbId !== undefined && input.pcbId !== target.uuid) {
    throw selectorConflict('pcbId names a different PCB than targetDocumentUuid.');
  }
  return input;
}

/**
 * Reconcile the tool's own document selectors with the target (before any switch): read
 * scopes become focused-document reads, aggregate scopes and foreign page/PCB ids refuse.
 */
export function targetedSelectors(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  target: ProjectDocument,
): Record<string, unknown> {
  return samePcbId(
    tool,
    documentKindScope(tool, focusedReadScope(tool, input, target), target),
    target,
  );
}

/** Bind a tab selector to the validated target tab, or refuse a different tab. */
function bindTargetTab(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  state: SwitchState,
): Record<string, unknown> {
  if (!declaresKey(tool, 'tabId')) return input;
  const tab = state.targetTabId;
  if (input.tabId !== undefined && input.tabId !== tab) {
    throw selectorConflict('tabId is not the tab of the target document.', state.attempted);
  }
  return tab === undefined ? input : { ...input, tabId: tab };
}

async function focusStillOn(ctx: ToolContext, target: ProjectDocument): Promise<boolean> {
  const focus = await readFocusedDocument(ctx).catch(() => undefined);
  return focusedTarget(focus, target.uuid) === target.documentType;
}

function baseReport(uuid: string, state: SwitchState): DocumentSwitchReport {
  return {
    switched: state.attempted,
    targetDocumentUuid: uuid,
    ...(state.target ? { targetDocumentType: KIND[state.target.documentType] } : {}),
    ...(state.target?.name ? { targetName: state.target.name } : {}),
    ...(state.previous ? { previousDocumentUuid: state.previous.uuid } : {}),
    focusConfirmed: false,
    restored: false,
  };
}

function sideEffectOf(tool: ToolDefinition): string {
  return tool.sideEffect ?? (tool.confirmWrite ? 'design-mutation' : 'read-only');
}

interface TargetedCall {
  tool: ToolDefinition;
  target: ProjectDocument;
  state: SwitchState;
  report: DocumentSwitchReport;
  /** Input with selectors reconciled to the target (targetedSelectors). */
  input: Record<string, unknown>;
}

/** An artifact may be published only with guard evidence for the target. */
function assertArtifactEvidence(call: TargetedCall, run: GuardedRun): void {
  if (run.refusedRoute !== undefined && !run.dispatched) {
    throw new TargetDocumentSwitchError(
      'artifact_guard_unavailable',
      `${call.tool.name} writes an artifact through ${run.refusedRoute}, which the extension cannot guard to the target document; run it untargeted on the focused document instead.`,
      call.state.attempted,
    );
  }
  if (run.refusedRoute !== undefined || run.targetDocument === undefined) {
    throw new Error(
      `TARGET_ARTIFACT_UNVERIFIED: ${call.tool.name} produced no guarded evidence that its artifact came from the target document${run.refusedRoute ? ` (${run.refusedRoute} could not be guarded)` : ''}; do not use any file it wrote.`,
    );
  }
}

async function runOnTarget(tracker: TimeoutTracker, call: TargetedCall): Promise<unknown> {
  const { tool, target, report } = call;
  const key = target.documentType === 3 ? 'expectedPcbUuid' : 'expectedSchematicPageUuid';
  const controls = { ...bindTargetTab(tool, call.input, call.state), [key]: target.uuid };
  const artifact = sideEffectOf(tool) === 'artifact-write';
  let run: GuardedRun;
  try {
    run = await guardedRun(tracker.ctx, tool, controls, await handlerInputFor(tool, controls), {
      guardedRoutesOnly: artifact,
    });
  } catch (err) {
    tracker.noteError(err);
    throw err;
  }
  tracker.noteResult(run.result);
  if (artifact) assertArtifactEvidence(call, run);
  if (run.thrown !== undefined) throw run.thrown;
  if (tracker.timedOut) return withEvidence(run);
  report.focusHeldAfterRun = await focusStillOn(tracker.ctx, target);
  if (!report.focusHeldAfterRun && sideEffectOf(tool) === 'read-only') {
    throw new Error(
      'TARGET_FOCUS_CHANGED: focus left the target document during the call, so the read cannot be attributed to it.',
    );
  }
  return withEvidence(run);
}

export interface TargetedRunOptions {
  /** Re-activate the previously focused tab afterwards (default true). */
  restoreFocus?: boolean;
}

/** Restore (or, after a timeout or failed switch, mark unconfirmed) once the call is over. */
async function settleFocus(
  tracker: TimeoutTracker,
  state: SwitchState,
  report: DocumentSwitchReport,
  options: TargetedRunOptions,
): Promise<void> {
  if (tracker.timedOut) report.timedOut = true;
  if (state.attempted && options.restoreFocus !== false) {
    Object.assign(report, await settleSwitchedFocus(tracker, state.previous));
    return;
  }
  const confirmedOnTarget = report.focusConfirmed && report.focusHeldAfterRun === true;
  if (state.attempted && (tracker.timedOut || !confirmedOnTarget)) {
    markDocumentFocusUnconfirmed('A targeted switch left editor focus unconfirmed.');
  } else if (confirmedOnTarget && !tracker.timedOut) {
    confirmDocumentFocus();
  }
}

/** Permission and selector checks on the resolved target, before any switch. */
function vetTarget(ctx: ToolContext, call: Pick<TargetedCall, 'tool' | 'input'>) {
  return async (target: ProjectDocument): Promise<void> => {
    if (!(await targetDomainPermitted(ctx, call.tool, target.documentType))) {
      throw new TargetDocumentSwitchError(
        'not_permitted',
        'The configured tool scopes do not allow this tool on the target document.',
      );
    }
    call.input = targetedSelectors(call.tool, call.input, target);
  };
}

/**
 * Run a document-scoped tool against `targetDocumentUuid` (caller holds the exclusive lock).
 * Returns the tool result with `documentSwitch`; errors carry the report (documentSwitchReportFor).
 */
export async function executeTargeted(
  ctx: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
  options: TargetedRunOptions = {},
): Promise<unknown> {
  const uuid = targetDocumentUuidOf(parsed);
  const domain = documentDomainForTool(tool);
  if (uuid === undefined || domain === undefined) {
    throw new TargetDocumentSwitchError(
      'not_document_scoped',
      `${tool.name} does not act on a focused schematic page or PCB.`,
    );
  }
  const input = rawRecord(parsed);
  const tracker = trackTimeouts(ctx);
  const state: SwitchState = { attempted: false };
  const selection = { tool, input: rawRecord(withoutTargetControls(parsed)) };
  let report = baseReport(uuid, state);
  try {
    const vet = vetTarget(tracker.ctx, selection);
    const target = await focusTargetDocument(tracker.ctx, { uuid, domain, ...input, vet }, state);
    report = { ...baseReport(uuid, state), focusConfirmed: true };
    const result = await runOnTarget(tracker, { ...selection, target, state, report });
    return isRecord(result) ? { ...result, documentSwitch: report } : result;
  } catch (err) {
    tracker.noteError(err);
    report = { ...baseReport(uuid, state), ...pickRun(report) };
    attachReport(err, report);
    throw err;
  } finally {
    await settleFocus(tracker, state, report, options);
  }
}

function pickRun(report: DocumentSwitchReport): Partial<DocumentSwitchReport> {
  return {
    focusConfirmed: report.focusConfirmed,
    ...(report.focusHeldAfterRun !== undefined
      ? { focusHeldAfterRun: report.focusHeldAfterRun }
      : {}),
  };
}
