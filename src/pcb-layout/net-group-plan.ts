/**
 * Pure planning, preflight and read-back checks for PCB setup operations: net classes,
 * equal-length groups, differential pairs, copper/custom layers and fanout options.
 *
 * Nothing here performs I/O. It maps a typed request to the ordered native `Class.method`
 * calls (EasyEDA Pro API, pro-api-types 0.4.33), validates the request against a state
 * snapshot, and compares before/after snapshots. The tool layer executes the plan.
 */

export interface NativeStepPlan {
  path: string;
  args: unknown[];
}

export interface GroupColor {
  r: number;
  g: number;
  b: number;
  alpha: number;
}

// ── net classes and equal-length groups ─────────────────────────────────────

export type NetGroupKind = 'net_class' | 'equal_length_group';
export type NetGroupAction = 'create' | 'delete' | 'rename' | 'add_nets' | 'remove_nets';

export interface NetGroupRequest {
  kind: NetGroupKind;
  action: NetGroupAction;
  name: string;
  newName?: string | undefined;
  nets?: readonly string[] | undefined;
  color?: GroupColor | null | undefined;
}

export interface NetGroupItem {
  name: string;
  nets: string[];
}

interface NetGroupPaths {
  create: string;
  delete: string;
  rename: string;
  addNet: string;
  removeNet: string;
  list: string;
}

export const NET_GROUP_PATHS: Record<NetGroupKind, NetGroupPaths> = {
  net_class: {
    create: 'PCB_Drc.createNetClass',
    delete: 'PCB_Drc.deleteNetClass',
    rename: 'PCB_Drc.modifyNetClassName',
    addNet: 'PCB_Drc.addNetToNetClass',
    removeNet: 'PCB_Drc.removeNetFromNetClass',
    list: 'PCB_Drc.getAllNetClasses',
  },
  equal_length_group: {
    create: 'PCB_Drc.createEqualLengthNetGroup',
    delete: 'PCB_Drc.deleteEqualLengthNetGroup',
    rename: 'PCB_Drc.modifyEqualLengthNetGroupName',
    addNet: 'PCB_Drc.addNetToEqualLengthNetGroup',
    removeNet: 'PCB_Drc.removeNetFromEqualLengthNetGroup',
    list: 'PCB_Drc.getAllEqualLengthNetGroups',
  },
};

const NET_GROUP_STEP_BUILDERS: Record<
  NetGroupAction,
  (req: NetGroupRequest, paths: NetGroupPaths) => NativeStepPlan[]
> = {
  create: (req, p) => [
    { path: p.create, args: [req.name, [...(req.nets ?? [])], req.color ?? null] },
  ],
  delete: (req, p) => [{ path: p.delete, args: [req.name] }],
  rename: (req, p) => [{ path: p.rename, args: [req.name, req.newName] }],
  add_nets: (req, p) => [{ path: p.addNet, args: [req.name, [...(req.nets ?? [])]] }],
  remove_nets: (req, p) => [{ path: p.removeNet, args: [req.name, [...(req.nets ?? [])]] }],
};

/** Ordered native calls for one net-class / equal-length-group action. */
export function planNetGroupSteps(req: NetGroupRequest): NativeStepPlan[] {
  return NET_GROUP_STEP_BUILDERS[req.action](req, NET_GROUP_PATHS[req.kind]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
}

/**
 * An inventory keyed by name is evidence only when every name is non-blank and unique: a
 * repeated or blank name makes "find by name" ambiguous, so the list is unreadable.
 */
function uniqueNames<T extends { name: string }>(items: T[]): T[] | undefined {
  const names = items.map((item) => item.name);
  if (names.some((name) => name.trim() === '')) return undefined;
  return new Set(names).size === names.length ? items : undefined;
}

/** Normalise `getAllNetClasses` / `getAllEqualLengthNetGroups` output; undefined if malformed. */
export function normalizeNetGroups(raw: unknown): NetGroupItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: NetGroupItem[] = [];
  for (const entry of raw) {
    const nets = isRecord(entry) ? stringList(entry.nets) : undefined;
    if (!isRecord(entry) || typeof entry.name !== 'string' || nets === undefined) return undefined;
    items.push({ name: entry.name, nets });
  }
  return uniqueNames(items);
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) dup.add(value);
    seen.add(value);
  }
  return [...dup];
}

