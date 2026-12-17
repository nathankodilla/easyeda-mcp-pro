import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EnvSchema } from '../../../src/config/env.js';
import {
  setBridgeTraceSink,
  startBridgeCallTrace,
  type BridgeTraceRecord,
} from '../../../src/observability/index.js';
import { handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';

afterEach(() => setBridgeTraceSink(undefined));

/** A bridge stand-in that traces each call the way BridgeManager does. */
function tracingBridgeCall(method: string): Promise<unknown> {
  startBridgeCallTrace(method, '{}')?.finish({ outcome: 'ok', nativeMs: 1 });
  return Promise.resolve({ ok: true });
}

const tool = {
  name: 'easyeda_trace_probe',
  title: 'Trace probe',
  description: 'Makes two bridge calls.',
  profile: 'core',
  evidence: ['inferred'],
  risk: 'low',
  confirmWrite: false,
  group: 'diagnostics',
  version: '1.0.0',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({}),
  outputSchema: z.object({ calls: z.number() }),
  handler: async (ctx: ToolContext) => {
    await ctx.bridge.call('system.getStatus', {});
    await ctx.bridge.call('project.list', {});
    return { calls: 2 };
  },
} as unknown as ToolDefinition;

describe('tool invocation attribution in the registry', () => {
  it('attributes bridge calls to the MCP tool that issued them', async () => {
    const records: BridgeTraceRecord[] = [];
    setBridgeTraceSink({
      write: (lines) => records.push(...lines.map((line) => JSON.parse(line))),
    });
    const context = {
      profile: 'core',
      bridge: { connected: true, call: tracingBridgeCall },
      config: EnvSchema.parse({ NODE_ENV: 'test' }),
    } as unknown as ToolContext;

    const response = await handleRegisteredToolCall(tool, context, {}, undefined);

    expect(response).toMatchObject({ structuredContent: { calls: 2 } });
    expect(records.map((record) => [record.type, record.tool])).toEqual([
      ['bridge_call', 'easyeda_trace_probe'],
      ['bridge_call', 'easyeda_trace_probe'],
      ['tool_invocation', 'easyeda_trace_probe'],
    ]);
    expect(records[2]).toMatchObject({ outcome: 'ok', bridgeCalls: 2, nativeMs: 2 });
  });
});
