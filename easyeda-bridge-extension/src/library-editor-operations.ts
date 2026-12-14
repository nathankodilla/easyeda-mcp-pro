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
 * Every write checks the focused tab before the first and after the last native call. */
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

/** Wizard/save outcome. Wizard success also needs pads/pins read back; save cannot be verified. */
function judge(op: string, focus: FocusCheck, native: Settled, extra: Result, counts?: number[]) {
  if (native.r === true && (!counts || counts[1] > 0)) {
    return { ...base(op, 'applied', focus, [], extra), verified: counts !== undefined };
  }
  if (native.r === false && (!counts || counts[0] === counts[1])) {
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

  async function objects(cls: string): Promise<Objects> {
    const list = await callFirst([cls + '.getAll']);
    const map: Objects = new Map();
    for (const o of Array.isArray(list) ? list : []) {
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

  async function createAll(plan: Step[], created: Created[]): Promise<string | undefined> {
    for (const { index, spec, p, args } of plan) {
      const done = await settle(callFirst([spec.cls + '.create'], ...args));
      const id = extractPrimitiveId(done.r);
      if (!id) return `NATIVE_CREATE_FAILED: primitives[${index}] ${done.error ?? 'returned none'}`;
      created.push({ index, kind: p.kind, cls: spec.cls, id });
    }
    return undefined;
  }

  function mismatches(step: Step, obj: unknown): string[] {
    return (step.spec.check ?? [])
      .filter(([key, field, numeric]) => {
        const actual = readState(obj, key);
        const expected = step.p[field];
        return numeric
          ? !(Math.abs(Number(actual) - Number(expected)) <= 0.01)
          : String(actual) !== String(expected);
      })
      .map(([, field]) => `READ_BACK_MISMATCH: primitives[${step.index}].${field}`);
  }

  function verify(plan: Step[], created: Created[], after: Record<string, Objects>): string[] {
    return created.flatMap((c) => {
      const obj = after[c.cls].get(c.id);
      return obj === undefined ? [`READ_BACK_MISSING: ${c.id}`] : mismatches(plan[c.index], obj);
    });
  }

  /** Deletes the ids this call created, then re-reads to classify the rollback. */
  async function compensate(created: Created[], classes: string[], untracked: number) {
    const remainingIds: string[] = [];
    for (const cls of classes) {
      const ids = created.filter((c) => c.cls === cls).map((c) => c.id);
      if (ids.length) await settle(callFirst([cls + '.delete'], ids));
      const live = await objects(cls).catch(() => new Map(ids.map((id) => [id, id])));
      remainingIds.push(...ids.filter((id) => live.has(id)));
    }
    const left = remainingIds.length;
    const rollback =
      left + untracked === 0
        ? created.length
          ? 'compensated'
          : 'not_needed'
        : left === created.length
          ? 'failed'
          : 'partial';
    return { rollback, remainingIds };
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
    const failure = await createAll(plan, created);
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
    const comp = await compensate(created, classes, untrackedIds.length);
    const restored = comp.rollback === 'compensated' || comp.rollback === 'not_needed';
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
    const native = await settle(callFirst([path], ...args));
    const focusAfter = await checkFocus(callFirst, t);
    if (!focusAfter.ok) return changed(op, focus, focusAfter);
    const counts = cls ? [before, await count(cls)] : undefined;
    const extra = {
      focusAfter: focusAfter.document,
      nativeResult: typeof native.r === 'boolean' ? native.r : null,
      ...(counts ? { counts: { before, after: counts[1] } } : { persistenceVerified: false }),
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
      if (done.error !== undefined) errors.push(`${name}: ${done.error}`);
      const list = Array.isArray(done.r) ? done.r : [];
      items[name] =
        done.error === undefined ? list.slice(0, 2000).map((o) => summarize(o, keys)) : null;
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
