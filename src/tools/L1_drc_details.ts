import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  NATIVE_API_CONTRACT,
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeEvidenceSchema,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import { findTruncationMarkers } from '../pcb-layout/rule-patch.js';

// Stream D: drc_details

/** api.call depth: result > violations[] > violation > position > x needs 5; leave headroom. */
const DRC_RESULT_DEPTH = 8;
const DRC_RUN_TIMEOUT_MS = 120_000;
const MAX_PAGE = 500;

const DRC_STATES = ['notChecked', 'checking', 'passed', 'failed', 'incomplete'] as const;
type DrcState = (typeof DRC_STATES)[number] | 'unknown';

// ── schemas ─────────────────────────────────────────────────────────────────

const inputSchema = z.object({
  source: z
    .enum(['run', 'last'])
    .default('run')
    .describe(
      'run = PCB_Drc.checkDetailed (fresh check, refreshes DRC state); last = PCB_Drc.getDrcResult (no re-check). Use last to page through a run.',
    ),
  includeGroups: z
    .boolean()
    .default(false)
    .describe('source=run only: also return per-group violation counts.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE)
    .default(100)
    .describe('Violations per page (1-500).'),
  offset: z.number().int().min(0).default(0).describe('Index of the first violation to return.'),
  expectedPcbUuid: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Expected focused PCB UUID; refuse to read another focused PCB.'),
});
type DrcDetailsInput = z.infer<typeof inputSchema>;

const violationSchema = z.object({
  index: z.number().int(),
  ruleName: z.string().optional(),
  errorType: z.string().optional(),
  explanation: z.string().optional(),
  layerIds: z.array(z.number()).optional(),
  position: z.object({ x: z.number(), y: z.number() }).optional(),
  obj1: z.string().optional(),
  obj1Type: z.string().optional(),
  obj2: z.string().optional(),
  obj2Type: z.string().optional(),
  minDistance: z.number().optional(),
  clearance: z.number().optional(),
  globalIndex: z.string().optional(),
});
type DrcViolation = z.infer<typeof violationSchema>;

const outputSchema = z.object({
  source: z.enum(['run', 'last']),
  pcbUuid: z.string().optional(),
  state: z.enum([...DRC_STATES, 'unknown']),
  complete: z.boolean().describe('False whenever the result may omit violations.'),
  passed: z
    .boolean()
    .nullable()
    .describe('True only for a complete passed check; null if unknown.'),
  totalCount: z.number().int().nullable(),
  failedItems: z.number().int().nullable(),
  checkedAt: z.number().optional(),
  offset: z.number().int(),
  limit: z.number().int(),
  returned: z.number().int(),
  hasMore: z.boolean(),
  violations: z.array(violationSchema),
  groups: z.array(z.object({ name: z.string(), count: z.number() })).optional(),
  incompleteReasons: z.array(z.string()),
  units: z
    .object({
      position: z.literal('mil'),
      minDistance: z.literal('unspecified'),
      clearance: z.literal('unspecified'),
    })
    .describe(
      'Per-field units: the d.ts documents position in mil only; minDistance and clearance ' +
        'are native values in an undocumented unit.',
    ),
  evidence: nativeEvidenceSchema,
  errors: z.array(z.string()),
});
type DrcDetailsOutput = z.infer<typeof outputSchema>;

/** Only position is documented in mil; distances are passed through unconverted. */
const DRC_UNITS: DrcDetailsOutput['units'] = {
  position: 'mil',
  minDistance: 'unspecified',
  clearance: 'unspecified',
};

// ── pure result summary ─────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function countValue(value: unknown): number | null {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : null;
}

const STRING_FIELDS = [
  'ruleName',
  'errorType',
  'explanation',
  'obj1',
  'obj1Type',
  'obj2',
  'obj2Type',
  'globalIndex',
] as const;
const NUMBER_FIELDS = ['minDistance', 'clearance'] as const;

function positionOf(value: unknown): DrcViolation['position'] {
  if (!isRecord(value)) return undefined;
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  return x !== undefined && y !== undefined ? { x, y } : undefined;
}

function layerIdsOf(value: unknown): number[] | undefined {
  return Array.isArray(value) && value.every((id) => finiteNumber(id) !== undefined)
    ? (value as number[])
    : undefined;
}

/** One native IPCB_DrcViolation; undefined when the entry is not a record. */
export function normalizeDrcViolation(value: unknown, index: number): DrcViolation | undefined {
  if (!isRecord(value)) return undefined;
  const out: DrcViolation = { index };
  for (const key of STRING_FIELDS) if (typeof value[key] === 'string') out[key] = value[key];
  for (const key of NUMBER_FIELDS) {
    const n = finiteNumber(value[key]);
    if (n !== undefined) out[key] = n;
  }
  const position = positionOf(value.position);
  if (position) out.position = position;
  const layerIds = layerIdsOf(value.layerIds);
  if (layerIds) out.layerIds = layerIds;
  return out;
}

