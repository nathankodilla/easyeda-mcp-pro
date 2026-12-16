import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { isBlobLike } from './binary-result.js';

/**
 * schematic.placeCbbCircuit: fetch a CBB archive with SYS_FileManager.getCbbFileByCbbUuid and
 * place its circuit with SCH_SourcePrimitiveComponent.addCbbCircuitFromFile (pro-api-types
 * 0.4.33). SYS_* is out of api.call's reach, so both run here; the File never leaves the
 * extension. The focused-document guard runs again right before the native write.
 */
export interface SchematicCbbOperationDependencies {
  callFirst: ApiRuntime['callFirst'];
  createBridgeError: BridgeErrorFactory;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  /** assertExpectedDocument(method, params, ...) bound to the dispatcher runtime. */
  assertTarget: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Deadline for the archive fetch; nothing is written when it expires. */
  fileTimeoutMs?: number;
}

export interface SchematicCbbOperations {
  placeCbbCircuit(params: Record<string, unknown>): Promise<unknown>;
}

type Params = Record<string, unknown>;

const METHOD = 'schematic.placeCbbCircuit';
const ID_RE = /^[^\s\0]{1,128}$/;
const NAME_CONFLICT = new Set(['reject', 'rename']);
const DEFAULT_FILE_TIMEOUT_MS = 90_000;
const PLACED_TEXT_FIELDS = ['groupId', 'groupName', 'moduleName', 'cbbUuid', 'landingLibraryUuid'];

interface SourceIdentity {
  projectId: string;
  schematicName: string;
  pageName: string;
}

