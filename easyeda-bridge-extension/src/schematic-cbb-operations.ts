import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';

/**
 * schematic.placeCbbCircuit: fetch a CBB archive with SYS_FileManager.getCbbFileByCbbUuid and
 * place its circuit with SCH_SourcePrimitiveComponent.addCbbCircuitFromFile (pro-api-types
 * 0.4.33). SYS_* is out of api.call's reach, so both run here; the File never leaves the
 * extension. Right before the native write the focused-document guard runs again and the
 * name-based source identity (project, schematic, page) is re-resolved against the pinned page.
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
/** ISCH_SourcePrimitiveComponentCbbCircuitResult (d.ts ~52454): every field is required. */
const PLACED_ID_FIELDS = ['groupId', 'cbbUuid', 'landingLibraryUuid'];
const PLACED_NAME_FIELDS = ['groupName', 'moduleName'];
const MAX_NAME_LENGTH = 256;
/** ISCH_SourcePrimitiveComponentCbbFromFileOptions.source: a File holding an .epro/.epro2. */
const ARCHIVE_NAME_RE = /\.epro2?$/i;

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
    const project = params.expectedProjectUuid;
    return {
      pageUuid: id(params.expectedSchematicPageUuid, 'expectedSchematicPageUuid'),
      projectUuid: project === undefined ? undefined : id(project, 'expectedProjectUuid'),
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
  async function sourceIdentity(
    pageUuid: string,
    projectUuid: string | undefined,
  ): Promise<SourceIdentity> {
    const project = await readName(['DMT_Project.getCurrentProjectInfo'], undefined, 'project');
    if (projectUuid !== undefined && project.uuid !== projectUuid) {
      throw identityError('The current project is not the pinned project.');
    }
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

  /** The source names are re-read just before the write: a rename must never retarget it. */
  async function confirmIdentity(
    first: SourceIdentity,
    pageUuid: string,
    projectUuid: string | undefined,
  ): Promise<SourceIdentity> {
    const now = await sourceIdentity(pageUuid, projectUuid);
    if (
      now.projectId !== first.projectId ||
      now.schematicName !== first.schematicName ||
      now.pageName !== first.pageName
    ) {
      throw identityError('The pinned page identity changed while the archive downloaded.');
    }
    return now;
  }

  function isArchiveFile(value: unknown): value is File {
    return (
      typeof File === 'function' &&
      value instanceof File &&
      ARCHIVE_NAME_RE.test(value.name) &&
      value.size > 0
    );
  }

  async function fetchArchive(cbbUuid: string, libraryUuid: string): Promise<File> {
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
    if (!isArchiveFile(file)) {
      throw fileError('getCbbFileByCbbUuid returned no non-empty .epro/.epro2 File.');
    }
    return file;
  }

  const resultInvalid = (message: string): Error =>
    createBridgeError(
      'NATIVE_RESULT_INVALID',
      `addCbbCircuitFromFile ${message}; the outcome is unknown.`,
      'Read the schematic page back before any retry.',
    );

  function primitiveIds(value: unknown): string[] {
    const ids = Array.isArray(value) ? value : [];
    const valid = ids.every((item) => typeof item === 'string' && ID_RE.test(item));
    if (ids.length === 0 || !valid || new Set(ids).size !== ids.length) {
      throw resultInvalid('returned missing, malformed or duplicate primitive ids');
    }
    return ids as string[];
  }

  /** The whole circuit result, validated: a malformed id or field rejects it, never filtered. */
  function placedValue(value: Params): Params {
    const out: Params = { primitiveIds: primitiveIds(value.primitiveIds) };
    for (const key of [...PLACED_ID_FIELDS, ...PLACED_NAME_FIELDS]) {
      const field = value[key];
      const valid = PLACED_ID_FIELDS.includes(key)
        ? typeof field === 'string' && ID_RE.test(field)
        : text(field) !== undefined && (field as string).length <= MAX_NAME_LENGTH;
      if (!valid) throw resultInvalid(`returned no valid ${key}`);
      out[key] = field;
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

  /**
   * The module must land in the project the write addressed (d.ts: landingLibraryUuid is the
   * project). Checked here, before returning, against the re-resolved project identity, and
   * that identity is returned so the server can compare it with its own pin.
   */
  function withLanding(result: Params, identity: SourceIdentity): Params {
    const value = result.value;
    if (result.placed !== true || !isRecord(value)) return result;
    return { ...result, landingMatchesProject: value.landingLibraryUuid === identity.projectId };
  }

  return {
    async placeCbbCircuit(params) {
      const request = parse(params);
      const first = await sourceIdentity(request.pageUuid, request.projectUuid);
      const file = await fetchArchive(request.cbbUuid, request.libraryUuid);
      // Focus may have moved while the archive downloaded: guard again just before the write,
      // then re-resolve the names the source API addresses the page by.
      await dependencies.assertTarget(METHOD, params);
      const identity = await confirmIdentity(first, request.pageUuid, request.projectUuid);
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
        ...withLanding(normalizeResult(raw), identity),
        sourceIdentity: {
          projectUuid: identity.projectId,
          schematicName: identity.schematicName,
          pageName: identity.pageName,
        },
        archive: { byteLength: file.size },
      };
    },
  };
}
