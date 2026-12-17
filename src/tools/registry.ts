import type { McpServer } from '@modelcontextprotocol/server';
import { type ToolDefinition, type ToolContext, type ToolSideEffect } from './types.js';
import {
  advertisesOutputSchemas,
  applyResultContentMode,
  registeredOutputSchema,
  resultContentModeFor,
  getRawInput,
  parseWriteMode,
  omitWriteControls,
  writePlanResponse,
  writeModeSchema,
  type WriteMode,
} from './transaction.js';
import { type ToolProfile, getEnabledProfiles } from '../config/profiles.js';
import { z, ZodError } from 'zod';
import { SERVER_VERSION } from '../config/version.js';
import { getGlobalMetricsCollector, type ObservabilityCategory } from '../observability/index.js';
import { requiredScopeForRisk, type RemoteIdentity } from '../remote/scope.js';
import { type RemoteRiskLevel } from '../remote/protocol.js';
import {
  sameAdvertisedDocument,
  type AdvertisedDocument,
  type RemoteGateway,
  type RemoteGatewaySessionResolution,
  type RemoteGatewayToolResult,
} from '../remote/gateway.js';
import { remoteCommandGroupScope, runInCommandGroupScope } from './pcb-command-group.js';
import {
  DOCUMENT_SWITCH_RESULT,
  DOCUMENT_TARGET_RESULT,
  TARGET_CONTROL_SHAPE,
  documentSwitchReportFor,
  executeGuardedHandler,
  executeTargeted,
  isTargetDocumentSwitchError,
  targetDocumentUuidOf,
  withoutTargetControls,
} from './document-targeting.js';
import {
  READ_ACROSS_DOCUMENTS_TOOL,
  documentDomainForTool,
  focusLockModeFor,
  isFocusChangingNativePath,
} from './document-scope.js';
import { isDocumentFocusBusyError, withDocumentFocusLock } from './document-focus-lock.js';
import { isPcbWriterRefusedError } from './pcb-writer-admission.js';
import {
  LIST_PROJECTION_CONTROL_SHAPE,
  assertListProjectionDeclaration,
  isListProjectable,
  isListProjectionError,
  omitListProjectionControls,
  parseListProjection,
  projectListResult,
  withListProjectionOutput,
  type ListProjectionRequest,
} from './list-projection.js';

// ── Structured error codes ────────────────────────────────────────────────

export const ErrorCodes = {
  CONFIRM_WRITE_REQUIRED: 'ERR_CONFIRM_WRITE_REQUIRED',
  BRIDGE_DISCONNECTED: 'ERR_BRIDGE_DISCONNECTED',
  TOOL_EXECUTION: 'ERR_TOOL_EXECUTION',
  TOOL_NOT_FOUND: 'ERR_TOOL_NOT_FOUND',
  INVALID_INPUT: 'ERR_INVALID_INPUT',
  TOOL_OUTPUT_INVALID: 'ERR_TOOL_OUTPUT_INVALID',
  FORBIDDEN_SCOPE: 'ERR_FORBIDDEN_SCOPE',
  REMOTE_RELAY: 'ERR_REMOTE_RELAY',
  TARGET_DOCUMENT_SWITCH_FAILED: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
  DOCUMENT_FOCUS_BUSY: 'ERR_DOCUMENT_FOCUS_BUSY',
  BRIDGE_FOLLOWER_UNCOORDINATED: 'ERR_BRIDGE_FOLLOWER_UNCOORDINATED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface StructuredError {
  errorCode: ErrorCode;
  message: string;
  /** Optional structured details for the client */
  details?: Record<string, unknown>;
}

const DOCUMENT_TARGET_CONTROLS = {
  expectedPcbUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Refuse the write unless this PCB is focused.'),
  expectedSchematicPageUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Refuse the write unless this schematic page is focused.'),
};

function isDocumentWriteTool(tool: ToolDefinition): boolean {
  return (
    tool.confirmWrite &&
    (tool.name.startsWith('easyeda_pcb_') ||
      tool.name.startsWith('easyeda_schematic_') ||
      tool.name === 'easyeda_api_call')
  );
}

/**
 * Registry-owned document controls: document write tools get expectedPcbUuid /
 * expectedSchematicPageUuid and verified targetDocument evidence; every document-scoped
 * tool (document-scope.ts) gets targetDocumentUuid/restoreFocus and a documentSwitch report.
 */
function withDocumentControls(tool: ToolDefinition): ToolDefinition {
  const guarded = isDocumentWriteTool(tool);
  const scoped = documentDomainForTool(tool) !== undefined;
  const input = tool.inputSchema;
  const output = tool.outputSchema;
  if ((!guarded && !scoped) || !(input instanceof z.ZodObject)) return tool;
  const outputSchema =
    output instanceof z.ZodObject
      ? output.safeExtend({
          ...(guarded || !('targetDocument' in output.shape)
            ? { targetDocument: DOCUMENT_TARGET_RESULT.optional() }
            : {}),
          ...(scoped ? { documentSwitch: DOCUMENT_SWITCH_RESULT.optional() } : {}),
        })
      : output;
  return {
    ...tool,
    inputSchema: input.safeExtend({
      ...(guarded
        ? {
            expectedPcbUuid:
              input.shape.expectedPcbUuid ?? DOCUMENT_TARGET_CONTROLS.expectedPcbUuid,
            expectedSchematicPageUuid:
              input.shape.expectedSchematicPageUuid ??
              DOCUMENT_TARGET_CONTROLS.expectedSchematicPageUuid,
          }
        : {}),
      ...(scoped ? TARGET_CONTROL_SHAPE : {}),
    }),
    outputSchema,
  };
}

const READ_ALL_SCOPE = 'easyeda:read';
const WRITE_ALL_SCOPE = 'easyeda:write';

const REMOTE_RELAY_CONTROL_SHAPE = {
  remoteSessionId: z
    .string()
    .min(1)
    .optional()
    .describe('Paired Remote Relay session id. Optional when MCP_REMOTE_SESSION_ID is configured.'),
  remoteApprovalId: z
    .string()
    .min(1)
    .optional()
    .describe('Approved Remote Relay action id required for write, export, and destructive calls.'),
};

/**
 * Registry-owned writeMode control. The MCP SDK validates arguments against the advertised
 * schema before the registry sees them, so a tool whose own schema lacks writeMode would have it
 * stripped (or rejected by a strict schema) and a requested preview would silently become an
 * apply. Every tool with a side effect therefore advertises writeMode, and the registry answers
 * any non-apply writeMode before the handler runs.
 */
const WRITE_MODE_CONTROL_SHAPE = {
  writeMode: writeModeSchema
    .optional()
    .describe('plan/preview/verify: return a plan and execute nothing. apply (default): execute.'),
};

function hasSideEffect(tool: ToolDefinition): boolean {
  return tool.confirmWrite || sideEffectForTool(tool) !== 'read-only';
}

