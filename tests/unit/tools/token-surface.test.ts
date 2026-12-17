import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { EnvSchema } from '../../../src/config/env.js';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import {
  ErrorCodes,
  ToolRegistry,
  advertisedOutputSchema,
  handleRegisteredToolCall,
} from '../../../src/tools/registry.js';
import { type ToolContext, type ToolDefinition } from '../../../src/tools/types.js';

type Json = Record<string, unknown>;

const PROJECT = 'proj-tokens';
const PCB = 'pcb-tokens';

function pcbComponent(i: number): Json {
  return {
    primitiveId: `e${i}`,
    designator: `R${i + 1}`,
    footprintName: 'R0603',
    x: i * 10,
    y: 100 - i * 5,
    rotation: 90,
    layer: 1,
    locked: false,
  };
}

function bridgeNet(i: number): Json {
  return { netName: `N${i}`, nodes: [{ component: `U${i}`, pin: '1' }] };
}

function drcViolation(i: number): Json {
  return {
    ruleName: 'Safe Spacing',
    errorType: 'Track-Track',
    position: { x: i, y: i },
    obj1: `t${i}`,
    minDistance: 6,
    clearance: 4,
  };
}

interface Fixture {
  components: Json[];
  componentTotal?: number;
  nets: Json[];
  bom: Json[];
  drc: Json;
  wires: Json[];
  schematicComponents: Json[];
  failPcb?: boolean;
}

function defaultFixture(): Fixture {
  return {
    components: Array.from({ length: 5 }, (_, i) => pcbComponent(i)),
    nets: Array.from({ length: 120 }, (_, i) => bridgeNet(i)),
    bom: Array.from({ length: 230 }, (_, i) => ({
      reference: `R${i + 1}`,
      value: '10k',
      footprint: '0603',
      quantity: 1,
    })),
    drc: {
      state: 'failed',
      totalCount: 4,
      failedItems: 0,
      violations: [0, 1, 2].map(drcViolation),
    },
    wires: [{ primitiveId: 'w1', line: [0, 0, 10, 0], net: 'GND', color: null, lineWidth: 1 }],
    schematicComponents: [{ primitiveId: 'c1', reference: 'R1', value: '10k', footprint: '0603' }],
  };
}

function apiCall(fixture: Fixture, params: Json): unknown {
  if (params.path === 'DMT_SelectControl.getCurrentDocumentInfo') {
    return { result: { documentType: 3, uuid: PCB } };
  }
  if (params.path === 'PCB_Drc.getDrcResult') return { result: fixture.drc };
  throw new Error(`unexpected api.call ${String(params.path)}`);
}

function fakeBridge(fixture: Fixture) {
  return vi.fn(async (method: string, params?: unknown) => {
    const input = (params ?? {}) as Json;
    switch (method) {
      case 'api.call':
        return apiCall(fixture, input);
      case 'pcb.listComponents':
        if (fixture.failPcb) throw new Error('No PCB document is focused');
        return {
          total: fixture.componentTotal ?? fixture.components.length,
          items: fixture.components,
        };
      case 'schematic.listNets':
        return fixture.nets;
      case 'bom.generate':
        return fixture.bom;
      case 'system.inspectWires':
        return { total: 7, samples: fixture.wires };
      case 'schematic.listComponents':
        return { total: 9, items: fixture.schematicComponents };
      default:
        throw new Error(`unexpected bridge method ${method}`);
    }
  });
}

function contextFor(call: ReturnType<typeof fakeBridge>, env: Json = {}): ToolContext {
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: EnvSchema.parse({ NODE_ENV: 'test', ...env }) as unknown as ToolContext['config'],
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  };
}

function builtinRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.setProfile('full');
  registerBuiltinTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
  return registry;
}

const sessions: Array<{ client: Client; server: McpServer }> = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await Promise.allSettled([session.client.close(), session.server.close()]);
  }
});

