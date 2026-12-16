import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { resetDocumentFocusStates } from '../../../src/tools/document-focus-lock.js';
import { registerDocumentTargetingTools } from '../../../src/tools/L1_document_targeting.js';
import {
  BridgeTimeoutLockedError,
  isReadOnlyBridgeRequest,
  pageScopedParams,
} from '../../../src/tools/document-targeting.js';
import { isBridgeTimeout, writeOutcomeForError } from '../../../src/tools/native-call.js';
import { handleGetSelection } from '../../../src/tools/L1_editor_view.js';
import { TransactionManager } from '../../../src/transactions/manager.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { FakeEditor, standardDocuments } from './document-targeting-fake.js';

/** Codex review 8 findings #4, #5, #8, #12 (restoration), #14 and #18 (document targeting). */

type Step = (ctx: ToolContext) => Promise<unknown>;

/** A tool that runs `steps` in order, recording each error message instead of stopping. */
function stepsTool(
  name: string,
  group: string,
  steps: Step[],
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    title: name,
    description: `Test tool ${name}`,
    profile: 'core',
    evidence: ['inferred'],
    risk: 'medium',
    confirmWrite: true,
    sideEffect: 'design-mutation',
    group,
    version: '1.0.0',
    annotations: { readOnlyHint: false },
    inputSchema: z.object({ confirmWrite: z.literal(true) }),
    outputSchema: z.object({ errors: z.array(z.string()), writeOutcome: z.string() }).passthrough(),
    handler: async (ctx: ToolContext) => {
      const errors: string[] = [];
      for (const step of steps) {
        try {
          await step(ctx);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      return { errors, writeOutcome: errors.length > 0 ? 'unknown' : 'applied' };
    },
    ...overrides,
  };
}

const native = (path: string, args: unknown[] = []): Step => {
  return (ctx) => ctx.bridge.call('api.call', { path, args });
};
const bridge = (method: string, params: Record<string, unknown> = {}): Step => {
  return (ctx) => ctx.bridge.call(method, params);
};

const readOverrides: Partial<ToolDefinition> = {
  risk: 'low',
  confirmWrite: false,
  sideEffect: 'read-only',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({}),
};

/** A read tool that accepts a page pin (expectedSchematicPageUuid). */
const pinnedReadOverrides: Partial<ToolDefinition> = {
  ...readOverrides,
  inputSchema: z.object({ expectedSchematicPageUuid: z.string().optional() }),
};

const PCB_TIMEOUT_WRITE = 'easyeda_pcb_r8_timeout_write';
const SCH_TXN_WRITE = 'easyeda_schematic_r8_txn_write';
const SCH_WRITE = 'easyeda_schematic_r8_write';
const PCB_MIXED_WRITE = 'easyeda_pcb_r8_mixed_write';
const PCB_READ = 'easyeda_pcb_r8_read';
const SCH_LIST = 'easyeda_schematic_r8_list';
const SCH_LIST_ALL = 'easyeda_schematic_r8_list_all';
const SCH_INSPECT = 'easyeda_schematic_r8_inspect';
const SCH_NATIVE_ALL = 'easyeda_schematic_r8_native_all';
const SCH_ERC = 'easyeda_schematic_r8_erc';
const SCH_VALIDATE = 'easyeda_schematic_r8_validate';
const SCH_LIST_PINNED = 'easyeda_schematic_r8_list_pinned';
const SCH_LIST_ALL_PINNED = 'easyeda_schematic_r8_list_all_pinned';
const ACROSS = 'easyeda_read_across_documents';

let transactions: TransactionManager;
let snapshotReads = 0;

/** Transactional modify: snapshot, write (times out), then the manager's compensation. */
const transactionalModify: Step = async (ctx) => {
  const transaction = transactions.begin({ documentId: 'page-2' });
  await transactions.runModify(transaction.id, 'prim-1', {
    getSnapshot: async () => {
      await ctx.bridge.call('schematic.getPrimitiveSnapshot', { primitiveId: 'prim-1' });
      snapshotReads += 1;
      return { read: snapshotReads };
    },
    apply: () => ctx.bridge.call('schematic.modifyPrimitive', { primitiveId: 'prim-1' }),
    restore: (snapshot) =>
      ctx.bridge.call('schematic.restorePrimitiveSnapshot', { primitiveId: 'prim-1', snapshot }),
  });
};

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registry.register(
    stepsTool(PCB_TIMEOUT_WRITE, 'pcb-write', [
      bridge('pcb.testWrite'),
      native('PCB_PrimitiveComponent.modify', ['c1']),
      native('PCB_PrimitiveComponent.get', ['c1']),
      native('PCB_PrimitiveComponent.get', ['c1']),
    ]),
  );
  registry.register(stepsTool(SCH_TXN_WRITE, 'schematic', [transactionalModify]));
  registry.register(stepsTool(SCH_WRITE, 'schematic', [bridge('schematic.modifyPrimitive')]));
  registry.register(
    stepsTool(PCB_MIXED_WRITE, 'pcb-write', [bridge('pcb.testWrite'), bridge('sys.fileSave')]),
  );
  registry.register(stepsTool(PCB_READ, 'board', [bridge('pcb.testRead')], readOverrides));
  registry.register(
    stepsTool(SCH_LIST, 'schematic', [bridge('schematic.listComponents', { limit: 5 })], {
      ...readOverrides,
    }),
  );
  registry.register(
    stepsTool(
      SCH_LIST_ALL,
      'schematic',
      [bridge('schematic.listComponents', { allPages: true })],
      readOverrides,
    ),
  );
  registry.register(
    stepsTool(SCH_INSPECT, 'schematic', [bridge('system.inspectComponents')], readOverrides),
  );
  registry.register(
    stepsTool(
      SCH_NATIVE_ALL,
      'schematic',
      [native('SCH_PrimitiveComponent.getAll', [undefined, true])],
      readOverrides,
    ),
  );
  registry.register(stepsTool(SCH_ERC, 'schematic', [bridge('design.erc')], pinnedReadOverrides));
  registry.register(
    stepsTool(
      SCH_VALIDATE,
      'schematic',
      [bridge('schematic.validateNetlist')],
      pinnedReadOverrides,
    ),
  );
  registry.register(
    stepsTool(
      SCH_LIST_PINNED,
      'schematic',
      [bridge('schematic.listComponents', { limit: 5 })],
      pinnedReadOverrides,
    ),
  );
  registry.register(
    stepsTool(
      SCH_LIST_ALL_PINNED,
      'schematic',
      [bridge('schematic.listComponents', { allPages: true })],
      pinnedReadOverrides,
    ),
  );
  registerDocumentTargetingTools(registry);
  return registry;
}

