import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  checkLayerModify,
  checkLock,
  deepEqual,
  findLayer,
  isLayerGone,
  modifyProperties,
  normalizeLayerRows,
  normalizeNetColor,
  normalizeStacking,
  preflightLayerModify,
  preflightLock,
  preflightRemoveCustom,
  sameNetColor,
  sameStackLayers,
  stackingNames,
  validateLayerModify,
  type LayerModifyRequest,
  type LayerRow,
  type NetColor,
  type StackingConfiguration,
} from '../pcb-layout/layer-stackup-plan.js';
import {
  pinnedNativeOptions,
  withPinnedTarget,
  type PinnedTargetDocument,
} from './native-call-target.js';
import {
  applyGate,
  confirmField,
  describeError,
  invalidResult,
  modeField,
  nativeOpOutputSchema,
  pinnedCall,
  runNativeOp,
  type NativeOp,
  type NativeOpOutput,
} from './native-op-runner.js';
import { currentPcbProjectId } from './L1_pcb_primitives.js';
import { isBridgeTimeout } from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';

// ── shared readers ──────────────────────────────────────────────────────────

async function readLayerRows(ctx: ToolContext, pin: PinnedTargetDocument): Promise<LayerRow[]> {
  const rows = normalizeLayerRows(await pinnedCall(ctx, pin, 'PCB_Layer.getAllLayers'));
  if (!rows) throw invalidResult('PCB_Layer.getAllLayers');
  return rows;
}

const layerId = z.number().int().min(1).max(101);

// ── easyeda_pcb_manage_layer ────────────────────────────────────────────────

const netColorSchema = z
  .object({
    r: z.number().int().min(0).max(255),
    g: z.number().int().min(0).max(255),
    b: z.number().int().min(0).max(255),
    alpha: z.number().min(0).max(1),
  })
  .nullable();

const manageLayerInput = z.object({
  mode: modeField,
  action: z.enum(['lock', 'unlock', 'modify', 'remove_custom', 'set_net_color']),
  layers: z
    .array(layerId)
    .min(1)
    .max(64)
    .optional()
    .describe('lock/unlock: EPCB_LayerId values to change.'),
  layer: layerId.optional().describe('modify/remove_custom: one EPCB_LayerId (custom 71-100).'),
  name: z.string().trim().min(1).max(64).optional().describe('modify: inner or custom layers.'),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional()
    .describe('modify: RGB hex like #FF6600.'),
  transparency: z.number().int().min(0).max(100).optional().describe('modify: percent 0-100.'),
  type: z.enum(['SIGNAL', 'PLANE']).optional().describe('modify: inner layers only.'),
  net: z.string().trim().min(1).max(256).optional().describe('set_net_color: net name.'),
  netColor: netColorSchema
    .optional()
    .describe('set_net_color: RGBA color, or null to clear the net color.'),
  acknowledgeLayerLoss: z
    .literal(true)
    .optional()
    .describe('remove_custom apply: primitives on the removed layer may be lost.'),
  confirmWrite: confirmField,
});
type ManageLayerInput = z.infer<typeof manageLayerInput>;

function requireField(present: boolean, message: string): string[] {
  return present ? [] : [message];
}

function lockOp(input: ManageLayerInput, lock: boolean): NativeOp<LayerRow[]> {
  const layers = input.layers ?? [];
  return {
    action: input.action,
    mode: input.mode,
    staticProblems: [
      ...requireField(layers.length > 0, 'LAYERS_REQUIRED: lock/unlock needs layers.'),
      ...applyGate(input.mode, input.confirmWrite),
    ],
    readState: readLayerRows,
    timeoutReadState: readLayerRows,
    preflight: (rows) => preflightLock(rows, layers, lock),
    write: {
      path: lock ? 'PCB_Layer.lockLayer' : 'PCB_Layer.unlockLayer',
      args: [layers],
      accept: (r) => r === true,
    },
    check: (_b, after) => checkLock(after, layers, lock),
    unchanged: (before, after) =>
      layers.every((id) => findLayer(before, id)?.locked === findLayer(after, id)?.locked),
    summarize: (rows) => rows.filter((r) => layers.includes(r.id)),
  };
}

