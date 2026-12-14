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

export function createSysCompareOperations(
  dependencies: SysCompareOperationDependencies,
): SysCompareOperations {
  return {
    async compare() {
      throw dependencies.createBridgeError(
        'UNSUPPORTED_RUNTIME',
        'sys.compare is not implemented in this extension build',
        'Update the EasyEDA bridge extension.',
      );
    },
  };
}
