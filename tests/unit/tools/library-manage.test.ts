import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerLibraryManageTools } from '../../../src/tools/L1_library_manage.js';
import {
  ToolRegistry,
  getRequiredToolScopes,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Handler = (args: unknown[]) => unknown;
type Handlers = Record<string, Handler>;

const SEARCH = 'easyeda_library_search';
const MANAGE = 'easyeda_library_manage_item';
const GET = 'easyeda_library_get_source';
const UPDATE = 'easyeda_library_update_source';
const APPLY = { mode: 'apply', confirmWrite: true } as const;
const BASE = '["DOCTYPE","FOOTPRINT","1.1"]\n["PAD","e1",1,2]\n';
const NEXT = '["DOCTYPE","FOOTPRINT","1.1"]\n["PAD","e1",3,4]\n';
const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const timeout = () => Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libsrc-'));
  fs.writeFileSync(path.join(dir, 'next.efoo'), NEXT);
  fs.writeFileSync(path.join(dir, 'next.bin'), NEXT);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function sourceFiles(): string[] {
  const folder = path.join(dir, 'library-source');
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
}

function setup(handlers: Handlers, config: Record<string, unknown> = {}) {
  const registry = new ToolRegistry();
  registerLibraryManageTools(registry);
  const calls: Array<{ path: string; args: unknown[] }> = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe('api.call');
    // Library tools never carry pinned PCB/schematic document targets.
    expect(params).not.toHaveProperty('expectedPcbUuid');
    expect(params).not.toHaveProperty('expectedSchematicPageUuid');
    expect(params).not.toHaveProperty('expectedProjectUuid');
    const p = String(params.path);
    const args = params.args as unknown[];
    calls.push({ path: p, args });
    const handler = handlers[p];
    if (!handler) throw Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' });
    return { path: p, result: handler(args) };
  });
  const ctx = {
    bridge: { connected: true, call },
    config: { bridgeTimeoutMs: 15000, artifactDir: dir, ...config },
  } as unknown as ToolContext;
  const run = (name: string, input: Record<string, unknown>) =>
    registry.get(name)!.handler(ctx, input) as Promise<Record<string, any>>;
  const pathsOf = (re: RegExp) => calls.filter((entry) => re.test(entry.path));
  return { registry, run, calls, pathsOf };
}

describe('metadata', () => {
  it('registers four full-profile library tools with honest risk metadata', () => {
    const { registry } = setup({});
    expect(registry.get(SEARCH)).toMatchObject({
      risk: 'low',
      sideEffect: 'read-only',
      confirmWrite: false,
      group: 'library',
      profile: 'full',
    });
    expect(registry.get(GET)).toMatchObject({
      risk: 'low',
      sideEffect: 'artifact-write',
      confirmWrite: false,
      group: 'library',
      profile: 'full',
    });
    for (const name of [MANAGE, UPDATE]) {
      const tool = registry.get(name)!;
      expect(tool).toMatchObject({
        risk: 'high',
        sideEffect: 'design-mutation',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
        group: 'library',
        profile: 'full',
        version: '1.0.0',
        annotations: { destructiveHint: true },
      });
      expect(remoteRiskForTool(tool)).toBe('destructive');
      expect(getRequiredToolScopes(tool)).toEqual(['library:write']);
    }
  });
});

