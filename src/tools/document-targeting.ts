import { z } from 'zod';
import type { ToolContext, ToolDefinition } from './types.js';
import { bridgeErrorCode, callNative, isBridgeTimeout } from './native-call.js';
import {
  type DocumentDomain,
  type TargetDocumentType,
  documentDomainForTool,
  domainAccepts,
} from './document-scope.js';
import {
  assertImplicitDocumentFocusUsable,
  confirmDocumentFocus,
  implicitDocumentFocusRefusal,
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
  | 'not_document_scoped'
  | 'no_restorable_previous_tab';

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

/**
 * A native identity (uuid, tab id) read from EasyEDA. The extension serializes a throwing
 * getter as an `ERROR: ...` string, which is never an observed identity.
 */
function observedId(value: unknown): string | undefined {
  const id = nonEmpty(value);
  return id === undefined || id.startsWith('ERROR:') ? undefined : id;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Typed timeout tracking and the post-timeout dispatch gate ───────────────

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

/** A bridge failure that is a typed timeout (bridge deadline or a native *TIMEOUT code). */
function isTypedTimeout(err: unknown): boolean {
  return isBridgeTimeout(err) || isTimeoutCode(bridgeErrorCode(err));
}

/** A bridge answer that carries a native structured timeout (e.g. PERSIST_TIMEOUT). */
function bridgeResultTimedOut(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (isTimeoutCode(value.code) || isTimeoutCode(value.errorCode)) return true;
  if (isRecord(value.error) && isTimeoutCode(value.error.code)) return true;
  return isRecord(value.result) && isTimeoutCode(value.result.code);
}

/** Getter / list names: the only requests that may be sent as a post-timeout diagnostic. */
const READ_ONLY_NAME = /^(get|list|is|has)(?![a-z])/;

/**
 * Read-only bridge methods without a getter name (subset of the bridge manager's read-only
 * version-drift allowlist; checks, exports and captures are excluded).
 */
const READ_ONLY_BRIDGE_METHODS = new Set([
  'library.editorState',
  'system.inspectComponents',
  'system.inspectWires',
  'system.loaderStatus',
  'system.apiInventory',
  'schematic.searchDevice',
  'schematic.primitiveBounds',
  'schematic.validateNetlist',
  'bom.validate',
  'inventory.search',
  'pcb.zonePreflight',
]);

/**
 * Whether a bridge request is read-only: a get*, list*, is* or has* bridge method (or one of
 * READ_ONLY_BRIDGE_METHODS), or an api.call whose native path names such a getter. Everything
 * else counts as a mutation.
 */
export function isReadOnlyBridgeRequest(method: string, params: unknown): boolean {
  if (READ_ONLY_BRIDGE_METHODS.has(method)) return true;
  const path = method === 'api.call' ? (isRecord(params) ? params.path : undefined) : method;
  if (typeof path !== 'string') return false;
  return READ_ONLY_NAME.test(path.split('.').at(-1) ?? '');
}

/**
 * A bridge request refused because an earlier request of the same invocation timed out (or
 * reported an unknown outcome). It was not sent; the invocation's outcome stays unknown.
 * Timeout-classified: isBridgeTimeout (native-call.ts) matches its code.
 */
export class BridgeTimeoutLockedError extends Error {
  readonly code = 'BRIDGE_TIMEOUT_LOCKED';
  readonly writeOutcome = 'unknown';

  constructor(
    readonly method: string,
    readonly readOnly: boolean,
  ) {
    super(
      `BRIDGE_TIMEOUT_LOCKED: an earlier native call of this invocation timed out, so ${method} was not sent (${readOnly ? 'only one diagnostic read is allowed after a timeout' : 'no mutation is allowed after a timeout'}). The outcome is unknown; read the state back in a new call before any retry.`,
    );
    this.name = 'BridgeTimeoutLockedError';
  }
}

export function isBridgeTimeoutLocked(err: unknown): err is BridgeTimeoutLockedError {
  return err instanceof BridgeTimeoutLockedError;
}

export interface TimeoutTracker {
  /** Context whose bridge records every typed timeout and enforces the post-timeout gate. */
  readonly ctx: ToolContext;
  readonly timedOut: boolean;
  noteError(err: unknown): void;
  noteResult(value: unknown): void;
  noteTimeout(): void;
}

type BridgeCallOptions = { timeoutMs?: number; traceparent?: string };
/** Remaining call arguments exactly as the caller passed them (`opts` or nothing). */
type ExtraArgs = [] | [BridgeCallOptions | undefined];
type BridgeCall = (method: string, params: unknown, extra: ExtraArgs) => Promise<unknown>;

/**
 * `ctx` with its bridge's `call` replaced. Every other bridge member (getters such as the
 * relay's live `connected`, methods) is read from the original bridge on access, not copied.
 */
function withBridgeCall(ctx: ToolContext, call: BridgeCall): ToolContext {
  const bridge = new Proxy(ctx.bridge, {
    get(target, property) {
      if (property === 'call') {
        return (method: string, params?: unknown, ...extra: ExtraArgs) =>
          call(method, params, extra);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
  return { ...ctx, bridge };
}

/** Forward a request with the caller's remaining arguments unchanged. */
function forwardCall(
  bridge: ToolContext['bridge'],
  method: string,
  params: unknown,
  extra: ExtraArgs,
): Promise<unknown> {
  return bridge.call(method, params, ...extra);
}

interface GateState {
  timedOut: boolean;
  diagnosticSent: boolean;
}

/** Post-timeout gate: at most one read-only diagnostic request, never a mutation. */
function admitRequest(state: GateState, method: string, params: unknown): void {
  if (!state.timedOut) return;
  const readOnly = isReadOnlyBridgeRequest(method, params);
  if (!readOnly || state.diagnosticSent) throw new BridgeTimeoutLockedError(method, readOnly);
  state.diagnosticSent = true;
}

/**
 * Track typed timeouts across one invocation and enforce them at its bridge dispatch
 * boundary: every bridge timeout through `ctx` (thrown, or a native *TIMEOUT answer), plus
 * caught handler failures and structured unknown-outcome results reported via note*. Once
 * timed out, the wrapped bridge sends at most one read-only diagnostic request; every other
 * request (any mutation, a second read) throws BridgeTimeoutLockedError without being sent.
 */
export function trackTimeouts(ctx: ToolContext): TimeoutTracker {
  const state: GateState = { timedOut: false, diagnosticSent: false };
  const bridge = ctx.bridge;
  const tracked = withBridgeCall(ctx, async (method, params, extra) => {
    admitRequest(state, method, params);
    try {
      const result = await forwardCall(bridge, method, params, extra);
      if (bridgeResultTimedOut(result)) state.timedOut = true;
      return result;
    } catch (err) {
      if (isTypedTimeout(err)) state.timedOut = true;
      throw err;
    }
  });
  return {
    ctx: tracked,
    get timedOut() {
      return state.timedOut;
    },
    noteError: (err) => {
      if (errorSignalsUnknownOutcome(err)) state.timedOut = true;
    },
    noteResult: (value) => {
      if (resultSignalsUnknownOutcome(value)) state.timedOut = true;
    },
    noteTimeout: () => {
      state.timedOut = true;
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
  const uuid = isRecord(focused) ? observedId(focused.uuid) : undefined;
  if (!isRecord(focused) || uuid === undefined) return undefined;
  return {
    uuid,
    documentType: focused.documentType,
    tabId: observedId(focused.tabId),
    projectUuid: observedId(focused.parentProjectUuid),
  };
}

/** UUID of the open project (DMT_Project.getCurrentProjectInfo). */
export async function readCurrentProjectUuid(ctx: ToolContext): Promise<string | undefined> {
  const project = await callNative(ctx, 'DMT_Project.getCurrentProjectInfo', []);
  return isRecord(project) ? observedId(project.uuid) : undefined;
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
    const uuid = isRecord(row) ? observedId(row.uuid) : undefined;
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
  /** The previous tab is re-activated afterwards: refuse a switch it could not restore. */
  restoreFocus?: boolean;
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
  /** Previous focus, kept private for restoration. */
  previous?: FocusSnapshot;
  /** The configured scopes may see the previous document, so reports may name it. */
  previousVisible?: boolean;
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
      tabId = observedId(await callNative(ctx, 'DMT_EditorControl.openDocument', [uuid]));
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
 * Whether the configured scopes may see a document of this type (read or write scope of its
 * domain). Reports name a previously focused document only when it is visible.
 */
export async function documentTypeVisible(
  ctx: ToolContext,
  documentType: unknown,
): Promise<boolean> {
  if (documentType !== 1 && documentType !== 3) return false;
  const kind = KIND[documentType];
  return (
    (await documentScopePermitted(ctx, `${kind}:read`)) ||
    documentScopePermitted(ctx, `${kind}:write`)
  );
}

/** A switch whose previous tab could not be re-activated afterwards is refused up front. */
function assertRestorable(request: TargetRequest, focus: FocusSnapshot | undefined): void {
  if (request.restoreFocus !== true || focus?.tabId !== undefined) return;
  throw new TargetDocumentSwitchError(
    'no_restorable_previous_tab',
    'The previously focused tab could not be read, so it could not be re-activated afterwards; nothing was switched. Activate the document explicitly (easyeda_document_activate) instead.',
  );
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
  state.previousVisible = await documentTypeVisible(ctx, focus?.documentType);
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
  assertRestorable(request, focus);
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

function declaresKey(tool: ToolDefinition, key: string): boolean {
  return tool.inputSchema instanceof z.ZodObject && key in tool.inputSchema.shape;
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
  /** Page-targeted call: inner schematic reads are normalized to this page (pageScopedParams). */
  pageTarget?: string;
}

interface GuardedRun {
  result: unknown;
  targetDocument?: z.infer<typeof DOCUMENT_TARGET_RESULT>;
  /** First bridge route refused because the guard cannot cover it. */
  refusedRoute?: string;
  /** Any bridge request was sent (beyond the guard capability check). */
  dispatched: boolean;
  /** A request that is not read-only (isReadOnlyBridgeRequest) was sent. */
  mutationDispatched: boolean;
  /** The handler threw after a route was refused (settled by the artifact check). */
  thrown?: unknown;
}

function unguardedRouteError(method: string): Error {
  return new Error(
    `TARGET_ROUTE_UNGUARDED: ${method} cannot carry the target-document guard, so it was not sent.`,
  );
}

// ── Page-targeted inner reads (aggregate schematic selectors) ────────────────

/** Schematic bridge reads whose page selector the extension honours (scope / allPages). */
const PAGE_SELECTOR_READS = new Set(['schematic.listComponents', 'schematic.getSheetInfo']);

/**
 * Bridge reads that only return evidence aggregated over every schematic page. design.erc and
 * schematic.validateNetlist carry the native SCH_Drc.check verdict, which covers the whole
 * focused schematic (every page) and cannot be narrowed to one page, so a page-scoped call
 * refuses them instead of presenting that verdict as the target page's.
 */
const AGGREGATE_ONLY_READS = new Set([
  'system.inspectComponents',
  'design.erc',
  'schematic.validateNetlist',
]);

/** SCH_PrimitiveComponent.getAll / getAllPrimitiveId(componentType?, allSchematicPages?). */
const ALL_PAGES_NATIVE = /^sch_primitivecomponent\d*\.getall(primitiveid)?$/i;

function aggregateReadError(method: string, detail: string): Error {
  return Object.assign(
    new Error(
      `TARGET_PAGE_AGGREGATE_READ: ${method} ${detail}; a page-targeted call reads only the target page, so it was not sent.`,
    ),
    { code: 'TARGET_PAGE_AGGREGATE_READ' },
  );
}

function assertPageScopedNative(params: unknown): void {
  const base = rawRecord(params);
  const args = Array.isArray(base.args) ? (base.args as unknown[]) : [];
  if (typeof base.path === 'string' && ALL_PAGES_NATIVE.test(base.path) && args[1] === true) {
    throw aggregateReadError(base.path, 'asks for every schematic page (allSchematicPages)');
  }
}

/**
 * Inner request of a page-targeted call: page-selector reads are pinned to the focused target
 * page (scope 'focused', listComponents also allPages:false, whose native default is every
 * page); a read that names another page, asks for every page, or can only return aggregate
 * evidence is refused before it is sent.
 */
export function pageScopedParams(method: string, params: unknown, page?: string): unknown {
  if (page === undefined) return params;
  if (AGGREGATE_ONLY_READS.has(method)) {
    throw aggregateReadError(method, 'only returns evidence from every schematic page');
  }
  if (method === 'api.call') assertPageScopedNative(params);
  if (!PAGE_SELECTOR_READS.has(method)) return params;
  const { pageUuid, ...rest } = rawRecord(params);
  if (rest.scope === 'all_pages' || rest.allPages === true) {
    throw aggregateReadError(method, 'asks for every schematic page');
  }
  if (pageUuid !== undefined && pageUuid !== page) {
    throw aggregateReadError(method, 'names a different page than the target');
  }
  const allPages = method === 'schematic.listComponents' ? { allPages: false } : {};
  return { ...rest, scope: 'focused', ...allPages };
}

// ── Guarded run ──────────────────────────────────────────────────────────────

/**
 * An unguarded request while implicit focus is unusable (failed or suppressed restoration):
 * only requests the guard pins to the expected document may run. Refused before anything is
 * sent, or as an unknown outcome once a mutation was already sent.
 */
function assertPinnedWhileUnconfirmed(run: GuardedRun): void {
  const refusal = implicitDocumentFocusRefusal();
  if (refusal === undefined) return;
  if (!run.mutationDispatched) throw refusal;
  throw Object.assign(new Error(`${refusal.message} An earlier request was already sent.`), {
    code: refusal.code,
    writeOutcome: 'unknown',
  });
}

/** Guard parameters for one request, or a refusal before it is sent. */
function admitGuarded(
  run: GuardedRun,
  method: string,
  params: unknown,
  controls: Record<string, unknown>,
  options: GuardedRunOptions,
): { params: Record<string, unknown>; guarded: boolean } {
  const request = guardedParams(
    method,
    pageScopedParams(method, params, options.pageTarget),
    controls,
  );
  if (options.guardedRoutesOnly && !request.guarded) {
    run.refusedRoute ??= method;
    throw unguardedRouteError(method);
  }
  if (!request.guarded) assertPinnedWhileUnconfirmed(run);
  return request;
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
  const run: GuardedRun = { result: undefined, dispatched: false, mutationDispatched: false };
  const wrapped = withBridgeCall(context, async (method, params, extra) => {
    const request = admitGuarded(run, method, params, controls, options);
    run.dispatched = true;
    run.mutationDispatched ||= !isReadOnlyBridgeRequest(method, request.params);
    // The guarded run always forwards the options slot (as before the timeout gate existed).
    const result = await bridge.call(method, request.params, extra[0]);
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
  });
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

// ── Expected-document admission (compatibility and domain authorization) ─────

type ExpectedKind = 'pcb' | 'schematic';

function conflictingExpectation(detail: string): TargetDocumentSwitchError {
  return new TargetDocumentSwitchError('conflicting_expected_document', detail);
}

/**
 * The document kind an explicit expectation pins, after refusing expectations that conflict
 * with each other or with the tool's document domain (they would leave its real routes
 * unguarded).
 */
function expectedKindFor(
  tool: ToolDefinition,
  controls: Record<string, unknown>,
): ExpectedKind | undefined {
  const pcb = controls.expectedPcbUuid !== undefined;
  const page = controls.expectedSchematicPageUuid !== undefined;
  if (pcb && page) {
    throw conflictingExpectation(
      'expectedPcbUuid and expectedSchematicPageUuid cannot both hold: only one document is focused.',
    );
  }
  const domain = documentDomainForTool(tool);
  if ((pcb && domain === 'schematic') || (page && domain === 'pcb')) {
    throw conflictingExpectation(
      `${tool.name} acts on ${domainLabel(domain ?? 'either')}, so ${pcb ? 'expectedPcbUuid' : 'expectedSchematicPageUuid'} cannot pin it.`,
    );
  }
  if (pcb) return 'pcb';
  return page ? 'schematic' : undefined;
}

function notPermitted(detail: string): TargetDocumentSwitchError {
  return new TargetDocumentSwitchError('not_permitted', detail);
}

async function assertKindPermitted(
  ctx: ToolContext,
  tool: ToolDefinition,
  kind: ExpectedKind,
): Promise<void> {
  if (!(await targetDomainPermitted(ctx, tool, kind === 'pcb' ? 3 : 1))) {
    throw notPermitted(
      `The configured tool scopes do not allow ${tool.name} on a ${kind === 'pcb' ? 'PCB' : 'schematic page'}.`,
    );
  }
}

async function readFocusForPin(ctx: ToolContext): Promise<FocusSnapshot & { documentType: 1 | 3 }> {
  const focus = await readFocusOrRefuse(ctx);
  const type = focus?.documentType;
  if (focus === undefined || (type !== 1 && type !== 3)) {
    throw new TargetDocumentSwitchError(
      'domain_mismatch',
      'The focused document is not a schematic page or PCB.',
    );
  }
  return { ...focus, documentType: type };
}

/** Pin an implicit call to the focused document through its tab or its expectation key. */
async function pinToFocus(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  focus: FocusSnapshot & { documentType: 1 | 3 },
): Promise<Record<string, unknown>> {
  const key = focus.documentType === 3 ? 'expectedPcbUuid' : 'expectedSchematicPageUuid';
  const pinned = { ...input, [key]: focus.uuid };
  if (declaresKey(tool, 'tabId')) {
    if (focus.tabId === undefined || (input.tabId !== undefined && input.tabId !== focus.tabId)) {
      throw notPermitted('tabId cannot be authorized against the focused document; omit it.');
    }
    return { ...pinned, tabId: focus.tabId };
  }
  if (await handlerDeclares(tool, key)) return pinned;
  throw notPermitted(`${tool.name} cannot be pinned to the focused document's domain.`);
}

/**
 * Implicit (focused-document) call of an `either`-domain tool whose configured scopes grant
 * only one document domain: read the focused document, authorize its domain and pin the call
 * to it (expectation + tab), so the handler cannot act on another domain. Undefined when every
 * domain is permitted (nothing to authorize).
 */
async function implicitDomainPin(
  ctx: ToolContext,
  tool: ToolDefinition,
  input: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  if (documentDomainForTool(tool) !== 'either') return undefined;
  const pcb = await targetDomainPermitted(ctx, tool, 3);
  const page = await targetDomainPermitted(ctx, tool, 1);
  if (pcb && page) return undefined;
  const focus = await readFocusForPin(ctx);
  if (!(focus.documentType === 3 ? pcb : page)) {
    throw notPermitted(
      `The configured tool scopes do not allow ${tool.name} on the focused document's domain.`,
    );
  }
  return pinToFocus(tool, input, focus);
}

async function runImplicit(
  ctx: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
): Promise<unknown> {
  assertImplicitDocumentFocusUsable();
  const pinned = await implicitDomainPin(ctx, tool, rawRecord(parsed));
  if (pinned === undefined) return tool.handler(ctx, parsed);
  return withEvidence(await guardedRun(ctx, tool, pinned, await handlerInputFor(tool, pinned)));
}

/**
 * Run the tool handler (untargeted). The invocation's bridge enforces the post-timeout gate
 * (trackTimeouts). Expectations must agree with each other and with the tool's domain, and
 * their domain must be allowed by the configured scopes; then every bridge route the
 * extension guard supports (pcb.* / schematic.* / api.call / FOCUS_DEPENDENT_ROUTES) is
 * guarded and the verified targetDocument evidence is added to the result. While editor
 * focus is unconfirmed (document-focus-lock.ts), an implicit-target call refuses, and an
 * expected-document call may send only requests the guard pins.
 */
export async function executeGuardedHandler(
  context: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
): Promise<unknown> {
  const controls = rawRecord(parsed);
  const kind = expectedKindFor(tool, controls);
  const ctx = trackTimeouts(context).ctx;
  if (kind === undefined) return runImplicit(ctx, tool, parsed);
  await assertKindPermitted(ctx, tool, kind);
  // A page-pinned call reports page evidence: its inner reads are page-scoped like a
  // page-targeted call's (pageScopedParams).
  const page = kind === 'schematic' ? controls.expectedSchematicPageUuid : undefined;
  const run = await guardedRun(
    ctx,
    tool,
    controls,
    parsed,
    typeof page === 'string' ? { pageTarget: page } : {},
  );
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
    ...(state.previous && state.previousVisible === true
      ? { previousDocumentUuid: state.previous.uuid }
      : {}),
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
      ...(target.documentType === 1 ? { pageTarget: target.uuid } : {}),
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
    const request = { uuid, domain, ...input, restoreFocus: options.restoreFocus !== false, vet };
    const target = await focusTargetDocument(tracker.ctx, request, state);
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
