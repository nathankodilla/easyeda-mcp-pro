import { normalizeValue } from './api-introspection.js';
import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { isBlobLike, type BinaryResultNormalizer } from './binary-result.js';
import { canonicalBase64Length, resolveBridgeFile } from './bridge-file.js';
import { STAGED_FILE_LIMITS, type StagedFileStore } from './staged-file-store.js';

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

type Params = Record<string, unknown>;
type FileCtor = new (bits: BlobPart[], name: string, options?: FilePropertyBag) => File;

const FM = 'SYS_FileManager.';
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHA_RE = /^[0-9a-fA-F]{64}$/;
const SAVE_TO_OPERATIONS = ['New Project', 'Existing Project'];
const CONVERTERS: Record<string, string> = {
  altium: 'SYS_FormatConversion.convertAltiumDesignerLibrariesToEasyEDASingleFile',
  disa: 'SYS_FormatConversion.convertDisaLibrariesToEasyEDASingleFile',
};
const PROJECT_TYPES = ['epro', 'epro2'];
const LIBRARY_TYPES = ['elibz', 'elibz2'];

interface ExportSpec {
  method: string;
  types: string[];
  args: (p: Params, ids: () => string | string[], id: () => string) => unknown[];
}

const documentSpec = (method: string): ExportSpec => ({
  method,
  types: PROJECT_TYPES,
  // Native (fileName, password, fileType): the password slot is always left empty.
  args: (p) => [p.fileName, undefined, p.fileType],
});
const librarySpec = (method: string): ExportSpec => ({
  method,
  types: LIBRARY_TYPES,
  args: (p, ids) => [ids(), p.libraryUuid, p.fileType],
});

const EXPORT_SPECS: Record<string, ExportSpec> = {
  project: documentSpec('getProjectFile'),
  document: documentSpec('getDocumentFile'),
  schematic: documentSpec('getSchematicFile'),
  project_by_uuid: {
    method: 'getProjectFileByProjectUuid',
    types: PROJECT_TYPES,
    args: (p, _ids, id) => [id(), p.fileName, undefined, p.fileType],
  },
  device: librarySpec('getDeviceFileByDeviceUuid'),
  symbol: librarySpec('getSymbolFileBySymbolUuid'),
  footprint: librarySpec('getFootprintFileByFootprintUuid'),
  panel_library: librarySpec('getPanelLibraryFileByPanelLibraryUuid'),
  cbb: {
    method: 'getCbbFileByCbbUuid',
    types: PROJECT_TYPES,
    args: (p, _ids, id) => [
      id(),
      p.libraryUuid,
      {
        fileName: p.fileName,
        fileType: p.fileType,
        templateSchematicUuid: p.templateSchematicUuid,
        templatePcbUuid: p.templatePcbUuid,
      },
    ],
  },
};

