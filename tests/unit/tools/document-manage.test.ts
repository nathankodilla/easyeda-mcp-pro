import { describe, expect, it, vi } from 'vitest';
import { registerDocumentManageTools } from '../../../src/tools/L1_document_manage.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

type Handler = (args: unknown[], params: Record<string, unknown>) => unknown;
type Handlers = Record<string, Handler>;

const NAME = 'easyeda_project_manage_document';
const WRITES = /\.(modify|copy|delete|reorder)/;

function setup(handlers: Handlers) {
  const registry = new ToolRegistry();
  registerDocumentManageTools(registry);
  const paths: string[] = [];
  const guards: Array<Record<string, unknown>> = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = String(params.path);
    if (!path.startsWith('DMT_Board.')) {
      expect(params).not.toHaveProperty('expectedPcbUuid');
      expect(params).not.toHaveProperty('expectedSchematicPageUuid');
    }
    paths.push(path);
    guards.push({ path, ...params });
    const handler = handlers[path];
    if (!handler) throw Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' });
    return { path, result: handler(params.args as unknown[], params) };
  });
  const ctx = { bridge: { connected: true, call }, config: {} } as unknown as ToolContext;
  const run = (input: Record<string, unknown>) =>
    registry.get(NAME)!.handler(ctx, input) as Promise<Record<string, any>>;
  const writes = () => paths.filter((path) => WRITES.test(path));
  return { registry, paths, guards, run, writes };
}

const common: Handlers = {
  'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj' }),
  'DMT_Project.waitForReady': () => true,
  'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 1, uuid: 'other-page' }),
  // Delete resolves possible reuse-module counterparts from the other listing.
  'DMT_Schematic.getAllSchematicsInfo': () => [],
  'DMT_Pcb.getAllPcbsInfo': () => [],
};

function pcbHandlers(
  state: { pcbs: Array<Record<string, unknown>> },
  extra: Handlers = {},
): Handlers {
  return {
    ...common,
    'DMT_Pcb.getAllPcbsInfo': () => state.pcbs,
    ...extra,
  };
}

const APPLY = { mode: 'apply', confirmWrite: true } as const;

describe('easyeda_project_manage_document metadata and schema', () => {
  it('is a high-risk destructive project write in profile full', () => {
    const { registry } = setup({});
    expect(registry.get(NAME)).toMatchObject({
      profile: 'full',
      risk: 'high',
      sideEffect: 'design-mutation',
      confirmWrite: true,
      confirmationPolicy: 'apply-mode',
      group: 'project',
      version: '1.0.0',
      annotations: { destructiveHint: true, readOnlyHint: false },
    });
  });

  it('validates kind/action specific fields', () => {
    const { registry } = setup({});
    const schema = registry.get(NAME)!.inputSchema;
    const ok = (value: Record<string, unknown>) => schema.safeParse(value).success;
    expect(ok({ kind: 'pcb', action: 'delete', uuid: 'p1' })).toBe(true);
    expect(ok({ kind: 'pcb', action: 'delete', uuid: 'p1', mode: 'apply' })).toBe(false);
    expect(ok({ kind: 'pcb', action: 'reorder_pages', uuid: 'p1', pageOrder: ['a'] })).toBe(false);
    expect(ok({ kind: 'board', action: 'copy', uuid: 'x' })).toBe(false);
    expect(ok({ kind: 'board', action: 'copy', boardName: 'B1' })).toBe(true);
    expect(ok({ kind: 'pcb', action: 'rename', uuid: 'p1' })).toBe(false);
    expect(ok({ kind: 'schematic_page', action: 'copy', uuid: 'pg', targetBoardName: 'B' })).toBe(
      false,
    );
    expect(
      ok({ kind: 'schematic', action: 'reorder_pages', uuid: 's', pageOrder: ['a', 'a'] }),
    ).toBe(false);
  });
});

