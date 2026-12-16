import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteGateway } from '../../../src/remote/gateway.js';
import { REMOTE_RELAY_PROTOCOL_VERSION } from '../../../src/remote/protocol.js';
import { registerPcbPanelizeTools } from '../../../src/tools/L1_pcb_panelize.js';
import { registerDocumentManageTools } from '../../../src/tools/L1_document_manage.js';
import { resetPcbCommandGroupsForTests } from '../../../src/tools/pcb-command-group.js';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';
import { z } from 'zod';
import { FakePanelPcb, type Json } from './pcb-panelize-fake.js';

// Review R6 #7: typed timeouts must survive the Remote Relay. These run the registered
// handler with the error shapes the relay really produces (RemoteRelayRouteError).

const GET_MANY = 'PCB_Primitive.getPrimitivesByPrimitiveId';

function relayContext(gateway: unknown): ToolContext {
  return {
    profile: 'full',
    bridge: { connected: false, call: vi.fn() },
    config: {
      bridgeTimeoutMs: 1000,
      artifactDir: '.easyeda-mcp-pro/artifacts',
      MCP_BRIDGE_BACKEND: 'remote_relay',
    },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    remote: { gateway },
  } as unknown as ToolContext;
}

const authInfo = (userId: string) => ({
  authInfo: { clientId: 'fixture-client', scopes: ['easyeda:write'], extra: { sub: userId } },
});

afterEach(() => resetPcbCommandGroupsForTests());

