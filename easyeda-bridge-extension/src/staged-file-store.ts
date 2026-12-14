/** In-memory store for files staged by sys.stageFile (Stream B owns the chunked upload).
 * Step-0 skeleton: the store exists so the dispatcher can share one instance between
 * sys-file-operations (writer) and every resolveBridgeFile consumer (readers). */

export interface StagedFile {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
}

export interface StagedFileStore {
  /** A completely staged, unexpired file, or undefined. Never returns partial uploads. */
  getStagedFile(id: string): StagedFile | undefined;
  /** Single use: drop the staged file once a consumer has turned it into a File. */
  consumeStagedFile(id: string): void;
}

export function createStagedFileStore(): StagedFileStore {
  const completed = new Map<string, StagedFile>();
  return {
    getStagedFile: (id) => completed.get(id),
    consumeStagedFile: (id) => {
      completed.delete(id);
    },
  };
}
