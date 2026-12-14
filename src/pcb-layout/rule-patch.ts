import { createHash } from 'node:crypto';

/**
 * Pure helpers for editing EasyEDA PCB design-rule documents (PCB_Drc rule configuration,
 * net rules, net-by-net rules, region rules): RFC 7396 merge patch, JSON diff, deep
 * comparison and baseline validation. No bridge or tool imports.
 */

/** JSON shape a rule document must keep across an edit. */
export type RuleDocumentKind = 'object' | 'array';

/** Strings api.call normalisation substitutes for data it did not serialise. */
export const TRUNCATION_MARKERS: readonly string[] = ['[MaxDepth]', '[Circular]'];

/** Keys that api.call would reinterpret (argument tags, serialised class descriptors) or
 * that would pollute prototypes. A rule document containing one is never written. */
export const RESERVED_RULE_KEYS: readonly string[] = [
  '__class',
  '__methods',
  '__proto__',
  '$polygon',
  '$complexPolygon',
  '$file',
];

const MAX_REPORTED_PATHS = 20;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Define an own data property; never invokes a `__proto__` setter. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) setOwn(out, key, cloneJson(nested));
  return out;
}

/**
 * RFC 7396 JSON merge patch. A non-object patch replaces the target; object members with
 * null delete the key; other members merge recursively. Inputs are not mutated.
 */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainRecord(patch)) return cloneJson(patch);
  const result: Record<string, unknown> = {};
  if (isPlainRecord(target)) {
    for (const [key, value] of Object.entries(target)) setOwn(result, key, cloneJson(value));
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else {
      setOwn(
        result,
        key,
        applyMergePatch(Object.hasOwn(result, key) ? result[key] : undefined, value),
      );
    }
  }
  return result;
}

function sameKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const left = Object.keys(a);
  return left.length === Object.keys(b).length && left.every((key) => Object.hasOwn(b, key));
}

/** Structural JSON equality: arrays are order-sensitive, objects compare key sets. */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqualJson(item, b[index]))
    );
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  return sameKeys(a, b) && Object.keys(a).every((key) => deepEqualJson(a[key], b[key]));
}

/** JSON text with object keys sorted, so equal documents hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainRecord(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sha256Json(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function pointerToken(key: string | number): string {
  return String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}

function childPath(path: string, key: string | number): string {
  return `${path}/${pointerToken(key)}`;
}

export interface RuleDiffEntry {
  /** RFC 6901 JSON pointer ('' is the whole document). */
  path: string;
  op: 'add' | 'remove' | 'replace';
  before?: unknown;
  after?: unknown;
}

export interface RuleDiff {
  total: number;
  entries: RuleDiffEntry[];
  truncated: boolean;
}

interface DiffSink {
  entries: RuleDiffEntry[];
  total: number;
  cap: number;
}

function emit(sink: DiffSink, entry: RuleDiffEntry): void {
  sink.total += 1;
  if (sink.entries.length < sink.cap) sink.entries.push(entry);
}

function diffRecords(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  path: string,
  sink: DiffSink,
): void {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const key of keys) {
    const at = childPath(path, key);
    if (!Object.hasOwn(b, key)) emit(sink, { path: at, op: 'remove', before: a[key] });
    else if (!Object.hasOwn(a, key)) emit(sink, { path: at, op: 'add', after: b[key] });
    else diffInto(a[key], b[key], at, sink);
  }
}

function diffArrays(a: unknown[], b: unknown[], path: string, sink: DiffSink): void {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    diffInto(a[index], b[index], childPath(path, index), sink);
  }
  for (let index = shared; index < b.length; index += 1) {
    emit(sink, { path: childPath(path, index), op: 'add', after: b[index] });
  }
  for (let index = a.length - 1; index >= shared; index -= 1) {
    emit(sink, { path: childPath(path, index), op: 'remove', before: a[index] });
  }
}

function diffInto(a: unknown, b: unknown, path: string, sink: DiffSink): void {
  if (deepEqualJson(a, b)) return;
  if (isPlainRecord(a) && isPlainRecord(b)) return diffRecords(a, b, path, sink);
  if (Array.isArray(a) && Array.isArray(b)) return diffArrays(a, b, path, sink);
  emit(sink, { path, op: 'replace', before: a, after: b });
}

/** Leaf-level differences from `before` to `after`, at most `cap` entries listed. */
export function diffJson(before: unknown, after: unknown, cap = 200): RuleDiff {
  const sink: DiffSink = { entries: [], total: 0, cap: Math.max(0, cap) };
  diffInto(before, after, '', sink);
  return { total: sink.total, entries: sink.entries, truncated: sink.total > sink.entries.length };
}

function collectPaths(
  value: unknown,
  path: string,
  test: (value: unknown, key?: string) => boolean,
  out: string[],
): void {
  if (out.length >= MAX_REPORTED_PATHS) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectPaths(item, childPath(path, index), test, out));
    return;
  }
  if (!isPlainRecord(value)) {
    if (test(value)) out.push(path);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    const at = childPath(path, key);
    if (test(undefined, key)) out.push(at);
    collectPaths(nested, at, test, out);
  }
}

/** JSON pointers of api.call truncation markers ('[MaxDepth]', '[Circular]'). */
export function findTruncationMarkers(value: unknown): string[] {
  const out: string[] = [];
  collectPaths(value, '', (v) => typeof v === 'string' && TRUNCATION_MARKERS.includes(v), out);
  return out;
}

