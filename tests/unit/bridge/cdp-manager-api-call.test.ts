import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CdpBridgeManager } from '../../../src/bridge/cdp-manager.js';
import { EnvSchema } from '../../../src/config/env.js';
import { isBridgeNotSent, writeOutcomeForError } from '../../../src/tools/native-call.js';

function newManager(waitMs = 0): CdpBridgeManager {
  return new CdpBridgeManager(
    EnvSchema.parse({ NODE_ENV: 'test', BRIDGE_WAIT_FOR_EDA_MS: String(waitMs) }),
  );
}

function apiCallExpression(params: Record<string, unknown>): string {
  return (
    newManager() as unknown as { apiCallExpression(params: unknown): string }
  ).apiCallExpression(params);
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw');
}

/** Minimal eda root: native classes under the lower-case prefix, like the EasyEDA runtime. */
function edaContext(focus: Record<string, unknown> | undefined) {
  const create = vi.fn(async function (this: unknown, ...args: unknown[]) {
    return { owner: this === arcApi, args };
  });
  const arcApi = { create };
  const context = vm.createContext({
    eda: {
      pcb_PrimitiveArc: arcApi,
      dmt_SelectControl: { getCurrentDocumentInfo: async () => focus },
    },
  });
  return { context, create };
}

describe('CdpBridgeManager api.call (review L9)', () => {
  it('accepts {path, args}, binds the owner and answers with the extension envelope', async () => {
    const { context, create } = edaContext(undefined);
    const expression = apiCallExpression({ path: 'PCB_PrimitiveArc.create', args: ['', 1, 2] });

    await expect(vm.runInContext(expression, context)).resolves.toEqual({
      path: 'PCB_PrimitiveArc.create',
      resolvedPath: 'eda.pcb_PrimitiveArc.create',
      result: { owner: true, args: ['', 1, 2] },
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it('still accepts the legacy method/name and params fields', async () => {
    const { context } = edaContext(undefined);
    const expression = apiCallExpression({ method: 'PCB_PrimitiveArc.create', params: [7] });
    await expect(vm.runInContext(expression, context)).resolves.toMatchObject({
      result: { args: [7] },
    });
  });

  it('returns a METHOD_NOT_FOUND envelope for a missing native', async () => {
    const { context } = edaContext(undefined);
    const expression = apiCallExpression({ path: 'PCB_PrimitiveVia.create', args: [] });
    await expect(vm.runInContext(expression, context)).resolves.toMatchObject({
      __easyedaBridgeError: { code: 'METHOD_NOT_FOUND' },
    });
  });

  it('enforces the pinned PCB guard in the page before the native call', async () => {
    const pinned = { path: 'PCB_PrimitiveArc.create', args: [], expectedPcbUuid: 'pcb-1' };

    const footprint = edaContext({ uuid: 'fp-1', documentType: 4, parentProjectUuid: 'p' });
    await expect(
      vm.runInContext(apiCallExpression(pinned), footprint.context),
    ).resolves.toMatchObject({ __easyedaBridgeError: { code: 'TARGET_DOCUMENT_MISMATCH' } });
    expect(footprint.create).not.toHaveBeenCalled();

    const pcb = edaContext({ uuid: 'pcb-1', documentType: 3, parentProjectUuid: 'p' });
    await expect(vm.runInContext(apiCallExpression(pinned), pcb.context)).resolves.toMatchObject({
      result: { owner: true },
    });

    const otherProject = edaContext({ uuid: 'pcb-1', documentType: 3, parentProjectUuid: 'q' });
    await expect(
      vm.runInContext(
        apiCallExpression({ ...pinned, expectedProjectUuid: 'p' }),
        otherProject.context,
      ),
    ).resolves.toMatchObject({ __easyedaBridgeError: { code: 'TARGET_PROJECT_MISMATCH' } });
    expect(otherProject.create).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'requires path'],
    [{ path: "PCB_X.create'); alert(1); ('" }, 'dotted API identifier'],
    [{ path: 'PCB_X.create', args: 'nope' }, 'args must be an array'],
    [{ path: 'SCH_PrimitiveWire.create', expectedPcbUuid: 'pcb-1' }, 'cannot guard'],
    [{ path: 'PCB_X.create', expectedPcbUuid: 'a', expectedSchematicPageUuid: 'b' }, 'exactly one'],
    [{ path: 'PCB_X.create', expectedProjectUuid: 'p' }, 'needs a document UUID'],
  ])('refuses %o before sending with a not-sent code', (params, text) => {
    const err = caught(() => apiCallExpression(params));
    expect(err).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    expect((err as Error).message).toContain(text);
    expect(isBridgeNotSent(err)).toBe(true);
    expect(writeOutcomeForError(err)).toBe('not_attempted');
  });

  it.each([0, 20])(
    'marks a call on a disconnected CDP bridge as not sent (wait %d ms)',
    async (waitMs) => {
      const manager = newManager(waitMs);
      const err = await manager.call('api.call', { path: 'PCB_X.create' }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'BRIDGE_NOT_CONNECTED' });
      expect(writeOutcomeForError(err)).toBe('not_attempted');
    },
  );

  it('keeps a pre-send refusal code through the CDP method wrapper', async () => {
    const manager = newManager();
    Object.defineProperty(manager, 'connected', { get: () => true });
    const err = await manager.call('api.call', { args: [] }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BRIDGE_REQUEST_INVALID' });
    expect(isBridgeNotSent(err)).toBe(true);
  });
});