function modifyRequest(input: ManageLayerInput): LayerModifyRequest {
  return {
    layer: input.layer ?? 0,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.transparency !== undefined ? { transparency: input.transparency } : {}),
    ...(input.type !== undefined ? { type: input.type } : {}),
  };
}

function modifyOp(input: ManageLayerInput): NativeOp<LayerRow[]> {
  const req = modifyRequest(input);
  return {
    action: input.action,
    mode: input.mode,
    staticProblems: [
      ...requireField(input.layer !== undefined, 'LAYER_REQUIRED: modify needs layer.'),
      ...(input.layer !== undefined ? validateLayerModify(req) : []),
      ...applyGate(input.mode, input.confirmWrite),
    ],
    readState: readLayerRows,
    timeoutReadState: readLayerRows,
    preflight: (rows) => preflightLayerModify(rows, req),
    write: {
      path: 'PCB_Layer.modifyLayer',
      args: [req.layer, modifyProperties(req)],
      // Typed boolean; the doc text says the modified item. false/undefined never count.
      accept: (r) => r !== false && r !== null && r !== undefined,
    },
    check: (_b, after) => checkLayerModify(after, req),
    unchanged: (before, after) =>
      deepEqual(findLayer(before, req.layer), findLayer(after, req.layer)),
    summarize: (rows) => findLayer(rows, req.layer) ?? null,
  };
}

// remove_custom: count what can be counted on the layer before removing it.

const LAYER_FIRST_KINDS = {
  fill: 'PCB_PrimitiveFill',
  region: 'PCB_PrimitiveRegion',
  string: 'PCB_PrimitiveString',
  image: 'PCB_PrimitiveImage',
  dimension: 'PCB_PrimitiveDimension',
  object: 'PCB_PrimitiveObject',
} as const;
/** Net-first getAllPrimitiveId signatures: an omitted net would be sent as JSON null. */
const UNCOUNTED_KINDS = ['arc', 'polyline'];
const TRACK_PAGE = 1_000;
const MAX_TRACK_ROWS = 50_000;

interface LayerInventory {
  counts: Record<string, number>;
  unreadable: string[];
  uncounted: string[];
  /** Set on the read-back state: the primitive inventory is counted pre-write only. */
  notReRead?: string;
}

const INVENTORY_NOT_REREAD: LayerInventory = {
  counts: {},
  unreadable: [],
  uncounted: [],
  notReRead:
    'Primitive counts are taken before the write only; the read-back is one PCB_Layer.getAllLayers call.',
};

interface RemoveState {
  rows: LayerRow[];
  inventory: LayerInventory;
}

function trackPage(value: unknown): { total: number; items: unknown[] } {
  const page = value as { total?: unknown; items?: unknown } | null;
  if (typeof page?.total !== 'number' || !Array.isArray(page.items)) {
    throw invalidResult('pcb.listTracks');
  }
  return { total: page.total, items: page.items };
}

async function countLinesOnLayer(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  layer: number,
): Promise<number> {
  const projectId = await currentPcbProjectId(ctx, pinnedNativeOptions(pin));
  let seen = 0;
  let count = 0;
  let total = Infinity;
  while (seen < total) {
    const params = withPinnedTarget({ projectId, limit: TRACK_PAGE, offset: seen }, pin);
    const page = trackPage(await ctx.bridge.call('pcb.listTracks', params));
    total = page.total;
    if (total > MAX_TRACK_ROWS || (page.items.length === 0 && seen < total)) {
      throw invalidResult('pcb.listTracks (too many rows or short page)');
    }
    count += page.items.filter((i) => (i as { layer?: unknown } | null)?.layer === layer).length;
    seen += page.items.length;
  }
  return count;
}

async function countIds(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  className: string,
  layer: number,
): Promise<number> {
  const ids = await pinnedCall(ctx, pin, `${className}.getAllPrimitiveId`, [layer]);
  if (!Array.isArray(ids)) throw invalidResult(`${className}.getAllPrimitiveId`);
  return ids.length;
}

