import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import {
  FOOTPRINT_INVENTORY,
  FOOTPRINT_PRIMITIVES,
  type Descriptor,
  type InventorySpec,
  type PrimitiveSpec,
} from './footprint-editor-primitives.js';
import {
  checkFocus,
  editorKindOf,
  focusMatches,
  readFocusedDocument,
  type EditorKind,
  type EditorTarget,
  type FocusCheck,
} from './library-editor-focus.js';
import { SYMBOL_INVENTORY, SYMBOL_PRIMITIVES } from './symbol-editor-primitives.js';

/** Footprint/symbol editor reads and writes. Library editor tabs are neither PCB
 * nor schematic documents, so these routes never take the PCB/schematic guards.
 * The focused tab is re-checked before every native write and delete; an unreadable
 * inventory is never taken as proof that primitives are absent. */
export interface LibraryEditorOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  extractPrimitiveId: (value: unknown) => string;
  readState: (obj: unknown, key: string) => unknown;
  isRecord: (value: unknown) => value is Record<string, unknown>;
}

export interface LibraryEditorOperations {
  editorState(params: Record<string, unknown>): Promise<unknown>;
  editorApply(params: Record<string, unknown>): Promise<unknown>;
}

interface EditorSpec {
  specs: Record<string, PrimitiveSpec>;
  inventory: InventorySpec;
  wizard: string;
  save: string;
  count: string;
}

const EDITORS: Record<EditorKind, EditorSpec> = {
  footprint: {
    specs: FOOTPRINT_PRIMITIVES,
    inventory: FOOTPRINT_INVENTORY,
    wizard: 'LIB_Footprint.generateFootprintByWizard',
    save: 'PCB_Document.save',
    count: 'PCB_PrimitivePad',
  },
  symbol: {
    specs: SYMBOL_PRIMITIVES,
    inventory: SYMBOL_INVENTORY,
    wizard: 'LIB_Symbol.generateSymbolByWizard',
    save: 'SCH_Document.save',
    count: 'SCH_PrimitivePin',
  },
};

const ID = /^[\w-]{1,128}$/;
const message = (e: unknown) => String((e as Error)?.message ?? e);
const FOCUS_LOST = 'LIBRARY_EDITOR_FOCUS_CHANGED: stopped; read back';
// api.call refuses SCH_PrimitiveText.delete: its persistence is not durably verified.
const UNVERIFIED_DELETE = 'SCH_PrimitiveText';

type Result = Record<string, unknown>;
type Settled = { r?: unknown; error?: string };
type Objects = Map<string, unknown>;
interface Step {
  index: number;
  spec: PrimitiveSpec;
  p: Descriptor;
  args: unknown[];
}
interface Created {
  index: number;
  kind: unknown;
  cls: string;
  id: string;
}

const settle = (promise: Promise<unknown>): Promise<Settled> =>
  promise.then(
    (r) => ({ r }),
    (e: unknown) => ({ error: message(e) }),
  );

function base(op: string, outcome: string, focus: FocusCheck, errors: string[], extra = {}) {
  return {
    operation: op,
    writeOutcome: outcome,
    verified: false,
    focusBefore: focus.document,
    ...extra,
    errors,
  } as Result;
}

const rollbackOf = (clean: boolean, created: number, gone: number) =>
  clean ? (created ? 'compensated' : 'not_needed') : gone ? 'partial' : 'failed';

function refusal(op: string, focus: FocusCheck, missing: string[]) {
  if (missing.length)
    return base(op, 'not_attempted', focus, ['NATIVE_API_UNAVAILABLE: ' + missing]);
  if (focus.ok) return undefined;
  const why = focus.error
    ? 'LIBRARY_EDITOR_FOCUS_UNAVAILABLE: ' + focus.error
    : 'LIBRARY_EDITOR_FOCUS_MISMATCH: open the target in its editor first';
  return base(op, 'not_attempted', focus, [why]);
}

