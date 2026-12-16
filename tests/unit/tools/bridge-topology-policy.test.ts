import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DOCUMENT_ACTIVATION_SCOPES,
  ToolRegistry,
  getRequiredToolScopes,
  handleRegisteredToolCall,
} from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { registerDocumentTargetingTools } from '../../../src/tools/L1_document_targeting.js';
import { EnvSchema } from '../../../src/config/env.js';
import {
  resetDocumentFocusStates,
  setDocumentFocusLockTimeoutMs,
  withDocumentFocusLock,
} from '../../../src/tools/document-focus-lock.js';
import { RemoteGateway } from '../../../src/remote/gateway.js';
import { REMOTE_RELAY_PROTOCOL_VERSION } from '../../../src/remote/protocol.js';
import { FakeEditor, standardDocuments } from './document-targeting-fake.js';

// Review R8 #6 (follower topology), #7 (DSN export excluded from cross-document reads),
// #12 (restoreFocus:false needs activation-equivalent local scopes), #13 (relay document drift).

afterEach(() => {
  setDocumentFocusLockTimeoutMs(60_000);
  resetDocumentFocusStates();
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
    inputSchema: z.object({
      action: z.string().optional(),
      mode: z.string().optional(),
      confirmWrite: z.boolean().optional(),
    }),
    outputSchema: z.object({ focused: z.string() }),
    handler: async (ctx: ToolContext) => {
      const result = await ctx.bridge.call<unknown, { focused: string }>('pcb.testRead', {});
      return { focused: result.focused };
    },
    ...overrides,
  } as ToolDefinition;
}

const PCB_READ = 'easyeda_pcb_test_read';
const PCB_WRITE = 'easyeda_pcb_test_write';
const COMMAND_GROUP = 'easyeda_pcb_command_group';
const DRC = 'easyeda_drc_run';

function policyRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registry.register(stubTool(PCB_READ, 'board'));
  registry.register(
    stubTool(PCB_WRITE, 'pcb-write', {
      risk: 'medium',
      confirmWrite: true,
      sideEffect: 'design-mutation',
      annotations: { readOnlyHint: false },
    }),
  );
  registry.register(
    stubTool(COMMAND_GROUP, 'pcb-write', {
      risk: 'high',
      confirmWrite: true,
      confirmationPolicy: 'apply-mode',
      sideEffect: 'design-mutation',
      annotations: { readOnlyHint: false, destructiveHint: true },
    }),
  );
  // easyeda_drc_run: medium risk with a read-only annotation, checks:read scope.
  registry.register(stubTool(DRC, 'drc-erc', { risk: 'medium' }));
  registerDocumentTargetingTools(registry);
  return registry;
}

function call(
  editor: FakeEditor,
  name: string,
  input: Record<string, unknown>,
  context: ToolContext = editor.context(),
) {
  return handleRegisteredToolCall(policyRegistry().get(name)!, context, input, undefined);
}

function withRole(editor: FakeEditor, bridgeRole: 'owner' | 'follower'): ToolContext {
  const ctx = editor.context();
  return { ...ctx, bridge: { ...ctx.bridge, bridgeRole } };
}

function withScopes(editor: FakeEditor, scopes: string): ToolContext {
  const ctx = editor.context();
  return { ...ctx, config: { ...ctx.config, TOOL_SCOPES: scopes } };
}

