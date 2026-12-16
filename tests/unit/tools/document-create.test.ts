import { describe, expect, it, vi } from 'vitest';
import { registerDocumentCreateTools } from '../../../src/tools/L1_document_create.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

const FOCUS_PATH = 'DMT_SelectControl.getCurrentDocumentInfo';
const FOCUSED_PAGE = { uuid: 'page-focused', documentType: 1, parentProjectUuid: 'proj' };

type Handlers = Record<string, (args: unknown[], params: Record<string, unknown>) => unknown>;

function setup(handlers: Handlers) {
  const registry = new ToolRegistry();
  registerDocumentCreateTools(registry);
  const paths: string[] = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = String(params.path);
    paths.push(path);
    const handler = handlers[path] ?? (path === FOCUS_PATH ? () => FOCUSED_PAGE : undefined);
    if (!handler) throw Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' });
    return { path, result: handler(params.args as unknown[], params) };
  });
  const ctx = { bridge: { connected: true, call }, config: {} } as unknown as ToolContext;
  const run = (name: string, input: Record<string, unknown>) =>
    registry.get(name)!.handler(ctx, input) as Promise<Record<string, any>>;
  return { registry, paths, call, run };
}

const CREATE = 'easyeda_project_create_document';
const BUS = 'easyeda_schematic_add_bus';

describe('easyeda_project_create_document', () => {
  it('is a medium-risk apply-mode project write', () => {
    const { registry } = setup({});
    expect(registry.get(CREATE)).toMatchObject({
      profile: 'full',
      risk: 'medium',
      sideEffect: 'design-mutation',
      confirmationPolicy: 'apply-mode',
      group: 'project',
    });
  });

  it('validates kind-specific parameters', () => {
    const { registry } = setup({});
    const schema = registry.get(CREATE)!.inputSchema;
    expect(schema.safeParse({ kind: 'schematic_page' }).success).toBe(false);
    expect(schema.safeParse({ kind: 'schematic_page', schematicUuid: 's' }).success).toBe(true);
    expect(schema.safeParse({ kind: 'pcb', schematicUuid: 's' }).success).toBe(false);
    expect(schema.safeParse({ kind: 'board', schematicUuid: 's', pcbUuid: 'p' }).success).toBe(
      true,
    );
  });

  it('previews without any bridge call', async () => {
    const { run, call } = setup({});
    const out = await run(CREATE, { kind: 'pcb' });
    expect(call).not.toHaveBeenCalled();
    expect(out).toMatchObject({ success: true, status: 'preview', writeOutcome: 'not_attempted' });
  });

  it('creates a PCB under a board and verifies ownership by read-back', async () => {
    let created = false;
    const { run, paths, call } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => (created ? [{ uuid: 'p1', parentBoardName: 'B1' }] : []),
      'DMT_Board.getBoardInfo': () => ({ name: 'B1' }),
      'DMT_Pcb.createPcb': (args) => {
        created = true;
        expect(args).toEqual(['B1']);
        return 'p1';
      },
      'DMT_Project.waitForReady': () => true,
    });
    const out = await run(CREATE, { kind: 'pcb', boardName: 'B1', mode: 'apply' });
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      writeOutcome: 'applied',
      verified: true,
      created: { id: 'p1' },
    });
    expect(paths.filter((p) => p === 'DMT_Pcb.createPcb')).toHaveLength(1);
    expect(call).toHaveBeenCalled();
  });

  it('flags wrong ownership as unverified', async () => {
    let created = false;
    const { run } = setup({
      'DMT_Schematic.getAllSchematicsInfo': () => (created ? [{ uuid: 's1' }] : []),
      'DMT_Board.getBoardInfo': () => ({ name: 'B1' }),
      'DMT_Schematic.createSchematic': () => ((created = true), 's1'),
    });
    const out = await run(CREATE, { kind: 'schematic', boardName: 'B1', mode: 'apply' });
    expect(out).toMatchObject({ success: false, status: 'unverified', verified: false });
    expect(out.writeOutcome).toBe('applied');
  });

  it('creates a board and identifies it by name', async () => {
    let created = false;
    const { run } = setup({
      'DMT_Board.getAllBoardsInfo': () =>
        created ? [{ name: 'Board2', schematic: { uuid: 's' }, pcb: { uuid: 'p' } }] : [],
      'DMT_Schematic.getSchematicInfo': () => ({ uuid: 's' }),
      'DMT_Pcb.getPcbInfo': () => ({ uuid: 'p' }),
      'DMT_Board.createBoard': () => ((created = true), 'Board2'),
    });
    const out = await run(CREATE, {
      kind: 'board',
      schematicUuid: 's',
      pcbUuid: 'p',
      mode: 'apply',
    });
    expect(out).toMatchObject({ verified: true, created: { name: 'Board2' } });
  });

  it('rejects a missing referenced schematic before writing', async () => {
    const { run, paths } = setup({
      'DMT_Schematic.getAllSchematicPagesInfo': () => [],
      'DMT_Schematic.getSchematicInfo': () => undefined,
    });
    const out = await run(CREATE, { kind: 'schematic_page', schematicUuid: 'nope', mode: 'apply' });
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'not_attempted',
      errorCode: 'REFERENCE_NOT_FOUND',
    });
    expect(paths).not.toContain('DMT_Schematic.createSchematicPage');
  });

  it('reports unknown (not not_applied) when undefined shows no new item and includes the project uuid', async () => {
    const { run } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => [],
      'DMT_Pcb.createPcb': () => undefined,
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj-1' }),
    });
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out).toMatchObject({
      success: false,
      status: 'unknown',
      writeOutcome: 'unknown',
      verified: false,
      projectUuid: 'proj-1',
    });
  });

  it('sends no JSON null in create args and refuses a PCB-only board link', async () => {
    const { run, call, registry } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => [],
      'DMT_Pcb.createPcb': () => 'p1',
      'DMT_Board.getAllBoardsInfo': () => [],
      'DMT_Board.createBoard': () => undefined,
    });
    await run(CREATE, { kind: 'pcb', mode: 'apply' });
    await run(CREATE, { kind: 'board', mode: 'apply' });
    const created = call.mock.calls
      .map(([, params]) => params as { path: string; args: unknown[] })
      .filter((params) => /create(Pcb|Board)$/.test(params.path));
    expect(created).toHaveLength(2);
    for (const params of created) {
      const sent = JSON.parse(JSON.stringify(params.args)) as unknown[];
      expect(sent).toEqual([]);
    }
    expect(
      registry.get(CREATE)!.inputSchema.safeParse({ kind: 'board', pcbUuid: 'p' }).success,
    ).toBe(false);
  });

  it('reports unknown when undefined was returned but a document appeared', async () => {
    let created = false;
    const { run } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => (created ? [{ uuid: 'p9' }] : []),
      'DMT_Pcb.createPcb': () => ((created = true), undefined),
    });
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out.writeOutcome).toBe('unknown');
  });

  it('reports a timeout as unknown, never retries, and reads back once', async () => {
    const { run, paths } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => [],
      'DMT_Pcb.createPcb': () => {
        throw Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });
      },
    });
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(paths.filter((p) => p === 'DMT_Pcb.createPcb')).toHaveLength(1);
    expect(paths.filter((p) => p === 'DMT_Pcb.getAllPcbsInfo')).toHaveLength(2);
  });

  it('fails closed when the native API is unavailable', async () => {
    const { run } = setup({});
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'NATIVE_API_UNAVAILABLE',
    });
  });
});