/** JSON pointers of reserved keys (see RESERVED_RULE_KEYS). */
export function findReservedKeys(value: unknown): string[] {
  const out: string[] = [];
  collectPaths(value, '', (_v, key) => key !== undefined && RESERVED_RULE_KEYS.includes(key), out);
  return out;
}

/** True for numbers that do not survive JSON (NaN, Infinity) anywhere in the value. */
function hasNonJsonNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonJsonNumber);
  if (isPlainRecord(value)) return Object.values(value).some(hasNonJsonNumber);
  return false;
}

export function ruleDocumentKind(value: unknown): RuleDocumentKind | undefined {
  if (Array.isArray(value)) return 'array';
  return isPlainRecord(value) ? 'object' : undefined;
}

function isEmptyDocument(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  return isPlainRecord(value) && Object.keys(value).length === 0;
}

export interface CurrentConfigView {
  /** Rule data passed to overwriteCurrentRuleConfiguration / saveRuleConfiguration. */
  document: unknown;
  name?: string;
  /** True when the getter returned the documented { config, name } wrapper. */
  wrapped: boolean;
}

/**
 * getCurrentRuleConfiguration / getRuleConfiguration are typed Record<string, any>; the
 * d.ts example shows a { config, name } wrapper whose `config` is what the overwrite takes.
 * Unwrap only that exact shape; any other record is treated as the bare configuration.
 */
export function unwrapRuleConfiguration(raw: unknown): CurrentConfigView | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const keys = Object.keys(raw);
  const wrapperOnly = keys.every((key) => key === 'config' || key === 'name');
  if (wrapperOnly && isPlainRecord(raw.config)) {
    return {
      document: raw.config,
      ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
      wrapped: true,
    };
  }
  return { document: raw, wrapped: false };
}

export interface DocumentCheckOptions {
  kind: RuleDocumentKind;
  /** Accept an empty object/array. */
  allowEmpty: boolean;
  /** Prefix for problem codes: BASELINE or PROPOSED. */
  role: 'BASELINE' | 'PROPOSED';
}

function shapeProblem(value: unknown, opts: DocumentCheckOptions): string | undefined {
  if (value === undefined || value === null) {
    return `${opts.role}_UNREADABLE: the rules document is missing (native returned nothing).`;
  }
  const kind = ruleDocumentKind(value);
  if (kind !== opts.kind) {
    return `${opts.role}_UNPARSEABLE: expected a JSON ${opts.kind}, got ${kind ?? typeof value}.`;
  }
  return undefined;
}

function pathList(paths: string[]): string {
  return paths.map((p) => p || '/').join(', ');
}

/** Problems that make a rule document unsafe to back up, write or compare. */
export function checkRuleDocument(value: unknown, opts: DocumentCheckOptions): string[] {
  const shape = shapeProblem(value, opts);
  if (shape) return [shape];
  const problems: string[] = [];
  const markers = findTruncationMarkers(value);
  if (markers.length > 0) {
    problems.push(
      `${opts.role}_TRUNCATED: serialisation placeholders at ${pathList(markers)}; the document was not read completely.`,
    );
  }
  const reserved = findReservedKeys(value);
  if (reserved.length > 0) {
    problems.push(
      `${opts.role}_NOT_PLAIN_JSON: reserved keys at ${pathList(reserved)} cannot be written through api.call.`,
    );
  }
  if (hasNonJsonNumber(value)) {
    problems.push(`${opts.role}_NOT_PLAIN_JSON: non-finite numbers cannot be represented in JSON.`);
  }
  if (!opts.allowEmpty && isEmptyDocument(value)) {
    problems.push(`${opts.role}_EMPTY: the rules document is empty; refusing to edit it.`);
  }
  return problems;
}

export interface RuleEditRequest {
  baseline: unknown;
  patch?: unknown;
  replace?: unknown;
}

/** Proposed document: merge patch applied to the baseline, or the replacement verbatim. */
export function proposeRuleDocument(request: RuleEditRequest): unknown {
  return request.patch !== undefined
    ? applyMergePatch(request.baseline, request.patch)
    : cloneJson(request.replace);
}

/** Upper bounds for a caller-supplied patch/replace document. */
export const MAX_RULE_EDIT_BYTES = 1024 * 1024;
export const MAX_RULE_EDIT_DEPTH = 32;

/** True when `value` nests deeper than `maxDepth` containers (stops early, no full walk). */
function exceedsDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (depth >= maxDepth) return true;
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => exceedsDepth(child, maxDepth, depth + 1));
}

/**
 * Size bound for a caller-supplied rule edit document: at most MAX_RULE_EDIT_DEPTH nested
 * containers and MAX_RULE_EDIT_BYTES of serialised UTF-8 JSON. Depth is checked first so
 * an adversarially deep value never reaches JSON.stringify.
 */
export function ruleEditSizeProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (exceedsDepth(value, MAX_RULE_EDIT_DEPTH)) {
    return `EDIT_TOO_DEEP: nesting exceeds ${MAX_RULE_EDIT_DEPTH} levels.`;
  }
  const bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  return bytes > MAX_RULE_EDIT_BYTES
    ? `EDIT_TOO_LARGE: ${bytes} bytes exceeds ${MAX_RULE_EDIT_BYTES} bytes serialised.`
    : undefined;
}