function unknownNets(nets: readonly string[], known: ReadonlySet<string>): string[] {
  return nets.filter((net) => !known.has(net));
}

function netListProblems(nets: readonly string[], known: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const unknown = unknownNets(nets, known);
  if (unknown.length > 0)
    problems.push(`UNKNOWN_NET: not found on this PCB: ${unknown.join(', ')}`);
  const dup = duplicates(nets);
  if (dup.length > 0) problems.push(`DUPLICATE_NET: listed more than once: ${dup.join(', ')}`);
  return problems;
}

interface GroupPreflightCtx {
  req: NetGroupRequest;
  existing: readonly NetGroupItem[];
  known: ReadonlySet<string>;
  current: NetGroupItem | undefined;
}

const RESERVED_NET_CLASS = 'default';

function isReserved(req: NetGroupRequest, name: string): boolean {
  return req.kind === 'net_class' && name.trim().toLowerCase() === RESERVED_NET_CLASS;
}

function createProblems(c: GroupPreflightCtx): string[] {
  const problems = netListProblems(c.req.nets ?? [], c.known);
  if (c.current) problems.push(`GROUP_EXISTS: "${c.req.name}" already exists.`);
  if (isReserved(c.req, c.req.name)) problems.push('RESERVED_NAME: "default" is built in.');
  return problems;
}

function deleteProblems(c: GroupPreflightCtx): string[] {
  return isReserved(c.req, c.req.name)
    ? ['RESERVED_NAME: the built-in default net class cannot be deleted.']
    : [];
}

function renameProblems(c: GroupPreflightCtx): string[] {
  const problems: string[] = [];
  const target = c.req.newName?.trim();
  if (!target) return ['MISSING_FIELD: newName is required for rename.'];
  if (target === c.req.name) problems.push('NO_CHANGE: newName equals the current name.');
  if (c.existing.some((g) => g.name === target)) {
    problems.push(`GROUP_EXISTS: "${target}" already exists.`);
  }
  if (isReserved(c.req, c.req.name) || isReserved(c.req, target)) {
    problems.push('RESERVED_NAME: "default" is built in.');
  }
  return problems;
}

function addNetsProblems(c: GroupPreflightCtx): string[] {
  const nets = c.req.nets ?? [];
  const problems = nets.length === 0 ? ['MISSING_FIELD: nets is required.'] : [];
  problems.push(...netListProblems(nets, c.known));
  const members = new Set(c.current?.nets ?? []);
  const already = nets.filter((n) => members.has(n));
  if (already.length > 0) problems.push(`ALREADY_MEMBER: ${already.join(', ')}`);
  return problems;
}

function removeNetsProblems(c: GroupPreflightCtx): string[] {
  const nets = c.req.nets ?? [];
  const problems = nets.length === 0 ? ['MISSING_FIELD: nets is required.'] : [];
  const dup = duplicates(nets);
  if (dup.length > 0) problems.push(`DUPLICATE_NET: listed more than once: ${dup.join(', ')}`);
  const members = new Set(c.current?.nets ?? []);
  const absent = nets.filter((n) => !members.has(n));
  if (absent.length > 0) problems.push(`NOT_A_MEMBER: ${absent.join(', ')}`);
  return problems;
}

const NET_GROUP_PREFLIGHT: Record<NetGroupAction, (c: GroupPreflightCtx) => string[]> = {
  create: createProblems,
  delete: deleteProblems,
  rename: renameProblems,
  add_nets: addNetsProblems,
  remove_nets: removeNetsProblems,
};

/** Deterministic problems that make a net-group request unsafe; empty means it may proceed. */
export function preflightNetGroup(
  req: NetGroupRequest,
  existing: readonly NetGroupItem[],
  knownNets: readonly string[],
): string[] {
  const current = existing.find((g) => g.name === req.name);
  if (req.action !== 'create' && !current) {
    return [`GROUP_NOT_FOUND: "${req.name}" does not exist.`];
  }
  return NET_GROUP_PREFLIGHT[req.action]({
    req,
    existing,
    known: new Set(knownNets),
    current,
  });
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
}

function findGroup(items: readonly NetGroupItem[], name: string): NetGroupItem | undefined {
  return items.find((g) => g.name === name);
}

interface GroupCheckCtx {
  req: NetGroupRequest;
  before: readonly NetGroupItem[];
  after: readonly NetGroupItem[];
}

