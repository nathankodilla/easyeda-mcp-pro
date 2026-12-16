import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerSysFileTools } from '../../../src/tools/L1_sys_files.js';
import {
  ToolRegistry,
  getRequiredToolScopes,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysf-'));
  fs.writeFileSync(path.join(dir, 'board.zip'), 'PROJECT');
  fs.writeFileSync(path.join(dir, 'lib.elibz'), 'LIBRARY');
  fs.writeFileSync(path.join(dir, 'lib.SchLib'), 'ALTIUM');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

type Call = ReturnType<typeof vi.fn>;

function setup(call: Call = vi.fn(), config: Record<string, unknown> = {}) {
  const registry = new ToolRegistry();
  registerSysFileTools(registry);
  const ctx = {
    bridge: { connected: true, call },
    config: { bridgeTimeoutMs: 15000, artifactDir: dir, ...config },
  } as unknown as ToolContext;
  const run = (name: string, input: Record<string, unknown>) =>
    registry.get(name)!.handler(ctx, input) as Promise<Record<string, any>>;
  return { registry, run, call };
}

const timeout = () => Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });

describe('sys file tool metadata', () => {
  it('registers four full-profile tools with the planned risk and side effects', () => {
    const { registry } = setup();
    const meta = (name: string) => {
      const tool = registry.get(name)!;
      return {
        profile: tool.profile,
        risk: tool.risk,
        sideEffect: tool.sideEffect,
        group: tool.group,
        confirmWrite: tool.confirmWrite,
        remote: remoteRiskForTool(tool),
        scopes: getRequiredToolScopes(tool),
      };
    };
    expect(meta('easyeda_project_import')).toEqual({
      profile: 'full',
      risk: 'high',
      sideEffect: 'design-mutation',
      group: 'project',
      confirmWrite: true,
      remote: 'destructive',
      scopes: ['project:write'],
    });
    expect(meta('easyeda_library_import')).toMatchObject({
      risk: 'high',
      group: 'library',
      remote: 'destructive',
      scopes: ['library:write'],
    });
    expect(meta('easyeda_export_source_file')).toMatchObject({
      risk: 'low',
      sideEffect: 'artifact-write',
      group: 'export',
      confirmWrite: false,
      remote: 'export',
    });
    expect(meta('easyeda_compare_designs')).toMatchObject({
      risk: 'low',
      sideEffect: 'read-only',
      remote: 'read',
    });
  });
});

