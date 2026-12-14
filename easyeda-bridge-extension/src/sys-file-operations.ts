import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import type { BinaryResultNormalizer } from './binary-result.js';
import type { StagedFileStore } from './staged-file-store.js';

/** SYS_FileManager-style imports/exports with fixed native paths (sys.*). Stream B. */
export interface SysFileOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  /** Shared store written by sys.stageFile and read via resolveBridgeFile. */
  stagedFileStore: StagedFileStore;
  /** Payload-budgeted File/Blob → {base64,...} normalizer (createBinaryResultNormalizer). */
  normalizeBinaryResult: BinaryResultNormalizer;
  /** Global object used to resolve File/Blob/crypto (toolkit.getGlobal + globalThis). */
  getGlobal: () => Record<string, unknown> | null;
  getBridgeMaxPayloadSize: () => number;
}

export interface SysFileOperations {
  stageFile(params: Record<string, unknown>): Promise<unknown>;
  importProject(params: Record<string, unknown>): Promise<unknown>;
  importLibrary(params: Record<string, unknown>): Promise<unknown>;
  convertLibrary(params: Record<string, unknown>): Promise<unknown>;
  exportFile(params: Record<string, unknown>): Promise<unknown>;
}

export function createSysFileOperations(
  dependencies: SysFileOperationDependencies,
): SysFileOperations {
  const unsupported = (method: string): Error =>
    dependencies.createBridgeError(
      'UNSUPPORTED_RUNTIME',
      `${method} is not implemented in this extension build`,
      'Update the EasyEDA bridge extension.',
    );
  return {
    async stageFile() {
      throw unsupported('sys.stageFile');
    },
    async importProject() {
      throw unsupported('sys.importProject');
    },
    async importLibrary() {
      throw unsupported('sys.importLibrary');
    },
    async convertLibrary() {
      throw unsupported('sys.convertLibrary');
    },
    async exportFile() {
      throw unsupported('sys.exportFile');
    },
  };
}
