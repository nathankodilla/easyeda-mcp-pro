import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLibraryAuthoringTools } from '../../../src/tools/L1_library_authoring.js';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';

const LIB = 'lib-personal';
const NAMES = [
  'easyeda_library_list_libraries',
  'easyeda_library_get_item',
  'easyeda_library_create_footprint',
  'easyeda_library_create_symbol',
  'easyeda_library_create_device',
  'easyeda_library_link_3d_model',
  'easyeda_library_open_in_editor',
];

type NativeHandler = (args: unknown[]) => unknown;
type Result = Record<string, any>;

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Fake native world: api.call dispatches on `path` to a handler map. */
function setup(handlers: Record<string, NativeHandler> = {}) {
  const natives = new Map<string, NativeHandler>(Object.entries(handlers));
  const paths: string[] = [];
  const bridgeCall = vi.fn(async (method: string, params: unknown) => {
    if (method !== 'api.call') throw new Error(`unexpected bridge method ${method}`);
    const { path, args } = params as { path: string; args: unknown[] };
    paths.push(path);
    const handler = natives.get(path);
    if (!handler)
      throw coded(`No EasyEDA API implementation found for ${path}`, 'METHOD_NOT_FOUND');
    return { path, result: await handler(args) };
  });
  const ctx = {
    profile: 'full',
    bridge: { connected: true, call: bridgeCall as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
  return { ctx, natives, paths, bridgeCall };
}

const registry = new ToolRegistry();
registerLibraryAuthoringTools(registry);

function tool(name: string): ToolDefinition {
  const found = registry.get(name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

/** Run through the schema + handler; assert the result matches the output schema. */
async function run(name: string, ctx: ToolContext, input: Record<string, unknown>) {
  const def = tool(name);
  const parsed = def.inputSchema.parse(input);
  const result = (await def.handler(ctx, parsed)) as Result;
  expect(def.outputSchema.safeParse(result).success, JSON.stringify(result)).toBe(true);
  return result;
}

const APPLY = { mode: 'apply', confirmWrite: true };

describe('library authoring tool registration', () => {
  it('registers the seven tools with the planned metadata', () => {
    for (const name of NAMES) {
      expect(registry.get(name), name).toBeDefined();
      expect(tool(name).profile).toBe('full');
      expect(tool(name).group).toBe('library');
    }
    expect(tool(NAMES[0]!)).toMatchObject({ risk: 'low', confirmWrite: false });
    expect(tool(NAMES[1]!)).toMatchObject({ risk: 'low', sideEffect: 'read-only' });
    for (const name of NAMES.slice(2, 6)) {
      expect(tool(name)).toMatchObject({
        risk: 'medium',
        sideEffect: 'design-mutation',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
      });
    }
    expect(tool(NAMES[6]!)).toMatchObject({
      risk: 'low',
      sideEffect: 'local-state-write',
      confirmWrite: false,
    });
  });
});

describe('easyeda_library_list_libraries', () => {
  it('merges role getters and the library list', async () => {
    const { ctx } = setup({
      'LIB_LibrariesList.getPersonalLibraryUuid': () => 'p1',
      'LIB_LibrariesList.getProjectLibraryUuid': () => null,
      'LIB_LibrariesList.getSystemLibraryUuid': () => 's1',
      'LIB_LibrariesList.getAllLibrariesList': () => [
        { uuid: 'p1', name: 'Mine' },
        { uuid: 't1', name: 'Team' },
      ],
    });
    const result = await run('easyeda_library_list_libraries', ctx, {});
    expect(result.success).toBe(true);
    expect(result.libraries).toEqual([
      { role: 'personal', uuid: 'p1', name: 'Mine' },
      { role: 'system', uuid: 's1' },
      { role: 'other', uuid: 't1', name: 'Team' },
    ]);
  });

  it('keeps partial results with warnings', async () => {
    const { ctx } = setup({
      'LIB_LibrariesList.getPersonalLibraryUuid': () => 'p1',
      'LIB_LibrariesList.getProjectLibraryUuid': () => {
        throw new Error('no project');
      },
    });
    const result = await run('easyeda_library_list_libraries', ctx, {});
    expect(result.success).toBe(true);
    expect(result.libraries).toEqual([{ role: 'personal', uuid: 'p1' }]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('fails closed when every native call is unavailable', async () => {
    const { ctx } = setup();
    const result = await run('easyeda_library_list_libraries', ctx, {});
    expect(result).toMatchObject({
      success: false,
      errorCode: 'NATIVE_API_UNAVAILABLE',
      libraries: [],
    });
  });
});

describe('easyeda_library_get_item', () => {
  it('reads an item and optional geometry', async () => {
    const { ctx, bridgeCall } = setup({
      'LIB_Footprint.get': () => ({ uuid: 'f', name: 'FP' }),
      'LIB_Footprint.getGeometry': () => ({ uuid: 'f', pads: [] }),
    });
    const result = await run('easyeda_library_get_item', ctx, {
      kind: 'footprint',
      uuid: 'f',
      libraryUuid: LIB,
      includeGeometry: true,
    });
    expect(result).toMatchObject({ success: true, item: { name: 'FP' }, geometry: { pads: [] } });
    expect(bridgeCall.mock.calls[0]?.[1]).toMatchObject({
      path: 'LIB_Footprint.get',
      args: ['f', LIB],
    });
  });

  it('reports not found for undefined native results', async () => {
    const { ctx } = setup({ 'LIB_3DModel.get': () => null });
    const result = await run('easyeda_library_get_item', ctx, {
      kind: 'model3d',
      uuid: 'm',
      libraryUuid: LIB,
    });
    expect(result).toMatchObject({ success: false, errorCode: 'ITEM_NOT_FOUND' });
  });

  it('warns when geometry is empty and fails closed when native is missing', async () => {
    const empty = setup({
      'LIB_Symbol.get': () => ({ uuid: 's' }),
      'LIB_Symbol.getGeometry': () => null,
    });
    const warned = await run('easyeda_library_get_item', empty.ctx, {
      kind: 'symbol',
      uuid: 's',
      libraryUuid: LIB,
      includeGeometry: true,
    });
    expect(warned.success).toBe(true);
    expect(warned.warnings).toHaveLength(1);
    const missing = setup();
    const result = await run('easyeda_library_get_item', missing.ctx, {
      kind: 'device',
      uuid: 'd',
      libraryUuid: LIB,
    });
    expect(result).toMatchObject({ success: false, errorCode: 'NATIVE_API_UNAVAILABLE' });
  });

  it('rejects geometry for devices at the schema', () => {
    const parsed = tool('easyeda_library_get_item').inputSchema.safeParse({
      kind: 'device',
      uuid: 'd',
      libraryUuid: LIB,
      includeGeometry: true,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('easyeda_library_create_footprint', () => {
  let world: ReturnType<typeof setup>;
  beforeEach(() => {
    world = setup({
      'LIB_Footprint.create': () => 'fp-new',
      'LIB_Footprint.get': () => ({ uuid: 'fp-new', name: 'QFN-16', description: 'test' }),
    });
  });
  const input = { libraryUuid: LIB, name: 'QFN-16', description: 'test' };
  const apply = { ...input, ...APPLY };
  const create = (ctx: ToolContext, extra: Record<string, unknown> = apply) =>
    run('easyeda_library_create_footprint', ctx, extra);

  it('previews without any bridge call', async () => {
    const result = await create(world.ctx, input);
    expect(result).toMatchObject({
      mode: 'preview',
      writeOutcome: 'not_attempted',
      verified: false,
      success: true,
    });
    expect(result.plan).toEqual({
      nativeCall: 'LIB_Footprint.create',
      args: [LIB, 'QFN-16', [], 'test'],
    });
    expect(world.bridgeCall).not.toHaveBeenCalled();
  });

  it('refuses apply without confirmWrite before touching the bridge', async () => {
    const def = tool('easyeda_library_create_footprint');
    const response = await handleRegisteredToolCall(
      def,
      world.ctx,
      { ...input, mode: 'apply' },
      {},
    );
    expect(JSON.stringify(response)).toContain('CONFIRM_WRITE_REQUIRED');
    expect(world.bridgeCall).not.toHaveBeenCalled();
    expect(def.inputSchema.safeParse({ ...input, mode: 'apply' }).success).toBe(false);
  });

  it('applies and verifies by read-back', async () => {
    const result = await create(world.ctx);
    expect(result).toMatchObject({
      success: true,
      mode: 'apply',
      writeOutcome: 'applied',
      verified: true,
      uuid: 'fp-new',
      kind: 'footprint',
    });
    expect(world.paths).toEqual(['LIB_Footprint.create', 'LIB_Footprint.get']);
    expect(result.evidence).toEqual({ contract: 'pro-api-types@0.4.33', liveVerified: false });
  });

  it('treats a native undefined as failure', async () => {
    world.natives.set('LIB_Footprint.create', () => undefined);
    const result = await create(world.ctx);
    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'not_applied',
      verified: false,
      errorCode: 'NATIVE_RETURNED_NO_RESULT',
    });
    expect(world.paths).toEqual(['LIB_Footprint.create']);
  });

  it('reports a read-back name mismatch as applied but unverified', async () => {
    world.natives.set('LIB_Footprint.get', () => ({ uuid: 'fp-new', name: 'OTHER' }));
    const result = await create(world.ctx);
    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'applied',
      verified: false,
      errorCode: 'READBACK_MISMATCH',
    });
  });

  it('reports unknown when the created uuid cannot be read back', async () => {
    world.natives.set('LIB_Footprint.get', () => null);
    const result = await create(world.ctx);
    expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
  });

  it('keeps applied-but-unverified when only the read-back call fails', async () => {
    world.natives.set('LIB_Footprint.get', () => {
      throw new Error('boom');
    });
    const result = await create(world.ctx);
    expect(result).toMatchObject({ success: false, writeOutcome: 'applied', verified: false });
  });

  it('maps a timeout to unknown, does one search read-back and never retries', async () => {
    world.natives.set('LIB_Footprint.create', () => {
      throw coded('bridge timed out', 'BRIDGE_TIMEOUT');
    });
    world.natives.set('LIB_Footprint.search', () => [
      { uuid: 'late', name: 'QFN-16' },
      { uuid: 'x', name: 'Other' },
    ]);
    const result = await create(world.ctx);
    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      errorCode: 'BRIDGE_TIMEOUT',
      verified: false,
    });
    expect(result.readBack).toEqual({ candidates: [{ uuid: 'late', name: 'QFN-16' }] });
    expect(world.paths.filter((path) => path === 'LIB_Footprint.create')).toHaveLength(1);
    expect(world.paths.filter((path) => path === 'LIB_Footprint.search')).toHaveLength(1);
  });

  it('marks a missing native as not_attempted', async () => {
    const missing = setup();
    const result = await create(missing.ctx);
    expect(result).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'NATIVE_API_UNAVAILABLE',
      success: false,
    });
    expect(missing.paths).toEqual(['LIB_Footprint.create']);
  });

  it('marks a disconnected bridge as not_attempted', async () => {
    world.bridgeCall.mockRejectedValueOnce(coded('not connected', 'BRIDGE_NOT_CONNECTED'));
    const result = await create(world.ctx);
    expect(result).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'BRIDGE_NOT_CONNECTED',
    });
  });

  it('rejects invalid schema input', () => {
    const schema = tool('easyeda_library_create_footprint').inputSchema;
    expect(schema.safeParse({ libraryUuid: LIB, name: '' }).success).toBe(false);
    expect(schema.safeParse({ libraryUuid: LIB, name: 'x', surprise: 1 }).success).toBe(false);
  });
});

describe('easyeda_library_create_symbol', () => {
  it('passes symbolType and verifies it', async () => {
    const world = setup({
      'LIB_Symbol.create': () => 'sym-1',
      'LIB_Symbol.get': () => ({ uuid: 'sym-1', name: 'OPAMP', type: 2 }),
    });
    const result = await run('easyeda_library_create_symbol', world.ctx, {
      libraryUuid: LIB,
      name: 'OPAMP',
      ...APPLY,
    });
    expect(result).toMatchObject({ success: true, verified: true, kind: 'symbol' });
    expect(world.bridgeCall.mock.calls[0]?.[1]).toMatchObject({ args: [LIB, 'OPAMP', [], 2] });
  });

  it('flags a type mismatch and previews with no calls', async () => {
    const world = setup({
      'LIB_Symbol.create': () => 'sym-1',
      'LIB_Symbol.get': () => ({ uuid: 'sym-1', name: 'OPAMP', type: 18 }),
    });
    const bad = await run('easyeda_library_create_symbol', world.ctx, {
      libraryUuid: LIB,
      name: 'OPAMP',
      ...APPLY,
    });
    expect(bad).toMatchObject({ success: false, verified: false, writeOutcome: 'applied' });
    const fresh = setup();
    const preview = await run('easyeda_library_create_symbol', fresh.ctx, {
      libraryUuid: LIB,
      name: 'OPAMP',
    });
    expect(preview.mode).toBe('preview');
    expect(fresh.bridgeCall).not.toHaveBeenCalled();
  });
});

describe('easyeda_library_create_device', () => {
  const base = {
    libraryUuid: LIB,
    name: 'LM358',
    symbol: { uuid: 'sym', libraryUuid: LIB },
    footprint: { uuid: 'fp', libraryUuid: LIB },
    designator: 'U',
  };
  const apply = { ...base, ...APPLY };
  function deviceWorld() {
    return setup({
      'LIB_Symbol.get': () => ({ uuid: 'sym' }),
      'LIB_Footprint.get': () => ({ uuid: 'fp' }),
      'LIB_3DModel.get': () => ({ uuid: 'm', name: 'Model' }),
      'LIB_Device.create': () => 'dev-1',
      'LIB_Device.get': () => ({
        uuid: 'dev-1',
        name: 'LM358',
        association: { symbol: { uuid: 'sym' }, footprint: { uuid: 'fp' } },
        property: { designator: 'U' },
      }),
    });
  }

  it('preview preflights references with reads only', async () => {
    const world = deviceWorld();
    const result = await run('easyeda_library_create_device', world.ctx, base);
    expect(result).toMatchObject({
      mode: 'preview',
      writeOutcome: 'not_attempted',
      success: true,
    });
    expect(world.paths).toEqual(['LIB_Symbol.get', 'LIB_Footprint.get']);
    expect(result.plan.args[3]).toEqual({
      symbol: { uuid: 'sym', libraryUuid: LIB },
      footprint: { uuid: 'fp', libraryUuid: LIB },
    });
  });

  it('refuses to create when a referenced item is missing', async () => {
    const world = deviceWorld();
    world.natives.set('LIB_Footprint.get', () => null);
    const result = await run('easyeda_library_create_device', world.ctx, apply);
    expect(result).toMatchObject({
      success: false,
      writeOutcome: 'not_attempted',
      errorCode: 'PREFLIGHT_FAILED',
    });
    expect(world.paths).not.toContain('LIB_Device.create');
  });

  it('applies and verifies association and properties', async () => {
    const world = deviceWorld();
    const result = await run('easyeda_library_create_device', world.ctx, apply);
    expect(result).toMatchObject({
      success: true,
      verified: true,
      writeOutcome: 'applied',
      uuid: 'dev-1',
    });
  });

  it('cannot fully verify a requested 3D model association and says so', async () => {
    const world = deviceWorld();
    const result = await run('easyeda_library_create_device', world.ctx, {
      ...apply,
      model3d: { uuid: 'm', libraryUuid: LIB },
    });
    expect(result).toMatchObject({ success: true, verified: false, writeOutcome: 'applied' });
    expect(result.warnings[0]).toContain('model3D');
  });

  it('fails on an association mismatch', async () => {
    const world = deviceWorld();
    world.natives.set('LIB_Device.get', () => ({
      name: 'LM358',
      association: { symbol: { uuid: 'other' }, footprint: { uuid: 'fp' } },
      property: { designator: 'U' },
    }));
    const result = await run('easyeda_library_create_device', world.ctx, apply);
    expect(result).toMatchObject({
      success: false,
      verified: false,
      errorCode: 'READBACK_MISMATCH',
    });
  });

  it('treats an undefined create result as not applied', async () => {
    const world = deviceWorld();
    world.natives.set('LIB_Device.create', () => undefined);
    const result = await run('easyeda_library_create_device', world.ctx, apply);
    expect(result).toMatchObject({ success: false, writeOutcome: 'not_applied' });
  });

  it('fails closed when preflight natives are unavailable', async () => {
    const world = setup();
    const result = await run('easyeda_library_create_device', world.ctx, apply);
    expect(result).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'NATIVE_API_UNAVAILABLE',
    });
  });
});

describe('easyeda_library_link_3d_model', () => {
  const model = { uuid: 'm', libraryUuid: 'mlib' };
  const footprintInput = { target: 'footprint', uuid: 'f', libraryUuid: LIB, model3d: model };
  const link = (ctx: ToolContext, extra: Record<string, unknown>) =>
    run('easyeda_library_link_3d_model', ctx, extra);

  function footprintWorld() {
    let linked = false;
    return setup({
      'LIB_3DModel.get': () => ({ uuid: 'm', name: 'Model' }),
      'LIB_Footprint.get': () =>
        linked
          ? { uuid: 'f', name: 'FP', model3D: { uuid: 'm', name: 'Model', libraryUuid: 'mlib' } }
          : { uuid: 'f', name: 'FP' },
      'LIB_Footprint.modify': () => {
        linked = true;
        return true;
      },
    });
  }

  it('previews with reads only and a resolved plan', async () => {
    const world = footprintWorld();
    const result = await link(world.ctx, footprintInput);
    expect(result).toMatchObject({ mode: 'preview', writeOutcome: 'not_attempted', success: true });
    expect(result.plan.nativeCall).toBe('LIB_Footprint.modify');
    expect(result.plan.args).toEqual([
      'f',
      LIB,
      'FP',
      [],
      null,
      {},
      { name: 'Model', uuid: 'm', libraryUuid: 'mlib' },
    ]);
    expect(world.paths).not.toContain('LIB_Footprint.modify');
  });

  it('applies a footprint link and verifies it', async () => {
    const world = footprintWorld();
    const result = await link(world.ctx, { ...footprintInput, ...APPLY });
    expect(result).toMatchObject({ success: true, verified: true, writeOutcome: 'applied' });
    const preserved = result.preservationChecks as Array<{ preserved: boolean }>;
    expect(preserved.every((entry) => entry.preserved)).toBe(true);
  });

  it('detects a link that did not stick', async () => {
    const world = footprintWorld();
    world.natives.set('LIB_Footprint.get', () => ({ uuid: 'f', name: 'FP' }));
    const result = await link(world.ctx, { ...footprintInput, ...APPLY });
    expect(result).toMatchObject({
      success: false,
      verified: false,
      errorCode: 'READBACK_MISMATCH',
    });
  });

  it('reports not_applied when native returns false or undefined', async () => {
    for (const value of [false, undefined]) {
      const world = footprintWorld();
      world.natives.set('LIB_Footprint.modify', () => value);
      const result = await link(world.ctx, { ...footprintInput, ...APPLY });
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_applied' });
    }
  });

  it('fails preflight for a missing model or target without writing', async () => {
    const world = footprintWorld();
    world.natives.set('LIB_3DModel.get', () => undefined);
    world.natives.set('LIB_Footprint.get', () => undefined);
    const result = await link(world.ctx, { ...footprintInput, ...APPLY });
    expect(result).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_FAILED' });
    expect(result.errors).toHaveLength(2);
    expect(world.paths).not.toContain('LIB_Footprint.modify');
  });

  it('maps a timeout to unknown with a single read-back and no retry', async () => {
    const world = footprintWorld();
    world.natives.set('LIB_Footprint.modify', () => {
      throw coded('timed out', 'BRIDGE_TIMEOUT');
    });
    const result = await link(world.ctx, { ...footprintInput, ...APPLY });
    expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false, success: false });
    expect(world.paths.filter((path) => path === 'LIB_Footprint.modify')).toHaveLength(1);
    // preflight get + exactly one read-back get
    expect(world.paths.filter((path) => path === 'LIB_Footprint.get')).toHaveLength(2);
    expect(result.readBack).toBeDefined();
  });

  it('is not_attempted when modify is unavailable', async () => {
    const world = footprintWorld();
    world.natives.set('LIB_Footprint.modify', () => {
      throw coded('missing', 'METHOD_NOT_FOUND');
    });
    const result = await link(world.ctx, { ...footprintInput, ...APPLY });
    expect(result).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'NATIVE_API_UNAVAILABLE',
    });
  });

  describe('device target', () => {
    const deviceBefore = {
      uuid: 'd',
      name: 'Dev',
      description: 'desc',
      association: { symbol: { uuid: 's' }, footprint: { uuid: 'f' }, images: ['thumb.png'] },
    };
    const deviceInput = { target: 'device', uuid: 'd', libraryUuid: LIB, model3d: model };

    it('applies, preserves fields, and warns that the model link is unreadable', async () => {
      const world = setup({
        'LIB_3DModel.get': () => ({ uuid: 'm', name: 'Model' }),
        'LIB_Device.get': () => deviceBefore,
        'LIB_Device.modify': () => true,
      });
      const result = await link(world.ctx, { ...deviceInput, ...APPLY });
      expect(result).toMatchObject({ success: true, verified: false, writeOutcome: 'applied' });
      expect(result.warnings[0]).toContain('model3D');
      const modify = world.bridgeCall.mock.calls.find(
        (call) => (call[1] as { path: string }).path === 'LIB_Device.modify',
      );
      expect(modify?.[1]).toMatchObject({
        args: ['d', LIB, 'Dev', [], { model3D: { uuid: 'm', libraryUuid: 'mlib' } }],
      });
    });

    it('never auto-repairs a lost thumbnail: verified false with a failed check', async () => {
      let modified = false;
      const world = setup({
        'LIB_3DModel.get': () => ({ uuid: 'm', name: 'Model' }),
        'LIB_Device.get': () =>
          modified
            ? { ...deviceBefore, association: { symbol: { uuid: 's' }, footprint: { uuid: 'f' } } }
            : deviceBefore,
        'LIB_Device.modify': () => {
          modified = true;
          return true;
        },
      });
      const result = await link(world.ctx, { ...deviceInput, ...APPLY });
      expect(result).toMatchObject({ success: false, verified: false, writeOutcome: 'applied' });
      expect(result.preservationChecks).toContainEqual({ field: 'thumbnail', preserved: false });
      expect(world.paths.filter((path) => path === 'LIB_Device.modify')).toHaveLength(1);
    });

    it('supports clearing a device link (null)', async () => {
      const world = setup({
        'LIB_Device.get': () => deviceBefore,
        'LIB_Device.modify': () => true,
      });
      const result = await link(world.ctx, { ...deviceInput, model3d: null, ...APPLY });
      expect(result.writeOutcome).toBe('applied');
      expect(world.paths).not.toContain('LIB_3DModel.get');
    });
  });

  it('rejects clearing a footprint model and unconfirmed apply at the schema', () => {
    const schema = tool('easyeda_library_link_3d_model').inputSchema;
    expect(schema.safeParse({ ...footprintInput, model3d: null }).success).toBe(false);
    expect(schema.safeParse({ ...footprintInput, mode: 'apply' }).success).toBe(false);
  });
});

