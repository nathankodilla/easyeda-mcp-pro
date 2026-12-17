#!/usr/bin/env node
/**
 * Measure the MCP token surface: tools/list size per profile and the size of representative
 * tool results, through a real MCP SDK client over InMemoryTransport with a fake bridge that
 * returns deterministic fixture data. Character counts are a proxy for tokens.
 *
 * Usage: pnpm measure:tokens [--json]
 * Result-content and output-schema modes come from MCP_RESULT_CONTENT and
 * MCP_ADVERTISE_OUTPUT_SCHEMAS, exactly as the server reads them.
 */
import process from 'node:process';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { EnvSchema } from '../src/config/env.js';
import { type ToolProfile } from '../src/config/profiles.js';
import { registerBuiltinTools } from '../src/tools/register.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { type ToolContext } from '../src/tools/types.js';

type Json = Record<string, unknown>;

const PROJECT_ID = 'proj-measure';
const PCB_UUID = 'pcb-measure';

function pcbComponent(i: number): Json {
  return {
    primitiveId: `e${1000 + i}`,
    designator: `R${i + 1}`,
    footprintName: 'R0603',
    footprintUuid: `fp-${(i % 7).toString().padStart(30, '0')}`,
    footprintLibraryUuid: 'lib-0000000000000000000000000000',
    deviceName: '10k 1% 0603',
    x: 1000 + i * 25,
    y: 2000 - i * 12.5,
    rotation: (i % 4) * 90,
    layer: 1,
    locked: false,
  };
}

function schematicNet(i: number): Json {
  return {
    netName: i === 0 ? 'GND' : `NET_${i}`,
    nodes: [0, 1, 2, 3].map((n) => ({ component: `U${(i + n) % 9}`, pin: String(n + 1) })),
  };
}

function drcViolation(i: number): Json {
  return {
    ruleName: 'Safe Spacing',
    errorType: 'Track-Track',
    explanation: 'Clearance below rule minimum',
    layerIds: [1],
    position: { x: 100 + i, y: 200 + i },
    obj1: `track-${i}`,
    obj1Type: 'Track',
    obj2: `track-${i + 1}`,
    obj2Type: 'Track',
    minDistance: 6,
    clearance: 4,
    globalIndex: `g${i}`,
  };
}

const FIXTURES = {
  components: Array.from({ length: 100 }, (_, i) => pcbComponent(i)),
  nets: Array.from({ length: 50 }, (_, i) => schematicNet(i)),
  violations: Array.from({ length: 100 }, (_, i) => drcViolation(i)),
};

function apiCall(params: Json): unknown {
  const path = params.path;
  if (path === 'DMT_SelectControl.getCurrentDocumentInfo') {
    return { result: { documentType: 3, uuid: PCB_UUID } };
  }
  if (path === 'PCB_Drc.checkDetailed' || path === 'PCB_Drc.getDrcResult') {
    const violations = FIXTURES.violations;
    return {
      result: { state: 'failed', totalCount: violations.length, failedItems: 0, violations },
    };
  }
  throw new Error(`fake bridge: unexpected api.call ${String(path)}`);
}

function fakeBridgeCall(method: string, params: unknown): unknown {
  const input = (params ?? {}) as Json;
  if (method === 'api.call') return apiCall(input);
  if (method === 'pcb.listComponents') {
    const offset = Number(input.offset ?? 0);
    const limit = Number(input.limit ?? 100);
    const items = FIXTURES.components.slice(offset, offset + limit);
    return { total: FIXTURES.components.length, items };
  }
  if (method === 'schematic.listNets') return FIXTURES.nets;
  throw new Error(`fake bridge: unexpected ${method}`);
}

function measurementContext(profile: ToolProfile, env: Json): ToolContext {
  const config = EnvSchema.parse({ NODE_ENV: 'test', ...env });
  return {
    profile,
    bridge: {
      connected: true,
      call: (async (method: string, params?: unknown) =>
        fakeBridgeCall(method, params)) as ToolContext['bridge']['call'],
    },
    config: {
      bridgeTimeoutMs: 15_000,
      artifactDir: '.easyeda-mcp-pro/artifacts',
      bridgeHost: '127.0.0.1',
      bridgePort: 49620,
      ...config,
    },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  };
}