describe('easyeda_schematic_add_bus', () => {
  const bus = (id: string, name: string) => ({ state: { PrimitiveId: id, BusName: name } });
  const input = {
    busName: 'DATA[0..7]',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 50 },
    ],
  };

  it('gets the schematic page guard injected by the registry', () => {
    const { registry } = setup({});
    expect(
      registry.get(BUS)!.inputSchema.safeParse({ ...input, expectedSchematicPageUuid: 'p' })
        .success,
    ).toBe(true);
    expect(Object.keys((registry.get(BUS)!.inputSchema as any).shape)).toContain(
      'expectedSchematicPageUuid',
    );
  });

  it('rejects fewer than two points and diagonal or zero-length segments', () => {
    const { registry } = setup({});
    const schema = registry.get(BUS)!.inputSchema;
    expect(schema.safeParse({ ...input, points: [{ x: 0, y: 0 }] }).success).toBe(false);
    expect(
      schema.safeParse({
        ...input,
        points: [
          { x: 0, y: 0 },
          { x: 5, y: 5 },
        ],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...input,
        points: [
          { x: 0, y: 0 },
          { x: 0, y: 0 },
        ],
      }).success,
    ).toBe(false);
  });

  it('previews without any bridge call', async () => {
    const { run, call } = setup({});
    expect(await run(BUS, input)).toMatchObject({
      status: 'preview',
      writeOutcome: 'not_attempted',
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('creates the bus with flat points, forwards the page guard and reads back', async () => {
    let created = false;
    const { run, call } = setup({
      'SCH_PrimitiveBus.getAll': () => (created ? [bus('b1', 'DATA[0..7]')] : []),
      'SCH_PrimitiveBus.create': (args) => {
        created = true;
        expect(args).toEqual(['DATA[0..7]', [0, 0, 100, 0, 100, 50]]);
        return bus('b1', 'DATA[0..7]');
      },
    });
    const out = await run(BUS, { ...input, mode: 'apply', expectedSchematicPageUuid: 'page1' });
    expect(out).toMatchObject({
      success: true,
      verified: true,
      primitiveId: 'b1',
      writeOutcome: 'applied',
    });
    for (const [, params] of call.mock.calls) {
      expect(params).toMatchObject({ expectedSchematicPageUuid: 'page1' });
    }
  });

  it('treats an undefined create as not applied and a name mismatch as unverified', async () => {
    const none = setup({
      'SCH_PrimitiveBus.getAll': () => [],
      'SCH_PrimitiveBus.create': () => undefined,
    });
    // Post-list readable and unchanged: native undefined + no new bus is not_applied.
    expect(await none.run(BUS, { ...input, mode: 'apply' })).toMatchObject({
      writeOutcome: 'not_applied',
      verified: false,
    });
    const wrong = setup({
      'SCH_PrimitiveBus.getAll': () => [bus('b1', 'OTHER')],
      'SCH_PrimitiveBus.create': () => bus('b1', 'DATA[0..7]'),
    });
    expect(await wrong.run(BUS, { ...input, mode: 'apply' })).toMatchObject({
      status: 'unverified',
      verified: false,
    });
  });

  it('reports a timeout as unknown with one read-back and no retry', async () => {
    const { run, paths } = setup({
      'SCH_PrimitiveBus.getAll': () => [],
      'SCH_PrimitiveBus.create': () => {
        throw Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });
      },
    });
    const out = await run(BUS, { ...input, mode: 'apply' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(paths.filter((p) => p === 'SCH_PrimitiveBus.create')).toHaveLength(1);
    expect(paths.filter((p) => p === 'SCH_PrimitiveBus.getAll')).toHaveLength(2);
  });

  it('fails closed when the native bus API is unavailable', async () => {
    const { run } = setup({});
    expect(await run(BUS, { ...input, mode: 'apply' })).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'NATIVE_API_UNAVAILABLE',
    });
  });

  describe('target page pinning and read-back honesty (review M1, LM2)', () => {
    it('refuses when a symbol or footprint editor is focused and writes nothing', async () => {
      const { run, paths } = setup({
        [FOCUS_PATH]: () => ({ uuid: 'sym-1', documentType: 2, parentProjectUuid: 'proj' }),
        'SCH_PrimitiveBus.getAll': () => [],
        'SCH_PrimitiveBus.create': () => bus('b1', 'DATA[0..7]'),
      });
      const out = await run(BUS, { ...input, mode: 'apply' });
      expect(out).toMatchObject({
        writeOutcome: 'not_attempted',
        errorCode: 'TARGET_DOCUMENT_MISMATCH',
        verified: false,
      });
      expect(paths).toEqual([FOCUS_PATH]);
    });

    it('pins the focused page on the pre-read, the create and the read-back', async () => {
      let created = false;
      const { run, call } = setup({
        'SCH_PrimitiveBus.getAll': () => (created ? [bus('b1', 'DATA[0..7]')] : []),
        'SCH_PrimitiveBus.create': () => {
          created = true;
          return bus('b1', 'DATA[0..7]');
        },
      });
      const out = await run(BUS, { ...input, mode: 'apply' });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      const pinned = call.mock.calls.filter(([, params]) => params.path !== FOCUS_PATH);
      expect(pinned).toHaveLength(3);
      for (const [, params] of pinned) {
        expect(params).toMatchObject({ expectedSchematicPageUuid: 'page-focused' });
      }
    });

    it('maps a page switch refused by the extension guard at the create to not_attempted', async () => {
      const { run, paths } = setup({
        'SCH_PrimitiveBus.getAll': () => [],
        'SCH_PrimitiveBus.create': () => {
          throw Object.assign(new Error('Refusing'), { code: 'TARGET_DOCUMENT_MISMATCH' });
        },
      });
      const out = await run(BUS, { ...input, mode: 'apply' });
      expect(out).toMatchObject({
        writeOutcome: 'not_attempted',
        errorCode: 'TARGET_DOCUMENT_MISMATCH',
      });
      expect(paths.filter((p) => p === 'SCH_PrimitiveBus.getAll')).toHaveLength(1);
    });

    it('treats an undefined create with an unreadable post-list as unknown, not not_applied', async () => {
      let reads = 0;
      const { run } = setup({
        'SCH_PrimitiveBus.getAll': () => {
          reads += 1;
          if (reads > 1) throw new Error('read failed');
          return [];
        },
        'SCH_PrimitiveBus.create': () => undefined,
      });
      const out = await run(BUS, { ...input, mode: 'apply' });
      expect(out).toMatchObject({
        writeOutcome: 'unknown',
        errorCode: 'READBACK_FAILED',
        readBack: { before: 0, after: null },
      });
    });

    it('treats a non-list post-read as unknown too', async () => {
      let reads = 0;
      const { run } = setup({
        'SCH_PrimitiveBus.getAll': () => (reads++ === 0 ? [] : null),
        'SCH_PrimitiveBus.create': () => undefined,
      });
      expect(await run(BUS, { ...input, mode: 'apply' })).toMatchObject({
        writeOutcome: 'unknown',
      });
    });

    it('flags an unreadable post-list after a native throw as unproven absence', async () => {
      let reads = 0;
      const { run } = setup({
        'SCH_PrimitiveBus.getAll': () => {
          if (reads++ > 0) throw new Error('read failed');
          return [];
        },
        'SCH_PrimitiveBus.create': () => {
          throw new Error('native exploded');
        },
      });
      const out = await run(BUS, { ...input, mode: 'apply' });
      expect(out).toMatchObject({ writeOutcome: 'unknown', readBack: { after: null } });
      expect(out.errors[0]).toContain('absence is not proven');
    });
  });
});