function checkCreate({ req, after }: GroupCheckCtx): string[] {
  const group = findGroup(after, req.name);
  if (!group) return [`"${req.name}" is not present after create.`];
  return sameSet(group.nets, req.nets ?? [])
    ? []
    : [
        `"${req.name}" members are [${group.nets.join(', ')}], expected [${(req.nets ?? []).join(', ')}].`,
      ];
}

function checkDelete({ req, after }: GroupCheckCtx): string[] {
  return findGroup(after, req.name) ? [`"${req.name}" is still present after delete.`] : [];
}

function checkRename({ req, before, after }: GroupCheckCtx): string[] {
  const problems: string[] = [];
  const renamed = findGroup(after, req.newName ?? '');
  if (!renamed) problems.push(`"${req.newName}" is not present after rename.`);
  if (findGroup(after, req.name)) problems.push(`"${req.name}" is still present after rename.`);
  const original = findGroup(before, req.name);
  if (renamed && original && !sameSet(renamed.nets, original.nets)) {
    problems.push('Member nets changed during rename.');
  }
  return problems;
}

function checkAddNets({ req, before, after }: GroupCheckCtx): string[] {
  const group = findGroup(after, req.name);
  if (!group) return [`"${req.name}" is missing after add_nets.`];
  const expected = [...(findGroup(before, req.name)?.nets ?? []), ...(req.nets ?? [])];
  return sameSet(group.nets, expected)
    ? []
    : [`"${req.name}" members are [${group.nets.join(', ')}], expected [${expected.join(', ')}].`];
}

function checkRemoveNets({ req, before, after }: GroupCheckCtx): string[] {
  const group = findGroup(after, req.name);
  if (!group) return [`"${req.name}" is missing after remove_nets.`];
  const removed = new Set(req.nets ?? []);
  const expected = (findGroup(before, req.name)?.nets ?? []).filter((n) => !removed.has(n));
  return sameSet(group.nets, expected)
    ? []
    : [`"${req.name}" members are [${group.nets.join(', ')}], expected [${expected.join(', ')}].`];
}

const NET_GROUP_CHECKS: Record<NetGroupAction, (c: GroupCheckCtx) => string[]> = {
  create: checkCreate,
  delete: checkDelete,
  rename: checkRename,
  add_nets: checkAddNets,
  remove_nets: checkRemoveNets,
};

/** Read-back mismatches between the requested change and the after-state (empty = verified). */
export function checkNetGroupReadBack(
  req: NetGroupRequest,
  before: readonly NetGroupItem[],
  after: readonly NetGroupItem[],
): string[] {
  return NET_GROUP_CHECKS[req.action]({ req, before, after });
}

// ── differential pairs ──────────────────────────────────────────────────────

export type DiffPairAction = 'create' | 'delete' | 'rename' | 'set_nets';

export interface DiffPairRequest {
  action: DiffPairAction;
  name: string;
  newName?: string | undefined;
  positiveNet?: string | undefined;
  negativeNet?: string | undefined;
}

export interface DiffPairItem {
  name: string;
  positiveNet: string;
  negativeNet: string;
}

function setNetsSteps(req: DiffPairRequest): NativeStepPlan[] {
  const steps: NativeStepPlan[] = [];
  if (req.positiveNet !== undefined) {
    steps.push({
      path: 'PCB_Drc.modifyDifferentialPairPositiveNet',
      args: [req.name, req.positiveNet],
    });
  }
  if (req.negativeNet !== undefined) {
    steps.push({
      path: 'PCB_Drc.modifyDifferentialPairNegativeNet',
      args: [req.name, req.negativeNet],
    });
  }
  return steps;
}

const DIFF_PAIR_STEP_BUILDERS: Record<DiffPairAction, (req: DiffPairRequest) => NativeStepPlan[]> =
  {
    create: (req) => [
      {
        path: 'PCB_Drc.createDifferentialPair',
        args: [req.name, req.positiveNet, req.negativeNet],
      },
    ],
    delete: (req) => [{ path: 'PCB_Drc.deleteDifferentialPair', args: [req.name] }],
    rename: (req) => [
      { path: 'PCB_Drc.modifyDifferentialPairName', args: [req.name, req.newName] },
    ],
    set_nets: setNetsSteps,
  };

