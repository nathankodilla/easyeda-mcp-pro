import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerSchematicConnectorTools } from '../../../src/tools/L1_schematic_connectors.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;
type Fault = 'timeout' | 'undefined' | 'unavailable' | 'shifted' | 'guard';

/** Stand-in for SCH_PrimitiveComponent / SCH_PrimitiveGenericPort behind api.call. */
class FakePage {
  focused: Json = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
  components: Record<string, Json> = {
    existing: { ComponentType: 'offPageConnector', X: 0, Y: 0 },
  };
  ports: Record<string, Json> = {};
  next = 1;
  faults = new Map<string, Fault>();
  calls: Array<{ path: string; args: unknown[]; params: Json; timeoutMs?: number }> = [];

  private create(store: Record<string, Json>, state: Json): Json {
    const id = `p${this.next++}`;
    store[id] = { ...state, PrimitiveId: id };
    this.drift(store[id]);
    return { state: store[id] };
  }

  private ids(store: Record<string, Json>, type?: unknown): string[] {
    return Object.keys(store).filter(
      (id) => type === undefined || store[id]!.ComponentType === type,
    );
  }

  private readonly handlers: Record<string, (args: unknown[]) => unknown> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => this.focused,
    'SCH_PrimitiveComponent.getAllPrimitiveId': ([type]) => this.ids(this.components, type),
    'SCH_PrimitiveGenericPort.getAllPrimitiveId': () => this.ids(this.ports),
    'SCH_PrimitiveComponent.get': ([id]) => {
      const state = this.components[id as string];
      return state ? { state } : null;
    },
    'SCH_PrimitiveGenericPort.get': ([id]) => {
      const state = this.ports[id as string];
      return state ? { state } : null;
    },
    'SCH_PrimitiveComponent.createOffPageConnector': ([direction, net, x, y, rot, mirror]) =>
      this.create(this.components, {
        ComponentType: 'offPageConnector',
        Net: net,
        X: x,
        Y: y,
        Rotation: rot ?? 0,
        Mirror: mirror ?? false,
        direction,
      }),
    'SCH_PrimitiveComponent.createShortCircuitFlag': ([x, y, rot, mirror]) =>
      this.create(this.components, {
        ComponentType: 'short_symbol',
        X: x,
        Y: y,
        Rotation: rot ?? 0,
        Mirror: mirror ?? false,
      }),
    'SCH_PrimitiveGenericPort.create': ([x, y, value, rot, ...rest]) => {
      const keys = ['Width', 'Height', 'IoType', 'HarnessType', 'StrokeWidth', 'StrokeStyle'];
      const optional = Object.fromEntries(keys.map((key, i) => [key, rest[i] ?? null]));
      return this.create(this.ports, { X: x, Y: y, Value: value, Rotation: rot ?? 0, ...optional });
    },
  };
  /** Optional mutation of the stored state after create (simulates native drift). */
  drift: (state: Json) => void = () => undefined;

  call(path: string, args: unknown[]): unknown {
    const fault = this.faults.get(path);
    if (fault === 'timeout') {
      if (path.includes('create')) this.handlers[path]!(args);
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    }
    if (fault === 'unavailable') {
      throw Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' });
    }
    if (fault === 'guard') {
      throw Object.assign(new Error('focus changed'), { code: 'TARGET_DOCUMENT_MISMATCH' });
    }
    if (fault === 'undefined') return null;
    const result = this.handlers[path]!(args);
    if (fault === 'shifted') {
      const state = (result as { state: Json }).state;
      state.X = 999;
    }
    return result;
  }
}

