#!/usr/bin/env tsx
/**
 * Opt-in LIVE bridge latency benchmark. Never run in CI or unit tests.
 *
 * Starts the real MCP server stack in-process (createServer + an in-memory MCP client), waits for
 * a running EasyEDA Pro bridge extension to connect, runs each scenario N times, and prints per
 * scenario: bridge calls and total/native/transport ms (p50/p95), taken from the
 * BRIDGE_TRACE_FILE trace (see docs/observability-budgets.md#measuring).
 *
 *   pnpm bench:live-bridge -- [--runs 5] [--scenarios pcb-components,schematic-nets]
 *   pnpm bench:live-bridge -- --allow-writes --project-name "<exact open project name>"
 *
 * Read scenarios run by default. Write scenarios (move a few PCB components with
 * easyeda_pcb_place_batch and move them back; create then delete schematic text) run only with
 * --allow-writes and --project-name matching the open project's name exactly, so they can only
 * touch a disposable project you chose. Writes clean up after themselves and report anything
 * that could not be cleaned up (exit code 1).
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { loadEnvConfig } from '../src/config/env.ts';
import { createServer, type McpServerInstance } from '../src/server/factory.ts';
import {
  formatMethodTable,
  formatScenarioTable,
  parseBridgeTrace,
  summarizeCallsByMethod,
  summarizeRuns,
  type ParsedBridgeTrace,
  type RunSample,
} from '../src/observability/bridge-trace-summary.ts';
import {
  listProjectPcbs,
  listProjectSchematicPages,
  readCurrentProjectUuid,
  readFocusedDocument,
} from '../src/tools/document-targeting.ts';

const READ_SCENARIOS = [
  'project-list',
  'pcb-components',
  'pcb-tracks',
  'schematic-components',
  'schematic-nets',
  'drc-details-page',
] as const;
const WRITE_SCENARIOS = ['pcb-place-batch', 'schematic-text'] as const;
const TOOL_TIMEOUT_MS = 600_000;
const MOVE_OFFSET_MIL = 50;
const POSITION_TOLERANCE = 0.01;

interface BenchOptions {
  runs: number;
  scenarios: string[];
  allowWrites: boolean;
  projectName?: string;
  connectTimeoutMs: number;
  traceFile?: string;
  components: number;
  texts: number;
}

interface ToolOutcome {
  failed: boolean;
  message?: string;
  data: Record<string, unknown>;
}

interface BenchEnv {
  client: Client;
  instance: McpServerInstance;
  cursor: TraceCursor;
  options: BenchOptions;
  projectId: string;
  samples: Map<string, RunSample[]>;
  errors: Map<string, string>;
  leftovers: string[];
  /** Domain of the document the bench focused last (focus switches are never timed). */
  focusedDomain?: DocumentDomain;
  /** Document UUID focused before the bench switched documents ('' when none). */
  originalFocus?: string;
}

type DocumentDomain = 'pcb' | 'schematic';

let interrupted = false;

function usage(): string {
  return [
    'Usage: pnpm bench:live-bridge -- [options]',
    '  --runs <n>                 runs per scenario (default 5)',
    `  --scenarios <a,b>          subset of: ${[...READ_SCENARIOS, ...WRITE_SCENARIOS].join(', ')}`,
    '  --connect-timeout-ms <n>   wait for the extension (default 120000)',
    '  --trace-file <path>        keep the trace here (default: a new temp file)',
    '  --allow-writes             also run write scenarios (requires --project-name)',
    '  --project-name <name>      exact name of the open disposable project',
    '  --components <n>           PCB components to move per run (default 3, max 64)',
    '  --texts <n>                schematic texts to create/delete per run (default 5, max 100)',
  ].join('\n');
}