function changed(op: string, focus: FocusCheck, after: FocusCheck, extra = {}) {
  return base(op, 'unknown', focus, ['LIBRARY_EDITOR_FOCUS_CHANGED: no compensation; read back'], {
    ...extra,
    focusAfter: after.document,
  });
}

type WizardParams = Record<string, unknown>;
const positiveInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const sum = (p: WizardParams, keys: string[]) =>
  keys.every((k) => positiveInt(p[k])) ? keys.reduce((n, k) => n + (p[k] as number), 0) : undefined;
const grid = (p: WizardParams) =>
  positiveInt(p.rowsPins) && positiveInt(p.columnsPins) ? p.rowsPins * p.columnsPins : undefined;

/** Pads/pins a wizard must leave on the (cleared) canvas, when the params fix it exactly
 * (pro-api-types 0.4.33 TLIB_*WizardParams). Unlisted types, omitted counts (native defaults
 * are undocumented) and thermal pads (vias may add pads) are not determinable: undefined. */
const WIZARD_COUNTS: Record<string, Record<string, (p: WizardParams) => number | undefined>> = {
  footprint: {
    BGA: grid,
    'Header-H': grid,
    'Header-V': grid,
    DIP: (p) => sum(p, ['pins']),
    SOT23: (p) => sum(p, ['pins']),
    SOIC_SOP: (p) => (p.thermalPad === false ? sum(p, ['pins']) : undefined),
  },
  symbol: {
    DIP: (p) => sum(p, ['pinsOnLeft', 'pinsOnRight']),
    QFP: (p) => sum(p, ['pinsOnLeft', 'pinsOnRight', 'pinsOnTop', 'pinsOnBottom']),
    SIP: (p) => sum(p, ['pinsOnLeft']),
  },
};

export function expectedWizardCount(kind: EditorKind, params: WizardParams): number | undefined {
  const table = WIZARD_COUNTS[kind];
  const type = String(params.type);
  return Object.prototype.hasOwnProperty.call(table, type) ? table[type](params) : undefined;
}

/** Native true with a readable, non-empty post count. verified only when the post count
 * equals the count derived from the params; otherwise applied but unverified. */
function judgeApplied(op: string, focus: FocusCheck, extra: Result, counts?: number[]) {
  if (!counts) return { ...base(op, 'applied', focus, [], extra), verified: false };
  const expected = extra.expectedCount;
  if (typeof expected !== 'number') {
    const why = 'COUNT_UNVERIFIED: the expected pad/pin count is not determinable from params';
    return base(op, 'applied', focus, [why], extra);
  }
  if (counts[1] !== expected) {
    const why = `READ_BACK_MISMATCH: ${counts[1]} pads/pins after the wizard, expected ${expected}`;
    return base(op, 'applied', focus, [why], extra);
  }
  return { ...base(op, 'applied', focus, [], extra), verified: true };
}

/** Wizard/save outcome. Wizard success also needs pads/pins read back; save cannot be verified.
 * Counts of -1 are unreadable. A false footprint wizard may be deferred behind a dialog. */
function judge(op: string, focus: FocusCheck, native: Settled, extra: Result, counts?: number[]) {
  if (native.r === true && (!counts || counts[1] > 0)) {
    return judgeApplied(op, focus, extra, counts);
  }
  if (native.r === false && extra.deferrable) {
    const why =
      'WIZARD_PENDING: false may mean a pending confirmation dialog; check EasyEDA and read back before any retry';
    return base(op, 'unknown', focus, [why], extra);
  }
  if (native.r === false && (!counts || (counts[0] >= 0 && counts[0] === counts[1]))) {
    return base(op, 'not_applied', focus, ['NOT_APPLIED: native returned false; read back'], extra);
  }
  const why = native.error ? 'NATIVE_FAILED: ' + native.error : 'OUTCOME_UNKNOWN';
  return base(op, 'unknown', focus, [why], extra);
}

