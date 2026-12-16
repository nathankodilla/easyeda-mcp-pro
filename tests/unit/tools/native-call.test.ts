import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  NATIVE_API_CONTRACT,
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isMethodUnavailable,
  isNativeUnavailable,
  nativePrimitiveId,
  nativeState,
  nativeWriteEnvelope,
  nativeWriteEnvelopeSchema,
  trimTrailingUndefined,
  writeOutcomeForError,
} from '../../../src/tools/native-call.js';
import { RemoteRelayRouteError } from '../../../src/tools/registry.js';

function contextWith(call: ReturnType<typeof vi.fn>): ToolContext {
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
}

function coded(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

describe('trimTrailingUndefined', () => {
  it('drops only trailing undefined arguments', () => {
    expect(trimTrailingUndefined([1, undefined, 'a', undefined, undefined])).toEqual([
      1,
      undefined,
      'a',
    ]);
    expect(trimTrailingUndefined([undefined])).toEqual([]);
    expect(trimTrailingUndefined([null, false, 0])).toEqual([null, false, 0]);
  });
});

describe('callNative', () => {
  it('calls api.call with trimmed args and returns the unwrapped native result', async () => {
    const call = vi.fn(async () => ({
      path: 'LIB_Footprint.get',
      resolvedPath: 'eda.lib_Footprint.get',
      result: { uuid: 'fp' },
    }));
    const ctx = contextWith(call);
    await expect(callNative(ctx, 'LIB_Footprint.get', ['fp', 'lib', undefined])).resolves.toEqual({
      uuid: 'fp',
    });
    expect(call).toHaveBeenCalledWith(
      'api.call',
      { path: 'LIB_Footprint.get', args: ['fp', 'lib'] },
      undefined,
    );
  });

  it('forwards guard params, maxDepth and timeoutMs only when provided', async () => {
    const call = vi.fn(async () => ({ path: 'PCB_PrimitiveArc.create', result: null }));
    const ctx = contextWith(call);
    await expect(
      callNative(ctx, 'PCB_PrimitiveArc.create', [''], {
        expectedPcbUuid: 'pcb-1',
        expectedProjectUuid: 'proj-1',
        maxDepth: 6,
        timeoutMs: 30_000,
      }),
    ).resolves.toBeNull();
    expect(call).toHaveBeenCalledWith(
      'api.call',
      {
        path: 'PCB_PrimitiveArc.create',
        args: [''],
        maxDepth: 6,
        expectedPcbUuid: 'pcb-1',
        expectedProjectUuid: 'proj-1',
      },
      { timeoutMs: 30_000 },
    );

    await callNative(ctx, 'SCH_PrimitiveBus.create', ['B'], {
      expectedSchematicPageUuid: 'page-1',
    });
    expect(call).toHaveBeenLastCalledWith(
      'api.call',
      { path: 'SCH_PrimitiveBus.create', args: ['B'], expectedSchematicPageUuid: 'page-1' },
      undefined,
    );
  });

  it('returns undefined when native returned undefined and the field was dropped', async () => {
    const ctx = contextWith(vi.fn(async () => ({ path: 'LIB_Symbol.get' })));
    await expect(callNative(ctx, 'LIB_Symbol.get', ['s'])).resolves.toBeUndefined();
  });

  it('rejects a non-object envelope and propagates bridge errors unchanged', async () => {
    await expect(callNative(contextWith(vi.fn(async () => 'x')), 'A_B.c')).rejects.toMatchObject({
      code: 'NATIVE_RESULT_INVALID',
    });
    const failure = coded('nope', 'METHOD_NOT_FOUND');
    await expect(
      callNative(
        contextWith(
          vi.fn(async () => {
            throw failure;
          }),
        ),
        'A_B.c',
      ),
    ).rejects.toBe(failure);
  });
});

describe('native value helpers', () => {
  it('reads state and primitive id from normalised primitives', () => {
    const primitive = { __class: 'X', state: { PrimitiveId: 'id1', Layer: 1 } };
    expect(nativeState(primitive)).toEqual({ PrimitiveId: 'id1', Layer: 1 });
    expect(nativePrimitiveId(primitive)).toBe('id1');
    expect(nativePrimitiveId({ primitiveId: 'id2' })).toBe('id2');
    expect(nativeState([{ state: {} }])).toBeUndefined();
    for (const value of [null, undefined, true, 'id', { state: { PrimitiveId: '' } }]) {
      expect(nativePrimitiveId(value)).toBeUndefined();
    }
    expect(nativePrimitiveId({ state: { PrimitiveId: ' id ' } })).toBeUndefined();
  });
});

describe('error classifiers', () => {
  it('classifies timeouts', () => {
    expect(isBridgeTimeout(new Error('Bridge method "api.call" timed out after 15000ms'))).toBe(
      true,
    );
    expect(isBridgeTimeout(coded('x', 'BRIDGE_TIMEOUT'))).toBe(true);
    expect(isBridgeTimeout(coded('failed', 'METHOD_NOT_FOUND'))).toBe(false);
  });

  it('classifies missing native or bridge methods', () => {
    expect(isNativeUnavailable(coded('x', 'METHOD_NOT_FOUND'))).toBe(true);
    expect(isNativeUnavailable(coded('x', 'UNSUPPORTED_RUNTIME'))).toBe(true);
    expect(isNativeUnavailable(new Error('No EasyEDA API implementation found for A_B.c'))).toBe(
      true,
    );
    expect(isNativeUnavailable(coded('x', 'UNAUTHORIZED'))).toBe(false);
    expect(isMethodUnavailable).toBe(isNativeUnavailable);
  });

  it('classifies pre-send refusals and maps write outcomes', () => {
    expect(isBridgeNotSent(coded('x', 'BRIDGE_NOT_CONNECTED'))).toBe(true);
    expect(isBridgeNotSent(coded('x', 'EXTENSION_VERSION_MISMATCH'))).toBe(true);
    expect(isBridgeNotSent(new Error('timed out'))).toBe(false);
    expect(writeOutcomeForError(coded('x', 'REGISTRY_MISMATCH'))).toBe('not_attempted');
    expect(writeOutcomeForError(coded('x', 'METHOD_NOT_FOUND'))).toBe('not_attempted');
    expect(writeOutcomeForError(new Error('timed out after 1ms'))).toBe('unknown');
    expect(writeOutcomeForError(coded('native threw', 'INTERNAL'))).toBe('unknown');
  });

  it('classifies the remote relay error shape (review R6 #7)', () => {
    const relay = (failure: Record<string, unknown>) =>
      new RemoteRelayRouteError({ ok: false, status: 502, message: 'x', ...failure } as never);
    // The extension's own TIMEOUT, relayed with an allowlisted classification.
    const extensionTimeout = relay({
      code: 'REMOTE_EXTENSION_ERROR',
      message: 'deadline exceeded',
      extensionErrorCode: 'TIMEOUT',
    });
    expect(isBridgeTimeout(extensionTimeout)).toBe(true);
    expect(bridgeErrorCode(extensionTimeout)).toBe('TIMEOUT');
    expect(writeOutcomeForError(extensionTimeout)).toBe('unknown');
    // The gateway's own deadline.
    const gatewayTimeout = relay({
      status: 504,
      code: 'REMOTE_EXTENSION_TIMEOUT',
      message: 'Remote extension did not respond within 5ms.',
    });
    expect(isBridgeTimeout(gatewayTimeout)).toBe(true);
    // An unclassified extension error is not a timeout; an unknown code is not trusted.
    expect(isBridgeTimeout(relay({ code: 'REMOTE_EXTENSION_ERROR' }))).toBe(false);
    expect(
      isBridgeTimeout(relay({ code: 'REMOTE_EXTENSION_ERROR', extensionErrorCode: 'NOPE' })),
    ).toBe(false);
    // A forged plain object or non-relay error carrying `failure` is not trusted.
    expect(isBridgeTimeout({ failure: { ok: false, code: 'REMOTE_EXTENSION_TIMEOUT' } })).toBe(
      false,
    );
    // An unsupported remote method never ran: fail closed as unavailable.
    const unsupported = relay({
      status: 422,
      code: 'REMOTE_TOOL_UNSUPPORTED',
      message: 'METHOD_NOT_ALLOWED: no',
    });
    expect(isNativeUnavailable(unsupported)).toBe(true);
    expect(isBridgeTimeout(unsupported)).toBe(false);
    expect(isNativeUnavailable(relay({ code: 'REMOTE_EXTENSION_ERROR' }))).toBe(false);
  });

  it('classifies BRIDGE_TIMEOUT_LOCKED by its code, whatever its message', () => {
    const locked = coded('refused after an earlier failure', 'BRIDGE_TIMEOUT_LOCKED');
    expect(isBridgeTimeout(locked)).toBe(true);
    expect(writeOutcomeForError(locked)).toBe('unknown');
  });

  it('treats BRIDGE_FOLLOWER_UNCOORDINATED as not sent', () => {
    const refused = coded('forwarded call refused', 'BRIDGE_FOLLOWER_UNCOORDINATED');
    expect(isBridgeNotSent(refused)).toBe(true);
    expect(writeOutcomeForError(refused)).toBe('not_attempted');
  });

  it('treats a write gate refusal as not sent only with nativeWriteDispatched: false', () => {
    const gate = (data?: unknown) =>
      Object.assign(new Error('focus moved'), { code: 'TARGET_CONTEXT_CHANGED', data });
    expect(isBridgeNotSent(gate({ nativeWriteDispatched: false }))).toBe(true);
    expect(writeOutcomeForError(gate({ nativeWriteDispatched: false }))).toBe('not_attempted');
    for (const data of [
      { nativeWriteDispatched: true },
      { nativeCallDispatched: true },
      { nativeWriteDispatched: 'false' },
      {},
      undefined,
    ]) {
      expect(isBridgeNotSent(gate(data))).toBe(false);
      expect(writeOutcomeForError(gate(data))).toBe('unknown');
    }
    // The flag alone (another code) never proves a not-sent request.
    const other = Object.assign(new Error('x'), {
      code: 'NATIVE_ERROR',
      data: { nativeWriteDispatched: false },
    });
    expect(writeOutcomeForError(other)).toBe('unknown');
  });

  it('classifies a write gate refusal carried over the Remote Relay', () => {
    const relay = (failure: Record<string, unknown>) =>
      new RemoteRelayRouteError({
        ok: false,
        status: 502,
        code: 'REMOTE_EXTENSION_ERROR',
        message: 'focus moved',
        ...failure,
      } as never);
    const refused = relay({
      extensionErrorCode: 'TARGET_CONTEXT_CHANGED',
      nativeWriteDispatched: false,
    });
    expect(isBridgeNotSent(refused)).toBe(true);
    expect(writeOutcomeForError(refused)).toBe('not_attempted');
    expect(writeOutcomeForError(relay({ extensionErrorCode: 'TARGET_CONTEXT_CHANGED' }))).toBe(
      'unknown',
    );
    // A relay failure cannot borrow a local error's data field.
    const borrowed = Object.assign(relay({ extensionErrorCode: 'TARGET_CONTEXT_CHANGED' }), {
      data: { nativeWriteDispatched: false },
    });
    expect(writeOutcomeForError(borrowed)).toBe('unknown');
  });

  it('extracts only well-formed codes', () => {
    expect(bridgeErrorCode(coded('x', 'METHOD_NOT_FOUND'))).toBe('METHOD_NOT_FOUND');
    expect(bridgeErrorCode(coded('x', 'bad code'))).toBeUndefined();
    expect(bridgeErrorCode('METHOD_NOT_FOUND')).toBeUndefined();
  });
});

describe('nativeWriteEnvelope', () => {
  it('builds a schema-valid envelope with contract evidence', () => {
    const envelope = nativeWriteEnvelope({
      mode: 'apply',
      writeOutcome: 'applied',
      verified: true,
      readBack: { count: 1 },
      rollback: 'not_needed',
    });
    expect(envelope).toEqual({
      mode: 'apply',
      writeOutcome: 'applied',
      verified: true,
      readBack: { count: 1 },
      rollback: 'not_needed',
      evidence: { contract: NATIVE_API_CONTRACT, liveVerified: false },
      errors: [],
    });
    expect(nativeWriteEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it('never marks a non-applied write as verified', () => {
    for (const writeOutcome of ['not_attempted', 'not_applied', 'unknown'] as const) {
      const envelope = nativeWriteEnvelope({
        mode: 'apply',
        writeOutcome,
        verified: true,
        errors: ['e'],
      });
      expect(envelope.verified).toBe(false);
      expect(envelope).not.toHaveProperty('readBack');
      expect(nativeWriteEnvelopeSchema.safeParse(envelope).success).toBe(true);
    }
    expect(nativeWriteEnvelope({ mode: 'preview', writeOutcome: 'not_attempted' }).verified).toBe(
      false,
    );
  });

  it('rejects envelopes claiming live verification or an unknown outcome', () => {
    const base = nativeWriteEnvelope({ mode: 'apply', writeOutcome: 'applied' });
    expect(
      nativeWriteEnvelopeSchema.safeParse({
        ...base,
        evidence: { ...base.evidence, liveVerified: true },
      }).success,
    ).toBe(false);
    expect(nativeWriteEnvelopeSchema.safeParse({ ...base, writeOutcome: 'ok' }).success).toBe(
      false,
    );
  });
});
