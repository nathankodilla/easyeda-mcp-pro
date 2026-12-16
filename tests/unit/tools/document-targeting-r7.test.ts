import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { resetDocumentFocusStates } from '../../../src/tools/document-focus-lock.js';
import { registerDocumentTargetingTools } from '../../../src/tools/L1_document_targeting.js';
import { withSchematicReadScope } from '../../../src/tools/schematic-read-scope.js';
import {
  FOCUS_DEPENDENT_ROUTES,
  guardSupportsRoute,
} from '../../../src/tools/document-targeting.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { FakeEditor, standardDocuments } from './document-targeting-fake.js';

/** Codex review 7 findings #3, #8, #9, #10, #16 and #17 (multi-document targeting). */

type Gate = { promise: Promise<void>; open: () => void };

function gate(): Gate {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const hooks: { beforeRun?: () => Promise<void> } = {};
const seen: Array<Record<string, unknown>> = [];

function testTool(
  name: string,
  group: string,
  method: string,
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    title: name,
    description: `Test tool ${name}`,
    profile: 'core',
    evidence: ['inferred'],
    risk: 'low',
    confirmWrite: false,
    group,
    version: '1.0.0',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ label: z.string().optional() }),
    outputSchema: z.object({ focused: z.string().optional(), writeOutcome: z.string().optional() }),
    handler: async (ctx: ToolContext, input: unknown) => {
      seen.push(input as Record<string, unknown>);
      await hooks.beforeRun?.();
      const result = await ctx.bridge.call<unknown, { focused: string }>(method, {});
      return { focused: result.focused };
    },
    ...overrides,
  };
}

const PCB_READ = 'easyeda_pcb_test_read';
const PCB_WRITE = 'easyeda_pcb_test_write';
const PCB_UNKNOWN = 'easyeda_pcb_test_unknown';
const SCH_SCOPED = 'easyeda_schematic_test_scoped';
const SELECTION = 'easyeda_get_selection';
const GERBERS = 'easyeda_export_gerbers';
const EXPORT_3D = 'easyeda_export_3d';
const ACROSS = 'easyeda_read_across_documents';

const writeOverrides: Partial<ToolDefinition> = {
  risk: 'medium',
  confirmWrite: true,
  sideEffect: 'design-mutation',
  annotations: { readOnlyHint: false },
  inputSchema: z.object({ confirmWrite: z.literal(true) }),
};

const artifactOverrides: Partial<ToolDefinition> = {
  risk: 'medium',
  sideEffect: 'artifact-write',
  annotations: { readOnlyHint: false },
};

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registry.register(testTool(PCB_READ, 'board', 'pcb.testRead'));
  registry.register(testTool(PCB_WRITE, 'pcb-write', 'pcb.testWrite', writeOverrides));
  registry.register(
    testTool(PCB_UNKNOWN, 'pcb-write', 'pcb.testWrite', {
      ...writeOverrides,
      handler: async (ctx: ToolContext) => {
        await ctx.bridge.call('pcb.testWrite', {});
        return { writeOutcome: 'unknown' };
      },
    }),
  );
  registry.register(
    testTool(SCH_SCOPED, 'schematic', 'schematic.testRead', {
      inputSchema: withSchematicReadScope(z.object({ label: z.string().optional() }).strict()),
    }),
  );
  registry.register(testTool(SELECTION, 'visual', 'pcb.testRead'));
  registry.register(testTool(GERBERS, 'export', 'board.exportGerbers', artifactOverrides));
  registry.register(testTool(EXPORT_3D, 'export', 'board.unguardedExport', artifactOverrides));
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

beforeEach(() => {
  registry = buildRegistry();
  editor = new FakeEditor(standardDocuments(), 'pcb-1');
  hooks.beforeRun = undefined;
  seen.length = 0;
});

afterEach(() => {
  resetDocumentFocusStates();
});

/** Hold a targeted read on pcb-2 inside its run until released. */
function holdTargeted(): { started: Promise<void>; release: () => void } {
  const hold = gate();
  const entered = gate();
  hooks.beforeRun = async () => {
    hooks.beforeRun = undefined;
    entered.open();
    await hold.promise;
  };
  return { started: entered.promise, release: hold.open };
}