async function readLayerInventory(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  layer: number,
): Promise<LayerInventory> {
  const inventory: LayerInventory = { counts: {}, unreadable: [], uncounted: UNCOUNTED_KINDS };
  const readers: Array<[string, () => Promise<number>]> = [
    ['line', () => countLinesOnLayer(ctx, pin, layer)],
    ...Object.entries(LAYER_FIRST_KINDS).map(([kind, cls]): [string, () => Promise<number>] => [
      kind,
      () => countIds(ctx, pin, cls, layer),
    ]),
  ];
  for (const [kind, read] of readers) {
    try {
      inventory.counts[kind] = await read();
    } catch (error) {
      // A timeout refuses the whole pre-write read: no further native calls.
      if (isBridgeTimeout(error)) throw error;
      inventory.unreadable.push(`${kind}: ${describeError(error, kind)}`);
    }
  }
  return inventory;
}

function removeCustomOp(input: ManageLayerInput): NativeOp<RemoveState> {
  const layer = input.layer ?? 0;
  let preWriteRead = false;
  const ack =
    input.mode === 'apply' && input.acknowledgeLayerLoss !== true
      ? ['ACKNOWLEDGEMENT_REQUIRED: remove_custom apply needs acknowledgeLayerLoss=true.']
      : [];
  return {
    action: input.action,
    mode: input.mode,
    staticProblems: [
      ...requireField(input.layer !== undefined, 'LAYER_REQUIRED: remove_custom needs layer.'),
      ...ack,
      ...applyGate(input.mode, input.confirmWrite),
    ],
    // runNativeOp calls readState once before the write and once as the read-back. The
    // read-back must be a single inventory read: only the layer list (timeoutReadState too).
    readState: async (ctx, pin) => {
      const rows = await readLayerRows(ctx, pin);
      if (preWriteRead) return { rows, inventory: INVENTORY_NOT_REREAD };
      preWriteRead = true;
      const present = findLayer(rows, layer) !== undefined;
      const empty = { counts: {}, unreadable: [], uncounted: [] };
      return { rows, inventory: present ? await readLayerInventory(ctx, pin, layer) : empty };
    },
    timeoutReadState: async (ctx, pin) => ({
      rows: await readLayerRows(ctx, pin),
      inventory: INVENTORY_NOT_REREAD,
    }),
    preflight: (s) => preflightRemoveCustom(s.rows, layer),
    write: { path: 'PCB_Layer.removeLayer', args: [layer], accept: (r) => r === true },
    check: (_b, after) => (isLayerGone(after.rows, layer) ? [] : [`layer ${layer} still present.`]),
    unchanged: (before, after) =>
      deepEqual(findLayer(before.rows, layer), findLayer(after.rows, layer)),
    summarize: (s) => ({
      layer: findLayer(s.rows, layer) ?? null,
      primitivesOnLayer: s.inventory,
    }),
  };
}

interface NetColorState {
  nets: string[];
  color: NetColor | null | undefined;
}

async function readNetNames(ctx: ToolContext, pin: PinnedTargetDocument): Promise<string[]> {
  const raw = await pinnedCall(ctx, pin, 'PCB_Net.getAllNetsName');
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string')) {
    throw invalidResult('PCB_Net.getAllNetsName');
  }
  return raw as string[];
}

function netColorOp(input: ManageLayerInput): NativeOp<NetColorState> {
  const net = input.net ?? '';
  const color = input.netColor ?? null;
  return {
    action: input.action,
    mode: input.mode,
    staticProblems: [
      ...requireField(input.net !== undefined, 'NET_REQUIRED: set_net_color needs net.'),
      ...requireField(input.netColor !== undefined, 'COLOR_REQUIRED: give netColor or null.'),
      ...applyGate(input.mode, input.confirmWrite),
    ],
    // Two native calls: no timeoutReadState, so a timed-out write is not read back.
    readState: async (ctx, pin) => {
      const nets = await readNetNames(ctx, pin);
      if (!nets.includes(net)) return { nets, color: undefined };
      return {
        nets,
        color: normalizeNetColor(await pinnedCall(ctx, pin, 'PCB_Net.getNetColor', [net])),
      };
    },
    preflight: (s) => {
      if (!s.nets.includes(net)) return [`NET_NOT_FOUND: ${net} is not a net on this PCB.`];
      return sameNetColor(s.color, color) ? ['NO_CHANGE: the net already has this color.'] : [];
    },
    write: { path: 'PCB_Net.setNetColor', args: [net, color], accept: (r) => r === true },
    check: (_b, after) =>
      sameNetColor(after.color, color) ? [] : [`net color is ${JSON.stringify(after.color)}.`],
    unchanged: (before, after) =>
      before.color !== undefined && sameNetColor(after.color, before.color ?? null),
    summarize: (s) => ({ net, color: s.color ?? null, netFound: s.nets.includes(net) }),
  };
}

