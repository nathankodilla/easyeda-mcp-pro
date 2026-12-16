import { z } from 'zod';
import { type ToolDefinition, type ToolContext } from './types.js';
import { type EnvConfig } from '../config/env.js';
import {
  nativePcbComponentRestoreProperty,
  parsePcbComponentTransformState,
  pcbComponentStateMatches,
  planComponentGroupPlacement,
  planPcbComponentTransform,
  planRoutePath,
  type PcbComponentTransformPlan,
  type PcbComponentTransformRequest,
  type PcbComponentTransformState,
} from '../pcb-layout/index.js';
import { getGlobalTransactionManager, type TransactionManager } from '../transactions/manager.js';
import type { NativePcbScope } from '../transactions/model.js';
import {
  callNative,
  isBridgeTimeout,
  nativePrimitiveId,
  nativeState,
  writeOutcomeForError,
  writeOutcomeSchema,
  type WriteOutcome,
} from './native-call.js';
import {
  UNGROUPED_DANGLING_HINT,
  DANGLING_GROUP_HINT,
  type PcbWriterAdmission,
} from './pcb-command-group.js';
import {
  pinTargetDocument,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import {
  handlePcbRebuildPours,
  pcbRebuildPoursOutputSchema,
  type PcbRebuildPoursOutput,
} from './L1_pcb_pour.js';
import {
  pcbZonePreviewSchema,
  pcbZoneRectangleSchema,
  previewPcbZone,
  summarizeTargetBoundZoneLiveReadiness,
  zonePreviewTargetDocumentSchema,
  type ZoneLiveReadiness,
} from './pcb-zone-preview.js';
import {
  admitPcbWrite,
  currentPcbProjectId,
  handlePcbPlaceComponent,
  pcbPlaceComponentInputSchema,
  pcbPlaceComponentOutputSchema,
  readBackIdentityError,
  validIdInventory,
} from './L1_pcb_primitives.js';
import {
  admittedPcbHandler,
  admittedPcbUuid,
  appliesInApplyMode,
  appliesUnlessPreview,
  isPreDispatchRefusal,
  resultOutcomeUnknown,
} from './pcb-writer-admission.js';

const layoutPointSchema = z.object({
  x: z.number().describe('X coordinate in millimetres in the layout-planning coordinate space.'),
  y: z.number().describe('Y coordinate in millimetres in the layout-planning coordinate space.'),
});
const layoutBoardSchema = z.object({
  widthMm: z.number().positive(),
  heightMm: z.number().positive(),
});
const layoutRectSchema = z.object({
  x: z.number().describe('Rectangle X coordinate in millimetres.'),
  y: z.number().describe('Rectangle Y coordinate in millimetres.'),
  widthMm: z.number().positive().describe('Rectangle width in millimetres.'),
  heightMm: z.number().positive().describe('Rectangle height in millimetres.'),
  name: z.string().optional(),
});

const nativePcbPointSchema = z.object({
  x: z.number().describe('EasyEDA native PCB X coordinate in mil (1 mil = 0.0254 mm).'),
  y: z
    .number()
    .describe('EasyEDA native PCB Y coordinate in mil; preserve the active board Y direction.'),
});
const nativePcbBoardSchema = z
  .object({
    minX: z.number().describe('Minimum native PCB X coordinate in mil.'),
    maxX: z.number().describe('Maximum native PCB X coordinate in mil.'),
    minY: z.number().describe('Minimum native PCB Y coordinate in mil.'),
    maxY: z.number().describe('Maximum native PCB Y coordinate in mil.'),
  })
  .refine((board) => board.minX < board.maxX && board.minY < board.maxY, {
    message: 'Native PCB board bounds must satisfy minX < maxX and minY < maxY.',
  });
const nativePcbRectSchema = z.object({
  x: z.number().describe('Keepout minimum X coordinate in native PCB mil.'),
  y: z.number().describe('Keepout minimum Y coordinate in native PCB mil.'),
  width: z.number().positive().describe('Keepout width in native PCB mil.'),
  height: z.number().positive().describe('Keepout height in native PCB mil.'),
  name: z.string().optional(),
});
export const layoutIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string(),
  remediationHint: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export const layoutOperationSchema = z.object({
  method: z.string(),
  params: z.record(z.string(), z.unknown()),
});
export const layoutApplyResultSchema = z.object({
  method: z.string(),
  success: z.boolean(),
  primitiveId: z.string().optional(),
  error: z.string().optional(),
});

const failClosedPcbWriteMetadata = {
  profile: 'full',
  evidence: ['runtime-probe'],
  risk: 'high',
  confirmWrite: true,
  group: 'pcb-write',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
  },
} satisfies Pick<
  ToolDefinition,
  'profile' | 'evidence' | 'risk' | 'confirmWrite' | 'group' | 'annotations'
>;

const pcbRebuildCopperInputSchema = z
  .object({
    pourIds: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'pourIds must not contain duplicates.',
      })
      .optional()
      .describe('Optional existing PCB_PrimitivePour primitive ids to rebuild.'),
    net: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Optional exact net-name filter. Combined with pourIds/layer when provided.'),
    layer: z
      .union([z.literal(1), z.literal(2), z.number().int().min(15).max(44)])
      .optional()
      .describe('Optional copper-layer filter: TOP=1, BOTTOM=2, INNER_1..INNER_30=15..44.'),
    strategy: z
      .enum(['auto', 'ids', 'layer', 'instance'])
      .default('auto')
      .describe(
        'auto (default): class-level rebuild by pourIds when only pourIds are given and the ' +
          'extension supports it, else the per-instance path. ids: class rebuild of pourIds ' +
          '(no net/layer filter). layer: class rebuild of one copper layer (layer only). ' +
          'instance: legacy per-pour rebuild honouring the net/layer filters.',
      ),
    confirmWrite: z
      .literal(true)
      .describe('Must be the literal boolean true (not the string "true") to allow this write.'),
  })
  .strict();

const pcbRebuildCopperItemSchema = z.object({
  pourId: z.string(),
  pouredId: z.string().nullable(),
  status: z.enum(['rebuilt', 'no-copper', 'error', 'readback-missing', 'readback-mismatch']),
  verified: z.boolean(),
  error: z.string().optional(),
  warning: z.string().optional(),
});

const pcbRebuildCopperOutputSchema = z.object({
  success: z.boolean(),
  matchedCount: z.number().int().nonnegative(),
  attemptedCount: z.number().int().nonnegative(),
  rebuiltCount: z.number().int().nonnegative(),
  noCopperCount: z.number().int().nonnegative(),
  transactionCovered: z.literal(false),
  planeZonesSupported: z.literal(false),
  results: z.array(pcbRebuildCopperItemSchema),
  error: z.string().optional(),
  strategy: z.enum(['ids', 'layer', 'instance']).optional(),
  fallbackReason: z.string().optional(),
  classRebuild: pcbRebuildPoursOutputSchema.optional(),
});
type PcbRebuildCopperInput = z.infer<typeof pcbRebuildCopperInputSchema>;
type PcbRebuildCopperOutput = z.infer<typeof pcbRebuildCopperOutputSchema>;
type PcbRebuildCopperItem = z.infer<typeof pcbRebuildCopperItemSchema>;

function failedRebuildCopper(
  error: string,
  extra: Partial<PcbRebuildCopperOutput> = {},
): PcbRebuildCopperOutput {
  return {
    success: false,
    matchedCount: 0,
    attemptedCount: 0,
    rebuiltCount: 0,
    noCopperCount: 0,
    transactionCovered: false,
    planeZonesSupported: false,
    results: [],
    error,
    ...extra,
  };
}

function danglingHint(admission: PcbWriterAdmission): string {
  const hint = admission.mechanism === 'none' ? UNGROUPED_DANGLING_HINT : DANGLING_GROUP_HINT;
  return `COMMAND_GROUP_DANGLING: ${hint}`;
}

/** The bridge rebuild threw after it may have reached EasyEDA: the outcome is unknown. */
function failedInstanceRebuild(error: unknown, admission: PcbWriterAdmission) {
  const message = error instanceof Error ? error.message : String(error);
  if (writeOutcomeForError(error) !== 'unknown') return failedRebuildCopper(message);
  // Settled before the reservation is released: no begin can absorb a late rebuild.
  const marked = admission.settleAmbiguous(`legacy copper rebuild failed: ${message}`);
  const text = isBridgeTimeout(error)
    ? `${message}. PCB copper rebuilds are not transaction-covered; the write outcome is unknown. Inspect the active PCB before retrying.`
    : `${message}. The write outcome is unknown; inspect the active PCB before retrying.`;
  return failedRebuildCopper(marked ? `${text} ${danglingHint(admission)}` : text);
}

/** A per-pour result whose post-state is proven (rebuilt or verified no copper). */
function instanceItemResolved(item: unknown): boolean {
  return (
    isPlainRecord(item) &&
    item.verified === true &&
    (item.status === 'rebuilt' || item.status === 'no-copper')
  );
}

/**
 * A returned legacy rebuild whose native rebuild ran (attemptedCount > 0, or an unreadable
 * count) without every attempted pour proven: the late or partial copper state is unknown.
 */
export function instanceRebuildUnresolved(out: unknown): boolean {
  if (!isPlainRecord(out)) return true;
  const attempted = out.attemptedCount;
  if (attempted === 0) return false;
  if (typeof attempted !== 'number' || !Number.isInteger(attempted) || attempted < 0) return true;
  const results = out.results;
  if (!Array.isArray(results) || results.length < attempted) return true;
  return !results.every(instanceItemResolved);
}

/** Settle an attempted-but-unresolved returned rebuild before the admission is released. */
function settledInstanceRebuild(
  out: PcbRebuildCopperOutput,
  admission: PcbWriterAdmission,
): PcbRebuildCopperOutput {
  if (!instanceRebuildUnresolved(out)) return out;
  const marked = admission.settleAmbiguous('legacy copper rebuild attempted but not verified');
  const base = isPlainRecord(out)
    ? out
    : failedRebuildCopper('pcb.rebuildCopper returned an unexpected shape.');
  const lead = typeof base.error === 'string' && base.error !== '' ? `${base.error} ` : '';
  const text = `${lead}The rebuild ran but was not verified for every pour; the copper state is unknown. Inspect the active PCB before retrying.`;
  return { ...base, success: false, error: marked ? `${text} ${danglingHint(admission)}` : text };
}

/**
 * Legacy per-instance path: bridge pcb.rebuildCopper (net/layer/pourIds filters), also the
 * auto fallback. It runs under the shared PCB writer admission, taken right before the
 * dispatch and held until any ambiguous outcome (thrown or returned) is settled.
 */
async function rebuildCopperByInstance(
  ctx: ToolContext,
  input: PcbRebuildCopperInput,
  pinned: PinnedTargetDocument,
): Promise<PcbRebuildCopperOutput> {
  const { confirmWrite: _confirmWrite, strategy: _strategy, ...bridgeParams } = input;
  const admission = admitPcbWrite(pinned.uuid);
  if ('refusal' in admission) return failedRebuildCopper(admission.refusal);
  try {
    const out = await ctx.bridge.call<Record<string, unknown>, PcbRebuildCopperOutput>(
      'pcb.rebuildCopper',
      withPinnedTarget(bridgeParams, pinned),
    );
    return settledInstanceRebuild(out, admission);
  } catch (error) {
    return failedInstanceRebuild(error, admission);
  } finally {
    admission.release();
  }
}

function classRebuildStatus(item: Record<string, unknown>): PcbRebuildCopperItem['status'] {
  if (item.status === 'rebuilt' || item.status === 'no-copper' || item.status === 'error') {
    return item.status;
  }
  return 'readback-missing';
}

function classRebuildItem(item: Record<string, unknown>, verified: boolean): PcbRebuildCopperItem {
  const status = classRebuildStatus(item);
  const pouredIds = Array.isArray(item.pouredIds) ? item.pouredIds : [];
  return {
    pourId: typeof item.pourId === 'string' ? item.pourId : '',
    pouredId: typeof pouredIds[0] === 'string' ? pouredIds[0] : null,
    status,
    verified: verified && (status === 'rebuilt' || status === 'no-copper'),
  };
}

/** Map a pcb.rebuildPours (class-level) result onto the legacy rebuild output. */
function fromClassRebuild(
  out: PcbRebuildPoursOutput,
  strategy: 'ids' | 'layer',
): PcbRebuildCopperOutput {
  // Items are verified only when the class rebuild itself was applied and verified.
  const results = (out.results ?? []).map((item) => classRebuildItem(item, out.verified));
  const count = (status: PcbRebuildCopperItem['status']) =>
    results.filter((item) => item.status === status).length;
  return {
    success: out.success,
    matchedCount: results.length,
    attemptedCount: out.writeOutcome === 'not_attempted' ? 0 : results.length,
    rebuiltCount: count('rebuilt'),
    noCopperCount: count('no-copper'),
    transactionCovered: false,
    planeZonesSupported: false,
    results,
    ...(out.errors.length > 0 ? { error: out.errors.join(' ') } : {}),
    strategy,
    classRebuild: out,
  };
}

const CLASS_REBUILD_UNAVAILABLE =
  /^(NATIVE_API_UNAVAILABLE|METHOD_NOT_FOUND|UNSUPPORTED_RUNTIME)\b|No EasyEDA API implementation found/i;

/** The extension refused before any write because the class-level rebuild is missing. */
function classRebuildUnavailable(out: PcbRebuildPoursOutput): boolean {
  return (
    out.writeOutcome === 'not_attempted' &&
    out.errors.some((error) => CLASS_REBUILD_UNAVAILABLE.test(error))
  );
}