describe('delete', () => {
  it('previews with reads only and asks for confirmName', async () => {
    const { run, writes } = setup(pcbHandlers({ pcbs: [{ uuid: 'p1', name: 'Main' }] }));
    const out = await run({ kind: 'pcb', action: 'delete', uuid: 'p1' });
    expect(writes()).toEqual([]);
    expect(out).toMatchObject({
      success: true,
      status: 'preview',
      writeOutcome: 'not_attempted',
      target: { id: 'p1', name: 'Main' },
      plan: { nativeCall: 'DMT_Pcb.deletePcb', args: ['p1'] },
    });
    expect(out.warnings.join(' ')).toMatch(/confirmName/);
  });

  it('refuses the focused PCB', async () => {
    const { run, writes } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        { 'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 3, uuid: 'p1' }) },
      ),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(writes()).toEqual([]);
    expect(out).toMatchObject({ status: 'rejected', errorCode: 'TARGET_IS_FOCUSED' });
  });

  it('refuses a schematic whose page is focused and an unreadable focus', async () => {
    const schematics = [{ uuid: 's1', name: 'Sch', page: [{ uuid: 'pg1' }, { uuid: 'pg2' }] }];
    const focused = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => schematics,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 1, uuid: 'pg2' }),
    });
    const a = await focused.run({
      kind: 'schematic',
      action: 'delete',
      uuid: 's1',
      confirmName: 'Sch',
      ...APPLY,
    });
    expect(a.errorCode).toBe('TARGET_IS_FOCUSED');
    const unknown = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => schematics,
      'DMT_SelectControl.getCurrentDocumentInfo': () => null,
    });
    const b = await unknown.run({
      kind: 'schematic',
      action: 'delete',
      uuid: 's1',
      confirmName: 'Sch',
      ...APPLY,
    });
    expect(b.errorCode).toBe('FOCUSED_DOCUMENT_UNKNOWN');
    expect([...focused.writes(), ...unknown.writes()]).toEqual([]);
  });

  it('refuses a confirmName mismatch without writing', async () => {
    const { run, writes } = setup(pcbHandlers({ pcbs: [{ uuid: 'p1', name: 'Main' }] }));
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'main',
      ...APPLY,
    });
    expect(writes()).toEqual([]);
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'CONFIRM_NAME_MISMATCH',
    });
  });

  it('applies and verifies absence after waitForReady', async () => {
    const state = {
      pcbs: [
        { uuid: 'p1', name: 'Main' },
        { uuid: 'p2', name: 'Other' },
      ],
    };
    const { run, writes } = setup(
      pcbHandlers(state, {
        'DMT_Pcb.deletePcb': (args) => {
          expect(args).toEqual(['p1']);
          state.pcbs = state.pcbs.filter((pcb) => pcb.uuid !== 'p1');
          return true;
        },
      }),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(writes()).toEqual(['DMT_Pcb.deletePcb']);
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      writeOutcome: 'applied',
      verified: true,
    });
  });

  it('reports not_applied only when false and the document is still listed', async () => {
    const { run } = setup(
      pcbHandlers({ pcbs: [{ uuid: 'p1', name: 'Main' }] }, { 'DMT_Pcb.deletePcb': () => false }),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'not_applied',
      errorCode: 'NATIVE_DELETE_FAILED',
    });
  });

  it('keeps an unready tree unknown even when the document vanished', async () => {
    const state = { pcbs: [{ uuid: 'p1', name: 'Main' }] };
    const { run } = setup(
      pcbHandlers(state, {
        'DMT_Project.waitForReady': () => false,
        'DMT_Pcb.deletePcb': () => {
          state.pcbs = [];
          return true;
        },
      }),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(out).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
  });

  it('reports a timeout as unknown without retrying', async () => {
    const { run, writes } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        {
          'DMT_Pcb.deletePcb': () => {
            throw Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });
          },
        },
      ),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(writes()).toEqual(['DMT_Pcb.deletePcb']);
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
  });

  it('maps a request that never reached the extension to not_attempted', async () => {
    const { run } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        {
          'DMT_Pcb.deletePcb': () => {
            throw Object.assign(new Error('down'), { code: 'BRIDGE_NOT_CONNECTED' });
          },
        },
      ),
    );
    const out = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'Main',
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'BRIDGE_NOT_SENT' });
  });

  it('refuses apply without confirmWrite and unknown targets', async () => {
    const { run, writes } = setup(pcbHandlers({ pcbs: [] }));
    const a = await run({
      kind: 'pcb',
      action: 'delete',
      uuid: 'p1',
      confirmName: 'x',
      mode: 'apply',
    });
    expect(a.errorCode).toBe('CONFIRM_WRITE_REQUIRED');
    const b = await run({ kind: 'pcb', action: 'delete', uuid: 'p1' });
    expect(b.errorCode).toBe('TARGET_NOT_FOUND');
    expect(writes()).toEqual([]);
  });
});

describe('rename', () => {
  it('verifies a page rename case-insensitively', async () => {
    const pages = [{ uuid: 'pg1', name: 'P1', parentSchematicUuid: 's1' }];
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicPagesInfo': () => pages,
      'DMT_Schematic.modifySchematicPageName': (args) => {
        expect(args).toEqual(['pg1', 'Power']);
        pages[0]!.name = 'power';
        return true;
      },
    });
    const out = await run({
      kind: 'schematic_page',
      action: 'rename',
      uuid: 'pg1',
      newName: 'Power',
      ...APPLY,
    });
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      result: { id: 'pg1', name: 'power' },
    });
    expect(out.warnings.join(' ')).toMatch(/stored the name/);
  });

  it('reports an unchanged schematic name after false as not_applied with a hint', async () => {
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [{ uuid: 's1', name: 'Old', page: [] }],
      'DMT_Schematic.modifySchematicName': () => false,
    });
    const out = await run({
      kind: 'schematic',
      action: 'rename',
      uuid: 's1',
      newName: 'New',
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_RENAME_FAILED' });
    expect(out.hint).toMatch(/opened schematic/);
  });

  it('renames a board by name and refuses a name clash', async () => {
    const boards = [{ name: 'B1' }, { name: 'B2' }];
    const { run } = setup({
      ...common,
      'DMT_Board.getAllBoardsInfo': () => boards,
      'DMT_Board.modifyBoardName': (args) => {
        expect(args).toEqual(['B1', 'B3']);
        boards[0]!.name = 'B3';
        return true;
      },
    });
    const clash = await run({
      kind: 'board',
      action: 'rename',
      boardName: 'B1',
      newName: 'B2',
      ...APPLY,
    });
    expect(clash.errorCode).toBe('NAME_IN_USE');
    const out = await run({
      kind: 'board',
      action: 'rename',
      boardName: 'B1',
      newName: 'B3',
      ...APPLY,
    });
    expect(out).toMatchObject({ status: 'applied', result: { id: 'B3', name: 'B3' } });
  });
});