describe('easyeda_project_import', () => {
  const NAME = 'easyeda_project_import';

  it('previews locally with no bridge call', async () => {
    const { run, call } = setup();
    const out = await run(NAME, { filePath: 'board.zip', fileType: 'KiCad' });
    expect(call).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      success: true,
      status: 'preview',
      writeOutcome: 'not_attempted',
      source: { fileName: 'board.zip', byteLength: 7 },
    });
  });

  it('dry-runs via sys.importProject without importing', async () => {
    const call = vi.fn(async () => ({ dryRun: true, info: { name: 'x' } }));
    const { run } = setup(call);
    const out = await run(NAME, { filePath: 'board.zip', dryRun: true });
    expect(call.mock.calls[0][0]).toBe('sys.importProject');
    expect(call.mock.calls[0][1]).toMatchObject({
      dryRun: true,
      file: { inline: { byteLength: 7 } },
    });
    expect(out).toMatchObject({ status: 'preview', writeOutcome: 'not_attempted' });
    expect(out.dryRunInfo).toMatchObject({ info: { name: 'x' } });
  });

  it('applies, maps saveTo to native and verifies by read-back', async () => {
    const call = vi.fn(async () => ({
      project: { uuid: 'P9', friendlyName: 'Imported' },
      readBack: { uuid: 'P9', friendlyName: 'Imported' },
    }));
    const { run } = setup(call);
    const out = await run(NAME, {
      contentBase64: Buffer.from('PROJECT').toString('base64'),
      fileName: 'b.epro2',
      fileType: 'EasyEDA Pro',
      saveTo: { kind: 'new_project', teamUuid: 'T', collaborationMode: 'strict' },
      mode: 'apply',
      confirmWrite: true,
    });
    const [method, params, opts] = call.mock.calls[0];
    expect(method).toBe('sys.importProject');
    expect(params.saveTo).toMatchObject({
      operation: 'New Project',
      newProjectOwnerTeamUuid: 'T',
      newProjectCollaborationMode: 3,
    });
    expect(params).not.toHaveProperty('expectedPcbUuid');
    expect(opts.timeoutMs).toBe(180_000);
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      writeOutcome: 'applied',
      verified: true,
      project: { uuid: 'P9' },
    });
  });

  it('reports native undefined as unknown with a list hint, never not_applied (review M3)', async () => {
    const call = vi.fn(async () => ({ project: null, readBack: null }));
    const { run } = setup(call);
    const out = await run(NAME, { filePath: 'board.zip', mode: 'apply', confirmWrite: true });
    expect(out).toMatchObject({
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'IMPORT_RETURNED_UNDEFINED',
    });
    expect(out.hint).toContain('easyeda_project_list');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('reports a timeout as unknown with a list hint and no retry', async () => {
    const call = vi.fn(async () => {
      throw timeout();
    });
    const { run } = setup(call);
    const out = await run(NAME, { filePath: 'board.zip', mode: 'apply', confirmWrite: true });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(out.hint).toContain('easyeda_project_list');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('does not claim success when the read-back or target project differs', async () => {
    const reply = { project: { uuid: 'P1' }, readBack: null };
    const { run } = setup(vi.fn(async () => reply));
    const out = await run(NAME, { filePath: 'board.zip', mode: 'apply', confirmWrite: true });
    expect(out).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
    const other = setup(vi.fn(async () => ({ project: { uuid: 'P1' }, readBack: { uuid: 'P1' } })));
    const out2 = await other.run(NAME, {
      filePath: 'board.zip',
      saveTo: { kind: 'existing_project', projectUuid: 'P2' },
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out2).toMatchObject({ success: false, writeOutcome: 'unknown' });
  });

  it('maps a staging failure to not_attempted', async () => {
    const call = vi.fn(async (_m: string, p: Record<string, unknown>) => {
      if (p.abort) return { aborted: true };
      throw Object.assign(new Error('full'), { code: 'STAGING_FULL' });
    });
    const { run } = setup(call, { BRIDGE_MAX_PAYLOAD_SIZE: 8192 + 1000 });
    fs.writeFileSync(path.join(dir, 'large.zip'), Buffer.alloc(4000, 7));
    const out = await run(NAME, { filePath: 'large.zip', mode: 'apply', confirmWrite: true });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'STAGING_FAILED' });
    expect(call.mock.calls.every(([m]) => m === 'sys.stageFile')).toBe(true);
  });

  it('refuses library overwrite options before any bridge call (codex-r3 #8)', async () => {
    const { run, registry, call } = setup();
    const input = {
      filePath: 'board.zip',
      librariesImport: { ownerTeamUuid: 'T', updateExistingLibrariesWithTheSameName: true },
      mode: 'apply',
      confirmWrite: true,
    };
    const parsed = registry.get(NAME)!.inputSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('easyeda_library_import');
    await expect(run(NAME, input)).rejects.toThrow(/easyeda_library_import/);
    expect(call).not.toHaveBeenCalled();
    expect(
      registry.get(NAME)!.inputSchema.safeParse({
        ...input,
        librariesImport: { ownerTeamUuid: 'T', updateExistingLibrariesWithTheSameName: false },
      }).success,
    ).toBe(true);
  });

  it('documents that library extraction needs only project scope (per-tool scopes)', () => {
    const { registry } = setup();
    const tool = registry.get(NAME)!;
    expect(getRequiredToolScopes(tool)).toEqual(['project:write']);
    expect(tool.description).toMatch(/extracted library items need only project scope/);
    expect(JSON.stringify(z.toJSONSchema(tool.inputSchema, { io: 'input' }))).toMatch(
      /Known gap: tool scopes are checked per tool/,
    );
  });

  it.each([
    ['librariesImport', { librariesImport: { ownerTeamUuid: 'T' } }],
    ['ExtractLibraries', { props: { importOption: 'ExtractLibraries' } }],
    [
      'ImportDocumentExtractLibraries',
      { props: { importOption: 'ImportDocumentExtractLibraries' } },
    ],
  ])('never reports %s library extraction as verified (codex-r3 #8)', async (_label, extra) => {
    const call = vi.fn(async () => ({ project: { uuid: 'P9' }, readBack: { uuid: 'P9' } }));
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'board.zip',
      ...extra,
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
      project: { uuid: 'P9' },
    });
    expect(out.warnings.join(' ')).toMatch(/extracted library items are not read back/);
  });

  it('rejects files outside ARTIFACT_DIR and offline local-path targets', async () => {
    const { run, registry } = setup();
    expect(await run(NAME, { filePath: '../x.zip' })).toMatchObject({
      status: 'rejected',
      errorCode: 'PATH_NOT_ALLOWED',
    });
    const schema = registry.get(NAME)!.inputSchema;
    expect(
      schema.safeParse({
        filePath: 'a',
        saveTo: { kind: 'offline', folderPath: 'C:/x' },
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ contentBase64: 'YWJj' }).success).toBe(false);
  });
});