function intArg(name: string, value: string | undefined, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function applyArg(options: BenchOptions, arg: string, value: string | undefined): boolean {
  switch (arg) {
    case '--runs':
      options.runs = intArg(arg, value, 1, 1000);
      return true;
    case '--scenarios':
      options.scenarios = (value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      return true;
    case '--connect-timeout-ms':
      options.connectTimeoutMs = intArg(arg, value, 1000, 3_600_000);
      return true;
    case '--trace-file':
      options.traceFile = value ? resolve(value) : undefined;
      return true;
    case '--project-name':
      options.projectName = value;
      return true;
    case '--components':
      options.components = intArg(arg, value, 1, 64);
      return true;
    case '--texts':
      options.texts = intArg(arg, value, 1, 100);
      return true;
    default:
      throw new Error(`Unknown argument ${arg}.\n${usage()}`);
  }
}

function validateOptions(options: BenchOptions, explicitScenarios: boolean): BenchOptions {
  if (options.allowWrites && !options.projectName) {
    throw new Error('--allow-writes requires --project-name "<exact open project name>".');
  }
  if (options.projectName !== undefined && !options.allowWrites) {
    throw new Error('--project-name only applies together with --allow-writes.');
  }
  const known = new Set<string>([...READ_SCENARIOS, ...WRITE_SCENARIOS]);
  const unknown = options.scenarios.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`Unknown scenarios: ${unknown.join(', ')}`);
  if (!explicitScenarios) {
    options.scenarios = options.allowWrites
      ? [...READ_SCENARIOS, ...WRITE_SCENARIOS]
      : [...READ_SCENARIOS];
  }
  const writes = options.scenarios.filter((name) => isWriteScenario(name));
  if (writes.length > 0 && !options.allowWrites) {
    throw new Error(`Write scenarios (${writes.join(', ')}) require --allow-writes.`);
  }
  return options;
}

function parseArgs(argv: readonly string[]): BenchOptions | undefined {
  const options: BenchOptions = {
    runs: 5,
    scenarios: [],
    allowWrites: false,
    connectTimeoutMs: 120_000,
    components: 3,
    texts: 5,
  };
  let explicitScenarios = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') return undefined;
    if (arg === '--allow-writes') {
      options.allowWrites = true;
      continue;
    }
    explicitScenarios ||= arg === '--scenarios';
    applyArg(options, arg, argv[index + 1]);
    index += 1;
  }
  return validateOptions(options, explicitScenarios);
}

function isWriteScenario(name: string): boolean {
  return (WRITE_SCENARIOS as readonly string[]).includes(name);
}

/** Reads only the trace lines appended since the previous read. */
class TraceCursor {
  private offset = 0;
  readonly all: ParsedBridgeTrace = { calls: [], invocations: [], invalidLines: 0 };

  constructor(readonly file: string) {}

  readNew(): ParsedBridgeTrace {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.file);
    } catch {
      return { calls: [], invocations: [], invalidLines: 0 };
    }
    const fresh = parseBridgeTrace(bytes.subarray(this.offset).toString('utf8'));
    this.offset = bytes.length;
    this.all.calls.push(...fresh.calls);
    this.all.invocations.push(...fresh.invocations);
    this.all.invalidLines += fresh.invalidLines;
    return fresh;
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = recordOf(content.find((item) => recordOf(item).type === 'text')).text;
  return typeof text === 'string' ? text.slice(0, 300) : undefined;
}

function outcomeOf(result: Record<string, unknown>): ToolOutcome {
  const data = recordOf(result.structuredContent);
  const failed = result.isError === true || data.not_available === true || data.success === false;
  const message =
    (typeof data.error === 'string' ? data.error : undefined) ??
    (failed ? firstText(result.content) : undefined);
  return { failed, message, data };
}

async function callTool(env: BenchEnv, name: string, args: Record<string, unknown>) {
  const result = await env.client.callTool({ name, arguments: args }, { timeout: TOOL_TIMEOUT_MS });
  return outcomeOf(recordOf(result));
}

/** One tool call measured end to end and joined with the trace lines it produced. */
async function measured(
  env: BenchEnv,
  label: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  env.cursor.readNew();
  const startedAt = performance.now();
  const outcome = await callTool(env, name, args);
  const totalMs = performance.now() - startedAt;
  const invocations = env.cursor.readNew().invocations;
  const sum = (pick: (record: (typeof invocations)[number]) => number) =>
    invocations.reduce((total, record) => total + pick(record), 0);
  const sample: RunSample = {
    ok: !outcome.failed,
    bridgeCalls: sum((record) => record.bridgeCalls),
    totalMs,
    nativeMs: sum((record) => record.nativeMs),
    transportMs: sum((record) => record.transportMs),
    callsWithoutNative: sum((record) => record.callsWithoutNative),
  };
  const samples = env.samples.get(label) ?? [];
  samples.push(sample);
  env.samples.set(label, samples);
  if (outcome.failed && !env.errors.has(label)) {
    env.errors.set(label, outcome.message ?? 'tool reported failure');
  }
  return outcome;
}