function declaresWriteMode(tool: ToolDefinition): boolean {
  return tool.inputSchema instanceof z.ZodObject && 'writeMode' in tool.inputSchema.shape;
}

function withControls(schema: z.ZodType, shape: z.ZodRawShape): z.ZodType {
  return schema instanceof z.ZodObject
    ? schema.safeExtend(shape)
    : z.intersection(schema, z.object(shape));
}

export function registeredInputSchema(tool: ToolDefinition, context: ToolContext): z.ZodType {
  let schema: z.ZodType = tool.inputSchema;
  if (hasSideEffect(tool) && !declaresWriteMode(tool)) {
    schema = withControls(schema, WRITE_MODE_CONTROL_SHAPE);
  }
  if (context.config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    schema = withControls(schema, REMOTE_RELAY_CONTROL_SHAPE);
  }
  if (isListProjectable(tool)) schema = withControls(schema, LIST_PROJECTION_CONTROL_SHAPE);
  return schema;
}

/** Advertised output schema, or undefined when output schemas are not advertised. */
export function advertisedOutputSchema(
  tool: ToolDefinition,
  context: ToolContext,
): z.ZodType | undefined {
  if (!advertisesOutputSchemas(context.config)) return undefined;
  return withListProjectionOutput(tool, registeredOutputSchema(tool));
}

type RemoteGatewayFailure = Extract<RemoteGatewayToolResult, { ok: false }>;

export class RemoteRelayRouteError extends Error {
  constructor(readonly failure: RemoteGatewayFailure) {
    // Some MCP clients display only text content and drop structuredContent.
    // The short-lived approval ID is still bound to the exact user, session,
    // tool and input hash; exposing it enables a normal approved retry.
    const retryId =
      failure.code === 'APPROVAL_REQUIRED' &&
      typeof failure.approvalId === 'string' &&
      /^appr_[A-Za-z0-9_-]+$/.test(failure.approvalId)
        ? ` Use remoteApprovalId="${failure.approvalId}" when retrying the same tool call.`
        : '';
    super(`Remote relay ${failure.code}: ${failure.message}${retryId}`);
    this.name = 'RemoteRelayRouteError';
  }
}

function categoryForTool(tool: ToolDefinition): ObservabilityCategory {
  if (tool.group === 'diagnostics') return 'diagnostics';
  if (tool.group === 'export') return 'export';
  if (tool.group === 'bom' && tool.name.includes('sourcing')) return 'vendor-api';
  if (tool.group === 'drc-erc' || tool.group === 'pcb-constraints') return 'analysis';
  if (tool.group === 'pcb-write') return tool.confirmWrite ? 'bridge-write' : 'analysis';
  if (tool.confirmWrite) return 'bridge-write';
  return 'analysis';
}

function parseToolScopes(value: unknown): Set<string> | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '*') return null;

  return new Set(
    trimmed
      .split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter(Boolean),
  );
}

const STATIC_GROUP_SCOPES: Partial<Record<ToolDefinition['group'], string[]>> = {
  diagnostics: ['diagnostics:read'],
  'drc-erc': ['checks:read'],
  board: ['pcb:read'],
  'pcb-constraints': ['pcb:read'],
  'pcb-write': ['pcb:write'],
  export: ['export:write'],
  visual: ['schematic:read', 'pcb:read'],
  'design-rules': ['design-rules:read'],
  workflows: ['schematic:write'],
  simulation: ['simulation:read'],
};

const NAMED_TOOL_SCOPES: Readonly<Record<string, string[]>> = {
  // Beginning a transaction reserves an exclusive document lock even before
  // the first native write. A read-only client must not be able to hold it.
  easyeda_project_begin_transaction: ['project:write'],
  // Opening an editor tab changes persistent editor state without confirmWrite;
  // a read-only library client must not be able to do that.
  easyeda_library_open_in_editor: ['library:write'],
  // Selection and PCB view state are local editor-state writes without confirmWrite;
  // a read-only client must not be able to change them. Either document write scope works
  // because selection spans the focused PCB or schematic page.
  easyeda_select: ['pcb:write', 'schematic:write'],
  easyeda_pcb_view: ['pcb:write'],
  // Reading the current selection is read-only on either document kind.
  easyeda_get_selection: ['pcb:read', 'schematic:read'],
  easyeda_execute: ['bridge:execute'],
  easyeda_dev_hot_swap: ['bridge:execute'],
  easyeda_live_write_regression: ['diagnostics:write'],
  easyeda_api_call: ['api:write'],
  easyeda_api_read: ['api:read'],
  easyeda_api_inventory: ['api:read'],
  easyeda_component_probe: ['api:read'],
  // Runs read-only document tools on several pages/PCBs; each inner tool's own scope is
  // checked again per call.
  easyeda_read_across_documents: ['pcb:read', 'schematic:read'],
};

function specialToolScopes(tool: ToolDefinition): string[] | undefined {
  // These reviewed schematic inspections use read-only native RPCs without
  // reserving a transaction. Preserve existing writer clients, but keep other
  // workflow tools (including confirmed autofix apply) behind their write scopes.
  if (
    (tool.name === 'easyeda_schematic_connectivity_fingerprint' ||
      tool.name === 'easyeda_schematic_layout_autofix') &&
    tool.risk === 'low' &&
    !tool.confirmWrite &&
    tool.annotations.readOnlyHint === true &&
    sideEffectForTool(tool) === 'read-only'
  ) {
    return ['schematic:read', READ_ALL_SCOPE, 'schematic:write'];
  }

  return Object.hasOwn(NAMED_TOOL_SCOPES, tool.name) ? NAMED_TOOL_SCOPES[tool.name] : undefined;
}

export function getRequiredToolScopes(tool: ToolDefinition): string[] {
  const special = specialToolScopes(tool);
  if (special) return special;
  const staticScopes = STATIC_GROUP_SCOPES[tool.group];
  if (staticScopes) {
    if (tool.confirmWrite) {
      return staticScopes.map((scope) =>
        scope.endsWith(':read') ? scope.replace(/:read$/, ':write') : scope,
      );
    }
    return staticScopes;
  }
  if (tool.group === 'schematic') {
    return [tool.confirmWrite ? 'schematic:write' : 'schematic:read'];
  }
  if (tool.group === 'bom') return [tool.name.includes('sourcing') ? 'bom:source' : 'bom:read'];
  if (tool.group === 'catalog') return [tool.confirmWrite ? 'catalog:write' : 'catalog:read'];
  if (tool.group === 'library') return [tool.confirmWrite ? 'library:write' : 'library:read'];
  if (tool.group === 'project') return [tool.confirmWrite ? 'project:write' : 'project:read'];
  return [tool.confirmWrite ? WRITE_ALL_SCOPE : READ_ALL_SCOPE];
}