describe('easyeda_library_import', () => {
  const NAME = 'easyeda_library_import';
  const importReply = {
    result: {
      libraryUuid: 'L',
      libraryName: 'Mine',
      mode: 'create',
      devices: [{ uuid: 'd1', name: 'D' }],
      symbols: [{ uuid: 's1', name: 'S' }],
      footprints: [],
      models3D: [],
      cbbs: [],
      panelLibraries: [],
    },
  };

  function bridge(found: Set<string>) {
    return vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === 'sys.importLibrary') return importReply;
      if (method === 'api.call') {
        const id = params.args[0];
        return { result: found.has(id) ? { uuid: id, libraryUuid: params.args[1] } : null };
      }
      throw new Error(method);
    });
  }

  it('requires an .elibz file unless converting', async () => {
    const { run } = setup();
    expect(await run(NAME, { filePath: 'lib.SchLib', libraryUuid: 'L' })).toMatchObject({
      errorCode: 'FILE_EXTENSION_MISMATCH',
    });
    expect(
      await run(NAME, { filePath: 'lib.SchLib', libraryUuid: 'L', convertFrom: 'altium' }),
    ).toMatchObject({ status: 'preview' });
  });

  it('verifies every imported item via LIB_*.get', async () => {
    const call = bridge(new Set(['d1', 's1']));
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    const reads = call.mock.calls.filter(([m]) => m === 'api.call').map(([, p]) => p);
    expect(reads.map((p) => [p.path, p.args])).toEqual([
      ['LIB_Device.get', ['d1', 'L']],
      ['LIB_Symbol.get', ['s1', 'L']],
    ]);
    expect(out).toMatchObject({
      success: true,
      writeOutcome: 'applied',
      verified: true,
      library: { libraryUuid: 'L', counts: { devices: 1, symbols: 1 }, unresolved: [] },
    });
  });

  it('marks unresolved items unknown, never applied', async () => {
    const { run } = setup(bridge(new Set(['d1'])));
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      library: { unresolved: [{ kind: 'symbols', uuid: 's1' }] },
    });
  });

  it('stops the item read-back at the first LIB_*.get timeout (codex-r5 #14)', async () => {
    const call = vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === 'sys.importLibrary') return importReply;
      if (method === 'api.call') {
        if (params.path === 'LIB_Device.get') throw timeout();
        return { result: { uuid: params.args[0], libraryUuid: params.args[1] } };
      }
      throw new Error(method);
    });
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    const reads = call.mock.calls.filter(([m]) => m === 'api.call').map(([, p]) => p.path);
    expect(reads).toEqual(['LIB_Device.get']);
    expect(out).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
    expect(out.errors.join(' ')).toContain('BRIDGE_TIMEOUT');
    expect(out.library.unresolved).toHaveLength(2);
  });

  it('does not verify an import result that repeats an item uuid (codex-r5 #14)', async () => {
    const call = vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === 'sys.importLibrary') {
        return {
          result: {
            ...importReply.result,
            devices: [importReply.result.devices[0], importReply.result.devices[0]],
          },
        };
      }
      return { result: { uuid: params.args[0], libraryUuid: params.args[1] } };
    });
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
  });

  it('converts in the import RPC and dry-runs conversion in preview', async () => {
    const call = vi.fn(async (method: string) =>
      method === 'sys.convertLibrary' ? { converted: { byteLength: 3 } } : { result: null },
    );
    const { run } = setup(call);
    const preview = await run(NAME, {
      filePath: 'lib.SchLib',
      projectUuid: 'P',
      convertFrom: 'altium',
      dryRun: true,
    });
    expect(call.mock.calls[0][0]).toBe('sys.convertLibrary');
    expect(call.mock.calls[0][1]).toMatchObject({ from: 'altium' });
    expect(preview).toMatchObject({ status: 'preview', writeOutcome: 'not_attempted' });
    const out = await run(NAME, {
      filePath: 'lib.SchLib',
      projectUuid: 'P',
      convertFrom: 'altium',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(call.mock.calls[1][1]).toMatchObject({ projectUuid: 'P', convertFrom: 'altium' });
    // Native undefined is documented as failure, but the library was not re-read (review M3).
    expect(out).toMatchObject({
      status: 'unknown',
      writeOutcome: 'unknown',
      errorCode: 'IMPORT_RETURNED_UNDEFINED',
    });
    expect(out.hint).toContain('before any retry');
  });

  it('treats a pre-native extension refusal as not_attempted', async () => {
    const call = vi.fn(async () => {
      throw Object.assign(new Error('bad'), { code: 'CONVERSION_FAILED' });
    });
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.SchLib',
      libraryUuid: 'L',
      convertFrom: 'disa',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'CONVERSION_FAILED' });
  });

  it.each([
    ['overwrite mode with every new item resolved', 'overwrite', [{ uuid: 'd1', name: 'D' }]],
    ['overwrite mode where every item collided', 'overwrite', []],
    ['an empty create result', 'create', []],
  ])('never reports %s as verified (review M2)', async (_label, mode, devices) => {
    const reply = {
      result: { ...importReply.result, mode, devices, symbols: [] as Array<{ uuid: string }> },
    };
    const call = vi.fn(async (method: string, params: Record<string, any>) =>
      method === 'sys.importLibrary'
        ? reply
        : { result: { uuid: params.args[0], libraryUuid: params.args[1] } },
    );
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({
      success: false,
      status: 'unverified',
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'READBACK_UNCONFIRMED',
    });
  });

  it.each([
    ['a missing mode', { mode: undefined }],
    ['an unknown mode', { mode: 'merge' }],
    ['a missing libraryName', { libraryName: undefined }],
    ['a missing item array', { footprints: undefined }],
    ['a null item array', { cbbs: null }],
    ['an item without a name', { devices: [{ uuid: 'd1' }] }],
  ])('treats an import result with %s as unknown (R4 #18)', async (_label, patch) => {
    const reply = { result: { ...importReply.result, ...patch } };
    const call = vi.fn(async (method: string, params: Record<string, any>) =>
      method === 'sys.importLibrary'
        ? reply
        : { result: { uuid: params.args[0], libraryUuid: params.args[1] } },
    );
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'IMPORT_REPLY_INVALID',
    });
  });

  it.each([
    ['a different library', 'OTHER'],
    ['no library', undefined],
  ])('does not verify an item whose getter claims %s (R4 #18)', async (_label, owner) => {
    const call = vi.fn(async (method: string, params: Record<string, any>) =>
      method === 'sys.importLibrary'
        ? importReply
        : { result: { uuid: params.args[0], libraryUuid: owner } },
    );
    const { run } = setup(call);
    const out = await run(NAME, {
      filePath: 'lib.elibz',
      libraryUuid: 'L',
      mode: 'apply',
      confirmWrite: true,
    });
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      verified: false,
      library: {
        unresolved: [
          { kind: 'devices', uuid: 'd1' },
          { kind: 'symbols', uuid: 's1' },
        ],
      },
    });
  });

  it('is annotated destructive because same-name items are overwritten (review M2)', () => {
    const { registry } = setup();
    expect(registry.get(NAME)!.annotations).toMatchObject({ destructiveHint: true });
  });

  it('requires exactly one target', () => {
    const { registry } = setup();
    const schema = registry.get(NAME)!.inputSchema;
    expect(schema.safeParse({ filePath: 'lib.elibz' }).success).toBe(false);
    expect(
      schema.safeParse({ filePath: 'lib.elibz', libraryUuid: 'a', projectUuid: 'b' }).success,
    ).toBe(false);
  });
});