describe('copy', () => {
  it('copies a page into its own parent schematic by default and verifies it', async () => {
    const pages: Array<Record<string, unknown>> = [
      { uuid: 'pg1', name: 'P1', parentSchematicUuid: 's1' },
    ];
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicPagesInfo': () => pages,
      'DMT_Schematic.copySchematicPage': (args) => {
        expect(args).toEqual(['pg1', 's1']);
        pages.push({ uuid: 'pg9', name: 'P1_copy', parentSchematicUuid: 's1' });
        return 'pg9';
      },
    });
    const out = await run({ kind: 'schematic_page', action: 'copy', uuid: 'pg1', ...APPLY });
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      result: { id: 'pg9', name: 'P1_copy' },
    });
  });

  it('treats an undefined copy result as not_applied only when nothing new appears', async () => {
    const state = { pcbs: [{ uuid: 'p1', name: 'Main' }] as Array<Record<string, unknown>> };
    const none = setup(pcbHandlers(state, { 'DMT_Pcb.copyPcb': () => null }));
    const a = await none.run({ kind: 'pcb', action: 'copy', uuid: 'p1', ...APPLY });
    expect(a).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_COPY_FAILED' });
    const appeared = setup(
      pcbHandlers(state, {
        'DMT_Pcb.copyPcb': () => {
          state.pcbs = [...state.pcbs, { uuid: 'p2', name: 'Main_1' }];
          return null;
        },
      }),
    );
    const b = await appeared.run({ kind: 'pcb', action: 'copy', uuid: 'p1', ...APPLY });
    expect(b).toMatchObject({ writeOutcome: 'unknown', readBack: { newIds: ['p2'] } });
  });

  it('checks a target board exists before copying', async () => {
    const { run, writes } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        { 'DMT_Board.getAllBoardsInfo': () => [] },
      ),
    );
    const out = await run({
      kind: 'pcb',
      action: 'copy',
      uuid: 'p1',
      targetBoardName: 'B9',
      ...APPLY,
    });
    expect(out.errorCode).toBe('REFERENCE_NOT_FOUND');
    expect(writes()).toEqual([]);
  });
});

describe('reorder_pages', () => {
  const page = (uuid: string) => ({
    __class: 'Page',
    uuid,
    name: uuid,
    parentSchematicUuid: 's1',
    titleBlockData: {},
  });

  it('requires an exact permutation', async () => {
    const { run, writes } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [{ uuid: 's1', name: 'S', page: [] }],
      'DMT_Schematic.getAllSchematicPagesInfo': () => [page('a'), page('b')],
    });
    const out = await run({
      kind: 'schematic',
      action: 'reorder_pages',
      uuid: 's1',
      pageOrder: ['a'],
      ...APPLY,
    });
    expect(out.errorCode).toBe('PAGE_ORDER_INVALID');
    const same = await run({
      kind: 'schematic',
      action: 'reorder_pages',
      uuid: 's1',
      pageOrder: ['a', 'b'],
      ...APPLY,
    });
    expect(same.errorCode).toBe('NO_CHANGE');
    expect(writes()).toEqual([]);
  });

  it('passes plain page records in the new order and verifies the order', async () => {
    let pages = [page('a'), page('b'), page('c')];
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [{ uuid: 's1', name: 'S', page: [] }],
      'DMT_Schematic.getAllSchematicPagesInfo': () => [
        ...pages,
        { uuid: 'x', parentSchematicUuid: 's2' },
      ],
      'DMT_Schematic.reorderSchematicPages': (args) => {
        const [id, items] = args as [string, Array<Record<string, unknown>>];
        expect(id).toBe('s1');
        expect(items.map((item) => item.uuid)).toEqual(['c', 'a', 'b']);
        expect(items[0]).not.toHaveProperty('__class');
        pages = [pages[2]!, pages[0]!, pages[1]!];
        return true;
      },
    });
    const out = await run({
      kind: 'schematic',
      action: 'reorder_pages',
      uuid: 's1',
      pageOrder: ['c', 'a', 'b'],
      ...APPLY,
    });
    expect(out).toMatchObject({
      success: true,
      status: 'applied',
      readBack: { order: ['c', 'a', 'b'] },
    });
  });
});