const MANAGE_LAYER_OPS: Record<
  ManageLayerInput['action'],
  (input: ManageLayerInput) => NativeOp<unknown>
> = {
  lock: (input) => lockOp(input, true) as NativeOp<unknown>,
  unlock: (input) => lockOp(input, false) as NativeOp<unknown>,
  modify: (input) => modifyOp(input) as NativeOp<unknown>,
  remove_custom: (input) => removeCustomOp(input) as NativeOp<unknown>,
  set_net_color: (input) => netColorOp(input) as NativeOp<unknown>,
};

// ── easyeda_pcb_stackup_edit ────────────────────────────────────────────────

const stackingSchema = z.object({
  name: z.string().trim().min(1).max(128),
  list: z.array(z.record(z.string(), z.unknown())).min(1).max(256),
  layerCount: z.number().int().min(1).max(256),
});

const physicalPropsSchema = z.object({
  numberOfLayers: z
    .number()
    .int()
    .min(2)
    .max(32)
    .refine((n) => n % 2 === 0, 'numberOfLayers must be even'),
  substrateMaterial: z.enum(['Common', 'FPC Flexible']),
});

const stackupInput = z.object({
  mode: modeField,
  action: z.enum(['overwrite_current', 'save', 'rename', 'delete', 'set_default']),
  configuration: stackingSchema
    .optional()
    .describe(
      'overwrite_current/save: a physical stacking configuration (name, list, layerCount).',
    ),
  configurationName: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('save: name to store under; rename/delete/set_default: existing configuration.'),
  newName: z.string().trim().min(1).max(128).optional().describe('rename: new name.'),
  physicalProps: physicalPropsSchema
    .optional()
    .describe('Substrate the configuration belongs to; native default is the current PCB.'),
  allowOverwrite: z
    .boolean()
    .default(false)
    .describe('save: replace a same-name configuration (needs physicalProps).'),
  confirmWrite: confirmField,
});
type StackupInput = z.infer<typeof stackupInput>;

interface StackupState {
  /** Backup of the current PCB configuration, always captured before a write. */
  current: StackingConfiguration;
  names: string[];
  named?: StackingConfiguration | null;
  defaultName?: string | null;
}

function propsArg(input: StackupInput): unknown[] {
  return input.physicalProps !== undefined ? [input.physicalProps] : [];
}

/** Stackup layer rows can nest material records; read deeper than the default depth 5 so
 * the backup and deep compare are not truncated to "[MaxDepth]". */
const STACK_READ = { maxDepth: 10 } as const;

async function readCurrentStacking(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
): Promise<StackingConfiguration> {
  const path = 'PCB_Layer.getCurrentPhysicalStackingConfiguration';
  const current = normalizeStacking(await pinnedCall(ctx, pin, path, [], STACK_READ));
  if (!current) throw invalidResult(path);
  return current;
}

async function readStackupState(
  ctx: ToolContext,
  pin: PinnedTargetDocument,
  input: StackupInput,
): Promise<StackupState> {
  const current = await readCurrentStacking(ctx, pin);
  const allPath = 'PCB_Layer.getAllPhysicalStackingConfigurations';
  const names = stackingNames(await pinnedCall(ctx, pin, allPath, propsArg(input), STACK_READ));
  if (!names) throw invalidResult(allPath);
  const state: StackupState = { current, names };
  const name = input.configurationName;
  if (name !== undefined && names.includes(name)) {
    const path = 'PCB_Layer.getPhysicalStackingConfiguration';
    state.named =
      normalizeStacking(await pinnedCall(ctx, pin, path, [name, ...propsArg(input)], STACK_READ)) ??
      null;
  } else {
    state.named = null;
  }
  if (input.action === 'set_default') {
    const raw = await pinnedCall(
      ctx,
      pin,
      'PCB_Layer.getDefaultPhysicalStackingConfigurationName',
      propsArg(input),
    );
    state.defaultName = typeof raw === 'string' ? raw : null;
  }
  return state;
}

