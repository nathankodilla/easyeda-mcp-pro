import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  TargetDocumentError,
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  withPinnedTarget,
} from '../../../src/tools/native-call-target.js';

function contextReturning(result: unknown | (() => unknown)) {
  const call = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({
    result: typeof result === 'function' ? (result as () => unknown)() : result,
  }));
  const ctx = {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
  return { ctx, call };
}

async function pinError(promise: Promise<unknown>): Promise<TargetDocumentError> {
  try {
    await promise;
  } catch (err) {
    if (isTargetDocumentError(err)) return err;
    throw err;
  }
  throw new Error('expected rejection');
}

describe('pinTargetDocument', () => {
  it('returns the caller/registry expectation without a bridge read', async () => {
    const { ctx, call } = contextReturning(undefined);
    await expect(pinTargetDocument(ctx, { expectedPcbUuid: 'pcb-1' }, 'pcb')).resolves.toEqual({
      uuid: 'pcb-1',
      documentType: 3,
      source: 'input',
    });
    await expect(
      pinTargetDocument(ctx, { expectedSchematicPageUuid: 'page-1' }, 'schematic'),
    ).resolves.toEqual({ uuid: 'page-1', documentType: 1, source: 'input' });
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps the project identity of an explicit pin when asked to resolve it (R6 #19)', async () => {
    const { ctx, call } = contextReturning({
      uuid: 'page-1',
      documentType: 1,
      parentProjectUuid: 'proj-1',
    });
    await expect(
      pinTargetDocument(ctx, { expectedSchematicPageUuid: 'page-1' }, 'schematic', {
        resolveProject: true,
      }),
    ).resolves.toEqual({ uuid: 'page-1', documentType: 1, source: 'input', projectUuid: 'proj-1' });
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([
    ['another document', { uuid: 'page-2', documentType: 1, parentProjectUuid: 'proj-1' }],
    ['the wrong type', { uuid: 'page-1', documentType: 3, parentProjectUuid: 'proj-1' }],
  ])('refuses to resolve an explicit pin when focus is on %s', async (_label, focused) => {
    const { ctx } = contextReturning(focused);
    const err = await pinError(
      pinTargetDocument(ctx, { expectedSchematicPageUuid: 'page-1' }, 'schematic', {
        resolveProject: true,
      }),
    );
    expect(err.code).toBe('TARGET_DOCUMENT_MISMATCH');
  });

  it('reads the focused document once via api.call when no expectation is given', async () => {
    const { ctx, call } = contextReturning({
      uuid: 'pcb-9',
      documentType: 3,
      parentProjectUuid: 'proj-1',
    });
    await expect(pinTargetDocument(ctx, { netName: 'GND' }, 'pcb')).resolves.toEqual({
      uuid: 'pcb-9',
      documentType: 3,
      source: 'focused',
      projectUuid: 'proj-1',
    });
    expect(call).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledWith(
      'api.call',
      { path: 'DMT_SelectControl.getCurrentDocumentInfo', args: [] },
      undefined,
    );
  });

  it('ignores the other kind expectation and pins the focused schematic page', async () => {
    const { ctx } = contextReturning({ uuid: 'page-2', documentType: 1 });
    await expect(
      pinTargetDocument(ctx, { expectedPcbUuid: 'pcb-1' }, 'schematic'),
    ).resolves.toEqual({ uuid: 'page-2', documentType: 1, source: 'focused' });
  });

  it.each([
    ['pcb', { uuid: 'page', documentType: 1 }],
    ['schematic', { uuid: 'pcb', documentType: 3 }],
    ['pcb', { uuid: 'fp', documentType: 4 }],
  ] as const)('refuses a focused document of the wrong type for %s', async (kind, focused) => {
    const { ctx } = contextReturning(focused);
    const err = await pinError(pinTargetDocument(ctx, {}, kind));
    expect(err.code).toBe('TARGET_DOCUMENT_MISMATCH');
    expect(err.details).toMatchObject({ focusedDocumentType: focused.documentType });
  });

  it.each([null, undefined, {}, { uuid: '' }, { uuid: 7, documentType: 3 }])(
    'reports NO_FOCUSED_DOCUMENT for focused result %j',
    async (focused) => {
      const { ctx } = contextReturning(focused);
      expect((await pinError(pinTargetDocument(ctx, {}, 'pcb'))).code).toBe('NO_FOCUSED_DOCUMENT');
    },
  );

  it('maps a failed focused-document read to NO_FOCUSED_DOCUMENT with the cause', async () => {
    const cause = Object.assign(new Error('not connected'), { code: 'BRIDGE_NOT_CONNECTED' });
    const { ctx } = contextReturning(() => {
      throw cause;
    });
    const err = await pinError(pinTargetDocument(ctx, undefined, 'pcb'));
    expect(err.code).toBe('NO_FOCUSED_DOCUMENT');
    expect(err.cause).toBe(cause);
    expect(err.message).toMatch(/No write attempted/);
  });

  it.each(['', '  ', ' pcb ', 42])('refuses an invalid explicit expectation %j', async (value) => {
    const { ctx, call } = contextReturning({ uuid: 'pcb', documentType: 3 });
    const err = await pinError(pinTargetDocument(ctx, { expectedPcbUuid: value }, 'pcb'));
    expect(err.code).toBe('TARGET_DOCUMENT_MISMATCH');
    expect(call).not.toHaveBeenCalled();
  });
});

describe('withPinnedTarget / pinnedNativeOptions', () => {
  it('adds the kind-specific guard and drops the other kind', () => {
    expect(withPinnedTarget({ path: 'PCB_X.y', args: [] }, { uuid: 'p', documentType: 3 })).toEqual(
      { path: 'PCB_X.y', args: [], expectedPcbUuid: 'p' },
    );
    expect(
      withPinnedTarget({ netName: 'A', expectedPcbUuid: 'stale' }, { uuid: 's', documentType: 1 }),
    ).toEqual({ netName: 'A', expectedSchematicPageUuid: 's' });
  });

  it('builds callNative options carrying the pinned guard', () => {
    expect(pinnedNativeOptions({ uuid: 'p', documentType: 3 }, { timeoutMs: 5 })).toEqual({
      timeoutMs: 5,
      expectedPcbUuid: 'p',
    });
    expect(
      pinnedNativeOptions({ uuid: 's', documentType: 1 }, { expectedPcbUuid: 'x', maxDepth: 3 }),
    ).toEqual({ maxDepth: 3, expectedSchematicPageUuid: 's' });
  });
});