describe('#3 failed restoration invalidates implicit-target calls', () => {
  it('refuses a queued untargeted write after a restore that cannot be confirmed', async () => {
    editor.failures.activateFailsForDocument = new Set(['pcb-1']);
    const held = holdTargeted();
    const targeted = call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    await held.started;
    const queued = call(PCB_WRITE, { confirmWrite: true });
    held.release();
    expect(content(await targeted).documentSwitch).toMatchObject({ restored: false });
    const write = content(await queued);
    expect(write.errorCode).toBe('ERR_DOCUMENT_FOCUS_BUSY');
    expect(write.message).toContain('FOCUS_RESTORE_FAILED');
    expect(write.details.writeOutcome).toBe('not_attempted');
    expect(editor.focusedUuid).toBe('pcb-2');
    expect(editor.log.some((line) => line.startsWith('pcb.testWrite'))).toBe(false);
  });

  it('keeps refusing implicit calls until an explicit target confirms focus', async () => {
    editor.failures.activateFailsForDocument = new Set(['pcb-1']);
    await call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    expect(content(await call(PCB_READ, {})).message).toContain('FOCUS_RESTORE_FAILED');
    const explicit = content(
      await call(PCB_WRITE, { confirmWrite: true, expectedPcbUuid: 'pcb-2' }),
    );
    expect(explicit.focused).toBe('pcb-2');
    expect(content(await call(PCB_READ, {})).focused).toBe('pcb-2');
  });

  it('clears after a targeted call confirms focus', async () => {
    editor.failures.activateFailsForDocument = new Set(['pcb-1']);
    await call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    expect(content(await call(PCB_READ, { targetDocumentUuid: 'pcb-2' })).focused).toBe('pcb-2');
    expect(content(await call(PCB_READ, {})).focused).toBe('pcb-2');
  });

  it('refuses a waiter queued under the old focus even after focus was re-confirmed', async () => {
    editor.failures.activateFailsForDocument = new Set(['pcb-1']);
    const held = holdTargeted();
    const failing = call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    await held.started;
    const confirming = call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    const queued = call(PCB_READ, {});
    held.release();
    await failing;
    expect(content(await confirming).focused).toBe('pcb-2');
    expect(content(await queued).message).toContain('FOCUS_RESTORE_FAILED');
  });

  it('applies the same rule to read_across_documents restoration', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    editor.failures.activateFailsForDocument = new Set(['page-1']);
    const across = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(across.focusRestore).toMatchObject({ switched: true, restored: false });
    expect(content(await call(PCB_READ, {})).message).toContain('FOCUS_RESTORE_FAILED');
  });
});

describe('#10 typed timeouts stop native activity', () => {
  it('suppresses focus re-check and restoration after a handler timeout', async () => {
    editor.failures.timeouts = new Set(['pcb.testWrite']);
    const response = content(
      await call(PCB_WRITE, { confirmWrite: true, targetDocumentUuid: 'pcb-2' }),
    );
    expect(logAfter('pcb.testWrite@pcb-2')).toEqual([]);
    expect(response.details.documentSwitch).toMatchObject({
      switched: true,
      timedOut: true,
      restoreSuppressed: true,
      restored: false,
    });
    expect(content(await call(PCB_READ, {})).message).toContain('FOCUS_RESTORE_FAILED');
  });

  it('treats a structured unknown-outcome result like a timeout', async () => {
    const result = content(
      await call(PCB_UNKNOWN, { confirmWrite: true, targetDocumentUuid: 'pcb-2' }),
    );
    expect(result.writeOutcome).toBe('unknown');
    expect(result.documentSwitch).toMatchObject({ timedOut: true, restoreSuppressed: true });
    expect(result.documentSwitch.focusHeldAfterRun).toBeUndefined();
    expect(logAfter('pcb.testWrite@pcb-2')).toEqual([]);
  });

  it('refuses a timed-out PCB lookup without falling back to the page list', async () => {
    editor.failures.timeouts = new Set(['DMT_Pcb.getPcbInfo']);
    const response = content(await call(SCH_SCOPED, { targetDocumentUuid: 'page-2' }));
    expect(response.details).toMatchObject({ reason: 'validation_unavailable' });
    expect(logAfter('DMT_Pcb.getPcbInfo(page-2)')).toEqual([]);
  });

  it('stops read_across_documents and suppresses its restore after a timeout', async () => {
    editor = new FakeEditor(standardDocuments(), 'page-1');
    editor.failures.timeouts = new Set(['pcb.testRead']);
    const across = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(across.status).toBe('stopped');
    expect(across.documents.map((doc: any) => doc.error?.code)).toEqual([
      'TOOL_EXECUTION',
      'skipped',
    ]);
    expect(across.focusRestore).toMatchObject({ restored: false, restoreSuppressed: true });
    expect(logAfter('pcb.testRead@pcb-1')).toEqual([]);
  });
});