describe('easyeda_export_source_file', () => {
  const NAME = 'easyeda_export_source_file';
  const payload = {
    base64: Buffer.from('EPRO').toString('base64'),
    fileName: 'proj.epro2',
    mimeType: 'application/octet-stream',
    byteLength: 4,
  };

  it('rejects any password field', () => {
    const { registry } = setup();
    expect(
      registry.get(NAME)!.inputSchema.safeParse({ kind: 'project', password: 'x' }).success,
    ).toBe(false);
  });

  it('does not overwrite: default names get a free suffix, an explicit filePath is refused (review L1)', async () => {
    const reply = { ...payload, fileName: 'again.epro2' };
    const { run } = setup(vi.fn(async () => reply));
    const first = await run(NAME, { kind: 'project', fileType: 'epro2' });
    const second = await run(NAME, { kind: 'project', fileType: 'epro2' });
    expect(first).toMatchObject({ exported: true, file_name: 'again.epro2' });
    expect(second).toMatchObject({ exported: true, file_name: 'again-1.epro2' });
    expect(fs.readFileSync(first.file_path, 'utf8')).toBe('EPRO');
    const explicit = await run(NAME, {
      kind: 'project',
      fileType: 'epro2',
      filePath: 'again.epro2',
    });
    expect(explicit).toMatchObject({ exported: false, error_code: 'FILE_EXISTS' });
  });

  it('writes the exported file into ARTIFACT_DIR with sha256', async () => {
    const call = vi.fn(async () => payload);
    const { run } = setup(call);
    const out = await run(NAME, { kind: 'project', fileType: 'epro2' });
    expect(call).toHaveBeenCalledWith(
      'sys.exportFile',
      { kind: 'project', fileType: 'epro2' },
      { timeoutMs: 300_000 },
    );
    expect(out).toMatchObject({ exported: true, delivery: 'file', file_name: 'proj.epro2' });
    expect(fs.readFileSync(out.file_path, 'utf8')).toBe('EPRO');
    expect(out.sha256).toHaveLength(64);
  });

  it('returns inline content and validates kind rules before calling the bridge', async () => {
    const call = vi.fn(async () => payload);
    const { run } = setup(call);
    expect(await run(NAME, { kind: 'device', uuids: ['a'], delivery: 'inline' })).toMatchObject({
      exported: true,
      content_base64: payload.base64,
    });
    for (const bad of [
      { kind: 'project', uuid: 'x' },
      { kind: 'cbb' },
      { kind: 'symbol' },
      { kind: 'footprint', uuid: 'f', fileType: 'epro' },
      { kind: 'project_by_uuid', uuid: 'p', uuids: ['p'] },
      { kind: 'document', templatePcbUuid: 't' },
    ]) {
      expect(await run(NAME, bad)).toMatchObject({ exported: false, error_code: 'INVALID_PARAMS' });
    }
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('reports empty or oversize payloads as failures', async () => {
    const { run } = setup(
      vi.fn(async () => {
        throw Object.assign(new Error('none'), { code: 'EXPORT_EMPTY' });
      }),
    );
    expect(await run(NAME, { kind: 'schematic' })).toMatchObject({
      exported: false,
      error_code: 'EXPORT_EMPTY',
    });
    const mismatch = setup(vi.fn(async () => ({ ...payload, byteLength: 9 })));
    expect(await mismatch.run(NAME, { kind: 'schematic' })).toMatchObject({
      exported: false,
      error_code: 'EXPORT_SIZE_MISMATCH',
    });
  });
});

describe('easyeda_compare_designs', () => {
  const NAME = 'easyeda_compare_designs';

  /** sys.compare plus DMT_Pcb.getPcbInfo / DMT_Schematic.getSchematicInfo read-backs. */
  function compareBridge(docs: Record<string, { kind: 'pcb' | 'sch'; project: string }>) {
    return vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === 'sys.compare') return { total: 0, truncated: false, differences: [] };
      const doc = docs[params.args[0]];
      const wanted = params.path === 'DMT_Pcb.getPcbInfo' ? 'pcb' : 'sch';
      return {
        result:
          doc?.kind === wanted ? { uuid: params.args[0], parentProjectUuid: doc.project } : null,
      };
    });
  }

  it('reports identical for an empty diff only when both documents read back (review L3)', async () => {
    const call = compareBridge({
      a: { kind: 'pcb', project: 'P' },
      b: { kind: 'sch', project: 'P' },
    });
    const { run } = setup(call);
    expect(await run(NAME, { kind: 'netlist', first: 'a', second: 'b' })).toMatchObject({
      identical: true,
      documentsVerified: true,
      total: 0,
    });
    expect(call.mock.calls[0][1]).toEqual({ kind: 'netlist', first: 'a', second: 'b' });
  });

  it('reports "no differences reported", not identical, when a document is missing (review L3)', async () => {
    const { run } = setup(compareBridge({ a: { kind: 'pcb', project: 'P' } }));
    const out = await run(NAME, { kind: 'netlist', first: 'a', second: 'typo' });
    expect(out).toMatchObject({ total: 0, documentsVerified: false });
    expect(out).not.toHaveProperty('identical');
    expect(out.note).toMatch(/No differences reported/);

    const otherProject = setup(
      compareBridge({ a: { kind: 'pcb', project: 'P' }, b: { kind: 'pcb', project: 'Q' } }),
    );
    const out2 = await otherProject.run(NAME, {
      kind: 'netlist',
      first: 'a',
      second: { projectUuid: 'P', documentUuid: 'b' },
    });
    expect(out2).toMatchObject({ documentsVerified: false });
    expect(out2).not.toHaveProperty('identical');

    const unreadable = setup(
      vi.fn(async (method: string) => {
        if (method === 'sys.compare') return { total: 0, truncated: false, differences: [] };
        throw new Error('bridge down');
      }),
    );
    const out3 = await unreadable.run(NAME, { kind: 'netlist', first: 'a', second: 'b' });
    expect(out3).toMatchObject({ documentsVerified: false });
    expect(out3).not.toHaveProperty('identical');
  });

  it('stops document read-backs at the first timeout instead of trying another kind (codex-r5 #14)', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'sys.compare') return { total: 0, truncated: false, differences: [] };
      throw timeout();
    });
    const { run } = setup(call);
    const out = await run(NAME, { kind: 'netlist', first: 'a', second: 'b' });
    expect(call.mock.calls.filter(([m]) => m === 'api.call')).toHaveLength(1);
    expect(out).toMatchObject({ documentsVerified: false });
    expect(out).not.toHaveProperty('identical');
    expect(out.note).toMatch(/timed out/);
  });

  it('maps pcb sources and options to native shapes', async () => {
    const call = vi.fn(async () => ({ truncated: false, data: { changes: [] } }));
    const { run } = setup(call);
    const out = await run(NAME, {
      kind: 'pcb',
      first: { projectUuid: 'P', documentUuid: 'B1' },
      second: 'B2',
      pcbOptions: { unit: 'mm', deviation: 0.1 },
    });
    expect(call.mock.calls[0][1]).toEqual({
      kind: 'pcb',
      first: { projectUuid: 'P', pcbUuid: 'B1' },
      second: 'B2',
      options: { valUnit: 'mm', deviation: 0.1 },
    });
    expect(out).toMatchObject({ kind: 'pcb', data: { changes: [] } });
    expect(out).not.toHaveProperty('identical');
  });

  it('throws on comparison failure instead of reporting no differences', async () => {
    const call = vi.fn(async () => {
      throw Object.assign(new Error('Comparison failed: SAME_SCH'), { code: 'COMPARE_FAILED' });
    });
    const { run } = setup(call);
    await expect(run(NAME, { kind: 'schematic', first: 'a', second: 'a' })).rejects.toThrow(
      /COMPARE_FAILED/,
    );
    const empty = setup(vi.fn(async () => ({ truncated: false, data: null })));
    await expect(empty.run(NAME, { kind: 'pcb', first: 'a', second: 'b' })).rejects.toThrow(
      /COMPARE_REPLY_INVALID/,
    );
  });

  it('caps netlist differences at 500 even if the extension sends more', async () => {
    const differences = Array.from({ length: 600 }, (_, i) => ({
      type: 'Net',
      object: `N${i}`,
      netlist1Name: [],
      netlist2Name: [],
    }));
    const { run } = setup(vi.fn(async () => ({ total: 600, truncated: false, differences })));
    const out = await run(NAME, { kind: 'netlist', first: 'a', second: 'b' });
    expect(out.differences).toHaveLength(500);
    expect(out).toMatchObject({ truncated: true, identical: false });
  });

  it('rejects other-project sources for schematic comparison', () => {
    const { registry } = setup();
    const schema = registry.get(NAME)!.inputSchema;
    expect(
      schema.safeParse({
        kind: 'schematic',
        first: { projectUuid: 'P', documentUuid: 'S' },
        second: 'b',
      }).success,
    ).toBe(false);
  });
});