function hasRequiredToolScopes(
  allowedScopes: Set<string> | null,
  requiredScopes: string[],
): boolean {
  if (allowedScopes === null) return true;
  if (allowedScopes.has('*')) return true;
  if (requiredScopes.some((scope) => allowedScopes.has(scope))) return true;
  if (
    requiredScopes.some((scope) => scope.endsWith(':write')) &&
    allowedScopes.has(WRITE_ALL_SCOPE)
  ) {
    return true;
  }
  return (
    allowedScopes.has(READ_ALL_SCOPE) && requiredScopes.every((scope) => scope.endsWith(':read'))
  );
}

/**
 * Build a structured error content block for MCP responses.
 */
/**
 * Apply the exact interactive registry scope parser to a particular tool,
 * avoiding a second grant parser in Tasks.
 */
export function isToolScopeAllowedByServer(
  tool: ToolDefinition,
  configuredScopes: string,
): boolean {
  return hasRequiredToolScopes(parseToolScopes(configuredScopes), getRequiredToolScopes(tool));
}

/** Shallow-copies `value` without `fields` — used to drop large duplicate
 *  payloads (e.g. a base64 image) from structuredContent/text once they've
 *  already been extracted into a dedicated content block. See
 *  `ToolDefinition.imageContentOmitFields`. */
function omitFields(value: unknown, fields: string[]): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const omit = new Set(fields);
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (!omit.has(key)) result[key] = val;
  }
  return result;
}

function structuredErrorResponse(error: StructuredError) {
  return {
    isError: true,
    structuredContent: error as unknown as Record<string, unknown>,
    content: [{ type: 'text' as const, text: `[${error.errorCode}] ${error.message}` }],
  };
}

// ── Bridge-disconnected helper ────────────────────────────────────────────

function bridgeDisconnectedResponse(
  host = '127.0.0.1',
  port = '49620',
): ReturnType<typeof structuredErrorResponse> {
  return structuredErrorResponse({
    errorCode: ErrorCodes.BRIDGE_DISCONNECTED,
    message: [
      `Bridge connection failed on ${host}:${port}`,
      '',
      'Possible causes:',
      '  1. EasyEDA Pro is not running',
      '  2. MCP Pro Bridge extension is not installed',
      '  3. Extension\'s "Allow External Interaction" is disabled',
      '  4. A firewall is blocking localhost connections',
      '',
      'Quick fix:',
      '  → Open EasyEDA Pro → Settings → Extensions → Extension Manager',
      '  → Import the extension file: easyeda-bridge-extension.eext',
      '  → Enable "Allow External Interaction"',
      '  → Click MCP Bridge → Connect in the menu bar',
    ].join('\n'),
    details: { host, port },
  });
}

type McpHandlerAuthInfo = {
  clientId?: string;
  scopes?: string[];
  expiresAt?: number;
  extra?: Record<string, unknown>;
};

type McpHandlerExtra = {
  // v1 and retained 2025-era context shape.
  authInfo?: McpHandlerAuthInfo;
  requestInfo?: { headers?: unknown };
  // SDK v2 exposes the HTTP request context under `http` while retaining
  // the same 2025-era wire lifecycle unless modern serving is explicitly enabled.
  http?: {
    authInfo?: McpHandlerAuthInfo;
    req?: { headers?: unknown };
  };
};

function readHeader(headers: unknown, name: string): string | undefined {
  const lower = name.toLowerCase();
  if (headers && typeof headers === 'object' && 'get' in headers) {
    const value = (headers as { get: (key: string) => string | null | undefined }).get(name);
    return value ?? undefined;
  }
  if (headers && typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const value = record[name] ?? record[lower];
    const firstValue = Array.isArray(value) ? value[0] : value;
    if (typeof firstValue === 'string') return firstValue;
    if (typeof firstValue === 'number' || typeof firstValue === 'boolean')
      return String(firstValue);
  }
  return undefined;
}

function normalizeRemoteScope(scope: string): string {
  return scope
    .trim()
    .replace(/^easyeda:/, 'easyeda.')
    .replace('project-admin', 'project_admin');
}

function parseRemoteScopes(value: unknown): RemoteIdentity['scopes'] {
  if (typeof value !== 'string') return [];
  return value
    .split(/[\s,]+/)
    .map(normalizeRemoteScope)
    .filter(Boolean) as RemoteIdentity['scopes'];
}

function handlerAuthInfo(extra: McpHandlerExtra | undefined): McpHandlerAuthInfo | undefined {
  return extra?.authInfo ?? extra?.http?.authInfo;
}

function handlerHeaders(extra: McpHandlerExtra | undefined): unknown {
  return extra?.requestInfo?.headers ?? extra?.http?.req?.headers;
}

/** Explicit native workflows eligible for a temporary, verified project edit grant.
 *  Keep new tools fail-closed until their side effects have been reviewed. */
const ROUTINE_PROJECT_WRITES = new Set([
  'easyeda_schematic_place_component',
  'easyeda_schematic_add_wire',
  'easyeda_schematic_add_text',
  'easyeda_schematic_add_rectangle',
  'easyeda_schematic_add_circle',
  'easyeda_schematic_add_polygon',
  'easyeda_schematic_modify_primitive',
  'easyeda_schematic_set_pin_no_connect',
  'easyeda_schematic_create_net_flag',
  'easyeda_schematic_create_net_port',
  'easyeda_schematic_connect_pin_to_net',
  'easyeda_schematic_connect_pins_by_net',
  'easyeda_schematic_set_title_block',
  'easyeda_project_save',
  'easyeda_pcb_add_text',
  'easyeda_pcb_add_track',
  'easyeda_pcb_modify_component',
  'easyeda_pcb_add_silkscreen_line',
]);

export function projectSessionConsentEligible(tool: ToolDefinition): boolean {
  if (tool.risk === 'high' || tool.annotations.destructiveHint) return false;
  const effect = sideEffectForTool(tool);
  if (remoteRiskForTool(tool) === 'export') {
    return effect === 'artifact-write';
  }
  return (
    tool.risk === 'medium' &&
    tool.confirmWrite &&
    effect === 'design-mutation' &&
    ROUTINE_PROJECT_WRITES.has(tool.name)
  );
}

function remoteIdentityFromExtra(extra: unknown): RemoteIdentity | undefined {
  const handlerExtra = extra as McpHandlerExtra | undefined;
  const auth = handlerAuthInfo(handlerExtra);
  if (auth) {
    const claims = auth.extra ?? {};
    let userId = auth.clientId;
    if (typeof claims.userId === 'string') userId = claims.userId;
    if (typeof claims.sub === 'string') userId = claims.sub;
    if (!userId) return undefined;
    return {
      userId,
      clientId: auth.clientId,
      scopes: (auth.scopes ?? []).map(normalizeRemoteScope) as RemoteIdentity['scopes'],
      expiresAt: auth.expiresAt ? new Date(auth.expiresAt * 1000) : undefined,
    };
  }

  const headers = handlerHeaders(handlerExtra);
  const userId = readHeader(headers, 'x-remote-user-id');
  if (!userId) return undefined;
  const expiresAtHeader = readHeader(headers, 'x-remote-expires-at');
  return {
    userId,
    // Self-hosted header identities do not prove a separate OAuth client;
    // retain per-action approval rather than guessing a trusted client ID.
    scopes: parseRemoteScopes(readHeader(headers, 'x-remote-scopes') ?? 'easyeda.read'),
    expiresAt: expiresAtHeader ? new Date(expiresAtHeader) : undefined,
  };
}

function rawRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function omitRemoteRelayControls(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const {
    remoteSessionId: _remoteSessionId,
    remoteApprovalId: _remoteApprovalId,
    ...domainInput
  } = input as Record<string, unknown>;
  return domainInput;
}

function omitRegistryWriteMode(tool: ToolDefinition, input: unknown): unknown {
  if (declaresWriteMode(tool) || !isPlainRecord(input) || !('writeMode' in input)) return input;
  const { writeMode: _writeMode, ...domainInput } = input;
  return domainInput;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function domainInputForTool(context: ToolContext, input: unknown, tool: ToolDefinition): unknown {
  const withoutWriteMode = omitRegistryWriteMode(tool, omitListProjectionControls(tool, input));
  return context.config.MCP_BRIDGE_BACKEND === 'remote_relay'
    ? omitRemoteRelayControls(withoutWriteMode)
    : withoutWriteMode;
}

export function sideEffectForTool(tool: ToolDefinition): ToolSideEffect {
  return tool.sideEffect ?? (tool.confirmWrite ? 'design-mutation' : 'read-only');
}

/** Resolve a tool's Remote Relay risk tier using explicit side-effect policy precedence. */
export function remoteRiskForTool(tool: ToolDefinition): RemoteRiskLevel {
  if (tool.name === 'easyeda_execute') return 'destructive';
  const sideEffect = sideEffectForTool(tool);
  if (sideEffect === 'artifact-write') return 'export';
  if (tool.risk === 'high') return 'destructive';
  if (
    sideEffect === 'design-mutation' ||
    sideEffect === 'local-state-write' ||
    sideEffect === 'external-action' ||
    tool.confirmWrite ||
    tool.risk === 'medium'
  ) {
    return 'write';
  }
  return 'read';
}

interface PreparedToolContext {
  context: ToolContext;
  release?: () => void;
  /** Critical relay failures must survive domain tools' best-effort read fallbacks. */
  getTerminalRelayFailure?: () => RemoteRelayRouteError | undefined;
  /** Bridge/session namespace for server-side PCB command-group tracking (remote relay). */
  commandGroupScope?: string;
  /** Relay: refuse when the bound session/document drifted (run after the focus lock). */
  assertBindingCurrent?: () => void;
}

const TERMINAL_RELAY_CODES = new Set([
  'IDENTITY_MISSING',
  'IDENTITY_EXPIRED',
  'SCOPE_MISSING',
  'SESSION_UNPAIRED',
  'SESSION_DISCONNECTED',
  'SESSION_EXPIRED',
  'SESSION_AMBIGUOUS',
  'PROJECT_INACTIVE',
  'REMOTE_EXTENSION_TIMEOUT',
]);

function remoteResultOrThrow<TResult>(
  result: RemoteGatewayToolResult,
  recordTerminalFailure: (failure: RemoteRelayRouteError) => void,
): TResult {
  if (!result.ok) {
    const error = new RemoteRelayRouteError(result);
    // A relayed write-risk timeout leaves the outcome unknown: no further dispatch in this call.
    if (TERMINAL_RELAY_CODES.has(result.code) || result.outcomeUnknown === true) {
      recordTerminalFailure(error);
    }
    throw error;
  }
  return result.result as TResult;
}

/** Refusals of a targeting request made before any switch: writeOutcome not_attempted. */
export type TargetingPolicyReason =
  'relay_document_bound' | 'relay_document_changed' | 'persistent_focus_requires_activation';

export class TargetingPolicyError extends Error {
  readonly code = 'TARGET_DOCUMENT_SWITCH_FAILED';
  readonly writeOutcome = 'not_attempted';

  constructor(
    readonly reason: TargetingPolicyReason,
    message: string,
  ) {
    super(`TARGET_DOCUMENT_SWITCH_FAILED (${reason}): ${message} The tool was not run.`);
    this.name = 'TargetingPolicyError';
  }
}

function isTargetedDocumentCall(tool: ToolDefinition, parsed: unknown): boolean {
  return targetDocumentUuidOf(parsed) !== undefined && documentDomainForTool(tool) !== undefined;
}

/**
 * Configured TOOL_SCOPES that authorize easyeda_document_activate (group 'project', no
 * confirmWrite). Kept equal to getRequiredToolScopes of that tool by a unit test.
 */
export const DOCUMENT_ACTIVATION_SCOPES: readonly string[] = ['project:read'];

function persistentFocusRefusal(tool: ToolDefinition, why: string): TargetingPolicyError {
  return new TargetingPolicyError(
    'persistent_focus_requires_activation',
    `restoreFocus:false would leave the editor on another document, which needs the same authorization as easyeda_document_activate; ${why}. Omit restoreFocus (the previous tab is restored) or call easyeda_document_activate first.`,
  );
}

/**
 * A targeted call leaves focus on the target only with restoreFocus:false. That is the same
 * persistent focus change as easyeda_document_activate (a local-state write), so it needs both
 * (1) a remote tier of at least 'write' (read and export tools refuse; a write approval binds
 * this exact input, restoreFocus included), and (2) configured local TOOL_SCOPES that also
 * authorize easyeda_document_activate: a client limited to, say, checks:read cannot leave the
 * editor on another document through a medium-risk check tool (review R8 #12).
 */
function assertRestoreFocusAuthorized(
  context: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
): void {
  if (!isTargetedDocumentCall(tool, parsed) || rawRecord(parsed).restoreFocus !== false) return;
  const risk = remoteRiskForTool(tool);
  if (risk !== 'write' && risk !== 'destructive') {
    throw persistentFocusRefusal(tool, `"${tool.name}" is only ${risk}-authorized`);
  }
  const allowed = parseToolScopes(context.config.TOOL_SCOPES);
  if (!hasRequiredToolScopes(allowed, [...DOCUMENT_ACTIVATION_SCOPES])) {
    throw persistentFocusRefusal(
      tool,
      `the configured tool scopes do not allow easyeda_document_activate (${DOCUMENT_ACTIVATION_SCOPES.join(', ')})`,
    );
  }
}

// ── Local bridge topology (review R8 #6) ─────────────────────────────────────

/**
 * A follower MCP process forwards bridge calls to the local bridge owner, but focus locks,
 * focus epochs and PCB command-group / writer reservations live in each process. Operations
 * that rely on those guarantees are refused in a follower before anything is sent; the owner
 * also refuses relayed PCB writes and focus changes (bridge/manager.ts callForFollower).
 */
export class BridgeTopologyError extends Error {
  readonly code = 'BRIDGE_FOLLOWER_UNCOORDINATED';
  readonly writeOutcome = 'not_attempted';

  constructor(
    readonly toolName: string,
    readonly operation: string,
  ) {
    super(
      `BRIDGE_FOLLOWER_UNCOORDINATED: this MCP process forwards to another local process that owns the EasyEDA bridge, and ${operation} needs focus-lock / PCB writer coordination that cannot span processes. "${toolName}" was not run; use the MCP process (client conversation) that owns the bridge.`,
    );
    this.name = 'BridgeTopologyError';
  }
}

const PCB_COMMAND_GROUP_TOOL = 'easyeda_pcb_command_group';
const COMMAND_GROUP_STATE_ACTIONS = new Set(['status', 'forget']);

/** A confirmed write that will apply (not a preview). */
function appliesWrite(tool: ToolDefinition, parsed: unknown): boolean {
  const input = rawRecord(parsed);
  if (!tool.confirmWrite || input.confirmWrite !== true) return false;
  return tool.confirmationPolicy === 'apply-mode'
    ? input.mode === 'apply'
    : input.mode !== 'preview';
}

function isPcbWriterTool(tool: ToolDefinition): boolean {
  return (
    sideEffectForTool(tool) === 'design-mutation' &&
    (documentDomainForTool(tool) === 'pcb' || tool.name.startsWith('easyeda_pcb_'))
  );
}

function uncoordinatedFollowerOperation(
  tool: ToolDefinition,
  parsed: unknown,
  lockMode: 'shared' | 'exclusive' | undefined,
): string | undefined {
  if (lockMode === 'exclusive') {
    return 'a document focus switch (targetDocumentUuid, easyeda_read_across_documents or a focus-changing tool)';
  }
  if (tool.name === PCB_COMMAND_GROUP_TOOL) {
    const action = rawRecord(parsed).action;
    return typeof action === 'string' && COMMAND_GROUP_STATE_ACTIONS.has(action)
      ? undefined
      : 'a PCB command-group begin/close';
  }
  return isPcbWriterTool(tool) && appliesWrite(tool, parsed)
    ? 'a PCB write that needs writer admission'
    : undefined;
}

function assertBridgeTopologyCoordinated(
  context: ToolContext,
  tool: ToolDefinition,
  parsed: unknown,
  lockMode: 'shared' | 'exclusive' | undefined,
): void {
  if (context.config.MCP_BRIDGE_BACKEND === 'remote_relay') return;
  if (context.bridge.bridgeRole !== 'follower') return;
  const operation = uncoordinatedFollowerOperation(tool, parsed, lockMode);
  if (operation !== undefined) throw new BridgeTopologyError(tool.name, operation);
}

/** Documents a call would focus: target UUIDs, 'all' for a scope-wide sweep, or none. */
function documentsFocusedBy(tool: ToolDefinition, parsed: unknown): string[] | 'all' | undefined {
  if (tool.name === READ_ACROSS_DOCUMENTS_TOOL) {
    const input = rawRecord(parsed);
    if (input.scope !== undefined) return 'all';
    return Array.isArray(input.documents)
      ? input.documents.filter((doc): doc is string => typeof doc === 'string')
      : 'all';
  }
  const target = targetDocumentUuidOf(parsed);
  return target !== undefined && documentDomainForTool(tool) !== undefined ? [target] : undefined;
}

/**
 * The relay stamps every RPC with the session's advertised document and the extension
 * refuses it once focus differs (PROJECT_INACTIVE), so a switch to another document would
 * strand the call and its restoration. Until the relay supports an authorized, project-bound
 * document transition, refuse such targeting before anything is switched. Targeting the
 * advertised (focused) document stays allowed.
 */
function assertRelayTargetAllowed(
  tool: ToolDefinition,
  parsed: unknown,
  resolution: RemoteGatewaySessionResolution,
): void {
  const documents = documentsFocusedBy(tool, parsed);
  if (documents === undefined) return;
  if (!resolution.ok) throw new RemoteRelayRouteError(resolution);
  const advertised = resolution.activeProject?.documentId;
  if (documents !== 'all' && advertised !== undefined && documents.every((d) => d === advertised)) {
    return;
  }
  throw new TargetingPolicyError(
    'relay_document_bound',
    `Remote Relay calls are bound to the document the EasyEDA session advertises (${advertised ?? 'none'}); switching to another document is not supported over the relay yet. Activate the document in EasyEDA (or select it in Cloud) and call without targetDocumentUuid.`,
  );
}

interface RemoteSessionBinding {
  sessionId?: string;
  grantId?: string;
  /** Resolution failure of a read: every RPC of this call fails with it (none is routed). */
  unresolved?: RemoteGatewayFailure;
  /**
   * Advertised document a targeted call was admitted for (review R8 #13). It is rechecked
   * after the focus lock is acquired and every RPC is routed only while the session still
   * advertises it, so a heartbeat while waiting cannot re-point the call.
   */
  boundDocument?: AdvertisedDocument;
}

/** The advertised document a targeted call is bound to; undefined for untargeted calls. */
function boundDocumentFor(
  tool: ToolDefinition,
  parsed: unknown,
  resolution: RemoteGatewaySessionResolution,
): AdvertisedDocument | undefined {
  if (documentsFocusedBy(tool, parsed) === undefined || !resolution.ok) return undefined;
  return resolution.activeProject;
}

/**
 * Bind the invocation to one relay session before the focus lock is taken. Reads resolve it
 * without side effects; non-reads are authorized for that same session. Every RPC of the
 * call (catalog, inner reads, restoration) then routes to this session only.
 */
async function bindRemoteSession(
  gateway: RemoteGateway,
  input: {
    tool: ToolDefinition;
    parsed: unknown;
    identity: RemoteIdentity | undefined;
    sessionId: string | undefined;
    approvalId: string | undefined;
    riskLevel: RemoteRiskLevel;
  },
): Promise<RemoteSessionBinding> {
  const { tool, parsed, identity, riskLevel } = input;
  const resolution = gateway.resolveRoutableSession(identity, riskLevel, input.sessionId);
  assertRelayTargetAllowed(tool, parsed, resolution);
  const sessionId = resolution.ok ? resolution.sessionId : input.sessionId;
  const boundDocument = boundDocumentFor(tool, parsed, resolution);
  if (riskLevel === 'read') {
    return resolution.ok ? { sessionId, boundDocument } : { sessionId, unresolved: resolution };
  }
  const authorization = await gateway.authorizeToolInvocation({
    identity,
    sessionId,
    toolName: tool.name,
    riskLevel,
    input: parsed,
    approvalId: input.approvalId,
    sessionApprovalEligible: projectSessionConsentEligible(tool),
  });
  if (!authorization.ok) throw new RemoteRelayRouteError(authorization);
  return { sessionId: authorization.sessionId, grantId: authorization.grantId, boundDocument };
}

/**
 * Recheck, after the focus lock was acquired and before anything is dispatched, that the bound
 * session still advertises the document the targeted call was admitted for.
 */
function assertBoundDocumentCurrent(
  gateway: RemoteGateway,
  identity: RemoteIdentity | undefined,
  riskLevel: RemoteRiskLevel,
  binding: RemoteSessionBinding,
): void {
  if (binding.boundDocument === undefined) return;
  const current = gateway.resolveRoutableSession(identity, riskLevel, binding.sessionId);
  if (!current.ok) throw new RemoteRelayRouteError(current);
  if (current.sessionId === binding.sessionId) {
    if (sameAdvertisedDocument(current.activeProject, binding.boundDocument)) return;
  }
  throw new TargetingPolicyError(
    'relay_document_changed',
    `The EasyEDA session's advertised document changed from ${binding.boundDocument.documentId ?? 'none'} to ${current.activeProject?.documentId ?? 'none'} while this call waited; it was admitted for the earlier document only.`,
  );
}

/**
 * A targeted relay call may only run on the document that is already focused: any native
 * focus change (open/activate a tab) is refused before it is routed (review R8 #13).
 */
function assertNoRelayedFocusChange(method: string, params: unknown): void {
  if (method !== 'api.call') return;
  const path = rawRecord(params).path;
  if (typeof path === 'string' && !isFocusChangingNativePath(path)) return;
  throw new TargetingPolicyError(
    'relay_document_bound',
    `Remote Relay targeted calls cannot switch native document focus (${typeof path === 'string' ? path : 'api.call'} was refused before it was routed).`,
  );
}

function relaySessionIdFor(context: ToolContext, controls: Record<string, unknown>) {
  if (typeof controls.remoteSessionId === 'string') return controls.remoteSessionId;
  const configured = context.config.MCP_REMOTE_SESSION_ID;
  return typeof configured === 'string' && configured !== '' ? configured : undefined;
}

async function contextForRemoteRelay(
  context: ToolContext,
  tool: ToolDefinition,
  raw: unknown,
  extra: unknown,
  parsed: unknown,
): Promise<PreparedToolContext> {
  if (context.config.MCP_BRIDGE_BACKEND !== 'remote_relay') return { context };
  const gateway = context.remote?.gateway;
  if (!gateway) {
    throw new Error('Remote relay backend requested but no RemoteGateway is configured.');
  }

  const controls = rawRecord(raw);
  const identity = remoteIdentityFromExtra(extra);
  const riskLevel = remoteRiskForTool(tool);
  const binding = await bindRemoteSession(gateway, {
    tool,
    parsed,
    identity,
    sessionId: relaySessionIdFor(context, controls),
    approvalId:
      typeof controls.remoteApprovalId === 'string' ? controls.remoteApprovalId : undefined,
    riskLevel,
  });
  const { sessionId, grantId, unresolved, boundDocument } = binding;
  let terminalRelayFailure: RemoteRelayRouteError | undefined;
  const recordTerminal = (error: RemoteRelayRouteError) => {
    terminalRelayFailure ??= error;
  };

  return {
    context: {
      ...context,
      bridge: {
        ...context.bridge,
        get connected() {
          // Ordinary tools still dispatch through the relay so its precise
          // SESSION_UNPAIRED/PROJECT_INACTIVE errors survive. Diagnostics must
          // not claim the editor is connected just because MCP OAuth succeeded.
          if (tool.group !== 'diagnostics') return true;
          return unresolved === undefined && gateway.hasRoutableSession(identity, sessionId);
        },
        call: async <TParams, TResult>(
          method: string,
          params?: TParams,
          opts?: { timeoutMs?: number; traceparent?: string },
        ): Promise<TResult> => {
          if (terminalRelayFailure) throw terminalRelayFailure;
          if (unresolved) return remoteResultOrThrow<TResult>(unresolved, recordTerminal);
          if (boundDocument) assertNoRelayedFocusChange(method, params);
          const result = await gateway.routeToolRequest({
            identity,
            sessionId,
            toolName: method,
            riskLevel,
            input: params,
            grantId,
            deadlineMs: opts?.timeoutMs,
            ...(boundDocument ? { expectedActiveProject: boundDocument } : {}),
          });
          return remoteResultOrThrow<TResult>(result, recordTerminal);
        },
      },
    },
    release: grantId ? () => void gateway.revokeInvocationGrant(grantId) : undefined,
    assertBindingCurrent: () => assertBoundDocumentCurrent(gateway, identity, riskLevel, binding),
    getTerminalRelayFailure: () => terminalRelayFailure,
    // Every request routes to this bound relay session, so command-group and focus-lock
    // state are scoped to it (an unresolved read routes nowhere).
    commandGroupScope: remoteCommandGroupScope(unresolved ? undefined : sessionId),
  };
}

function invalidWriteModeResponse(tool: ToolDefinition, error: ZodError) {
  return structuredErrorResponse({
    errorCode: ErrorCodes.INVALID_INPUT,
    message: `Invalid writeMode for "${tool.name}": ${error.message}`,
    details: { toolName: tool.name, issues: error.issues },
  });
}

function forbiddenScopeResponse(
  context: ToolContext,
  tool: ToolDefinition,
  requiredScopes: string[],
) {
  const allowedScopes = parseToolScopes(context.config.TOOL_SCOPES);
  if (hasRequiredToolScopes(allowedScopes, requiredScopes)) return undefined;
  return structuredErrorResponse({
    errorCode: ErrorCodes.FORBIDDEN_SCOPE,
    message: `Tool "${tool.name}" requires one of: ${requiredScopes.join(', ')}.`,
    details: {
      toolName: tool.name,
      requiredScopes,
      configuredScopes: allowedScopes ? Array.from(allowedScopes) : ['*'],
    },
  });
}

function writePlanningResponse(
  context: ToolContext,
  tool: ToolDefinition,
  raw: Record<string, unknown>,
  writeMode: WriteMode,
  requiredScopes: string[],
) {
  if (writeMode === 'apply') return undefined;
  if (!tool.confirmWrite)
    return hasSideEffect(tool) ? noPreviewResponse(tool, writeMode) : undefined;
  const domainInput = rawRecord(domainInputForTool(context, raw, tool));
  const parsedPlan = tool.inputSchema.safeParse({ ...domainInput, confirmWrite: true });
  if (!parsedPlan.success) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.INVALID_INPUT,
      message: `Invalid input for "${tool.name}": ${parsedPlan.error.message}`,
      details: { toolName: tool.name, issues: parsedPlan.error.issues },
    });
  }
  return writePlanResponse(tool, writeMode, omitWriteControls(parsedPlan.data), requiredScopes);
}

