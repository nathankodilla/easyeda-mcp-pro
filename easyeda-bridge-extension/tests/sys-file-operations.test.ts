import { describe, expect, it, vi } from 'vitest';
import { createBinaryResultNormalizer } from '../src/binary-result-policy.js';
import { createStagedFileStore } from '../src/staged-file-store.js';
import { createSysFileOperations } from '../src/sys-file-operations.js';

const bridgeError = (code: string, message: string, suggestion: string, data?: unknown) =>
  Object.assign(new Error(message), { code, suggestion, data });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const B64 = Buffer.from('PK-library-bytes').toString('base64');
const inline = (fileName = 'lib.elibz') => ({
  inline: { base64: B64, byteLength: 16, fileName, mimeType: 'application/octet-stream' },
});

function setup(native: Record<string, (...args: unknown[]) => unknown> = {}, maxPayload = 1e6) {
  const calls: Array<{ path: string; args: unknown[] }> = [];
  const callFirst = vi.fn(async (paths: readonly string[], ...args: unknown[]) => {
    calls.push({ path: paths[0], args });
    const fn = native[paths[0]];
    if (!fn) throw bridgeError('METHOD_NOT_FOUND', paths[0], '');
    return fn(...args);
  });
  const store = createStagedFileStore();
  const ops = createSysFileOperations({
    callFirst,
    readFirstPath: () => undefined,
    createBridgeError: bridgeError,
    isRecord,
    stagedFileStore: store,
    normalizeBinaryResult: createBinaryResultNormalizer({
      getBridgeMaxPayloadSize: () => maxPayload,
      createBridgeError: bridgeError,
    }),
    getGlobal: () => null,
    getBridgeMaxPayloadSize: () => maxPayload,
  });
  return { ops, calls, store };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('sys.stageFile', () => {
  it('stages chunks then lets an import consume the staged file once', async () => {
    const importLibrary = vi.fn(async () => ({ libraryUuid: 'L', devices: [] }));
    const { ops, store } = setup({ 'SYS_FileManager.importLibrary': importLibrary });
    const bytes = Buffer.from('0123456789');
    const base = { uploadId: 'up_x', total: 2, totalBytes: 10, fileName: 'a.elibz' };
    const meta = { ...base, mimeType: 'application/octet-stream' };
    expect(
      await ops.stageFile({ ...meta, seq: 0, dataBase64: bytes.subarray(0, 6).toString('base64') }),
    ).toMatchObject({ complete: false });
    expect(
      await ops.stageFile({ ...meta, seq: 1, dataBase64: bytes.subarray(6).toString('base64') }),
    ).toMatchObject({ complete: true, stagedFileId: 'up_x', byteLength: 10 });
    await ops.importLibrary({ libraryUuid: 'L', file: { stagedFileId: 'up_x' } });
    const file = (importLibrary.mock.calls[0] as unknown[])[1] as File;
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('0123456789');
    expect(store.getStagedFile('up_x')).toBeUndefined();
    expect(
      await codeOf(ops.importLibrary({ libraryUuid: 'L', file: { stagedFileId: 'up_x' } })),
    ).toBe('STAGED_FILE_NOT_FOUND');
  });

  it('validates ids, base64 and sha256, and aborts', async () => {
    const { ops } = setup();
    const meta = { total: 1, totalBytes: 3, fileName: 'a', mimeType: 'a/b', seq: 0 };
    expect(await codeOf(ops.stageFile({ ...meta, uploadId: '../x', dataBase64: 'YWJj' }))).toBe(
      'INVALID_PARAMS',
    );
    expect(await codeOf(ops.stageFile({ ...meta, uploadId: 'u', dataBase64: 'YWJ' }))).toBe(
      'INVALID_PARAMS',
    );
    expect(
      await codeOf(ops.stageFile({ ...meta, uploadId: 'u', dataBase64: 'YWJj', sha256: 'zz' })),
    ).toBe('INVALID_PARAMS');
    expect(await ops.stageFile({ uploadId: 'u', abort: true })).toEqual({
      uploadId: 'u',
      aborted: false,
    });
  });

  it('refuses a chunk larger than the bridge payload size', async () => {
    const { ops } = setup({}, 2);
    const meta = { uploadId: 'u', total: 1, totalBytes: 3, fileName: 'a', mimeType: 'a/b' };
    expect(await codeOf(ops.stageFile({ ...meta, seq: 0, dataBase64: 'YWJj' }))).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });
});

describe('sys.importProject', () => {
  it('passes native arguments in d.ts order and reads the project back', async () => {
    const { ops, calls } = setup({
      'SYS_FileManager.importProjectByProjectFile': () => ({ uuid: 'P1', friendlyName: 'x' }),
      'DMT_Project.getProjectInfo': (uuid) => ({ uuid, friendlyName: 'x' }),
    });
    const saveTo = { operation: 'Existing Project', existingProjectUuid: 'P1' };
    const out = await ops.importProject({ file: inline('a.zip'), fileType: 'KiCad', saveTo });
    expect(calls[0].path).toBe('SYS_FileManager.importProjectByProjectFile');
    expect(calls[0].args[0]).toBeInstanceOf(File);
    expect(calls[0].args.slice(1)).toEqual(['KiCad', undefined, saveTo]);
    expect(out).toEqual({
      project: { uuid: 'P1', friendlyName: 'x' },
      readBack: { uuid: 'P1', friendlyName: 'x' },
    });
  });

  it('reports a native undefined as project null without a read-back', async () => {
    const { ops, calls } = setup({
      'SYS_FileManager.importProjectByProjectFile': () => undefined,
    });
    expect(await ops.importProject({ file: inline() })).toEqual({ project: null, readBack: null });
    expect(calls).toHaveLength(1);
  });

  it('dry-runs through extractProjectInfo only', async () => {
    const { ops, calls } = setup({ 'SYS_FileManager.extractProjectInfo': () => ({ a: 1 }) });
    expect(await ops.importProject({ file: inline(), dryRun: true })).toEqual({
      dryRun: true,
      info: { a: 1 },
    });
    expect(calls.map((c) => c.path)).toEqual(['SYS_FileManager.extractProjectInfo']);
  });

  it('refuses the offline local-path target before touching the file', async () => {
    const { ops, calls } = setup();
    const saveTo = { operation: 'Offline Client Local Path', folderPath: 'C:/x' };
    expect(await codeOf(ops.importProject({ file: inline(), saveTo }))).toBe('INVALID_PARAMS');
    expect(calls).toHaveLength(0);
  });
});

describe('sys.importLibrary / sys.convertLibrary', () => {
  it('requires exactly one target', async () => {
    const { ops } = setup();
    expect(await codeOf(ops.importLibrary({ file: inline() }))).toBe('INVALID_PARAMS');
    expect(
      await codeOf(ops.importLibrary({ file: inline(), libraryUuid: 'a', projectUuid: 'b' })),
    ).toBe('INVALID_PARAMS');
  });

  it('converts first, then imports into the project library', async () => {
    const converted = new File([new Uint8Array([1, 2])], 'out.elibz2');
    const { ops, calls } = setup({
      'SYS_FormatConversion.convertAltiumDesignerLibrariesToEasyEDASingleFile': () => converted,
      'SYS_FileManager.importLibraryByProjectUuid': () => ({ libraryUuid: 'PL', devices: [] }),
    });
    const out = await ops.importLibrary({
      file: inline('x.SchLib'),
      projectUuid: 'P',
      convertFrom: 'altium',
    });
    expect(calls[1]).toEqual({
      path: 'SYS_FileManager.importLibraryByProjectUuid',
      args: ['P', converted],
    });
    expect(out).toMatchObject({ result: { libraryUuid: 'PL' }, converted: { byteLength: 2 } });
  });

  it('rejects an unknown converter and an empty conversion', async () => {
    const { ops } = setup({
      'SYS_FormatConversion.convertDisaLibrariesToEasyEDASingleFile': () => undefined,
    });
    expect(
      await codeOf(ops.importLibrary({ file: inline(), libraryUuid: 'L', convertFrom: 'x' })),
    ).toBe('INVALID_PARAMS');
    expect(await codeOf(ops.convertLibrary({ file: inline(), from: 'disa' }))).toBe(
      'CONVERSION_FAILED',
    );
  });

  it('convertLibrary returns converted metadata and extracted info', async () => {
    const { ops } = setup({
      'SYS_FormatConversion.convertDisaLibrariesToEasyEDASingleFile': () =>
        new File([new Uint8Array(3)], 'c.elibz2'),
      'SYS_FileManager.extractLibInfo': () => ({ devices: 1 }),
    });
    expect(await ops.convertLibrary({ file: inline(), from: 'disa' })).toEqual({
      converted: { fileName: 'c.elibz2', byteLength: 3, mimeType: '' },
      info: { devices: 1 },
    });
  });
});

describe('sys.exportFile', () => {
  it('never forwards a password and keeps the native password slot empty', async () => {
    const getProjectFile = vi.fn(() => new File(['abc'], 'p.epro2'));
    const { ops } = setup({ 'SYS_FileManager.getProjectFile': getProjectFile });
    expect(await codeOf(ops.exportFile({ kind: 'project', password: 'x' }))).toBe('INVALID_PARAMS');
    const out = await ops.exportFile({ kind: 'project', fileName: 'n', fileType: 'epro2' });
    expect(getProjectFile).toHaveBeenCalledWith('n', undefined, 'epro2');
    expect(out).toMatchObject({ fileName: 'p.epro2', byteLength: 3, base64: 'YWJj' });
  });

  it.each([
    [
      'device',
      'getDeviceFileByDeviceUuid',
      { uuids: ['d1', 'd2'], libraryUuid: 'L' },
      [['d1', 'd2'], 'L'],
    ],
    ['footprint', 'getFootprintFileByFootprintUuid', { uuid: 'f' }, ['f']],
    ['project_by_uuid', 'getProjectFileByProjectUuid', { uuid: 'p', fileName: 'n' }, ['p', 'n']],
    [
      'cbb',
      'getCbbFileByCbbUuid',
      { uuid: 'c', libraryUuid: 'L', fileType: 'epro' },
      [
        'c',
        'L',
        {
          fileName: undefined,
          fileType: 'epro',
          templateSchematicUuid: undefined,
          templatePcbUuid: undefined,
        },
      ],
    ],
  ])('maps kind %s to %s', async (kind, method, params, args) => {
    const fn = vi.fn(() => new Blob(['x']));
    const { ops } = setup({ [`SYS_FileManager.${method}`]: fn });
    await ops.exportFile({ kind, ...params });
    expect(fn.mock.calls[0]).toEqual(args);
  });

  it('fails on empty native results, bad fileType and oversize files', async () => {
    const { ops } = setup({
      'SYS_FileManager.getDocumentFile': () => undefined,
      'SYS_FileManager.getSymbolFileBySymbolUuid': () => new Blob(['x'.repeat(100)]),
    });
    expect(await codeOf(ops.exportFile({ kind: 'document' }))).toBe('EXPORT_EMPTY');
    expect(await codeOf(ops.exportFile({ kind: 'symbol', uuid: 's', fileType: 'epro' }))).toBe(
      'INVALID_PARAMS',
    );
    expect(await codeOf(ops.exportFile({ kind: 'symbol' }))).toBe('INVALID_PARAMS');
    expect(await codeOf(ops.exportFile({ kind: 'nope' }))).toBe('INVALID_PARAMS');
    const small = setup(
      { 'SYS_FileManager.getSymbolFileBySymbolUuid': () => new Blob(['x'.repeat(100)]) },
      100,
    );
    expect(await codeOf(small.ops.exportFile({ kind: 'symbol', uuid: 's' }))).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });
});