interface StackupPlan {
  staticProblems: string[];
  path: string;
  args: unknown[];
  preflight: (s: StackupState) => string[];
  check: (before: StackupState, after: StackupState) => string[];
  unchanged: (before: StackupState, after: StackupState) => boolean;
}

function exists(s: StackupState, name: string): string[] {
  return s.names.includes(name) ? [] : [`CONFIGURATION_NOT_FOUND: ${name}.`];
}

function overwritePlan(input: StackupInput): StackupPlan {
  const config = input.configuration;
  return {
    staticProblems: requireField(
      config !== undefined,
      'CONFIGURATION_REQUIRED: overwrite_current needs configuration.',
    ),
    path: 'PCB_Layer.overwriteCurrentPhysicalStackingConfiguration',
    args: [config],
    preflight: (s) => {
      if (!config) return [];
      const problems =
        config.layerCount !== s.current.layerCount
          ? [
              `LAYER_COUNT_MISMATCH: current stackup has ${s.current.layerCount} layers, configuration has ${config.layerCount}; native rejects a configuration that does not fit the PCB.`,
            ]
          : [];
      return sameStackLayers(s.current, config) ? ['NO_CHANGE: identical stackup.'] : problems;
    },
    check: (_b, after) =>
      config && sameStackLayers(after.current, config)
        ? []
        : ['current stackup does not equal the requested configuration.'],
    unchanged: (before, after) => deepEqual(before.current, after.current),
  };
}

function savePlan(input: StackupInput): StackupPlan {
  const config = input.configuration;
  const name = input.configurationName ?? '';
  const overwriteArgs = input.allowOverwrite ? [input.physicalProps, true] : propsArg(input);
  return {
    staticProblems: [
      ...requireField(config !== undefined, 'CONFIGURATION_REQUIRED: save needs configuration.'),
      ...requireField(name !== '', 'NAME_REQUIRED: save needs configurationName.'),
      ...requireField(
        !input.allowOverwrite || input.physicalProps !== undefined,
        'PHYSICAL_PROPS_REQUIRED: allowOverwrite needs physicalProps (an omitted middle argument would reach native as null).',
      ),
    ],
    path: 'PCB_Layer.savePhysicalStackingConfiguration',
    args: [config, name, ...overwriteArgs],
    preflight: (s) =>
      s.names.includes(name) && !input.allowOverwrite
        ? [`NAME_TAKEN: ${name} exists; set allowOverwrite to replace it.`]
        : [],
    check: (_b, after) =>
      config && after.names.includes(name) && sameStackLayers(after.named ?? undefined, config)
        ? []
        : [`saved configuration ${name} does not match the request.`],
    unchanged: (before, after) =>
      deepEqual(before.names, after.names) && deepEqual(before.named, after.named),
  };
}

function renamePlan(input: StackupInput): StackupPlan {
  const from = input.configurationName ?? '';
  const to = input.newName ?? '';
  return {
    staticProblems: [
      ...requireField(from !== '', 'NAME_REQUIRED: rename needs configurationName.'),
      ...requireField(to !== '', 'NEW_NAME_REQUIRED: rename needs newName.'),
    ],
    path: 'PCB_Layer.renamePhysicalStackingConfiguration',
    args: [from, to, ...propsArg(input)],
    preflight: (s) => [
      ...exists(s, from),
      ...(s.names.includes(to) ? [`NAME_TAKEN: ${to} already exists.`] : []),
    ],
    check: (_b, after) =>
      after.names.includes(to) && !after.names.includes(from) ? [] : ['names did not change.'],
    unchanged: (before, after) => deepEqual(before.names, after.names),
  };
}

function deletePlan(input: StackupInput): StackupPlan {
  const name = input.configurationName ?? '';
  return {
    staticProblems: requireField(name !== '', 'NAME_REQUIRED: delete needs configurationName.'),
    path: 'PCB_Layer.deletePhysicalStackingConfiguration',
    args: [name, ...propsArg(input)],
    preflight: (s) => exists(s, name),
    check: (_b, after) => (after.names.includes(name) ? [`${name} is still listed.`] : []),
    unchanged: (before, after) => deepEqual(before.names, after.names),
  };
}