function readScenarioCall(env: BenchEnv, name: string): [string, Record<string, unknown>] {
  switch (name) {
    case 'project-list':
      return ['easyeda_project_list', {}];
    case 'pcb-components':
      return ['easyeda_pcb_components', { projectId: env.projectId, limit: 200 }];
    case 'pcb-tracks':
      return ['easyeda_pcb_tracks', { projectId: env.projectId, limit: 200 }];
    case 'schematic-components':
      return ['easyeda_schematic_components', { projectId: env.projectId, limit: 500 }];
    case 'schematic-nets':
      return ['easyeda_schematic_nets', { projectId: env.projectId }];
    default:
      return ['easyeda_drc_details', { source: 'last', limit: 100, offset: 0 }];
  }
}

async function runReadScenario(env: BenchEnv, name: string): Promise<void> {
  const [tool, args] = readScenarioCall(env, name);
  for (let run = 0; run < env.options.runs && !interrupted; run += 1) {
    await measured(env, `${name} (${tool})`, tool, args);
  }
}

interface ActiveProject {
  projectId: string;
  name: string;
}

async function activeProject(env: BenchEnv): Promise<ActiveProject> {
  const { data, failed, message } = await callTool(env, 'easyeda_project_list', {});
  if (failed) throw new Error(`easyeda_project_list failed: ${message ?? 'unknown error'}`);
  const projects = Array.isArray(data.projects) ? data.projects.map(recordOf) : [];
  const active =
    projects.find((project) => project.active === true) ??
    projects.find((project) => project.projectId === data.activeProjectId);
  if (typeof active?.projectId !== 'string' || typeof active.name !== 'string') {
    throw new Error('No active EasyEDA project was reported; open a project first.');
  }
  return { projectId: active.projectId, name: active.name };
}

/** Writes only ever touch the project the user named, re-checked before every write scenario. */
async function assertWritableProject(env: BenchEnv): Promise<void> {
  const project = await activeProject(env);
  if (project.name !== env.options.projectName || project.projectId !== env.projectId) {
    throw new Error(
      `Refusing writes: the open project is "${project.name}" (${project.projectId}), ` +
        `not "${env.options.projectName ?? ''}" (${env.projectId}).`,
    );
  }
}

interface Placement {
  primitiveId: string;
  x: number;
  y: number;
  rotation?: number;
}

function placementOf(component: Record<string, unknown>): Placement | undefined {
  const { primitiveId, x, y, rotation, locked } = component;
  if (typeof primitiveId !== 'string' || typeof x !== 'number' || typeof y !== 'number') {
    return undefined;
  }
  if (locked === true) return undefined;
  return typeof rotation === 'number' ? { primitiveId, x, y, rotation } : { primitiveId, x, y };
}

async function listPlacements(env: BenchEnv): Promise<Map<string, Placement>> {
  const { data, failed, message } = await callTool(env, 'easyeda_pcb_components', {
    projectId: env.projectId,
    limit: 200,
  });
  if (failed) throw new Error(`easyeda_pcb_components failed: ${message ?? 'unknown error'}`);
  const components = Array.isArray(data.components) ? data.components.map(recordOf) : [];
  const placements = new Map<string, Placement>();
  for (const component of components) {
    const placement = placementOf(component);
    if (placement) placements.set(placement.primitiveId, placement);
  }
  return placements;
}

function placeArgs(placements: readonly Placement[]): Record<string, unknown> {
  return { mode: 'apply', placements, confirmWrite: true };
}

function displaced(original: Placement, current: Placement | undefined): boolean {
  return (
    current === undefined ||
    Math.abs(current.x - original.x) > POSITION_TOLERANCE ||
    Math.abs(current.y - original.y) > POSITION_TOLERANCE
  );
}

