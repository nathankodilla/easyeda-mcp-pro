import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeManager } from '../../../src/bridge/manager.js';
import { EnvSchema } from '../../../src/config/env.js';
import { SERVER_VERSION } from '../../../src/config/version.js';
import {
  setBridgeTraceSink,
  traceToolInvocation,
  type BridgeCallTraceRecord,
  type BridgeTraceRecord,
} from '../../../src/observability/index.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  setBridgeTraceSink(undefined);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-trace-manager-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A connected manager plus a fake extension socket that answers with `reply`. */
async function connectedBridge(
  traceFile: string,
  reply: (request: { id: string; method: string }) => Record<string, unknown> | undefined,
) {
  const config = EnvSchema.parse({
    NODE_ENV: 'test',
    BRIDGE_WAIT_FOR_EDA_MS: 0,
    BRIDGE_HOST: '127.0.0.1',
    BRIDGE_PORT_SCAN: String(await freePort()),
    DATA_DIR: tempDir(),
    BRIDGE_TRACE_FILE: traceFile,
  });
  const manager = new BridgeManager(config);
  cleanups.push(() => manager.disconnect('test cleanup'));
  await manager.connect();
  const socket = new WebSocket(`ws://127.0.0.1:${manager.activePort}`);
  cleanups.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const hello = new Promise((resolve) => socket.once('message', resolve));
  socket.send(
    JSON.stringify({
      type: 'handshake',
      protocol: 'easyeda-mcp-pro.bridge',
      protocolVersion: '1.0.0',
      clientName: 'easyeda-mcp-pro',
      extensionVersion: SERVER_VERSION,
    }),
  );
  await hello;
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as { id: string; type: string; method: string };
    if (message.type !== 'request') return;
    const response = reply(message);
    if (response) socket.send(JSON.stringify({ id: message.id, type: 'response', ...response }));
  });
  return manager;
}

function readTrace(file: string): BridgeTraceRecord[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as BridgeTraceRecord);
}

describe('BridgeManager bridge trace', () => {
  it('records method, tool, bytes, round trip, native and transport time per call', async () => {
    const traceFile = join(tempDir(), 'trace.jsonl');
    const manager = await connectedBridge(traceFile, (request) => ({
      ok: true,
      result: { components: [], method: request.method },
      durationMs: 3,
      nativeMs: 2.5,
    }));

    const result = await traceToolInvocation('easyeda_pcb_components', () =>
      manager.call('pcb.listComponents', { projectId: 'p1', limit: 100, offset: 0 }),
    );
    expect(result).toEqual({ components: [], method: 'pcb.listComponents' });

    const [call, invocation] = readTrace(traceFile);
    expect(call).toMatchObject({
      type: 'bridge_call',
      method: 'pcb.listComponents',
      tool: 'easyeda_pcb_components',
      path: 'direct',
      nativeMs: 2.5,
      nativeSource: 'extension',
      outcome: 'ok',
    });
    const record = call as BridgeCallTraceRecord;
    expect(record.requestBytes).toBeGreaterThan(40);
    expect(record.responseBytes).toBeGreaterThan(40);
    expect(record.transportMs).toBeCloseTo(Math.max(0, record.roundTripMs - 2.5), 3);
    expect(invocation).toMatchObject({
      type: 'tool_invocation',
      tool: 'easyeda_pcb_components',
      bridgeCalls: 1,
      nativeMs: 2.5,
      callsWithoutNative: 0,
    });
  });

  it('tolerates responses from extensions that send no nativeMs', async () => {
    const traceFile = join(tempDir(), 'trace.jsonl');
    let sendDuration = true;
    const manager = await connectedBridge(traceFile, () =>
      sendDuration ? { ok: true, result: 1, durationMs: 1 } : { ok: true, result: 2 },
    );

    await expect(manager.call('system.getStatus', {})).resolves.toBe(1);
    sendDuration = false;
    await expect(manager.call('system.getStatus', {})).resolves.toBe(2);

    const [legacy, bare] = readTrace(traceFile) as BridgeCallTraceRecord[];
    expect(legacy).toMatchObject({ tool: null, nativeMs: 1, nativeSource: 'durationMs' });
    expect(bare).toMatchObject({ nativeMs: null, transportMs: null, nativeSource: null });
    expect(bare?.roundTripMs).toBeGreaterThanOrEqual(0);
  });

  it('records error and timeout outcomes', async () => {
    const traceFile = join(tempDir(), 'trace.jsonl');
    const manager = await connectedBridge(traceFile, (request) =>
      request.method === 'pcb.listTracks'
        ? undefined
        : {
            ok: false,
            error: { code: 'EASYEDA_API_ERROR', message: 'nope', suggestion: '' },
            durationMs: 0,
            nativeMs: 0.5,
          },
    );

    await expect(manager.call('pcb.listVias', {})).rejects.toThrow('nope');
    await expect(manager.call('pcb.listTracks', {}, { timeoutMs: 30 })).rejects.toThrow(
      /timed out/,
    );

    const records = readTrace(traceFile) as BridgeCallTraceRecord[];
    expect(records.map((record) => [record.method, record.outcome])).toEqual([
      ['pcb.listVias', 'error'],
      ['pcb.listTracks', 'timeout'],
    ]);
    expect(records[1]).toMatchObject({ nativeMs: null, responseBytes: null });
  });
});
