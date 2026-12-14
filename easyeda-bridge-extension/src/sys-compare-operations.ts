import { normalizeValue } from './api-introspection.js';
import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/** SYS_Tool design comparison (sys.compare). Stream B. */
export interface SysCompareOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  isRecord: (value: unknown) => value is Record<string, unknown>;
}

export interface SysCompareOperations {
  compare(params: Record<string, unknown>): Promise<unknown>;
}

/** Maximum difference items returned per array; longer arrays are cut and flagged. */
export const COMPARE_ITEM_CAP = 500;

/** Kind → native method and the field naming the document in an other-project source. */
const KINDS: Record<string, { method: string; sourceKey?: string }> = {
  netlist: { method: 'SYS_Tool.netlistComparison', sourceKey: 'documentUuid' },
  schematic: { method: 'SYS_Tool.schematicComparison' },
  pcb: { method: 'SYS_Tool.pcbComparison', sourceKey: 'pcbUuid' },
};

export function createSysCompareOperations(
  dependencies: SysCompareOperationDependencies,
): SysCompareOperations {
  const { callFirst, createBridgeError, isRecord } = dependencies;
  const fail = (code: string, message: string, data?: unknown): Error =>
    createBridgeError(
      code,
      message,
      'A failed comparison is not proof of identical designs.',
      data,
    );
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

  function source(value: unknown, sourceKey: string | undefined): unknown {
    if (text(value)) return value;
    if (sourceKey && isRecord(value) && text(value.projectUuid) && text(value[sourceKey])) {
      return { projectUuid: value.projectUuid, [sourceKey]: value[sourceKey] };
    }
    throw fail('INVALID_PARAMS', 'Each compare source must be a uuid or an other-project source.');
  }

  function netlistResult(raw: unknown) {
    if (!Array.isArray(raw)) throw fail('COMPARE_FAILED', 'Netlist comparison returned no list.');
    const differences = raw.slice(0, COMPARE_ITEM_CAP).map((item: Record<string, unknown>) => ({
      type: String(item?.type ?? ''),
      object: String(item?.object ?? ''),
      // d.ts names netlist1Name/netlist2Name; the documented example reads net1/net2.
      netlist1Name: names(item?.netlist1Name ?? item?.net1),
      netlist2Name: names(item?.netlist2Name ?? item?.net2),
    }));
    return { total: raw.length, truncated: raw.length > COMPARE_ITEM_CAP, differences };
  }

  function capArrays(value: unknown, depth: number, state: { truncated: boolean }): unknown {
    if (depth <= 0 || typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) {
      if (value.length > COMPARE_ITEM_CAP) state.truncated = true;
      return value.slice(0, COMPARE_ITEM_CAP).map((item) => capArrays(item, depth - 1, state));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = capArrays(item, depth - 1, state);
    return out;
  }

  function responseResult(raw: unknown) {
    if (!isRecord(raw) || raw.success !== true) {
      const error = isRecord(raw) && isRecord(raw.error) ? raw.error : {};
      throw fail(
        'COMPARE_FAILED',
        `Comparison failed: ${String(error.code ?? 'no success flag')} ${String(error.message ?? '')}`.trim(),
        { nativeCode: typeof error.code === 'string' ? error.code : null },
      );
    }
    const state = { truncated: false };
    const data = capArrays(raw.data, 8, state);
    return { truncated: state.truncated, data: normalizeValue(data, 8, new WeakSet(), false) };
  }

  return {
    async compare(params) {
      const kind = String(params.kind);
      const spec = Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : undefined;
      if (!spec) throw fail('INVALID_PARAMS', 'kind must be netlist, schematic or pcb.');
      const args = [source(params.first, spec.sourceKey), source(params.second, spec.sourceKey)];
      if (kind === 'pcb' && isRecord(params.options)) args.push(params.options);
      const raw = await callFirst([spec.method], ...args);
      return { kind, ...(kind === 'netlist' ? netlistResult(raw) : responseResult(raw)) };
    },
  };
}
