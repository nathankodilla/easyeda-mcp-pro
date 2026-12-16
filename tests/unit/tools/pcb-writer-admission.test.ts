import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { registerPcbWriteTools } from '../../../src/tools/L1_pcb_write.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { EnvSchema } from '../../../src/config/env.js';
import { getOpenGroup, recordBegin } from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS, admissionRefusal, pcbWritesIn } from './pcb-admission-blockers.js';

const FOCUSED = 'pcb-focused';
const FOCUS_PATH = 'DMT_SelectControl.getCurrentDocumentInfo';

/** The ten one-call PCB writers and a confirmed apply for each (admitted before parsing). */
const ONE_CALL_WRITES: Array<[string, Record<string, unknown>]> = [
  ['easyeda_pcb_add_track', { confirmWrite: true }],
  ['easyeda_pcb_add_via', { confirmWrite: true }],
  ['easyeda_pcb_add_text', { confirmWrite: true }],
  ['easyeda_pcb_add_silkscreen_line', { confirmWrite: true }],
  ['easyeda_pcb_add_region', { confirmWrite: true }],
  ['easyeda_pcb_delete_component', { confirmWrite: true }],
  ['easyeda_pcb_modify_component', { confirmWrite: true, mode: 'apply' }],
  ['easyeda_pcb_place_batch', { confirmWrite: true, mode: 'apply' }],
  ['easyeda_pcb_place_component_group', { confirmWrite: true, mode: 'apply' }],
  ['easyeda_pcb_route_path_plan', { confirmWrite: true, mode: 'apply' }],
];

const viaInput = { x: 15, y: 15, outerDiameter: 24, holeSize: 12, confirmWrite: true };

/** Vias created so far: the pre-create baseline must not already hold the returned id. */
let createdVias: string[] = [];

function createVia(primitiveId: string) {
  createdVias.push(primitiveId);
  return { primitiveId };
}

/**
 * A verifiable read-back of the created via `via-<n>`: an unreadable read-back after a create
 * is an unknown outcome (settled with a dangling marker), which these admission tests avoid.
 */
function viaReadBack(method: string, params: { path?: string; args?: unknown[] } | undefined) {
  if (method === 'api.call' && params?.path === 'DMT_Project.getCurrentProjectInfo')
    return { result: { uuid: 'project-1' } };
  if (method === 'pcb.listVias') {
    const ids = [...createdVias];
    return {
      total: ids.length,
      items: ids.map((primitiveId) => ({
        primitiveId,
        net: '',
        x: 15,
        y: 15,
        holeDiameter: 12,
        diameter: 24,
      })),
    };
  }
  if (method === 'api.call' && params?.path === 'PCB_PrimitiveVia.get') {
    const state = { PrimitiveId: params.args?.[0], ViaType: 0, DesignRuleBlindViaName: null };
    return { result: { state } };
  }
  return undefined;
}