export function planDiffPairSteps(req: DiffPairRequest): NativeStepPlan[] {
  return DIFF_PAIR_STEP_BUILDERS[req.action](req);
}

/** `getAllDifferentialPairs` may return an array or a record (v3.4+); undefined if malformed. */
export function normalizeDiffPairs(raw: unknown): DiffPairItem[] | undefined {
  let entries: Array<[string | undefined, unknown]>;
  if (Array.isArray(raw)) entries = raw.map((v) => [undefined, v]);
  else if (isRecord(raw)) entries = Object.entries(raw);
  else return undefined;
  const items: DiffPairItem[] = [];
  for (const [key, entry] of entries) {
    if (!isRecord(entry)) return undefined;
    const name = typeof entry.name === 'string' ? entry.name : key;
    if (
      name === undefined ||
      typeof entry.positiveNet !== 'string' ||
      typeof entry.negativeNet !== 'string'
    ) {
      return undefined;
    }
    items.push({ name, positiveNet: entry.positiveNet, negativeNet: entry.negativeNet });
  }
  return uniqueNames(items);
}

function pairNetProblems(
  positive: string | undefined,
  negative: string | undefined,
  known: ReadonlySet<string>,
): string[] {
  if (positive === undefined || negative === undefined) {
    return ['MISSING_FIELD: positiveNet and negativeNet are required.'];
  }
  const problems = netListProblems([positive, negative], known).filter(
    (p) => !p.startsWith('DUPLICATE_NET'),
  );
  if (positive === negative) problems.push('SAME_NET: positiveNet and negativeNet must differ.');
  return problems;
}

function pairNetsInUse(
  nets: readonly string[],
  pairs: readonly DiffPairItem[],
  ignoreName?: string,
): string[] {
  const used = new Set(
    pairs.filter((p) => p.name !== ignoreName).flatMap((p) => [p.positiveNet, p.negativeNet]),
  );
  return nets.filter((n) => used.has(n));
}

function createPairProblems(
  req: DiffPairRequest,
  existing: readonly DiffPairItem[],
  known: ReadonlySet<string>,
): string[] {
  const problems = pairNetProblems(req.positiveNet, req.negativeNet, known);
  if (existing.some((p) => p.name === req.name)) {
    problems.push(`PAIR_EXISTS: "${req.name}" already exists.`);
  }
  const nets = [req.positiveNet, req.negativeNet].filter((n): n is string => n !== undefined);
  const busy = pairNetsInUse(nets, existing);
  if (busy.length > 0) problems.push(`NET_IN_OTHER_PAIR: ${busy.join(', ')}`);
  return problems;
}

function renamePairProblems(req: DiffPairRequest, existing: readonly DiffPairItem[]): string[] {
  const target = req.newName?.trim();
  if (!target) return ['MISSING_FIELD: newName is required for rename.'];
  const problems: string[] = [];
  if (target === req.name) problems.push('NO_CHANGE: newName equals the current name.');
  if (existing.some((p) => p.name === target)) {
    problems.push(`PAIR_EXISTS: "${target}" already exists.`);
  }
  return problems;
}

function setNetsPairProblems(
  req: DiffPairRequest,
  current: DiffPairItem,
  existing: readonly DiffPairItem[],
  known: ReadonlySet<string>,
): string[] {
  const { positiveNet: pos, negativeNet: neg } = req;
  if (pos === undefined && neg === undefined) {
    return ['MISSING_FIELD: provide positiveNet and/or negativeNet.'];
  }
  const changed = [pos, neg].filter((n): n is string => n !== undefined);
  const problems = netListProblems(changed, known);
  const finalPos = pos ?? current.positiveNet;
  const finalNeg = neg ?? current.negativeNet;
  if (finalPos === finalNeg) problems.push('SAME_NET: positive and negative nets must differ.');
  if (pos === current.negativeNet || neg === current.positiveNet) {
    problems.push('SWAP_UNSUPPORTED: moving a net across polarity needs two separate calls.');
  }
  const busy = pairNetsInUse(changed, existing, req.name);
  if (busy.length > 0) problems.push(`NET_IN_OTHER_PAIR: ${busy.join(', ')}`);
  return problems;
}

