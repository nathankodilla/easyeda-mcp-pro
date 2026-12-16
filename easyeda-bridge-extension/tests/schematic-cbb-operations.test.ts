import { describe, expect, it, vi } from 'vitest';
import { createDispatcher } from '../src/dispatcher.js';
import { createSchematicCbbOperations } from '../src/schematic-cbb-operations.js';
import type { DispatcherToolkit } from '../src/toolkit.js';

const bridgeError = (code: string, message: string, suggestion: string, data?: unknown) =>
  Object.assign(new Error(message), { code, suggestion, data });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const archive = () => new File([new Uint8Array([80, 75, 3, 4])], 'buck.epro2');
const PLACED = {
  ok: true,
  value: {
    primitiveIds: ['c1', 'w1'],
    groupId: 'g1',
    groupName: 'Buck_1',
    moduleName: 'Buck',
    cbbUuid: 'cbb-1',
    landingLibraryUuid: 'proj-1',
  },
};
const PARAMS = {
  expectedSchematicPageUuid: 'page-1',
  cbbUuid: 'cbb-1',
  libraryUuid: 'lib-1',
  x: 100,
  y: 200,
  nameConflict: 'rename',
};

type Native = Record<string, (...args: unknown[]) => unknown>;

function setup(overrides: Native = {}, fileTimeoutMs = 1_000) {
  const order: string[] = [];
  const native: Native = {
    'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj-1' }),
    'DMT_Schematic.getSchematicPageInfo': (uuid) => ({
      uuid,
      name: 'Power',
      parentSchematicUuid: 'sch-1',
    }),
    'DMT_Schematic.getSchematicInfo': (uuid) => ({ uuid, name: 'Main' }),
    'SYS_FileManager.getCbbFileByCbbUuid': () => archive(),
    'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': () => PLACED,
    ...overrides,
  };
  const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
    order.push(paths[0]!);
    const fn = native[paths[0]!];
    if (!fn) throw bridgeError('METHOD_NOT_FOUND', `No EasyEDA API implementation found`, '');
    return fn(...args);
  });
  const assertTarget = vi.fn(async (method: string) => {
    order.push(`guard:${method}`);
  });
  const ops = createSchematicCbbOperations({
    callFirst,
    createBridgeError: bridgeError,
    isRecord,
    assertTarget,
    fileTimeoutMs,
  });
  return { ops, callFirst, assertTarget, order };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

const addCalls = (callFirst: ReturnType<typeof vi.fn>) =>
  callFirst.mock.calls.filter(([paths]) => /addCbbCircuitFromFile/.test(String(paths)));