function classStrategyProblem(input: PcbRebuildCopperInput): string | undefined {
  const { strategy, pourIds, layer, net } = input;
  if (strategy === 'ids' && (!pourIds || layer !== undefined || net !== undefined))
    return 'strategy ids needs pourIds only (no layer or net filter).';
  if (strategy === 'layer' && (layer === undefined || pourIds || net !== undefined))
    return 'strategy layer needs layer only (no pourIds or net filter).';
  return undefined;
}

/** Registry-added target controls; pinned separately, never part of a strict domain request. */
const REBUILD_TARGET_CONTROLS = new Set([
  'expectedPcbUuid',
  'expectedSchematicPageUuid',
  'expectedProjectUuid',
]);

function withoutTargetControls(params: unknown): unknown {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return params;
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => !REBUILD_TARGET_CONTROLS.has(key)),
  );
}

/** Class-level rebuild on the already pinned PCB (handlePcbRebuildPours re-pins from input). */
function classRebuildOnPin(
  ctx: ToolContext,
  request: { strategy: 'ids'; pourIds?: string[] } | { strategy: 'layer'; layer?: number },
  pinned: PinnedTargetDocument,
): Promise<PcbRebuildPoursOutput> {
  return handlePcbRebuildPours(ctx, withPinnedTarget(request, pinned));
}

/**
 * The PCB is pinned once here and every strategy, including the auto fallback to the
 * legacy per-instance rebuild, carries that same pinned identity: a focus switch between
 * the class-level attempt and the fallback is refused by the extension guard.
 */
export async function handlePcbRebuildCopper(
  ctx: ToolContext,
  params: unknown,
): Promise<PcbRebuildCopperOutput> {
  const parsed = pcbRebuildCopperInputSchema.safeParse(withoutTargetControls(params));
  if (!parsed.success) return failedRebuildCopper(parsed.error.message);
  const input = parsed.data;
  const problem = classStrategyProblem(input);
  if (problem) return failedRebuildCopper(`INVALID_INPUT: ${problem}`);
  let pinned: PinnedTargetDocument;
  try {
    pinned = await pinTargetDocument(ctx, params, 'pcb');
  } catch (error) {
    return failedRebuildCopper(error instanceof Error ? error.message : String(error));
  }
  if (input.strategy === 'layer') {
    const out = await classRebuildOnPin(ctx, { strategy: 'layer', layer: input.layer }, pinned);
    return fromClassRebuild(out, 'layer');
  }
  const idsOnly = input.pourIds && input.layer === undefined && input.net === undefined;
  if (input.strategy === 'instance' || !idsOnly) {
    return { ...(await rebuildCopperByInstance(ctx, input, pinned)), strategy: 'instance' };
  }
  const out = await classRebuildOnPin(ctx, { strategy: 'ids', pourIds: input.pourIds }, pinned);
  if (input.strategy === 'auto' && classRebuildUnavailable(out)) {
    const fallback = await rebuildCopperByInstance(ctx, input, pinned);
    return { ...fallback, strategy: 'instance', fallbackReason: out.errors.join(' ') };
  }
  return fromClassRebuild(out, 'ids');
}

const failClosedPcbZoneInputSchema = z
  .object({
    mode: z.enum(['preview', 'apply']).default('apply'),
    rectangle: pcbZoneRectangleSchema
      .optional()
      .describe('Native PCB rectangle. Required in preview mode.'),
    points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
    layer: z.number(),
    netName: z.string().optional(),
    clearance: z.number().optional(),
    fillMethod: z.literal('solid').optional(),
    preserveSilos: z.boolean().optional(),
    pourName: z.string().optional(),
    pourPriority: z.number().optional(),
    lineWidth: z.number().optional(),
    locked: z.boolean().optional(),
    confirmWrite: z.literal(true).optional(),
    expectedPcbUuid: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Optional exact focused PCB UUID for guarded read-only live preview.'),
    expectedProjectUuid: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Optional owning project UUID; requires inspectLive=true and expectedPcbUuid.'),
    inspectLive: z
      .boolean()
      .optional()
      .describe(
        'Preview only: also read live PCB focus, net, layer and board-containment evidence via the read-only bridge; never authorizes apply.',
      ),
  })
  .strict();

const failClosedPcbZoneOutputSchema = z.object({
  success: z.boolean(),
  not_available: z.boolean().optional(),
  mode: z.enum(['preview', 'apply']).optional(),
  applied: z.boolean().optional(),
  preview: z
    .object({
      target: z.literal('PCB_PrimitivePour.create'),
      nativeArguments: z.object({
        net: z.string(),
        layer: z.number(),
        polygonSource: z.tuple([
          z.string(),
          z.number(),
          z.number(),
          z.number(),
          z.number(),
          z.number(),
          z.number(),
        ]),
        fillMethod: z.literal('solid'),
        preserveSilos: z.boolean(),
        pourName: z.string(),
        pourPriority: z.number(),
        lineWidth: z.number(),
        locked: z.boolean(),
      }),
      planHash: z.string().length(64),
      requiredApplyChecks: z.array(z.string()),
      nativeProfile: z.object({
        observedInDisposableRuntime: z.boolean(),
        evidenceRuntime: z.literal('3.2.209'),
        blockers: z.array(z.string()),
      }),
    })
    .optional(),
  targetDocument: zonePreviewTargetDocumentSchema.optional(),
  liveReadiness: z
    .object({
      checked: z.boolean(),
      runtimeVersion: z.string().nullable(),
      focusedPcbVerified: z.boolean(),
      netVerified: z.boolean(),
      layerVerified: z.boolean(),
      boardContainmentVerified: z.boolean(),
      readyToApply: z.literal(false),
      blockers: z.array(z.string()),
    })
    .optional(),
  error: z.string().optional(),
  remediation: z.string().optional(),
});

const pcbPolygonTokenSchema = z.union([z.number().finite(), z.string().min(1)]);
const pcbPolygonSourceSchema = z
  .array(pcbPolygonTokenSchema)
  .min(3)
  .describe(
    'EasyEDA TPCB_PolygonSourceArray, for example ["R", x, y, width, height, 0, 0] or a coordinate/L source array.',
  );
const pcbRegionPolygonSchema = z
  .union([pcbPolygonSourceSchema, z.array(pcbPolygonSourceSchema).min(1)])
  .describe(
    'One EasyEDA polygon source array (a single contour). PCB_PrimitiveRegion.create takes an ' +
      'IPCB_Polygon, so nested contour arrays (multi-contour/complex polygons) are refused ' +
      'before any write (writeOutcome not_attempted).',
  );
const pcbRegionRuleTypeSchema = z.enum([
  'NO_COMPONENTS',
  'NO_WIRES',
  'NO_FILLS',
  'NO_POURS',
  'NO_INNER_ELECTRICAL_LAYERS',
]);
function pcbRegionRuleTypeValue(rule: z.infer<typeof pcbRegionRuleTypeSchema>): number {
  switch (rule) {
    case 'NO_COMPONENTS':
      return 2;
    case 'NO_WIRES':
      return 5;
    case 'NO_FILLS':
      return 6;
    case 'NO_POURS':
      return 7;
    case 'NO_INNER_ELECTRICAL_LAYERS':
      return 8;
  }
}

const pcbRegionLayerSchema = z
  .union([z.literal(1), z.literal(2), z.literal(12), z.number().int().min(15).max(44)])
  .describe(
    'EasyEDA TPCB_LayersOfRegion layer: TOP=1, BOTTOM=2, MULTI=12, or INNER_1..INNER_30=15..44.',
  );

const pcbAddRegionInputSchema = z
  .object({
    layer: pcbRegionLayerSchema,
    polygon: pcbRegionPolygonSchema,
    ruleType: z
      .array(pcbRegionRuleTypeSchema)
      .min(1)
      .max(5)
      .describe('EPCB_PrimitiveRegionRuleType values to enforce in this region.'),
    name: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Optional native Region name. EasyEDA Pro 3.2.149 may omit this field on persisted read-back; when requested but not confirmed, the tool fails closed and rolls the Region back.',
      ),
    lineWidth: z
      .number()
      .positive()
      .optional()
      .describe(
        'Optional native EasyEDA PCB line width. EasyEDA Pro 3.2.149 may normalize this field on persisted read-back; when requested but not confirmed, the tool fails closed and rolls the Region back.',
      ),
    locked: z.boolean().default(false),
    confirmWrite: z
      .literal(true)
      .describe('Must be the literal boolean true (not the string "true") to allow this write.'),
  })
  .strict();

const pcbRegionReadBackSchema = z.object({
  primitiveId: z.string(),
  layer: z.number().optional(),
  ruleTypes: z.array(z.number().int()),
  regionName: z.string().optional(),
  lineWidth: z.number().optional(),
  locked: z.boolean(),
  polygonSource: z.unknown().optional(),
});

const pcbAddRegionOutputSchema = z.object({
  success: z.boolean(),
  writeOutcome: writeOutcomeSchema.describe(
    'applied only with an exact, fresh read-back; not_applied when the region inventory read ' +
      'back equal to the baseline; unknown when the outcome could not be attributed or proven.',
  ),
  primitiveId: z.string().optional(),
  ruleType: z.array(pcbRegionRuleTypeSchema).optional(),
  ruleTypeValues: z.array(z.number().int()).optional(),
  readBack: pcbRegionReadBackSchema.optional(),
  candidatePrimitiveIds: z
    .array(z.string())
    .optional()
    .describe('Regions added since the baseline that could not be attributed to this call.'),
  rolledBack: z.boolean().optional(),
  error: z.string().optional(),
});

type PcbRegionListItem = z.infer<typeof pcbRegionReadBackSchema>;

function normalizedRuleTypes(value: number[]): number[] {
  return [...value].sort((a, b) => a - b);
}

function regionReadBackMatches(
  item: PcbRegionListItem,
  expected: z.infer<typeof pcbAddRegionInputSchema>,
  ruleTypeValues: number[],
): boolean {
  if (item.layer !== expected.layer) return false;
  if (
    JSON.stringify(normalizedRuleTypes(item.ruleTypes)) !==
    JSON.stringify([...ruleTypeValues].sort((a, b) => a - b))
  ) {
    return false;
  }
  if (expected.name !== undefined && item.regionName !== expected.name) return false;
  if (expected.lineWidth !== undefined && item.lineWidth !== expected.lineWidth) return false;
  if (item.locked !== expected.locked) return false;
  return JSON.stringify(item.polygonSource) === JSON.stringify(expected.polygon);
}

/**
 * The region identity PCB_PrimitiveRegion.create returned (api.call `{result: {state}}`), when
 * observable: a serialised getter failure (`ERROR: ...`) is not an identity.
 */
function regionIdFromApiCall(value: unknown): string | undefined {
  const id = nativePrimitiveId(isPlainRecord(value) ? value.result : undefined);
  return id === undefined || id.startsWith('ERROR:') ? undefined : id;
}

const REGION_PAGE_SIZE = 200;
const REGION_MAX_PAGES = 100;

function regionInventoryUnreadable(detail: string): Error {
  return new Error(`PCB region inventory unreadable: ${detail}.`);
}

/** One pcb.listRegions page; missing items/total fields are unreadable, never empty. */
function regionPage(
  result: unknown,
  expectedTotal: number | undefined,
): { total: number; items: PcbRegionListItem[] } {
  if (!isPlainRecord(result) || !Array.isArray(result.items)) {
    throw regionInventoryUnreadable('pcb.listRegions returned no items list');
  }
  const total = result.total;
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
    throw regionInventoryUnreadable('pcb.listRegions returned no total');
  }
  if (expectedTotal !== undefined && total !== expectedTotal) {
    throw regionInventoryUnreadable('the region total changed between pages');
  }
  const parsed = z.array(pcbRegionReadBackSchema).safeParse(result.items);
  if (!parsed.success)
    throw regionInventoryUnreadable('pcb.listRegions returned an unexpected shape');
  return { total, items: parsed.data };
}

/** The pages must add up to the reported total with distinct, non-blank identities. */
function completeRegionInventory(items: PcbRegionListItem[], total: number): PcbRegionListItem[] {
  const ids = items.map((item) => item.primitiveId);
  if (items.length !== total) throw regionInventoryUnreadable('the pages do not cover the total');
  if (!ids.every(nonEmptyString) || !validIdInventory(ids)) {
    throw regionInventoryUnreadable('a blank or repeated region primitiveId');
  }
  return items;
}

/** Read every Region page: create/rollback checks must not miss ids beyond the first page. */
async function listRegionsForWrite(ctx: ToolContext): Promise<PcbRegionListItem[]> {
  const projectId = await currentPcbProjectId(ctx);
  const items: PcbRegionListItem[] = [];
  let total: number | undefined;
  for (let page = 0; page < REGION_MAX_PAGES; page += 1) {
    const result = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.listRegions', {
      projectId,
      limit: REGION_PAGE_SIZE,
      offset: items.length,
    });
    const current = regionPage(result, total);
    total = current.total;
    items.push(...current.items);
    if (items.length >= total || current.items.length === 0) {
      return completeRegionInventory(items, total);
    }
  }
  throw new Error('PCB region read-back exceeded the page limit; refusing a partial list.');
}

/** An observed value: never null, absent, a serialised getter failure (`ERROR: ...`) or NaN. */
function observedRegionValue(value: unknown): boolean {
  if (value === null || value === undefined || getterFailed(value)) return false;
  return typeof value !== 'number' || Number.isFinite(value);
}

/** Every observable Region field (geometry, layer, rules, name, width, lock) was read. */
function regionRecordObserved(item: PcbRegionListItem): boolean {
  const polygon = item.polygonSource;
  return (
    typeof item.layer === 'number' &&
    item.ruleTypes.every(Number.isInteger) &&
    typeof item.regionName === 'string' &&
    observedRegionValue(item.regionName) &&
    typeof item.lineWidth === 'number' &&
    observedRegionValue(item.lineWidth) &&
    typeof item.locked === 'boolean' &&
    Array.isArray(polygon) &&
    polygon.length > 0 &&
    polygon.every(observedRegionValue)
  );
}