describe('follower bridge topology (R8 #6)', () => {
  const refused = {
    errorCode: 'ERR_BRIDGE_FOLLOWER_UNCOORDINATED',
    details: {
      code: 'BRIDGE_FOLLOWER_UNCOORDINATED',
      bridgeRole: 'follower',
      writeOutcome: 'not_attempted',
    },
  };

  it.each([
    ['a targeted read', PCB_READ, { targetDocumentUuid: 'pcb-2' }],
    [
      'a cross-document read',
      'easyeda_read_across_documents',
      { toolName: PCB_READ, scope: 'all_pcbs' },
    ],
    [
      'a command-group begin',
      COMMAND_GROUP,
      { action: 'begin', mode: 'apply', confirmWrite: true },
    ],
    [
      'a command-group commit',
      COMMAND_GROUP,
      { action: 'commit', mode: 'apply', confirmWrite: true },
    ],
    ['an applied PCB write', PCB_WRITE, { confirmWrite: true }],
  ])('refuses %s in a follower before anything is sent', async (_label, name, input) => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const response = await call(editor, name, input, withRole(editor, 'follower'));
    expect(response.structuredContent).toMatchObject(refused);
    expect(editor.call).not.toHaveBeenCalled();
    expect(editor.focusedUuid).toBe('pcb-1');
  });

  it('still runs untargeted reads, previews and command-group status in a follower', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const ctx = withRole(editor, 'follower');
    for (const [name, input] of [
      [PCB_READ, {}],
      [PCB_WRITE, { confirmWrite: true, mode: 'preview' }],
      [COMMAND_GROUP, { action: 'status' }],
    ] as const) {
      const response = await call(editor, name, input, ctx);
      expect(response.isError, name).toBeFalsy();
    }
  });

  it('runs the same operations in the owner process', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const ctx = withRole(editor, 'owner');
    const targeted = await call(editor, PCB_READ, { targetDocumentUuid: 'pcb-2' }, ctx);
    expect(targeted.structuredContent).toMatchObject({ focused: 'pcb-2' });
    const write = await call(editor, PCB_WRITE, { confirmWrite: true }, ctx);
    expect(write.isError).toBeFalsy();
  });
});

describe('restoreFocus:false local permissions (R8 #12)', () => {
  it('uses the configured scopes of easyeda_document_activate', () => {
    const builtin = new ToolRegistry();
    registerBuiltinTools(builtin, EnvSchema.parse({ NODE_ENV: 'test' }));
    expect(getRequiredToolScopes(builtin.get('easyeda_document_activate')!)).toEqual([
      ...DOCUMENT_ACTIVATION_SCOPES,
    ]);
  });

  it('refuses easyeda_drc_run with only checks:read before switching', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const response = await call(
      editor,
      DRC,
      { targetDocumentUuid: 'pcb-2', restoreFocus: false },
      withScopes(editor, 'checks:read'),
    );
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
      details: { reason: 'persistent_focus_requires_activation', writeOutcome: 'not_attempted' },
    });
    expect(editor.focusedUuid).toBe('pcb-1');
    expect(editor.log).toEqual([]);
  });

  it('allows it once the configured scopes also allow activation', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const response = await call(
      editor,
      DRC,
      { targetDocumentUuid: 'pcb-2', restoreFocus: false },
      withScopes(editor, 'checks:read project:read'),
    );
    expect(response.isError).toBeFalsy();
    expect(editor.focusedUuid).toBe('pcb-2');
  });

  it('keeps the restoring switch available with only checks:read', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const response = await call(
      editor,
      DRC,
      { targetDocumentUuid: 'pcb-2' },
      withScopes(editor, 'checks:read'),
    );
    expect(response.isError).toBeFalsy();
    expect(editor.focusedUuid).toBe('pcb-1');
  });
});

describe('DSN export across documents (R8 #7)', () => {
  it('refuses easyeda_pcb_export_route_context as a cross-document inner tool', async () => {
    const builtin = new ToolRegistry();
    builtin.setProfile('full');
    registerBuiltinTools(builtin, EnvSchema.parse({ NODE_ENV: 'test' }));
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const response = await handleRegisteredToolCall(
      builtin.get('easyeda_read_across_documents')!,
      editor.context(),
      {
        toolName: 'easyeda_pcb_export_route_context',
        documents: ['pcb-1', 'pcb-2'],
        arguments: { projectId: 'proj-1' },
      },
      undefined,
    );
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.structuredContent)).toMatch(/READ_ACROSS_REFUSED/);
    expect(editor.log.some((line) => line.startsWith('pcb.exportRouteContext'))).toBe(false);
  });
});

function authInfo(userId = 'relay-user') {
  return { authInfo: { clientId: 'client', scopes: ['easyeda.read'], extra: { sub: userId } } };
}

/** Relay context forwarding to a FakeEditor; `advertised.documentId` may change mid-test. */
function relayToEditor(editor: FakeEditor, advertised: { documentId: string }) {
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
    activeProject: {
      projectId: 'proj-1',
      documentId: advertised.documentId,
      documentType: 'pcb' as const,
    },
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

async function holdLock(scope: string) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired = () => {};
  const held = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const done = withDocumentFocusLock(scope, 'exclusive', async () => {
    acquired();
    await released;
  });
  await held;
  return async () => {
    release();
    await done;
  };
}