describe('easyeda_library_search', () => {
  it('resolves the system library and passes paging after classification and symbolType', async () => {
    const { run, calls } = setup({
      'LIB_LibrariesList.getSystemLibraryUuid': () => 'sys',
      'LIB_Symbol.search': () => [{ uuid: 's1', name: 'R', libraryUuid: 'sys', type: 2, extra: 1 }],
    });
    const out = await run(SEARCH, { kind: 'symbol', key: 'R' });
    expect(calls.at(-1)).toEqual({
      path: 'LIB_Symbol.search',
      args: ['R', 'sys', [], null, 20, 1],
    });
    expect(out).toMatchObject({
      success: true,
      libraryUuid: 'sys',
      count: 1,
      items: [{ uuid: 's1', name: 'R', type: 2 }],
    });
    expect(out.items[0]).not.toHaveProperty('extra');
  });

  it('passes device symbolType and explicit paging', async () => {
    const { run, calls } = setup({ 'LIB_Device.search': () => [] });
    await run(SEARCH, {
      kind: 'device',
      key: '0402',
      libraryUuid: 'lib',
      symbolType: 2,
      page: 3,
      pageSize: 5,
    });
    expect(calls.at(-1)?.args).toEqual(['0402', 'lib', [], 2, 5, 3]);
  });

  it('falls back to an empty-key footprint scan when a keyed search returns nothing', async () => {
    const { run, calls } = setup({
      'LIB_Footprint.search': (args) =>
        args[0] === ''
          ? [
              { uuid: 'f1', name: 'R0402' },
              { uuid: 'f2', name: 'C0603', description: 'cap 0402 alt' },
              { uuid: 'f3', name: 'SOT23' },
            ]
          : [],
    });
    const out = await run(SEARCH, { kind: 'footprint', key: '0402', libraryUuid: 'lib' });
    expect(calls.map((entry) => entry.args[0])).toEqual(['0402', '']);
    expect(out).toMatchObject({
      success: true,
      count: 2,
      fallback: { used: true, scannedItems: 3, complete: true },
    });
    expect(out.items.map((item: { uuid: string }) => item.uuid)).toEqual(['f1', 'f2']);
    expect(out.warnings.join(' ')).toMatch(/fell back|empty key/i);
  });

  it('falls back when a keyed footprint search throws, but not on a timeout', async () => {
    const thrown = setup({
      'LIB_Footprint.search': (args) => {
        if (args[0] !== '') throw new Error('flaky');
        return [{ uuid: 'f1', name: 'R0402' }];
      },
    });
    expect(
      (await thrown.run(SEARCH, { kind: 'footprint', key: 'r04', libraryUuid: 'l' })).fallback
        ?.used,
    ).toBe(true);
    const timed = setup({
      'LIB_Footprint.search': () => {
        throw timeout();
      },
    });
    const out = await timed.run(SEARCH, { kind: 'footprint', key: 'r04', libraryUuid: 'l' });
    expect(out).toMatchObject({ success: false, errorCode: 'BRIDGE_TIMEOUT' });
  });

  it('rejects a non-list result and symbolType on other kinds', async () => {
    const { run, registry } = setup({ 'LIB_Cbb.search': () => null });
    const out = await run(SEARCH, { kind: 'cbb', key: '', libraryUuid: 'l' });
    expect(out).toMatchObject({ success: false, errorCode: 'SEARCH_RESULT_INVALID' });
    expect(
      registry.get(SEARCH)!.inputSchema.safeParse({ kind: 'footprint', symbolType: 2 }).success,
    ).toBe(false);
  });
});