describe('board project pin (name-based writes)', () => {
  const boardDelete = {
    kind: 'board',
    action: 'delete',
    boardName: 'B1',
    confirmName: 'B1',
    ...APPLY,
  } as const;

  it('carries the preflight project and focused document guard into the native write', async () => {
    const boards = [{ name: 'B1' }, { name: 'B2' }];
    const { run, guards } = setup({
      ...common,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({
        documentType: 3,
        uuid: 'pcb-other',
        parentProjectUuid: 'proj',
      }),
      'DMT_Board.getAllBoardsInfo': () => boards,
      'DMT_Board.deleteBoard': () => {
        boards.shift();
        return true;
      },
    });
    const out = await run(boardDelete);
    expect(out).toMatchObject({ status: 'applied', writeOutcome: 'applied' });
    const write = guards.find((g) => g.path === 'DMT_Board.deleteBoard');
    expect(write).toMatchObject({ expectedProjectUuid: 'proj', expectedPcbUuid: 'pcb-other' });
  });

  it('refuses with not_attempted when the project changed before the write', async () => {
    let project = 'proj';
    const { run, writes } = setup({
      ...common,
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: project }),
      'DMT_Board.getAllBoardsInfo': () => {
        project = 'other';
        return [{ name: 'B1' }];
      },
      'DMT_Board.deleteBoard': () => true,
    });
    const out = await run(boardDelete);
    expect(writes()).toEqual([]);
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'TARGET_PROJECT_MISMATCH',
    });
  });

  it('maps an extension guard refusal to not_attempted', async () => {
    const { run } = setup({
      ...common,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({
        documentType: 1,
        uuid: 'page-x',
        parentProjectUuid: 'proj',
      }),
      'DMT_Board.getAllBoardsInfo': () => [{ name: 'B1' }],
      'DMT_Board.deleteBoard': () => {
        throw Object.assign(new Error('other project'), { code: 'TARGET_PROJECT_MISMATCH' });
      },
    });
    const out = await run(boardDelete);
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'TARGET_PROJECT_MISMATCH',
    });
  });

  it('refuses when the project is unreadable and warns when no document anchors it', async () => {
    const unreadable = setup({
      ...common,
      'DMT_Project.getCurrentProjectInfo': () => null,
      'DMT_Board.getAllBoardsInfo': () => [{ name: 'B1' }],
    });
    const a = await unreadable.run(boardDelete);
    expect(a).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PROJECT_UNKNOWN' });
    expect(unreadable.writes()).toEqual([]);
    const boards = [{ name: 'B1' }];
    const loose = setup({
      ...common,
      'DMT_Board.getAllBoardsInfo': () => boards,
      'DMT_Board.deleteBoard': () => {
        boards.pop();
        return true;
      },
    });
    const b = await loose.run(boardDelete);
    expect(b.status).toBe('applied');
    expect(b.warnings.join(' ')).toMatch(/re-check/);
    const write = loose.guards.find((g) => g.path === 'DMT_Board.deleteBoard');
    expect(write).not.toHaveProperty('expectedProjectUuid');
  });

  it('does not trust a read-back taken after the project switched', async () => {
    let project = 'proj';
    const boards = [{ name: 'B1' }];
    const { run } = setup({
      ...common,
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: project }),
      'DMT_Board.getAllBoardsInfo': () => boards,
      'DMT_Board.deleteBoard': () => {
        project = 'other';
        boards.pop();
        return true;
      },
    });
    const out = await run(boardDelete);
    expect(out.writeOutcome).toBe('unknown');
  });
});

describe('R3 review: inventory identity, copy freshness and timeout budget', () => {
  const deleteP1 = { kind: 'pcb', action: 'delete', uuid: 'p1', confirmName: 'Main', ...APPLY };

  it('treats a malformed post-delete listing as unknown, never as absence (#12)', async () => {
    for (const after of [[null], [{ name: 'no uuid' }], [{ uuid: 'p2' }, { uuid: 'p2' }]]) {
      const state = { pcbs: [{ uuid: 'p1', name: 'Main' }] as unknown[] };
      const { run } = setup(
        pcbHandlers(state as { pcbs: Array<Record<string, unknown>> }, {
          'DMT_Pcb.deletePcb': () => {
            state.pcbs = after;
            return true;
          },
        }),
      );
      const out = await run(deleteP1);
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false, success: false });
    }
  });

  it('refuses a malformed pre-write listing instead of dropping rows (#12)', async () => {
    const { run, writes } = setup(
      pcbHandlers({ pcbs: [{ uuid: 'p1', name: 'Main' }, 7] as never }),
    );
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_FAILED' });
    expect(writes()).toEqual([]);
  });

  it('rejects an indeterminate focus during delete preflight (#12)', async () => {
    const focusless = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        { 'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 3 }) },
      ),
    );
    const a = await focusless.run(deleteP1);
    expect(a.errorCode).toBe('FOCUSED_DOCUMENT_UNKNOWN');
    const malformedPages = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [
        { uuid: 's1', name: 'Sch', page: [{ uuid: 'pg1' }, { name: 'no uuid' }] },
      ],
    });
    const b = await malformedPages.run({
      kind: 'schematic',
      action: 'delete',
      uuid: 's1',
      confirmName: 'Sch',
      ...APPLY,
    });
    expect(b.errorCode).toBe('FOCUSED_DOCUMENT_UNKNOWN');
    expect([...focusless.writes(), ...malformedPages.writes()]).toEqual([]);
  });

  it('does not verify a copy that returned an identity listed before the copy (#11)', async () => {
    const { run } = setup(
      pcbHandlers({ pcbs: [{ uuid: 'p1', name: 'Main' }] }, { 'DMT_Pcb.copyPcb': () => 'p1' }),
    );
    const out = await run({ kind: 'pcb', action: 'copy', uuid: 'p1', ...APPLY });
    expect(out).toMatchObject({
      success: false,
      writeOutcome: 'unknown',
      verified: false,
      errorCode: 'COPY_NOT_FRESH',
      readBack: { newIds: [] },
    });
  });

  it('needs full pre/post equality before a failed copy is not_applied (#15)', async () => {
    const state = {
      pcbs: [
        { uuid: 'p1', name: 'Main' },
        { uuid: 'p2', name: 'Old' },
      ],
    };
    const { run } = setup(
      pcbHandlers(state, {
        'DMT_Pcb.copyPcb': () => {
          state.pcbs = [{ uuid: 'p1', name: 'Main' }];
          return null;
        },
      }),
    );
    const out = await run({ kind: 'pcb', action: 'copy', uuid: 'p1', ...APPLY });
    expect(out).toMatchObject({ writeOutcome: 'unknown', readBack: { newIds: [] } });
  });

  it('makes no read-back calls after a timed-out write (#17)', async () => {
    const { run, paths } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        {
          'DMT_Pcb.deletePcb': () => {
            throw Object.assign(new Error('timed out'), { code: 'BRIDGE_TIMEOUT' });
          },
        },
      ),
    );
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(paths.slice(paths.indexOf('DMT_Pcb.deletePcb') + 1)).toEqual([]);
  });
});