/** A side-effecting tool without a confirmWrite plan path never runs for a non-apply writeMode. */
function noPreviewResponse(tool: ToolDefinition, writeMode: WriteMode) {
  return structuredErrorResponse({
    errorCode: ErrorCodes.INVALID_INPUT,
    message: `Tool "${tool.name}" has no ${writeMode} mode; nothing was executed. Omit writeMode or use writeMode="apply" to run it.`,
    details: {
      toolName: tool.name,
      writeMode,
      executed: false,
      sideEffect: sideEffectForTool(tool),
    },
  });
}

function confirmWriteResponse(tool: ToolDefinition, raw: Record<string, unknown>) {
  if (!tool.confirmWrite || raw.confirmWrite === true) return undefined;
  if (tool.confirmationPolicy === 'apply-mode' && raw.mode !== 'apply') return undefined;
  return structuredErrorResponse({
    errorCode: ErrorCodes.CONFIRM_WRITE_REQUIRED,
    message: `Tool "${tool.name}" can mutate design state and requires confirmWrite=true.`,
    details: { toolName: tool.name, toolGroup: tool.group, risk: tool.risk },
  });
}

function assertNoTerminalRelayFailure(prepared: PreparedToolContext): void {
  const failure = prepared.getTerminalRelayFailure?.();
  // An outcome-unknown timeout only blocks further dispatch; the handler's own
  // `unknown` result (dangling group, candidates) is the more precise report.
  if (failure && TERMINAL_RELAY_CODES.has(failure.failure.code)) throw failure;
}