async function stillDisplaced(env: BenchEnv, originals: readonly Placement[]) {
  const current = await listPlacements(env);
  return originals.filter((original) => displaced(original, current.get(original.primitiveId)));
}

/** Verify by read-back; re-place only what is still displaced (at most twice). */
async function restorePlacements(env: BenchEnv, originals: readonly Placement[]): Promise<void> {
  let remaining: readonly Placement[] = originals;
  try {
    remaining = await stillDisplaced(env, originals);
    for (let attempt = 0; attempt < 2 && remaining.length > 0; attempt += 1) {
      await callTool(env, 'easyeda_pcb_place_batch', placeArgs(remaining));
      remaining = await stillDisplaced(env, remaining);
    }
  } catch (error) {
    env.leftovers.push(`PCB restore could not be verified: ${String(error)}`);
  }
  for (const original of remaining) {
    env.leftovers.push(
      `PCB component ${original.primitiveId} may not be at its original (${original.x}, ${original.y}).`,
    );
  }
}

async function runPcbPlaceScenario(env: BenchEnv): Promise<void> {
  await assertWritableProject(env);
  const originals = [...(await listPlacements(env)).values()].slice(0, env.options.components);
  if (originals.length === 0) {
    env.errors.set('pcb-place-batch', 'No unlocked PCB components with positions were listed.');
    return;
  }
  const label = `pcb-place-batch move ${originals.length} (easyeda_pcb_place_batch)`;
  const restoreLabel = `pcb-place-batch restore ${originals.length} (easyeda_pcb_place_batch)`;
  const moved = originals.map((item) => ({ ...item, x: item.x + MOVE_OFFSET_MIL }));
  try {
    for (let run = 0; run < env.options.runs && !interrupted; run += 1) {
      const move = await measured(env, label, 'easyeda_pcb_place_batch', placeArgs(moved));
      if (move.failed) break;
      const back = await measured(
        env,
        restoreLabel,
        'easyeda_pcb_place_batch',
        placeArgs(originals),
      );
      if (back.failed) break;
    }
  } finally {
    await restorePlacements(env, originals);
  }
}

/**
 * Bench text goes in the top-left of the default A4 frame (1170 x 825, bottom-left origin, title
 * block bottom-right), ten per row, so anything left behind is visible on the sheet.
 */
function textOperations(tag: string, count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    operationId: `bench-text-${index}`,
    action: 'create',
    primitiveKind: 'text',
    x: 100 + (index % 10) * 100,
    y: Math.max(100, 750 - Math.floor(index / 10) * 30),
    content: `${tag}_${index}`,
    color: '#000000',
    fontName: 'Arial',
    fontSize: 12,
    alignMode: 3,
  }));
}

function createdIds(data: Record<string, unknown>): string[] {
  const results = Array.isArray(data.results) ? data.results.map(recordOf) : [];
  return results
    .filter((item) => item.status === 'applied' && typeof item.primitive_id === 'string')
    .map((item) => item.primitive_id as string);
}

/**
 * The extension deletes schematic text only on this EasyEDA Pro runtime, one text per request
 * (refuseUnpersistedTextDeletion). On any other runtime the bench could create text it cannot
 * remove, so the scenario refuses to start there.
 */
const TEXT_DELETE_RUNTIMES = new Set(['4.1.105', '4.1.128']);

function deleteArgs(projectId: string, primitiveId: string): Record<string, unknown> {
  return {
    projectId,
    confirmWrite: true,
    operations: [{ operationId: 'bench-delete-0', action: 'delete', primitiveId }],
  };
}

function assertTextDeletable(env: BenchEnv): void {
  const version = env.instance.bridge.easyedaVersion;
  if (version === undefined || !TEXT_DELETE_RUNTIMES.has(version)) {
    throw new Error(
      `Skipped: the extension deletes schematic text only on EasyEDA Pro ${[...TEXT_DELETE_RUNTIMES].join(' and ')} ` +
        `(this is ${version ?? 'an unknown version'}), so created text could not be cleaned up.`,
    );
  }
}

