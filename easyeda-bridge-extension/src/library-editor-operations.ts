import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/** Footprint/symbol editor reads and writes. Library editor tabs are neither PCB
 * nor schematic documents, so these routes never take the PCB/schematic guards. */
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

export function createLibraryEditorOperations(
  dependencies: LibraryEditorOperationDependencies,
): LibraryEditorOperations {
  const unsupported = async (method: string): Promise<never> => {
    throw dependencies.createBridgeError(
      'UNSUPPORTED_RUNTIME',
      `${method} is not implemented in this extension build`,
      'Update the EasyEDA bridge extension.',
    );
  };
  return {
    editorState: () => unsupported('library.editorState'),
    editorApply: () => unsupported('library.editorApply'),
  };
}
