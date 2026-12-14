/**
 * Native `api.call` path policy shared by every bridge backend.
 *
 * This is a faithful port of `isAllowedApiPath` / `normalizeApiClassName` /
 * `withClassNameVariants` in easyeda-bridge-extension/src/api-introspection.ts. The extension
 * bundle and the server compile from separate roots, so the logic is replicated rather than
 * imported; tests/unit/bridge/api-path-policy-parity.test.ts runs one table of paths through
 * both implementations and must stay green whenever either side changes.
 *
 * Only the EasyEDA document/editor classes (DMT_ / SCH_ / PCB_ / LIB_, upper- or lower-case
 * prefix) are reachable, as exactly `Class.method`. SYS_* (file system, shell, network, ...)
 * and prototype-walking names are refused.
 */

const API_CLASS_PREFIXES = ['DMT_', 'SCH_', 'PCB_', 'LIB_'] as const;
const DENIED_API_METHODS = new Set([
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
]);

/**
 * The same policy as a single regular expression, for MCP input schemas (defence in depth;
 * it survives JSON-schema export where a refinement would not).
 */
export const ALLOWED_API_PATH_PATTERN =
  /^(?:DMT|SCH|PCB|LIB|dmt|sch|pcb|lib)_[A-Za-z0-9]+\.(?!(?:constructor|prototype)$)[A-Za-z]\w*$/;

export function normalizeApiClassName(className: string): string {
  const match = /^([a-z]+)_(.+)$/.exec(className);
  if (!match?.[1] || !match[2]) return className;
  return `${match[1].toUpperCase()}_${match[2]}`;
}

export function isAllowedApiClassName(className: string): boolean {
  const normalizedClassName = normalizeApiClassName(className);
  return API_CLASS_PREFIXES.some((prefix) => normalizedClassName.startsWith(prefix));
}

export function isAllowedApiPath(path: string): boolean {
  const parts = path.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const [className, methodName] = parts;
  if (DENIED_API_METHODS.has(methodName) || methodName.startsWith('__')) return false;
  if (!/^[A-Za-z]+_[A-Za-z0-9]+$/.test(className)) return false;
  if (!/^[A-Za-z]\w*$/.test(methodName)) return false;
  return isAllowedApiClassName(className);
}

/** `PCB_X.m` → [`PCB_X.m`, `pcb_X.m`]; `pcb_X.m` → [`pcb_X.m`, `PCB_X.m`]. */
export function withClassNameVariants(paths: readonly string[]): string[] {
  const variants: string[] = [];
  for (const path of paths) {
    variants.push(path);
    const parts = path.split('.');
    const className = parts[0];
    if (!className) continue;
    const rest = parts.slice(1).join('.');
    const suffix = rest ? `.${rest}` : '';
    const lower = /^([a-z]+)_(.+)$/.exec(className);
    const upper = /^([A-Z]+)_(.+)$/.exec(className);
    if (lower?.[1] && lower[2]) variants.push(`${lower[1].toUpperCase()}_${lower[2]}${suffix}`);
    if (upper?.[1] && upper[2]) variants.push(`${upper[1].toLowerCase()}_${upper[2]}${suffix}`);
  }
  return [...new Set(variants)];
}