/** Targeted calls switch focus (caller holds the exclusive lock); others run guarded in place. */
function runToolHandler(context: ToolContext, tool: ToolDefinition, parsed: unknown) {
  if (isTargetedDocumentCall(tool, parsed)) {
    return executeTargeted(context, tool, parsed, {
      restoreFocus: rawRecord(parsed).restoreFocus !== false,
    });
  }
  return executeGuardedHandler(context, tool, withoutTargetControls(parsed));
}

async function executeToolWithMetrics(
  context: ToolContext,
  tool: ToolDefinition,
  raw: Record<string, unknown>,
  extra: unknown,
  parsed: unknown,
): Promise<unknown> {
  const startedAt = Date.now();
  let prepared: PreparedToolContext | undefined;
  try {
    assertRestoreFocusAuthorized(context, tool, parsed);
    const lockMode = focusLockModeFor(tool, targetDocumentUuidOf(parsed) !== undefined, parsed);
    assertBridgeTopologyCoordinated(context, tool, parsed, lockMode);
    prepared = await contextForRemoteRelay(context, tool, raw, extra, parsed);
    const ready = prepared;
    const run = () =>
      runInCommandGroupScope(ready.commandGroupScope, () => {
        ready.assertBindingCurrent?.();
        return runToolHandler(ready.context, tool, parsed);
      });
    const resultWithTarget = await getGlobalMetricsCollector().traceInvocation(tool.name, () =>
      lockMode ? withDocumentFocusLock(ready.commandGroupScope ?? 'local', lockMode, run) : run(),
    );
    assertNoTerminalRelayFailure(prepared);
    getGlobalMetricsCollector().recordTimed({
      category: categoryForTool(tool),
      name: tool.name,
      durationMs: Date.now() - startedAt,
      ok: true,
    });
    return resultWithTarget;
  } catch (err) {
    getGlobalMetricsCollector().recordTimed({
      category: categoryForTool(tool),
      name: tool.name,
      durationMs: Date.now() - startedAt,
      ok: false,
    });
    throw err;
  } finally {
    prepared?.release?.();
  }
}