/** Deterministic problems for a differential-pair request; empty means it may proceed. */
export function preflightDiffPair(
  req: DiffPairRequest,
  existing: readonly DiffPairItem[],
  knownNets: readonly string[],
): string[] {
  const known = new Set(knownNets);
  const current = existing.find((p) => p.name === req.name);
  if (req.action === 'create') return createPairProblems(req, existing, known);
  if (!current) return [`PAIR_NOT_FOUND: "${req.name}" does not exist.`];
  if (req.action === 'rename') return renamePairProblems(req, existing);
  if (req.action === 'set_nets') return setNetsPairProblems(req, current, existing, known);
  return [];
}

function findPair(items: readonly DiffPairItem[], name: string): DiffPairItem | undefined {
  return items.find((p) => p.name === name);
}

function netsMismatch(pair: DiffPairItem | undefined, pos?: string, neg?: string): string[] {
  if (!pair) return ['pair is missing.'];
  const problems: string[] = [];
  if (pos !== undefined && pair.positiveNet !== pos) {
    problems.push(`positiveNet is "${pair.positiveNet}", expected "${pos}".`);
  }
  if (neg !== undefined && pair.negativeNet !== neg) {
    problems.push(`negativeNet is "${pair.negativeNet}", expected "${neg}".`);
  }
  return problems;
}

function checkRenamePair(
  req: DiffPairRequest,
  before: readonly DiffPairItem[],
  after: readonly DiffPairItem[],
): string[] {
  const problems: string[] = [];
  const renamed = findPair(after, req.newName ?? '');
  const original = findPair(before, req.name);
  if (findPair(after, req.name)) problems.push(`"${req.name}" is still present after rename.`);
  problems.push(...netsMismatch(renamed, original?.positiveNet, original?.negativeNet));
  return problems;
}

/** Read-back mismatches for a differential-pair request (empty = verified). */
export function checkDiffPairReadBack(
  req: DiffPairRequest,
  before: readonly DiffPairItem[],
  after: readonly DiffPairItem[],
): string[] {
  if (req.action === 'delete') {
    return findPair(after, req.name) ? [`"${req.name}" is still present after delete.`] : [];
  }
  if (req.action === 'rename') return checkRenamePair(req, before, after);
  const pair = findPair(after, req.name);
  const original = findPair(before, req.name);
  if (req.action === 'create') return netsMismatch(pair, req.positiveNet, req.negativeNet);
  return netsMismatch(
    pair,
    req.positiveNet ?? original?.positiveNet,
    req.negativeNet ?? original?.negativeNet,
  );
}

// ── layers ──────────────────────────────────────────────────────────────────

export interface LayerItem {
  id: number;
  name: string;
  type: string;
  layerStatus: number;
}

/** `EPCB_LayerStatus` (pro-api-types 0.4.33): NOT_USED = 0, SHOW = 1, HIDDEN = 2. */
const LAYER_STATUSES: ReadonlySet<unknown> = new Set([0, 1, 2]);

/** Inner copper layers may be SIGNAL or internal-plane (`EPCB_LayerType.INTERNAL_ELECTRICAL`). */
const COPPER_LAYER_TYPES = new Set(['SIGNAL', 'PLANE']);

/** `EPCB_LayerType` values (pro-api-types 0.4.33 ~9789). */
const LAYER_TYPES: ReadonlySet<unknown> = new Set([
  'SIGNAL',
  'PLANE',
  'SILKSCREEN',
  'SOLDER_MASK',
  'PASTE_MASK',
  'ASSEMBLY',
  'OTHER',
  'CUSTOM',
]);

/**
 * The id/type pairs the native API allows: outer copper (TOP, BOTTOM) is SIGNAL, inner copper
 * (INNER_1..30) is SIGNAL or PLANE (`TPCB_LayerTypesOfInnerLayer`), and no other layer is a
 * copper type. Anything else is contradictory copper evidence.
 */
function layerTypeAllowed(id: number, type: string): boolean {
  if (id === 1 || id === 2) return type === 'SIGNAL';
  if (isCopperLayerId(id)) return COPPER_LAYER_TYPES.has(type);
  return !COPPER_LAYER_TYPES.has(type);
}

function layerItem(entry: unknown): LayerItem | undefined {
  if (
    !isRecord(entry) ||
    typeof entry.id !== 'number' ||
    !Number.isInteger(entry.id) ||
    typeof entry.name !== 'string' ||
    !LAYER_TYPES.has(entry.type) ||
    !layerTypeAllowed(entry.id, entry.type as string) ||
    !LAYER_STATUSES.has(entry.layerStatus)
  ) {
    return undefined;
  }
  return {
    id: entry.id,
    name: entry.name,
    type: entry.type as string,
    layerStatus: entry.layerStatus as number,
  };
}