describe('Remote Relay typed timeouts through the registered handler', () => {
  it('stops panelize after the extension times out the presence read', async () => {
    const pcb = new FakePanelPcb();
    pcb.faults.set(GET_MANY, 'timeout');
    const gateway = new RemoteGateway();
    const identity = { userId: 'relay-user', scopes: ['easyeda.write'] as const };
    const session = gateway.registerExtension({
      connectionId: 'relay-timeout-fixture',
      mode: 'hosted',
      extensionVersion: '1.24.5',
      activeProject: { projectId: 'proj-1', documentId: 'pcb-1', documentType: 'pcb' },
      requestApproval: () => undefined,
      dispatch: async (request) => {
        const base = {
          protocolVersion: REMOTE_RELAY_PROTOCOL_VERSION,
          type: 'tool_response' as const,
          messageId: 'response-' + request.messageId,
          sessionId: request.sessionId,
          requestMessageId: request.messageId,
          timestamp: new Date().toISOString(),
          durationMs: 1,
        };
        try {
          expect(request.toolName).toBe('api.call');
          const result = pcb.apiCall(request.input as Json) as Json;
          return { ...base, ok: true, result };
        } catch (error) {
          // The extension forwards its structured code; the message has no "timed out".
          const code = (error as { code?: string }).code;
          const relayed =
            code === 'BRIDGE_TIMEOUT'
              ? { code: 'TIMEOUT', message: 'deadline exceeded' }
              : { code: code ?? 'EASYEDA_API_ERROR', message: String(error) };
          return { ...base, ok: false, error: relayed };
        }
      },
    });
    const code = gateway.createPairingCode({ identity, sessionId: session.sessionId });
    expect(gateway.completePairing({ identity, code, sessionId: session.sessionId })).toBe(true);
    const route = vi.spyOn(gateway, 'routeToolRequest');

    const registry = new ToolRegistry();
    registerPcbPanelizeTools(registry);
    const tool = registry.get('easyeda_pcb_panelize')!;
    const ctx = relayContext(gateway);
    const input = {
      action: 'create',
      params: { rows: 2, columns: 3, rowSpacing: 78.74 },
      mode: 'apply',
      confirmWrite: true,
      remoteSessionId: session.sessionId,
    };
    const pending = await handleRegisteredToolCall(tool, ctx, input, authInfo(identity.userId));
    const approvalId = (pending.structuredContent as { details?: { approvalId?: string } })?.details
      ?.approvalId;
    expect(approvalId).toMatch(/^appr_/);
    expect(
      gateway.resolveApprovalFromExtension({
        sessionId: session.sessionId,
        approvalId: approvalId!,
        result: 'approved',
      }),
    ).toBe(true);

    const out = await handleRegisteredToolCall(
      tool,
      ctx,
      { ...input, remoteApprovalId: approvalId },
      authInfo(identity.userId),
    );
    const result = out.structuredContent as Json;
    expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect((result.errors as string[]).join('\n')).toContain('COMMAND_GROUP_DANGLING');
    const paths = pcb.paths();
    // No render read, commit or compensation after the timed-out presence read.
    expect(paths.slice(paths.indexOf(GET_MANY) + 1)).toEqual([]);
    expect(paths).not.toContain('PCB_Document.commitCommandGroup');
    // The relayed failure is classified and, for a write-risk request, outcome-unknown.
    const failures = await Promise.all(route.mock.results.map((r) => r.value));
    expect(failures.at(-1)).toMatchObject({
      ok: false,
      code: 'REMOTE_EXTENSION_ERROR',
      extensionErrorCode: 'TIMEOUT',
      outcomeUnknown: true,
    });
  });

  it('stops a document delete verification after a gateway timeout', async () => {
    const pcbs = [{ uuid: 'p1', name: 'Main' }];
    const paths: string[] = [];
    let deleted = false;
    const answers: Record<string, () => unknown> = {
      'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj' }),
      'DMT_SelectControl.getCurrentDocumentInfo': () => ({ documentType: 1, uuid: 'page' }),
      'DMT_Schematic.getAllSchematicsInfo': () => [],
      'DMT_Pcb.getAllPcbsInfo': () => (deleted ? [] : pcbs),
      'DMT_Pcb.deletePcb': () => {
        deleted = true;
        return true;
      },
    };
    const gateway = {
      authorizeToolInvocation: vi.fn(async () => ({
        ok: true as const,
        sessionId: 'sess_1',
        grantId: 'grant_1',
      })),
      revokeInvocationGrant: vi.fn(() => true),
      resolveRoutableSession: (_identity: unknown, _risk: unknown, sessionId?: string) => ({
        ok: true as const,
        sessionId: sessionId ?? 'sess_bound',
      }),
      routeToolRequest: vi.fn(async (request: { input?: Json }) => {
        const path = String(request.input?.path);
        paths.push(path);
        if (path === 'DMT_Project.waitForReady')
          return {
            ok: false as const,
            status: 504,
            code: 'REMOTE_EXTENSION_TIMEOUT',
            message: 'Remote extension did not respond within 20000ms.',
          };
        return {
          ok: true as const,
          sessionId: 'sess_1',
          toolName: 'api.call',
          result: { result: answers[path]!() },
          durationMs: 1,
        };
      }),
    };
    const registry = new ToolRegistry();
    registerDocumentManageTools(registry);
    const tool = registry.get('easyeda_project_manage_document')!;
    const out = await handleRegisteredToolCall(
      tool,
      relayContext(gateway),
      {
        kind: 'pcb',
        action: 'delete',
        uuid: 'p1',
        confirmName: 'Main',
        mode: 'apply',
        confirmWrite: true,
        remoteSessionId: 'sess_1',
      },
      authInfo('relay-user'),
    );
    // A gateway timeout is a terminal relay failure: the tool never reports success, and
    // no listing or project read follows the timed-out readiness wait.
    expect(out.isError).toBe(true);
    expect(paths.slice(paths.indexOf('DMT_Project.waitForReady') + 1)).toEqual([]);
    expect(paths).toContain('DMT_Pcb.deletePcb');
  });

  describe('a relayed extension timeout through a registered handler', () => {
    /** Gateway double: the first route times out in the extension, later routes answer. */
    function timingOutGateway() {
      return {
        authorizeToolInvocation: vi.fn(async () => ({
          ok: true as const,
          sessionId: 'sess_1',
          grantId: 'grant_1',
        })),
        revokeInvocationGrant: vi.fn(() => true),
        resolveRoutableSession: (_identity: unknown, _risk: unknown, sessionId?: string) => ({
          ok: true as const,
          sessionId: sessionId ?? 'sess_bound',
        }),
        routeToolRequest: vi.fn(async (request: { riskLevel: string }) =>
          // Like RemoteGateway.relayedTimeout: only a non-read timeout is outcome-unknown.
          vi.mocked(gateway.routeToolRequest).mock.calls.length === 1
            ? {
                ok: false as const,
                status: 504,
                code: 'REMOTE_EXTENSION_ERROR',
                extensionErrorCode: 'TIMEOUT',
                message: 'deadline exceeded',
                ...(request.riskLevel === 'read' ? {} : { outcomeUnknown: true as const }),
              }
            : {
                ok: true as const,
                sessionId: 'sess_1',
                toolName: 'api.call',
                result: { result: 'after-timeout read' },
                durationMs: 1,
              },
        ),
      };
    }
    let gateway: ReturnType<typeof timingOutGateway>;

    /** A tool that writes once, then (after a failure) makes one diagnostic read. */
    function register(risk: 'read' | 'high'): ToolRegistry {
      const registry = new ToolRegistry();
      registry.register({
        name: `easyeda_fixture_${risk}_then_read`,
        title: 'fixture',
        description: 'Relay timeout fixture.',
        profile: 'full',
        evidence: ['inferred'],
        risk,
        confirmWrite: risk !== 'read',
        sideEffect: risk === 'read' ? 'none' : 'design-mutation',
        group: 'diagnostics',
        version: '1.0.0',
        annotations: { readOnlyHint: risk === 'read', destructiveHint: false },
        inputSchema: z.object({ confirmWrite: z.boolean().optional() }).passthrough(),
        outputSchema: z.object({}).passthrough(),
        handler: async (ctx: ToolContext) => {
          try {
            await ctx.bridge.call('api.call', { path: 'PCB_Fixture.first', args: [] });
            return { writeOutcome: 'applied' };
          } catch (first) {
            try {
              const read = await ctx.bridge.call('api.call', { path: 'PCB_Fixture.get', args: [] });
              return { writeOutcome: 'unknown', diagnostic: read };
            } catch (second) {
              return {
                writeOutcome: 'unknown',
                firstError: (first as Error).message,
                secondError: (second as Error).message,
              };
            }
          }
        },
      } as unknown as ToolDefinition);
      return registry;
    }

    it('makes no second gateway route after a write-risk timeout and keeps the unknown result', async () => {
      gateway = timingOutGateway();
      const registry = register('high');
      const tool = registry.get('easyeda_fixture_high_then_read')!;
      const out = await handleRegisteredToolCall(
        tool,
        relayContext(gateway),
        { confirmWrite: true, remoteSessionId: 'sess_1' },
        authInfo('relay-user'),
      );
      expect(gateway.routeToolRequest).toHaveBeenCalledTimes(1);
      expect(gateway.routeToolRequest.mock.calls[0]![0]).toMatchObject({
        riskLevel: 'destructive',
      });
      // The handler's own unknown verdict is reported, not replaced by a relay error; its
      // follow-up read failed locally with the recorded relay failure.
      expect(out.isError).not.toBe(true);
      expect(out.structuredContent).toMatchObject({
        writeOutcome: 'unknown',
        secondError: expect.stringContaining('deadline exceeded'),
      });
    });

    it('keeps a read-risk timeout non-terminal: the next read still routes', async () => {
      gateway = timingOutGateway();
      const registry = register('read');
      const tool = registry.get('easyeda_fixture_read_then_read')!;
      const out = await handleRegisteredToolCall(
        tool,
        relayContext(gateway),
        { remoteSessionId: 'sess_1' },
        authInfo('relay-user'),
      );
      expect(gateway.routeToolRequest).toHaveBeenCalledTimes(2);
      expect(gateway.routeToolRequest.mock.calls[0]![0]).toMatchObject({ riskLevel: 'read' });
      expect(out.structuredContent).toMatchObject({
        writeOutcome: 'unknown',
        diagnostic: { result: 'after-timeout read' },
      });
    });
  });
});