let registry: ToolRegistry;
let editor: FakeEditor;

function withScopes(ctx: ToolContext, scopes?: string): ToolContext {
  return scopes === undefined ? ctx : { ...ctx, config: { ...ctx.config, TOOL_SCOPES: scopes } };
}

async function call(name: string, input: Record<string, unknown>, scopes?: string) {
  const ctx = withScopes(editor.context(), scopes);
  return handleRegisteredToolCall(registry.get(name)!, ctx, input, undefined);
}

function content(response: Awaited<ReturnType<typeof call>>) {
  return response.structuredContent as Record<string, any>;
}

function logAfter(entry: string): string[] {
  return editor.log.slice(editor.log.indexOf(entry) + 1);
}

function sent(method: string): Array<Record<string, unknown>> {
  return editor.call.mock.calls
    .filter(([name]) => name === method)
    .map(([, params]) => params as Record<string, unknown>);
}

/** Fail a restore so implicit focus is unconfirmed (pcb-2 stays focused). */
async function poisonFocus(): Promise<void> {
  editor.failures.activateFailsForDocument = new Set(['pcb-1']);
  await call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
  editor.failures.activateFailsForDocument = undefined;
  expect(content(await call(PCB_READ, {})).message).toContain('FOCUS_RESTORE_FAILED');
}

beforeEach(() => {
  registry = buildRegistry();
  editor = new FakeEditor(standardDocuments(), 'pcb-1');
  transactions = new TransactionManager();
  snapshotReads = 0;
});

afterEach(() => {
  resetDocumentFocusStates();
});

