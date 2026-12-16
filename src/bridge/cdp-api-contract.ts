/**
 * The extension's `api.call` argument/result contract, replicated for the CDP bridge.
 *
 * The extension (easyeda-bridge-extension/src/api-runtime.ts + api-introspection.ts +
 * binary-result*.ts) materializes `{$polygon}` / `{$complexPolygon}` tagged arguments with
 * PCB_MathPolygon, materializes `{$file}` into a File, and normalizes results: getter-based
 * primitives are expanded through their `getState_*` accessors into `.state`, depth is
 * bounded, and Blob/File results become a budgeted base64 `{$file}` payload. The extension
 * bundle and the server compile from separate roots, so the logic is replicated here rather
 * than imported (tests/unit/bridge/cdp-manager-api-contract.test.ts covers it).
 *
 * Over CDP:
 *  - argument tags are validated before anything is sent (BRIDGE_REQUEST_INVALID, not sent);
 *  - `{$file}` is refused: file staging and inline File construction belong to the extension;
 *  - polygon tags are materialized in the page with the same native builders;
 *  - results are normalized in the page by {@link CDP_API_PAGE_HELPERS}.
 */

/** Refused before Runtime.evaluate: nothing reached EasyEDA (a not-sent code). */
export function cdpRequestInvalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'BRIDGE_REQUEST_INVALID' });
}

/**
 * Method names reviewed as read-only for the CDP `api.call` write gate (codex-r3 #2).
 *
 * `api.call` reaches every DMT_/SCH_/PCB_/LIB_ `Class.method`, so it is gated like the mapped
 * CDP writes: only these reviewed read shapes run while EASYEDA_CDP_ALLOW_WRITES is unset, and
 * every other path (create/modify/delete/save/import/begin..., or anything unrecognized) must
 * pass the mapped-write gate before Runtime.evaluate. Accepted method names: exactly
 * `get` / `getAll`, or a `get` / `is` / `list` prefix followed by an upper-case letter or digit
 * (getAllPrimitiveId, getCurrentDocumentInfo, get3DFile, isLibNotReadyError, ...).
 *
 * Reviewed exceptions in pro-api-types-0.4.33.d.ts: `PCB_ManufactureData` /
 * `SCH_ManufactureData` `get*OrderUrl` silently auto-confirm an order and generate order data
 * before returning the order page URL, so they stay behind the write gate.
 */
const CDP_READ_ONLY_METHOD_RE = /^(?:get|getAll|(?:get|is|list)[A-Z0-9]\w*)$/;
const CDP_READ_LIKE_WRITE_METHOD_RE = /OrderUrl$/;

/** True for an api.call `Class.method` path whose method is a reviewed read-only shape. */
export function isCdpReadOnlyApiPath(path: string): boolean {
  const parts = path.split('.');
  const method = parts.length === 2 ? parts[1] : undefined;
  if (!method) return false;
  return CDP_READ_ONLY_METHOD_RE.test(method) && !CDP_READ_LIKE_WRITE_METHOD_RE.test(method);
}

/**
 * Pre-send refusal for a CDP write while EASYEDA_CDP_ALLOW_WRITES is not `true`. The code is
 * BRIDGE_REQUEST_INVALID (a recognized not-sent code), so callers classify it as not attempted.
 */
export function cdpWritesDisabled(method: string): Error {
  return Object.assign(
    new Error(
      `CDP mapped write method "${method}" requires EASYEDA_CDP_ALLOW_WRITES=true. Use only on a disposable EasyEDA test project.`,
    ),
    { code: 'BRIDGE_REQUEST_INVALID', data: { reason: 'CDP_WRITES_DISABLED' } },
  );
}

/**
 * Native schematic text deletion stays disabled, as in the extension's apiCall
 * (system-api-operations.ts): neither API is enabled until a disposable-project cold-reopen
 * test proves persistence. Same case-insensitive exact match and code; refused before
 * sending, and UNSUPPORTED_RUNTIME classifies as not attempted.
 */
const BLOCKED_API_PATHS = new Set(['sch_primitivetext.delete', 'sch_sourceprimitivetext.remove']);

