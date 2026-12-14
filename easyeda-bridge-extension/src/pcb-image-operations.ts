import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import type { StagedFile } from './staged-file-store.js';

/** PCB image placement (pcb.addImage) from a resolveBridgeFile reference. Stream A. */
export interface PcbImageOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  readState: (primitive: unknown, key: string) => unknown;
  extractPrimitiveId: (result: unknown) => string;
  requireActivePcbContext: () => Promise<void>;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  /** Shared staged-file store accessors; pass both to resolveBridgeFile. */
  getStagedFile: (id: string) => StagedFile | undefined;
  consumeStagedFile: (id: string) => void;
  /** Global object used to resolve File/Blob constructors (toolkit.getGlobal + globalThis). */
  getGlobal: () => Record<string, unknown> | null;
  getBridgeMaxPayloadSize: () => number;
}

export interface PcbImageOperations {
  addImage(params: Record<string, unknown>): Promise<unknown>;
}

export function createPcbImageOperations(
  dependencies: PcbImageOperationDependencies,
): PcbImageOperations {
  return {
    async addImage() {
      throw dependencies.createBridgeError(
        'UNSUPPORTED_RUNTIME',
        'pcb.addImage is not implemented in this extension build',
        'Update the EasyEDA bridge extension.',
      );
    },
  };
}