describe('schematic.placeCbbCircuit', () => {
  it('places from the archive with the pinned page identity and returns ids, not the file', async () => {
    const { ops, callFirst, order } = setup();
    const result = (await ops.placeCbbCircuit(PARAMS)) as Record<string, unknown>;
    expect(result).toEqual({
      placed: true,
      value: PLACED.value,
      landingMatchesProject: true,
      sourceIdentity: { projectUuid: 'proj-1', schematicName: 'Main', pageName: 'Power' },
      archive: { byteLength: 4 },
    });
    expect(JSON.stringify(result)).not.toContain('PK');
    const [options] = addCalls(callFirst)[0]!.slice(1) as [Record<string, unknown>];
    expect(options).toMatchObject({
      projectId: 'proj-1',
      schematicName: 'Main',
      pageName: 'Power',
      x: 100,
      y: 200,
      libraryUuid: 'lib-1',
      cbbUuid: 'cbb-1',
      nameConflict: 'rename',
    });
    expect(options.source).toBeInstanceOf(File);
    expect(callFirst.mock.calls.find(([p]) => /getCbbFile/.test(String(p)))!.slice(1)).toEqual([
      'cbb-1',
      'lib-1',
    ]);
    // After the archive fetch: the guard, then the source identity re-resolved, then the write.
    expect(order.slice(-6)).toEqual([
      'SYS_FileManager.getCbbFileByCbbUuid',
      'guard:schematic.placeCbbCircuit',
      'DMT_Project.getCurrentProjectInfo',
      'DMT_Schematic.getSchematicPageInfo',
      'DMT_Schematic.getSchematicInfo',
      'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile',
    ]);
  });

  it('checks the landing library against the resolved project before returning (R6 #19)', async () => {
    const { ops } = setup({
      'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': () => ({
        ok: true,
        value: { ...PLACED.value, landingLibraryUuid: 'proj-9' },
      }),
    });
    const result = (await ops.placeCbbCircuit(PARAMS)) as Record<string, unknown>;
    expect(result).toMatchObject({
      placed: true,
      landingMatchesProject: false,
      sourceIdentity: { projectUuid: 'proj-1' },
    });
  });

  it.each([
    ['the page', 'DMT_Schematic.getSchematicPageInfo', { name: 'Renamed' }],
    ['the schematic', 'DMT_Schematic.getSchematicInfo', { name: 'Renamed' }],
    ['the project', 'DMT_Project.getCurrentProjectInfo', { uuid: 'proj-2' }],
  ])('refuses when %s changes while the archive downloads', async (_label, path, patch) => {
    let fetched = false;
    const original = {
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj-1' }),
      'DMT_Schematic.getSchematicPageInfo': (uuid: unknown) => ({
        uuid,
        name: 'Power',
        parentSchematicUuid: 'sch-1',
      }),
      'DMT_Schematic.getSchematicInfo': (uuid: unknown) => ({ uuid, name: 'Main' }),
    } as Native;
    const { ops, callFirst } = setup({
      [path]: (...args: unknown[]) => ({
        ...(original[path]!(...args) as object),
        ...(fetched ? patch : {}),
      }),
      'SYS_FileManager.getCbbFileByCbbUuid': () => {
        fetched = true;
        return archive();
      },
    });
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('CBB_SOURCE_IDENTITY_UNAVAILABLE');
    expect(addCalls(callFirst)).toHaveLength(0);
  });

  it('refuses a current project that is not the pinned project', async () => {
    const { ops, callFirst } = setup();
    expect(
      await codeOf(ops.placeCbbCircuit({ ...PARAMS, expectedProjectUuid: 'proj-other' })),
    ).toBe('CBB_SOURCE_IDENTITY_UNAVAILABLE');
    expect(callFirst.mock.calls.some(([p]) => /getCbbFile/.test(String(p)))).toBe(false);
  });

  it('defaults nameConflict to reject', async () => {
    const { ops, callFirst } = setup();
    await ops.placeCbbCircuit({ ...PARAMS, nameConflict: undefined });
    const [options] = addCalls(callFirst)[0]!.slice(1) as [Record<string, unknown>];
    expect(options.nameConflict).toBe('reject');
  });

  it.each([
    [{ expectedSchematicPageUuid: undefined }],
    [{ expectedPcbUuid: 'board-1' }],
    [{ cbbUuid: '' }],
    [{ x: Number.NaN }],
    [{ nameConflict: 'overwrite' }],
  ])('refuses invalid params %j before any native call', async (patch) => {
    const { ops, callFirst } = setup();
    expect(await codeOf(ops.placeCbbCircuit({ ...PARAMS, ...patch }))).toBe('INVALID_PARAMS');
    expect(callFirst).not.toHaveBeenCalled();
  });

  it('refuses when the guard fails right before the write', async () => {
    const { ops, callFirst, assertTarget } = setup();
    assertTarget.mockRejectedValueOnce(bridgeError('TARGET_DOCUMENT_MISMATCH', 'moved', ''));
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('TARGET_DOCUMENT_MISMATCH');
    expect(addCalls(callFirst)).toHaveLength(0);
  });

  it.each([
    ['no archive', () => undefined],
    ['an empty archive', () => new File([], 'x.epro2')],
    ['a plain Blob', () => new Blob([new Uint8Array([80, 75, 3, 4])])],
    ['a File that is not an .epro archive', () => new File([new Uint8Array([1])], 'x.zip')],
    [
      'a permission error',
      () => {
        throw new Error('no download permission');
      },
    ],
  ])('refuses %s as CBB_FILE_UNAVAILABLE without writing', async (_label, fetch) => {
    const { ops, callFirst, assertTarget } = setup({
      'SYS_FileManager.getCbbFileByCbbUuid': fetch,
    });
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('CBB_FILE_UNAVAILABLE');
    expect(addCalls(callFirst)).toHaveLength(0);
    expect(assertTarget).not.toHaveBeenCalled();
  });

  it('refuses an archive fetch that outlives its deadline, without writing', async () => {
    const { ops, callFirst } = setup(
      { 'SYS_FileManager.getCbbFileByCbbUuid': () => new Promise(() => undefined) },
      5,
    );
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('CBB_FILE_UNAVAILABLE');
    expect(addCalls(callFirst)).toHaveLength(0);
  });

  it('keeps a missing native API fail-closed as METHOD_NOT_FOUND', async () => {
    const { ops } = setup({
      'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': undefined as never,
    });
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('METHOD_NOT_FOUND');
  });

  it.each([
    [{ uuid: 'other-page', name: 'P', parentSchematicUuid: 's' }],
    [{ uuid: 'page-1', name: '', parentSchematicUuid: 's' }],
    [null],
  ])('refuses an unverifiable page identity %j before fetching', async (page) => {
    const { ops, callFirst } = setup({ 'DMT_Schematic.getSchematicPageInfo': () => page });
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('CBB_SOURCE_IDENTITY_UNAVAILABLE');
    expect(callFirst.mock.calls.some(([p]) => /getCbbFile/.test(String(p)))).toBe(false);
  });

  it.each(['NOT_IMPLEMENTED', 'CBB_NAME_CONFLICT', 'PERSIST_TIMEOUT'])(
    'returns the source error %s as data instead of throwing',
    async (code) => {
      const { ops } = setup({
        'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': () => ({
          ok: false,
          error: { code, message: 'native message' },
        }),
      });
      await expect(ops.placeCbbCircuit(PARAMS)).resolves.toMatchObject({
        placed: false,
        sourceError: { code, message: 'native message' },
      });
    },
  );

  it('accepts an .epro archive', async () => {
    const { ops, callFirst } = setup({
      'SYS_FileManager.getCbbFileByCbbUuid': () => new File([new Uint8Array([1])], 'Buck.EPRO'),
    });
    await expect(ops.placeCbbCircuit(PARAMS)).resolves.toMatchObject({ placed: true });
    expect(addCalls(callFirst)).toHaveLength(1);
  });

  it.each([
    ['a non-string id', { primitiveIds: ['new', 7] }],
    ['a blank id', { primitiveIds: ['new', ''] }],
    ['a duplicate id', { primitiveIds: ['new', 'new'] }],
    ['no ids', { primitiveIds: [] }],
    ['a missing groupName', { groupName: undefined }],
    ['a missing moduleName', { moduleName: 7 }],
    ['a missing cbbUuid', { cbbUuid: undefined }],
    ['a missing landingLibraryUuid', { landingLibraryUuid: '' }],
    ['a missing groupId', { groupId: undefined }],
  ])('rejects a success result with %s instead of filtering it', async (_label, patch) => {
    const { ops } = setup({
      'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': () => ({
        ok: true,
        value: { ...PLACED.value, ...patch },
      }),
    });
    expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('NATIVE_RESULT_INVALID');
  });

  it.each([[undefined], [true], [{ ok: true }], [{ ok: false, error: {} }]])(
    'throws NATIVE_RESULT_INVALID for a non-envelope result %j',
    async (raw) => {
      const { ops } = setup({ 'SCH_SourcePrimitiveComponent.addCbbCircuitFromFile': () => raw });
      expect(await codeOf(ops.placeCbbCircuit(PARAMS))).toBe('NATIVE_RESULT_INVALID');
    },
  );
});

