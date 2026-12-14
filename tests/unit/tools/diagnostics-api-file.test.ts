import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EnvSchema } from '../../../src/config/env.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apifile-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(call: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) {
  const config = EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' });
  const registry = new ToolRegistry();
  registry.setProfile('dev');
  registerBuiltinTools(registry, config);
  const ctx = {
    profile: 'dev',
    bridge: { connected: true, call },
    config: { ...config, artifactDir: dir, ...extra },
  } as unknown as ToolContext;
  return {
    registry,
    run: (input: Record<string, unknown>) =>
      registry.get('easyeda_api_call')!.handler(ctx, input) as Promise<Record<string, any>>,
  };
}

const fileResult = {
  path: 'PCB_ManufactureData.getGerberFile',
  result: {
    $file: { base64: 'YWJj', fileName: 'g.zip', mimeType: 'application/zip', byteLength: 3 },
  },
};

describe('easyeda_api_call saveFileResultAs', () => {
  it('writes a $file result into ARTIFACT_DIR and drops the base64', async () => {
    const call = vi.fn(async () => fileResult);
    const { run } = setup(call);
    const out = await run({
      path: 'PCB_ManufactureData.getGerberFile',
      saveFileResultAs: 'gerber/out.zip',
    });
    expect(call.mock.calls[0][1]).not.toHaveProperty('saveFileResultAs');
    expect(out.ok).toBe(true);
    expect(out.saved_file).toMatchObject({ file_name: 'g.zip', byte_length: 3 });
    expect(out.result.$file).not.toHaveProperty('base64');
    expect(fs.readFileSync(path.join(dir, 'gerber', 'out.zip'), 'utf8')).toBe('abc');
  });

  it('reports a save error without hiding the native result', async () => {
    const { run } = setup(vi.fn(async () => ({ path: 'X', result: [1] })));
    const out = await run({ path: 'PCB_Net.getAllNetsName', saveFileResultAs: 'a.bin' });
    expect(out).toMatchObject({ ok: true, result: [1] });
    expect(out.save_error).toMatch(/not a file/);
    const escape = setup(vi.fn(async () => fileResult));
    const out2 = await escape.run({ path: 'PCB_X.getFile', saveFileResultAs: '../a.bin' });
    expect(out2.save_error).toMatch(/inside ARTIFACT_DIR/);
    expect(out2.result.$file.base64).toBe('YWJj');
  });

  it('does not add saveFileResultAs to the read-only API tool', () => {
    const { registry } = setup(vi.fn());
    const shape = (registry.get('easyeda_api_read')!.inputSchema as any).shape;
    expect(shape).not.toHaveProperty('saveFileResultAs');
  });
});

describe('easyeda_api_call saveFileResultAs never overwrites (review L1)', () => {
  it('refuses an existing target with FILE_EXISTS and keeps the original bytes', async () => {
    fs.writeFileSync(path.join(dir, 'keep.bin'), 'original');
    const { run } = setup(vi.fn(async () => fileResult));
    const out = await run({ path: 'PCB_X.getFile', saveFileResultAs: 'keep.bin' });
    expect(out.ok).toBe(true);
    expect(out.save_error).toMatch(/Refusing to overwrite/);
    expect(out.result.$file.base64).toBe('YWJj');
    expect(fs.readFileSync(path.join(dir, 'keep.bin'), 'utf8')).toBe('original');
  });
});

describe('native API path policy at the MCP boundary (review H1)', () => {
  const REFUSED = [
    'SYS_FileSystem.listFilesOfFileSystem',
    'SYS_FileSystem.deleteFileInFileSystem',
    'sys_FileSystem.readFileFromFileSystem',
    'SYS_Shell.exec',
    'PCB_PrimitiveVia.constructor',
    'PCB_PrimitiveVia.prototype',
    'PCB_PrimitiveVia.__proto__',
  ];

  it.each(['easyeda_api_call', 'easyeda_api_read'])(
    '%s input schema accepts only DMT_/SCH_/PCB_/LIB_ Class.method paths',
    (name) => {
      const { registry } = setup(vi.fn());
      const schema = registry.get(name)!.inputSchema;
      for (const path of REFUSED) {
        expect(schema.safeParse({ path, args: [] }).success, path).toBe(false);
      }
      for (const path of ['PCB_PrimitiveVia.getAll', 'dmt_Project.getCurrentProjectInfo']) {
        expect(schema.safeParse({ path, args: [] }).success, path).toBe(true);
      }
    },
  );

  it.each(['easyeda_api_call', 'easyeda_api_read'])(
    '%s handler refuses SYS_* without calling the bridge',
    async (name) => {
      const call = vi.fn();
      const { registry } = setup(call);
      const ctx = {
        profile: 'dev',
        bridge: { connected: true, call },
        config: { ...EnvSchema.parse({ NODE_ENV: 'test' }), artifactDir: dir },
      } as unknown as ToolContext;
      for (const path of REFUSED) {
        await expect(
          registry.get(name)!.handler(ctx, { path, args: [], confirmWrite: true }),
        ).resolves.toMatchObject({ ok: false, path });
      }
      expect(call).not.toHaveBeenCalled();
    },
  );
});