function trimTrailing(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

export function createSysFileOperations(
  dependencies: SysFileOperationDependencies,
): SysFileOperations {
  const { callFirst, createBridgeError, isRecord, stagedFileStore: store } = dependencies;
  const fail = (code: string, message: string): Error =>
    createBridgeError(code, message, 'Check the sys.* parameters; do not retry imports blindly.');
  const pick = (key: string): unknown =>
    dependencies.getGlobal()?.[key] ?? (globalThis as Record<string, unknown>)[key];
  const json = (value: unknown, depth = 6) => normalizeValue(value, depth, new WeakSet(), false);
  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;
  const need = (value: unknown, name: string): string => {
    const text = str(value);
    if (!text) throw fail('INVALID_PARAMS', `${name} is required.`);
    return text;
  };
  const record = (value: unknown): Params | undefined => (isRecord(value) ? value : undefined);

  function decode(base64: unknown): Uint8Array {
    const atob = pick('atob') as ((s: string) => string) | undefined;
    const length = typeof base64 === 'string' ? canonicalBase64Length(base64) : undefined;
    if (!length || typeof atob !== 'function') {
      throw fail('INVALID_PARAMS', 'dataBase64 must be non-empty canonical base64.');
    }
    if (length > dependencies.getBridgeMaxPayloadSize()) {
      throw fail('PAYLOAD_TOO_LARGE', 'Chunk exceeds the bridge payload size.');
    }
    return Uint8Array.from(atob(base64 as string), (c) => c.charCodeAt(0));
  }

  function fileOf(ref: unknown): File {
    return resolveBridgeFile(ref, {
      getStagedFile: (id) => store.getStagedFile(id),
      consumeStagedFile: (id) => store.consumeStagedFile(id),
      FileCtor: pick('File') as FileCtor | undefined,
      createBridgeError,
      maxBytes: STAGED_FILE_LIMITS.maxBytes,
    });
  }

  function converter(from: unknown): string {
    const path =
      typeof from === 'string' && Object.prototype.hasOwnProperty.call(CONVERTERS, from)
        ? CONVERTERS[from]
        : '';
    if (!path) throw fail('INVALID_PARAMS', 'convertFrom must be altium or disa.');
    return path;
  }

  async function convert(file: File, path: string): Promise<File> {
    const out = await callFirst([path], file);
    if (!isBlobLike(out) || out.size === 0) {
      throw fail('CONVERSION_FAILED', 'Library conversion returned no file.');
    }
    const name = str((out as File).name) ?? 'converted.elibz2';
    const Ctor = pick('File') as FileCtor | undefined;
    if ((out as File).name || typeof Ctor !== 'function') return out as File;
    return new Ctor([out], name, { type: out.type });
  }

  const fileMeta = (file: File) => ({
    fileName: file.name,
    byteLength: file.size,
    mimeType: file.type,
  });

  function saveTarget(value: unknown): Params | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value) || !SAVE_TO_OPERATIONS.includes(value.operation as string)) {
      throw fail('INVALID_PARAMS', 'saveTo.operation must be New Project or Existing Project.');
    }
    return value;
  }

  async function readProject(uuid: string): Promise<unknown> {
    try {
      return json(await callFirst(['DMT_Project.getProjectInfo'], uuid), 3);
    } catch {
      return null;
    }
  }

  function exportArgs(spec: ExportSpec, params: Params): unknown[] {
    if (params.fileType !== undefined && !spec.types.includes(params.fileType as string)) {
      throw fail('INVALID_PARAMS', `fileType must be one of ${spec.types.join(', ')}.`);
    }
    const id = () => need(params.uuid, 'uuid');
    const ids = (): string | string[] => {
      const list = params.uuids;
      if (!Array.isArray(list)) return id();
      if (list.length === 0 || !list.every((item) => str(item))) {
        throw fail('INVALID_PARAMS', 'uuids must be non-empty strings.');
      }
      return list as string[];
    };
    return trimTrailing(spec.args(params, ids, id));
  }

  return {
    async stageFile(params) {
      const uploadId = params.uploadId;
      if (typeof uploadId !== 'string' || !ID_RE.test(uploadId)) {
        throw fail('INVALID_PARAMS', 'uploadId must be 1-128 characters of [A-Za-z0-9_-].');
      }
      if (params.abort === true) return { uploadId, aborted: store.abort(uploadId) };
      const { seq, total, totalBytes, fileName, mimeType, sha256 } = params;
      if (!Number.isSafeInteger(seq) || (seq as number) < 0) {
        throw fail('INVALID_PARAMS', 'seq must be a non-negative integer.');
      }
      if (sha256 !== undefined && (typeof sha256 !== 'string' || !SHA_RE.test(sha256))) {
        throw fail('INVALID_PARAMS', 'sha256 must be 64 hex characters.');
      }
      return store.stageChunk({
        uploadId,
        seq: seq as number,
        total: total as number,
        totalBytes: totalBytes as number,
        fileName: need(fileName, 'fileName'),
        mimeType: need(mimeType, 'mimeType'),
        bytes: decode(params.dataBase64),
        ...(sha256 ? { sha256: sha256 as string } : {}),
      });
    },

    async importProject(params) {
      const saveTo = saveTarget(params.saveTo);
      const file = fileOf(params.file);
      if (params.dryRun === true) {
        return { dryRun: true, info: json(await callFirst([FM + 'extractProjectInfo'], file)) };
      }
      const args = trimTrailing([
        file,
        str(params.fileType),
        record(params.props),
        saveTo,
        record(params.librariesImport),
      ]);
      const project = json(await callFirst([FM + 'importProjectByProjectFile'], ...args), 3);
      const uuid = isRecord(project) ? str(project.uuid) : undefined;
      return { project: project ?? null, readBack: uuid ? await readProject(uuid) : null };
    },

    async importLibrary(params) {
      const libraryUuid = str(params.libraryUuid);
      const projectUuid = str(params.projectUuid);
      if (!libraryUuid === !projectUuid) {
        throw fail('INVALID_PARAMS', 'Provide exactly one of libraryUuid or projectUuid.');
      }
      const path = params.convertFrom === undefined ? '' : converter(params.convertFrom);
      let file = fileOf(params.file);
      if (params.dryRun === true) {
        return { dryRun: true, info: json(await callFirst([FM + 'extractLibInfo'], file)) };
      }
      if (path) file = await convert(file, path);
      const result = libraryUuid
        ? await callFirst([FM + 'importLibrary'], libraryUuid, file)
        : await callFirst([FM + 'importLibraryByProjectUuid'], projectUuid, file);
      return { result: json(result, 4) ?? null, converted: fileMeta(file) };
    },

    async convertLibrary(params) {
      const path = converter(params.from);
      const converted = await convert(fileOf(params.file), path);
      return {
        converted: fileMeta(converted),
        info: json(await callFirst([FM + 'extractLibInfo'], converted)),
      };
    },

    async exportFile(params) {
      if ('password' in params) throw fail('INVALID_PARAMS', 'Encrypted export is not supported.');
      const kind = String(params.kind);
      const spec = Object.prototype.hasOwnProperty.call(EXPORT_SPECS, kind)
        ? EXPORT_SPECS[kind]
        : undefined;
      if (!spec) throw fail('INVALID_PARAMS', `Unknown export kind: ${kind}.`);
      const file = await callFirst([FM + spec.method], ...exportArgs(spec, params));
      if (!isBlobLike(file) || file.size === 0) {
        throw fail('EXPORT_EMPTY', `${spec.method} returned no file.`);
      }
      const extension = str(params.fileType) ?? spec.types[0];
      return dependencies.normalizeBinaryResult(file, `${kind}.${extension}`);
    },
  };
}