describe('schematic.placeCbbCircuit through the dispatcher guard', () => {
  function makeDispatcher() {
    let focused = 'page-1';
    const addCbbCircuitFromFile = vi.fn(async () => PLACED);
    const getCbbFileByCbbUuid = vi.fn(async () => archive());
    const global = {
      DMT_SelectControl: {
        getCurrentDocumentInfo: async () => ({
          uuid: focused,
          documentType: 1,
          parentProjectUuid: 'proj-1',
        }),
      },
      DMT_Project: { getCurrentProjectInfo: async () => ({ uuid: 'proj-1' }) },
      DMT_Schematic: {
        getCurrentSchematicPageInfo: async () => ({
          uuid: focused,
          name: 'Power',
          parentProjectUuid: 'proj-1',
        }),
        getSchematicPageInfo: async (uuid: string) => ({
          uuid,
          name: 'Power',
          parentSchematicUuid: 'sch-1',
        }),
        getSchematicInfo: async (uuid: string) => ({ uuid, name: 'Main' }),
      },
      SYS_FileManager: { getCbbFileByCbbUuid },
      SCH_SourcePrimitiveComponent: { addCbbCircuitFromFile },
    };
    const toolkit: DispatcherToolkit = {
      getEda: () => global,
      getEDA: () => undefined,
      getApi: () => undefined,
      getGlobal: () => global,
      log: () => {},
      showToast: () => {},
      getBridgeMaxPayloadSize: () => 1_048_576,
      getBridgeVersion: () => '1.0.0',
    };
    return {
      dispatcher: createDispatcher(toolkit),
      addCbbCircuitFromFile,
      getCbbFileByCbbUuid,
      focus: (uuid: string) => {
        focused = uuid;
      },
    };
  }

  it('places on the pinned page and echoes the verified target', async () => {
    const { dispatcher, addCbbCircuitFromFile } = makeDispatcher();
    const result = (await dispatcher.dispatch('schematic.placeCbbCircuit', {
      ...PARAMS,
      expectedProjectUuid: 'proj-1',
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      placed: true,
      targetDocument: { uuid: 'page-1', documentType: 'schematic', projectUuid: 'proj-1' },
    });
    expect(addCbbCircuitFromFile).toHaveBeenCalledTimes(1);
  });

  it('refuses when focus moves to another page while the archive downloads', async () => {
    const { dispatcher, addCbbCircuitFromFile, getCbbFileByCbbUuid, focus } = makeDispatcher();
    getCbbFileByCbbUuid.mockImplementationOnce(async () => {
      focus('page-2');
      return archive();
    });
    expect(await codeOf(dispatcher.dispatch('schematic.placeCbbCircuit', PARAMS))).toBe(
      'TARGET_DOCUMENT_MISMATCH',
    );
    expect(addCbbCircuitFromFile).not.toHaveBeenCalled();
  });

  it('refuses a wrong focused page before fetching the archive', async () => {
    const { dispatcher, getCbbFileByCbbUuid, focus } = makeDispatcher();
    focus('page-9');
    expect(await codeOf(dispatcher.dispatch('schematic.placeCbbCircuit', PARAMS))).toBe(
      'TARGET_DOCUMENT_MISMATCH',
    );
    expect(getCbbFileByCbbUuid).not.toHaveBeenCalled();
  });

  it('refuses a wrong project expectation', async () => {
    const { dispatcher, addCbbCircuitFromFile } = makeDispatcher();
    expect(
      await codeOf(
        dispatcher.dispatch('schematic.placeCbbCircuit', {
          ...PARAMS,
          expectedProjectUuid: 'proj-other',
        }),
      ),
    ).toBe('TARGET_PROJECT_MISMATCH');
    expect(addCbbCircuitFromFile).not.toHaveBeenCalled();
  });
});