/**
 * Normalise `getAllLayers` output; undefined if malformed. Every entry needs an integer id,
 * a declared `EPCB_LayerType` allowed for that id (copper types only on copper ids, PLANE
 * only on inner copper: contradictory copper evidence is unreadable, never silently skipped
 * by the copper count) and a declared `EPCB_LayerStatus` (0, 1 or 2: a missing or
 * out-of-enum status is never read as enabled), and ids must be unique: a repeated id would
 * be counted twice and could manufacture a layer count.
 */
export function normalizeLayers(raw: unknown): LayerItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: LayerItem[] = [];
  for (const entry of raw) {
    const item = layerItem(entry);
    if (!item) return undefined;
    items.push(item);
  }
  return new Set(items.map((l) => l.id)).size === items.length ? items : undefined;
}

/** Native copper layer ids: TOP (1), BOTTOM (2) and INNER_1..INNER_30 (15..44). */
export function isCopperLayerId(id: number): boolean {
  return id === 1 || id === 2 || (Number.isInteger(id) && id >= 15 && id <= 44);
}

/** Enabled copper layers: copper ids of type SIGNAL or PLANE. `getAllLayers` also lists
 * disabled inner layers (layerStatus 0 = NOT_USED), so those must not be counted. */
export function countCopperLayers(layers: readonly LayerItem[]): number {
  return layers.filter(
    (l) => isCopperLayerId(l.id) && COPPER_LAYER_TYPES.has(l.type) && l.layerStatus !== 0,
  ).length;
}

/** A plausible `PCB_Layer.getTheNumberOfCopperLayers` result (integer 1..32), else undefined. */
export function normalizeCopperLayerCount(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 32
    ? raw
    : undefined;
}

/** Layer list plus the copper count, preferring the native counter when it answered. */
export interface CopperLayerState {
  layers: LayerItem[];
  copperLayerCount: number;
  source: 'getTheNumberOfCopperLayers' | 'getAllLayers';
}

function enabledCopper(layers: readonly LayerItem[], id: number): boolean {
  return layers.some((l) => l.id === id && COPPER_LAYER_TYPES.has(l.type) && l.layerStatus !== 0);
}

/**
 * A copper count derived from the layer list only when that list is plausible evidence of a
 * whole stack-up: enabled TOP and BOTTOM copper and an even total within 2..32. An empty or
 * partial list (no outer copper) or an odd count is unreadable, never a count.
 */
export function fallbackCopperLayerCount(layers: readonly LayerItem[]): number | undefined {
  if (!enabledCopper(layers, 1) || !enabledCopper(layers, 2)) return undefined;
  const count = countCopperLayers(layers);
  return count >= 2 && count <= 32 && count % 2 === 0 ? count : undefined;
}

export function copperLayerState(
  layers: LayerItem[],
  nativeCount: number | undefined,
): CopperLayerState {
  if (nativeCount !== undefined) {
    return { layers, copperLayerCount: nativeCount, source: 'getTheNumberOfCopperLayers' };
  }
  const count = fallbackCopperLayerCount(layers);
  if (count === undefined) {
    throw Object.assign(
      new Error(
        'PCB_Layer.getAllLayers is not a plausible, complete copper stack-up (enabled TOP/BOTTOM copper, even count 2..32); no copper layer count was derived.',
      ),
      { code: 'NATIVE_RESULT_INVALID' },
    );
  }
  return { layers, copperLayerCount: count, source: 'getAllLayers' };
}

export const MAX_CUSTOM_LAYERS = 30;

export function customLayers(layers: readonly LayerItem[]): LayerItem[] {
  return layers.filter((l) => l.type === 'CUSTOM');
}

/** Static check of a requested copper layer count (no board state needed). */
export function validateCopperLayerTarget(target: number): string[] {
  if (!Number.isInteger(target) || target < 2 || target > 32 || target % 2 !== 0) {
    return ['INVALID_LAYER_COUNT: copper layer count must be an even integer from 2 to 32.'];
  }
  return [];
}

