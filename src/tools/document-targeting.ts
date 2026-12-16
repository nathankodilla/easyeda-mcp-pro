import { z } from 'zod';
import type { ToolContext, ToolDefinition } from './types.js';
import { callNative } from './native-call.js';
import {
  type DocumentDomain,
  type TargetDocumentType,
  documentDomainForTool,
  domainAccepts,
} from './document-scope.js';

/**
 * Registry-level document targeting: run a document-scoped tool against any schematic page
 * or PCB of the open project by temporarily focusing it. Flow (see executeTargeted):
 * read focus and project, validate the target, open + activate + waitForDocumentReady,
 * re-read focus, run the tool with the existing expectedPcbUuid/expectedSchematicPageUuid
 * guard pinned to the target, then re-activate the previous tab. Tabs are never closed.
 * The caller holds the exclusive document-focus lock (document-focus-lock.ts).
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
});

export type DocumentSwitchReport = z.infer<typeof DOCUMENT_SWITCH_RESULT>;

export type TargetSwitchReason =
  | 'conflicting_expected_document'
  | 'focus_unreadable'
  | 'project_unavailable'
  | 'project_mismatch'
  | 'not_found'
  | 'domain_mismatch'
  | 'validation_unavailable'
  | 'open_failed'
  | 'activate_failed'
  | 'ready_timeout'
  | 'focus_not_confirmed'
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

/** PCBs of the open project (DMT_Pcb.getAllPcbsInfo filtered by parentProjectUuid). */
export async function listProjectPcbs(
  ctx: ToolContext,
  projectUuid: string,
): Promise<ProjectDocument[]> {
  const pcbs = await callNative(ctx, 'DMT_Pcb.getAllPcbsInfo', []);
  if (!Array.isArray(pcbs)) throw new Error('DMT_Pcb.getAllPcbsInfo returned no list.');
  return pcbs.filter(isRecord).flatMap((pcb) => {
    const uuid = nonEmpty(pcb.uuid);
    if (uuid === undefined || pcb.parentProjectUuid !== projectUuid) return [];
    return [{ uuid, name: nonEmpty(pcb.name) ?? '', documentType: 3 as const }];
  });
}

/** Schematic pages of the open project (DMT_Schematic.getAllSchematicPagesInfo). */
export async function listProjectSchematicPages(ctx: ToolContext): Promise<ProjectDocument[]> {
  const pages = await callNative(ctx, 'DMT_Schematic.getAllSchematicPagesInfo', []);
  if (!Array.isArray(pages)) {
    throw new Error('DMT_Schematic.getAllSchematicPagesInfo returned no list.');
  }
  return pages.filter(isRecord).flatMap((page) => {
    const uuid = nonEmpty(page.uuid);
    return uuid === undefined
      ? []
      : [{ uuid, name: nonEmpty(page.name) ?? '', documentType: 1 as const }];
  });
}

async function pcbInfo(
  ctx: ToolContext,
  uuid: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const pcb = await callNative(ctx, 'DMT_Pcb.getPcbInfo', [uuid]);
    return isRecord(pcb) && pcb.uuid === uuid ? pcb : undefined;
  } catch {
    // A non-PCB UUID may make the native getter throw; the page lookup decides.
    return undefined;
  }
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
  const focusedType = focusedTarget(focus, request.uuid);
  const target =
    focusedType !== undefined && focus?.projectUuid === projectUuid
      ? { uuid: request.uuid, name: '', documentType: focusedType }
      : await resolveTargetDocument(ctx, request.uuid, projectUuid);
  if (!domainAccepts(request.domain, target.documentType)) {
    throw new TargetDocumentSwitchError(
      'domain_mismatch',
      `${request.uuid} is a ${KIND[target.documentType] === 'pcb' ? 'PCB' : 'schematic page'}, but this tool needs ${domainLabel(request.domain)}.`,
    );
  }
  assertNoConflictingExpectation(request, target.documentType);
  state.target = target;
  if (focusedType !== undefined) return target;
  state.attempted = true;
  await openActivateAndWait(ctx, request.uuid);
  const after = await readFocusedDocument(ctx).catch(() => undefined);
  if (
    focusedTarget(after, request.uuid) !== target.documentType ||
    after?.projectUuid !== projectUuid
  ) {
    throw new TargetDocumentSwitchError(
      'focus_not_confirmed',
      'After switching, the focused document is not the target.',
      true,
    );
  }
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