describe('#4 a typed timeout locks the invocation dispatch boundary', () => {
  it('classifies read-only requests by bridge method and native getter path', () => {
    expect(isReadOnlyBridgeRequest('schematic.listComponents', {})).toBe(true);
    expect(isReadOnlyBridgeRequest('board.getDimensions', {})).toBe(true);
    expect(isReadOnlyBridgeRequest('library.editorState', {})).toBe(true);
    expect(isReadOnlyBridgeRequest('api.call', { path: 'SCH_PrimitiveWire.getAll' })).toBe(true);
    expect(isReadOnlyBridgeRequest('api.call', { path: 'SCH_PrimitiveWire.modify' })).toBe(false);
    expect(isReadOnlyBridgeRequest('schematic.restorePrimitiveSnapshot', {})).toBe(false);
    expect(isReadOnlyBridgeRequest('api.call', {})).toBe(false);
  });

  it('is a timeout-classified unknown outcome', () => {
    const err = new BridgeTimeoutLockedError('pcb.testWrite', false);
    expect(err.code).toBe('BRIDGE_TIMEOUT_LOCKED');
    expect(isBridgeTimeout(err)).toBe(true);
    expect(writeOutcomeForError(err)).toBe('unknown');
  });

  it('refuses later mutations and a second read after an untargeted timeout', async () => {
    editor.failures.timeouts = new Set(['pcb.testWrite']);
    const result = content(await call(PCB_TIMEOUT_WRITE, { confirmWrite: true }));
    expect(logAfter('pcb.testWrite@pcb-1')).toEqual(['PCB_PrimitiveComponent.get(c1)']);
    expect(result.errors).toHaveLength(4);
    expect(result.errors[1]).toContain('BRIDGE_TIMEOUT_LOCKED');
    expect(result.errors[1]).toContain('no mutation');
    expect(result.errors[3]).toContain('only one diagnostic read');
  });

  it('blocks the transaction restore after a targeted timeout (one diagnostic snapshot)', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    editor.failures.timeouts = new Set(['schematic.modifyPrimitive']);
    const result = content(
      await call(SCH_TXN_WRITE, { confirmWrite: true, targetDocumentUuid: 'page-2' }),
    );
    expect(logAfter('schematic.modifyPrimitive@page-2')).toEqual([
      'schematic.getPrimitiveSnapshot@page-2',
    ]);
    expect(editor.log.some((line) => line.startsWith('schematic.restorePrimitiveSnapshot'))).toBe(
      false,
    );
    expect(result.writeOutcome).toBe('unknown');
    expect(result.documentSwitch).toMatchObject({ timedOut: true, restoreSuppressed: true });
  });

  it('locks after a native structured *TIMEOUT answer too', async () => {
    editor.call.mockImplementationOnce(async () => ({ result: { code: 'PERSIST_TIMEOUT' } }));
    const tool = stepsTool('easyeda_pcb_r8_persist', 'pcb-write', [
      native('PCB_PrimitiveComponent.create', []),
      native('PCB_PrimitiveComponent.modify', ['c1']),
    ]);
    registry.register(tool);
    const result = content(await call(tool.name, { confirmWrite: true }));
    expect(result.errors).toEqual([expect.stringContaining('BRIDGE_TIMEOUT_LOCKED')]);
    expect(editor.log.some((line) => line.startsWith('PCB_PrimitiveComponent.modify'))).toBe(false);
  });
});

describe('#5 expectations must pin the routes they exempt', () => {
  it('refuses an expectation of the wrong domain before the handler runs', async () => {
    await poisonFocus();
    const response = content(
      await call(SCH_WRITE, { confirmWrite: true, expectedPcbUuid: 'pcb-2' }),
    );
    expect(response.details).toMatchObject({
      reason: 'conflicting_expected_document',
      writeOutcome: 'not_attempted',
    });
    expect(editor.log.some((line) => line.startsWith('schematic.modifyPrimitive'))).toBe(false);
  });

  it('refuses both expectations at once', async () => {
    const response = content(
      await call(PCB_MIXED_WRITE, {
        confirmWrite: true,
        expectedPcbUuid: 'pcb-1',
        expectedSchematicPageUuid: 'page-1',
      }),
    );
    expect(response.details).toMatchObject({ reason: 'conflicting_expected_document' });
    expect(editor.log.some((line) => line.startsWith('pcb.testWrite'))).toBe(false);
  });

  it('refuses an unguarded route of an expected call while focus is unconfirmed', async () => {
    await poisonFocus();
    const result = content(
      await call(PCB_MIXED_WRITE, { confirmWrite: true, expectedPcbUuid: 'pcb-2' }),
    );
    expect(editor.log).toContain('pcb.testWrite@pcb-2');
    expect(editor.log.some((line) => line.startsWith('sys.fileSave'))).toBe(false);
    expect(result.errors).toEqual([expect.stringContaining('FOCUS_RESTORE_FAILED')]);
  });
});

