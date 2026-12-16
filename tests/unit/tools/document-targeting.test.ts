import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { setDocumentFocusLockTimeoutMs } from '../../../src/tools/document-focus-lock.js';
import { registerDocumentTargetingTools } from '../../../src/tools/L1_document_targeting.js';
import { FakeEditor, standardDocuments } from './document-targeting-fake.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { documentDomainForTool } from '../../../src/tools/document-scope.js';

type Gate = { promise: Promise<void>; open: () => void };

function gate(): Gate {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const hooks: { beforeRead?: (focused: string) => Promise<void> } = {};

function readTool(name: string, group: string, method: string): ToolDefinition {
  return {
    name,
    title: name,
    description: `Test read tool ${name}`,
    profile: 'core',
    evidence: ['inferred'],
    risk: 'low',
    confirmWrite: false,
    group,
    version: '1.0.0',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ label: z.string().optional() }),
    outputSchema: z.object({ focused: z.string() }),
    handler: async (ctx: ToolContext) => {
      await hooks.beforeRead?.('');
      const result = await ctx.bridge.call<unknown, { focused: string }>(method, {});
      return { focused: result.focused };
    },
  };
}

const PCB_READ = 'easyeda_pcb_test_read';
const SCH_READ = 'easyeda_schematic_test_read';
const PCB_WRITE = 'easyeda_pcb_test_write';
const UNSCOPED = 'easyeda_bom_test';

function writeTool(): ToolDefinition {
  return {
    ...readTool(PCB_WRITE, 'pcb-write', 'pcb.testWrite'),
    risk: 'medium',
    confirmWrite: true,
    sideEffect: 'design-mutation',
    annotations: { readOnlyHint: false },
    inputSchema: z.object({ confirmWrite: z.literal(true) }),
  };
}

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registry.register(readTool(PCB_READ, 'board', 'pcb.testRead'));
  registry.register(readTool(SCH_READ, 'schematic', 'schematic.testRead'));
  registry.register(readTool(UNSCOPED, 'bom', 'bom.generate'));
  registry.register(writeTool());
  registerDocumentTargetingTools(registry);
  return registry;
}

let registry: ToolRegistry;
let editor: FakeEditor;

async function call(name: string, input: Record<string, unknown>, ed = editor) {
  return handleRegisteredToolCall(registry.get(name)!, ed.context(), input, undefined);
}

function content(response: Awaited<ReturnType<typeof call>>) {
  return response.structuredContent as Record<string, any>;
}

beforeEach(() => {
  registry = buildRegistry();
  editor = new FakeEditor(standardDocuments(), 'page-1');
  hooks.beforeRead = undefined;
});

afterEach(() => {
  setDocumentFocusLockTimeoutMs(60_000);
});