export function assertCdpApiPathSupported(path: string): void {
  if (!BLOCKED_API_PATHS.has(path.toLowerCase())) return;
  throw Object.assign(
    new Error('Native schematic text deletion is not durably verified on this runtime'),
    {
      code: 'UNSUPPORTED_RUNTIME',
      suggestion:
        'Use EasyEDA GUI Delete and Ctrl+S, then close and reopen to verify. Keep native API deletion disabled until disposable-project persistence acceptance passes.',
    },
  );
}

/** Same bound as the extension's clampApiResultDepth. */
export function clampCdpApiResultDepth(depth: unknown): number {
  return Number.isInteger(depth) ? Math.max(1, Math.min(16, depth as number)) : 5;
}

/** Fraction of BRIDGE_MAX_PAYLOAD_SIZE a binary result may use (extension parity). */
const BINARY_RESULT_SAFETY_MARGIN = 0.6;

export function cdpBinaryResultBudget(maxPayloadSize: number): number {
  return Math.floor(maxPayloadSize * BINARY_RESULT_SAFETY_MARGIN);
}

const POLYGON_TAGS = ['$polygon', '$complexPolygon'] as const;
const MAX_ARGUMENT_DEPTH = 32;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns true for a valid polygon tag; throws for refused or malformed tags. */
function checkTaggedRecord(value: JsonRecord, argumentPath: string): boolean {
  if ('$file' in value) {
    throw cdpRequestInvalid(
      `$file arguments are not supported over the CDP bridge (${argumentPath}). Use the EasyEDA bridge extension for file inputs.`,
    );
  }
  if ('__class' in value || '__methods' in value) {
    throw cdpRequestInvalid(
      `Serialized EasyEDA API descriptors cannot be used as call arguments (${argumentPath}). Pass plain JSON values or an explicit {$polygon: [...]} / {$complexPolygon: [...]} tagged argument.`,
    );
  }
  const tags = POLYGON_TAGS.filter((tag) => tag in value);
  const [tag] = tags;
  if (tag === undefined) return false;
  if (tags.length > 1) {
    throw cdpRequestInvalid(`Polygon argument has conflicting tags (${argumentPath}).`);
  }
  if (Object.keys(value).length !== 1) {
    throw cdpRequestInvalid(
      `Tagged polygon arguments cannot contain extra fields (${argumentPath}).`,
    );
  }
  if (!Array.isArray(value[tag])) {
    throw cdpRequestInvalid(`${tag} must contain an array (${argumentPath}).`);
  }
  return true;
}

/**
 * Validate api.call arguments against the extension's tagged-argument contract before
 * anything is sent. Polygon tags pass (they are materialized in the page); `$file`,
 * serialized descriptors and malformed tags are refused.
 */
export function assertCdpApiArguments(value: unknown, argumentPath = 'args', depth = 0): void {
  if (depth > MAX_ARGUMENT_DEPTH) {
    throw cdpRequestInvalid(`api.call arguments are nested too deeply (${argumentPath}).`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertCdpApiArguments(item, `${argumentPath}[${index}]`, depth + 1);
    });
    return;
  }
  if (!isRecord(value) || checkTaggedRecord(value, argumentPath)) return;
  for (const [key, nested] of Object.entries(value)) {
    assertCdpApiArguments(nested, `${argumentPath}.${key}`, depth + 1);
  }
}

/**
 * Page-side helpers, evaluated inside the api.call expression. They expect `resolve`
 * (class-variant lookup over the eda/EDA/api roots) to be in scope and define:
 *  - `materializeArg(value, builders)`: replaces validated polygon tags with native polygons;
 *  - `normalizeResult(value, depth, includeMethods)`: the extension's normalizeValue;
 *  - `binaryResult(blob, fallbackName, budget)`: Blob/File → `{$file}` within the budget.
 * Failures throw `{ __easyedaBridgeError }`, which the expression returns as its result.
 */