describe('easyeda_library_open_in_editor', () => {
  const input = { kind: 'footprint', uuid: 'f', libraryUuid: LIB };
  const open = (ctx: ToolContext, extra: Record<string, unknown> = input) =>
    run('easyeda_library_open_in_editor', ctx, extra);
  function openWorld() {
    return setup({
      'LIB_Footprint.openInEditor': () => 'f@lib',
      'DMT_EditorControl.waitForDocumentReady': () => true,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({
        documentType: 4,
        uuid: 'f',
        tabId: 'f@lib',
        parentLibraryUuid: LIB,
      }),
    });
  }

  it('opens, waits and verifies the focused document', async () => {
    const world = openWorld();
    const result = await open(world.ctx);
    expect(result).toMatchObject({
      success: true,
      status: 'verified',
      tabId: 'f@lib',
      ready: true,
    });
    expect(world.paths).toEqual([
      'LIB_Footprint.openInEditor',
      'DMT_EditorControl.waitForDocumentReady',
      'DMT_SelectControl.getCurrentDocumentInfo',
    ]);
    expect(world.bridgeCall.mock.calls[1]?.[1]).toMatchObject({ args: ['f@lib', 10000] });
  });

  it('opens symbols through LIB_Symbol', async () => {
    const world = setup({
      'LIB_Symbol.openInEditor': () => 't',
      'DMT_EditorControl.waitForDocumentReady': () => true,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 2, uuid: 's' }),
    });
    const result = await open(world.ctx, { kind: 'symbol', uuid: 's', libraryUuid: LIB });
    expect(result.status).toBe('verified');
  });

  it('fails when no tab id comes back', async () => {
    const world = openWorld();
    world.natives.set('LIB_Footprint.openInEditor', () => undefined);
    const result = await open(world.ctx);
    expect(result).toMatchObject({ success: false, status: 'failed' });
  });

  it('is opened_unverified when another document has focus or readiness is false', async () => {
    const wrong = openWorld();
    wrong.natives.set('DMT_SelectControl.getCurrentDocumentInfo', () => ({
      documentType: 3,
      uuid: 'pcb',
    }));
    expect(await open(wrong.ctx)).toMatchObject({ success: false, status: 'opened_unverified' });
    const notReady = openWorld();
    notReady.natives.set('DMT_EditorControl.waitForDocumentReady', () => false);
    const result = await open(notReady.ctx);
    expect(result).toMatchObject({ success: false, status: 'opened_unverified', ready: false });
  });

  it('reports unknown after an open timeout with one focus read-back and no retry', async () => {
    const world = openWorld();
    world.natives.set('LIB_Footprint.openInEditor', () => {
      throw coded('timed out', 'BRIDGE_TIMEOUT');
    });
    const result = await open(world.ctx);
    expect(result).toMatchObject({
      success: false,
      status: 'unknown',
      errorCode: 'BRIDGE_TIMEOUT',
    });
    expect(result.focused).toMatchObject({ uuid: 'f' });
    expect(world.paths.filter((path) => path === 'LIB_Footprint.openInEditor')).toHaveLength(1);
  });

  it('is not_attempted when the native is unavailable', async () => {
    const world = setup();
    const result = await open(world.ctx);
    expect(result).toMatchObject({ status: 'not_attempted', errorCode: 'NATIVE_API_UNAVAILABLE' });
  });
});