async function connect(registry: ToolRegistry, context: ToolContext) {
  const server = new McpServer({ name: 'token-surface-test', version: '1.0.0' });
  registry.registerAllOnServer(server, context);
  const client = new Client({ name: 'token-surface-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  sessions.push({ client, server });
  return client;
}

async function connectBuiltins(env: Json = {}, fixture = defaultFixture()) {
  const call = fakeBridge(fixture);
  const client = await connect(builtinRegistry(), contextFor(call, env));
  return { client, call };
}

function textBlocks(result: unknown): string[] {
  const content = (result as { content?: Json[] }).content ?? [];
  return content.flatMap((block) => (typeof block.text === 'string' ? [block.text] : []));
}

function structured(result: unknown): Json {
  return (result as { structuredContent?: Json }).structuredContent ?? {};
}

function mockTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'mock_list',
    title: 'Mock list',
    description: 'Mock list tool',
    profile: 'core',
    evidence: ['inferred'],
    risk: 'low',
    confirmWrite: false,
    group: 'test',
    version: '1.0.0',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({}),
    outputSchema: z.object({
      items: z.array(
        z.object({ id: z.string(), size_mm: z.number(), note: z.string().optional() }),
      ),
      total: z.number().int(),
      truncated: z.boolean(),
      nextOffset: z.number().int().nullable(),
      not_available: z.boolean().optional(),
      units: z.object({ size_mm: z.literal('mm') }),
    }),
    listProjection: { listKey: 'items' },
    handler: async () => ({
      items: [
        { id: 'a', size_mm: 1.5, note: 'first' },
        { id: 'b', size_mm: 2 },
      ],
      total: 40,
      truncated: true,
      nextOffset: 2,
      not_available: true,
      units: { size_mm: 'mm' },
    }),
    ...overrides,
  };
}

function mockContext(env: Json = {}): ToolContext {
  return contextFor(fakeBridge(defaultFixture()), env);
}

function mockRegistry(tool: ToolDefinition): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(tool);
  return registry;
}

describe('compact result text', () => {
  it('carries the structured result as compact JSON text', async () => {
    const registry = mockRegistry(mockTool());
    const result = (await handleRegisteredToolCall(
      registry.get('mock_list')!,
      mockContext(),
      {},
      undefined,
    )) as { structuredContent: Json; content: Json[] };
    const [text] = textBlocks(result);
    expect(text).toBe(JSON.stringify(result.structuredContent));
    expect(text).not.toContain('\n');
  });

  it('returns write plans as compact JSON text', async () => {
    const { client } = await connectBuiltins();
    const result = await client.callTool({
      name: 'easyeda_pcb_add_track',
      arguments: {
        writeMode: 'plan',
        confirmWrite: true,
        netName: 'GND',
        layer: 1,
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
        ],
        width: 10,
      },
    });
    expect(result.isError, textBlocks(result)[0]).toBeFalsy();
    const [text] = textBlocks(result);
    expect(JSON.parse(text!)).toEqual(structured(result));
    expect(text).not.toContain('\n');
  });
});