describe('#8 selection authorizes the resolved document domain on every entry path', () => {
  let builtin: ToolRegistry;

  beforeEach(() => {
    builtin = new ToolRegistry();
    builtin.setProfile('full');
    registerBuiltinTools(builtin, EnvSchema.parse({ NODE_ENV: 'test' }));
  });

  async function callBuiltin(name: string, input: Record<string, unknown>, scopes?: string) {
    const ctx = withScopes(editor.context(), scopes);
    return content(await handleRegisteredToolCall(builtin.get(name)!, ctx, input, undefined));
  }

  const schematicSelection = (line: string) => line.startsWith('SCH_SelectControl');

  it('refuses an expected-only schematic selection read under pcb:read', async () => {
    const response = await callBuiltin(
      'easyeda_get_selection',
      { expectedSchematicPageUuid: 'page-1' },
      'pcb:read',
    );
    expect(response.details).toMatchObject({ reason: 'not_permitted' });
    expect(editor.log.some(schematicSelection)).toBe(false);
  });

  it('refuses an implicit selection read of a focused schematic page under pcb:read', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const response = await callBuiltin('easyeda_get_selection', {}, 'pcb:read');
    expect(response.details).toMatchObject({ reason: 'not_permitted' });
    expect(JSON.stringify(response)).not.toContain('page-1');
    expect(editor.log.some(schematicSelection)).toBe(false);
  });

  it('pins an implicit selection read of a permitted focused PCB', async () => {
    const response = await callBuiltin('easyeda_get_selection', {}, 'pcb:read');
    expect(response).toMatchObject({ available: true, domain: 'pcb', primitiveIds: ['sel@pcb-1'] });
    const read = sent('api.call').find(
      (params) => params.path === 'PCB_SelectControl.getAllSelectedPrimitives_PrimitiveId',
    );
    expect(read).toMatchObject({ expectedPcbUuid: 'pcb-1' });
  });

  it('refuses an expected-only schematic selection change under pcb:write', async () => {
    const response = await callBuiltin(
      'easyeda_select',
      { action: 'clear', expectedSchematicPageUuid: 'page-1' },
      'pcb:write',
    );
    expect(response.details).toMatchObject({ reason: 'not_permitted' });
    expect(editor.log.some(schematicSelection)).toBe(false);
  });

  it('refuses or tab-pins an implicit canvas capture by the focused domain', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const refused = await callBuiltin('easyeda_canvas_capture', {}, 'pcb:read');
    expect(refused.details).toMatchObject({ reason: 'not_permitted' });
    expect(sent('canvas.capture')).toEqual([]);
    editor = new FakeEditor(standardDocuments(), 'pcb-1');
    await callBuiltin('easyeda_canvas_capture', {}, 'pcb:read');
    expect(sent('canvas.capture')[0]).toMatchObject({ tabId: editor.tabFor('pcb-1') });
  });

  it('refuses in the selection handler itself', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const ctx = withScopes(editor.context(), 'pcb:read');
    const output = await handleGetSelection(ctx, { includePrimitives: false, limit: 10 });
    expect(output.available).toBe(false);
    expect(editor.log.some(schematicSelection)).toBe(false);
  });
});