describe('R4 review #1: reuse-module linked deletion set', () => {
  const schematics = [
    {
      uuid: 's1',
      name: 'Module',
      parentBoardName: 'B1',
      page: [{ uuid: 'pg1' }],
      cbbSymbol: { uuid: 'sym1' },
    },
    { uuid: 's2', name: 'Other', parentBoardName: 'B2', page: [{ uuid: 'pg2' }] },
  ];
  const pcbs = [
    { uuid: 'p1', name: 'Module', parentBoardName: 'B1' },
    { uuid: 'p2', name: 'Other', parentBoardName: 'B2' },
  ];
  const deleteS1 = {
    kind: 'schematic',
    action: 'delete',
    uuid: 's1',
    confirmName: 'Module',
    ...APPLY,
  };
  const deleteP1 = { kind: 'pcb', action: 'delete', uuid: 'p1', confirmName: 'Module', ...APPLY };
  const focusOn = (documentType: number, uuid: string) => ({
    ...common,
    'DMT_Schematic.getAllSchematicsInfo': () => schematics,
    'DMT_Pcb.getAllPcbsInfo': () => pcbs,
    'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType, uuid }),
    'DMT_Schematic.deleteSchematic': () => true,
    'DMT_Pcb.deletePcb': () => true,
  });

  it('refuses deleting a schematic whose linked PCB is focused', async () => {
    const { run, writes } = setup(focusOn(3, 'p1'));
    const out = await run(deleteS1);
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'TARGET_IS_FOCUSED' });
    expect(writes()).toEqual([]);
  });

  it('refuses deleting a PCB whose linked schematic page or module symbol is focused', async () => {
    for (const focus of [focusOn(1, 'pg1'), focusOn(2, 'sym1'), focusOn(17, 'sym-unknown')]) {
      const { run, writes } = setup(focus);
      const out = await run(deleteP1);
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'TARGET_IS_FOCUSED' });
      expect(writes()).toEqual([]);
    }
  });

  it('refuses when the counterpart listing cannot be read', async () => {
    const { run, writes } = setup({
      ...focusOn(1, 'pg2'),
      'DMT_Pcb.getAllPcbsInfo': () => [{ name: 'no uuid' }],
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'LINKED_DOCUMENTS_UNKNOWN',
    });
    expect(writes()).toEqual([]);
  });

  it('refuses a linked schematic with a malformed module symbol', async () => {
    const { run, writes } = setup({
      ...focusOn(3, 'p2'),
      'DMT_Schematic.getAllSchematicsInfo': () => [{ ...schematics[0], cbbSymbol: { name: 'x' } }],
    });
    const out = await run(deleteP1);
    expect(out.errorCode).toBe('FOCUSED_DOCUMENT_UNKNOWN');
    expect(writes()).toEqual([]);
  });

  it('still deletes when only unrelated documents are focused', async () => {
    const { run, writes } = setup(focusOn(3, 'p2'));
    const out = await run(deleteS1);
    expect(writes()).toEqual(['DMT_Schematic.deleteSchematic']);
    expect(out.errorCode).not.toBe('TARGET_IS_FOCUSED');
  });
});

describe('R5 review #6: linked deletion resolves first and grades every inventory', () => {
  const schematic = {
    uuid: 's1',
    name: 'Module',
    parentBoardName: 'B1',
    page: [{ uuid: 'pg1', parentSchematicUuid: 's1' }],
  };
  const linkedPcb = { uuid: 'p1', name: 'Module', parentBoardName: 'B1' };
  const deleteS1 = {
    kind: 'schematic',
    action: 'delete',
    uuid: 's1',
    confirmName: 'Module',
    ...APPLY,
  };

  it('refuses when the linked PCB gains focus during counterpart discovery', async () => {
    let listed = false;
    const { run, writes } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => {
        listed = true;
        return [linkedPcb];
      },
      'DMT_SelectControl.getCurrentDocumentInfo': () =>
        listed ? { documentType: 3, uuid: 'p1' } : { documentType: 1, uuid: 'other-page' },
      'DMT_Schematic.deleteSchematic': () => true,
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'TARGET_IS_FOCUSED' });
    expect(writes()).toEqual([]);
  });

  it('refuses a UUID-only counterpart row, even when it is the focused document', async () => {
    const { run, writes } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => [{ uuid: 'pcb' }],
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 3, uuid: 'pcb' }),
      'DMT_Schematic.deleteSchematic': () => true,
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({
      writeOutcome: 'not_attempted',
      errorCode: 'LINKED_DOCUMENTS_UNKNOWN',
    });
    expect(writes()).toEqual([]);
  });

  it('refuses a counterpart row with a blank board identity', async () => {
    const { run, writes } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => [{ uuid: 'p9', name: 'X', parentBoardName: ' ' }],
    });
    const out = await run(deleteS1);
    expect(out.errorCode).toBe('LINKED_DOCUMENTS_UNKNOWN');
    expect(writes()).toEqual([]);
  });

  it('is unknown when a rejected delete removed the linked counterpart', async () => {
    const state = { pcbs: [linkedPcb] as Array<Record<string, unknown>> };
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => state.pcbs,
      'DMT_Schematic.deleteSchematic': () => {
        state.pcbs = [];
        return false;
      },
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({ writeOutcome: 'unknown' });
    expect(out.readBack).toMatchObject({ present: true, affectedPreserved: false });
  });

  it('is unknown when linked-document preservation cannot be read', async () => {
    let deleted = false;
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => {
        if (deleted) throw new Error('listing failed');
        return [linkedPcb];
      },
      'DMT_Schematic.deleteSchematic': () => {
        deleted = true;
        return false;
      },
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({ writeOutcome: 'unknown' });
  });

  it('is not_applied when a rejected delete left every affected inventory unchanged', async () => {
    const { run } = setup({
      ...common,
      'DMT_Schematic.getAllSchematicsInfo': () => [schematic],
      'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
      'DMT_Schematic.deleteSchematic': () => false,
    });
    const out = await run(deleteS1);
    expect(out).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_DELETE_FAILED' });
  });
});