export function createSchematicCbbOperations(
  dependencies: SchematicCbbOperationDependencies,
): SchematicCbbOperations {
  const { callFirst, createBridgeError, isRecord } = dependencies;
  const fileTimeoutMs = dependencies.fileTimeoutMs ?? DEFAULT_FILE_TIMEOUT_MS;
  const invalid = (message: string): Error =>
    createBridgeError('INVALID_PARAMS', message, 'Check the CBB placement parameters.');
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;

  function id(value: unknown, name: string): string {
    if (typeof value !== 'string' || !ID_RE.test(value)) {
      throw invalid(`${name} must be a 1-128 character identifier.`);
    }
    return value;
  }

  function coordinate(value: unknown, name: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalid(`${name} must be a finite number.`);
    }
    return value;
  }

  function parse(params: Params) {
    if (params.expectedPcbUuid !== undefined) throw invalid('A PCB guard cannot target a page.');
    const nameConflict = params.nameConflict ?? 'reject';
    if (typeof nameConflict !== 'string' || !NAME_CONFLICT.has(nameConflict)) {
      throw invalid('nameConflict must be reject or rename.');
    }
    return {
      pageUuid: id(params.expectedSchematicPageUuid, 'expectedSchematicPageUuid'),
      cbbUuid: id(params.cbbUuid, 'cbbUuid'),
      libraryUuid: id(params.libraryUuid, 'libraryUuid'),
      x: coordinate(params.x, 'x'),
      y: coordinate(params.y, 'y'),
      nameConflict,
    };
  }

  const identityError = (message: string): Error =>
    createBridgeError(
      'CBB_SOURCE_IDENTITY_UNAVAILABLE',
      `${message} Nothing was placed.`,
      'Focus the target schematic page in its project and retry.',
    );

  async function readName(paths: string[], arg: unknown, what: string): Promise<Params> {
    let value: unknown;
    try {
      value = await callFirst(paths, ...(arg === undefined ? [] : [arg]));
    } catch {
      throw identityError(`Could not read the ${what}.`);
    }
    if (!isRecord(value) || !text(value.uuid)) throw identityError(`No ${what} is available.`);
    return value;
  }

  /** ISCH_SourceIdentity: the source API addresses a page by project, schematic and page name. */
  async function sourceIdentity(pageUuid: string): Promise<SourceIdentity> {
    const project = await readName(['DMT_Project.getCurrentProjectInfo'], undefined, 'project');
    const page = await readName(['DMT_Schematic.getSchematicPageInfo'], pageUuid, 'page');
    if (page.uuid !== pageUuid || !text(page.name) || !text(page.parentSchematicUuid)) {
      throw identityError('The pinned page identity could not be verified.');
    }
    const sheet = await readName(
      ['DMT_Schematic.getSchematicInfo'],
      page.parentSchematicUuid,
      'schematic',
    );
    if (sheet.uuid !== page.parentSchematicUuid || !text(sheet.name)) {
      throw identityError('The parent schematic identity could not be verified.');
    }
    return {
      projectId: project.uuid as string,
      schematicName: sheet.name as string,
      pageName: page.name as string,
    };
  }

  const fileError = (message: string): Error =>
    createBridgeError(
      'CBB_FILE_UNAVAILABLE',
      `${message} Nothing was placed.`,
      'Check the CBB UUID, the library UUID and the team module download permission.',
    );

  async function withDeadline<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(fileError(`Fetching the CBB archive took over ${fileTimeoutMs} ms.`)),
        fileTimeoutMs,
      );
    });
    try {
      return await Promise.race([promise, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function fetchArchive(cbbUuid: string, libraryUuid: string): Promise<Blob> {
    let file: unknown;
    try {
      file = await withDeadline(
        callFirst(['SYS_FileManager.getCbbFileByCbbUuid'], cbbUuid, libraryUuid),
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === 'METHOD_NOT_FOUND') throw error;
      if ((error as { code?: unknown }).code === 'CBB_FILE_UNAVAILABLE') throw error;
      throw fileError(`getCbbFileByCbbUuid failed: ${(error as Error)?.message ?? String(error)}.`);
    }
    if (!isBlobLike(file) || file.size === 0) {
      throw fileError('getCbbFileByCbbUuid returned no archive.');
    }
    return file;
  }

  function placedValue(value: Params): Params {
    const ids = Array.isArray(value.primitiveIds)
      ? value.primitiveIds.filter((item): item is string => typeof item === 'string')
      : [];
    const out: Params = { primitiveIds: ids };
    for (const key of PLACED_TEXT_FIELDS) {
      if (typeof value[key] === 'string') out[key] = value[key];
    }
    return out;
  }

  /** TSCH_SourceResult: { ok: true, value } | { ok: false, error: { code, message } }. */
  function normalizeResult(raw: unknown): Params {
    if (isRecord(raw) && raw.ok === true && isRecord(raw.value)) {
      return { placed: true, value: placedValue(raw.value) };
    }
    if (isRecord(raw) && raw.ok === false && isRecord(raw.error) && text(raw.error.code)) {
      const message = raw.error.message;
      return {
        placed: false,
        sourceError: {
          code: raw.error.code,
          message: typeof message === 'string' ? message.slice(0, 500) : '',
        },
      };
    }
    throw createBridgeError(
      'NATIVE_RESULT_INVALID',
      'addCbbCircuitFromFile returned no source result envelope; the outcome is unknown.',
      'Read the schematic page back before any retry.',
    );
  }

  return {
    async placeCbbCircuit(params) {
      const request = parse(params);
      const identity = await sourceIdentity(request.pageUuid);
      const file = await fetchArchive(request.cbbUuid, request.libraryUuid);
      // Focus may have moved while the archive downloaded: guard again just before the write.
      await dependencies.assertTarget(METHOD, params);
      const raw = await callFirst(['SCH_SourcePrimitiveComponent.addCbbCircuitFromFile'], {
        ...identity,
        source: file,
        x: request.x,
        y: request.y,
        libraryUuid: request.libraryUuid,
        cbbUuid: request.cbbUuid,
        nameConflict: request.nameConflict,
      });
      return {
        ...normalizeResult(raw),
        sourceIdentity: { schematicName: identity.schematicName, pageName: identity.pageName },
        archive: { byteLength: file.size },
      };
    },
  };
}