function stateOf(value: unknown): DrcState {
  return typeof value === 'string' && (DRC_STATES as readonly string[]).includes(value)
    ? (value as DrcState)
    : 'unknown';
}

function groupsOf(value: unknown): DrcDetailsOutput['groups'] {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((g) =>
    isRecord(g) && typeof g.name === 'string' && finiteNumber(g.count) !== undefined
      ? [{ name: g.name, count: g.count as number }]
      : [],
  );
}

interface DrcSummary {
  state: DrcState;
  totalCount: number | null;
  failedItems: number | null;
  checkedAt?: number;
  violations: DrcViolation[];
  groups?: DrcDetailsOutput['groups'];
  incompleteReasons: string[];
}

function stateReasons(state: DrcState, failedItems: number | null): string[] {
  const reasons: string[] = [];
  if (state !== 'passed' && state !== 'failed')
    reasons.push(`STATE_${state.toUpperCase()}: DRC state is ${state}.`);
  if (failedItems === null) reasons.push('FAILED_ITEMS_UNKNOWN: failedItems is missing.');
  else if (failedItems > 0)
    reasons.push(`RULES_FAILED: ${failedItems} rule check(s) failed to run.`);
  return reasons;
}

function listReasons(
  raw: Record<string, unknown>,
  list: unknown[],
  total: number | null,
  malformed: number,
): string[] {
  const reasons: string[] = [];
  if (!Array.isArray(raw.violations))
    reasons.push('VIOLATIONS_MISSING: no violation list was returned.');
  if (total === null) reasons.push('TOTAL_UNKNOWN: totalCount is missing.');
  else if (list.length !== total) {
    reasons.push(`COUNT_MISMATCH: ${list.length} violation(s) listed but totalCount is ${total}.`);
  }
  if (malformed > 0)
    reasons.push(`MALFORMED_ENTRIES: ${malformed} violation entr(ies) were not records.`);
  const markers = findTruncationMarkers(raw);
  if (markers.length > 0)
    reasons.push(`TRUNCATED: serialisation placeholders at ${markers.join(', ')}.`);
  return reasons;
}

/** Normalise a native IPCB_DrcResult; anything that may hide violations is a reason. */
export function summarizeDrcResult(raw: unknown): DrcSummary {
  if (!isRecord(raw)) {
    return {
      state: 'unknown',
      totalCount: null,
      failedItems: null,
      violations: [],
      incompleteReasons: ['RESULT_INVALID: the native DRC result is not an object.'],
    };
  }
  const state = stateOf(raw.state);
  const totalCount = countValue(raw.totalCount);
  const failedItems = countValue(raw.failedItems);
  const list = Array.isArray(raw.violations) ? raw.violations : [];
  const violations = list.flatMap((v, i) => normalizeDrcViolation(v, i) ?? []);
  const checkedAt = finiteNumber(raw.checkedAt);
  const groups = groupsOf(raw.groups);
  return {
    state,
    totalCount,
    failedItems,
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    violations,
    ...(groups ? { groups } : {}),
    incompleteReasons: [
      ...stateReasons(state, failedItems),
      ...listReasons(raw, list, totalCount, list.length - violations.length),
    ],
  };
}

/** True only for a complete passed check with zero violations; false on any violation. */
export function drcVerdict(summary: DrcSummary): boolean | null {
  const hasViolations =
    summary.violations.length > 0 || (summary.totalCount ?? 0) > 0 || summary.state === 'failed';
  if (hasViolations) return false;
  return summary.incompleteReasons.length === 0 && summary.state === 'passed' ? true : null;
}

// ── handler ─────────────────────────────────────────────────────────────────

function isIncompleteResultError(err: unknown): boolean {
  if (bridgeErrorCode(err) === 'INCOMPLETE_RESULT') return true;
  return /INCOMPLETE_RESULT/.test(err instanceof Error ? err.message : String(err));
}