/** Problems for changing from the current to the target count (no-op, unacknowledged reduction). */
export function preflightCopperLayerChange(
  current: number,
  target: number,
  allowReduction: boolean,
): string[] {
  const problems: string[] = [];
  if (target === current) problems.push(`NO_CHANGE: board already has ${current} copper layers.`);
  if (target < current && !allowReduction) {
    problems.push(
      `REDUCTION_NOT_ACKNOWLEDGED: ${current} -> ${target} removes inner copper layers; ` +
        'set allowReduction=true to proceed.',
    );
  }
  return problems;
}

export function checkCopperLayerReadBack(target: number, after: CopperLayerState): string[] {
  const count = after.copperLayerCount;
  return count === target ? [] : [`Copper layer count is ${count}, expected ${target}.`];
}

/** Problems for adding a custom layer (limit reached, name already used). */
export function preflightCustomLayer(
  name: string | undefined,
  layers: readonly LayerItem[],
): string[] {
  const problems: string[] = [];
  if (customLayers(layers).length >= MAX_CUSTOM_LAYERS) {
    problems.push(`CUSTOM_LAYER_LIMIT: ${MAX_CUSTOM_LAYERS} custom layers already exist.`);
  }
  if (name !== undefined && layers.some((l) => l.name === name)) {
    problems.push(`LAYER_NAME_EXISTS: a layer named "${name}" already exists.`);
  }
  return problems;
}

/** Native custom layer ids: CUSTOM_1 (71) .. CUSTOM_30 (100) (TPCB_LayersOfCustom). */
export function isCustomLayerId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= 71 && id <= 100;
}

/**
 * Problems with the id `addCustomLayer` returned, judged against the pre-write baseline and
 * (when given) a fresh layer read. Empty only when the id is a well-formed custom layer id,
 * absent from the baseline and, in `current`, present as a CUSTOM layer. Used BEFORE any
 * dependent mutation (rename): a stale or malformed id must never be modified.
 */
export function freshCustomLayerProblems(
  before: readonly LayerItem[],
  newId: unknown,
  current?: readonly LayerItem[],
): string[] {
  if (!isCustomLayerId(newId)) {
    return [
      `addCustomLayer returned ${JSON.stringify(newId) ?? 'undefined'}, not a custom layer id (71-100).`,
    ];
  }
  if (before.some((l) => l.id === newId)) return [`Layer ${newId} already existed.`];
  if (current === undefined) return [];
  const created = current.find((l) => l.id === newId);
  if (!created) return [`Layer ${newId} is not present after creation.`];
  return created.type === 'CUSTOM' ? [] : [`Layer ${newId} has type ${created.type}.`];
}

/** Read-back mismatches after addCustomLayer (+ optional rename). */
export function checkCustomLayerReadBack(
  before: readonly LayerItem[],
  after: readonly LayerItem[],
  newId: unknown,
  name: string | undefined,
): string[] {
  const problems = freshCustomLayerProblems(before, newId, after);
  if (problems.length > 0) return problems;
  const created = after.find((l) => l.id === newId) as LayerItem;
  if (customLayers(after).length !== customLayers(before).length + 1) {
    problems.push('Custom layer count did not grow by exactly one.');
  }
  if (name !== undefined && created.name !== name) {
    problems.push(`Layer ${String(newId)} is named "${created.name}", expected "${name}".`);
  }
  return problems;
}

// ── fanout ──────────────────────────────────────────────────────────────────

export interface FanoutRequest {
  componentIds: readonly string[];
  fanoutType: string;
  operationType?: 'Add' | 'Remove' | undefined;
  bgaFanoutDirect?: '45' | '90' | undefined;
  viaPadSpacingType?: 'PadCenter' | 'Custom' | undefined;
  viaPadSpacing?: number | undefined;
  minChannelSpace?: number | undefined;
  includeNoNet?: boolean | undefined;
  fanoutOuter2Rows?: boolean | undefined;
  ignoreDRC?: boolean | undefined;
  track?: { widthRuleType: 'FollowRule' | 'Custom'; width?: number | undefined } | undefined;
  via?:
    | {
        type: 'Through' | 'Blind';
        blindName?: string | undefined;
        sizeType: 'FollowRule' | 'Custom';
        outsideDiameter?: number | undefined;
        insideDiameter?: number | undefined;
      }
    | undefined;
}

function omitUndefined(source: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined));
}