describe('R6 review #6: typed timeouts stop document operations', () => {
  const timeout = () => {
    throw Object.assign(new Error('deadline exceeded'), { code: 'TIMEOUT' });
  };
  const deleteP1 = { kind: 'pcb', action: 'delete', uuid: 'p1', confirmName: 'Main', ...APPLY };
  const after = (paths: string[], path: string) => paths.slice(paths.indexOf(path) + 1);

  it('refuses when the initial project identity read times out, with no further calls', async () => {
    const { run, paths, writes } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        { 'DMT_Project.getCurrentProjectInfo': timeout, 'DMT_Pcb.deletePcb': () => true },
      ),
    );
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_TIMEOUT' });
    expect(writes()).toEqual([]);
    expect(paths).toEqual(['DMT_Project.getCurrentProjectInfo']);
  });

  it('refuses every apply without a readable project identity', async () => {
    for (const info of [() => null, () => ({ uuid: ' ' })]) {
      const { run, writes } = setup(
        pcbHandlers(
          { pcbs: [{ uuid: 'p1', name: 'Main' }] },
          { 'DMT_Project.getCurrentProjectInfo': info, 'DMT_Pcb.deletePcb': () => true },
        ),
      );
      const out = await run(deleteP1);
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PROJECT_UNKNOWN' });
      expect(writes()).toEqual([]);
    }
  });

  it('re-reads the project before a delete and refuses on a timeout or a switch', async () => {
    for (const second of [timeout, () => ({ uuid: 'other' })]) {
      let reads = 0;
      const { run, writes } = setup(
        pcbHandlers(
          { pcbs: [{ uuid: 'p1', name: 'Main' }] },
          {
            'DMT_Project.getCurrentProjectInfo': () =>
              ++reads === 1 ? { uuid: 'proj' } : second(),
            'DMT_Pcb.deletePcb': () => true,
          },
        ),
      );
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(writes()).toEqual([]);
    }
  });

  it('refuses a board write when the board guard read times out', async () => {
    const { run, paths, writes } = setup({
      ...common,
      'DMT_Board.getAllBoardsInfo': () => [{ name: 'B1' }],
      'DMT_SelectControl.getCurrentDocumentInfo': timeout,
      'DMT_Board.deleteBoard': () => true,
    });
    const out = await run({
      kind: 'board',
      action: 'delete',
      boardName: 'B1',
      confirmName: 'B1',
      ...APPLY,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_TIMEOUT' });
    expect(writes()).toEqual([]);
    expect(after(paths, 'DMT_SelectControl.getCurrentDocumentInfo')).toEqual([]);
  });

  it('stops after a readiness timeout: unknown, no further reads', async () => {
    const state = { pcbs: [{ uuid: 'p1', name: 'Main' }] as Array<Record<string, unknown>> };
    const { run, paths } = setup(
      pcbHandlers(state, {
        'DMT_Project.waitForReady': timeout,
        'DMT_Pcb.deletePcb': () => {
          state.pcbs = [];
          return true;
        },
      }),
    );
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(out.errorCode).toBe('BRIDGE_TIMEOUT');
    expect(after(paths, 'DMT_Project.waitForReady')).toEqual([]);
  });

  it.each([
    ['target listing', 'DMT_Pcb.getAllPcbsInfo'],
    ['counterpart listing', 'DMT_Schematic.getAllSchematicsInfo'],
    ['project re-read', 'DMT_Project.getCurrentProjectInfo'],
  ])('stops after a post-delete %s timeout: unknown, never verified', async (_s, path) => {
    const state = { pcbs: [{ uuid: 'p1', name: 'Main' }] as Array<Record<string, unknown>> };
    let deleted = false;
    const base = pcbHandlers(state);
    const { run, paths } = setup({
      ...base,
      [path]: (args, params) => (deleted ? timeout() : base[path]!(args, params)),
      'DMT_Pcb.deletePcb': () => {
        deleted = true;
        state.pcbs = [];
        return true;
      },
    });
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false, success: false });
    expect(out.errorCode).toBe('BRIDGE_TIMEOUT');
    const tail = after(paths, 'DMT_Pcb.deletePcb');
    expect(tail.at(-1)).toBe(path);
    expect(tail.filter((p) => p === path)).toHaveLength(1);
  });

  it('stops after a rename read-back timeout', async () => {
    let renamed = false;
    const { run, paths } = setup(
      pcbHandlers(
        { pcbs: [{ uuid: 'p1', name: 'Main' }] },
        {
          'DMT_Pcb.getAllPcbsInfo': () => (renamed ? timeout() : [{ uuid: 'p1', name: 'Main' }]),
          'DMT_Pcb.modifyPcbName': () => {
            renamed = true;
            return true;
          },
        },
      ),
    );
    const out = await run({ kind: 'pcb', action: 'rename', uuid: 'p1', newName: 'X', ...APPLY });
    expect(out).toMatchObject({ writeOutcome: 'unknown', errorCode: 'BRIDGE_TIMEOUT' });
    expect(after(paths, 'DMT_Pcb.modifyPcbName')).toEqual([
      'DMT_Project.waitForReady',
      'DMT_Pcb.getAllPcbsInfo',
    ]);
  });

  it('refuses a preflight listing or focus timeout with PREFLIGHT_TIMEOUT', async () => {
    for (const path of ['DMT_Pcb.getAllPcbsInfo', 'DMT_SelectControl.getCurrentDocumentInfo']) {
      const { run, writes, paths } = setup(
        pcbHandlers(
          { pcbs: [{ uuid: 'p1', name: 'Main' }] },
          { [path]: timeout, 'DMT_Pcb.deletePcb': () => true },
        ),
      );
      const out = await run(deleteP1);
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'PREFLIGHT_TIMEOUT' });
      expect(writes()).toEqual([]);
      expect(after(paths, path)).toEqual([]);
    }
  });
});