async function textIdsPresent(env: BenchEnv, ids: readonly string[]): Promise<string[]> {
  const listed = recordOf(
    await env.instance.bridge.call('schematic.listPrimitiveIds', { primitiveKind: 'text' }),
  ).primitiveIds;
  const present = new Set(Array.isArray(listed) ? listed : []);
  return ids.filter((id) => present.has(id));
}

/** Verify by read-back; delete whatever bench text is still present (once more). */
async function cleanUpTexts(env: BenchEnv, ids: readonly string[]): Promise<void> {
  let remaining: readonly string[] = ids;
  try {
    remaining = await textIdsPresent(env, ids);
    for (const id of remaining) {
      await callTool(env, 'easyeda_schematic_batch_write', deleteArgs(env.projectId, id));
    }
    if (remaining.length > 0) remaining = await textIdsPresent(env, remaining);
  } catch (error) {
    env.leftovers.push(`Schematic text cleanup could not be verified: ${String(error)}`);
  }
  for (const id of remaining) env.leftovers.push(`Schematic text ${id} may still exist.`);
}

async function runSchematicTextScenario(env: BenchEnv): Promise<void> {
  await assertWritableProject(env);
  assertTextDeletable(env);
  const count = env.options.texts;
  const created: string[] = [];
  try {
    for (let run = 0; run < env.options.runs && !interrupted; run += 1) {
      const create = await measured(
        env,
        `schematic-text create ${count} (easyeda_schematic_batch_write)`,
        'easyeda_schematic_batch_write',
        {
          projectId: env.projectId,
          confirmWrite: true,
          operations: textOperations(`MCP_BENCH_${Date.now()}`, count),
        },
      );
      const ids = createdIds(create.data);
      created.push(...ids);
      if (create.failed || ids.length === 0) break;
      let removalFailed = false;
      for (const id of ids) {
        const removal = await measured(
          env,
          'schematic-text delete 1 (easyeda_schematic_batch_write)',
          'easyeda_schematic_batch_write',
          deleteArgs(env.projectId, id),
        );
        removalFailed ||= removal.failed;
        if (removalFailed) break;
      }
      if (removalFailed) break;
    }
  } finally {
    if (created.length > 0) await cleanUpTexts(env, created);
  }
}

function scenarioDomain(name: string): DocumentDomain | undefined {
  if (name.startsWith('pcb-')) return 'pcb';
  if (name.startsWith('schematic-')) return 'schematic';
  return undefined;
}

async function activateDocument(env: BenchEnv, documentId: string): Promise<void> {
  const { failed, message } = await callTool(env, 'easyeda_document_activate', {
    projectId: env.projectId,
    documentId,
  });
  if (failed) throw new Error(`Could not focus document ${documentId}: ${message ?? 'failed'}`);
}

/**
 * PCB and schematic tools read the focused document, so focus the project's first PCB or
 * schematic page before a scenario of that domain. Untimed: measured() skips its trace lines.
 */
async function focusDomain(env: BenchEnv, domain: DocumentDomain): Promise<void> {
  if (env.focusedDomain === domain) return;
  const ctx = env.instance.context;
  env.originalFocus ??= (await readFocusedDocument(ctx))?.uuid ?? '';
  const projectUuid = (await readCurrentProjectUuid(ctx)) ?? env.projectId;
  const documents =
    domain === 'pcb'
      ? await listProjectPcbs(ctx, projectUuid)
      : await listProjectSchematicPages(ctx);
  const target = documents[0];
  if (target === undefined) throw new Error(`The open project has no ${domain} document.`);
  console.error(`Focusing ${domain} document "${target.name}" (untimed)...`);
  await activateDocument(env, target.uuid);
  env.focusedDomain = domain;
}

async function restoreOriginalFocus(env: BenchEnv): Promise<void> {
  if (!env.originalFocus || env.focusedDomain === undefined) return;
  await activateDocument(env, env.originalFocus).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`WARNING: could not re-focus the original tab: ${reason}`);
  });
}

async function runScenario(env: BenchEnv, name: string): Promise<void> {
  try {
    const domain = scenarioDomain(name);
    if (domain !== undefined) await focusDomain(env, domain);
    if (name === 'pcb-place-batch') await runPcbPlaceScenario(env);
    else if (name === 'schematic-text') await runSchematicTextScenario(env);
    else await runReadScenario(env, name);
  } catch (error) {
    env.errors.set(name, error instanceof Error ? error.message : String(error));
  }
}