/** Native `IPCB_FanoutOptions` (only explicitly supplied optional fields are forwarded). */
export function buildFanoutOptions(req: FanoutRequest): Record<string, unknown> {
  const { track, via, componentIds, ...rest } = req;
  return omitUndefined({
    ...rest,
    componentIds: [...componentIds],
    track: track ? omitUndefined({ ...track }) : undefined,
    via: via ? omitUndefined({ ...via }) : undefined,
  });
}

function fanoutTrackProblems(req: FanoutRequest): string[] {
  const track = req.track;
  if (track?.widthRuleType === 'Custom' && (track.width === undefined || track.width <= 0)) {
    return ['MISSING_FIELD: track.width (> 0) is required when widthRuleType is Custom.'];
  }
  return [];
}

function fanoutViaProblems(req: FanoutRequest): string[] {
  const via = req.via;
  if (!via) return [];
  const problems: string[] = [];
  if (via.type === 'Blind' && !via.blindName) {
    problems.push('MISSING_FIELD: via.blindName is required for Blind vias.');
  }
  if (via.sizeType === 'Custom') {
    const { outsideDiameter: outer, insideDiameter: inner } = via;
    if (outer === undefined || inner === undefined || outer <= 0 || inner <= 0) {
      problems.push('MISSING_FIELD: via outsideDiameter and insideDiameter (> 0) are required.');
    } else if (inner >= outer) {
      problems.push('INVALID_VIA: insideDiameter must be smaller than outsideDiameter.');
    }
  }
  return problems;
}

/** Problems for a fanout request against the set of existing component primitive ids. */
export function preflightFanout(
  req: FanoutRequest,
  knownComponentIds: readonly string[],
): string[] {
  const known = new Set(knownComponentIds);
  const problems: string[] = [];
  const missing = req.componentIds.filter((id) => !known.has(id));
  if (missing.length > 0) problems.push(`UNKNOWN_COMPONENT: ${missing.join(', ')}`);
  const dup = duplicates(req.componentIds);
  if (dup.length > 0) problems.push(`DUPLICATE_COMPONENT: ${dup.join(', ')}`);
  if (req.viaPadSpacingType === 'Custom' && (req.viaPadSpacing ?? 0) <= 0) {
    problems.push(
      'MISSING_FIELD: viaPadSpacing (> 0) is required when viaPadSpacingType is Custom.',
    );
  }
  problems.push(...fanoutTrackProblems(req), ...fanoutViaProblems(req));
  return problems;
}

export interface RoutingCounts {
  tracks: number;
  vias: number;
}

/** Fanout read-back: what changed in track/via totals, and whether it matches the operation. */
export function checkFanoutReadBack(
  operation: 'Add' | 'Remove',
  before: RoutingCounts,
  after: RoutingCounts,
): string[] {
  const added = after.vias > before.vias || after.tracks > before.tracks;
  const removed = after.vias < before.vias || after.tracks < before.tracks;
  if (operation === 'Add' && !added) {
    return ['No track or via was added at read-back; the fanout job may still be running.'];
  }
  if (operation === 'Remove' && !removed) {
    return ['No track or via was removed at read-back; the fanout job may still be running.'];
  }
  return [];
}

/** Track rows from a `pcb.listTracks` page that lie on copper. `PCB_PrimitiveLine` also
 * covers silkscreen, outline and document lines; a row whose layer is not a number cannot
 * be proven non-copper, so it is counted (the conservative choice for read-back). */
export function countCopperTrackRows(items: readonly unknown[]): number {
  return items.filter((item) => {
    const layer = isRecord(item) ? item.layer : undefined;
    return typeof layer !== 'number' || isCopperLayerId(layer);
  }).length;
}

/** Clear-routing (scope all) read-back: every non-empty routed class must have shrunk.
 * Track counts are copper-only; remaining locked copper may legitimately stay, so a non-zero
 * remainder is reported by the caller but only an unchanged count is a mismatch. */
export function checkClearRoutingReadBack(before: RoutingCounts, after: RoutingCounts): string[] {
  const problems: string[] = [];
  if (before.tracks > 0 && after.tracks >= before.tracks) {
    problems.push(`Track segment count did not drop (${before.tracks} -> ${after.tracks}).`);
  }
  if (before.vias > 0 && after.vias >= before.vias) {
    problems.push(`Via count did not drop (${before.vias} -> ${after.vias}).`);
  }
  return problems;
}