describe('R6 review #15: nested inventories', () => {
  const linkedPcb = { uuid: 'p1', name: 'Module', parentBoardName: 'B1' };
  const deleteP1 = { kind: 'pcb', action: 'delete', uuid: 'p1', confirmName: 'Module', ...APPLY };
  const schematicWith = (page: unknown[], extra: Record<string, unknown> = {}) => ({
    uuid: 's1',
    name: 'Module',
    parentBoardName: 'B1',
    page,
    ...extra,
  });

  it('refuses duplicate, blank, truncated or unobservable nested page identities', async () => {
    const malformed = [
      [{ uuid: 'a' }, { uuid: 'a' }],
      [{ uuid: 'a' }, { uuid: ' ' }],
      [{ uuid: 'a' }, { uuid: '[MaxDepth]' }],
      [{ uuid: 'a' }, { uuid: 'ERROR: getter threw' }],
    ];
    for (const page of malformed) {
      const { run, writes } = setup({
        ...common,
        'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
        'DMT_Schematic.getAllSchematicsInfo': () => [schematicWith(page)],
        'DMT_Pcb.deletePcb': () => false,
      });
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('not_attempted');
      expect(writes()).toEqual([]);
    }
  });

  it('is unknown when a rejected delete changed a counterpart relationship field', async () => {
    for (const changed of [{ parentBoardName: 'B2' }, { name: 'Renamed' }]) {
      let deleted = false;
      const { run } = setup({
        ...common,
        'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
        'DMT_Schematic.getAllSchematicsInfo': () => [
          schematicWith([{ uuid: 'a', parentSchematicUuid: 's1' }], deleted ? changed : {}),
        ],
        'DMT_Pcb.deletePcb': () => {
          deleted = true;
          return false;
        },
      });
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.readBack).toMatchObject({ affectedPreserved: false });
    }
  });

  it('is unknown when a counterpart page inventory changed, in either direction', async () => {
    const a = { uuid: 'a', parentSchematicUuid: 's1' };
    const b = { uuid: 'b', parentSchematicUuid: 's1' };
    for (const [before, afterPages] of [
      [[a], [a, b]],
      [[a, b], [a]],
      [
        [a, b],
        [a, a],
      ],
    ]) {
      let deleted = false;
      const { run } = setup({
        ...common,
        'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
        'DMT_Schematic.getAllSchematicsInfo': () => [
          schematicWith(deleted ? afterPages! : before!),
        ],
        'DMT_Pcb.deletePcb': () => {
          deleted = true;
          return false;
        },
      });
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('unknown');
    }
  });

  it("protects and grades the board's nested reuse-module symbol", async () => {
    const board = {
      name: 'B1',
      pcb: { uuid: 'p1' },
      schematic: { uuid: 's1', page: [{ uuid: 'pg1' }], cbbSymbol: { uuid: 'sym1' } },
    };
    const boardDelete = {
      kind: 'board',
      action: 'delete',
      boardName: 'B1',
      confirmName: 'B1',
      ...APPLY,
    };
    const focused = setup({
      ...common,
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 2, uuid: 'sym1' }),
      'DMT_Board.getAllBoardsInfo': () => [board],
      'DMT_Board.deleteBoard': () => true,
    });
    const a = await focused.run(boardDelete);
    expect(a).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'TARGET_IS_FOCUSED' });
    expect(focused.writes()).toEqual([]);

    const malformed = setup({
      ...common,
      'DMT_Board.getAllBoardsInfo': () => [
        { ...board, schematic: { ...board.schematic, cbbSymbol: { name: 'x' } } },
      ],
      'DMT_Board.deleteBoard': () => true,
    });
    const b = await malformed.run(boardDelete);
    expect(b.writeOutcome).toBe('not_attempted');
    expect(malformed.writes()).toEqual([]);

    let deleted = false;
    const changed = setup({
      ...common,
      'DMT_Board.getAllBoardsInfo': () => [
        deleted ? { ...board, schematic: { ...board.schematic, cbbSymbol: null } } : board,
      ],
      'DMT_Board.deleteBoard': () => {
        deleted = true;
        return false;
      },
    });
    const c = await changed.run(boardDelete);
    expect(c.writeOutcome).toBe('unknown');
  });
});

