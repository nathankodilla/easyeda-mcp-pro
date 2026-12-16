import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { registerDocumentTargetingTools } from '../../../src/tools/L1_document_targeting.js';
import { EnvSchema } from '../../../src/config/env.js';
import {
  documentDomainForTool,
  focusLockModeFor,
  isFocusChangingNativePath,
} from '../../../src/tools/document-scope.js';
import {
  setDocumentFocusLockTimeoutMs,
  withDocumentFocusLock,
} from '../../../src/tools/document-focus-lock.js';
import { RemoteGateway } from '../../../src/remote/gateway.js';
import { REMOTE_RELAY_PROTOCOL_VERSION } from '../../../src/remote/protocol.js';
import { FakeEditor, standardDocuments } from './document-targeting-fake.js';

// Review R7 #5, #6, #7, #15: focus-lock participation, relay session binding, relay document
// identity and persistent focus changes.

afterEach(() => {
  setDocumentFocusLockTimeoutMs(60_000);
});

function stubTool(name: string, group: string, overrides: Partial<ToolDefinition> = {}) {
  return {
    name,
    title: name,
    description: `Stub ${name}`,
    profile: 'core',
    evidence: ['inferred'],
    risk: 'low',
    confirmWrite: false,
    group,
    version: '1.0.0',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ path: z.string().optional(), confirmWrite: z.boolean().optional() }),
    outputSchema: z.object({ focused: z.string() }),
    handler: async (ctx: ToolContext) => {
      const result = await ctx.bridge.call<unknown, { focused: string }>('pcb.testRead', {});
      return { focused: result.focused };
    },
    ...overrides,
  } as ToolDefinition;
}

/** Hold the lock of `scope` in `mode` until the returned release is called. */
async function holdLock(scope: string, mode: 'shared' | 'exclusive') {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired = () => {};
  const held = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const done = withDocumentFocusLock(scope, mode, async () => {
    acquired();
    await released;
  });
  await held;
  return async () => {
    release();
    await done;
  };
}