function contextFor(page: FakePage): ToolContext {
  const call = vi.fn(async (method: string, params: Json, opts?: { timeoutMs?: number }) => {
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const args = (params.args as unknown[]) ?? [];
    page.calls.push({ path: params.path as string, args, params, timeoutMs: opts?.timeoutMs });
    return { result: page.call(params.path as string, args) };
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
}

describe('easyeda_schematic_add_connector', () => {
  let registry: ToolRegistry;
  let page: FakePage;
  let ctx: ToolContext;

  async function run(input: Json): Promise<Json> {
    const tool = registry.get('easyeda_schematic_add_connector')!;
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }
  const apply = { mode: 'apply', confirmWrite: true };
  const creates = () => page.calls.filter((c) => /create/.test(c.path));

  beforeEach(() => {
    registry = new ToolRegistry();
    registerSchematicConnectorTools(registry);
    page = new FakePage();
    ctx = contextFor(page);
  });

  it('is a medium-risk schematic design mutation in the full profile', () => {
    const tool = registry.get('easyeda_schematic_add_connector');
    expect(tool).toMatchObject({
      profile: 'full',
      risk: 'medium',
      sideEffect: 'design-mutation',
      confirmWrite: true,
      confirmationPolicy: 'apply-mode',
      group: 'schematic',
      version: '1.0.0',
    });
    expect(tool?.annotations.destructiveHint).toBe(false);
  });

  it('previews without creating anything', async () => {
    const out = await run({ kind: 'off_page', x: 10, y: 20, direction: 'IN', net: 'SDA' });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', readBack: { beforeCount: 1 } });
    expect(creates()).toHaveLength(0);
  });

  it('creates an off-page connector on the pinned page and verifies it by id', async () => {
    const out = await run({
      kind: 'off_page',
      x: 10,
      y: 20,
      direction: 'OUT',
      net: 'SDA',
      ...apply,
    });
    expect(out).toMatchObject({ writeOutcome: 'applied', verified: true, errors: [] });
    expect((out.readBack as Json).primitiveId).toBe('p1');
    const create = creates()[0]!;
    expect(create.args).toEqual(['OUT', 'SDA', 10, 20]);
    expect(create.params.expectedSchematicPageUuid).toBe('page-1');
    expect(
      page.calls.every(
        (c) => c.path.startsWith('DMT_') || c.params.expectedSchematicPageUuid === 'page-1',
      ),
    ).toBe(true);
  });

  it('sends rotation 0 rather than a JSON null hole when only mirror is given', async () => {
    await run({ kind: 'short_circuit_flag', x: 1, y: 2, mirror: true, ...apply });
    expect(creates()[0]!.args).toEqual([1, 2, 0, true]);
  });

  it('passes explicit nulls for unset generic port optionals and trims the tail', async () => {
    const out = await run({
      kind: 'generic_port',
      x: 5,
      y: 6,
      value: 'VBUS',
      strokeStyle: 'dashed',
      ...apply,
    });
    expect(out.writeOutcome).toBe('applied');
    expect(creates()[0]!.args).toEqual([5, 6, 'VBUS', 0, null, null, null, null, null, 'dashed']);
  });

  it('validates kind-specific fields before any bridge call', async () => {
    const out = await run({ kind: 'off_page', x: 0, y: 0, value: 'X' });
    expect(out.errors).toEqual([
      expect.stringMatching(/DIRECTION_REQUIRED/),
      expect.stringMatching(/NET_REQUIRED/),
      expect.stringMatching(/UNSUPPORTED_FIELDS: value/),
    ]);
    expect(page.calls).toHaveLength(0);
  });

  it('refuses a non-schematic focused document', async () => {
    page.focused = { uuid: 'pcb-1', documentType: 3 };
    const out = await run({ kind: 'short_circuit_flag', x: 0, y: 0, ...apply });
    expect(out.writeOutcome).toBe('not_attempted');
    expect(creates()).toHaveLength(0);
  });

  it('reports not_applied when native returns nothing and the id list is unchanged', async () => {
    page.faults.set('SCH_PrimitiveComponent.createShortCircuitFlag', 'undefined');
    const out = await run({ kind: 'short_circuit_flag', x: 0, y: 0, ...apply });
    expect(out.writeOutcome).toBe('not_applied');
  });

  it('reports unknown with candidate ids after a timeout, without retrying', async () => {
    page.faults.set('SCH_PrimitiveGenericPort.create', 'timeout');
    const out = await run({ kind: 'generic_port', x: 0, y: 0, value: 'N', ...apply });
    expect(out.writeOutcome).toBe('unknown');
    expect((out.readBack as Json).newIds).toEqual(['p1']);
    expect(creates()).toHaveLength(1);
  });

  it('maps a guard refusal or a missing alpha API to not_attempted', async () => {
    page.faults.set('SCH_PrimitiveComponent.createOffPageConnector', 'unavailable');
    const out = await run({ kind: 'off_page', x: 0, y: 0, direction: 'BI', net: 'A', ...apply });
    expect(out.writeOutcome).toBe('not_attempted');
    page.faults.set('SCH_PrimitiveComponent.createOffPageConnector', 'guard');
    const guarded = await run({
      kind: 'off_page',
      x: 0,
      y: 0,
      direction: 'BI',
      net: 'A',
      ...apply,
    });
    expect(guarded.writeOutcome).toBe('not_attempted');
  });

  it('reports unknown when the read-back position differs', async () => {
    page.faults.set('SCH_PrimitiveComponent.createShortCircuitFlag', 'shifted');
    const out = await run({ kind: 'short_circuit_flag', x: 0, y: 0, ...apply });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(String((out.errors as string[])[0])).toMatch(/READ_BACK_MISMATCH: X is 999/);
  });

  it('does not verify an off-page connector whose Net is unreadable (R2 F10)', async () => {
    page.drift = (state) => {
      delete state.Net;
    };
    const out = await run({ kind: 'off_page', x: 1, y: 2, direction: 'IN', net: 'SDA', ...apply });
    expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
    expect(out.errors).toEqual([expect.stringMatching(/READ_BACK_FIELD_MISSING: requested Net/)]);
  });

  it('checks requested rotation and mirror on components', async () => {
    page.drift = (state) => {
      state.Rotation = 0;
    };
    const out = await run({ kind: 'short_circuit_flag', x: 1, y: 2, rotation: 90, ...apply });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(String((out.errors as string[])[0])).toMatch(/Rotation is 0, expected 90/);
    page.drift = (state) => {
      delete state.Mirror;
    };
    const mirror = await run({ kind: 'short_circuit_flag', x: 1, y: 2, mirror: true, ...apply });
    expect(mirror.verified).toBe(false);
  });

  it('checks requested generic port dimensions and unreadable Value', async () => {
    page.drift = (state) => {
      state.Width = 10;
    };
    const out = await run({
      kind: 'generic_port',
      x: 0,
      y: 0,
      value: 'N',
      width: 40,
      height: 20,
      ...apply,
    });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(String((out.errors as string[])[0])).toMatch(/Width is 10, expected 40/);
    page.drift = (state) => {
      state.Value = null;
    };
    const blank = await run({ kind: 'generic_port', x: 0, y: 0, value: 'N', ...apply });
    expect(blank).toMatchObject({ writeOutcome: 'applied', verified: false });
  });

  it('verifies matching rotation, mirror and dimensions', async () => {
    const flag = await run({
      kind: 'short_circuit_flag',
      x: 1,
      y: 2,
      rotation: 270,
      mirror: true,
      ...apply,
    });
    expect(flag).toMatchObject({ writeOutcome: 'applied', verified: true });
    const port = await run({
      kind: 'generic_port',
      x: 0,
      y: 0,
      value: 'N',
      rotation: 90,
      width: 40,
      height: 20,
      ...apply,
    });
    expect(port).toMatchObject({ writeOutcome: 'applied', verified: true, errors: [] });
  });

  it('does not verify a returned id that was listed before the write (R4 #13)', async () => {
    // Native hands back the existing connector without creating anything.
    page.faults.set('SCH_PrimitiveComponent.createOffPageConnector', 'undefined');
    const tool = registry.get('easyeda_schematic_add_connector')!;
    const calls = ctx.bridge.call as unknown as ReturnType<typeof vi.fn>;
    calls.mockImplementation(async (_m: string, params: Json) => {
      const path = params.path as string;
      page.calls.push({ path, args: (params.args as unknown[]) ?? [], params });
      if (path === 'SCH_PrimitiveComponent.createOffPageConnector')
        return { result: { state: page.components.existing } };
      return { result: page.call(path, (params.args as unknown[]) ?? []) };
    });
    page.components.existing = {
      ComponentType: 'offPageConnector',
      Net: 'A',
      X: 0,
      Y: 0,
      Rotation: 0,
      PrimitiveId: 'existing',
    };
    const out = (await tool.handler(
      ctx,
      tool.inputSchema.parse({ kind: 'off_page', x: 0, y: 0, direction: 'IN', net: 'A', ...apply }),
    )) as Json;
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(String((out.errors as string[])[0])).toMatch(/CREATE_NOT_FRESH/);
    expect(page.calls.some((c) => c.path === 'SCH_PrimitiveComponent.get')).toBe(false);
  });

  it('treats a repeated id in the inventory as unreadable (R4 #13)', async () => {
    page.components.dup = { ComponentType: 'short_symbol', X: 0, Y: 0 };
    const tool = registry.get('easyeda_schematic_add_connector')!;
    const calls = ctx.bridge.call as unknown as ReturnType<typeof vi.fn>;
    calls.mockImplementation(async (_m: string, params: Json) => {
      const path = params.path as string;
      page.calls.push({ path, args: (params.args as unknown[]) ?? [], params });
      if (path === 'SCH_PrimitiveComponent.getAllPrimitiveId') return { result: ['dup', 'dup'] };
      return { result: page.call(path, (params.args as unknown[]) ?? []) };
    });
    const out = (await tool.handler(
      ctx,
      tool.inputSchema.parse({ kind: 'short_circuit_flag', x: 0, y: 0, ...apply }),
    )) as Json;
    expect(out.writeOutcome).toBe('not_attempted');
    expect(creates()).toHaveLength(0);
  });

  /** Route SCH_PrimitiveComponent.get through `get`; everything else to the fake page. */
  function overrideGet(get: (id: string) => unknown) {
    const calls = ctx.bridge.call as unknown as ReturnType<typeof vi.fn>;
    calls.mockImplementation(async (_m: string, params: Json, opts?: { timeoutMs?: number }) => {
      const path = params.path as string;
      const args = (params.args as unknown[]) ?? [];
      page.calls.push({ path, args, params, timeoutMs: opts?.timeoutMs });
      if (path === 'SCH_PrimitiveComponent.get') return { result: get(args[0] as string) };
      return { result: page.call(path, args) };
    });
  }

  it('does not verify a fresh id whose get() returns another primitive (R5 #13)', async () => {
    page.components.existing = {
      ComponentType: 'short_symbol',
      X: 5,
      Y: 6,
      Rotation: 0,
      Mirror: false,
      PrimitiveId: 'existing',
    };
    // Same geometry and type, but the read-back object is the pre-existing flag.
    overrideGet(() => ({ state: page.components.existing }));
    const out = await run({ kind: 'short_circuit_flag', x: 5, y: 6, ...apply });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect((out.readBack as Json).primitiveId).toBe('p1');
    expect((out.errors as string[]).join(' ')).toMatch(/READ_BACK_IDENTITY_MISMATCH/);
  });

  it('does not verify a read-back without a PrimitiveId (R5 #13)', async () => {
    overrideGet((id) => {
      const { PrimitiveId: _omitted, ...anonymous } = page.components[id]!;
      return { state: anonymous };
    });
    const out = await run({ kind: 'short_circuit_flag', x: 5, y: 6, ...apply });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect((out.errors as string[]).join(' ')).toMatch(/READ_BACK_IDENTITY_MISSING/);
  });

  it('keeps a timed-out read-back unknown, never applied (R5 #14 pattern)', async () => {
    page.faults.set('SCH_PrimitiveComponent.get', 'timeout');
    const out = await run({ kind: 'short_circuit_flag', x: 5, y: 6, ...apply });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(page.calls.filter((c) => c.path === 'SCH_PrimitiveComponent.get')).toHaveLength(1);
  });
});