/** Two observed region records with the same identity and observable state. */
function sameRegionRecord(a: PcbRegionListItem, b: PcbRegionListItem): boolean {
  if (!regionRecordObserved(a) || !regionRecordObserved(b)) return false;
  return (
    a.primitiveId === b.primitiveId &&
    a.layer === b.layer &&
    JSON.stringify(normalizedRuleTypes(a.ruleTypes)) ===
      JSON.stringify(normalizedRuleTypes(b.ruleTypes)) &&
    a.regionName === b.regionName &&
    a.lineWidth === b.lineWidth &&
    a.locked === b.locked &&
    JSON.stringify(a.polygonSource) === JSON.stringify(b.polygonSource)
  );
}

/**
 * The complete region inventory equals the baseline: the same identities, and every record's
 * observable state read and equal. An unobservable field never proves equality (unknown).
 */
function sameRegionInventory(
  items: PcbRegionListItem[],
  before: ReadonlyMap<string, PcbRegionListItem>,
): boolean {
  if (items.length !== before.size) return false;
  return items.every((item) => {
    const baseline = before.get(item.primitiveId);
    return baseline !== undefined && sameRegionRecord(baseline, item);
  });
}

interface RegionRollback {
  /** The created id is gone from a complete read-back. */
  rolledBack: boolean;
  /** ...and the whole region inventory equals the pre-write baseline record for record. */
  baselineRestored: boolean;
}

/**
 * Delete only the observed, fresh, attributed region through the class-specific
 * PCB_PrimitiveRegion.delete (guarded with the admitted PCB pin; the generic deletion searches
 * other primitive classes first), then prove it gone from a complete inventory.
 */
async function rollbackCreatedRegion(
  ctx: ToolContext,
  primitiveId: string,
  before: ReadonlyMap<string, PcbRegionListItem>,
): Promise<RegionRollback> {
  try {
    const deletion = await ctx.bridge.call<Record<string, unknown>, unknown>('api.call', {
      path: 'PCB_PrimitiveRegion.delete',
      args: [[primitiveId]],
    });
    if (!isPlainRecord(deletion) || deletion.result !== true) {
      return { rolledBack: false, baselineRestored: false };
    }
    const remaining = await listRegionsForWrite(ctx);
    const rolledBack = !remaining.some((item) => item.primitiveId === primitiveId);
    return { rolledBack, baselineRestored: rolledBack && sameRegionInventory(remaining, before) };
  } catch {
    return { rolledBack: false, baselineRestored: false };
  }
}

type PcbAddRegionInput = z.infer<typeof pcbAddRegionInputSchema>;

/** What a region write holds after the complete pre-write inventory. */
interface RegionRun {
  parsed: PcbAddRegionInput;
  ruleTypeValues: number[];
  /** The complete baseline, record by record (id equality is not state equality). */
  before: ReadonlyMap<string, PcbRegionListItem>;
}

interface RegionEvidence {
  primitiveId?: string;
  readBack?: PcbRegionListItem;
  candidatePrimitiveIds?: string[];
  rolledBack?: boolean;
}