describe('focus-lock participation (R7 #5)', () => {
  const builtin = new ToolRegistry();
  registerBuiltinTools(
    builtin,
    EnvSchema.parse({
      NODE_ENV: 'test',
      BRIDGE_RAW_EXEC_ENABLED: 'true',
      MCP_RAW_EXEC_EXPERIMENTAL: 'true',
    }),
  );
  const mode = (name: string, input?: unknown) =>
    focusLockModeFor(builtin.get(name)!, false, input);

  it('locks the focused-document save without making it targetable', () => {
    const save = builtin.get('easyeda_project_save')!;
    expect(documentDomainForTool(save)).toBeUndefined();
    expect(mode('easyeda_project_save')).toBe('shared');
  });

  it.each([
    ['easyeda_export_gerbers', 'pcb'],
    ['easyeda_export_pick_place', 'pcb'],
    ['easyeda_export_3d', 'pcb'],
    ['easyeda_export_odb', 'pcb'],
    ['easyeda_export_pdf', 'either'],
    ['easyeda_export_netlist', 'either'],
    ['easyeda_export_design_file', 'either'],
  ])('classifies the focused-document export %s as %s and locks it', (name, domain) => {
    const tool = builtin.get(name)!;
    expect(documentDomainForTool(tool)).toBe(domain);
    expect(mode(name)).toBe('shared');
    expect(focusLockModeFor(tool, true)).toBe('exclusive');
  });

  it('classifies the raw API tools', () => {
    expect(mode('easyeda_api_read')).toBe('shared');
    expect(mode('easyeda_component_probe')).toBe('shared');
    expect(mode('easyeda_live_write_regression')).toBe('shared');
    expect(mode('easyeda_execute')).toBe('exclusive');
    expect(mode('easyeda_api_call', { path: 'PCB_PrimitiveVia.getAll' })).toBe('shared');
    expect(mode('easyeda_api_call', { path: 'pcb_PrimitiveVia.create' })).toBe('shared');
    expect(mode('easyeda_api_call', { path: 'DMT_EditorControl.openDocument' })).toBe('exclusive');
    expect(mode('easyeda_api_call', { path: 'dmt_EditorControl.activateDocument' })).toBe(
      'exclusive',
    );
    expect(mode('easyeda_api_call', {})).toBe('exclusive');
    expect(mode('easyeda_get_server_config')).toBeUndefined();
  });

  it.each([
    'DMT_EditorControl.openDocument',
    'DMT_EditorControl.activateDocument',
    'DMT_EditorControl.closeDocument',
    'dmt_EditorControl.closeDocument',
    'DMT_Project.openProject',
    'DMT_Pcb.deletePcb',
    'DMT_Workspace.toggleToWorkspace',
    'LIB_Cbb.openSymbolInEditor',
    'lib_PanelLibrary.openInEditor',
  ])('treats %s as focus-changing', (path) => {
    expect(isFocusChangingNativePath(path)).toBe(true);
  });

  it.each([
    'DMT_SelectControl.getCurrentDocumentInfo',
    'DMT_EditorControl.waitForDocumentReady',
    'PCB_PrimitiveLine.delete',
    'SCH_PrimitiveWire.getAll',
  ])('treats %s as focus-preserving', (path) => {
    expect(isFocusChangingNativePath(path)).toBe(false);
  });

  it('makes an untargeted project save and raw API read wait for a targeted switch', async () => {
    const registry = new ToolRegistry();
    registry.setProfile('full');
    registry.register(stubTool('easyeda_project_save', 'schematic'));
    registry.register(stubTool('easyeda_api_call', 'diagnostics'));
    const call = vi.fn(async () => ({ focused: 'x' }));
    const ctx = {
      profile: 'full',
      bridge: { connected: true, call },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    } as unknown as ToolContext;
    const release = await holdLock('local', 'exclusive');
    setDocumentFocusLockTimeoutMs(30);
    for (const [name, input] of [
      ['easyeda_project_save', {}],
      ['easyeda_api_call', { path: 'PCB_PrimitiveVia.getAll' }],
    ] as const) {
      const response = await handleRegisteredToolCall(registry.get(name)!, ctx, input, undefined);
      expect(response.structuredContent, name).toMatchObject({
        errorCode: 'ERR_DOCUMENT_FOCUS_BUSY',
        details: { writeOutcome: 'not_attempted', lockMode: 'shared' },
      });
    }
    await release();
    expect(call).not.toHaveBeenCalled();
  });

  it('gives a focus-changing raw native call exclusive access', async () => {
    const registry = new ToolRegistry();
    registry.setProfile('full');
    registry.register(stubTool('easyeda_api_call', 'diagnostics'));
    const call = vi.fn(async () => ({ focused: 'x' }));
    const ctx = {
      profile: 'full',
      bridge: { connected: true, call },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    } as unknown as ToolContext;
    const release = await holdLock('local', 'shared');
    setDocumentFocusLockTimeoutMs(30);
    const response = await handleRegisteredToolCall(
      registry.get('easyeda_api_call')!,
      ctx,
      { path: 'dmt_EditorControl.activateDocument' },
      undefined,
    );
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_DOCUMENT_FOCUS_BUSY',
      details: { lockMode: 'exclusive' },
    });
    await release();
    expect(call).not.toHaveBeenCalled();
  });
});

const PCB_READ = 'easyeda_pcb_test_read';

function targetingRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registry.register(stubTool(PCB_READ, 'board'));
  registerDocumentTargetingTools(registry);
  return registry;
}

function authInfo(userId = 'relay-user') {
  return { authInfo: { clientId: 'client', scopes: ['easyeda.read'], extra: { sub: userId } } };
}

/** Relay context whose gateway forwards to a FakeEditor and advertises `advertised`. */
function relayToEditor(editor: FakeEditor, advertised: string | undefined) {
  const routeToolRequest = vi.fn(
    async (request: { sessionId?: string; toolName: string; input?: unknown }) => ({
      ok: true as const,
      sessionId: request.sessionId ?? '',
      toolName: request.toolName,
      result: await editor.call(request.toolName, request.input),
      durationMs: 1,
    }),
  );
  const resolveRoutableSession = vi.fn(() => ({
    ok: true as const,
    sessionId: 'sess_bound',
    ...(advertised
      ? { activeProject: { projectId: 'proj-1', documentId: advertised, documentType: 'pcb' } }
      : {}),
  }));
  const gateway = { routeToolRequest, resolveRoutableSession, hasRoutableSession: () => true };
  const ctx = {
    profile: 'full',
    bridge: { connected: false, call: vi.fn() },
    config: {
      bridgeTimeoutMs: 1000,
      artifactDir: '.easyeda-mcp-pro/artifacts',
      MCP_BRIDGE_BACKEND: 'remote_relay',
    },
    remote: { gateway },
  } as unknown as ToolContext;
  return { ctx, gateway };
}