/**
 * Validate the complete result strictly against the tool's own outputSchema, then project the
 * declared list if requested. The text block carries the same JSON, compact.
 */
function formatToolSuccess(
  tool: ToolDefinition,
  result: unknown,
  projection?: ListProjectionRequest,
) {
  const output = tool.outputSchema.safeParse(result);
  if (!output.success) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.TOOL_OUTPUT_INVALID,
      message: `Tool "${tool.name}" returned output that does not match its declared outputSchema.`,
      details: { toolName: tool.name, issues: output.error.issues },
    });
  }

  const images = tool.imageContent?.(output.data) ?? [];
  const responseData = projectListResult(
    tool,
    images.length > 0 && tool.imageContentOmitFields?.length
      ? omitFields(output.data, tool.imageContentOmitFields)
      : output.data,
    projection,
  );
  const structuredContent =
    typeof responseData === 'object' && responseData !== null
      ? (responseData as Record<string, unknown>)
      : { value: responseData };
  return {
    structuredContent,
    content: [
      { type: 'text' as const, text: JSON.stringify(responseData) },
      ...images.map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType,
      })),
    ],
  };
}

function hostedOAuthScopes(tool: ToolDefinition): string[] {
  const scope = requiredScopeForRisk(remoteRiskForTool(tool));
  // Global Hosted Cloud auth also requires read permission for privileged tools.
  return scope === 'easyeda.read' ? [scope] : ['easyeda.read', scope];
}

function hostedOAuthMetadataUrl(context: ToolContext): string | undefined {
  const resource = context.config.hostedOAuthResource;
  if (typeof resource !== 'string') return undefined;
  try {
    const url = new URL(resource);
    return `${url.origin}/.well-known/oauth-protected-resource/mcp`;
  } catch {
    return undefined;
  }
}

/** Target switch and focus-lock refusals: nothing was attempted. */
function documentFocusFailureResponse(tool: ToolDefinition, err: unknown) {
  if (err instanceof TargetingPolicyError) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.TARGET_DOCUMENT_SWITCH_FAILED,
      message: err.message,
      details: {
        toolName: tool.name,
        code: err.code,
        reason: err.reason,
        writeOutcome: err.writeOutcome,
      },
    });
  }
  if (err instanceof BridgeTopologyError) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.BRIDGE_FOLLOWER_UNCOORDINATED,
      message: err.message,
      details: {
        toolName: tool.name,
        code: err.code,
        bridgeRole: 'follower',
        writeOutcome: err.writeOutcome,
      },
    });
  }
  if (isDocumentFocusBusyError(err)) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.DOCUMENT_FOCUS_BUSY,
      message: err.message,
      details: { toolName: tool.name, writeOutcome: 'not_attempted', lockMode: err.mode },
    });
  }
  if (!isTargetDocumentSwitchError(err)) return undefined;
  const documentSwitch = documentSwitchReportFor(err);
  return structuredErrorResponse({
    errorCode: ErrorCodes.TARGET_DOCUMENT_SWITCH_FAILED,
    message: err.message,
    details: {
      toolName: tool.name,
      code: err.code,
      reason: err.reason,
      writeOutcome: err.writeOutcome,
      ...(documentSwitch ? { documentSwitch } : {}),
    },
  });
}

/** A PCB writer refusal (pin or admission): nothing was sent, so the outcome is known. */
function refusalDetails(err: unknown): { code?: string; writeOutcome?: 'not_attempted' } {
  return isPcbWriterRefusedError(err) ? { code: err.code, writeOutcome: err.writeOutcome } : {};
}

