import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/** Copper pour create (pcb.addPour) and fill rebuild (pcb.rebuildPours). Stream A. */
export interface PcbPourOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  /** Native primitive state getter (getState_X / state record), see dispatcher safeGetState. */
  readState: (primitive: unknown, key: string) => unknown;
  extractPrimitiveId: (result: unknown) => string;
  requireActivePcbContext: () => Promise<void>;
  isRecord: (value: unknown) => value is Record<string, unknown>;
}

export interface PcbPourOperations {
  addPour(params: Record<string, unknown>): Promise<unknown>;
  rebuildPours(params: Record<string, unknown>): Promise<unknown>;
}

export function createPcbPourOperations(
  dependencies: PcbPourOperationDependencies,
): PcbPourOperations {
  const unsupported = (method: string): Error =>
    dependencies.createBridgeError(
      'UNSUPPORTED_RUNTIME',
      `${method} is not implemented in this extension build`,
      'Update the EasyEDA bridge extension.',
    );
  return {
    async addPour() {
      throw unsupported('pcb.addPour');
    },
    async rebuildPours() {
      throw unsupported('pcb.rebuildPours');
    },
  };
}