describe('Remote Relay session binding (R7 #6)', () => {
  it('binds an untargeted read without a session id to the resolved session', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, 'pcb-1');
    const tool = targetingRegistry().get(PCB_READ)!;
    const response = await handleRegisteredToolCall(tool, ctx, {}, authInfo());
    expect(response.isError).toBeFalsy();
    expect(gateway.resolveRoutableSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'relay-user' }),
      'read',
      undefined,
    );
    expect(gateway.routeToolRequest).toHaveBeenCalled();
    for (const [request] of gateway.routeToolRequest.mock.calls) {
      expect(request.sessionId).toBe('sess_bound');
    }
  });

  it('takes the focus lock of the bound session, not a private unresolved scope', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, 'pcb-1');
    const tool = targetingRegistry().get(PCB_READ)!;
    const release = await holdLock('remote-session:sess_bound', 'exclusive');
    setDocumentFocusLockTimeoutMs(30);
    const response = await handleRegisteredToolCall(tool, ctx, {}, authInfo());
    await release();
    expect(response.structuredContent).toMatchObject({ errorCode: 'ERR_DOCUMENT_FOCUS_BUSY' });
    expect(gateway.routeToolRequest).not.toHaveBeenCalled();
  });

  it('routes nothing when a read cannot be bound to a session', async () => {
    const routeToolRequest = vi.fn();
    const gateway = {
      routeToolRequest,
      hasRoutableSession: () => true,
      resolveRoutableSession: () => ({
        ok: false as const,
        status: 409,
        code: 'SESSION_AMBIGUOUS',
        message: 'Multiple active EasyEDA sessions require explicit selection.',
      }),
    };
    const ctx = {
      profile: 'full',
      bridge: { connected: false, call: vi.fn() },
      config: { bridgeTimeoutMs: 1000, MCP_BRIDGE_BACKEND: 'remote_relay' },
      remote: { gateway },
    } as unknown as ToolContext;
    const response = await handleRegisteredToolCall(
      targetingRegistry().get(PCB_READ)!,
      ctx,
      {},
      authInfo(),
    );
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_REMOTE_RELAY',
      details: { remoteCode: 'SESSION_AMBIGUOUS' },
    });
    expect(routeToolRequest).not.toHaveBeenCalled();
  });

  it('resolves the routable session without side effects in the real gateway', () => {
    const gateway = new RemoteGateway();
    const identity = { userId: 'owner', scopes: ['easyeda.read'] as const };
    const register = (connectionId: string, documentId: string) => {
      const session = gateway.registerExtension({
        connectionId,
        mode: 'self_hosted',
        extensionVersion: '1.24.5',
        activeProject: { projectId: 'proj-1', documentId, documentType: 'pcb' },
        dispatch: async (request) => ({
          protocolVersion: REMOTE_RELAY_PROTOCOL_VERSION,
          type: 'tool_response',
          messageId: `r-${request.messageId}`,
          sessionId: request.sessionId,
          requestMessageId: request.messageId,
          timestamp: new Date().toISOString(),
          ok: true,
          result: {},
          durationMs: 1,
        }),
      });
      const code = gateway.createPairingCode({ identity, sessionId: session.sessionId });
      expect(gateway.completePairing({ identity, code, sessionId: session.sessionId })).toBe(true);
      return session.sessionId;
    };
    const first = register('c1', 'pcb-1');
    expect(gateway.resolveRoutableSession(identity, 'read')).toMatchObject({
      ok: true,
      sessionId: first,
      activeProject: { documentId: 'pcb-1', documentType: 'pcb' },
    });
    const second = register('c2', 'pcb-2');
    expect(gateway.resolveRoutableSession(identity, 'read')).toMatchObject({
      ok: false,
      code: 'SESSION_AMBIGUOUS',
    });
    expect(gateway.resolveRoutableSession(identity, 'read', second)).toMatchObject({
      ok: true,
      sessionId: second,
      activeProject: { documentId: 'pcb-2' },
    });
    expect(gateway.resolveRoutableSession(undefined, 'read')).toMatchObject({
      ok: false,
      code: 'IDENTITY_MISSING',
    });
    expect(
      gateway.resolveRoutableSession({ userId: 'owner', scopes: [] }, 'read', first),
    ).toMatchObject({ ok: false, code: 'SCOPE_MISSING' });
  });
});