function toolFailureResponse(tool: ToolDefinition, context: ToolContext, err: unknown) {
  if (err instanceof ZodError) {
    return structuredErrorResponse({
      errorCode: ErrorCodes.INVALID_INPUT,
      message: `Invalid input for "${tool.name}": ${err.message}`,
      details: { toolName: tool.name, issues: err.issues },
    });
  }

  if (err instanceof RemoteRelayRouteError) {
    // The gateway knows whether a non-read operation may have been dispatched.
    const outcomeUnknown = err.failure.outcomeUnknown === true;
    const response = structuredErrorResponse({
      errorCode: ErrorCodes.REMOTE_RELAY,
      message: err.message,
      details: {
        toolName: tool.name,
        remoteCode: err.failure.code,
        status: err.failure.status,
        approvalId: err.failure.approvalId,
        approvalExpiresAt: err.failure.approvalExpiresAt,
        ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
      },
    });
    if (err.failure.code !== 'SCOPE_MISSING') return response;
    const metadataUrl = hostedOAuthMetadataUrl(context);
    if (!metadataUrl) return response;
    const requestedScopes = hostedOAuthScopes(tool);
    return {
      ...response,
      _meta: {
        'mcp/www_authenticate': [
          `Bearer resource_metadata="${metadataUrl}", scope="${requestedScopes.join(' ')}", error="insufficient_scope", error_description="Grant ${requestedScopes.at(-1)} to use this tool"`,
        ],
      },
    };
  }

  const focusError = documentFocusFailureResponse(tool, err);
  if (focusError) return focusError;

  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('Bridge not connected') || msg.includes('Bridge disconnected')) {
    return bridgeDisconnectedResponse(context.config.bridgeHost, String(context.config.bridgePort));
  }

  const documentSwitch = documentSwitchReportFor(err);
  return structuredErrorResponse({
    errorCode: ErrorCodes.TOOL_EXECUTION,
    message: `Tool "${tool.name}" failed: ${msg}`,
    details: {
      toolName: tool.name,
      ...refusalDetails(err),
      ...(documentSwitch ? { documentSwitch } : {}),
    },
  });
}

export async function handleRegisteredToolCall(
  tool: ToolDefinition,
  context: ToolContext,
  input: unknown,
  extra: unknown,
) {
  try {
    const raw = getRawInput(input);
    const writeMode = parseWriteMode(raw);
    if (writeMode instanceof ZodError) return invalidWriteModeResponse(tool, writeMode);

    const requiredScopes = getRequiredToolScopes(tool);
    const scopeError = forbiddenScopeResponse(context, tool, requiredScopes);
    if (scopeError) return scopeError;

    const projection = parseListProjection(tool, raw);
    if (isListProjectionError(projection)) {
      return structuredErrorResponse({ errorCode: ErrorCodes.INVALID_INPUT, ...projection });
    }

    const planned = writePlanningResponse(context, tool, raw, writeMode, requiredScopes);
    if (planned) return planned;

    const confirmError = confirmWriteResponse(tool, raw);
    if (confirmError) return confirmError;

    const parsed = tool.inputSchema.parse(domainInputForTool(context, input, tool) ?? {});
    const refusal = tool.preflightRefusal?.(context, parsed);
    if (refusal !== undefined) return formatToolSuccess(tool, refusal, projection);
    const result = await executeToolWithMetrics(context, tool, raw, extra, parsed);
    return formatToolSuccess(tool, result, projection);
  } catch (err) {
    return toolFailureResponse(tool, context, err);
  }
}

// ── Tool metadata snapshot ────────────────────────────────────────────────

export interface ToolMetadata {
  name: string;
  title: string;
  description: string;
  profile: ToolProfile;
  risk: 'low' | 'medium' | 'high';
  confirmWrite: boolean;
  group: string;
  version: string;
  evidence: ToolDefinition['evidence'];
  annotations: ToolDefinition['annotations'];
}

// ── Registry ──────────────────────────────────────────────────────────────

export class ToolRegistry {
  private readonly tools: Map<string, ToolDefinition> = new Map();
  private currentProfile: ToolProfile = 'core';

  setProfile(profile: ToolProfile): void {
    this.currentProfile = profile;
  }

  register<TInput extends z.ZodType, TOutput extends z.ZodType>(
    definition: ToolDefinition<TInput, TOutput>,
  ): void {
    if (this.tools.has(definition.name)) {
      throw new Error(`Tool "${definition.name}" is already registered.`);
    }
    const tool = withDocumentControls(definition as unknown as ToolDefinition);
    assertListProjectionDeclaration(tool);
    this.tools.set(definition.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  getEnabledTools(): ToolDefinition[] {
    const enabledProfiles = new Set(getEnabledProfiles(this.currentProfile));
    return Array.from(this.tools.values()).filter((t) => enabledProfiles.has(t.profile));
  }

  getAllTools(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /** Register all enabled tools onto an MCP server.
   *  Each handler is wrapped with:
   *    - confirmWrite gate  (rejects calls that omit the required acknowledgment)
   *    - structured error codes
   *    - bridge‑disconnected friendly error interception
   *    - MCP_RESULT_CONTENT / MCP_ADVERTISE_OUTPUT_SCHEMAS wire shaping
   */
  registerAllOnServer(server: McpServer, context: ToolContext): void {
    const hostedMetadata = hostedOAuthMetadataUrl(context);
    const contentMode = resultContentModeFor(context.config);
    for (const tool of this.getEnabledTools()) {
      const outputSchema = advertisedOutputSchema(tool, context);
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: registeredInputSchema(tool, context),
          ...(outputSchema ? { outputSchema } : {}),
          annotations: tool.annotations,
          ...(hostedMetadata
            ? { _meta: { securitySchemes: [{ type: 'oauth2', scopes: hostedOAuthScopes(tool) }] } }
            : {}),
        },
        async (input: unknown, ctx: unknown) =>
          applyResultContentMode(
            await handleRegisteredToolCall(tool, context, input, ctx),
            contentMode,
          ),
      );
    }
  }

  /** Return rich metadata for every enabled tool. */
  getToolDefinitions(): ToolMetadata[] {
    const enabled = this.getEnabledTools();
    return enabled.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      profile: t.profile,
      risk: t.risk,
      confirmWrite: t.confirmWrite,
      group: t.group,
      version: t.version,
      evidence: t.evidence,
      annotations: t.annotations,
    }));
  }

  /** Return a summary snapshot for diagnostics / health‑check endpoints. */
  getSummary(): { total: number; enabled: number; profile: ToolProfile; serverVersion: string } {
    return {
      total: this.tools.size,
      enabled: this.getEnabledTools().length,
      profile: this.currentProfile,
      serverVersion: SERVER_VERSION,
    };
  }
}