function setDefaultPlan(input: StackupInput): StackupPlan {
  const name = input.configurationName ?? '';
  return {
    staticProblems: requireField(
      name !== '',
      'NAME_REQUIRED: set_default needs configurationName.',
    ),
    path: 'PCB_Layer.setAsDefaultPhysicalStackingConfiguration',
    args: [name, ...propsArg(input)],
    preflight: (s) => [
      ...exists(s, name),
      ...(s.defaultName === name ? ['NO_CHANGE: already the default.'] : []),
    ],
    check: (_b, after) =>
      after.defaultName === name ? [] : [`default is ${String(after.defaultName)}.`],
    unchanged: (before, after) => before.defaultName === after.defaultName,
  };
}

const STACKUP_PLANS: Record<StackupInput['action'], (input: StackupInput) => StackupPlan> = {
  overwrite_current: overwritePlan,
  save: savePlan,
  rename: renamePlan,
  delete: deletePlan,
  set_default: setDefaultPlan,
};

function stackupOp(input: StackupInput): NativeOp<StackupState> {
  const plan = STACKUP_PLANS[input.action](input);
  const overwrite = input.action === 'overwrite_current';
  return {
    action: input.action,
    mode: input.mode,
    staticProblems: [...plan.staticProblems, ...applyGate(input.mode, input.confirmWrite)],
    // Two to four native calls: no timeoutReadState, so a timed-out write is not read back.
    readState: (ctx, pin) => readStackupState(ctx, pin, input),
    preflight: plan.preflight,
    write: { path: plan.path, args: plan.args, accept: (r) => r === true },
    check: plan.check,
    unchanged: plan.unchanged,
    summarize: (s) => ({
      currentBackup: s.current,
      names: s.names,
      ...(s.named ? { named: s.named } : {}),
      ...(s.defaultName !== undefined ? { defaultName: s.defaultName } : {}),
    }),
    warnings: (before, after) =>
      !overwrite && !deepEqual(before.current, after.current)
        ? ['CURRENT_STACKUP_CHANGED: the current PCB stackup differs from the backup.']
        : [],
  };
}

// ── registration ────────────────────────────────────────────────────────────

type LayerRegistry = Pick<ToolRegistry, 'register'>;

interface LayerToolMeta {
  name: string;
  title: string;
  description: string;
}

function registerLayerTool<I extends z.ZodObject>(
  registry: LayerRegistry,
  meta: LayerToolMeta,
  inputSchema: I,
  run: (ctx: ToolContext, input: z.infer<I>, raw: unknown) => Promise<NativeOpOutput>,
): void {
  const definition: ToolDefinition<I, typeof nativeOpOutputSchema> = {
    ...meta,
    profile: 'full',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'high',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'pcb-write',
    version: '1.0.0',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema,
    outputSchema: nativeOpOutputSchema,
    handler: async (ctx, input) => run(ctx, inputSchema.parse(input) as z.infer<I>, input),
  };
  registry.register(definition);
}

/** PCB layer management and stackup edit tools. */
export function registerPcbLayerTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registerLayerTool(
    registry,
    {
      name: 'easyeda_pcb_manage_layer',
      title: 'Manage PCB layers and net colors',
      description:
        'Preview or apply lock, unlock, modify (name, color, transparency, inner type), ' +
        'remove_custom (counts primitives on the layer first) or set_net_color on the pinned ' +
        'PCB. Apply needs confirmWrite and reads layers or the net color back.',
    },
    manageLayerInput,
    (ctx, input, raw) => runNativeOp(ctx, raw, 'pcb', MANAGE_LAYER_OPS[input.action](input)),
  );
  registerLayerTool(
    registry,
    {
      name: 'easyeda_pcb_stackup_edit',
      title: 'Edit PCB physical stackup configurations',
      description:
        'Preview or apply overwrite_current, save, rename, delete or set_default on physical ' +
        'stacking configurations. The current stackup is backed up first and compared after ' +
        'apply; apply needs confirmWrite. Overwrite and delete can lose stackup data.',
    },
    stackupInput,
    (ctx, input, raw) => runNativeOp(ctx, raw, 'pcb', stackupOp(input)),
  );
}