describe('shared PCB writer admission for one-call PCB writers', () => {
  let registry: ToolRegistry;
  let call: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;
  let focus: () => Promise<unknown>;

  beforeEach(() => {
    createdVias = [];
    registry = new ToolRegistry();
    registerPcbWriteTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
    focus = async () => ({ result: { uuid: FOCUSED, documentType: 3 } });
    call = vi.fn(async (method: string, params?: { path?: string; args?: unknown[] }) => {
      if (method === 'api.call' && params?.path === FOCUS_PATH) return focus();
      if (method === 'pcb.addVia') return createVia('via-1');
      return viaReadBack(method, params) ?? {};
    });
    ctx = {
      profile: 'full',
      bridge: { connected: true, call },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    } as unknown as ToolContext;
  });

  describe.each(ONE_CALL_WRITES)('%s', (name, input) => {
    it.each(ADMISSION_BLOCKERS)('is refused before any write while %s', async (_, block) => {
      block(FOCUSED);
      const before = getOpenGroup(FOCUSED);
      await admissionRefusal(() => registry.get(name)!.handler(ctx, input));
      // Only the focus read went out; the tracker state is unchanged.
      expect(call.mock.calls.map(([method, params]) => [method, params?.path])).toEqual([
        ['api.call', FOCUS_PATH],
      ]);
      expect(pcbWritesIn(call.mock.calls)).toEqual([]);
      expect(getOpenGroup(FOCUSED)).toEqual(before);
    });

    it('refuses not_attempted when the focused PCB cannot be read', async () => {
      focus = async () => {
        throw new Error('Bridge request timed out');
      };
      await expect(registry.get(name)!.handler(ctx, input)).rejects.toMatchObject({
        code: 'NO_FOCUSED_DOCUMENT',
        writeOutcome: 'not_attempted',
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(getOpenGroup(FOCUSED)).toBeUndefined();
    });
  });

  it('pins the focused PCB and guards the write with it when no pin is given', async () => {
    await registry.get('easyeda_pcb_add_via')!.handler(ctx, viaInput);
    expect(call).toHaveBeenCalledWith(
      'pcb.addVia',
      expect.objectContaining({ x: 15, y: 15, expectedPcbUuid: FOCUSED }),
    );
    expect(getOpenGroup(FOCUSED)).toBeUndefined();
  });

  it('uses a caller pin without reading focus, and joins the open user group', async () => {
    recordBegin('pcb-pinned', 'g-user', 'user group', 'external');
    await registry
      .get('easyeda_pcb_add_via')!
      .handler(ctx, { ...viaInput, expectedPcbUuid: 'pcb-pinned' });
    expect(call.mock.calls.some(([, params]) => params?.path === FOCUS_PATH)).toBe(false);
    expect(call).toHaveBeenCalledWith(
      'pcb.addVia',
      expect.objectContaining({ expectedPcbUuid: 'pcb-pinned' }),
    );
    expect(getOpenGroup('pcb-pinned')).toMatchObject({ groupId: 'g-user', state: 'open' });
  });

  it('leaves a dangling marker before release when the write times out', async () => {
    call.mockImplementation(
      async (method: string, params?: { path?: string; args?: unknown[] }) => {
        if (method === 'api.call' && params?.path === FOCUS_PATH) return focus();
        if (method === 'pcb.addVia') throw new Error('Bridge request timed out');
        return viaReadBack(method, params) ?? {};
      },
    );
    // add_via reports the timeout itself; the tracked request makes the outcome ambiguous.
    const out = await registry.get('easyeda_pcb_add_via')!.handler(ctx, viaInput);
    expect(out).toMatchObject({
      success: false,
      error: expect.stringMatching(/timed out.* COMMAND_GROUP_DANGLING: /),
    });
    expect(getOpenGroup(FOCUSED)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
    // The next writer on that PCB is refused before anything is sent.
    call.mockClear();
    await admissionRefusal(() => registry.get('easyeda_pcb_add_track')!.handler(ctx, viaInput));
    expect(pcbWritesIn(call.mock.calls)).toEqual([]);
  });

  it.each([
    [false, 'not_attempted', undefined],
    [true, 'unknown', 'dangling'],
    [undefined, 'unknown', 'dangling'],
  ])(
    'a write gate refusal with nativeWriteDispatched=%s is %s (marker: %s)',
    async (dispatched, outcome, marker) => {
      call.mockImplementation(
        async (method: string, params?: { path?: string; args?: unknown[] }) => {
          if (method === 'api.call' && params?.path === FOCUS_PATH) return focus();
          if (method === 'pcb.addVia') {
            throw Object.assign(new Error('Refusing pcb.addVia: focus moved'), {
              code: 'TARGET_CONTEXT_CHANGED',
              data: dispatched === undefined ? undefined : { nativeWriteDispatched: dispatched },
            });
          }
          return viaReadBack(method, params) ?? {};
        },
      );
      const out = await registry.get('easyeda_pcb_add_via')!.handler(ctx, viaInput);
      expect(out).toMatchObject({ success: false, writeOutcome: outcome });
      if (marker === undefined) expect(getOpenGroup(FOCUSED)).toBeUndefined();
      else expect(getOpenGroup(FOCUSED)).toMatchObject({ state: marker });
    },
  );

  it('returns a structured not_attempted refusal through the registry', async () => {
    block(ADMISSION_BLOCKERS[0]![1]);
    const result = (await handleRegisteredToolCall(
      registry.get('easyeda_pcb_add_via')!,
      ctx,
      viaInput,
      undefined,
    )) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      errorCode: 'ERR_TOOL_EXECUTION',
      details: { code: 'COMMAND_GROUP_BUSY', writeOutcome: 'not_attempted' },
    });
    expect(pcbWritesIn(call.mock.calls)).toEqual([]);
  });

  it('never deadlocks with the document-targeting lock: concurrent writers both settle', async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let addVias = 0;
    call.mockImplementation(
      async (method: string, params?: { path?: string; args?: unknown[] }) => {
        if (method === 'api.call' && params?.path === FOCUS_PATH) return focus();
        if (method !== 'pcb.addVia') return viaReadBack(method, params) ?? {};
        // Each create returns its own fresh id (a shared counter would hand both via-2).
        const n = ++addVias;
        if (n === 1) await firstHeld;
        return createVia(`via-${n}`);
      },
    );
    const tool = registry.get('easyeda_pcb_add_via')!;
    const first = handleRegisteredToolCall(tool, ctx, viaInput, undefined);
    const second = handleRegisteredToolCall(tool, ctx, viaInput, undefined);
    await vi.waitFor(() => expect(addVias).toBeGreaterThanOrEqual(1));
    releaseFirst();
    const settled = await Promise.all([first, second]);
    // Neither the focus lock nor the admission waits on the other, so both writers settle.
    expect(settled.map((r) => (r as { isError?: boolean }).isError ?? false)).toEqual([
      false,
      false,
    ]);
    expect(addVias).toBe(2);
    expect(getOpenGroup(FOCUSED)).toBeUndefined();
  });
});

function block(fn: (pcbUuid: string) => void): void {
  fn(FOCUSED);
}