describe('R3 review: create inventories need every identity', () => {
  const input = {
    busName: 'DATA[0..7]',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ],
  };
  const bus = (id: string, name: string) => ({ state: { PrimitiveId: id, BusName: name } });

  it('treats a malformed bus row as an unreadable inventory, never as absence (#12)', async () => {
    let reads = 0;
    const { run } = setup({
      'SCH_PrimitiveBus.getAll': () => (reads++ === 0 ? [bus('b0', 'X')] : [bus('b0', 'X'), {}]),
      'SCH_PrimitiveBus.create': () => undefined,
    });
    const out = await run(BUS, { ...input, mode: 'apply' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', readBack: { after: null } });
    const pre = setup({
      'SCH_PrimitiveBus.getAll': () => [bus('b0', 'X'), null],
      'SCH_PrimitiveBus.create': () => undefined,
    });
    const refused = await pre.run(BUS, { ...input, mode: 'apply' });
    expect(refused).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_FAILED' });
    expect(pre.paths).not.toContain('SCH_PrimitiveBus.create');
  });

  it('keeps an undefined create unknown when a pre-write bus vanished (#15)', async () => {
    let reads = 0;
    const { run } = setup({
      'SCH_PrimitiveBus.getAll': () => (reads++ === 0 ? [bus('b0', 'X')] : []),
      'SCH_PrimitiveBus.create': () => undefined,
    });
    const out = await run(BUS, { ...input, mode: 'apply' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'CREATE_OUTCOME_UNKNOWN' });
  });

  it('does not verify a created document whose id was listed before the write (#11)', async () => {
    const { run } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => [{ uuid: 'p1' }],
      'DMT_Pcb.createPcb': () => 'p1',
    });
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out).toMatchObject({
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'CREATE_NOT_FRESH',
    });
  });

  it('treats a malformed document listing as unreadable (#12)', async () => {
    let reads = 0;
    const { run } = setup({
      'DMT_Pcb.getAllPcbsInfo': () => (reads++ === 0 ? [] : [{ uuid: 'p1' }, { name: 'x' }]),
      'DMT_Pcb.createPcb': () => 'p1',
    });
    const out = await run(CREATE, { kind: 'pcb', mode: 'apply' });
    expect(out).toMatchObject({ writeOutcome: 'unknown', readBack: { after: null } });
  });
});

describe('R4 review: create verifies only attributable fresh ids (#13)', () => {
  const input = {
    busName: 'DATA',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ],
    mode: 'apply',
  };
  const bus = (id: string, name: string) => ({ state: { PrimitiveId: id, BusName: name } });

  it('does not verify a bus id that was listed before the write', async () => {
    const { run } = setup({
      'SCH_PrimitiveBus.getAll': () => [bus('b0', 'DATA')],
      'SCH_PrimitiveBus.create': () => bus('b0', 'DATA'),
    });
    const out = await run(BUS, input);
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'CREATE_NOT_FRESH',
    });
  });

  it('keeps an undefined create unknown when an existing bus was renamed', async () => {
    let reads = 0;
    const { run } = setup({
      'SCH_PrimitiveBus.getAll': () => [bus('b0', reads++ === 0 ? 'X' : 'Y')],
      'SCH_PrimitiveBus.create': () => undefined,
    });
    expect(await run(BUS, input)).toMatchObject({ writeOutcome: 'unknown' });
  });
});