describe('MCP_RESULT_CONTENT', () => {
  it('rejects unknown modes and defaults to both', () => {
    expect(EnvSchema.parse({}).MCP_RESULT_CONTENT).toBe('both');
    expect(EnvSchema.safeParse({ MCP_RESULT_CONTENT: 'pretty' }).success).toBe(false);
  });

  it('both: structuredContent and the same JSON in a text block', async () => {
    const { client } = await connectBuiltins();
    const result = await client.callTool({
      name: 'easyeda_pcb_components',
      arguments: { projectId: PROJECT },
    });
    expect(structured(result).total).toBe(5);
    expect(JSON.parse(textBlocks(result)[0]!)).toEqual(structured(result));
  });

  it('text: only the text block, and no advertised outputSchema', async () => {
    const { client } = await connectBuiltins({ MCP_RESULT_CONTENT: 'text' });
    const { tools } = await client.listTools();
    expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    const result = await client.callTool({
      name: 'easyeda_pcb_components',
      arguments: { projectId: PROJECT },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(textBlocks(result)[0]!)).toMatchObject({ total: 5 });
  });

  it('structured: only structuredContent, with the advertised outputSchema', async () => {
    const { client } = await connectBuiltins({ MCP_RESULT_CONTENT: 'structured' });
    const { tools } = await client.listTools();
    expect(
      tools.find((tool) => tool.name === 'easyeda_pcb_components')?.outputSchema,
    ).toBeDefined();
    const result = await client.callTool({
      name: 'easyeda_pcb_components',
      arguments: { projectId: PROJECT },
    });
    expect(result.isError).toBeFalsy();
    expect(textBlocks(result)).toEqual([]);
    expect(structured(result).total).toBe(5);
  });

  it.each(['text', 'structured'])(
    '%s: error results keep code text and structured details',
    async (mode) => {
      const { client } = await connectBuiltins({ MCP_RESULT_CONTENT: mode });
      const result = await client.callTool({
        name: 'easyeda_pcb_components',
        arguments: { projectId: PROJECT, fields: ['bogus'] },
      });
      expect(result.isError).toBe(true);
      expect(textBlocks(result)[0]).toContain(ErrorCodes.INVALID_INPUT);
      expect(structured(result).errorCode).toBe(ErrorCodes.INVALID_INPUT);
    },
  );
});

describe('MCP_ADVERTISE_OUTPUT_SCHEMAS', () => {
  it('defaults to advertising every outputSchema', async () => {
    const { client } = await connectBuiltins();
    const { tools } = await client.listTools();
    expect(tools.every((tool) => tool.outputSchema !== undefined)).toBe(true);
  });

  it('false omits outputSchema but strict output validation still runs', async () => {
    const env = { MCP_ADVERTISE_OUTPUT_SCHEMAS: 'false' };
    expect(EnvSchema.parse(env).MCP_ADVERTISE_OUTPUT_SCHEMAS).toBe(false);
    expect(EnvSchema.safeParse({ MCP_ADVERTISE_OUTPUT_SCHEMAS: 'no' }).success).toBe(false);
    const broken = mockTool({ handler: async () => ({ items: [{ id: 7 }], total: 1 }) });
    const client = await connect(mockRegistry(broken), mockContext(env));
    const { tools } = await client.listTools();
    expect(tools[0]?.outputSchema).toBeUndefined();
    const result = await client.callTool({ name: 'mock_list', arguments: {} });
    expect(result.isError).toBe(true);
    expect(structured(result).errorCode).toBe(ErrorCodes.TOOL_OUTPUT_INVALID);
  });

  it('validates the full result before projecting it', async () => {
    const broken = mockTool({
      handler: async () => ({
        items: [{ id: 'a' }],
        total: 1,
        truncated: false,
        nextOffset: null,
        units: { size_mm: 'mm' },
      }),
    });
    const result = await handleRegisteredToolCall(
      mockRegistry(broken).get('mock_list')!,
      mockContext(),
      { fields: ['id'] },
      undefined,
    );
    expect(result.isError).toBe(true);
    expect(structured(result).errorCode).toBe(ErrorCodes.TOOL_OUTPUT_INVALID);
  });
});

describe('list projection', () => {
  async function callMock(input: Json) {
    return handleRegisteredToolCall(
      mockRegistry(mockTool()).get('mock_list')!,
      mockContext(),
      input,
      undefined,
    );
  }

  it('projects only the items and keeps total, truncated, markers, paging and units', async () => {
    const result = await callMock({ fields: ['size_mm'] });
    expect(result.isError).toBeFalsy();
    expect(structured(result)).toEqual({
      items: [{ size_mm: 1.5 }, { size_mm: 2 }],
      total: 40,
      truncated: true,
      nextOffset: 2,
      not_available: true,
      units: { size_mm: 'mm' },
    });
  });

  it('rows replaces the item array with columns and rows; null marks an absent value', async () => {
    const all = await callMock({ format: 'rows' });
    expect(structured(all).items).toEqual({
      columns: ['id', 'size_mm', 'note'],
      rows: [
        ['a', 1.5, 'first'],
        ['b', 2, null],
      ],
    });
    const picked = await callMock({ fields: ['note', 'id'], format: 'rows' });
    expect(structured(picked)).toMatchObject({
      items: {
        columns: ['note', 'id'],
        rows: [
          ['first', 'a'],
          [null, 'b'],
        ],
      },
      total: 40,
      truncated: true,
      nextOffset: 2,
      not_available: true,
    });
  });

  it('rejects unknown fields with INVALID_INPUT listing the valid names, before running', async () => {
    const handler = vi.fn(mockTool().handler);
    const tool = mockRegistry(mockTool({ handler })).get('mock_list')!;
    const result = await handleRegisteredToolCall(
      tool,
      mockContext(),
      { fields: ['id', 'size'] },
      undefined,
    );
    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({
      errorCode: ErrorCodes.INVALID_INPUT,
      details: { unknownFields: ['size'], validFields: ['id', 'size_mm', 'note'] },
    });
    expect(textBlocks(result)[0]).toContain('id, size_mm, note');
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a malformed format value', async () => {
    const result = await callMock({ format: 'csv' });
    expect(structured(result).errorCode).toBe(ErrorCodes.INVALID_INPUT);
  });

  it('refuses a misdeclared projection at registration', () => {
    expect(() => mockRegistry(mockTool({ listProjection: { listKey: 'total' } }))).toThrow(
      /not an array of objects/,
    );
    const ownFormat = mockTool({ inputSchema: z.object({ format: z.enum(['csv']).optional() }) });
    expect(() => mockRegistry(ownFormat)).toThrow(/cannot use listProjection/);
    expect(() => mockRegistry(mockTool({ confirmWrite: true }))).toThrow(/only read-only/);
    expect(() => mockRegistry(mockTool({ sideEffect: 'artifact-write' }))).toThrow(
      /only read-only/,
    );
  });

  it('advertises fields/format only on projectable tools', async () => {
    const { client } = await connectBuiltins();
    const { tools } = await client.listTools();
    const projectable = tools
      .filter((tool) => {
        const properties = (tool.inputSchema as { properties?: Json }).properties ?? {};
        return 'fields' in properties && 'format' in properties;
      })
      .map((tool) => tool.name)
      .sort();
    expect(projectable).toEqual(
      [
        'easyeda_drc_details',
        'easyeda_pcb_components',
        'easyeda_pcb_fills',
        'easyeda_pcb_pours',
        'easyeda_pcb_regions',
        'easyeda_pcb_tracks',
        'easyeda_pcb_vias',
        'easyeda_schematic_components',
        'easyeda_schematic_nets',
        'easyeda_schematic_wires',
      ].sort(),
    );
  });

  it('keeps not_available and the error of an unavailable PCB list when projected', async () => {
    const fixture = { ...defaultFixture(), failPcb: true };
    const { client } = await connectBuiltins({}, fixture);
    const result = await client.callTool({
      name: 'easyeda_pcb_components',
      arguments: { projectId: PROJECT, fields: ['designator'], format: 'rows' },
    });
    expect(result.isError).toBeFalsy();
    expect(structured(result)).toMatchObject({
      components: { columns: ['designator'], rows: [] },
      total: 0,
      not_available: true,
      error: 'No PCB document is focused',
    });
  });

  it('keeps DRC completeness, paging and units when projecting violations', async () => {
    const { client } = await connectBuiltins();
    const result = await client.callTool({
      name: 'easyeda_drc_details',
      arguments: { source: 'last', limit: 2, fields: ['index', 'position'] },
    });
    expect(result.isError).toBeFalsy();
    expect(structured(result)).toMatchObject({
      complete: false,
      passed: false,
      totalCount: 4,
      returned: 2,
      hasMore: true,
      violations: [
        { index: 0, position: { x: 0, y: 0 } },
        { index: 1, position: { x: 1, y: 1 } },
      ],
      units: { position: 'mil' },
    });
    expect((structured(result).incompleteReasons as string[]).join(' ')).toMatch(/COUNT_MISMATCH/);
  });
});

describe('projected results pass the advertised outputSchema through a real SDK client', () => {
  const calls: Array<[string, Json, string]> = [
    ['easyeda_pcb_components', { projectId: PROJECT }, 'designator'],
    ['easyeda_schematic_nets', { projectId: PROJECT, scope: 'focused' }, 'net_name'],
    ['easyeda_schematic_wires', { projectId: PROJECT, scope: 'focused' }, 'primitiveId'],
    ['easyeda_schematic_components', { projectId: PROJECT, scope: 'focused' }, 'reference'],
    ['easyeda_drc_details', { source: 'last' }, 'ruleName'],
  ];

  it.each(calls)('%s', async (name, args, field) => {
    const { client } = await connectBuiltins();
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === name)?.outputSchema).toBeDefined();
    for (const extra of [
      {},
      { fields: [field] },
      { format: 'rows' },
      { fields: [field], format: 'rows' },
    ]) {
      const result = await client.callTool({ name, arguments: { ...args, ...extra } });
      expect(
        result.isError,
        `${name} ${JSON.stringify(extra)} ${textBlocks(result)[0]}`,
      ).toBeFalsy();
      expect(JSON.parse(textBlocks(result)[0]!)).toEqual(structured(result));
    }
  });

  it('accepts every projected shape in the advertised schema of each projectable tool', () => {
    const registry = builtinRegistry();
    const context = mockContext();
    for (const tool of registry.getAllTools().filter((entry) => entry.listProjection)) {
      const schema = advertisedOutputSchema(tool, context) as z.ZodObject;
      const listKey = tool.listProjection!.listKey;
      const list = schema.shape[listKey]!;
      expect(list.safeParse([{}]).success, tool.name).toBe(true);
      expect(list.safeParse({ columns: ['a'], rows: [[null]] }).success, tool.name).toBe(true);
    }
  });
});