export function createLibraryEditorOperations(
  dependencies: LibraryEditorOperationDependencies,
): LibraryEditorOperations {
  const { callFirst, readFirstPath, createBridgeError, extractPrimitiveId, readState, isRecord } =
    dependencies;
  const invalid = (detail: string) =>
    createBridgeError('INVALID_PARAMS', 'library editor: ' + detail, 'Use the editor tools.');
  const missingOf = (paths: string[]) =>
    paths.filter((path) => typeof readFirstPath<unknown>([path]) !== 'function');
  const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

  function parseTarget(value: unknown): EditorTarget {
    const t = isRecord(value) ? value : {};
    const kind = t.kind;
    if ((kind !== 'footprint' && kind !== 'symbol') || !isId(t.uuid) || !isId(t.libraryUuid)) {
      throw invalid('kind, uuid and libraryUuid required');
    }
    return { kind, uuid: t.uuid, libraryUuid: t.libraryUuid };
  }

  /** Validates and builds every native argument list before the first write. */
  function buildPlan(kind: EditorKind, value: unknown): Step[] {
    if (!Array.isArray(value) || !value.length || value.length > 500) {
      throw invalid('primitives must hold 1-500 items');
    }
    const specs = EDITORS[kind].specs;
    return value.map((item: unknown, index) => {
      const p = (isRecord(item) ? item : {}) as Descriptor;
      const spec = Object.prototype.hasOwnProperty.call(specs, String(p.kind))
        ? specs[String(p.kind)]
        : undefined;
      try {
        if (!spec) throw new TypeError('kind');
        return { index, spec, p, args: spec.args(p) };
      } catch (e) {
        throw invalid(`primitives[${index}].${message(e)} invalid`);
      }
    });
  }

  /** Throws when the inventory is unreadable (not an array). */
  async function objects(cls: string): Promise<Objects> {
    const list = await callFirst([cls + '.getAll']);
    if (!Array.isArray(list)) throw new Error(cls + '.getAll unreadable');
    const map: Objects = new Map();
    for (const o of list) {
      const id = extractPrimitiveId(o);
      if (id) map.set(id, o);
    }
    return map;
  }

  async function snapshot(classes: string[]): Promise<Record<string, Objects>> {
    const out: Record<string, Objects> = {};
    for (const cls of classes) out[cls] = await objects(cls);
    return out;
  }

  /** Stops at the first failure, at a returned id that already existed (never trusted,
   * never compensated) or with the FocusCheck that failed before a create. */
  async function createAll(
    t: EditorTarget,
    plan: Step[],
    before: Record<string, Objects>,
    created: Created[],
  ): Promise<string | FocusCheck | undefined> {
    for (const { index, spec, p, args } of plan) {
      const focus = await checkFocus(callFirst, t);
      if (!focus.ok) return focus;
      const done = await settle(callFirst([spec.cls + '.create'], ...args));
      const id = extractPrimitiveId(done.r);
      if (!id) return `NATIVE_CREATE_FAILED: primitives[${index}] ${done.error ?? 'returned none'}`;
      if (before[spec.cls].has(id) || created.some((c) => c.id === id))
        return `NATIVE_CREATE_UNTRUSTED: primitives[${index}] returned existing id ${id}`;
      created.push({ index, kind: p.kind, cls: spec.cls, id });
    }
    return undefined;
  }

  const same = (actual: unknown, expected: unknown): boolean =>
    Array.isArray(expected)
      ? Array.isArray(actual) &&
        actual.length === expected.length &&
        expected.every((e, i) => same(actual[i], e))
      : typeof expected === 'number'
        ? Math.abs(Number(actual) - expected) <= 0.01
        : String(actual) === String(expected);

  function mismatches(step: Step, obj: unknown): string[] {
    return (step.spec.check ?? [])
      .filter(([key, , i, skip]) => {
        if (skip !== undefined && step.args[skip] === null) return false;
        return !same(readState(obj, key), step.args[i]);
      })
      .map(([, field]) => `READ_BACK_MISMATCH: primitives[${step.index}].${field}`);
  }

  function verify(plan: Step[], created: Created[], after: Record<string, Objects>): string[] {
    return created.flatMap((c) => {
      const obj = after[c.cls].get(c.id);
      return obj === undefined ? [`READ_BACK_MISSING: ${c.id}`] : mismatches(plan[c.index], obj);
    });
  }

  /** Deletes one class's ids after a focus check, then re-reads it.
   * false = focus lost (nothing deleted); undefined = unreadable inventory. */
  async function undo(t: EditorTarget, cls: string, ids: string[]) {
    if (!(await checkFocus(callFirst, t)).ok) return false;
    if (ids.length) await settle(callFirst([cls + '.delete'], ids));
    return objects(cls).catch(() => undefined);
  }

  /** Deletes the ids this call created. Only a readable post-state on the target tab
   * proves absence; focus loss, unreadable or unverified deletes leave it unsure. */
  async function compensate(
    t: EditorTarget,
    created: Created[],
    classes: string[],
    before: Record<string, Objects>,
  ) {
    const gone = new Set<string>();
    const notes: string[] = [];
    let left = 0;
    for (const cls of classes) {
      const ids = created.filter((c) => c.cls === cls).map((c) => c.id);
      const live = await undo(t, cls, ids);
      if (live === false) {
        notes.push(FOCUS_LOST);
        break;
      }
      if (!live) {
        notes.push('ROLLBACK_UNREAD: ' + cls);
        continue;
      }
      if (cls === UNVERIFIED_DELETE && ids.length)
        notes.push('ROLLBACK_UNVERIFIED: SCH_PrimitiveText.delete is not durably verified');
      for (const id of ids) if (!live.has(id)) gone.add(id);
      left += [...live.keys()].filter((id) => !before[cls].has(id)).length;
    }
    if (!notes.length && !(await checkFocus(callFirst, t)).ok) notes.push(FOCUS_LOST);
    return {
      rollback: rollbackOf(!notes.length && !left, created.length, gone.size),
      remainingIds: created.filter((c) => !gone.has(c.id)).map((c) => c.id),
      notes,
    };
  }

  async function addPrimitives(t: EditorTarget, params: Result): Promise<Result> {
    const op = 'add_primitives';
    const plan = buildPlan(t.kind, params.primitives);
    const classes = [...new Set(plan.map((s) => s.spec.cls))];
    const focus = await checkFocus(callFirst, t);
    const refused = refusal(
      op,
      focus,
      missingOf(classes.flatMap((c) => [c + '.create', c + '.delete', c + '.getAll'])),
    );
    if (refused) return refused;
    const before = await snapshot(classes).catch(message);
    if (typeof before === 'string')
      return base(op, 'not_attempted', focus, ['READ_FAILED: ' + before]);
    const created: Created[] = [];
    const failure = await createAll(t, plan, before, created);
    if (typeof failure === 'object') {
      return created.length
        ? changed(op, focus, failure, { created })
        : (refusal(op, failure, []) as Result);
    }
    const focusAfter = await checkFocus(callFirst, t);
    if (!focusAfter.ok) return changed(op, focus, focusAfter, { created });
    const after = await snapshot(classes).catch(message);
    const errors =
      typeof after === 'string' ? ['READ_FAILED: ' + after] : verify(plan, created, after);
    if (failure) errors.unshift(failure);
    const mine = new Set(created.map((c) => c.id));
    const untrackedIds =
      typeof after === 'string'
        ? []
        : classes.flatMap((c) =>
            [...after[c].keys()].filter((id) => !before[c].has(id) && !mine.has(id)),
          );
    const extra = { focusAfter: focusAfter.document, created, untrackedIds };
    if (!errors.length) return { ...base(op, 'applied', focus, [], extra), verified: true };
    const { notes, ...comp } = await compensate(t, created, classes, before);
    const restored =
      !failure?.startsWith('NATIVE_CREATE_UNTRUSTED') &&
      (comp.rollback === 'compensated' || comp.rollback === 'not_needed');
    errors.push(...notes);
    return { ...base(op, restored ? 'not_applied' : 'unknown', focus, errors, extra), ...comp };
  }

  const count = (cls: string) =>
    objects(cls).then(
      (m) => m.size,
      () => -1,
    );

  async function single(t: EditorTarget, op: string, path: string, args: unknown[], cls?: string) {
    const focus = await checkFocus(callFirst, t);
    const refused = refusal(op, focus, missingOf(cls ? [path, cls + '.getAll'] : [path]));
    if (refused) return refused;
    const before = cls ? await count(cls) : 0;
    const ready = cls ? await checkFocus(callFirst, t) : focus;
    if (!ready.ok) return refusal(op, ready, []);
    const native = await settle(callFirst([path], ...args));
    const focusAfter = await checkFocus(callFirst, t);
    if (!focusAfter.ok) return changed(op, focus, focusAfter);
    const counts = cls ? [before, await count(cls)] : undefined;
    const expectedCount =
      op === 'wizard' ? expectedWizardCount(t.kind, args[0] as Result) : undefined;
    const extra = {
      focusAfter: focusAfter.document,
      ...(op === 'wizard' ? { expectedCount: expectedCount ?? null } : {}),
      nativeResult: typeof native.r === 'boolean' ? native.r : null,
      ...(counts ? { counts: { before, after: counts[1] } } : { persistenceVerified: false }),
      ...(op === 'wizard' && t.kind === 'footprint' ? { deferrable: true } : {}),
    };
    return judge(op, focus, native, extra, counts);
  }

  function summarize(o: unknown, keys: string[]): Result {
    const out: Result = { id: extractPrimitiveId(o) };
    for (const key of keys) {
      const v = readState(o, key);
      if (['string', 'number', 'boolean'].includes(typeof v))
        out[key[0].toLowerCase() + key.slice(1)] = v;
    }
    return out;
  }

  async function inventory(spec: InventorySpec): Promise<Result> {
    const items: Result = {};
    const errors: string[] = [];
    for (const [name, [cls, keys]] of Object.entries(spec)) {
      const done = await settle(callFirst([cls + '.getAll']));
      const list = Array.isArray(done.r) ? done.r : undefined;
      if (!list) errors.push(`${name}: ${done.error ?? 'unreadable'}`);
      items[name] = list ? list.slice(0, 2000).map((o) => summarize(o, keys)) : null;
    }
    return { inventory: items, errors };
  }

  async function editorState(params: Result): Promise<unknown> {
    const expected = params.expected === undefined ? undefined : parseTarget(params.expected);
    const document = await readFocusedDocument(callFirst);
    const kind = editorKindOf(document);
    const state: Result = { document, kind: kind ?? null };
    if (expected) state.focusMatches = focusMatches(document, expected);
    if (kind && params.includeInventory !== false) {
      Object.assign(state, await inventory(EDITORS[kind].inventory));
    }
    return state;
  }

  async function editorApply(params: Result): Promise<unknown> {
    const t = parseTarget(params);
    const ed = EDITORS[t.kind];
    if (params.operation === 'add_primitives') return addPrimitives(t, params);
    if (params.operation === 'save') return single(t, 'save', ed.save, []);
    if (params.operation !== 'wizard') throw invalid('unknown operation');
    const wizard = params.params;
    if (!isRecord(wizard) || typeof wizard.type !== 'string') throw invalid('params.type required');
    return single(t, 'wizard', ed.wizard, [wizard], ed.count);
  }

  return { editorState, editorApply };
}