function describeError(err: unknown, where: string): string {
  const text = err instanceof Error ? err.message : String(err);
  if (isNativeUnavailable(err))
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime. ${text}`;
  if (isBridgeNotSent(err)) return `BRIDGE_NOT_SENT: ${text}`;
  if (isBridgeTimeout(err)) return `BRIDGE_TIMEOUT: ${where} timed out; no result was read.`;
  return `NATIVE_CALL_FAILED: ${where}: ${text}`;
}

function emptyOutput(input: DrcDetailsInput, errors: string[], pcbUuid?: string): DrcDetailsOutput {
  return {
    source: input.source,
    ...(pcbUuid !== undefined ? { pcbUuid } : {}),
    state: 'unknown',
    complete: false,
    passed: null,
    totalCount: null,
    failedItems: null,
    offset: input.offset,
    limit: input.limit,
    returned: 0,
    hasMore: false,
    violations: [],
    incompleteReasons: ['NO_RESULT: no DRC result was read.'],
    units: DRC_UNITS,
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors,
  };
}

function pagedOutput(
  input: DrcDetailsInput,
  pinned: PinnedTargetDocument,
  summary: DrcSummary,
  errors: string[],
): DrcDetailsOutput {
  const page = summary.violations.slice(input.offset, input.offset + input.limit);
  return {
    source: input.source,
    pcbUuid: pinned.uuid,
    state: summary.state,
    complete: summary.incompleteReasons.length === 0,
    passed: drcVerdict(summary),
    totalCount: summary.totalCount,
    failedItems: summary.failedItems,
    ...(summary.checkedAt !== undefined ? { checkedAt: summary.checkedAt } : {}),
    offset: input.offset,
    limit: input.limit,
    returned: page.length,
    hasMore: input.offset + page.length < summary.violations.length,
    violations: page,
    ...(summary.groups ? { groups: summary.groups } : {}),
    incompleteReasons: summary.incompleteReasons,
    units: DRC_UNITS,
    evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
    errors,
  };
}

function nativeOptions(pinned: PinnedTargetDocument, timeoutMs?: number) {
  return pinnedNativeOptions(pinned, {
    maxDepth: DRC_RESULT_DEPTH,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

async function readLast(ctx: ToolContext, pinned: PinnedTargetDocument): Promise<unknown> {
  return callNative(ctx, 'PCB_Drc.getDrcResult', [], nativeOptions(pinned));
}

async function runCheck(
  ctx: ToolContext,
  input: DrcDetailsInput,
  pinned: PinnedTargetDocument,
): Promise<unknown> {
  const options = input.includeGroups ? [{ includeGroups: true }] : [];
  return callNative(
    ctx,
    'PCB_Drc.checkDetailed',
    options,
    nativeOptions(pinned, DRC_RUN_TIMEOUT_MS),
  );
}

/** INCOMPLETE_RESULT from checkDetailed: read the partial last result once, never a pass. */
async function afterIncompleteRun(
  ctx: ToolContext,
  input: DrcDetailsInput,
  pinned: PinnedTargetDocument,
  err: unknown,
): Promise<DrcDetailsOutput> {
  const lead = `INCOMPLETE_RESULT: ${err instanceof Error ? err.message : String(err)}`;
  let raw: unknown;
  try {
    raw = await readLast(ctx, pinned);
  } catch (readErr) {
    return emptyOutput(input, [lead, describeError(readErr, 'PCB_Drc.getDrcResult')], pinned.uuid);
  }
  const summary = summarizeDrcResult(raw);
  summary.incompleteReasons.unshift(
    'INCOMPLETE_RESULT: the detailed check reported an incomplete result.',
  );
  return pagedOutput(input, pinned, summary, [lead]);
}

async function readDrc(
  ctx: ToolContext,
  input: DrcDetailsInput,
  pinned: PinnedTargetDocument,
): Promise<DrcDetailsOutput> {
  const where = input.source === 'run' ? 'PCB_Drc.checkDetailed' : 'PCB_Drc.getDrcResult';
  let raw: unknown;
  try {
    raw = input.source === 'run' ? await runCheck(ctx, input, pinned) : await readLast(ctx, pinned);
  } catch (err) {
    if (input.source === 'run' && isIncompleteResultError(err)) {
      return afterIncompleteRun(ctx, input, pinned, err);
    }
    return emptyOutput(input, [describeError(err, where)], pinned.uuid);
  }
  return pagedOutput(input, pinned, summarizeDrcResult(raw), []);
}

export async function handleDrcDetails(
  ctx: ToolContext,
  input: DrcDetailsInput,
): Promise<DrcDetailsOutput> {
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, input, 'pcb');
  } catch (err) {
    if (isTargetDocumentError(err)) return emptyOutput(input, [err.message]);
    throw err;
  }
  return readDrc(ctx, input, pinned);
}

// ── registration ────────────────────────────────────────────────────────────

/** Metadata mirrors easyeda_drc_run (no confirmWrite, group drc-erc, not read-only-hinted
 * because a fresh run refreshes the native DRC state). */
const drcDetailsTool: ToolDefinition<typeof inputSchema, typeof outputSchema> = {
  name: 'easyeda_drc_details',
  title: 'Read PCB DRC violation details',
  description:
    'Run a detailed native PCB DRC or read the last result and return per-violation details ' +
    '(positions in mil), paged up to 500 per call. Incomplete, still-checking or failed-rule ' +
    'results are reported as complete=false and never as a pass. Requires the PCB to be focused.',
  profile: 'full',
  evidence: ['pro-api-types'],
  risk: 'low',
  confirmWrite: false,
  group: 'drc-erc',
  version: '1.0.0',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  inputSchema,
  outputSchema,
  listProjection: { listKey: 'violations' },
  handler: async (ctx, input) => handleDrcDetails(ctx, input),
};

/** Detailed DRC result tools. */
export function registerDrcDetailsTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register(drcDetailsTool);
}