async function connect(profile: ToolProfile, env: Json) {
  const registry = new ToolRegistry();
  registry.setProfile(profile);
  registerBuiltinTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
  const server = new McpServer({ name: 'measure-token-surface', version: '1.0.0' });
  registry.registerAllOnServer(server, measurementContext(profile, env));
  const client = new Client({ name: 'measure-token-surface-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

interface ListMeasurement {
  profile: ToolProfile;
  tools: number;
  chars: number;
  outputSchemaChars: number;
  targetingControlChars: number;
}

const TARGETING_CONTROLS = [
  'targetDocumentUuid',
  'restoreFocus',
  'expectedPcbUuid',
  'expectedSchematicPageUuid',
];

function targetingChars(inputSchema: unknown): number {
  const properties = ((inputSchema ?? {}) as { properties?: Json }).properties ?? {};
  return TARGETING_CONTROLS.reduce(
    (sum, key) => sum + (key in properties ? JSON.stringify({ [key]: properties[key] }).length : 0),
    0,
  );
}

async function measureList(profile: ToolProfile, env: Json): Promise<ListMeasurement> {
  const session = await connect(profile, env);
  try {
    const { tools } = await session.client.listTools();
    return {
      profile,
      tools: tools.length,
      chars: JSON.stringify(tools).length,
      outputSchemaChars: tools.reduce(
        (sum, tool) => sum + (tool.outputSchema ? JSON.stringify(tool.outputSchema).length : 0),
        0,
      ),
      targetingControlChars: tools.reduce((sum, tool) => sum + targetingChars(tool.inputSchema), 0),
    };
  } finally {
    await session.close();
  }
}

interface CallCase {
  label: string;
  profile: ToolProfile;
  name: string;
  args: Json;
  fields: string[];
}

const CALLS: CallCase[] = [
  {
    label: 'pcb components (100)',
    profile: 'core',
    name: 'easyeda_pcb_components',
    args: { projectId: PROJECT_ID },
    fields: ['designator', 'x', 'y', 'layer'],
  },
  {
    label: 'schematic nets (50)',
    profile: 'core',
    name: 'easyeda_schematic_nets',
    args: { projectId: PROJECT_ID, scope: 'focused' },
    fields: ['net_name', 'node_count'],
  },
  {
    label: 'drc details (100)',
    profile: 'full',
    name: 'easyeda_drc_details',
    args: { source: 'last' },
    fields: ['index', 'ruleName', 'position', 'obj1'],
  },
];

interface CallVariant {
  variant: string;
  extra: Json;
}

function variantsFor(call: CallCase): CallVariant[] {
  return [
    { variant: 'default', extra: {} },
    { variant: 'fields', extra: { fields: call.fields } },
    { variant: 'rows', extra: { format: 'rows' } },
    { variant: 'fields+rows', extra: { fields: call.fields, format: 'rows' } },
  ];
}

interface CallMeasurement {
  call: string;
  variant: string;
  supported: boolean;
  isError: boolean;
  resultChars: number;
  textChars: number;
  structuredChars: number;
}

function textChars(result: { content?: unknown }): number {
  const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
  return content.reduce(
    (sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0),
    0,
  );
}

async function measureCall(call: CallCase, env: Json): Promise<CallMeasurement[]> {
  const session = await connect(call.profile, env);
  try {
    const { tools } = await session.client.listTools();
    const listed = tools.find((tool) => tool.name === call.name);
    if (!listed) throw new Error(`${call.name} is not listed in profile ${call.profile}`);
    const properties = (listed.inputSchema as { properties?: Json }).properties ?? {};
    const out: CallMeasurement[] = [];
    for (const { variant, extra } of variantsFor(call)) {
      const supported = Object.keys(extra).every((key) => key in properties);
      const result = await session.client.callTool({
        name: call.name,
        arguments: { ...call.args, ...(supported ? extra : {}) },
      });
      out.push({
        call: call.label,
        variant,
        supported,
        isError: result.isError === true,
        resultChars: JSON.stringify(result).length,
        textChars: textChars(result),
        structuredChars: result.structuredContent
          ? JSON.stringify(result.structuredContent).length
          : 0,
      });
    }
    return out;
  } finally {
    await session.close();
  }
}

function modeEnv(): Json {
  const env: Json = {};
  for (const key of ['MCP_RESULT_CONTENT', 'MCP_ADVERTISE_OUTPUT_SCHEMAS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function printList(rows: ListMeasurement[]): void {
  console.log('tools/list (chars)');
  console.log('profile | tools | total | outputSchema | targeting controls');
  for (const row of rows) {
    console.log(
      `${row.profile} | ${row.tools} | ${row.chars} | ${row.outputSchemaChars} | ${row.targetingControlChars}`,
    );
  }
}

function printCalls(rows: CallMeasurement[]): void {
  console.log('\ntool results (chars of the full CallToolResult as received by the client)');
  console.log('call | variant | result | text | structuredContent');
  for (const row of rows) {
    const value = row.supported ? String(row.resultChars) : `n/a (${row.resultChars} unprojected)`;
    const error = row.isError ? ' [isError]' : '';
    console.log(
      `${row.call} | ${row.variant} | ${value}${error} | ${row.textChars} | ${row.structuredChars}`,
    );
  }
}

async function main(): Promise<void> {
  const env = modeEnv();
  const profiles: ToolProfile[] = ['core', 'pro', 'full'];
  const lists: ListMeasurement[] = [];
  for (const profile of profiles) lists.push(await measureList(profile, env));
  const calls: CallMeasurement[] = [];
  for (const call of CALLS) calls.push(...(await measureCall(call, env)));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ env, lists, calls }, null, 2));
    return;
  }
  console.log(`modes: ${JSON.stringify(env)}`);
  printList(lists);
  printCalls(calls);
}

await main();