function guardedParams(
  method: string,
  params: unknown,
  controls: Record<string, unknown>,
): Record<string, unknown> {
  const { expectedPcbUuid, expectedSchematicPageUuid, expectedProjectUuid } = controls;
  const pcbMatches = method.startsWith('pcb.') || method === 'api.call';
  const schematicMatches = method.startsWith('schematic.') || method === 'api.call';
  return {
    ...rawRecord(params),
    ...(pcbMatches && expectedPcbUuid !== undefined ? { expectedPcbUuid } : {}),
    ...(expectedProjectUuid !== undefined ? { expectedProjectUuid } : {}),
    ...(schematicMatches && expectedSchematicPageUuid !== undefined
      ? { expectedSchematicPageUuid }
      : {}),
  };
}

/**
 * Run the tool handler; when the parsed input carries expectedPcbUuid /
 * expectedSchematicPageUuid every pcb.* / schematic.* / api.call request is guarded by the
 * extension and the verified targetDocument evidence is added to the result.
 */
export async function executeGuardedHandler(
  context: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
): Promise<unknown> {
  const controls = rawRecord(parsed);
  const { expectedPcbUuid, expectedSchematicPageUuid, expectedProjectUuid } = controls;
  if (expectedPcbUuid === undefined && expectedSchematicPageUuid === undefined) {
    return tool.handler(context, parsed);
  }
  const bridge = context.bridge;
  await assertGuardSupport(context, expectedProjectUuid);
  let targetDocument: unknown;
  const wrapped: ToolContext = {
    ...context,
    bridge: {
      ...bridge,
      call: async <TParams, TResult>(
        method: string,
        params?: TParams,
        opts?: { timeoutMs?: number; traceparent?: string },
      ): Promise<TResult> => {
        const result = await bridge.call<Record<string, unknown>, TResult>(
          method,
          guardedParams(method, params, controls),
          opts,
        );
        if (result && typeof result === 'object' && 'targetDocument' in result) {
          targetDocument = verifiedTargetDocumentEvidence(
            result.targetDocument,
            expectedPcbUuid,
            expectedSchematicPageUuid,
            expectedProjectUuid,
          );
        }
        return result;
      },
    },
  };
  const result = await tool.handler(wrapped, parsed);
  return targetDocument && isRecord(result) ? { ...result, targetDocument } : result;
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

/** Handler input pinned to the target: the expected key is set only where the tool declares it;
 * the bridge wrapper always receives it. */
function pinnedInputs(tool: ToolDefinition, parsed: unknown, target: ProjectDocument) {
  const key = target.documentType === 3 ? 'expectedPcbUuid' : 'expectedSchematicPageUuid';
  const base = rawRecord(withoutTargetControls(parsed));
  const handlerInput = declaresKey(tool, key) ? { ...base, [key]: target.uuid } : base;
  return { handlerInput, key };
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

async function runOnTarget(
  ctx: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
  target: ProjectDocument,
  report: DocumentSwitchReport,
): Promise<unknown> {
  const { handlerInput, key } = pinnedInputs(tool, parsed, target);
  const controls = { ...handlerInput, [key]: target.uuid };
  const guardedTool: ToolDefinition = {
    ...tool,
    handler: (handlerCtx) => tool.handler(handlerCtx, handlerInput),
  };
  const result = await executeGuardedHandler(ctx, guardedTool, controls);
  report.focusHeldAfterRun = await focusStillOn(ctx, target);
  const readOnly =
    (tool.sideEffect ?? (tool.confirmWrite ? 'design-mutation' : 'read-only')) === 'read-only';
  if (!report.focusHeldAfterRun && readOnly) {
    throw new Error(
      'TARGET_FOCUS_CHANGED: focus left the target document during the call, so the read cannot be attributed to it.',
    );
  }
  return result;
}

export interface TargetedRunOptions {
  /** Re-activate the previously focused tab afterwards (default true). */
  restoreFocus?: boolean;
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
  const state: SwitchState = { attempted: false };
  let report = baseReport(uuid, state);
  try {
    const target = await focusTargetDocument(ctx, { uuid, domain, ...input }, state);
    report = { ...baseReport(uuid, state), focusConfirmed: true };
    const result = await runOnTarget(ctx, tool, parsed, target, report);
    return isRecord(result) ? { ...result, documentSwitch: report } : result;
  } catch (err) {
    report = { ...baseReport(uuid, state), ...pickRun(report) };
    attachReport(err, report);
    throw err;
  } finally {
    if (state.attempted && options.restoreFocus !== false) {
      Object.assign(report, await restorePreviousFocus(ctx, state.previous));
    }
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
