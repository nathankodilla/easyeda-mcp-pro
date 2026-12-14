import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  isAllowedApiPath as extensionIsAllowedApiPath,
  withClassNameVariants as extensionWithClassNameVariants,
} from '../../../easyeda-bridge-extension/src/api-introspection.js';
import {
  ALLOWED_API_PATH_PATTERN,
  isAllowedApiPath,
  withClassNameVariants,
} from '../../../src/bridge/api-path-policy.js';
import { CdpBridgeManager } from '../../../src/bridge/cdp-manager.js';
import { EnvSchema } from '../../../src/config/env.js';
import { isBridgeNotSent, writeOutcomeForError } from '../../../src/tools/native-call.js';

/** One table, run through the extension, the server port, the schema regex and CDP. */
const PATHS = [
  // allowed
  'PCB_PrimitiveVia.getAll',
  'pcb_PrimitiveVia.getAll',
  'SCH_PrimitiveWire.create',
  'sch_PrimitiveWire.create',
  'DMT_Project.getCurrentProjectInfo',
  'dmt_SelectControl.getCurrentDocumentInfo',
  'LIB_Device.search',
  'lib_Footprint.get',
  'PCB_X.create',
  'PCB_Drc2.check_now',
  // refused: SYS_* and other non-document classes
  'SYS_FileSystem.listFilesOfFileSystem',
  'SYS_FileSystem.deleteFileInFileSystem',
  'sys_FileSystem.readFileFromFileSystem',
  'SYS_Shell.exec',
  'SYS_Storage.setExtensionUserConfig',
  'IPCB_Foo.bar',
  'EDA_X.y',
  'Pcb_PrimitiveVia.getAll',
  'pCB_PrimitiveVia.getAll',
  'PCBX_Foo.bar',
  'pcbx_Foo.bar',
  // refused: prototype walking / denied names
  'PCB_PrimitiveVia.constructor',
  'PCB_PrimitiveVia.prototype',
  'PCB_PrimitiveVia.__proto__',
  'PCB_PrimitiveVia.__defineGetter__',
  'PCB_PrimitiveVia.__lookupGetter__',
  '__proto__.constructor',
  'constructor.constructor',
  'PCB_PrimitiveVia._private',
  'PCB_PrimitiveVia.1abc',
  // refused: shape
  'PCB_PrimitiveVia',
  'PCB_PrimitiveVia.getAll.call',
  'globalThis.PCB_PrimitiveVia.getAll',
  'eda.pcb_PrimitiveVia.getAll',
  'PCB_Primitive_Via.getAll',
  'PCB_.getAll',
  '_PCB.getAll',
  'PCB_X.',
  '.getAll',
  '',
  'PCB_X.get All',
  'PCB_X.get-all',
] as const;

const EXPECTED_ALLOWED = new Set<string>(PATHS.slice(0, 10));

function newManager(): CdpBridgeManager {
  return new CdpBridgeManager(EnvSchema.parse({ NODE_ENV: 'test', BRIDGE_WAIT_FOR_EDA_MS: '0' }));
}

function apiCallExpression(params: Record<string, unknown>): string {
  return (
    newManager() as unknown as { apiCallExpression(params: unknown): string }
  ).apiCallExpression(params);
}

function cdpAccepts(path: string): boolean {
  try {
    apiCallExpression({ path, args: [] });
    return true;
  } catch (error) {
    expect(error).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    return false;
  }
}

describe('api.call path policy parity (extension ⇄ server ⇄ schema ⇄ CDP)', () => {
  it.each(PATHS.map((path) => [path]))('%j is judged identically everywhere', (path) => {
    const extension = extensionIsAllowedApiPath(path);
    expect(extension).toBe(EXPECTED_ALLOWED.has(path));
    expect(isAllowedApiPath(path)).toBe(extension);
    expect(ALLOWED_API_PATH_PATTERN.test(path)).toBe(extension);
    expect(cdpAccepts(path)).toBe(extension);
  });

  it('builds the same class-name variants as the extension', () => {
    for (const path of PATHS) {
      expect(withClassNameVariants([path])).toEqual(extensionWithClassNameVariants([path]));
    }
  });
});

describe('CDP api.call refuses paths outside the policy (review H1)', () => {
  it.each([
    'SYS_FileSystem.listFilesOfFileSystem',
    'SYS_FileSystem.deleteFileInFileSystem',
    'sys_FileSystem.listFilesOfFileSystem',
    'PCB_PrimitiveVia.__proto__',
    'PCB_PrimitiveVia.constructor',
    '__proto__.constructor',
    'globalThis.SYS_FileSystem.listFilesOfFileSystem',
  ])('refuses %s before Runtime.evaluate with a not-sent code', (path) => {
    let caught: unknown;
    try {
      apiCallExpression({ path, args: ['C:/'] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    expect(isBridgeNotSent(caught)).toBe(true);
    expect(writeOutcomeForError(caught)).toBe('not_attempted');
  });

  it('refuses a SYS_ call through the manager without evaluating anything', async () => {
    const manager = newManager();
    Object.defineProperty(manager, 'connected', { get: () => true });
    const evaluate = vi.fn();
    (manager as unknown as { evaluateObject: typeof evaluate }).evaluateObject = evaluate;
    const err = await manager
      .call('api.call', { path: 'SYS_FileSystem.deleteFileInFileSystem', args: ['C:/x'] })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    expect((err as Error).message).toContain('not allowed');
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('never resolves against globalThis, only the eda/EDA/api roots', async () => {
    const onGlobal = vi.fn(async () => 'global');
    const onEda = vi.fn(async () => 'eda');
    const context = vm.createContext({ PCB_Only: { run: onGlobal } });
    await expect(
      vm.runInContext(apiCallExpression({ path: 'PCB_Only.run', args: [] }), context),
    ).resolves.toMatchObject({ __easyedaBridgeError: { code: 'METHOD_NOT_FOUND' } });
    expect(onGlobal).not.toHaveBeenCalled();

    const withEda = vm.createContext({
      PCB_Only: { run: onGlobal },
      eda: { pcb_Only: { run: onEda } },
    });
    await expect(
      vm.runInContext(apiCallExpression({ path: 'PCB_Only.run', args: [] }), withEda),
    ).resolves.toEqual({ path: 'PCB_Only.run', resolvedPath: 'eda.pcb_Only.run', result: 'eda' });
    expect(onGlobal).not.toHaveBeenCalled();
  });

  it('resolves a lower-case request path against the upper-case class like the extension', async () => {
    const run = vi.fn(async () => 1);
    const context = vm.createContext({ eda: { PCB_Only: { run } } });
    await expect(
      vm.runInContext(apiCallExpression({ path: 'pcb_Only.run', args: [] }), context),
    ).resolves.toMatchObject({ resolvedPath: 'eda.PCB_Only.run', result: 1 });
  });
});