describe('Remote Relay document identity (R7 #7)', () => {
  it('refuses a targeted call to another document before any switch', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, 'pcb-1');
    const tool = targetingRegistry().get(PCB_READ)!;
    const response = await handleRegisteredToolCall(
      tool,
      ctx,
      { targetDocumentUuid: 'pcb-2' },
      authInfo(),
    );
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
      details: { reason: 'relay_document_bound', writeOutcome: 'not_attempted' },
    });
    expect(gateway.routeToolRequest).not.toHaveBeenCalled();
    expect(editor.focusedUuid).toBe('pcb-1');
  });

  it('refuses targeting when the session advertises no document', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, undefined);
    const response = await handleRegisteredToolCall(
      targetingRegistry().get(PCB_READ)!,
      ctx,
      { targetDocumentUuid: 'pcb-1' },
      authInfo(),
    );
    expect(response.structuredContent).toMatchObject({
      details: { reason: 'relay_document_bound', writeOutcome: 'not_attempted' },
    });
    expect(gateway.routeToolRequest).not.toHaveBeenCalled();
  });

  it('still allows targeting the advertised (focused) document', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx } = relayToEditor(editor, 'pcb-1');
    const response = await handleRegisteredToolCall(
      targetingRegistry().get(PCB_READ)!,
      ctx,
      { targetDocumentUuid: 'pcb-1' },
      authInfo(),
    );
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toMatchObject({
      focused: 'pcb-1',
      documentSwitch: { switched: false },
    });
    expect(editor.log.some((line) => line.startsWith('DMT_EditorControl'))).toBe(false);
  });

  it('refuses a cross-document sweep over the relay', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, 'pcb-1');
    const across = targetingRegistry().get('easyeda_read_across_documents')!;
    for (const input of [
      { toolName: PCB_READ, scope: 'all_pcbs' },
      { toolName: PCB_READ, documents: ['pcb-1', 'pcb-2'] },
    ]) {
      const response = await handleRegisteredToolCall(across, ctx, input, authInfo());
      expect(response.structuredContent).toMatchObject({
        details: { reason: 'relay_document_bound', writeOutcome: 'not_attempted' },
      });
    }
    expect(gateway.routeToolRequest).not.toHaveBeenCalled();
  });
});

describe('restoreFocus:false authorization (R7 #15)', () => {
  it('refuses a persistent focus change from a read-only tool before switching', async () => {
    const editor = new FakeEditor(standardDocuments(), 'page-1');
    const response = await handleRegisteredToolCall(
      targetingRegistry().get(PCB_READ)!,
      editor.context(),
      { targetDocumentUuid: 'pcb-2', restoreFocus: false },
      undefined,
    );
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
      details: { reason: 'persistent_focus_requires_activation', writeOutcome: 'not_attempted' },
    });
    expect(editor.focusedUuid).toBe('page-1');
    expect(editor.log).toEqual([]);
  });

  it('refuses it from an export-authorized tool too (export ranks below write)', async () => {
    const registry = new ToolRegistry();
    registry.setProfile('full');
    registry.register(
      stubTool('easyeda_export_pdf', 'export', {
        sideEffect: 'artifact-write',
        annotations: { readOnlyHint: false },
      }),
    );
    const editor = new FakeEditor(standardDocuments(), 'page-1');
    const response = await handleRegisteredToolCall(
      registry.get('easyeda_export_pdf')!,
      editor.context(),
      { targetDocumentUuid: 'pcb-2', restoreFocus: false },
      undefined,
    );
    expect(response.structuredContent).toMatchObject({
      details: { reason: 'persistent_focus_requires_activation', writeOutcome: 'not_attempted' },
    });
    expect(editor.log).toEqual([]);
  });

  it('keeps the default restoring switch available to read-only tools', async () => {
    const editor = new FakeEditor(standardDocuments(), 'page-1');
    const response = await handleRegisteredToolCall(
      targetingRegistry().get(PCB_READ)!,
      editor.context(),
      { targetDocumentUuid: 'pcb-2' },
      undefined,
    );
    expect(response.structuredContent).toMatchObject({
      focused: 'pcb-2',
      documentSwitch: { switched: true, restored: true },
    });
    expect(editor.focusedUuid).toBe('page-1');
  });
});