describe('registry document targeting', () => {
  it('adds targetDocumentUuid only to document-scoped tools', () => {
    const shape = (name: string) => (registry.get(name)!.inputSchema as z.ZodObject).shape;
    expect(shape(PCB_READ)).toHaveProperty('targetDocumentUuid');
    expect(shape(PCB_WRITE)).toHaveProperty('targetDocumentUuid');
    expect(shape(PCB_WRITE)).toHaveProperty('expectedPcbUuid');
    expect(shape(UNSCOPED)).not.toHaveProperty('targetDocumentUuid');
    expect(shape('easyeda_read_across_documents')).not.toHaveProperty('targetDocumentUuid');
  });

  it('does not switch when the target is already focused', async () => {
    editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const result = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-1' }));
    expect(result.focused).toBe('pcb-1');
    expect(result.targetDocument).toMatchObject({ uuid: 'pcb-1', documentType: 'pcb' });
    expect(result.documentSwitch).toMatchObject({
      switched: false,
      focusConfirmed: true,
      restored: false,
      previousDocumentUuid: 'pcb-1',
    });
    expect(editor.log.some((line) => line.startsWith('DMT_EditorControl'))).toBe(false);
  });

  it('switches to the target, runs guarded, and restores the previous tab', async () => {
    const result = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-2' }));
    expect(result.focused).toBe('pcb-2');
    expect(result.targetDocument).toMatchObject({ uuid: 'pcb-2', name: 'Daughter PCB' });
    expect(result.documentSwitch).toEqual({
      switched: true,
      targetDocumentUuid: 'pcb-2',
      targetDocumentType: 'pcb',
      targetName: 'Daughter PCB',
      previousDocumentUuid: 'page-1',
      focusConfirmed: true,
      focusHeldAfterRun: true,
      restored: true,
    });
    expect(editor.focusedUuid).toBe('page-1');
    expect(editor.log).toContain('pcb.testRead@pcb-2');
    const guarded = editor.call.mock.calls.find(([method]) => method === 'pcb.testRead');
    expect(guarded?.[1]).toMatchObject({ expectedPcbUuid: 'pcb-2' });
  });

  it('keeps focus on the target when a write-authorized call sets restoreFocus false', async () => {
    // Read-only tools refuse restoreFocus:false (document-scope-locking.test.ts).
    const result = content(
      await call(PCB_WRITE, {
        confirmWrite: true,
        targetDocumentUuid: 'pcb-2',
        restoreFocus: false,
      }),
    );
    expect(result.focused).toBe('pcb-2');
    expect(result.documentSwitch).toMatchObject({ switched: true, restored: false });
    expect(editor.focusedUuid).toBe('pcb-2');
  });

  const failures: Array<[string, (ed: FakeEditor) => void, string]> = [
    ['open failure', (ed) => (ed.failures.openFails = new Set(['pcb-2'])), 'open_failed'],
    [
      'activate failure',
      (ed) => (ed.failures.activateFailsForDocument = new Set(['pcb-2'])),
      'activate_failed',
    ],
    ['ready timeout', (ed) => (ed.failures.readyFails = new Set(['pcb-2'])), 'ready_timeout'],
    [
      'focus not confirmed',
      (ed) => (ed.failures.focusStuck = new Set(['pcb-2'])),
      'focus_not_confirmed',
    ],
  ];

  it.each(failures)('refuses on %s without running the tool', async (_label, arm, reason) => {
    arm(editor);
    const response = await call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    expect(response.isError).toBe(true);
    const error = content(response);
    expect(error.errorCode).toBe('ERR_TARGET_DOCUMENT_SWITCH_FAILED');
    expect(error.details).toMatchObject({
      reason,
      writeOutcome: 'not_attempted',
      documentSwitch: { switched: true, focusConfirmed: false, restored: true },
    });
    expect(editor.log.some((line) => line.startsWith('pcb.testRead'))).toBe(false);
    expect(editor.focusedUuid).toBe('page-1');
  });

  it('refuses a schematic page for a PCB tool before switching', async () => {
    const error = content(await call(PCB_READ, { targetDocumentUuid: 'page-2' }));
    expect(error.details).toMatchObject({
      reason: 'domain_mismatch',
      writeOutcome: 'not_attempted',
    });
    expect(error.details.documentSwitch).toMatchObject({ switched: false });
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('refuses a PCB of another project', async () => {
    const error = content(await call(PCB_READ, { targetDocumentUuid: 'pcb-x' }));
    expect(error.details).toMatchObject({ reason: 'project_mismatch' });
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('refuses an unknown document', async () => {
    const error = content(await call(SCH_READ, { targetDocumentUuid: 'nope' }));
    expect(error.details).toMatchObject({ reason: 'not_found' });
  });

  it('reports a restore failure without changing the tool outcome', async () => {
    editor.failures.activateFailsForDocument = new Set(['page-1']);
    const response = await call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    expect(response.isError).toBeUndefined();
    const result = content(response);
    expect(result.focused).toBe('pcb-2');
    expect(result.documentSwitch).toMatchObject({
      switched: true,
      restored: false,
      restoreError: expect.stringContaining('activateDocument'),
    });
  });

  it('refuses an expected UUID that conflicts with the target before any bridge call', async () => {
    const response = await call(PCB_WRITE, {
      confirmWrite: true,
      targetDocumentUuid: 'pcb-2',
      expectedPcbUuid: 'pcb-1',
    });
    expect(content(response).details).toMatchObject({
      reason: 'conflicting_expected_document',
      writeOutcome: 'not_attempted',
    });
    expect(editor.call).not.toHaveBeenCalled();
  });

  it('runs a targeted write guarded on the target and restores focus', async () => {
    const result = content(
      await call(PCB_WRITE, { confirmWrite: true, targetDocumentUuid: 'pcb-1' }),
    );
    expect(result.focused).toBe('pcb-1');
    expect(result.targetDocument).toMatchObject({ uuid: 'pcb-1' });
    expect(editor.focusedUuid).toBe('page-1');
  });

  it('serializes concurrent targeted calls', async () => {
    let active = 0;
    let maxActive = 0;
    hooks.beforeRead = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    };
    const [a, b] = await Promise.all([
      call(PCB_READ, { targetDocumentUuid: 'pcb-1' }),
      call(PCB_READ, { targetDocumentUuid: 'pcb-2' }),
    ]);
    expect(maxActive).toBe(1);
    expect(content(a).focused).toBe('pcb-1');
    expect(content(b).focused).toBe('pcb-2');
    expect(editor.focusedUuid).toBe('page-1');
  });

  it('makes an untargeted write wait until a switch has been restored', async () => {
    editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const hold = gate();
    const entered = gate();
    hooks.beforeRead = async () => {
      hooks.beforeRead = undefined;
      entered.open();
      await hold.promise;
    };
    const targeted = call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    await entered.promise;
    const untargeted = call(PCB_WRITE, { confirmWrite: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(editor.log.some((line) => line.startsWith('pcb.testWrite'))).toBe(false);
    hold.open();
    await targeted;
    const write = content(await untargeted);
    expect(write.focused).toBe('pcb-1');
    expect(editor.log).toContain('pcb.testWrite@pcb-1');
  });

  it('refuses with a busy code when the focus lock is not acquired in time', async () => {
    setDocumentFocusLockTimeoutMs(30);
    const hold = gate();
    const entered = gate();
    hooks.beforeRead = async () => {
      hooks.beforeRead = undefined;
      entered.open();
      await hold.promise;
    };
    const targeted = call(PCB_READ, { targetDocumentUuid: 'pcb-2' });
    await entered.promise;
    const busy = await call(PCB_READ, {});
    expect(content(busy)).toMatchObject({
      errorCode: 'ERR_DOCUMENT_FOCUS_BUSY',
      details: { writeOutcome: 'not_attempted', lockMode: 'shared' },
    });
    hold.open();
    await targeted;
  });

  it('lets untargeted document reads share the lock', async () => {
    const hold = gate();
    let entered = 0;
    hooks.beforeRead = async () => {
      entered += 1;
      await hold.promise;
    };
    const first = call(PCB_READ, {});
    const second = call(SCH_READ, {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(entered).toBe(2);
    hold.open();
    await Promise.all([first, second]);
  });
});

describe('easyeda_read_across_documents', () => {
  const ACROSS = 'easyeda_read_across_documents';

  it('expands all_pcbs to the open project and restores focus once', async () => {
    const result = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(result.status).toBe('completed');
    expect(result.totalDocuments).toBe(2);
    expect(result.truncated).toBe(false);
    expect(
      result.documents.map((doc: any) => [doc.documentUuid, doc.ok, doc.result?.focused]),
    ).toEqual([
      ['pcb-1', true, 'pcb-1'],
      ['pcb-2', true, 'pcb-2'],
    ]);
    expect(result.documents[0]).toMatchObject({ name: 'Main PCB', documentType: 'pcb' });
    expect(result.focusRestore).toEqual({
      switched: true,
      previousDocumentUuid: 'page-1',
      restored: true,
    });
    expect(editor.focusedUuid).toBe('page-1');
    const pageTab = editor.tabFor('page-1');
    expect(editor.count(`DMT_EditorControl.activateDocument(${pageTab})`)).toBe(1);
  });

  it('expands all_schematic_pages', async () => {
    const result = content(
      await call(ACROSS, { toolName: SCH_READ, scope: 'all_schematic_pages' }),
    );
    expect(result.documents.map((doc: any) => doc.result?.focused)).toEqual(['page-1', 'page-2']);
  });

  it('refuses write tools, itself, unscoped tools and a mismatched scope', async () => {
    for (const toolName of [PCB_WRITE, ACROSS, UNSCOPED, 'easyeda_missing_tool']) {
      const response = await call(ACROSS, { toolName, scope: 'all_pcbs' });
      expect(response.isError).toBe(true);
      expect(content(response).message).toContain('READ_ACROSS_REFUSED');
    }
    const mismatch = await call(ACROSS, { toolName: PCB_READ, scope: 'all_schematic_pages' });
    expect(content(mismatch).message).toContain('READ_ACROSS_REFUSED');
    expect(editor.log.some((line) => line.includes('openDocument'))).toBe(false);
  });

  it('isolates a per-document tool failure and keeps going', async () => {
    editor.failures.readThrowsOn = new Set(['pcb-1']);
    const result = content(
      await call(ACROSS, { toolName: PCB_READ, documents: ['pcb-1', 'nope', 'page-2', 'pcb-2'] }),
    );
    expect(result.status).toBe('completed');
    expect(result.documents.map((doc: any) => [doc.documentUuid, doc.ok, doc.error?.code])).toEqual(
      [
        ['pcb-1', false, 'TOOL_EXECUTION'],
        ['nope', false, 'not_found'],
        ['page-2', false, 'domain_mismatch'],
        ['pcb-2', true, undefined],
      ],
    );
    expect(editor.focusedUuid).toBe('page-1');
  });

  it('stops after a switching failure and still restores focus', async () => {
    editor.failures.readyFails = new Set(['pcb-1']);
    const result = content(await call(ACROSS, { toolName: PCB_READ, scope: 'all_pcbs' }));
    expect(result.status).toBe('stopped');
    expect(result.documents.map((doc: any) => doc.error?.code)).toEqual([
      'ready_timeout',
      'skipped',
    ]);
    expect(result.focusRestore).toMatchObject({ switched: true, restored: true });
    expect(editor.focusedUuid).toBe('page-1');
  });
});

describe('document-scope classification (built-in tools)', () => {
  const builtin = new ToolRegistry();
  registerBuiltinTools(builtin, EnvSchema.parse({ NODE_ENV: 'test' }));
  const byDomain = (domain: string) =>
    builtin
      .getAllTools()
      .filter((tool) => documentDomainForTool(tool) === domain)
      .map((tool) => tool.name)
      .sort();

  it('classifies an explicit, reviewed set of tools', () => {
    expect(byDomain('either')).toEqual([
      'easyeda_canvas_capture',
      'easyeda_canvas_capture_region',
      'easyeda_canvas_locate',
      'easyeda_export_design_file',
      'easyeda_export_netlist',
      'easyeda_export_pdf',
      'easyeda_get_selection',
      'easyeda_select',
    ]);
    expect(byDomain('pcb')).toHaveLength(70);
    expect(byDomain('schematic')).toHaveLength(51);
    expect(byDomain('pcb')).toEqual(
      expect.arrayContaining([
        'easyeda_board_layers',
        'easyeda_drc_run',
        'easyeda_export_gerbers',
        'easyeda_pcb_add_track',
        'easyeda_pcb_import_from_schematic',
        'easyeda_pcb_tracks',
      ]),
    );
    expect(byDomain('schematic')).toEqual(
      expect.arrayContaining([
        'easyeda_erc_run',
        'easyeda_schematic_nets',
        'easyeda_schematic_place_component',
        'easyeda_workflow_led_blinker',
      ]),
    );
  });

  it('excludes library, project, system, raw API and file-only tools', () => {
    for (const name of [
      'easyeda_schematic_search_device',
      'easyeda_schematic_device_subparts',
      'easyeda_project_save',
      'easyeda_pcb_preview_dxf_outline',
      'easyeda_library_footprint_add_primitives',
      'easyeda_library_editor_state',
      'easyeda_export_source_file',
      'easyeda_api_call',
      'easyeda_bom_generate',
      'easyeda_document_activate',
      'easyeda_read_across_documents',
    ]) {
      const tool = builtin.get(name);
      expect(tool, name).toBeDefined();
      expect(documentDomainForTool(tool!), name).toBeUndefined();
      expect((tool!.inputSchema as z.ZodObject).shape, name).not.toHaveProperty(
        'targetDocumentUuid',
      );
    }
  });

  it('extends every document-scoped tool with the targeting controls and report', () => {
    for (const tool of builtin.getAllTools()) {
      if (documentDomainForTool(tool) === undefined) continue;
      expect((tool.inputSchema as z.ZodObject).shape, tool.name).toHaveProperty(
        'targetDocumentUuid',
      );
      expect((tool.inputSchema as z.ZodObject).shape, tool.name).toHaveProperty('restoreFocus');
      expect((tool.outputSchema as z.ZodObject).shape, tool.name).toHaveProperty('documentSwitch');
    }
  });
});