describe('R7 review #20: nested relationships and the recomputed counterpart set', () => {
  const page = (parentSchematicUuid: string) => ({ uuid: 'pg1', name: 'P1', parentSchematicUuid });
  const schematic = (parent = 's1', extra: Record<string, unknown> = {}) => ({
    uuid: 's1',
    name: 'Module',
    parentBoardName: 'B1',
    page: [page(parent)],
    ...extra,
  });
  const linkedPcb = { uuid: 'p1', name: 'Module', parentBoardName: 'B1' };
  const deleteP1 = { kind: 'pcb', action: 'delete', uuid: 'p1', confirmName: 'Module', ...APPLY };

  function rejectedPcbDelete(after: { schematics?: unknown[]; pcbs?: unknown[] }) {
    let deleted = false;
    return setup({
      ...common,
      'DMT_Pcb.getAllPcbsInfo': () => (deleted && after.pcbs ? after.pcbs : [linkedPcb]),
      'DMT_Schematic.getAllSchematicsInfo': () =>
        deleted && after.schematics ? after.schematics : [schematic()],
      'DMT_Pcb.deletePcb': () => {
        deleted = true;
        return false;
      },
    });
  }

  it('is unknown when a retained counterpart page moved to another parent schematic', async () => {
    const { run } = rejectedPcbDelete({ schematics: [schematic('s2')] });
    const out = await run(deleteP1);
    expect(out.writeOutcome).toBe('unknown');
    expect(out.readBack).toMatchObject({ present: true, affectedPreserved: false });
  });

  it('is not_applied only when every nested relation reads back unchanged', async () => {
    const { run } = rejectedPcbDelete({ schematics: [schematic('s1')] });
    const out = await run(deleteP1);
    expect(out).toMatchObject({ writeOutcome: 'not_applied', errorCode: 'NATIVE_DELETE_FAILED' });
    expect(out.readBack).toMatchObject({ affectedPreserved: true });
  });

  it('is unknown when a document became a possible counterpart after the delete', async () => {
    const extra = { uuid: 's9', name: 'Other', parentBoardName: 'B1', page: [] };
    const { run } = rejectedPcbDelete({ schematics: [schematic(), extra] });
    const out = await run(deleteP1);
    expect(out.writeOutcome).toBe('unknown');
    expect(out.readBack).toMatchObject({ affectedPreserved: false });
  });

  it('never treats an unobservable relationship value as unchanged', async () => {
    const unobservable = schematic('s1', { parentProjectUuid: 'ERROR: getter threw' });
    let deleted = false;
    const { run } = setup({
      ...common,
      'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
      'DMT_Schematic.getAllSchematicsInfo': () => [unobservable],
      'DMT_Pcb.deletePcb': () => {
        deleted = true;
        return false;
      },
    });
    const out = await run(deleteP1);
    expect(deleted).toBe(true);
    expect(out.writeOutcome).toBe('unknown');
  });

  describe('R8 review #19: typed reuse-module symbol ownership', () => {
    const symbol = (extra: Record<string, unknown> = {}) => ({
      uuid: 'sym1',
      name: 'Module',
      libraryUuid: 'L1',
      cbbUuid: 'cbb1',
      type: 2,
      ...extra,
    });
    const withSymbol = (cbbSymbol: unknown) => schematic('s1', { cbbSymbol });

    function rejectedWithSymbols(before: unknown, after: unknown) {
      let deleted = false;
      return setup({
        ...common,
        'DMT_Pcb.getAllPcbsInfo': () => [linkedPcb],
        'DMT_Schematic.getAllSchematicsInfo': () => [withSymbol(deleted ? after : before)],
        'DMT_Pcb.deletePcb': () => {
          deleted = true;
          return false;
        },
      });
    }

    it('is not_applied when the symbol and its typed ownership read back unchanged', async () => {
      const { run } = rejectedWithSymbols(symbol(), symbol());
      const out = await run(deleteP1);
      expect(out).toMatchObject({ writeOutcome: 'not_applied' });
      expect(out.readBack).toMatchObject({ affectedPreserved: true });
    });

    it.each([
      ['library', { libraryUuid: 'L2' }],
      ['reuse module', { cbbUuid: 'cbb2' }],
      ['symbol type', { type: 4 }],
    ])('is unknown when the symbol keeps its UUID and name but its %s changed', async (_c, x) => {
      const { run } = rejectedWithSymbols(symbol(), symbol(x));
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('unknown');
      expect(out.readBack).toMatchObject({ present: true, affectedPreserved: false });
    });

    it.each([
      ['libraryUuid', { libraryUuid: undefined }],
      ['cbbUuid', { cbbUuid: undefined }],
      ['type', { type: 'ERROR: getter threw' }],
    ])('never proves preservation without %s ownership evidence', async (_c, x) => {
      const { run } = rejectedWithSymbols(symbol(x), symbol(x));
      const out = await run(deleteP1);
      expect(out.writeOutcome).toBe('unknown');
    });
  });

  it('is unknown when board members swapped roles under a rejected board delete', async () => {
    const board = {
      name: 'B1',
      pcb: { uuid: 'p1', name: 'Module' },
      schematic: { uuid: 's1', name: 'Module', page: [page('s1')] },
    };
    const swapped = {
      name: 'B1',
      pcb: { uuid: 's1', name: 'Module' },
      schematic: { uuid: 'p1', name: 'Module', page: [page('s1')] },
    };
    const boardDelete = {
      kind: 'board',
      action: 'delete',
      boardName: 'B1',
      confirmName: 'B1',
      ...APPLY,
    };
    for (const [after, outcome] of [
      [board, 'not_applied'],
      [swapped, 'unknown'],
    ] as const) {
      let deleted = false;
      const { run } = setup({
        ...common,
        'DMT_Board.getAllBoardsInfo': () => [deleted ? after : board],
        'DMT_Board.deleteBoard': () => {
          deleted = true;
          return false;
        },
      });
      const out = await run(boardDelete);
      expect(out.writeOutcome).toBe(outcome);
    }
  });
});