describe('easyeda_library_manage_item', () => {
  const footprint = {
    uuid: 'f1',
    libraryUuid: 'lib',
    name: 'R0402',
    description: 'd',
    classification: [],
  };

  it('previews delete with reads only and asks for confirmName', async () => {
    const { run, pathsOf } = setup({ 'LIB_Footprint.get': () => footprint });
    const out = await run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
    });
    expect(pathsOf(/\.delete$/)).toEqual([]);
    expect(out).toMatchObject({
      status: 'preview',
      currentName: 'R0402',
      plan: { nativeCall: 'LIB_Footprint.delete', args: ['f1', 'lib'] },
    });
    expect(out.warnings.join(' ')).toMatch(/confirmName/);
  });

  it('refuses a confirmName mismatch and a missing item', async () => {
    const { run, pathsOf } = setup({
      'LIB_Footprint.get': (args) => (args[0] === 'f1' ? footprint : null),
    });
    const a = await run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
      confirmName: 'r0402',
      ...APPLY,
    });
    expect(a.errorCode).toBe('CONFIRM_NAME_MISMATCH');
    const b = await run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f9',
      libraryUuid: 'lib',
      confirmName: 'x',
      ...APPLY,
    });
    expect(b.errorCode).toBe('ITEM_NOT_FOUND');
    expect(pathsOf(/\.delete$/)).toEqual([]);
  });

  it('verifies a delete by get and a search that listed the UUID before and not after', async () => {
    let deleted = false;
    const { run } = setup({
      'LIB_Footprint.get': () => (deleted ? null : footprint),
      'LIB_Footprint.delete': () => {
        deleted = true;
        return true;
      },
      'LIB_Footprint.search': () => [
        { uuid: 'other', name: 'R0402' },
        ...(deleted ? [] : [{ uuid: 'f1', name: 'R0402' }]),
      ],
    });
    const out = await run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
      confirmName: 'R0402',
      ...APPLY,
    });
    expect(out).toMatchObject({ success: true, status: 'applied', verified: true });
  });

  it('keeps an uncorroborated delete unverified and a false delete not_applied', async () => {
    let deleted = false;
    const uncorroborated = setup({
      'LIB_Footprint.get': () => (deleted ? null : footprint),
      'LIB_Footprint.delete': () => {
        deleted = true;
        return true;
      },
    });
    const a = await uncorroborated.run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
      confirmName: 'R0402',
      ...APPLY,
    });
    expect(a).toMatchObject({
      success: false,
      status: 'unverified',
      writeOutcome: 'applied',
      verified: false,
    });
    const refused = setup({
      'LIB_Footprint.get': () => footprint,
      'LIB_Footprint.delete': () => undefined,
    });
    const b = await refused.run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
      confirmName: 'R0402',
      ...APPLY,
    });
    expect(b).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_DELETE_FAILED' });
  });

  it('reports a delete timeout as unknown without retrying', async () => {
    const { run, pathsOf } = setup({
      'LIB_Footprint.get': () => footprint,
      'LIB_Footprint.delete': () => {
        throw timeout();
      },
    });
    const out = await run(MANAGE, {
      kind: 'footprint',
      action: 'delete',
      uuid: 'f1',
      libraryUuid: 'lib',
      confirmName: 'R0402',
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(pathsOf(/\.delete$/)).toHaveLength(1);
  });

  it('renames a device with minimal modify args and flags lost fields', async () => {
    const device = {
      uuid: 'd1',
      name: 'Old',
      association: { symbol: { uuid: 's' }, images: ['img'] },
    };
    let current: Record<string, unknown> = device;
    const { run, calls } = setup({
      'LIB_Device.get': () => current,
      'LIB_Device.modify': (args) => {
        current = { ...device, name: args[2], association: { symbol: { uuid: 's' } } };
        return true;
      },
    });
    const out = await run(MANAGE, {
      kind: 'device',
      action: 'rename',
      uuid: 'd1',
      libraryUuid: 'lib',
      newName: 'New',
      ...APPLY,
    });
    expect(calls.find((entry) => entry.path === 'LIB_Device.modify')?.args).toEqual([
      'd1',
      'lib',
      'New',
    ]);
    expect(out).toMatchObject({ writeOutcome: 'applied', verified: false, status: 'unverified' });
    expect(out.warnings.join(' ')).toMatch(/thumbnail/);
  });

  it('verifies a symbol rename and reports an unchanged false as not_applied', async () => {
    let name = 'Old';
    const ok = setup({
      'LIB_Symbol.get': () => ({ uuid: 's1', name }),
      'LIB_Symbol.modify': (args) => {
        name = String(args[2]);
        return true;
      },
    });
    const a = await ok.run(MANAGE, {
      kind: 'symbol',
      action: 'rename',
      uuid: 's1',
      libraryUuid: 'lib',
      newName: 'New',
      ...APPLY,
    });
    expect(a).toMatchObject({ success: true, status: 'applied', result: { name: 'New' } });
    const refused = setup({
      'LIB_Symbol.get': () => ({ uuid: 's1', name: 'Old' }),
      'LIB_Symbol.modify': () => false,
    });
    const b = await refused.run(MANAGE, {
      kind: 'symbol',
      action: 'rename',
      uuid: 's1',
      libraryUuid: 'lib',
      newName: 'New',
      ...APPLY,
    });
    expect(b).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_RENAME_FAILED' });
  });

  it('copies with an explicit classification slot only when a name follows', async () => {
    const { run, calls } = setup({
      'LIB_3DModel.get': (args) =>
        args[0] === 'm1' ? { uuid: 'm1', name: 'Body' } : { uuid: 'm2', name: 'Body2' },
      'LIB_3DModel.search': () => [],
      'LIB_3DModel.copy': () => 'm2',
    });
    const out = await run(MANAGE, {
      kind: 'model3d',
      action: 'copy',
      uuid: 'm1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
      newName: 'Body2',
      ...APPLY,
    });
    expect(calls.find((entry) => entry.path === 'LIB_3DModel.copy')?.args).toEqual([
      'm1',
      'lib',
      'mine',
      [],
      'Body2',
    ]);
    // R4 #12: an empty keyed search is not a complete baseline, so freshness stays unproven.
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'applied',
      verified: false,
      result: { uuid: 'm2', libraryUuid: 'mine', name: 'Body2' },
    });
    const plain = setup({ 'LIB_Cbb.get': () => ({ uuid: 'c1', name: 'M' }) });
    const preview = await plain.run(MANAGE, {
      kind: 'cbb',
      action: 'copy',
      uuid: 'c1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
    });
    expect(preview.plan.args).toEqual(['c1', 'lib', 'mine']);
  });

  it('refuses a copy name clash and never infers a failed copy from equal search counts', async () => {
    const clash = setup({
      'LIB_Footprint.get': () => footprint,
      'LIB_Footprint.search': () => [{ uuid: 'x', name: 'Copy' }],
    });
    const a = await clash.run(MANAGE, {
      kind: 'footprint',
      action: 'copy',
      uuid: 'f1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
      newName: 'Copy',
      ...APPLY,
    });
    expect(a.errorCode).toBe('NAME_IN_USE');
    const none = setup({
      'LIB_Footprint.get': () => footprint,
      'LIB_Footprint.search': () => [],
      'LIB_Footprint.copy': () => null,
    });
    const b = await none.run(MANAGE, {
      kind: 'footprint',
      action: 'copy',
      uuid: 'f1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
      newName: 'Copy',
      ...APPLY,
    });
    // R3 #16: two zero-hit keyed searches are not proof that nothing was copied.
    expect(b).toMatchObject({ writeOutcome: 'unknown', errorCode: 'OUTCOME_UNKNOWN' });
  });

  const deleteF1 = {
    kind: 'footprint',
    action: 'delete',
    uuid: 'f1',
    libraryUuid: 'lib',
    confirmName: 'R0402',
    ...APPLY,
  } as const;

  it('does not corroborate a delete with a zero-match or malformed search (R3 #16)', async () => {
    for (const results of [[], [{ uuid: 'other', name: 'R0402' }, { name: 'no uuid' }]]) {
      let deleted = false;
      const { run } = setup({
        'LIB_Footprint.get': () => (deleted ? null : footprint),
        'LIB_Footprint.delete': () => {
          deleted = true;
          return true;
        },
        'LIB_Footprint.search': () => (deleted ? results : [footprint, ...results]),
      });
      const out = await run(MANAGE, deleteF1);
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false, status: 'unverified' });
    }
  });

  it('treats a non-record or mismatched get() result as unreadable, not absent (R3 #16)', async () => {
    for (const ghost of ['', 0, [], { uuid: 'other' }, { uuid: 'f1', libraryUuid: 'elsewhere' }]) {
      let deleted = false;
      const { run } = setup({
        'LIB_Footprint.get': () => (deleted ? ghost : footprint),
        'LIB_Footprint.delete': () => {
          deleted = true;
          return true;
        },
        'LIB_Footprint.search': () => (deleted ? [] : [footprint]),
      });
      const out = await run(MANAGE, deleteF1);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    }
  });

  it('does not verify a copy whose returned UUID existed before the copy (R3 #11)', async () => {
    for (const returned of ['f1', 'existing']) {
      const { run } = setup({
        'LIB_Footprint.get': (args) => ({ ...footprint, uuid: args[0], libraryUuid: args[1] }),
        'LIB_Footprint.search': () => [{ uuid: 'existing', name: 'R0402' }],
        'LIB_Footprint.copy': () => returned,
      });
      const out = await run(MANAGE, {
        kind: 'footprint',
        action: 'copy',
        uuid: 'f1',
        libraryUuid: 'lib',
        targetLibraryUuid: 'lib',
        ...APPLY,
      });
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        verified: false,
        errorCode: 'COPY_NOT_FRESH',
      });
    }
  });

  it('never verifies copy freshness from an incomplete name search (R4 #12)', async () => {
    // The destination already holds `existing`, but the keyed search does not list it.
    const { run } = setup({
      'LIB_Footprint.get': (args) => ({ ...footprint, uuid: args[0], libraryUuid: args[1] }),
      'LIB_Footprint.search': () => [],
      'LIB_Footprint.copy': () => 'existing',
    });
    const out = await run(MANAGE, {
      kind: 'footprint',
      action: 'copy',
      uuid: 'f1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
      ...APPLY,
    });
    expect(out).toMatchObject({
      success: false,
      status: 'unverified',
      writeOutcome: 'applied',
      verified: false,
      result: { uuid: 'existing', libraryUuid: 'mine' },
    });
    expect(out.errors.join(' ')).toMatch(/COPY_FRESHNESS_UNPROVEN/);
  });

  it('keeps a copy unverified when the target library could not be captured first', async () => {
    const { run } = setup({
      'LIB_Footprint.get': (args) => ({ ...footprint, uuid: args[0], libraryUuid: args[1] }),
      'LIB_Footprint.search': () => null,
      'LIB_Footprint.copy': () => 'f2',
    });
    const out = await run(MANAGE, {
      kind: 'footprint',
      action: 'copy',
      uuid: 'f1',
      libraryUuid: 'lib',
      targetLibraryUuid: 'mine',
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
    expect(out.errors.join(' ')).toMatch(/COPY_FRESHNESS_UNPROVEN/);
  });

  it('makes no read-back calls after a timed-out write (R3 #17)', async () => {
    const { run, calls } = setup({
      'LIB_Footprint.get': () => footprint,
      'LIB_Footprint.search': () => [footprint],
      'LIB_Footprint.delete': () => {
        throw timeout();
      },
    });
    const out = await run(MANAGE, deleteF1);
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    const index = calls.findIndex((entry) => entry.path === 'LIB_Footprint.delete');
    expect(calls.slice(index + 1)).toEqual([]);
  });
});