export const CDP_API_PAGE_HELPERS = `
  const bridgeFail = (code, message, data) => {
    throw { __easyedaBridgeError: { code, message, data } };
  };
  const materializeArg = async (value, builders) => {
    if (Array.isArray(value)) {
      const output = [];
      for (const item of value) output.push(await materializeArg(item, builders));
      return output;
    }
    if (value === null || typeof value !== 'object') return value;
    const keys = Object.keys(value);
    const tag = keys.length === 1 && Object.prototype.hasOwnProperty.call(builders, keys[0]) ? keys[0] : undefined;
    if (tag) {
      const builder = resolve(builders[tag]);
      if (!builder) bridgeFail('METHOD_NOT_FOUND', 'No EasyEDA API implementation found for ' + builders[tag][0]);
      const polygon = await builder.fn.call(builder.owner, value[tag]);
      if (polygon === undefined || polygon === null) {
        bridgeFail('INVALID_PARAMS', 'EasyEDA could not build a polygon from the ' + tag + ' argument; call refused.');
      }
      return polygon;
    }
    const output = {};
    for (const key of keys) {
      // defineProperty keeps a "__proto__" key as data instead of a prototype assignment.
      Object.defineProperty(output, key, { value: await materializeArg(value[key], builders), enumerable: true, writable: true, configurable: true });
    }
    return output;
  };
  const readMember = (source, key) => {
    try { return source[key]; } catch { return undefined; }
  };
  const propertyNames = (value) => {
    const names = [];
    let cursor = value;
    let depth = 0;
    while (cursor !== null && typeof cursor === 'object' && cursor !== Object.prototype && depth < 8) {
      try { names.push(...Object.getOwnPropertyNames(cursor)); } catch { break; }
      try { cursor = Object.getPrototypeOf(cursor); } catch { break; }
      depth += 1;
    }
    return Array.from(new Set(names)).filter((name) => !['length', 'name', 'prototype', 'constructor'].includes(name));
  };
  const functionNames = (value) => propertyNames(value).filter((name) => typeof readMember(value, name) === 'function');
  const normalizeState = (value, names, depth, seen, includeMethods) => {
    const state = {};
    for (const getterName of names.filter((name) => name.startsWith('getState_'))) {
      const key = getterName.slice('getState_'.length);
      try {
        state[key] = normalizeResult(readMember(value, getterName).call(value), depth - 1, includeMethods, seen);
      } catch (error) {
        state[key] = 'ERROR: ' + String(error);
      }
    }
    return Object.keys(state).length > 0 ? state : undefined;
  };
  const normalizeRecord = (value, depth, seen, includeMethods) => {
    const output = {};
    const ctor = readMember(value, 'constructor');
    const ctorName = ctor && ctor.name;
    if (ctorName && ctorName !== 'Object') output.__class = ctorName;
    const names = functionNames(value);
    const state = normalizeState(value, names, depth, seen, includeMethods);
    if (state) output.state = state;
    if (includeMethods && names.length > 0) output.__methods = names;
    for (const key of Object.keys(value)) {
      const member = readMember(value, key);
      if (!includeMethods && (key === '__methods' || typeof member === 'function')) continue;
      output[key] = normalizeResult(member, depth - 1, includeMethods, seen);
    }
    return output;
  };
  const normalizeResult = (value, depth, includeMethods, seen = new WeakSet()) => {
    if (value === null || value === undefined) return null;
    const type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') return value;
    if (type === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
    if (type === 'bigint' || type === 'symbol') return value.toString();
    if (seen.has(value)) return '[Circular]';
    if (depth <= 0) return '[MaxDepth]';
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => normalizeResult(item, depth - 1, includeMethods, seen));
      return normalizeRecord(value, depth, seen, includeMethods);
    } finally {
      seen.delete(value);
    }
  };
  const isBlobLike = (value) => value !== null && typeof value === 'object' && typeof value.arrayBuffer === 'function';
  const MIME_TYPES = { pdf: 'application/pdf', zip: 'application/zip', csv: 'text/csv', txt: 'text/plain', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', json: 'application/json' };
  const binaryResult = async (blob, fallbackName, budget) => {
    const fileName = (typeof blob.name === 'string' && blob.name) || fallbackName;
    const tooLarge = (size) => bridgeFail('PAYLOAD_TOO_LARGE', '"' + fileName + '" is ' + size + ' bytes, which exceeds the safe transport budget (' + budget + ' bytes).');
    if (typeof blob.size === 'number' && blob.size > budget) tooLarge(blob.size);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > budget) tooLarge(bytes.length);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const extension = fileName.split('.').pop().toLowerCase();
    return {
      base64: btoa(binary),
      mimeType: blob.type || (Object.prototype.hasOwnProperty.call(MIME_TYPES, extension) ? MIME_TYPES[extension] : 'application/octet-stream'),
      fileName,
      byteLength: bytes.length,
    };
  };
`;
