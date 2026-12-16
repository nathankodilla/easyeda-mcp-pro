/**
 * Whether a native getter value, as the bridge extension serialises it, is an observation.
 *
 * The extension (easyeda-bridge-extension/src/api-introspection.ts) serialises an undefined
 * getter result as null, a throwing getter as an `ERROR: ...` string, and truncated or cyclic
 * values as `[MaxDepth]` / `[Circular]` markers. None of those is observed state: two snapshots
 * that both hide a field never prove it unchanged (review R6 #17). Pure; no bridge access.
 */

const MAX_SCAN_DEPTH = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A serialiser marker string standing in for an unreadable value. */
export function isUnobservableMarker(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (value.startsWith('ERROR:') ||
      value === '[MaxDepth]' ||
      value === '[Circular]' ||
      value.startsWith('[Function '))
  );
}

function containsMarker(value: unknown, depth: number): boolean {
  if (depth > MAX_SCAN_DEPTH) return true;
  if (isUnobservableMarker(value)) return true;
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some((item) => containsMarker(item, depth + 1));
  if (isRecord(value)) return Object.values(value).some((item) => containsMarker(item, depth + 1));
  return false;
}

/**
 * True when value is observed state: present, and neither it nor anything nested inside it is a
 * getter-error, truncation or non-finite marker. A top-level null is observed only for a field
 * that is legitimately nullable (otherwise it is how an undefined getter result arrives).
 * Nested nulls inside an observed structure are data.
 */
export function isObservableValue(value: unknown, nullable = false): boolean {
  if (value === undefined) return false;
  if (value === null) return nullable;
  return !containsMarker(value, 0);
}

/**
 * Equality that counts as proof only when every key is observable in both snapshots and the
 * supplied comparator agrees. `read` maps a requested key to its snapshot value.
 */
export function observedEqual(
  keys: readonly string[],
  read: (state: Record<string, unknown>, key: string) => unknown,
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  options: {
    equal: (key: string, left: unknown, right: unknown) => boolean;
    nullable?: (key: string) => boolean;
  },
): boolean {
  if (keys.length === 0) return false;
  return keys.every((key) => {
    const nullable = options.nullable?.(key) ?? false;
    const left = read(a, key);
    const right = read(b, key);
    return (
      isObservableValue(left, nullable) &&
      isObservableValue(right, nullable) &&
      options.equal(key, left, right)
    );
  });
}
