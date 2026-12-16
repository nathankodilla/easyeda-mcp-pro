import { describe, expect, it, vi } from 'vitest';
import { registerBuiltinTools } from '../../../src/tools/register.js';
import { EnvSchema } from '../../../src/config/env.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import { ADMISSION_BLOCKERS, admissionRefusal, pcbWritesIn } from './pcb-admission-blockers.js';

// Review R7 #1: the extension resolves `pcb_X.m` and `PCB_X.m` to the same native class
// (withClassNameVariants), so admission and command-group denial must not depend on spelling.

function devContext(bridgeCall = vi.fn()): ToolContext {
  return {
    profile: 'dev',
    bridge: {
      connected: true,
      call: (method: string, params?: { path?: string }) =>
        method === 'api.call' && params?.path === 'DMT_SelectControl.getCurrentDocumentInfo'
          ? Promise.resolve({ result: { uuid: 'pcb-focused', documentType: 3 } })
          : bridgeCall(method, params),
    },
    config: EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' }),
  } as unknown as ToolContext;
}

function apiCallTool() {
  const registry = new ToolRegistry();
  registry.setProfile('dev');
  registerBuiltinTools(registry, EnvSchema.parse({ NODE_ENV: 'test', TOOL_PROFILE: 'dev' }));
  return registry.get('easyeda_api_call')!;
}

const SPELLINGS = ['PCB_PrimitiveLine.delete', 'pcb_PrimitiveLine.delete'];

describe('easyeda_api_call native class aliases', () => {
  describe.each(ADMISSION_BLOCKERS)('with the PCB occupied by %s', (_, block) => {
    it.each(SPELLINGS)('refuses confirmed %s before sending it', async (path) => {
      block('pcb-focused');
      const call = vi.fn();
      await admissionRefusal(() =>
        apiCallTool().handler(devContext(call), { path, args: ['line-1'], confirmWrite: true }),
      );
      expect(pcbWritesIn(call.mock.calls)).toEqual([]);
      expect(call).not.toHaveBeenCalled();
    });
  });

  it.each([
    'PCB_Document.beginCommandGroup',
    'pcb_Document.beginCommandGroup',
    'PCB_Document.commitCommandGroup',
    'pcb_Document.commitCommandGroup',
    'pcb_Document.rollbackCommandGroup',
  ])('refuses the server-tracked command-group call %s', async (path) => {
    const call = vi.fn();
    const result = await apiCallTool().handler(devContext(call), {
      path,
      args: [],
      confirmWrite: true,
    });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toMatch(/easyeda_pcb_command_group/);
    expect(call).not.toHaveBeenCalled();
  });

  it('admits and pins a lowercase PCB write and dispatches the canonical class', async () => {
    const call = vi.fn().mockResolvedValue({ path: 'PCB_PrimitiveLine.delete', result: true });
    const result = await apiCallTool().handler(devContext(call), {
      path: 'pcb_PrimitiveLine.delete',
      args: ['line-1'],
      confirmWrite: true,
    });
    expect(result).toMatchObject({ ok: true });
    expect(call).toHaveBeenCalledWith(
      'api.call',
      expect.objectContaining({ path: 'PCB_PrimitiveLine.delete', expectedPcbUuid: 'pcb-focused' }),
    );
  });
});
