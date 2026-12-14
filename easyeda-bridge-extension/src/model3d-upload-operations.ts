import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/** 3D model upload into a library (LIB_3DModel.create needs a Blob/File built here). */
export interface Model3dUploadOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  readFirstPath: ApiRuntime['readFirstPath'];
  createBridgeError: BridgeErrorFactory;
  /** Global object used to resolve File/Blob/atob constructors (toolkit.getGlobal + globalThis). */
  getGlobal: () => Record<string, unknown> | null;
  getBridgeMaxPayloadSize: () => number;
  isRecord: (value: unknown) => value is Record<string, unknown>;
}

export interface Model3dUploadOperations {
  upload(params: Record<string, unknown>): Promise<unknown>;
}

export function createModel3dUploadOperations(
  dependencies: Model3dUploadOperationDependencies,
): Model3dUploadOperations {
  return {
    async upload() {
      throw dependencies.createBridgeError(
        'UNSUPPORTED_RUNTIME',
        'library.upload3dModel is not implemented in this extension build',
        'Update the EasyEDA bridge extension.',
      );
    },
  };
}