describe('Remote Relay document binding (R8 #13)', () => {
  it('refuses a targeted call whose advertised document changed while it waited', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const advertised = { documentId: 'pcb-1' };
    const { ctx, gateway } = relayToEditor(editor, advertised);
    const release = await holdLock('remote-session:sess_bound');
    const pending = handleRegisteredToolCall(
      policyRegistry().get(PCB_READ)!,
      ctx,
      { targetDocumentUuid: 'pcb-1' },
      authInfo(),
    );
    await vi.waitFor(() => expect(gateway.resolveRoutableSession).toHaveBeenCalled());
    advertised.documentId = 'pcb-2'; // heartbeat while the call waits for the lock
    await release();
    const response = await pending;
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
      details: { reason: 'relay_document_changed', writeOutcome: 'not_attempted' },
    });
    expect(gateway.routeToolRequest).not.toHaveBeenCalled();
  });

  it('routes every RPC of a targeted call bound to the admitted document', async () => {
    const editor = new FakeEditor(standardDocuments(), 'pcb-1');
    const { ctx, gateway } = relayToEditor(editor, { documentId: 'pcb-1' });
    const response = await handleRegisteredToolCall(
      policyRegistry().get(PCB_READ)!,
      ctx,
      { targetDocumentUuid: 'pcb-1' },
      authInfo(),
    );
    expect(response.isError).toBeFalsy();
    expect(gateway.routeToolRequest).toHaveBeenCalled();
    for (const [request] of gateway.routeToolRequest.mock.calls) {
      expect(request).toMatchObject({
        expectedActiveProject: { projectId: 'proj-1', documentId: 'pcb-1', documentType: 'pcb' },
      });
    }
  });

  it('never switches native focus for a relay-targeted call', async () => {
    // The session advertises pcb-1 but EasyEDA is focused on pcb-2: a switch would be needed.
    const editor = new FakeEditor(standardDocuments(), 'pcb-2');
    const { ctx } = relayToEditor(editor, { documentId: 'pcb-1' });
    const response = await handleRegisteredToolCall(
      policyRegistry().get(PCB_READ)!,
      ctx,
      { targetDocumentUuid: 'pcb-1' },
      authInfo(),
    );
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      errorCode: 'ERR_TARGET_DOCUMENT_SWITCH_FAILED',
      details: { writeOutcome: 'not_attempted' },
    });
    expect(editor.focusedUuid).toBe('pcb-2');
    expect(editor.log.some((line) => line.startsWith('DMT_EditorControl'))).toBe(false);
  });

  it('refuses in the gateway a request whose session advertises another document', async () => {
    const gateway = new RemoteGateway();
    const identity = { userId: 'owner', scopes: ['easyeda.read'] as const };
    const dispatch = vi.fn(async (request: { sessionId: string; messageId: string }) => ({
      protocolVersion: REMOTE_RELAY_PROTOCOL_VERSION,
      type: 'tool_response' as const,
      messageId: `r-${request.messageId}`,
      sessionId: request.sessionId,
      requestMessageId: request.messageId,
      timestamp: new Date().toISOString(),
      ok: true as const,
      result: { ok: true },
      durationMs: 1,
    }));
    const session = gateway.registerExtension({
      connectionId: 'c1',
      mode: 'self_hosted',
      extensionVersion: '1.24.5',
      activeProject: { projectId: 'proj-1', documentId: 'pcb-2', documentType: 'pcb' },
      dispatch,
    });
    const code = gateway.createPairingCode({ identity, sessionId: session.sessionId });
    expect(gateway.completePairing({ identity, code, sessionId: session.sessionId })).toBe(true);
    const route = (documentId: string) =>
      gateway.routeToolRequest({
        identity,
        sessionId: session.sessionId,
        toolName: 'pcb.listTracks',
        riskLevel: 'read',
        input: {},
        expectedActiveProject: { projectId: 'proj-1', documentId, documentType: 'pcb' },
      });
    await expect(route('pcb-1')).resolves.toMatchObject({ ok: false, code: 'PROJECT_INACTIVE' });
    expect(dispatch).not.toHaveBeenCalled();
    await expect(route('pcb-2')).resolves.toMatchObject({ ok: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      activeProjectHint: { documentId: 'pcb-2' },
    });
  });
});
