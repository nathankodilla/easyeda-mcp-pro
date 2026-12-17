import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { ToolRegistry, sideEffectForTool } from '../../../src/tools/registry.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { type ToolContext } from '../../../src/tools/types.js';

const TEST_CONFIG = EnvSchema.parse({ NODE_ENV: 'test' });

/**
 * A requested preview must never execute a write. The MCP SDK validates arguments against the
 * advertised input schema before the registry runs, so these tests go through a real SDK
 * client/server pair rather than calling the registry directly.
 */
async function connect() {
  const registry = new ToolRegistry();
  registry.setProfile('experimental');
  registerBuiltinTools(registry, TEST_CONFIG);
  const bridgeCall = vi.fn(async (method: string) => {
    throw new Error(`unexpected bridge call: ${method}`);
  });
  const context = {
    profile: 'experimental',
    bridge: { connected: true, call: bridgeCall },
    config: TEST_CONFIG,
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as unknown as ToolContext;
  const server = new McpServer({ name: 'write-mode-preview-test', version: '1.0.0' });
  registry.registerAllOnServer(server, context);
  const client = new Client({ name: 'write-mode-preview-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { registry, client, server, bridgeCall };
}

type Connection = Awaited<ReturnType<typeof connect>>;
let connection: Connection | undefined;

afterEach(async () => {
  await connection?.client.close();
  await connection?.server.close();
  connection = undefined;
});

function structured(result: unknown): Record<string, unknown> {
  return ((result as { structuredContent?: Record<string, unknown> }).structuredContent ??
    {}) as Record<string, unknown>;
}

describe('writeMode preview safety through the MCP SDK', () => {
  it('advertises writeMode on every tool that has a side effect', async () => {
    connection = await connect();
    const sideEffecting = new Set(
      connection.registry
        .getEnabledTools()
        .filter((tool) => tool.confirmWrite || sideEffectForTool(tool) !== 'read-only')
        .map((tool) => tool.name),
    );
    expect(sideEffecting.size).toBeGreaterThan(100);

    const listed = await connection.client.listTools();
    const missing = listed.tools
      .filter((tool) => sideEffecting.has(tool.name))
      .filter((tool) => {
        const properties = (tool.inputSchema as { properties?: Record<string, unknown> })
          .properties;
        return properties?.writeMode === undefined;
      })
      .map((tool) => tool.name);
    expect(missing).toEqual([]);
  });

  it('returns a plan for a schematic batch preview with confirmWrite=true and never writes', async () => {
    connection = await connect();
    const result = await connection.client.callTool({
      name: 'easyeda_schematic_batch_write',
      arguments: {
        projectId: 'project-1',
        operations: [
          {
            operationId: 'text-1',
            action: 'create',
            primitiveKind: 'text',
            x: 10,
            y: 20,
            content: 'preview only',
          },
        ],
        confirmWrite: true,
        writeMode: 'preview',
      },
    });

    expect(result.isError).not.toBe(true);
    const transaction = structured(result).transaction as Record<string, unknown>;
    expect(transaction).toMatchObject({ phase: 'preview', willApply: false });
    expect(structured(result).committed).toBeUndefined();
    expect(connection.bridgeCall).not.toHaveBeenCalled();
  });

  it.each([
    [
      'easyeda_pcb_place_batch',
      { mode: 'apply', placements: [{ primitiveId: 'c1', x: 1, y: 2 }], confirmWrite: true },
    ],
    ['easyeda_pcb_modify_component', { primitiveId: 'c1', xMil: 1, confirmWrite: true }],
  ])('%s returns a preview plan instead of rejecting or applying', async (name, args) => {
    connection = await connect();
    const result = await connection.client.callTool({
      name,
      arguments: { ...args, writeMode: 'preview' },
    });

    expect(result.isError).not.toBe(true);
    expect(structured(result).transaction).toMatchObject({ phase: 'preview', willApply: false });
    expect(connection.bridgeCall).not.toHaveBeenCalled();
  });

  it('refuses a preview of a side-effecting tool that has no plan path, without running it', async () => {
    connection = await connect();
    const result = await connection.client.callTool({
      name: 'easyeda_export_netlist',
      arguments: { projectId: 'project-1', writeMode: 'preview' },
    });

    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({
      errorCode: 'ERR_INVALID_INPUT',
      details: { writeMode: 'preview', executed: false },
    });
    expect(connection.bridgeCall).not.toHaveBeenCalled();
  });

  it('still runs an explicit writeMode=apply on a strict schema that does not declare writeMode', async () => {
    connection = await connect();
    const result = await connection.client.callTool({
      name: 'easyeda_pcb_place_batch',
      arguments: {
        mode: 'apply',
        placements: [{ primitiveId: 'c1', x: 1, y: 2 }],
        confirmWrite: true,
        writeMode: 'apply',
      },
    });

    // The handler runs (and fails on the stub bridge); the strict schema did not reject writeMode.
    expect(JSON.stringify(result)).not.toMatch(/writeMode/);
    expect(connection.bridgeCall).toHaveBeenCalled();
  });
});