describe('#9 targeted selectors follow the target', () => {
  it('normalizes a schematic read scope to the focused target page', async () => {
    const result = content(await call(SCH_SCOPED, { targetDocumentUuid: 'page-2' }));
    expect(result.focused).toBe('page-2');
    expect(seen.at(-1)).toEqual({ scope: 'focused', expectedSchematicPageUuid: undefined });
  });

  it('refuses aggregate scopes and foreign page ids before switching', async () => {
    for (const input of [{ scope: 'all_pages' }, { pageUuid: 'page-1', scope: 'page' }]) {
      const response = content(await call(SCH_SCOPED, { ...input, targetDocumentUuid: 'page-2' }));
      expect(response.details).toMatchObject({
        reason: 'conflicting_selector',
        writeOutcome: 'not_attempted',
      });
    }
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('normalizes the inner scope inside read_across_documents', async () => {
    const across = content(
      await call(ACROSS, { toolName: SCH_SCOPED, scope: 'all_schematic_pages' }),
    );
    expect(across.documents.map((doc: any) => doc.result?.focused)).toEqual(['page-1', 'page-2']);
    expect(seen.map((input) => input.scope)).toEqual(['focused', 'focused']);
  });
});

describe('#8 guarded routes and artifact evidence', () => {
  it('forwards expectations to every focus-dependent route of the matching kind', () => {
    expect(guardSupportsRoute('board.exportGerbers', 'pcb')).toBe(true);
    expect(guardSupportsRoute('export.pickPlace', 'pcb')).toBe(true);
    expect(guardSupportsRoute('board.getDimensions', 'schematic')).toBe(false);
    expect(guardSupportsRoute('export.pdf', 'schematic', { what: 'schematic' })).toBe(true);
    expect(guardSupportsRoute('export.pdf', 'pcb', { what: 'schematic' })).toBe(false);
    expect(guardSupportsRoute('export.netlist', 'schematic')).toBe(true);
    expect(guardSupportsRoute('sys.fileSave', 'pcb')).toBe(false);
  });

  it('mirrors the extension guard route table', () => {
    const source = readFileSync('easyeda-bridge-extension/src/document-target-guard.ts', 'utf8');
    const table = /FOCUS_DEPENDENT_ROUTES[^=]*=\s*\{([\s\S]*?)\n\};/.exec(source)?.[1];
    const keys = (text: string) => [...text.matchAll(/'([a-z]+\.[A-Za-z0-9]+)'/g)].map((m) => m[1]);
    const ours = Object.keys(FOCUS_DEPENDENT_ROUTES);
    if (table !== undefined) {
      expect([...new Set(keys(table))].sort()).toEqual([...ours].sort());
    } else {
      // Pre-table guard: its explicit non-prefixed routes must all be forwarded.
      const legacy = /assertTargetSupportsMethod[\s\S]*?\[([^\]]*)\]\.includes/.exec(source)?.[1];
      expect(legacy).toBeDefined();
      for (const route of keys(legacy!)) expect(ours).toContain(route);
    }
  });

  it('guards a targeted Gerber export and returns its evidence', async () => {
    const result = content(await call(GERBERS, { targetDocumentUuid: 'pcb-2' }));
    expect(result.targetDocument).toMatchObject({ uuid: 'pcb-2', documentType: 'pcb' });
    const sent = editor.call.mock.calls.find(([method]) => method === 'board.exportGerbers');
    expect(sent?.[1]).toMatchObject({ expectedPcbUuid: 'pcb-2' });
  });

  it('refuses a guarded focus-dependent route that returns no evidence', async () => {
    editor.failures.dropEvidence = new Set(['board.exportGerbers']);
    const response = content(await call(GERBERS, { targetDocumentUuid: 'pcb-2' }));
    expect(response.message).toContain('TARGET_DOCUMENT_EVIDENCE_MISMATCH');
  });

  it('refuses a targeted artifact write through an unguarded route before sending it', async () => {
    const response = content(await call(EXPORT_3D, { targetDocumentUuid: 'pcb-2' }));
    expect(response.details).toMatchObject({
      reason: 'artifact_guard_unavailable',
      writeOutcome: 'not_attempted',
    });
    expect(editor.log.some((line) => line.startsWith('board.unguardedExport'))).toBe(false);
    expect(editor.focusedUuid).toBe('pcb-1');
  });
});

describe('#16 across-document authorization follows the document domain', () => {
  it('never lists or reads schematic pages on a pcb:read-only server', async () => {
    const refused = content(
      await call(ACROSS, { toolName: SELECTION, scope: 'all_schematic_pages' }, 'pcb:read'),
    );
    expect(refused.message).toContain('READ_ACROSS_REFUSED');
    const across = content(
      await call(ACROSS, { toolName: SELECTION, documents: ['page-1', 'pcb-2'] }, 'pcb:read'),
    );
    expect(across.documents[0]).toEqual({
      documentUuid: 'page-1',
      documentType: 'unknown',
      ok: false,
      error: expect.objectContaining({ code: 'not_found' }),
    });
    expect(JSON.stringify(across)).not.toContain('Sheet 1');
    expect(across.documents[1]).toMatchObject({ documentUuid: 'pcb-2', ok: true });
    expect(editor.log.some((line) => line.includes('getAllSchematicPagesInfo'))).toBe(false);
  });

  it('refuses a direct targeted call on a document domain the scopes do not grant', async () => {
    const response = content(await call(SELECTION, { targetDocumentUuid: 'page-2' }, 'pcb:read'));
    expect(response.details).toMatchObject({ reason: 'not_permitted' });
    expect(JSON.stringify(response)).not.toContain('Sheet 2');
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });
});

describe('built-in tools under targeting (#9, #17)', () => {
  let builtin: ToolRegistry;

  beforeEach(() => {
    builtin = new ToolRegistry();
    builtin.setProfile('full');
    registerBuiltinTools(builtin, EnvSchema.parse({ NODE_ENV: 'test' }));
  });

  async function callBuiltin(name: string, input: Record<string, unknown>) {
    return handleRegisteredToolCall(builtin.get(name)!, editor.context(), input, undefined);
  }

  it.each([
    [
      'easyeda_pcb_add_region',
      {
        layer: 1,
        polygon: ['R', 0, 0, 100, 100, 0, 0],
        ruleType: ['NO_WIRES'],
        confirmWrite: true,
      },
    ],
    ['easyeda_pcb_modify_component', { primitiveId: 'c1', xMil: 10 }],
    ['easyeda_pcb_place_batch', { placements: [{ primitiveId: 'c1', x: 1, y: 2 }] }],
  ])('%s accepts a targeted call (strict schema, no injected pin)', async (name, input) => {
    const response = await callBuiltin(name, { ...input, targetDocumentUuid: 'pcb-2' });
    expect(JSON.stringify(response)).not.toMatch(/unrecognized_keys|Unrecognized key/);
    const text = JSON.stringify(content(response));
    expect(text).not.toContain('TARGET_DOCUMENT_SWITCH_FAILED');
    expect(editor.log).toContain('DMT_EditorControl.openDocument(pcb-2)');
  });

  it('binds easyeda_canvas_capture to the target tab and refuses a foreign tab', async () => {
    const foreign = await callBuiltin('easyeda_canvas_capture', {
      targetDocumentUuid: 'pcb-2',
      tabId: editor.tabFor('pcb-1'),
    });
    expect(content(foreign).details).toMatchObject({ reason: 'conflicting_selector' });
    expect(editor.log.some((line) => line.startsWith('canvas.capture'))).toBe(false);
    await callBuiltin('easyeda_canvas_capture', { targetDocumentUuid: 'pcb-2' });
    const sent = editor.call.mock.calls.find(([method]) => method === 'canvas.capture');
    expect(sent?.[1]).toMatchObject({ tabId: editor.tabFor('pcb-2') });
  });

  it('refuses easyeda_schematic_sheet_info all_pages under targeting', async () => {
    const response = await callBuiltin('easyeda_schematic_sheet_info', {
      targetDocumentUuid: 'page-2',
      scope: 'all_pages',
    });
    expect(content(response).details).toMatchObject({ reason: 'conflicting_selector' });
  });
});