function regionResult(
  run: Pick<RegionRun, 'parsed' | 'ruleTypeValues'> | undefined,
  writeOutcome: WriteOutcome,
  error: string | undefined,
  evidence: RegionEvidence = {},
) {
  return {
    success: writeOutcome === 'applied' && error === undefined,
    writeOutcome,
    ...(evidence.primitiveId !== undefined ? { primitiveId: evidence.primitiveId } : {}),
    ...(run ? { ruleType: run.parsed.ruleType, ruleTypeValues: run.ruleTypeValues } : {}),
    ...(evidence.readBack ? { readBack: evidence.readBack } : {}),
    ...(evidence.candidatePrimitiveIds && evidence.candidatePrimitiveIds.length > 0
      ? { candidatePrimitiveIds: evidence.candidatePrimitiveIds }
      : {}),
    ...(evidence.rolledBack !== undefined ? { rolledBack: evidence.rolledBack } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

const REGION_NOT_COMPENSATED = 'Nothing was compensated; inspect the PCB regions before any retry.';

/**
 * Compensate a region observed in the complete post-create inventory under the returned, fresh
 * identity; not_applied only when the baseline reads back record for record.
 */
async function compensateRegion(
  ctx: ToolContext,
  run: RegionRun,
  primitiveId: string,
  message: string,
  readBack: PcbRegionListItem,
) {
  const rollback = await rollbackCreatedRegion(ctx, primitiveId, run.before);
  const text = rollback.rolledBack
    ? `${message}; the created region was rolled back.`
    : `${message}; rollback could not be verified.`;
  return regionResult(run, rollback.baselineRestored ? 'not_applied' : 'unknown', text, {
    primitiveId,
    readBack,
    rolledBack: rollback.rolledBack,
  });
}

/**
 * Post-create read failed (timeout, unreadable or malformed inventory): ownership of the
 * returned identity was never observed, so nothing is deleted (it could name another
 * primitive) and no further native call is made. Unknown.
 */
function regionReadAfterFailed(run: RegionRun, returnedId: string | undefined, error: unknown) {
  const message = `PCB_PrimitiveRegion.create returned but persisted read-back failed: ${errorMessage(error)}`;
  return regionResult(run, 'unknown', `${message}. ${REGION_NOT_COMPENSATED}`, {
    ...(returnedId !== undefined ? { primitiveId: returnedId } : {}),
  });
}

/** No returned identity: an addition can never be attributed to this call. */
function unattributedRegion(run: RegionRun, after: PcbRegionListItem[]) {
  const added = after.filter((item) => !run.before.has(item.primitiveId)).map((r) => r.primitiveId);
  if (sameRegionInventory(after, run.before)) {
    return regionResult(
      run,
      'not_applied',
      'PCB_PrimitiveRegion.create returned no region and the complete region inventory reads back unchanged, record for record.',
    );
  }
  return regionResult(
    run,
    'unknown',
    `PCB_PrimitiveRegion.create returned no region identity and the region inventory changed or could not be compared record for record; the change cannot be attributed to this call. ${REGION_NOT_COMPENSATED}`,
    { candidatePrimitiveIds: added },
  );
}

/** Classify the one complete post-create read-back against the returned, fresh identity. */
async function reconcileRegion(ctx: ToolContext, run: RegionRun, returnedId: string | undefined) {
  if (returnedId !== undefined && run.before.has(returnedId)) {
    return regionResult(
      run,
      'unknown',
      `CREATE_NOT_FRESH: PCB_PrimitiveRegion.create returned ${returnedId}, which existed before the write. ${REGION_NOT_COMPENSATED}`,
    );
  }
  let after: PcbRegionListItem[];
  try {
    after = await listRegionsForWrite(ctx);
  } catch (error) {
    return regionReadAfterFailed(run, returnedId, error);
  }
  if (returnedId === undefined) return unattributedRegion(run, after);
  const readBack = after.find((item) => item.primitiveId === returnedId);
  if (!readBack) {
    return regionResult(
      run,
      'unknown',
      `PCB_PrimitiveRegion.create returned ${returnedId}, but the complete region read-back does not list it. ${REGION_NOT_COMPENSATED}`,
      { primitiveId: returnedId },
    );
  }
  if (!regionReadBackMatches(readBack, run.parsed, run.ruleTypeValues)) {
    return compensateRegion(
      ctx,
      run,
      returnedId,
      'PCB region read-back did not match the requested layer/rules/name/width/lock state',
      readBack,
    );
  }
  return regionResult(run, 'applied', undefined, { primitiveId: returnedId, readBack });
}

const REGION_MULTI_CONTOUR_UNSUPPORTED =
  'UNSUPPORTED_POLYGON: PCB_PrimitiveRegion.create takes a single-contour IPCB_Polygon; nested ' +
  'contour arrays (multi-contour/complex polygons) are not supported. Pass one polygon source ' +
  'array. No write attempted.';

async function handlePcbAddRegion(ctx: ToolContext, params: unknown) {
  const result = pcbAddRegionInputSchema.safeParse(withoutTargetControls(params));
  if (!result.success) return regionResult(undefined, 'not_attempted', result.error.message);
  const parsed = result.data;
  if (Array.isArray(parsed.polygon[0])) {
    return regionResult(undefined, 'not_attempted', REGION_MULTI_CONTOUR_UNSUPPORTED);
  }
  const ruleTypeValues = parsed.ruleType.map(pcbRegionRuleTypeValue);
  let before: PcbRegionListItem[];
  try {
    before = await listRegionsForWrite(ctx);
  } catch (error) {
    return regionResult(
      { parsed, ruleTypeValues },
      'not_attempted',
      `${errorMessage(error)} No write attempted.`,
    );
  }
  const run: RegionRun = {
    parsed,
    ruleTypeValues,
    before: new Map(before.map((item) => [item.primitiveId, item])),
  };
  let created: unknown;
  try {
    created = await ctx.bridge.call<Record<string, unknown>, unknown>('api.call', {
      path: 'PCB_PrimitiveRegion.create',
      args: [
        parsed.layer,
        { $polygon: parsed.polygon },
        ruleTypeValues,
        parsed.name,
        parsed.lineWidth,
        parsed.locked,
      ],
    });
  } catch (error) {
    // No read after a failed dispatch: a timeout stops every further native call.
    const outcome = writeOutcomeForError(error);
    const suffix =
      outcome === 'unknown' ? ` The write outcome is unknown. ${REGION_NOT_COMPENSATED}` : '';
    return regionResult(run, outcome, `${errorMessage(error)}${suffix}`);
  }
  return reconcileRegion(ctx, run, regionIdFromApiCall(created));
}

const failClosedPcbZoneTool = {
  name: 'easyeda_pcb_add_zone',
  title: 'Preview PCB copper zone/pour (apply unavailable)',
  description:
    'Preview a strictly typed rectangular native copper-zone create plan without any bridge writes. ' +
    'Apply remains unavailable pending complete capability, approval, read-back and recovery gates. ' +
    'Existing zone write requests continue to fail closed. To create a real filled copper pour, ' +
    'use easyeda_pcb_add_pour.',
  ...failClosedPcbWriteMetadata,
  confirmationPolicy: 'apply-mode',
  version: '2.1.0',
  inputSchema: failClosedPcbZoneInputSchema,
  outputSchema: failClosedPcbZoneOutputSchema,
  handler: async (_ctx: ToolContext, raw: unknown) => {
    const validated = failClosedPcbZoneInputSchema.safeParse(raw);
    if (!validated.success) {
      return {
        success: false,
        error: `Invalid zone request: ${validated.error.issues.map((issue) => issue.message).join('; ')}`,
      };
    }
    const input = validated.data;
    if (input.mode === 'preview') {
      // The legacy points/clearance shape was never a validated create contract.
      // Never silently reinterpret it as a native nine-argument Pour request.
      if (input.points !== undefined || input.clearance !== undefined) {
        return {
          success: false,
          mode: 'preview' as const,
          applied: false,
          error: 'Legacy points/clearance parameters cannot be used for native zone preview.',
        };
      }
      const parsed = pcbZonePreviewSchema.safeParse({
        rectangle: input.rectangle,
        layer: input.layer,
        netName: input.netName,
        fillMethod: input.fillMethod,
        preserveSilos: input.preserveSilos,
        pourName: input.pourName,
        pourPriority: input.pourPriority,
        lineWidth: input.lineWidth,
        locked: input.locked,
      });
      if (!parsed.success) {
        return {
          success: false,
          mode: 'preview' as const,
          applied: false,
          error: `Invalid zone preview input: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
        };
      }
      const preview = previewPcbZone(parsed.data);
      if (
        input.expectedProjectUuid !== undefined &&
        (input.inspectLive !== true || input.expectedPcbUuid === undefined)
      ) {
        return {
          success: false,
          mode: 'preview' as const,
          applied: false,
          error: 'Project-bound zone preview requires inspectLive=true and expectedPcbUuid.',
        };
      }
      if (input.inspectLive !== true) {
        return {
          success: true,
          mode: 'preview' as const,
          applied: false,
          preview,
        };
      }
      let liveReadiness: ZoneLiveReadiness;
      let targetDocument: z.infer<typeof zonePreviewTargetDocumentSchema> | undefined;
      try {
        const probe = await _ctx.bridge.call('pcb.zonePreflight', {
          netName: parsed.data.netName,
          layer: parsed.data.layer,
          rectangle: parsed.data.rectangle,
          ...(input.expectedPcbUuid !== undefined
            ? { expectedPcbUuid: input.expectedPcbUuid }
            : {}),
          ...(input.expectedProjectUuid !== undefined
            ? { expectedProjectUuid: input.expectedProjectUuid }
            : {}),
        });
        ({ liveReadiness, targetDocument } = summarizeTargetBoundZoneLiveReadiness(
          probe,
          input.expectedPcbUuid,
          input.expectedProjectUuid,
        ));
      } catch {
        // Never expose raw native target errors or trust a failed target probe.
        liveReadiness = summarizeTargetBoundZoneLiveReadiness(
          undefined,
          input.expectedPcbUuid,
          input.expectedProjectUuid,
        ).liveReadiness;
      }
      // Never present a live net/layer/outline probe as supporting an unmeasured
      // native settings combination. These blockers are true even if the probe fails.
      liveReadiness = {
        ...liveReadiness,
        blockers: [...new Set([...liveReadiness.blockers, ...preview.nativeProfile.blockers])],
      };
      return {
        success: true,
        mode: 'preview' as const,
        applied: false,
        preview,
        liveReadiness,
        ...(targetDocument ? { targetDocument } : {}),
      };
    }
    return {
      success: false,
      not_available: true,
      error: 'PCB copper-zone creation is not supported by the verified EasyEDA Pro runtime.',
      remediation:
        'Create or edit the copper zone in EasyEDA Pro manually until a supported runtime has a live-verified deterministic create/rebuild/associated-Poured read-back contract.',
    };
  },
} satisfies ToolDefinition<
  typeof failClosedPcbZoneInputSchema,
  typeof failClosedPcbZoneOutputSchema
>;

type LayoutOperationResult = {
  method: string;
  success: boolean;
  primitiveId?: string;
  error?: string;
};

/**
 * Apply planner operations in order, stopping at the first failure. writeOutcome: applied
 * when every operation returned; unknown when the failed operation may have reached EasyEDA
 * (anything but a pre-dispatch refusal); otherwise applied if an earlier one landed, else
 * not_attempted.
 */
async function applyLayoutOperationsWithOutcome(
  ctx: ToolContext,
  operations: Array<{ method: string; params: Record<string, unknown> }>,
): Promise<{ results: LayoutOperationResult[]; writeOutcome: WriteOutcome }> {
  const results: LayoutOperationResult[] = [];
  for (const operation of operations) {
    try {
      const result = await ctx.bridge.call<
        Record<string, unknown>,
        { primitiveId?: string; result?: string }
      >(operation.method, operation.params);
      const data = result as { primitiveId?: string; result?: string } | string;
      results.push({
        method: operation.method,
        success: true,
        primitiveId:
          typeof data === 'string' ? data : (data?.primitiveId ?? data?.result ?? undefined),
      });
    } catch (error) {
      results.push({ method: operation.method, success: false, error: errorMessage(error) });
      if (!isPreDispatchRefusal(error)) return { results, writeOutcome: 'unknown' };
      return { results, writeOutcome: results.length > 1 ? 'applied' : 'not_attempted' };
    }
  }
  return { results, writeOutcome: 'applied' };
}

export async function applyLayoutOperations(
  ctx: ToolContext,
  operations: Array<{ method: string; params: Record<string, unknown> }>,
) {
  return (await applyLayoutOperationsWithOutcome(ctx, operations)).results;
}

type PcbComponentTransformToolRequest = PcbComponentTransformRequest & {
  primitiveId: string;
  mode: 'preview' | 'apply';
  confirmWrite?: true;
};

type PcbComponentTransformBase = {
  primitive_id: string;
  mode: 'preview' | 'apply';
  mirror_supported: false;
  before: PcbComponentTransformState;
  planned: PcbComponentTransformState;
  changes: PcbComponentTransformPlan['changes'];
};

/** The bound PCB guard for a bridge request, when the call is bound to one. */
function pcbScopeGuard(scope: NativePcbScope | undefined): { expectedPcbUuid?: string } {
  return scope ? { expectedPcbUuid: scope.pcbId } : {};
}

async function readPcbComponentState(
  ctx: ToolContext,
  primitiveId: string,
  scope?: NativePcbScope,
): Promise<PcbComponentTransformState> {
  const info = await ctx.bridge.call<
    { path: string; args: unknown[] },
    { result?: { uuid?: unknown } }
  >('api.call', { path: 'DMT_Project.getCurrentProjectInfo', args: [], ...pcbScopeGuard(scope) });
  const projectId = info?.result?.uuid;
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('Focused PCB project UUID is unavailable; component read aborted');
  }
  const listed = await ctx.bridge.call<
    { projectId: string },
    { items?: unknown[]; total?: number }
  >('pcb.listComponents', { projectId, ...pcbScopeGuard(scope) });
  const raw = Array.isArray(listed?.items)
    ? listed.items.find(
        (item) =>
          !!item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          (item as Record<string, unknown>).primitiveId === primitiveId,
      )
    : undefined;
  if (!raw) throw new Error(`PCB component ${primitiveId} was not found on the active PCB`);
  const state = parsePcbComponentTransformState(raw);
  if (!state) {
    throw new Error(
      `PCB component ${primitiveId} does not expose a complete supported transform state`,
    );
  }
  return state;
}

/** What one transform apply sent: a write that may have reached EasyEDA, or a timeout. */
interface TransformAttempt {
  dispatched: boolean;
  timedOut: boolean;
}

/** pcb.modifyComponent on the bound PCB, recording whether it may have reached EasyEDA (and
 * timed out). The extension guard refuses it when another PCB is focused. */
async function dispatchComponentTransform(
  ctx: ToolContext,
  primitiveId: string,
  property: unknown,
  attempt: TransformAttempt,
  scope: NativePcbScope,
): Promise<void> {
  try {
    await ctx.bridge.call('pcb.modifyComponent', {
      primitiveId,
      property,
      ...pcbScopeGuard(scope),
    });
  } catch (error) {
    if (!isPreDispatchRefusal(error)) attempt.dispatched = true;
    if (isBridgeTimeout(error)) attempt.timedOut = true;
    throw error;
  }
  attempt.dispatched = true;
}

/**
 * A failed apply: not_attempted when no write (nor restore) may have reached EasyEDA,
 * not_applied only with a verified restore (read back equal to the snapshot), and unknown
 * otherwise: a timed-out write may still land, and an unverified rollback leaves the
 * component state unresolved.
 */
function failedTransformOutcome(attempt: TransformAttempt, rolledBack: boolean): WriteOutcome {
  if (attempt.timedOut) return 'unknown';
  if (!attempt.dispatched) return 'not_attempted';
  return rolledBack ? 'not_applied' : 'unknown';
}

/** A transform rollback only runs against the PCB its operation was bound to. */
function boundPcbScope(scope: NativePcbScope | undefined): NativePcbScope {
  if (!scope?.pcbId) {
    throw new Error('PCB transform operation is not bound to a PCB; no restore was sent');
  }
  return scope;
}

async function rollbackPcbComponentTransform(
  manager: TransactionManager,
  transactionId: string,
  ctx: ToolContext,
  primitiveId: string,
  attempt: TransformAttempt,
  scope: NativePcbScope,
): Promise<{
  rolledBack: boolean;
  transactionState: 'rolled-back' | 'failed';
  restored?: PcbComponentTransformState;
  rollbackError?: string;
}> {
  let rolledBack = false;
  let transactionState: 'rolled-back' | 'failed' = 'failed';
  let restored: PcbComponentTransformState | undefined;
  let rollbackError: string | undefined;
  try {
    const rollback = await manager.rollback(transactionId, {
      restore: async (operation) => {
        const snapshot = operation.beforeSnapshot as PcbComponentTransformState;
        const property = nativePcbComponentRestoreProperty(snapshot);
        await dispatchComponentTransform(
          ctx,
          primitiveId,
          property,
          attempt,
          boundPcbScope(operation.nativePcbScope),
        );
      },
      verify: async (operation) => {
        const snapshot = operation.beforeSnapshot as PcbComponentTransformState;
        const scope = boundPcbScope(operation.nativePcbScope);
        const current = await readPcbComponentState(ctx, primitiveId, scope);
        return pcbComponentStateMatches(current, snapshot);
      },
    });
    rolledBack = rollback.transaction.rollbackComplete === true;
    transactionState = rollback.transaction.state === 'rolled-back' ? 'rolled-back' : 'failed';
    if (rolledBack) restored = await readPcbComponentState(ctx, primitiveId, scope);
  } catch (error_) {
    rollbackError = error_ instanceof Error ? error_.message : String(error_);
  }
  return {
    rolledBack,
    transactionState,
    ...(restored ? { restored } : {}),
    ...(rollbackError ? { rollbackError } : {}),
  };
}

async function applyPcbComponentTransform(
  ctx: ToolContext,
  parsed: PcbComponentTransformToolRequest,
  plan: PcbComponentTransformPlan,
  base: PcbComponentTransformBase,
  scope: NativePcbScope,
) {
  const manager = getGlobalTransactionManager();
  const transaction = manager.begin({
    documentId: `active-pcb:${parsed.primitiveId}`,
    label: `pcb-component-transform:${parsed.primitiveId}`,
    maxOperations: 1,
  });
  const attempt: TransformAttempt = { dispatched: false, timedOut: false };
  try {
    const executed = await manager.runModify(
      transaction.id,
      parsed.primitiveId,
      {
        // The operation (and any later rollback) is bound to the admitted PCB.
        nativePcbScope: scope,
        getSnapshot: () => readPcbComponentState(ctx, parsed.primitiveId, scope),
        apply: async () => {
          await dispatchComponentTransform(
            ctx,
            parsed.primitiveId,
            plan.nativeProperty,
            attempt,
            scope,
          );
          const readBack = await readPcbComponentState(ctx, parsed.primitiveId, scope);
          if (!pcbComponentStateMatches(readBack, plan.planned)) {
            throw new Error(
              `PCB component read-back did not match the requested transform for ${parsed.primitiveId}`,
            );
          }
          return readBack;
        },
        restore: async (snapshot) => {
          const previous = nativePcbComponentRestoreProperty(
            snapshot as PcbComponentTransformState,
          );
          await dispatchComponentTransform(ctx, parsed.primitiveId, previous, attempt, scope);
        },
      },
      'pcb-primitive',
    );
    await manager.validate(transaction.id, [
      {
        name: 'pcb-component-read-back',
        run: () => {
          const after = executed.operation.afterSnapshot as PcbComponentTransformState | undefined;
          const passed = !!after && pcbComponentStateMatches(after, plan.planned);
          return {
            gate: 'pcb-component-read-back',
            passed,
            message: passed
              ? 'PCB component transform matched the requested state.'
              : 'PCB component transform read-back was incomplete or mismatched.',
          };
        },
      },
    ]);
    const committed = manager.commit(transaction.id);
    return {
      ...base,
      success: true,
      applied: true,
      no_op: false,
      after: executed.operation.afterSnapshot as PcbComponentTransformState,
      transaction_id: transaction.id,
      transaction_state: committed.state,
      rolled_back: false,
      write_outcome: 'applied' as WriteOutcome,
    };
  } catch (error) {
    const rollback = await rollbackPcbComponentTransform(
      manager,
      transaction.id,
      ctx,
      parsed.primitiveId,
      attempt,
      scope,
    );
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      success: false,
      applied: false,
      no_op: false,
      transaction_id: transaction.id,
      transaction_state: rollback.transactionState,
      rolled_back: rollback.rolledBack,
      write_outcome: failedTransformOutcome(attempt, rollback.rolledBack),
      ...(rollback.restored ? { restored: rollback.restored } : {}),
      error: rollback.rollbackError
        ? `${message}; rollback failed: ${rollback.rollbackError}`
        : message,
    };
  }
}

async function handlePcbComponentTransform(
  ctx: ToolContext,
  parsed: PcbComponentTransformToolRequest,
) {
  let before: PcbComponentTransformState | undefined;
  try {
    before = await readPcbComponentState(ctx, parsed.primitiveId);
    const plan = planPcbComponentTransform(before, parsed);
    const base: PcbComponentTransformBase = {
      primitive_id: parsed.primitiveId,
      mode: parsed.mode,
      mirror_supported: false,
      before,
      planned: plan.planned,
      changes: plan.changes,
    };
    if (parsed.mode === 'preview') {
      return { ...base, success: true, applied: false, no_op: plan.changes.length === 0 };
    }
    if (parsed.confirmWrite !== true) {
      return {
        ...base,
        success: false,
        applied: false,
        no_op: plan.changes.length === 0,
        error: 'Apply mode requires confirmWrite=true.',
      };
    }
    if (plan.changes.length === 0) {
      return { ...base, success: true, applied: false, no_op: true, after: before };
    }
    // Every apply runs under the writer admission, whose PCB pin binds the transaction;
    // without that pin nothing is sent.
    const pcbUuid = admittedPcbUuid(ctx);
    if (!pcbUuid) throw new Error('PCB transform apply has no pinned PCB; nothing was sent');
    return await applyPcbComponentTransform(ctx, parsed, plan, base, { pcbId: pcbUuid });
  } catch (error) {
    // Only the reads and the plan precede the apply (which settles its own failures).
    return {
      success: false,
      primitive_id: parsed.primitiveId,
      mode: parsed.mode,
      applied: false,
      no_op: false,
      mirror_supported: false,
      ...(before ? { before } : {}),
      ...(parsed.mode === 'apply' ? { write_outcome: 'not_attempted' as WriteOutcome } : {}),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

type LayoutApplyResult = z.infer<typeof layoutApplyResultSchema>;
type LayoutCompensation = { primitiveId: string; restored: boolean; error?: string };
type LayoutWriteOutcome = 'not_attempted' | 'applied' | 'not_applied' | 'unknown';
export type LayoutPlacementOutcome = {
  writeOutcome: LayoutWriteOutcome;
  results: LayoutApplyResult[];
  compensation: LayoutCompensation[];
};

/** Output fields shared by grouped placement tools that apply through the transform path. */
export const layoutPlacementApplyShape = {
  write_outcome: z.enum(['not_attempted', 'applied', 'not_applied', 'unknown']).optional(),
  compensation: z
    .array(
      z.object({ primitiveId: z.string(), restored: z.boolean(), error: z.string().optional() }),
    )
    .optional(),
};

const LAYOUT_TRANSPORT_FAILURE = /timed?\s*out|timeout|disconnect|not connected|socket/i;

function finiteLayoutNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A planner pcb.modifyComponent operation as a typed transform request (native mil). */
function layoutTransformRequest(operation: {
  method: string;
  params: Record<string, unknown>;
}): PcbComponentTransformToolRequest | undefined {
  const { primitiveId, property } = operation.params;
  if (operation.method !== 'pcb.modifyComponent' || typeof primitiveId !== 'string')
    return undefined;
  if (!primitiveId || !isPlainRecord(property)) return undefined;
  const fields: Array<[keyof PcbComponentTransformRequest, number | undefined]> = [
    ['xMil', finiteLayoutNumber(property.x)],
    ['yMil', finiteLayoutNumber(property.y)],
    ['rotationDeg', finiteLayoutNumber(property.rotation)],
  ];
  const side = property.layer === 1 ? 'top' : property.layer === 2 ? 'bottom' : undefined;
  return {
    primitiveId,
    mode: 'apply',
    confirmWrite: true,
    ...Object.fromEntries(fields.filter(([, value]) => value !== undefined)),
    ...(side ? { side } : {}),
  };
}

/** Restore earlier group moves (newest first) through the same verified transform path. */
async function compensateLayoutMoves(
  ctx: ToolContext,
  applied: PcbComponentTransformState[],
): Promise<LayoutCompensation[]> {
  const compensation: LayoutCompensation[] = [];
  for (const before of [...applied].reverse()) {
    const restore = await handlePcbComponentTransform(ctx, {
      primitiveId: before.primitiveId,
      mode: 'apply',
      confirmWrite: true,
      side: before.side,
      xMil: before.xMil,
      yMil: before.yMil,
      rotationDeg: before.rotationDeg,
    });
    const error = 'error' in restore ? restore.error : undefined;
    compensation.push({
      primitiveId: before.primitiveId,
      restored: restore.success,
      ...(error ? { error } : {}),
    });
  }
  return compensation;
}

function failedLayoutOutcome(
  transform: Awaited<ReturnType<typeof handlePcbComponentTransform>>,
  compensation: LayoutCompensation[],
): LayoutWriteOutcome {
  const error = 'error' in transform ? (transform.error ?? '') : '';
  const rolledBack = 'rolled_back' in transform ? transform.rolled_back : undefined;
  // A transport failure mid-group, or an unverified restore, leaves the board state unknown.
  if (LAYOUT_TRANSPORT_FAILURE.test(error) || rolledBack === false) return 'unknown';
  if (transformWriteOutcome(transform) === 'unknown') return 'unknown';
  return compensation.every((item) => item.restored) ? 'not_applied' : 'unknown';
}

/**
 * Apply planner placement operations one component at a time through the transactional
 * modify_component path (snapshot, native read-back, restore on mismatch). On the first
 * failure every earlier move is compensated; never retried.
 */
export async function applyLayoutPlacementOperations(
  ctx: ToolContext,
  operations: Array<{ method: string; params: Record<string, unknown> }>,
): Promise<LayoutPlacementOutcome> {
  const requests = operations.map(layoutTransformRequest);
  const invalid = requests.findIndex((request) => request === undefined);
  if (invalid !== -1) {
    const error =
      'Unsupported layout operation: only pcb.modifyComponent with a primitiveId applies.';
    const results = [{ method: operations[invalid]?.method ?? '', success: false, error }];
    return { writeOutcome: 'not_attempted', results, compensation: [] };
  }
  const results: LayoutApplyResult[] = [];
  const applied: PcbComponentTransformState[] = [];
  for (const request of requests as PcbComponentTransformToolRequest[]) {
    const transform = await handlePcbComponentTransform(ctx, request);
    const error = 'error' in transform ? transform.error : undefined;
    results.push({
      method: 'pcb.modifyComponent',
      success: transform.success,
      primitiveId: request.primitiveId,
      ...(error ? { error } : {}),
    });
    if (!transform.success) {
      const compensation = await compensateLayoutMoves(ctx, applied);
      return { writeOutcome: failedLayoutOutcome(transform, compensation), results, compensation };
    }
    if (!transform.no_op && 'before' in transform && transform.before)
      applied.push(transform.before);
  }
  return { writeOutcome: 'applied', results, compensation: [] };
}

const LAYOUT_OUTCOME_SUMMARY: Record<Exclude<LayoutWriteOutcome, 'applied'>, string> = {
  not_attempted: 'No placement was applied: the plan contained an unsupported operation.',
  not_applied: 'Placement failed; earlier moves in this group were restored and verified.',
  unknown:
    'Placement outcome unknown: a move or its restore could not be verified. Read back component positions before any retry.',
};

/** Response fields for a grouped placement apply. */
export function layoutPlacementApplyFields(outcome: LayoutPlacementOutcome) {
  const applied = outcome.writeOutcome === 'applied';
  const error = outcome.results.find((result) => !result.success)?.error;
  return {
    success: applied,
    applied,
    blocked: false,
    apply_results: outcome.results,
    write_outcome: outcome.writeOutcome,
    ...(outcome.compensation.length > 0 ? { compensation: outcome.compensation } : {}),
    summary:
      outcome.writeOutcome === 'applied'
        ? `Applied ${outcome.results.length} placement operation(s) with native read-back.`
        : LAYOUT_OUTCOME_SUMMARY[outcome.writeOutcome],
    ...(error ? { error } : {}),
  };
}

type PcbBatchRequest = {
  mode: 'preview' | 'apply';
  placements: Array<{ primitiveId: string; x: number; y: number; rotation?: number }>;
  confirmWrite?: true;
};
type PcbBatchReceipt = {
  primitive_id: string;
  status: 'planned' | 'applied' | 'unchanged' | 'failed';
  transaction_state?: string;
  rolled_back?: boolean;
  error?: string;
};

function compactPcbBatchReceipt(
  primitiveId: string,
  mode: PcbBatchRequest['mode'],
  transform: Awaited<ReturnType<typeof handlePcbComponentTransform>>,
): PcbBatchReceipt {
  const status = !transform.success
    ? 'failed'
    : transform.no_op
      ? 'unchanged'
      : mode === 'preview'
        ? 'planned'
        : 'applied';
  const transactionState =
    'transaction_state' in transform ? transform.transaction_state : undefined;
  const rolledBack = 'rolled_back' in transform ? transform.rolled_back : undefined;
  const error = 'error' in transform ? transform.error : undefined;
  return {
    primitive_id: primitiveId,
    status,
    ...(transactionState ? { transaction_state: transactionState } : {}),
    ...(typeof rolledBack === 'boolean' ? { rolled_back: rolledBack } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * The batch apply outcome: unknown when any placement's write may have landed unverified;
 * applied when at least one placement moved (partial_apply says whether all did); otherwise
 * not_applied after a verified restore or no-op read-back, or not_attempted.
 */
function batchWriteOutcome(outcomes: ReadonlyArray<WriteOutcome | undefined>, moved: number) {
  if (outcomes.includes('unknown')) return 'unknown';
  if (moved > 0) return 'applied';
  return outcomes.includes('not_applied') ? 'not_applied' : 'not_attempted';
}

function transformWriteOutcome(
  transform: Awaited<ReturnType<typeof handlePcbComponentTransform>>,
): WriteOutcome | undefined {
  return 'write_outcome' in transform ? transform.write_outcome : undefined;
}

function summarizePcbBatch(
  request: PcbBatchRequest,
  results: PcbBatchReceipt[],
  confirmationError?: string,
  outcomes?: ReadonlyArray<WriteOutcome | undefined>,
) {
  const moved = results.filter((result) => result.status === 'applied').length;
  const unchanged = results.filter((result) => result.status === 'unchanged').length;
  const error = confirmationError ?? results.find((result) => result.status === 'failed')?.error;
  return {
    success:
      !error &&
      results.length === request.placements.length &&
      results.every((result) => result.status !== 'failed'),
    mode: request.mode,
    total: request.placements.length,
    processed: results.length,
    moved,
    unchanged,
    remaining: request.placements.length - results.length,
    partial_apply:
      request.mode === 'apply' &&
      moved > 0 &&
      (results.length < request.placements.length ||
        results.some((result) => result.status === 'failed')),
    atomic: false as const,
    results,
    ...(outcomes ? { write_outcome: batchWriteOutcome(outcomes, moved) } : {}),
    ...(error ? { error } : {}),
  };
}

async function handlePcbBatch(ctx: ToolContext, parsed: PcbBatchRequest) {
  const results: PcbBatchReceipt[] = [];
  if (parsed.mode === 'apply' && parsed.confirmWrite !== true) {
    return summarizePcbBatch(parsed, results, 'Apply mode requires confirmWrite=true.');
  }
  const outcomes: Array<WriteOutcome | undefined> = [];
  for (const item of parsed.placements) {
    const transform = await handlePcbComponentTransform(ctx, {
      primitiveId: item.primitiveId,
      mode: parsed.mode,
      xMil: item.x,
      yMil: item.y,
      ...(item.rotation !== undefined ? { rotationDeg: item.rotation } : {}),
      ...(parsed.mode === 'apply' ? { confirmWrite: true } : {}),
    });
    const receipt = compactPcbBatchReceipt(item.primitiveId, parsed.mode, transform);
    results.push(receipt);
    outcomes.push(transformWriteOutcome(transform));
    if (receipt.status === 'failed') break;
  }
  return summarizePcbBatch(
    parsed,
    results,
    undefined,
    parsed.mode === 'apply' ? outcomes : undefined,
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Primitive id from a pcb.add* bridge reply ({primitiveId} or legacy string/result). */
function bridgePrimitiveId(result: unknown): string | undefined {
  const candidate = isPlainRecord(result) ? (result.primitiveId ?? result.result) : result;
  return nonEmptyString(candidate) ? candidate : undefined;
}

/** A create without a primitive id is never success (native undefined/false): unknown. */
function createdPrimitiveResult(method: string, result: unknown) {
  const primitiveId = bridgePrimitiveId(result);
  return primitiveId
    ? { success: true, primitiveId }
    : {
        success: false,
        writeOutcome: 'unknown' as const,
        error: `${method} returned no primitive id; the native create is unconfirmed. Inspect the PCB before any retry.`,
      };
}

/** A thrown create: refused before sending is not_attempted, anything else is unknown. */
function createThrewResult(err: unknown) {
  return { success: false, writeOutcome: writeOutcomeForError(err), error: errorMessage(err) };
}

const writeConfirmField = z
  .literal(true)
  .describe('Must be the literal boolean true (not the string "true") to allow this write.');

const pcbAddTrackInputSchema = z.object({
  points: z
    .array(z.object({ x: z.number().finite(), y: z.number().finite() }))
    .min(2)
    .describe('Track vertices in native PCB mil; one line segment per consecutive pair.'),
  layer: z.number().int().describe('Copper layer id: TOP=1, BOTTOM=2, INNER_1..30=15..44.'),
  width: z.number().finite().positive().describe('Track width in native PCB mil.'),
  netName: z.string().default('').describe('Net name; empty string means no net.'),
  confirmWrite: writeConfirmField,
});

const TRACK_ROLLBACK_STATUSES = [
  'confirmed',
  'partial',
  'failed',
  'unconfirmed',
  'not_attempted',
] as const;
type TrackRollbackStatus = (typeof TRACK_ROLLBACK_STATUSES)[number];

function trackRollbackStatus(value: unknown): TrackRollbackStatus | undefined {
  return TRACK_ROLLBACK_STATUSES.find((status) => status === value);
}

const pcbAddTrackOutputSchema = z.object({
  success: z.boolean(),
  primitiveId: z.string().optional(),
  primitiveIds: z.array(z.string()).optional(),
  createdPrimitiveIds: z.array(z.string()).optional(),
  rolledBack: z
    .boolean()
    .optional()
    .describe('True only when a read-back after the delete no longer lists any created segment.'),
  rollbackStatus: z.enum(TRACK_ROLLBACK_STATUSES).optional(),
  remainingPrimitiveIds: z.array(z.string()).optional(),
  /** 'unknown' when the extension stopped mid-track (focus lost / timeout) or the call timed out. */
  writeOutcome: writeOutcomeSchema.optional(),
  outcome: z.string().optional(),
  stopReason: z.string().optional(),
  error: z.string().optional(),
});

/**
 * Partial-path failure: the extension reports the segments it created and its rollback.
 * Only a pre-dispatch refusal is not_attempted, and only a confirmed rollback (every created
 * segment gone and the line inventory equal to its baseline) is not_applied. Anything else
 * after a possible dispatch (a stop, a timeout, NATIVE_CREATE_UNVERIFIED on the first segment,
 * a native error, an unconfirmed rollback) is writeOutcome 'unknown': never applied and never
 * rolled back.
 */
function trackFailure(err: unknown) {
  const data = isPlainRecord(err) && isPlainRecord(err.data) ? err.data : {};
  const created = Array.isArray(data.createdIds) ? data.createdIds.filter(nonEmptyString) : [];
  const remaining = Array.isArray(data.remainingIds)
    ? data.remainingIds.filter(nonEmptyString)
    : undefined;
  const unknown = data.outcome === 'unknown' || isBridgeTimeout(err);
  return {
    success: false,
    error: errorMessage(err),
    ...(created.length > 0 ? { createdPrimitiveIds: created } : {}),
    ...trackRollbackFields(data, unknown),
    ...(remaining !== undefined ? { remainingPrimitiveIds: remaining } : {}),
    writeOutcome: trackFailureOutcome(err, data, unknown),
    ...(nonEmptyString(data.outcome) ? { outcome: data.outcome } : {}),
    ...(nonEmptyString(data.stopReason) ? { stopReason: data.stopReason } : {}),
  };
}

function trackFailureOutcome(
  err: unknown,
  data: Record<string, unknown>,
  unknown: boolean,
): WriteOutcome {
  if (isPreDispatchRefusal(err)) return 'not_attempted';
  const confirmed = data.rolledBack === true && data.rollbackStatus === 'confirmed';
  return confirmed && !unknown ? 'not_applied' : 'unknown';
}

/** Rollback evidence; with an unknown outcome it never reads as rolled back or confirmed. */
function trackRollbackFields(data: Record<string, unknown>, unknown: boolean) {
  const status = trackRollbackStatus(data.rollbackStatus);
  const keepStatus = status !== undefined && !(unknown && status === 'confirmed');
  return {
    ...(typeof data.rolledBack === 'boolean' ? { rolledBack: data.rolledBack && !unknown } : {}),
    ...(keepStatus ? { rollbackStatus: status } : {}),
  };
}

async function handlePcbAddTrack(ctx: ToolContext, params: unknown) {
  const parsed = pcbAddTrackInputSchema.safeParse(params);
  if (!parsed.success) return { success: false, error: parsed.error.message };
  const p = parsed.data;
  let result: unknown;
  try {
    result = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.addTrack', {
      points: p.points,
      layer: p.layer,
      width: p.width,
      netName: p.netName,
    });
  } catch (err) {
    return trackFailure(err);
  }
  const ids =
    isPlainRecord(result) && Array.isArray(result.primitiveIds) ? result.primitiveIds : [];
  const valid = ids.filter(nonEmptyString);
  if (valid.length !== p.points.length - 1 || valid.length !== ids.length) {
    return {
      success: false,
      primitiveIds: valid,
      writeOutcome: 'unknown' as const,
      error:
        'pcb.addTrack did not return one primitive id per segment; the outcome is unknown. Inspect the PCB before any retry.',
    };
  }
  return { success: true, primitiveId: valid[0], primitiveIds: valid };
}

const VIA_TYPE_VALUES = { through: 0, blind_buried: 1, stitching: 2 } as const;
const VIA_TOLERANCE_MIL = 0.01;

const pcbAddViaInputSchema = z
  .object({
    x: z.number().finite().describe('Via centre X in native PCB mil.'),
    y: z.number().finite().describe('Via centre Y in native PCB mil.'),
    outerDiameter: z
      .number()
      .finite()
      .positive()
      .describe('Via outer diameter in native PCB mil; must exceed holeSize.'),
    holeSize: z.number().finite().positive().describe('Drill hole diameter in native PCB mil.'),
    netName: z.string().default('').describe('Net name; empty string means no net.'),
    viaType: z
      .enum(['through', 'blind_buried', 'stitching'])
      .default('through')
      .describe('EPCB_PrimitiveViaType: through=0, blind_buried=1, stitching=2.'),
    blindViaRuleName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Blind/buried via design rule name (start and end layers); only for blind_buried.'),
    confirmWrite: writeConfirmField,
  })
  .refine((via) => via.outerDiameter > via.holeSize, {
    message: 'outerDiameter must be greater than holeSize.',
    path: ['outerDiameter'],
  })
  .refine((via) => (via.viaType === 'blind_buried') === (via.blindViaRuleName !== undefined), {
    message: 'blindViaRuleName is required for blind_buried vias and not allowed otherwise.',
    path: ['blindViaRuleName'],
  });
type PcbAddViaInput = z.infer<typeof pcbAddViaInputSchema>;

const pcbViaReadBackSchema = z.object({
  primitiveId: z.string(),
  net: z.unknown().optional(),
  x: z.unknown().optional(),
  y: z.unknown().optional(),
  holeDiameter: z.unknown().optional(),
  diameter: z.unknown().optional(),
  viaType: z.unknown().optional(),
  designRuleBlindViaName: z.unknown().optional(),
});
type PcbViaReadBack = z.infer<typeof pcbViaReadBackSchema>;

interface ViaTypeReadBack {
  viaType: unknown;
  designRuleBlindViaName: unknown;
}

/** A serialised getter failure (`ERROR: ...`) is not an observed value. */
function getterFailed(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('ERROR:');
}

/**
 * ViaType and DesignRuleBlindViaName from the native getters (normalised `state`); pcb.listVias
 * does not carry them. The getter must report exactly this via's PrimitiveId before its
 * metadata is combined with the listed geometry; otherwise the reason it is unobservable.
 * A timeout propagates typed (no further native call).
 */
async function readViaTypeMetadata(
  ctx: ToolContext,
  primitiveId: string,
): Promise<ViaTypeReadBack | string> {
  const state = nativeState(await callNative(ctx, 'PCB_PrimitiveVia.get', [primitiveId]));
  if (!state) return `PCB_PrimitiveVia.get returned no primitive for ${primitiveId}.`;
  const identityError = readBackIdentityError('PCB_PrimitiveVia', primitiveId, state);
  if (identityError) return identityError;
  if (typeof state.ViaType !== 'number') return 'native ViaType metadata unobservable.';
  const rule = state.DesignRuleBlindViaName;
  if (!('DesignRuleBlindViaName' in state) || getterFailed(rule)) {
    return 'native DesignRuleBlindViaName metadata unobservable.';
  }
  return { viaType: state.ViaType, designRuleBlindViaName: rule };
}

/** A blind rule only belongs to blind/buried vias; others read back null or empty. */
function blindRuleMatches(actual: unknown, expected: PcbAddViaInput): boolean {
  return expected.viaType === 'blind_buried'
    ? actual === expected.blindViaRuleName
    : actual === null || actual === '';
}

function viaTypeMismatches(meta: ViaTypeReadBack, expected: PcbAddViaInput): string[] {
  const mismatches: string[] = [];
  if (meta.viaType !== VIA_TYPE_VALUES[expected.viaType]) mismatches.push('viaType');
  if (!blindRuleMatches(meta.designRuleBlindViaName, expected)) {
    mismatches.push('designRuleBlindViaName');
  }
  return mismatches;
}

const pcbAddViaOutputSchema = z.object({
  success: z.boolean(),
  primitiveId: z.string().optional(),
  verified: z.boolean().optional(),
  writeOutcome: writeOutcomeSchema
    .optional()
    .describe(
      'not_attempted when the pre-create via inventory was unreadable; unknown when the via ' +
        'could not be attributed to a fresh id or read back (timeout, unreadable, unobservable ' +
        'or contradictory evidence); applied when the fresh via was read back by its own id.',
    ),
  readBack: pcbViaReadBackSchema.optional(),
  error: z.string().optional(),
});

function viaNumericFields(via: PcbViaReadBack, expected: PcbAddViaInput) {
  const fields: Array<[string, unknown, number]> = [
    ['x', via.x, expected.x],
    ['y', via.y, expected.y],
    ['holeDiameter', via.holeDiameter, expected.holeSize],
    ['diameter', via.diameter, expected.outerDiameter],
  ];
  return fields;
}

/**
 * Listed fields that were not observed: a missing, null, non-finite or `ERROR: ...` value is
 * unavailable evidence, never a match (an unobservable Net is not the empty default net).
 */
function viaUnobservedFields(via: PcbViaReadBack, expected: PcbAddViaInput): string[] {
  const unobserved = viaNumericFields(via, expected)
    .filter(([, actual]) => typeof actual !== 'number' || !Number.isFinite(actual))
    .map(([field]) => field);
  const netObserved = typeof via.net === 'string' && !getterFailed(via.net);
  return netObserved ? unobserved : [...unobserved, 'net'];
}

function viaMismatches(via: PcbViaReadBack, expected: PcbAddViaInput): string[] {
  const mismatches = viaNumericFields(via, expected)
    .filter(([, actual, wanted]) => Math.abs((actual as number) - wanted) > VIA_TOLERANCE_MIL)
    .map(([field]) => field);
  return via.net === expected.netName ? mismatches : [...mismatches, 'net'];
}

/** The complete via inventory: total covered, distinct non-blank ids; else unreadable. */
async function listViasForVerify(ctx: ToolContext): Promise<PcbViaReadBack[]> {
  const projectId = await currentPcbProjectId(ctx);
  const listed = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.listVias', {
    projectId,
  });
  const items = z
    .array(pcbViaReadBackSchema)
    .safeParse(isPlainRecord(listed) ? listed.items : undefined);
  if (!items.success) throw new Error('pcb.listVias returned an unexpected shape.');
  if (!isPlainRecord(listed) || listed.total !== items.data.length) {
    throw new Error('pcb.listVias returned an incomplete inventory; unreadable.');
  }
  const ids = items.data.map((item) => item.primitiveId);
  if (!ids.every(nonEmptyString) || !validIdInventory(ids)) {
    throw new Error('pcb.listVias returned a blank or duplicated primitiveId; unreadable.');
  }
  return items.data;
}

function viaResult(
  primitiveId: string,
  writeOutcome: WriteOutcome,
  error: string | undefined,
  readBack?: PcbViaReadBack,
) {
  const verified = writeOutcome === 'applied' && error === undefined;
  return {
    success: verified,
    primitiveId,
    verified,
    writeOutcome,
    ...(readBack ? { readBack } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * One read-back of the created via. Only evidence for exactly this fresh primitive id counts:
 * an unlisted id, an unreadable inventory, an unobservable listed field (net included), a
 * getter reporting another (or no) PrimitiveId, or a timeout is unverified and unknown.
 * Observed, attributed mismatches are applied, unverified.
 */
async function verifyCreatedVia(ctx: ToolContext, expected: PcbAddViaInput, primitiveId: string) {
  try {
    const readBack = (await listViasForVerify(ctx)).find(
      (item) => item.primitiveId === primitiveId,
    );
    if (!readBack) {
      return viaResult(
        primitiveId,
        'unknown',
        'The created via is not in the complete pcb.listVias read-back; the outcome is unknown.',
      );
    }
    const unobserved = viaUnobservedFields(readBack, expected);
    if (unobserved.length > 0) {
      const fields = unobserved.join(', ');
      return viaResult(primitiveId, 'unknown', `Via read-back unobservable: ${fields}.`, readBack);
    }
    const meta = await readViaTypeMetadata(ctx, primitiveId);
    if (typeof meta === 'string') {
      return viaResult(primitiveId, 'unknown', `Via metadata unverified: ${meta}`, readBack);
    }
    const mismatches = [...viaMismatches(readBack, expected), ...viaTypeMismatches(meta, expected)];
    const error =
      mismatches.length > 0 ? `Via read-back mismatch: ${mismatches.join(', ')}.` : undefined;
    return viaResult(primitiveId, 'applied', error, { ...readBack, ...meta });
  } catch (err) {
    return viaResult(
      primitiveId,
      'unknown',
      `Via created but read-back failed: ${errorMessage(err)}. The outcome is unknown; inspect easyeda_get_pcb_vias before any retry.`,
    );
  }
}

function viaCreateError(err: unknown): string {
  const message = errorMessage(err);
  return /timed?\s*out|timeout/i.test(message)
    ? `${message}. The via write outcome is unknown; inspect easyeda_get_pcb_vias before any retry.`
    : message;
}

/** The complete pre-create via identities; a create is attributed only to a fresh id. */
async function viaBaselineIds(ctx: ToolContext): Promise<ReadonlySet<string> | string> {
  try {
    return new Set((await listViasForVerify(ctx)).map((item) => item.primitiveId));
  } catch (err) {
    return `Via inventory unreadable before the write: ${errorMessage(err)} No write attempted.`;
  }
}

async function handlePcbAddVia(ctx: ToolContext, params: unknown) {
  const parsed = pcbAddViaInputSchema.safeParse(params);
  if (!parsed.success) return { success: false, error: parsed.error.message };
  const p = parsed.data;
  const beforeIds = await viaBaselineIds(ctx);
  if (typeof beforeIds === 'string') {
    return {
      success: false,
      verified: false,
      writeOutcome: 'not_attempted' as const,
      error: beforeIds,
    };
  }
  let result: unknown;
  try {
    result = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.addVia', {
      x: p.x,
      y: p.y,
      outerDiameter: p.outerDiameter,
      holeSize: p.holeSize,
      netName: p.netName,
      viaType: VIA_TYPE_VALUES[p.viaType],
      ...(p.blindViaRuleName !== undefined ? { blindViaRuleName: p.blindViaRuleName } : {}),
    });
  } catch (err) {
    return { success: false, writeOutcome: writeOutcomeForError(err), error: viaCreateError(err) };
  }
  const primitiveId = bridgePrimitiveId(result);
  if (!primitiveId) return { ...createdPrimitiveResult('pcb.addVia', result), verified: false };
  if (beforeIds.has(primitiveId)) {
    const stale = `CREATE_NOT_FRESH: pcb.addVia returned ${primitiveId}, which existed before the write; the outcome is unknown. Inspect easyeda_get_pcb_vias before any retry.`;
    return viaResult(primitiveId, 'unknown', stale);
  }
  return verifyCreatedVia(ctx, p, primitiveId);
}

interface RotatablePlacement {
  primitiveId?: string;
  rotation?: number;
  existingRotation?: number;
}

/** Current native rotation per component primitive id, from one project-scoped read. */
async function readComponentRotations(ctx: ToolContext): Promise<Map<string, number>> {
  const projectId = await currentPcbProjectId(ctx);
  const listed = await ctx.bridge.call<{ projectId: string }, { items?: unknown }>(
    'pcb.listComponents',
    { projectId },
  );
  const rotations = new Map<string, number>();
  for (const item of Array.isArray(listed?.items) ? listed.items : []) {
    const { primitiveId, rotation } = (item ?? {}) as { primitiveId?: unknown; rotation?: unknown };
    if (
      typeof primitiveId === 'string' &&
      typeof rotation === 'number' &&
      Number.isFinite(rotation)
    )
      rotations.set(primitiveId, rotation);
  }
  return rotations;
}

/**
 * An omitted rotation keeps the part's current native angle, so placement bounds must use
 * that angle. Fill `existingRotation` from the board for such parts. A failed read leaves it
 * unset; the planner then blocks apply with LAYOUT_COMPONENT_ROTATION_UNKNOWN.
 */
export async function withExistingRotations<T extends RotatablePlacement>(
  ctx: ToolContext,
  items: readonly T[],
): Promise<T[]> {
  const needsRotation = (item: T) => Boolean(item.primitiveId) && item.rotation === undefined;
  if (!items.some(needsRotation)) return [...items];
  let rotations: Map<string, number>;
  try {
    rotations = await readComponentRotations(ctx);
  } catch {
    return [...items];
  }
  return items.map((item) => {
    const existing = needsRotation(item) ? rotations.get(item.primitiveId as string) : undefined;
    return existing === undefined ? item : { ...item, existingRotation: existing };
  });
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : undefined;
}

/**
 * Success only when the bridge says so AND every id is proven deleted (none missing/failed).
 * A requested id the reply does not account for (deleted, notFound or failed), including
 * every id when a list field is missing, is unresolved: reported in failed (outcome unknown).
 */
function pcbDeleteOutcome(primitiveIds: string[], result: unknown) {
  const reply = isPlainRecord(result) ? result : {};
  const deleted = stringList(reply.deleted);
  const notFound = stringList(reply.notFound);
  const replyFailed = reply.failed === undefined ? [] : stringList(reply.failed);
  // Missing or malformed list fields are unreadable, never empty: nothing is accounted for.
  const readable = deleted !== undefined && notFound !== undefined && replyFailed !== undefined;
  const accounted = new Set([...(deleted ?? []), ...(notFound ?? [])]);
  const unresolved = primitiveIds.filter((id) => !readable || !accounted.has(id));
  const failed = [...new Set([...(replyFailed ?? []), ...unresolved])];
  const allDeleted = primitiveIds.every((id) => deleted?.includes(id)) && notFound?.length === 0;
  return {
    success: reply.success === true && allDeleted && failed.length === 0,
    deletedCount: typeof reply.deletedCount === 'number' ? reply.deletedCount : undefined,
    deleted,
    notFound,
    ...(failed.length > 0
      ? {
          failed,
          error: `Deletion of ${failed.join(', ')} was not verified; the outcome is unknown. Read back the PCB before any retry.`,
        }
      : {}),
  };
}

async function handlePcbDeletePrimitives(ctx: ToolContext, params: unknown) {
  const p = params as { primitiveIds: string[] };
  try {
    const result = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.deleteComponent', {
      primitiveIds: p.primitiveIds,
    });
    return pcbDeleteOutcome(p.primitiveIds, result);
  } catch (err) {
    // A dispatched delete that failed may still have removed any of the ids: all unresolved.
    const unresolved = writeOutcomeForError(err) === 'unknown';
    return {
      success: false,
      ...(unresolved ? { failed: [...new Set(p.primitiveIds)] } : {}),
      error: unresolved
        ? `${errorMessage(err)} The deletion outcome is unknown; read back the PCB before any retry.`
        : errorMessage(err),
    };
  }
}

/** Deletion ids whose outcome the reply left unresolved (failed): ambiguous. */
function deleteOutcomeUnknown(out: unknown): boolean {
  return isPlainRecord(out) && Array.isArray(out.failed) && out.failed.length > 0;
}

/**
 * Older single-handler PCB write tools: each apply runs under the shared PCB writer
 * admission (pcb-writer-admission.ts). The PCB is pinned (expectedPcbUuid, or the focused PCB
 * read once; an unreadable or non-PCB focus refuses with nothing sent), admitted, and held
 * through the handler's read-back; every pcb.* / api.call request is guarded with the pin. An
 * unknown verdict or a timed-out write is settled (dangling marker / joined group generation)
 * before release. easyeda_pcb_place_component and easyeda_pcb_rebuild_copper admit on their
 * own pin.
 */
interface LegacyAdmission {
  applies: (params: unknown) => boolean;
  /** Operation-specific ambiguity of a returned envelope (default: an outcome key 'unknown'). */
  isUnknown?: (out: unknown) => boolean;
}

const LEGACY_ADMITTED_WRITES = new Map<string, LegacyAdmission>([
  // Mode defaults to preview: only an explicit, confirmed apply writes.
  ['easyeda_pcb_place_component_group', { applies: appliesInApplyMode }],
  ['easyeda_pcb_route_path_plan', { applies: appliesInApplyMode }],
  ['easyeda_pcb_place_batch', { applies: appliesInApplyMode }],
  ['easyeda_pcb_modify_component', { applies: appliesInApplyMode }],
  // No mode (or mode defaults to apply): a confirmed call writes.
  ['easyeda_pcb_add_region', { applies: appliesUnlessPreview }],
  ['easyeda_pcb_add_track', { applies: appliesUnlessPreview }],
  ['easyeda_pcb_add_via', { applies: appliesUnlessPreview }],
  ['easyeda_pcb_add_text', { applies: appliesUnlessPreview }],
  ['easyeda_pcb_add_silkscreen_line', { applies: appliesUnlessPreview }],
  [
    'easyeda_pcb_delete_component',
    {
      applies: appliesUnlessPreview,
      isUnknown: (out) => resultOutcomeUnknown(out) || deleteOutcomeUnknown(out),
    },
  ],
]);

/** Wrap a legacy one-call PCB writer in the shared PCB writer admission. */
function admitLegacyWrite(def: ToolDefinition): ToolDefinition {
  const admission = LEGACY_ADMITTED_WRITES.get(def.name);
  if (admission === undefined) return def;
  return { ...def, handler: admittedPcbHandler(def.handler, { what: def.name, ...admission }) };
}

function registerPcbWriteTools(
  target: { register: (def: ToolDefinition) => void },
  _config: EnvConfig,
) {
  const registry = {
    register: (def: ToolDefinition) => target.register(admitLegacyWrite(def)),
  };
  registry.register({
    name: 'easyeda_pcb_place_component_group',
    title: 'Plan or apply grouped PCB component placement',
    description:
      'Create a high-level, constraint-checked placement plan for a group of components and optionally apply it after explicit confirmation.',
    profile: 'full',
    evidence: ['inferred'],
    risk: 'high',
    confirmWrite: true,
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: z.object({
      projectId: z.string().optional(),
      mode: z.enum(['preview', 'apply']).default('preview'),
      board: layoutBoardSchema,
      anchor: layoutPointSchema,
      columns: z.number().int().positive().optional(),
      spacingMm: z.number().nonnegative().optional(),
      layer: z.union([z.literal(1), z.literal(2)]).default(1),
      minSpacingMm: z.number().nonnegative().optional(),
      components: z.array(
        z.object({
          ref: z.string(),
          primitiveId: z.string().optional(),
          footprint: z.string().optional(),
          widthMm: z.number().positive(),
          heightMm: z.number().positive(),
          rotation: z.number().optional(),
          fixed: z.boolean().optional(),
        }),
      ),
      keepouts: z.array(layoutRectSchema).optional(),
      confirmWrite: z.boolean().optional(),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      project_id: z.string(),
      transaction_id: z.string(),
      mode: z.string(),
      applied: z.boolean(),
      blocked: z.boolean(),
      placements: z.array(
        z.object({
          ref: z.string(),
          primitiveId: z.string().optional(),
          footprint: z.string().optional(),
          x: z.number(),
          y: z.number(),
          rotation: z.number(),
          layer: z.number(),
          widthMm: z.number(),
          heightMm: z.number(),
          bbox: layoutRectSchema,
        }),
      ),
      operations: z.array(layoutOperationSchema),
      apply_results: z.array(layoutApplyResultSchema).optional(),
      ...layoutPlacementApplyShape,
      issues: z.array(layoutIssueSchema),
      summary: z.string(),
      error: z.string().optional(),
    }),
    handler: async (ctx: ToolContext, params: unknown) => {
      const p = params as Parameters<typeof planComponentGroupPlacement>[0];
      // Preview stays bridge-free; a confirmed apply reads current rotations for the bounds.
      const confirmedApply = p.mode === 'apply' && p.confirmWrite === true;
      const plan = planComponentGroupPlacement({
        ...p,
        components: confirmedApply ? await withExistingRotations(ctx, p.components) : p.components,
      });
      if (p.mode !== 'apply') {
        return {
          success: !plan.blocked,
          project_id: plan.projectId,
          transaction_id: plan.transactionId,
          mode: plan.mode,
          applied: false,
          blocked: plan.blocked,
          placements: plan.placements,
          operations: plan.operations,
          issues: plan.issues,
          summary: plan.summary,
        };
      }
      if (plan.blocked) {
        return {
          success: false,
          project_id: plan.projectId,
          transaction_id: plan.transactionId,
          mode: plan.mode,
          applied: false,
          blocked: true,
          placements: plan.placements,
          operations: plan.operations,
          issues: plan.issues,
          summary: plan.summary,
          error: 'Placement plan contains blocking constraint errors.',
        };
      }
      if (p.confirmWrite !== true) {
        return {
          success: false,
          project_id: plan.projectId,
          transaction_id: plan.transactionId,
          mode: plan.mode,
          applied: false,
          blocked: true,
          placements: plan.placements,
          operations: plan.operations,
          issues: plan.issues,
          summary: 'Apply blocked because confirmWrite=true was not provided.',
          error: 'confirmWrite=true is required to apply grouped component placement.',
        };
      }
      const outcome = await applyLayoutPlacementOperations(ctx, plan.operations);
      return {
        project_id: plan.projectId,
        transaction_id: plan.transactionId,
        mode: plan.mode,
        placements: plan.placements,
        operations: plan.operations,
        issues: plan.issues,
        ...layoutPlacementApplyFields(outcome),
      };
    },
  });

  registry.register({
    name: 'easyeda_pcb_route_path_plan',
    title: 'Plan or apply constrained PCB route path',
    description:
      'Create a high-level, constraint-checked route path plan for one net and optionally apply it after explicit confirmation.',
    profile: 'full',
    evidence: ['inferred'],
    risk: 'high',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'pcb-write',
    version: '2.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: z.object({
      projectId: z.string().optional(),
      mode: z.enum(['preview', 'apply']).default('preview'),
      board: nativePcbBoardSchema.optional(),
      netName: z.string(),
      layer: z.number().int(),
      widthMm: z.number().positive(),
      waypoints: z.array(nativePcbPointSchema),
      keepouts: z.array(nativePcbRectSchema).optional(),
      maxLengthMm: z.number().positive().optional(),
      minWidthMm: z.number().positive().optional(),
      confirmWrite: z.boolean().optional(),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      project_id: z.string(),
      transaction_id: z.string(),
      mode: z.string(),
      applied: z.boolean(),
      blocked: z.boolean(),
      net_name: z.string(),
      layer: z.number(),
      width_mm: z.number(),
      path_length_mm: z.number(),
      operations: z.array(layoutOperationSchema),
      apply_results: z.array(layoutApplyResultSchema).optional(),
      write_outcome: writeOutcomeSchema
        .optional()
        .describe(
          'Apply only: unknown when a failed operation may have reached EasyEDA; applied when ' +
            'every operation (or at least one before a refused one) landed; not_attempted when ' +
            'nothing was sent.',
        ),
      issues: z.array(layoutIssueSchema),
      summary: z.string(),
      error: z.string().optional(),
    }),
    handler: async (ctx: ToolContext, params: unknown) => {
      const p = params as Parameters<typeof planRoutePath>[0];
      const plan = planRoutePath(p);
      const base = {
        project_id: plan.projectId,
        transaction_id: plan.transactionId,
        mode: plan.mode,
        applied: false,
        blocked: plan.blocked,
        net_name: plan.netName,
        layer: plan.layer,
        width_mm: plan.widthMm,
        path_length_mm: plan.pathLengthMm,
        operations: plan.operations,
        issues: plan.issues,
      };
      if (p.mode !== 'apply') return { success: !plan.blocked, ...base, summary: plan.summary };
      if (plan.blocked) {
        return {
          success: false,
          ...base,
          blocked: true,
          summary: plan.summary,
          error: 'Route plan contains blocking constraint errors.',
        };
      }
      if (p.confirmWrite !== true) {
        return {
          success: false,
          ...base,
          blocked: true,
          summary: 'Apply blocked because confirmWrite=true was not provided.',
          error: 'confirmWrite=true is required to apply route path plan.',
        };
      }
      const applied = await applyLayoutOperationsWithOutcome(ctx, plan.operations);
      const applyResults = applied.results;
      const failed = applyResults.some((result) => !result.success);
      return {
        success: !failed,
        ...base,
        applied: !failed,
        blocked: false,
        apply_results: applyResults,
        write_outcome: applied.writeOutcome,
        summary: failed
          ? 'Route apply failed before all operations completed.'
          : `Applied ${applyResults.length} route operation(s).`,
        error: applyResults.find((result) => !result.success)?.error,
      };
    },
  });

  registry.register({
    name: 'easyeda_pcb_place_component',
    title: 'Place a library device or footprint on the PCB',
    description:
      'Preview or place a library device or footprint on the active PCB (native mil, beta create ' +
      'API). Apply needs confirmWrite, lists parts before and after, and succeeds only for one new ' +
      'part at the requested x, y and layer. Create has hung on earlier runtimes: a timeout gets ' +
      'one read-back and an honest outcome.',
    profile: 'full',
    evidence: ['pro-api-types', 'runtime-probe'],
    risk: 'high',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    sideEffect: 'design-mutation',
    group: 'pcb-write',
    version: '3.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: pcbPlaceComponentInputSchema,
    outputSchema: pcbPlaceComponentOutputSchema,
    handler: (ctx: ToolContext, params: unknown) => handlePcbPlaceComponent(ctx, params),
  });

  registry.register({
    name: 'easyeda_pcb_add_region',
    title: 'Add PCB constraint region',
    description:
      'Create a native EasyEDA PCB Region/keepout from a typed polygon and documented rule values. ' +
      'This is not a copper pour/zone. Success requires getAll-backed read-back; unconfirmed ' +
      'optional name/lineWidth values cause rollback.',
    profile: 'full',
    evidence: ['official-docs', 'runtime-probe'],
    risk: 'high',
    confirmWrite: true,
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: pcbAddRegionInputSchema,
    outputSchema: pcbAddRegionOutputSchema,
    handler: async (ctx: ToolContext, params: unknown) => handlePcbAddRegion(ctx, params),
  });

  registry.register({
    name: 'easyeda_pcb_add_track',
    title: 'Add PCB track',
    description:
      'Draw a copper track/trace on the PCB board. A multi-point path is written as one line ' +
      'segment per consecutive point pair (all sharing netName, so they form one electrical ' +
      'track — same coordinate/name merge model as schematic wires).',
    profile: 'full',
    evidence: ['runtime-probe'],
    risk: 'medium',
    confirmWrite: true,
    group: 'pcb-write',
    version: '2.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
    inputSchema: pcbAddTrackInputSchema,
    outputSchema: pcbAddTrackOutputSchema,
    handler: (ctx: ToolContext, params: unknown) => handlePcbAddTrack(ctx, params),
  });

  registry.register({
    name: 'easyeda_pcb_add_via',
    title: 'Add PCB via',
    description:
      'Place a through, blind/buried or stitching via to connect PCB copper layers. x, y, ' +
      'outerDiameter and holeSize are native mil and outerDiameter must exceed holeSize. ' +
      'blindViaRuleName is required only for blind_buried. Success requires the new via in ' +
      'pcb.listVias read-back.',
    profile: 'full',
    evidence: ['pro-api-types', 'runtime-probe'],
    risk: 'high',
    confirmWrite: true,
    group: 'pcb-write',
    version: '1.1.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
    inputSchema: pcbAddViaInputSchema,
    outputSchema: pcbAddViaOutputSchema,
    handler: (ctx: ToolContext, params: unknown) => handlePcbAddVia(ctx, params),
  });

  registry.register({
    name: 'easyeda_pcb_rebuild_copper',
    title: 'Rebuild existing PCB copper pours',
    description:
      'Rebuild existing copper with beta native API and Poured read-back. Requires confirmWrite; ' +
      'not transactional. strategy auto: class-level rebuild for pourIds, else per-instance. ' +
      'Undefined after edits? Save and reopen the PCB tab, verify IDs/geometry, never bypass ' +
      'reconciliation lock. PlaneZone unsupported.',
    profile: 'full',
    evidence: ['official-docs', 'pro-api-types', 'official-skill'],
    risk: 'high',
    confirmWrite: true,
    sideEffect: 'design-mutation',
    group: 'pcb-write',
    version: '1.1.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: pcbRebuildCopperInputSchema,
    outputSchema: pcbRebuildCopperOutputSchema,
    handler: (ctx: ToolContext, params: unknown) => handlePcbRebuildCopper(ctx, params),
  });

  registry.register(failClosedPcbZoneTool);

  registry.register({
    name: 'easyeda_pcb_add_text',
    title: 'Add PCB text/silkscreen label',
    description:
      'Place a text primitive on a PCB layer (typically Top/Bottom Silkscreen) — reference ' +
      'labels, section titles, assembly notes. Signature recovered from PCB_PrimitiveString: ' +
      "fontFamily must be a name the runtime's font list actually contains — " +
      '"default" (font 45, width 6, align 3) verified live in Web 3.2.209.',
    profile: 'full',
    evidence: ['runtime-probe'],
    risk: 'medium',
    confirmWrite: true,
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
    inputSchema: z.object({
      layer: z.number().int().describe('Layer id, e.g. 3 = Top Silkscreen, 4 = Bottom Silkscreen'),
      x: z.number().describe('Text anchor X in native PCB mil.'),
      y: z.number().describe('Text anchor Y in native PCB mil.'),
      text: z.string().min(1),
      fontFamily: z.string().optional(),
      fontSize: z
        .number()
        .positive()
        .optional()
        .describe('Font height in native PCB mil; defaults to 45 mil.'),
      lineWidth: z
        .number()
        .positive()
        .optional()
        .describe('Stroke width in native PCB mil; defaults to 6 mil.'),
      alignMode: z.number().int().optional(),
      rotation: z.number().optional(),
      reverse: z.boolean().optional(),
      expansion: z.number().optional(),
      mirror: z.boolean().optional(),
      locked: z.boolean().optional(),
      confirmWrite: z
        .literal(true)
        .describe('Must be the literal boolean true (not the string "true") to allow this write.'),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      primitiveId: z.string().optional(),
      writeOutcome: writeOutcomeSchema
        .optional()
        .describe('unknown when the create was dispatched but returned no primitive id.'),
      error: z.string().optional(),
    }),
    handler: async (ctx: ToolContext, params: unknown) => {
      const p = params as {
        layer: number;
        x: number;
        y: number;
        text: string;
        fontFamily?: string;
        fontSize?: number;
        lineWidth?: number;
        alignMode?: number;
        rotation?: number;
        reverse?: boolean;
        expansion?: number;
        mirror?: boolean;
        locked?: boolean;
      };
      try {
        const result = await ctx.bridge.call<Record<string, unknown>, unknown>('pcb.addText', {
          layer: p.layer,
          x: p.x,
          y: p.y,
          text: p.text,
          fontFamily: p.fontFamily,
          fontSize: p.fontSize,
          lineWidth: p.lineWidth,
          alignMode: p.alignMode,
          rotation: p.rotation,
          reverse: p.reverse,
          expansion: p.expansion,
          mirror: p.mirror,
          locked: p.locked,
        });
        return createdPrimitiveResult('pcb.addText', result);
      } catch (err) {
        return createThrewResult(err);
      }
    },
  });

  registry.register({
    name: 'easyeda_pcb_add_silkscreen_line',
    title: 'Add PCB decorative/silkscreen line',
    description:
      'Draw a non-electrical line on the PCB (e.g. Top/Bottom Silkscreen) for section dividers ' +
      'or board art — reuses the same PCB_PrimitiveLine primitive as add_track but with an empty ' +
      'net name, so it never appears in the netlist or ratsnest.',
    profile: 'full',
    evidence: ['runtime-probe'],
    risk: 'medium',
    confirmWrite: true,
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
    inputSchema: z.object({
      layer: z.number().int().describe('Layer id, e.g. 3 = Top Silkscreen, 4 = Bottom Silkscreen'),
      startX: z.number().describe('Line start X in native PCB mil.'),
      startY: z.number().describe('Line start Y in native PCB mil.'),
      endX: z.number().describe('Line end X in native PCB mil.'),
      endY: z.number().describe('Line end Y in native PCB mil.'),
      lineWidth: z
        .number()
        .positive()
        .optional()
        .describe('Line width in native PCB mil; defaults to 8 mil (about 0.2 mm).'),
      confirmWrite: z
        .literal(true)
        .describe('Must be the literal boolean true (not the string "true") to allow this write.'),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      primitiveId: z.string().optional(),
      writeOutcome: writeOutcomeSchema
        .optional()
        .describe('unknown when the create was dispatched but returned no primitive id.'),
      error: z.string().optional(),
    }),
    handler: async (ctx: ToolContext, params: unknown) => {
      const p = params as {
        layer: number;
        startX: number;
        startY: number;
        endX: number;
        endY: number;
        lineWidth?: number;
      };
      try {
        const result = await ctx.bridge.call<Record<string, unknown>, unknown>(
          'pcb.addSilkscreenLine',
          {
            layer: p.layer,
            startX: p.startX,
            startY: p.startY,
            endX: p.endX,
            endY: p.endY,
            lineWidth: p.lineWidth,
          },
        );
        return createdPrimitiveResult('pcb.addSilkscreenLine', result);
      } catch (err) {
        return createThrewResult(err);
      }
    },
  });

  registry.register({
    name: 'easyeda_pcb_delete_component',
    title: 'Delete PCB primitives',
    description:
      'Delete components, tracks, vias, or other PCB primitives by ID. Each id is routed to the ' +
      'PCB class that owns it and counts as deleted only when the native delete returns true and ' +
      'a fresh id list no longer contains it.',
    profile: 'full',
    evidence: ['runtime-probe'],
    risk: 'high',
    confirmWrite: true,
    group: 'pcb-write',
    version: '2.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    inputSchema: z.object({
      primitiveIds: z.array(z.string()),
      confirmWrite: z
        .literal(true)
        .describe('Must be the literal boolean true (not the string "true") to allow this write.'),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      deletedCount: z.number().optional(),
      deleted: z.array(z.string()).optional(),
      notFound: z.array(z.string()).optional(),
      failed: z
        .array(z.string())
        .optional()
        .describe('Ids whose deletion could not be proven by read-back (outcome unknown).'),
      error: z.string().optional(),
    }),
    handler: (ctx: ToolContext, params: unknown) => handlePcbDeletePrimitives(ctx, params),
  });

  const pcbComponentStateSchema = z.object({
    primitiveId: z.string(),
    designator: z.string().optional(),
    side: z.enum(['top', 'bottom']),
    layer: z.union([z.literal(1), z.literal(2)]),
    xMil: z.number(),
    yMil: z.number(),
    rotationDeg: z.number(),
    locked: z.boolean(),
  });
  const pcbComponentChangeSchema = z.object({
    field: z.enum(['side', 'xMil', 'yMil', 'rotationDeg']),
    before: z.union([z.string(), z.number()]),
    after: z.union([z.string(), z.number()]),
  });
  const pcbComponentTransformInputSchema = z
    .object({
      primitiveId: z.string().min(1),
      mode: z.enum(['preview', 'apply']).default('preview'),
      side: z.enum(['top', 'bottom']).optional(),
      xMil: z.number().finite().optional().describe('Absolute native PCB X coordinate in mils.'),
      yMil: z.number().finite().optional().describe('Absolute native PCB Y coordinate in mils.'),
      rotationDeg: z
        .number()
        .finite()
        .optional()
        .describe('Component rotation in degrees; normalized modulo 360.'),
      confirmWrite: z.literal(true).optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.side !== undefined ||
        value.xMil !== undefined ||
        value.yMil !== undefined ||
        value.rotationDeg !== undefined,
      { message: 'At least one of side, xMil, yMil, or rotationDeg is required.' },
    );
  const pcbComponentTransformOutputSchema = z.object({
    success: z.boolean(),
    primitive_id: z.string(),
    mode: z.enum(['preview', 'apply']),
    applied: z.boolean(),
    no_op: z.boolean(),
    mirror_supported: z.literal(false),
    before: pcbComponentStateSchema.optional(),
    planned: pcbComponentStateSchema.optional(),
    after: pcbComponentStateSchema.optional(),
    restored: pcbComponentStateSchema.optional(),
    changes: z.array(pcbComponentChangeSchema).optional(),
    transaction_id: z.string().optional(),
    transaction_state: z
      .enum(['active', 'validated', 'committed', 'rolled-back', 'failed'])
      .optional(),
    rolled_back: z.boolean().optional(),
    write_outcome: writeOutcomeSchema
      .optional()
      .describe(
        'Apply only: applied after a matching read-back; not_applied when a failed write was ' +
          'restored and read back; unknown when a write may have landed unverified (timeout or ' +
          'unverified rollback); not_attempted when nothing was sent.',
      ),
    error: z.string().optional(),
  });

  const pcbBatchPlacementInputSchema = z
    .object({
      mode: z.enum(['preview', 'apply']).default('preview'),
      placements: z
        .array(
          z
            .object({
              primitiveId: z.string().trim().min(1),
              x: z.number().finite().describe('Native PCB X coordinate in mils.'),
              y: z.number().finite().describe('Native PCB Y coordinate in mils.'),
              rotation: z.number().finite().optional().describe('Optional rotation in degrees.'),
            })
            .strict(),
        )
        .min(1)
        .max(64)
        .refine((items) => new Set(items.map((item) => item.primitiveId)).size === items.length, {
          message: 'Batch placements must have distinct component IDs.',
        }),
      confirmWrite: z.literal(true).optional(),
    })
    .strict();

  const pcbBatchPlacementResultSchema = z.object({
    success: z.boolean(),
    mode: z.enum(['preview', 'apply']),
    total: z.number().int().nonnegative(),
    processed: z.number().int().nonnegative(),
    moved: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
    partial_apply: z.boolean(),
    atomic: z.literal(false),
    write_outcome: writeOutcomeSchema
      .optional()
      .describe(
        'Apply only: unknown when a placement write may have landed unverified; applied when ' +
          'at least one placement moved (see partial_apply); not_applied after a verified ' +
          'restore or an all no-op read-back; not_attempted when nothing was sent.',
      ),
    results: z.array(
      z.object({
        primitive_id: z.string(),
        status: z.enum(['planned', 'applied', 'unchanged', 'failed']),
        transaction_state: z.string().optional(),
        rolled_back: z.boolean().optional(),
        error: z.string().optional(),
      }),
    ),
    error: z.string().optional(),
  });

  registry.register({
    name: 'easyeda_pcb_place_batch',
    title: 'Preview or apply verified PCB component placements in a batch',
    description:
      'Compact placement results for up to 64 existing PCB components. Each apply executes the existing ' +
      'transactional component transform and checks native read-back. Stops at the first failure; ' +
      'previous successful placements are NOT rolled back as a group. Use smaller batches as needed.',
    profile: 'full',
    evidence: ['official-docs', 'runtime-probe'],
    risk: 'high',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    sideEffect: 'design-mutation',
    group: 'pcb-write',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: pcbBatchPlacementInputSchema,
    outputSchema: pcbBatchPlacementResultSchema,
    handler: async (ctx: ToolContext, params: unknown) =>
      handlePcbBatch(ctx, pcbBatchPlacementInputSchema.parse(withoutTargetControls(params))),
  });

  registry.register({
    name: 'easyeda_pcb_modify_component',
    title: 'Preview or apply a typed PCB component transform',
    description:
      'Preview or apply a PCB component transform for top/bottom side, native X/Y coordinates in mils, ' +
      'and rotation in degrees. Apply requires confirmation, captures a transaction snapshot, verifies fresh ' +
      'native read-back, and restores on mismatch. EasyEDA Pro has no independent component mirror field.',
    profile: 'full',
    evidence: ['official-docs', 'runtime-probe'],
    risk: 'medium',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'pcb-write',
    version: '2.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: pcbComponentTransformInputSchema,
    outputSchema: pcbComponentTransformOutputSchema,
    handler: async (ctx: ToolContext, params: unknown) => {
      const parsed = pcbComponentTransformInputSchema.parse(withoutTargetControls(params));
      return handlePcbComponentTransform(ctx, parsed);
    },
  });
}

export { registerPcbWriteTools };