describe('#12 a restoring switch needs a restorable previous tab', () => {
  it('refuses before switching when the focused tab cannot be read', async () => {
    editor.failures.hideFocusTab = true;
    const response = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-2' }));
    expect(response.details).toMatchObject({
      reason: 'no_restorable_previous_tab',
      writeOutcome: 'not_attempted',
    });
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('treats an unobservable ERROR: tab id as unreadable', async () => {
    editor.failures.hideFocusTab = 'ERROR: getter threw';
    const response = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-2' }));
    expect(response.details).toMatchObject({ reason: 'no_restorable_previous_tab' });
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('still switches with restoreFocus:false (no restoration owed)', async () => {
    editor.failures.hideFocusTab = true;
    await call(SCH_WRITE, {
      confirmWrite: true,
      targetDocumentUuid: 'page-2',
      restoreFocus: false,
    });
    expect(editor.log).toContain('DMT_EditorControl.openDocument(page-2)');
  });

  it('refuses read_across_documents up front as well', async () => {
    editor.failures.hideFocusTab = true;
    const response = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(response.message).toContain('no_restorable_previous_tab');
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });
});

describe('#14 page-targeted inner reads are page-scoped', () => {
  beforeEach(() => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
  });

  it('pins listComponents to the focused target page', async () => {
    await call(SCH_LIST, { targetDocumentUuid: 'page-2' });
    expect(sent('schematic.listComponents')[0]).toEqual({
      limit: 5,
      scope: 'focused',
      allPages: false,
      expectedSchematicPageUuid: 'page-2',
    });
  });

  it('keeps an untargeted listComponents request unchanged', async () => {
    await call(SCH_LIST, {});
    expect(sent('schematic.listComponents')[0]).toEqual({ limit: 5 });
  });

  it.each([SCH_LIST_ALL, SCH_INSPECT, SCH_NATIVE_ALL])(
    'refuses aggregate evidence under page targeting (%s)',
    async (name) => {
      const result = content(await call(name, { targetDocumentUuid: 'page-2' }));
      expect(result.errors).toEqual([expect.stringContaining('TARGET_PAGE_AGGREGATE_READ')]);
      expect(logAfter('DMT_SelectControl.getCurrentDocumentInfo()').join()).not.toMatch(
        /listComponents|inspectComponents|SCH_PrimitiveComponent/,
      );
    },
  );

  it.each([SCH_ERC, SCH_VALIDATE])(
    'refuses a schematic-wide native ERC verdict under page targeting (%s)',
    async (name) => {
      const method = name === SCH_ERC ? 'design.erc' : 'schematic.validateNetlist';
      const pinned = content(await call(name, { expectedSchematicPageUuid: 'page-1' }));
      expect(pinned.errors).toEqual([expect.stringContaining('TARGET_PAGE_AGGREGATE_READ')]);
      const targeted = content(await call(name, { targetDocumentUuid: 'page-2' }));
      expect(targeted.errors).toEqual([expect.stringContaining('TARGET_PAGE_AGGREGATE_READ')]);
      expect(sent(method)).toEqual([]);
    },
  );

  it.each([SCH_ERC, SCH_VALIDATE])('still sends %s without a page target', async (name) => {
    const method = name === SCH_ERC ? 'design.erc' : 'schematic.validateNetlist';
    await call(name, {});
    expect(sent(method)).toHaveLength(1);
  });

  it('page-scopes the inner reads of a page-pinned call', async () => {
    await call(SCH_LIST_PINNED, { expectedSchematicPageUuid: 'page-1' });
    expect(sent('schematic.listComponents')[0]).toMatchObject({
      scope: 'focused',
      allPages: false,
      expectedSchematicPageUuid: 'page-1',
    });
    const result = content(
      await call(SCH_LIST_ALL_PINNED, { expectedSchematicPageUuid: 'page-1' }),
    );
    expect(result.errors).toEqual([expect.stringContaining('TARGET_PAGE_AGGREGATE_READ')]);
  });

  it('normalizes page selectors and refuses foreign pages', () => {
    expect(
      pageScopedParams('schematic.getSheetInfo', { scope: 'page', pageUuid: 'p2' }, 'p2'),
    ).toEqual({ scope: 'focused' });
    expect(() => pageScopedParams('schematic.getSheetInfo', { pageUuid: 'p1' }, 'p2')).toThrow(
      'TARGET_PAGE_AGGREGATE_READ',
    );
    expect(() =>
      pageScopedParams('schematic.listComponents', { scope: 'all_pages' }, 'p2'),
    ).toThrow('TARGET_PAGE_AGGREGATE_READ');
    expect(pageScopedParams('schematic.listNets', { x: 1 }, 'p2')).toEqual({ x: 1 });
  });
});

describe('#18 reports never name a previous document of an unauthorized domain', () => {
  it('hides the previously focused page from a pcb:read sweep', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const across = content(
      await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }, 'pcb:read'),
    );
    expect(across.documents.map((doc: any) => doc.ok)).toEqual([true, true]);
    expect(across.focusRestore).toMatchObject({ switched: true, restored: true });
    expect(across.focusRestore.previousDocumentUuid).toBeUndefined();
    expect(JSON.stringify(across)).not.toContain('page-1');
  });

  it('hides it from a direct targeted call and its error report', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const ok = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-2' }, 'pcb:read'));
    expect(ok.documentSwitch).toMatchObject({ switched: true, restored: true });
    expect(JSON.stringify(ok)).not.toContain('page-1');
    editor.failures.readyFails = new Set(['pcb-1']);
    const failed = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-1' }, 'pcb:read'));
    expect(failed.details.reason).toBe('ready_timeout');
    expect(JSON.stringify(failed)).not.toContain('page-1');
  });

  it('names it when the scopes may see its domain', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    const across = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(across.focusRestore.previousDocumentUuid).toBe('page-1');
  });
});