describe('easyeda_library_get_source', () => {
  it('explains a symbol source timeout as the documented non-settling native (review L4)', async () => {
    const symbol = setup({
      'LIB_Symbol.getDocumentSource': () => {
        throw timeout();
      },
    });
    const out = await symbol.run(GET, { kind: 'symbol', uuid: 's1', libraryUuid: 'lib' });
    expect(out).toMatchObject({ success: false, errorCode: 'BRIDGE_TIMEOUT' });
    expect(out.errors[0]).toMatch(/documented not to settle/);
    const update = await symbol.run(UPDATE, {
      kind: 'symbol',
      uuid: 's1',
      libraryUuid: 'lib',
      source: NEXT,
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(update).toMatchObject({ errorCode: 'BRIDGE_TIMEOUT', writeOutcome: 'not_attempted' });
    expect(JSON.stringify(update)).toMatch(/documented not to settle/);
    const footprint = setup({
      'LIB_Footprint.getDocumentSource': () => {
        throw timeout();
      },
    });
    const out2 = await footprint.run(GET, { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' });
    expect(out2.errors[0]).not.toMatch(/documented not to settle/);
  });

  it('writes the source into the artifact folder with its hash', async () => {
    const { run, calls } = setup({ 'LIB_Footprint.getDocumentSource': () => BASE });
    const out = await run(GET, { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' });
    expect(calls[0]).toEqual({ path: 'LIB_Footprint.getDocumentSource', args: ['f1', 'lib'] });
    expect(out).toMatchObject({
      success: true,
      delivery: 'file',
      sha256: sha(BASE),
      format: 'ndjson',
    });
    expect(out).not.toHaveProperty('source');
    expect(fs.readFileSync(out.filePath, 'utf8')).toBe(BASE);
    expect(out.relativePath).toMatch(/^library-source[\\/]footprint-f1-source-/);
  });

  it('never writes through a library-source junction/symlink that leaves ARTIFACT_DIR', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'libsrc-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'libsrc-outside-'));
    try {
      try {
        // 'junction' needs no privilege on Windows; POSIX ignores the type and makes a symlink.
        fs.symlinkSync(outside, path.join(root, 'library-source'), 'junction');
      } catch {
        // Only when the OS refuses to create the link at all.
        t.skip();
      }
      const { run } = setup(
        { 'LIB_Footprint.getDocumentSource': () => BASE },
        { artifactDir: root },
      );
      const out = await run(GET, { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' });
      expect(out).toMatchObject({ success: false, errorCode: 'PATH_NOT_ALLOWED' });
      expect(out).not.toHaveProperty('filePath');
      expect(fs.readdirSync(outside)).toEqual([]);

      // A dangling link must not make the server create the missing target outside either.
      fs.rmSync(path.join(root, 'library-source'), { recursive: true, force: true });
      fs.symlinkSync(
        path.join(outside, 'missing', 'deep'),
        path.join(root, 'library-source'),
        'junction',
      );
      const dangling = await run(GET, { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' });
      expect(dangling.success).toBe(false);
      expect(['PATH_NOT_ALLOWED', 'FILE_WRITE_FAILED']).toContain(dangling.errorCode);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(path.join(root, 'library-source'), { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('creates the library-source folder beneath a fresh ARTIFACT_DIR', async () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'libsrc-new-')), 'artifacts');
    try {
      const { run } = setup(
        { 'LIB_Footprint.getDocumentSource': () => BASE },
        { artifactDir: root },
      );
      const out = await run(GET, { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' });
      expect(out).toMatchObject({ success: true });
      expect(path.dirname(out.filePath)).toBe(path.join(root, 'library-source'));
      expect(fs.readFileSync(out.filePath, 'utf8')).toBe(BASE);
    } finally {
      fs.rmSync(path.dirname(root), { recursive: true, force: true });
    }
  });

  it('returns inline text up to 256 KiB and refuses larger inline sources', async () => {
    const small = setup({ 'LIB_Symbol.getDocumentSource': () => BASE });
    const a = await small.run(GET, {
      kind: 'symbol',
      uuid: 's1',
      libraryUuid: 'lib',
      delivery: 'both',
    });
    expect(a).toMatchObject({ success: true, source: BASE });
    const big = 'x'.repeat(256 * 1024 + 1);
    const large = setup({ 'LIB_Symbol.getDocumentSource': () => big });
    const b = await large.run(GET, {
      kind: 'symbol',
      uuid: 's1',
      libraryUuid: 'lib',
      delivery: 'inline',
    });
    expect(b).toMatchObject({
      success: false,
      errorCode: 'SOURCE_TOO_LARGE_FOR_INLINE',
      sha256: sha(big),
    });
  });

  it('defaults to inline on a remote relay and refuses server files there', async () => {
    const hosted = setup(
      { 'LIB_Symbol.getDocumentSource': () => BASE },
      { MCP_BRIDGE_BACKEND: 'remote_relay' },
    );
    const before = sourceFiles().length;
    const a = await hosted.run(GET, { kind: 'symbol', uuid: 's1', libraryUuid: 'lib' });
    expect(a).toMatchObject({ success: true, delivery: 'inline', source: BASE });
    const b = await hosted.run(GET, {
      kind: 'symbol',
      uuid: 's1',
      libraryUuid: 'lib',
      delivery: 'file',
    });
    expect(b.errorCode).toBe('HOSTED_FILE_UNSUPPORTED');
    expect(sourceFiles()).toHaveLength(before);
  });

  it('reports a missing source', async () => {
    const { run } = setup({ 'LIB_Symbol.getDocumentSource': () => null });
    const out = await run(GET, { kind: 'symbol', uuid: 's1', libraryUuid: 'lib' });
    expect(out).toMatchObject({ success: false, errorCode: 'SOURCE_NOT_FOUND' });
  });
});

describe('easyeda_library_update_source', () => {
  const target = { kind: 'footprint', uuid: 'f1', libraryUuid: 'lib' } as const;

  function sourceState(initial = BASE) {
    const state = { text: initial };
    return {
      state,
      handlers: {
        'LIB_Footprint.getDocumentSource': () => state.text,
      } as Handlers,
    };
  }

  it('previews with a base check and diff and makes no write or backup', async () => {
    const { handlers } = sourceState();
    const { run, pathsOf } = setup(handlers);
    const before = sourceFiles().length;
    const out = await run(UPDATE, { ...target, source: NEXT, expectedBaseSha256: sha(BASE) });
    expect(out).toMatchObject({
      success: true,
      status: 'preview',
      baseSha256: sha(BASE),
      newSha256: sha(NEXT),
      diff: { changedLines: 1 },
    });
    expect(pathsOf(/updateDocumentSource/)).toEqual([]);
    expect(sourceFiles()).toHaveLength(before);
  });

  it('refuses a stale base hash', async () => {
    const { handlers } = sourceState();
    const { run, pathsOf } = setup(handlers);
    const out = await run(UPDATE, {
      ...target,
      source: NEXT,
      expectedBaseSha256: sha('other'),
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'BASE_SHA_MISMATCH' });
    expect(pathsOf(/updateDocumentSource/)).toEqual([]);
  });

  it('backs up, writes and verifies by re-read hash', async () => {
    const { state, handlers } = sourceState();
    const { run, calls } = setup({
      ...handlers,
      'LIB_Footprint.updateDocumentSource': (args) => {
        state.text = String(args[2]);
        return true;
      },
    });
    const out = await run(UPDATE, {
      ...target,
      sourcePath: 'next.efoo',
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(calls.find((entry) => entry.path.endsWith('updateDocumentSource'))?.args).toEqual([
      'f1',
      'lib',
      NEXT,
    ]);
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      verified: true,
      afterSha256: sha(NEXT),
    });
    expect(out.backup.sha256).toBe(sha(BASE));
    expect(fs.readFileSync(out.backup.filePath, 'utf8')).toBe(BASE);
  });

  it('reads sourcePath through the hardened identity-checked reader (R2 F11)', async () => {
    const { handlers } = sourceState();
    const { run, pathsOf } = setup(handlers);
    const real = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const stats = real(p, o as fs.StatSyncOptions) as fs.BigIntStats;
      return { ...stats, ino: stats.ino + 1n } as unknown as fs.BigIntStats;
    }) as typeof fs.lstatSync);
    try {
      const out = await run(UPDATE, {
        ...target,
        sourcePath: 'next.efoo',
        expectedBaseSha256: sha(BASE),
        ...APPLY,
      });
      expect(out.errorCode).toBe('FILE_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
    expect(pathsOf(/updateDocumentSource/)).toEqual([]);
  });

  it('reports false with an unchanged re-read as not_applied', async () => {
    const { handlers } = sourceState();
    const { run } = setup({ ...handlers, 'LIB_Footprint.updateDocumentSource': () => false });
    const out = await run(UPDATE, {
      ...target,
      source: NEXT,
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_UPDATE_FAILED' });
  });

  it('reports a normalised hash difference as applied but unverified', async () => {
    const { state, handlers } = sourceState();
    const { run } = setup({
      ...handlers,
      'LIB_Footprint.updateDocumentSource': (args) => {
        state.text = String(args[2]).replace(/,/g, ', ');
        return true;
      },
    });
    const out = await run(UPDATE, {
      ...target,
      source: NEXT,
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(out).toMatchObject({
      writeOutcome: 'applied',
      verified: false,
      status: 'unverified',
      errorCode: 'SOURCE_HASH_MISMATCH',
    });
    expect(out.readBack.comparison.normalizedEqual).toBe(true);
    expect(out.warnings.join(' ')).toMatch(/formatting/);
  });

  it('reports a timeout as unknown after one re-read', async () => {
    const { handlers } = sourceState();
    const { run, pathsOf } = setup({
      ...handlers,
      'LIB_Footprint.updateDocumentSource': () => {
        throw timeout();
      },
    });
    const out = await run(UPDATE, {
      ...target,
      source: NEXT,
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(out).toMatchObject({
      writeOutcome: 'unknown',
      errorCode: 'BRIDGE_TIMEOUT',
      afterSha256: sha(BASE),
    });
    expect(pathsOf(/updateDocumentSource/)).toHaveLength(1);
  });

  it('refuses unsafe paths, wrong extensions, format changes, oversize frames and no-ops', async () => {
    const { handlers } = sourceState();
    const { run, pathsOf } = setup(handlers);
    const baseInput = { ...target, expectedBaseSha256: sha(BASE), ...APPLY };
    expect((await run(UPDATE, { ...baseInput, sourcePath: '../escape.efoo' })).errorCode).toBe(
      'PATH_NOT_ALLOWED',
    );
    expect((await run(UPDATE, { ...baseInput, sourcePath: 'next.bin' })).errorCode).toBe(
      'FILE_EXTENSION_MISMATCH',
    );
    expect((await run(UPDATE, { ...baseInput, source: 'not json at all' })).errorCode).toBe(
      'SOURCE_FORMAT_MISMATCH',
    );
    const unchanged = await run(UPDATE, { ...baseInput, source: BASE });
    expect(unchanged).toMatchObject({ status: 'unchanged', writeOutcome: 'not_attempted' });
    const tiny = setup(handlers, { BRIDGE_MAX_PAYLOAD_SIZE: 8200 });
    expect((await tiny.run(UPDATE, { ...baseInput, source: NEXT })).errorCode).toBe(
      'SOURCE_TOO_LARGE',
    );
    expect(pathsOf(/updateDocumentSource/)).toEqual([]);
  });

  it('keeps the backup inline on a remote relay and refuses sourcePath there', async () => {
    const { state, handlers } = sourceState();
    const { run } = setup(
      {
        ...handlers,
        'LIB_Footprint.updateDocumentSource': (args) => {
          state.text = String(args[2]);
          return true;
        },
      },
      { MCP_BRIDGE_BACKEND: 'remote_relay' },
    );
    const refused = await run(UPDATE, {
      ...target,
      sourcePath: 'next.efoo',
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(refused.errorCode).toBe('HOSTED_FILE_UNSUPPORTED');
    const out = await run(UPDATE, {
      ...target,
      source: NEXT,
      expectedBaseSha256: sha(BASE),
      ...APPLY,
    });
    expect(out).toMatchObject({ success: true, backup: { sha256: sha(BASE), content: BASE } });
  });
});