async function waitForBridge(instance: McpServerInstance, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  console.error(`Waiting up to ${timeoutMs} ms for the EasyEDA bridge extension to connect...`);
  while (!instance.context.bridge.connected) {
    if (Date.now() > deadline || interrupted) {
      throw new Error('The EasyEDA bridge extension did not connect; is EasyEDA Pro running?');
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
}

function report(env: BenchEnv, tracePath: string): void {
  const summaries = [...env.samples].map(([label, samples]) => summarizeRuns(label, samples));
  console.log(`\nLive bridge benchmark: ${env.options.runs} run(s) per scenario.`);
  console.log('total = MCP client round trip; native = time inside EasyEDA; transport = the rest');
  console.log('of each bridge round trip (summed over the bridge calls of one run).\n');
  console.log(summaries.length > 0 ? formatScenarioTable(summaries) : '(no scenario ran)');
  console.log('\nPer bridge method (all calls in this session):');
  console.log(formatMethodTable(summarizeCallsByMethod(env.cursor.all.calls)));
  for (const [label, message] of env.errors) console.log(`\nERROR ${label}: ${message}`);
  if (env.leftovers.length > 0) {
    console.log('\nCOULD NOT CLEAN UP (check the project manually):');
    for (const leftover of env.leftovers) console.log(`  - ${leftover}`);
  }
  console.log(`\nTrace: ${tracePath}`);
  console.log(`Summarize again: pnpm exec tsx scripts/summarize-bridge-trace.mts "${tracePath}"`);
}

function prepareEnvironment(options: BenchOptions): string {
  const tracePath =
    options.traceFile ?? join(mkdtempSync(join(tmpdir(), 'easyeda-bridge-bench-')), 'trace.jsonl');
  if (!isAbsolute(tracePath)) throw new Error('--trace-file must resolve to an absolute path.');
  process.env.BRIDGE_TRACE_FILE = tracePath;
  process.env.TOOL_PROFILE = 'full';
  process.env.LOG_LEVEL ??= 'warn';
  return tracePath;
}

async function connectClient(instance: McpServerInstance): Promise<Client> {
  const client = new Client({ name: 'live-bridge-bench', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await instance.server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function bench(options: BenchOptions): Promise<number> {
  const tracePath = prepareEnvironment(options);
  const config = loadEnvConfig();
  if (config.MCP_BRIDGE_BACKEND === 'remote_relay') {
    throw new Error(
      'The live bench measures the local bridge; unset MCP_BRIDGE_BACKEND=remote_relay.',
    );
  }
  const instance = await createServer(config);
  const client = await connectClient(instance);
  const env: BenchEnv = {
    client,
    instance,
    cursor: new TraceCursor(tracePath),
    options,
    projectId: '',
    samples: new Map(),
    errors: new Map(),
    leftovers: [],
  };
  try {
    await waitForBridge(instance, options.connectTimeoutMs);
    if (instance.context.bridge.bridgeRole === 'follower') {
      console.error(
        'WARNING: another MCP server owns the EasyEDA bridge; calls are relayed and carry no ' +
          'native timing. Close other EasyEDA MCP servers for a native/transport split.',
      );
    }
    env.projectId = (await activeProject(env)).projectId;
    for (const name of options.scenarios) {
      if (interrupted) break;
      console.error(`Running ${name}...`);
      await runScenario(env, name);
    }
    await restoreOriginalFocus(env);
    env.cursor.readNew();
    report(env, tracePath);
  } finally {
    await client.close().catch(() => undefined);
    await instance.shutdown().catch(() => undefined);
  }
  return env.leftovers.length > 0 || env.errors.size > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  if (process.env.CI) {
    console.error('live-bridge-bench refuses to run in CI: it needs a live EasyEDA Pro session.');
    return 2;
  }
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.log(usage());
    return 0;
  }
  process.once('SIGINT', () => {
    interrupted = true;
    console.error('Interrupted: finishing the current step, then cleaning up...');
  });
  return bench(options);
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