describe('server-side paging', () => {
  it('pages schematic nets with total and nextOffset', async () => {
    const { client } = await connectBuiltins();
    const first = structured(
      await client.callTool({
        name: 'easyeda_schematic_nets',
        arguments: { projectId: PROJECT, scope: 'focused' },
      }),
    );
    expect(first).toMatchObject({ total: 120, offset: 0, limit: 50, nextOffset: 50 });
    expect(first.nets).toHaveLength(50);
    const last = structured(
      await client.callTool({
        name: 'easyeda_schematic_nets',
        arguments: { projectId: PROJECT, scope: 'focused', offset: 100, limit: 200 },
      }),
    );
    expect(last).toMatchObject({ total: 120, offset: 100, nextOffset: null });
    expect((last.nets as Json[]).map((net) => net.net_name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `N${100 + i}`),
    );
    const tooLarge = await client.callTool({
      name: 'easyeda_schematic_nets',
      arguments: { projectId: PROJECT, limit: 201 },
    });
    expect(tooLarge.isError).toBe(true);
  });

  it('pages BOM entries with total_entries and nextOffset', async () => {
    const { client, call } = await connectBuiltins();
    const first = structured(
      await client.callTool({ name: 'easyeda_bom_generate', arguments: { projectId: PROJECT } }),
    );
    expect(first).toMatchObject({ total_entries: 230, offset: 0, limit: 100, nextOffset: 100 });
    expect(first.entries).toHaveLength(100);
    const last = structured(
      await client.callTool({
        name: 'easyeda_bom_generate',
        arguments: { projectId: PROJECT, offset: 200, limit: 500 },
      }),
    );
    expect(last).toMatchObject({ total_entries: 230, offset: 200, nextOffset: null });
    expect((last.entries as Json[])[0]).toMatchObject({ reference: 'R201' });
    expect(call).toHaveBeenCalledWith('bom.generate', {
      projectId: PROJECT,
      format: 'json',
      groupBy: 'value',
    });
  });

  it('keeps not_available on an unavailable page', async () => {
    const fixture = defaultFixture();
    const call = fakeBridge(fixture);
    call.mockRejectedValueOnce(new Error('no active project'));
    const client = await connect(builtinRegistry(), contextFor(call));
    const result = structured(
      await client.callTool({ name: 'easyeda_bom_generate', arguments: { projectId: PROJECT } }),
    );
    expect(result).toMatchObject({
      total_entries: 0,
      entries: [],
      nextOffset: null,
      not_available: true,
      error: 'no active project',
    });
  });
});
