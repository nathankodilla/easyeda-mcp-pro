import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import {
  COMPONENT_CREATE_TIMEOUT_MS,
  registerPcbPrimitiveTools,
} from '../../../src/tools/L1_pcb_primitives.js';
import { registerPcbWriteTools } from '../../../src/tools/L1_pcb_write.js';
import { EnvSchema } from '../../../src/config/env.js';
import {
  getOpenGroup,
  recordBegin,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';

type Call = { method: string; params: Record<string, unknown>; opts?: { timeoutMs?: number } };

function timeoutError(): Error {
  return Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
}

describe('PCB primitive tools', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let calls: Call[];
  let respond: (call: Call) => unknown;

  beforeEach(() => {
    // An unknown verdict leaves a session-scoped ungrouped-write dangling marker.
    resetPcbCommandGroupsForTests();
    registry = new ToolRegistry();
    registerPcbPrimitiveTools(registry);
    registerPcbWriteTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
    calls = [];
    focused = { uuid: 'pcb-focused', documentType: 3, parentProjectUuid: 'project-1' };
    respond = () => {
      throw new Error('unexpected bridge call');
    };
    context = {
      profile: 'full',
      bridge: {
        connected: true,
        call: vi.fn(async (method: string, params: unknown, opts?: { timeoutMs?: number }) => {
          const call = { method, params: (params ?? {}) as Record<string, unknown>, opts };
          calls.push(call);
          return respond(call);
        }) as ToolContext['bridge']['call'],
      },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    } as ToolContext;
  });

  const PROJECT_PATH = 'DMT_Project.getCurrentProjectInfo';
  const FOCUS_PATH = 'DMT_SelectControl.getCurrentDocumentInfo';
  /** Focused document reported by the native focus read (pinTargetDocument). */
  let focused: Record<string, unknown> = {
    uuid: 'pcb-focused',
    documentType: 3,
    parentProjectUuid: 'project-1',
  };
  const nativePaths = () =>
    calls
      .map((call) => String(call.params.path ?? call.method))
      .filter((path) => path !== PROJECT_PATH && path !== FOCUS_PATH);

  /** Respond to api.call by native path; other methods via `other`. */
  function native(
    handlers: Record<string, (call: Call) => unknown>,
    other?: (call: Call) => unknown,
  ) {
    respond = (call) => {
      if (call.method !== 'api.call') {
        if (other) return other(call);
        throw new Error(`unexpected ${call.method}`);
      }
      if (call.params.path === PROJECT_PATH && !handlers[PROJECT_PATH]) {
        return { result: { uuid: 'project-1' } };
      }
      if (call.params.path === FOCUS_PATH && !handlers[FOCUS_PATH]) {
        return { result: focused };
      }
      const handler = handlers[String(call.params.path)];
      if (!handler) throw new Error(`unexpected ${String(call.params.path)}`);
      return { result: handler(call) };
    };
  }

  const arcInput = {
    layer: 1,
    startX: 1000,
    startY: 2000,
    endX: 1500,
    endY: 2300,
    arcAngle: 90,
    width: 10,
  };
  const arcState = {
    PrimitiveId: 'arc-1',
    Net: '',
    Layer: 1,
    StartX: 1000,
    StartY: 2000,
    EndX: 1500,
    EndY: 2300,
    ArcAngle: 90,
    LineWidth: 10,
  };

  it('registers arc and dimension as full-profile medium apply-mode design mutations', () => {
    for (const name of ['easyeda_pcb_add_arc', 'easyeda_pcb_add_dimension']) {
      expect(registry.get(name)).toMatchObject({
        profile: 'full',
        risk: 'medium',
        confirmWrite: true,
        confirmationPolicy: 'apply-mode',
        sideEffect: 'design-mutation',
        group: 'pcb-write',
        version: '1.0.0',
      });
    }
  });

  describe('easyeda_pcb_add_arc', () => {
    it('previews the native plan without any bridge call', async () => {
      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, arcInput);

      expect(calls).toHaveLength(0);
      expect(result).toMatchObject({
        success: true,
        mode: 'preview',
        writeOutcome: 'not_attempted',
        verified: false,
        plan: {
          path: 'PCB_PrimitiveArc.create',
          args: ['', 1, 1000, 2000, 1500, 2300, 90, 10],
        },
        evidence: { contract: 'pro-api-types@0.4.33', liveVerified: false },
      });
    });

    it('trims an omitted width so no null reaches the native call', async () => {
      const { width: _width, ...noWidth } = arcInput;
      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, noWidth);
      expect(result?.plan?.args).toEqual(['', 1, 1000, 2000, 1500, 2300, 90]);
    });

    it('rejects apply without confirmWrite and invalid angles before any bridge call', async () => {
      const tool = registry.get('easyeda_pcb_add_arc');
      const unconfirmed = await tool?.handler(context, { ...arcInput, mode: 'apply' });
      const fullCircle = await tool?.handler(context, { ...arcInput, arcAngle: 360 });
      const badLayer = await tool?.handler(context, { ...arcInput, layer: 12 });

      expect(calls).toHaveLength(0);
      expect(unconfirmed).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(unconfirmed?.errors[0]).toContain('CONFIRM_WRITE_REQUIRED');
      expect(fullCircle?.errors[0]).toContain('arcAngle');
      expect(badLayer?.errors[0]).toContain('TPCB_LayersOfLine');
    });

    it('creates, reads back and verifies the arc, forwarding the PCB guard', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['old'],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => ({ state: arcState }),
      });

      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, {
        ...arcInput,
        mode: 'apply',
        confirmWrite: true,
        expectedPcbUuid: 'pcb-1',
      });

      expect(nativePaths()).toEqual([
        'PCB_PrimitiveArc.getAllPrimitiveId',
        'PCB_PrimitiveArc.create',
        'PCB_PrimitiveArc.get',
      ]);
      expect(calls[1]?.params).toEqual({
        path: 'PCB_PrimitiveArc.create',
        args: ['', 1, 1000, 2000, 1500, 2300, 90, 10],
        expectedPcbUuid: 'pcb-1',
      });
      expect(calls[2]?.params.args).toEqual(['arc-1']);
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 'arc-1',
        errors: [],
      });
    });

    it('reports applied but unverified when read-back differs', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => ({ state: { ...arcState, ArcAngle: -270 } }),
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({ success: false, writeOutcome: 'applied', verified: false });
      expect(result?.errors.join(' ')).toContain('ArcAngle');
    });

    it('treats a native undefined create as not applied when no new arc appears', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['old'],
        'PCB_PrimitiveArc.create': () => null,
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({
        success: false,
        writeOutcome: 'not_applied',
        readBack: { candidatePrimitiveIds: [] },
      });
    });

    it('treats a native undefined create as unknown when a new arc appears', async () => {
      let reads = 0;
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => (reads++ === 0 ? ['old'] : ['old', 'new']),
        'PCB_PrimitiveArc.create': () => null,
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({
        writeOutcome: 'unknown',
        readBack: { candidatePrimitiveIds: ['new'] },
      });
    });

    it('reports an unknown outcome on timeout after exactly one read-back and no retry', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['old'],
        'PCB_PrimitiveArc.create': () => {
          throw timeoutError();
        },
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(nativePaths()).toEqual([
        'PCB_PrimitiveArc.getAllPrimitiveId',
        'PCB_PrimitiveArc.create',
        'PCB_PrimitiveArc.getAllPrimitiveId',
      ]);
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
    });

    it('fails closed with NATIVE_API_UNAVAILABLE when the native method is missing', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => {
          throw Object.assign(new Error('No EasyEDA API implementation found'), {
            code: 'METHOD_NOT_FOUND',
          });
        },
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(nativePaths()).toEqual(['PCB_PrimitiveArc.getAllPrimitiveId']);
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(result?.errors[0]).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('reports not_attempted when the bridge refuses the create before sending', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => {
          throw Object.assign(new Error('Bridge not connected'), { code: 'BRIDGE_NOT_CONNECTED' });
        },
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(nativePaths()).toHaveLength(2);
    });

    it('reports unknown when the created arc cannot be read back', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => null,
      });

      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({ writeOutcome: 'unknown', primitiveId: 'arc-1' });
    });

    it('requires confirmWrite for apply through the registry but not for preview', async () => {
      const tool = registry.get('easyeda_pcb_add_arc')!;
      const preview = await handleRegisteredToolCall(tool, context, arcInput, undefined);
      const apply = await handleRegisteredToolCall(
        tool,
        context,
        { ...arcInput, mode: 'apply' },
        undefined,
      );

      expect(preview.isError).toBeFalsy();
      expect(JSON.stringify(apply)).toContain('CONFIRM_WRITE_REQUIRED');
      expect(calls).toHaveLength(0);
    });
  });

  describe('easyeda_pcb_add_dimension', () => {
    const lengthInput = {
      type: 'length',
      coordinates: [0, 0, 0, -200, 2000, -200, 2000, 0],
      layer: 3,
      unit: 'mm',
    };

    it('validates coordinate counts and positional optional arguments', () => {
      const schema = registry.get('easyeda_pcb_add_dimension')!.inputSchema;
      expect(schema.safeParse(lengthInput).success).toBe(true);
      expect(schema.safeParse({ ...lengthInput, coordinates: [0, 0, 1, 1, 2, 2] }).success).toBe(
        false,
      );
      expect(
        schema.safeParse({ type: 'radius', coordinates: [0, 0, 1, 1, 2, 2], unit: 'mm' }).success,
      ).toBe(false);
      expect(schema.safeParse({ ...lengthInput, layer: 1 }).success).toBe(false);
    });

    it('previews the native argument list with the documented dimension type string', async () => {
      const result = await registry
        .get('easyeda_pcb_add_dimension')
        ?.handler(context, { ...lengthInput, lineWidth: 10, precision: 2 });

      expect(calls).toHaveLength(0);
      expect(result?.plan).toEqual({
        path: 'PCB_PrimitiveDimension.create',
        args: ['Length Dimension', lengthInput.coordinates, 3, 'mm', 10, 2],
      });
    });

    it('creates and verifies type, coordinates, layer and unit by read-back', async () => {
      native({
        'PCB_PrimitiveDimension.getAllPrimitiveId': () => [],
        'PCB_PrimitiveDimension.create': () => ({ state: { PrimitiveId: 'dim-1' } }),
        'PCB_PrimitiveDimension.get': () => ({
          state: {
            PrimitiveId: 'dim-1',
            DimensionType: 'Length Dimension',
            CoordinateSet: lengthInput.coordinates,
            Layer: 3,
            Unit: 'mm',
          },
        }),
      });

      const result = await registry
        .get('easyeda_pcb_add_dimension')
        ?.handler(context, { ...lengthInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 'dim-1',
      });
    });

    it('flags a coordinate mismatch on read-back', async () => {
      native({
        'PCB_PrimitiveDimension.getAllPrimitiveId': () => [],
        'PCB_PrimitiveDimension.create': () => ({ state: { PrimitiveId: 'dim-1' } }),
        'PCB_PrimitiveDimension.get': () => ({
          state: {
            PrimitiveId: 'dim-1',
            DimensionType: 'Radius Dimension',
            CoordinateSet: [0, 0, 1, 1, 2, 2],
          },
        }),
      });

      const result = await registry.get('easyeda_pcb_add_dimension')?.handler(context, {
        type: 'radius',
        coordinates: [0, 0, 1, 1, 2, 3],
        mode: 'apply',
        confirmWrite: true,
      });

      expect(result).toMatchObject({ success: false, writeOutcome: 'applied', verified: false });
      expect(result?.errors.join(' ')).toContain('CoordinateSet');
    });
  });

  describe('registry writeMode control on strict schemas', () => {
    const cases = [
      ['easyeda_pcb_add_arc', { layer: 1, startX: 0, startY: 0, endX: 100, endY: 0, arcAngle: 90 }],
      [
        'easyeda_pcb_add_dimension',
        { type: 'length', coordinates: [0, 0, 0, -200, 2000, -200, 2000, 0] },
      ],
      [
        'easyeda_pcb_place_component',
        { component: { libraryUuid: 'lib-1', uuid: 'dev-1' }, x: 1000, y: 2000 },
      ],
    ] as const;

    it.each(cases)(
      '%s accepts writeMode plan and preview without any bridge call',
      async (name, input) => {
        const tool = registry.get(name)!;
        for (const writeMode of ['plan', 'preview'] as const) {
          const result = await handleRegisteredToolCall(
            tool,
            context,
            { ...input, writeMode },
            undefined,
          );
          expect(result.isError, `${name} ${writeMode}`).toBeFalsy();
          expect(result.structuredContent).toMatchObject({
            success: true,
            transaction: { phase: writeMode, toolName: name, bridgeCallRequired: false },
          });
        }
        expect(calls).toHaveLength(0);
      },
    );

    it('still rejects an invalid writeMode value', async () => {
      const tool = registry.get('easyeda_pcb_add_arc')!;
      const result = await handleRegisteredToolCall(
        tool,
        context,
        { ...cases[0][1], writeMode: 'simulate' },
        undefined,
      );
      expect(result.isError).toBe(true);
    });
  });

  describe('easyeda_pcb_place_component', () => {
    const device = { libraryUuid: 'lib-1', uuid: 'dev-1' };
    const placeInput = { component: device, x: 1000, y: 2000, rotation: 90, layer: 1 };
    const existing = { primitiveId: 'c-old', x: 0, y: 0, layer: 1, rotation: 0 };
    // pcb.listComponents reports the placed device reference (getState_Component).
    const placed = {
      primitiveId: 'c-new',
      x: 1000,
      y: 2000,
      layer: 1,
      rotation: 90,
      deviceUuid: 'dev-1',
      deviceLibraryUuid: 'lib-1',
    };

    function listSequence(...lists: unknown[][]) {
      let index = 0;
      return (call: Call) => {
        if (call.method !== 'pcb.listComponents') throw new Error(`unexpected ${call.method}`);
        if (call.params.projectId !== 'project-1') throw new Error('pcb.list* needs projectId');
        const items = lists[Math.min(index, lists.length - 1)];
        index += 1;
        return { total: items?.length ?? 0, items };
      };
    }

    it('previews after a read-only library preflight without listing or creating', async () => {
      native({ 'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1', name: 'R 10k' }) });

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);

      expect(nativePaths()).toEqual(['LIB_Device.get']);
      expect(calls[0]?.params.args).toEqual(['dev-1', 'lib-1']);
      expect(result).toMatchObject({
        success: true,
        mode: 'preview',
        writeOutcome: 'not_attempted',
        libraryItem: { kind: 'device', uuid: 'dev-1', libraryUuid: 'lib-1', name: 'R 10k' },
        plan: {
          path: 'PCB_PrimitiveComponent.create',
          args: [{ libraryUuid: 'lib-1', uuid: 'dev-1' }, 1, 1000, 2000, 90],
        },
      });
    });

    it('places footprints with the documented FOOTPRINT library type', async () => {
      native({ 'LIB_Footprint.get': () => ({ uuid: 'fp-1', libraryUuid: 'lib-1' }) });

      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, {
        ...placeInput,
        component: { libraryUuid: 'lib-1', uuid: 'fp-1', kind: 'footprint' },
      });

      expect(nativePaths()).toEqual(['LIB_Footprint.get']);
      expect(result?.plan?.args[0]).toEqual({
        libraryType: '4',
        libraryUuid: 'lib-1',
        uuid: 'fp-1',
      });
    });

    it('refuses a missing library item before any PCB read or write', async () => {
      native({ 'LIB_Device.get': () => null });

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });

      expect(nativePaths()).toEqual(['LIB_Device.get']);
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(result?.error).toContain('LIBRARY_ITEM_NOT_FOUND');
    });

    it('applies and verifies exactly one new component at the requested position', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([existing], [existing, placed]),
      );

      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, {
        ...placeInput,
        mode: 'apply',
        confirmWrite: true,
        expectedPcbUuid: 'pcb-1',
      });

      expect(nativePaths()).toEqual([
        'LIB_Device.get',
        'pcb.listComponents',
        'PCB_PrimitiveComponent.create',
        'pcb.listComponents',
      ]);
      const create = calls.find((call) => call.params.path === 'PCB_PrimitiveComponent.create');
      expect(create?.opts).toEqual({ timeoutMs: COMPONENT_CREATE_TIMEOUT_MS });
      expect(create?.params.expectedPcbUuid).toBe('pcb-1');
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: true,
        primitiveId: 'c-new',
        errors: [],
      });
      expect(result).not.toHaveProperty('remediation');
    });

    it('keeps a device placement unverified when the extension omits the device reference', async () => {
      const { deviceUuid: _u, deviceLibraryUuid: _l, ...withoutDevice } = placed;
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([existing], [existing, withoutDevice]),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: false,
        primitiveId: 'c-new',
        errors: [expect.stringContaining('DEVICE_IDENTITY_UNVERIFIED')],
      });
    });

    it('never matches a placed component whose device reference differs', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([existing], [existing, { ...placed, deviceUuid: 'dev-other' }]),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(result?.errors?.join(' ')).toContain('without a unique match');
    });

    it('reports unknown after one read-back when create times out and nothing appears', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => {
            throw timeoutError();
          },
        },
        listSequence([existing], [existing]),
      );

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });

      expect(nativePaths().filter((path) => path === 'PCB_PrimitiveComponent.create')).toHaveLength(
        1,
      );
      expect(nativePaths().filter((path) => path === 'pcb.listComponents')).toHaveLength(2);
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
      expect(result?.remediation).toContain('easyeda_schematic_sync_to_pcb');
      expect(result?.error).toContain('must not be retried');
    });

    it('keeps a timed-out create unknown even when one matching component appeared (R7 #19)', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => {
            throw timeoutError();
          },
        },
        listSequence([existing], [existing, placed]),
      );

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({
        success: false,
        writeOutcome: 'unknown',
        verified: false,
        readBack: { candidatePrimitiveId: 'c-new' },
      });
      expect(result).not.toHaveProperty('primitiveId');
      expect(result?.error).toContain('CANDIDATE_UNCONFIRMED');
      // The ambiguous settlement is kept: the next PCB write is refused until inspected.
      expect(getOpenGroup('pcb-focused')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('treats a native undefined create with no new component as not applied', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => null,
        },
        listSequence([existing], [existing]),
      );

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });

      expect(result).toMatchObject({ success: false, writeOutcome: 'not_applied' });
    });

    it('does not claim success when the new component is elsewhere or ambiguous', async () => {
      const tool = registry.get('easyeda_pcb_place_component');
      const moved = { ...placed, x: 1200 };
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([], [moved], [], [placed, { ...placed, primitiveId: 'c-2' }]),
      );

      const wrongPlace = await tool?.handler(context, {
        ...placeInput,
        mode: 'apply',
        confirmWrite: true,
      });
      // The unknown verdict left an ungrouped-write marker; clear it as `forget` would.
      resetPcbCommandGroupsForTests();
      const ambiguous = await tool?.handler(context, {
        ...placeInput,
        mode: 'apply',
        confirmWrite: true,
      });

      expect(wrongPlace).toMatchObject({ success: false, writeOutcome: 'unknown' });
      expect(ambiguous).toMatchObject({ success: false, writeOutcome: 'unknown' });
    });

    it('fails closed when the component list or native create is unavailable', async () => {
      const tool = registry.get('easyeda_pcb_place_component');
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => {
            throw Object.assign(new Error('missing'), { code: 'METHOD_NOT_FOUND' });
          },
        },
        (call) => {
          if (calls.filter((c) => c.method === 'pcb.listComponents').length === 1) {
            throw new Error('No PCB focused');
          }
          return listSequence([])(call);
        },
      );

      const listFailure = await tool?.handler(context, {
        ...placeInput,
        mode: 'apply',
        confirmWrite: true,
      });
      const unavailable = await tool?.handler(context, {
        ...placeInput,
        mode: 'apply',
        confirmWrite: true,
      });

      expect(listFailure).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(unavailable).toMatchObject({
        success: false,
        writeOutcome: 'not_attempted',
        not_available: true,
      });
      expect(unavailable?.error).toContain('NATIVE_API_UNAVAILABLE');
    });

    it('refuses to write when the project UUID for the scoped component list is unavailable', async () => {
      native({
        'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
        [PROJECT_PATH]: () => null,
      });

      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...placeInput, mode: 'apply', confirmWrite: true });

      expect(nativePaths()).toEqual(['LIB_Device.get']);
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(result?.error).toContain('project UUID is unavailable');
    });

    it('requires component and confirmWrite for apply', async () => {
      const tool = registry.get('easyeda_pcb_place_component');
      const missing = await tool?.handler(context, {
        x: 1,
        y: 2,
        mode: 'apply',
        confirmWrite: true,
      });
      const unconfirmed = await tool?.handler(context, { ...placeInput, mode: 'apply' });

      expect(calls).toHaveLength(0);
      expect(missing).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(unconfirmed?.error).toContain('CONFIRM_WRITE_REQUIRED');
    });

    it('does not verify a component read back at the wrong rotation', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([], [{ ...placed, rotation: 0 }], [], [{ ...placed, rotation: undefined }]),
      );
      const tool = registry.get('easyeda_pcb_place_component');
      const apply = { ...placeInput, mode: 'apply', confirmWrite: true };

      const wrongAngle = await tool?.handler(context, apply);
      resetPcbCommandGroupsForTests();
      const missingAngle = await tool?.handler(context, apply);

      expect(wrongAngle).toMatchObject({
        success: false,
        writeOutcome: 'unknown',
        verified: false,
      });
      expect(missingAngle).toMatchObject({ success: false, writeOutcome: 'unknown' });
    });

    it('compares rotation normalised to 0-360 degrees with a small tolerance', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        listSequence([], [{ ...placed, rotation: -269.999 }], [], [{ ...placed, rotation: 0 }]),
      );
      const tool = registry.get('easyeda_pcb_place_component');

      const wrapped = await tool?.handler(context, {
        ...placeInput,
        rotation: 450,
        mode: 'apply',
        confirmWrite: true,
      });
      const fullTurn = await tool?.handler(context, {
        ...placeInput,
        rotation: 360,
        mode: 'apply',
        confirmWrite: true,
      });

      expect(wrapped).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(fullTurn).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('returns a schema-valid result through the registry', async () => {
      native({ 'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }) });
      const tool = registry.get('easyeda_pcb_place_component')!;

      const result = await handleRegisteredToolCall(tool, context, placeInput, undefined);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ success: true, mode: 'preview' });
    });
  });

  describe('target document pinning (review M1)', () => {
    const guardRefusal = () =>
      Object.assign(new Error('Refusing api.call: expected pcb-focused, focused fp-1'), {
        code: 'TARGET_DOCUMENT_MISMATCH',
      });
    const apply = { ...arcInput, mode: 'apply', confirmWrite: true };

    it('refuses add_arc when a footprint editor is focused and writes nothing', async () => {
      focused = { uuid: 'fp-1', documentType: 4, parentProjectUuid: 'project-1' };
      native({});

      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, apply);

      expect(calls.map((call) => call.params.path)).toEqual([FOCUS_PATH]);
      expect(result).toMatchObject({ success: false, writeOutcome: 'not_attempted' });
      expect(result?.errors[0]).toContain('TARGET_DOCUMENT_MISMATCH');
    });

    it('refuses add_dimension when no document is focused', async () => {
      focused = {};
      native({});

      const result = await registry.get('easyeda_pcb_add_dimension')?.handler(context, {
        type: 'length',
        coordinates: [0, 0, 0, -200, 2000, -200, 2000, 0],
        mode: 'apply',
        confirmWrite: true,
      });

      expect(nativePaths()).toEqual([]);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(result?.errors[0]).toContain('NO_FOCUSED_DOCUMENT');
    });

    it('pins the focused PCB on every native call of add_arc', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => ({ state: arcState }),
      });

      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, apply);

      expect(result).toMatchObject({ writeOutcome: 'applied', verified: true });
      const pcbCalls = calls.filter((call) => call.params.path !== FOCUS_PATH);
      expect(pcbCalls).toHaveLength(3);
      for (const call of pcbCalls) expect(call.params.expectedPcbUuid).toBe('pcb-focused');
    });

    it('maps a focus switch refused by the extension guard on create to not_attempted', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => {
          throw guardRefusal();
        },
      });

      const result = await registry.get('easyeda_pcb_add_arc')?.handler(context, apply);

      expect(nativePaths()).toEqual([
        'PCB_PrimitiveArc.getAllPrimitiveId',
        'PCB_PrimitiveArc.create',
      ]);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
    });

    it('carries the pinned PCB on the place_component pre-read, create and read-back', async () => {
      const existing = { primitiveId: 'c-old', x: 0, y: 0, layer: 1, rotation: 0 };
      const placed = {
        primitiveId: 'c-new',
        x: 1000,
        y: 2000,
        layer: 1,
        rotation: 90,
        deviceUuid: 'dev-1',
        deviceLibraryUuid: 'lib-1',
      };
      let listed = 0;
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        () => {
          listed += 1;
          const items = listed === 1 ? [existing] : [existing, placed];
          return { total: items.length, items };
        },
      );

      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, {
        component: { libraryUuid: 'lib-1', uuid: 'dev-1' },
        x: 1000,
        y: 2000,
        rotation: 90,
        mode: 'apply',
        confirmWrite: true,
      });

      expect(result).toMatchObject({ writeOutcome: 'applied', verified: true });
      const pinnedCalls = calls.filter(
        (call) =>
          call.method === 'pcb.listComponents' ||
          call.params.path === 'PCB_PrimitiveComponent.create',
      );
      expect(pinnedCalls).toHaveLength(3);
      for (const call of pinnedCalls) expect(call.params.expectedPcbUuid).toBe('pcb-focused');
    });

    it('refuses place_component in a symbol editor before any library or PCB read', async () => {
      focused = { uuid: 'sym-1', documentType: 2, parentProjectUuid: 'project-1' };
      native({ 'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }) });

      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, {
        component: { libraryUuid: 'lib-1', uuid: 'dev-1' },
        x: 1000,
        y: 2000,
        mode: 'apply',
        confirmWrite: true,
      });

      // The PCB is pinned before the library is resolved (codex-r6 #3).
      expect(nativePaths()).toEqual([]);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
    });
  });

  describe('R4 review: fresh ids and complete inventory equality (#13, #14)', () => {
    const apply = { mode: 'apply', confirmWrite: true };
    const lengthInput = {
      type: 'length',
      coordinates: [0, 0, 0, -200, 2000, -200, 2000, 0],
      layer: 3,
      unit: 'mm',
    };

    it('does not verify an arc id that was listed before the write', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['arc-1'],
        'PCB_PrimitiveArc.create': () => ({ state: arcState }),
        'PCB_PrimitiveArc.get': () => ({ state: arcState }),
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
      expect(result?.errors.join(' ')).toContain('CREATE_NOT_FRESH');
      expect(nativePaths()).not.toContain('PCB_PrimitiveArc.get');
    });

    it('does not verify a dimension id that was listed before the write', async () => {
      native({
        'PCB_PrimitiveDimension.getAllPrimitiveId': () => ['dim-1'],
        'PCB_PrimitiveDimension.create': () => ({ state: { PrimitiveId: 'dim-1' } }),
        'PCB_PrimitiveDimension.get': () => ({
          state: {
            PrimitiveId: 'dim-1',
            DimensionType: 'Length Dimension',
            CoordinateSet: lengthInput.coordinates,
            Layer: 3,
            Unit: 'mm',
          },
        }),
      });
      const result = await registry
        .get('easyeda_pcb_add_dimension')
        ?.handler(context, { ...lengthInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('keeps an undefined arc create unknown when a pre-write arc vanished', async () => {
      let reads = 0;
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => (reads++ === 0 ? ['old'] : []),
        'PCB_PrimitiveArc.create': () => null,
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({
        writeOutcome: 'unknown',
        readBack: { readable: true, candidatePrimitiveIds: [], removedPrimitiveIds: ['old'] },
      });
    });

    it('treats a malformed post-inventory entry as unreadable, never as unchanged', async () => {
      let reads = 0;
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => (reads++ === 0 ? ['old'] : ['old', null]),
        'PCB_PrimitiveArc.create': () => null,
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'unknown', readBack: { readable: false } });
    });

    it('refuses before writing when the pre-inventory has a duplicated id', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['old', 'old'],
        'PCB_PrimitiveArc.create': () => null,
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(nativePaths()).not.toContain('PCB_PrimitiveArc.create');
    });

    const device = { libraryUuid: 'lib-1', uuid: 'dev-1' };
    const placeInput = { component: device, x: 1000, y: 2000, rotation: 90, layer: 1, ...apply };
    const existing = { primitiveId: 'c-old', x: 0, y: 0, layer: 1, rotation: 0 };
    const placed = { primitiveId: 'c-new', x: 1000, y: 2000, layer: 1, rotation: 90 };
    function lists(...seq: unknown[][]) {
      let index = 0;
      return (call: Call) => {
        if (call.method !== 'pcb.listComponents') throw new Error(`unexpected ${call.method}`);
        const items = seq[Math.min(index++, seq.length - 1)];
        return { total: items?.length ?? 0, items };
      };
    }

    it('keeps an undefined placement unknown when a pre-write component vanished', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => null,
        },
        lists([existing], []),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({
        writeOutcome: 'unknown',
        readBack: { readable: true, added: [], removed: ['c-old'] },
      });
    });

    it('does not verify a placement when a pre-write component also vanished', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        lists([existing], [placed]),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'applied', verified: false, success: false });
    });

    it('treats a blank or duplicated component id as an unreadable inventory', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => null,
        },
        lists([existing], [existing, { ...existing, primitiveId: '' }]),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'unknown', readBack: { readable: false } });
    });

    it('flags a stale returned component id instead of verifying it', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-old' } }),
        },
        lists([existing], [existing]),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(result?.error).toContain('CREATE_NOT_FRESH');
    });
  });

  describe('R5 review #13: read-back identity before property verification', () => {
    const apply = { mode: 'apply', confirmWrite: true };

    it('does not verify a fresh arc id whose get() returns a different primitive', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => ['old'],
        'PCB_PrimitiveArc.create': () => ({ state: { ...arcState, PrimitiveId: 'new' } }),
        // Same geometry, but the read-back object is the pre-existing arc.
        'PCB_PrimitiveArc.get': () => ({ state: { ...arcState, PrimitiveId: 'old' } }),
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({
        success: false,
        writeOutcome: 'unknown',
        verified: false,
        primitiveId: 'new',
      });
      expect(result?.errors.join(' ')).toContain('READ_BACK_IDENTITY_MISMATCH');
    });

    it('does not verify a read-back that reports no PrimitiveId', async () => {
      const { PrimitiveId: _omitted, ...anonymous } = arcState;
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { ...arcState, PrimitiveId: 'new' } }),
        'PCB_PrimitiveArc.get': () => ({ state: anonymous }),
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(result?.errors.join(' ')).toContain('READ_BACK_IDENTITY_MISSING');
    });

    it('does not verify a dimension whose read-back identifies another primitive', async () => {
      const coordinates = [0, 0, 0, -200, 2000, -200, 2000, 0];
      native({
        'PCB_PrimitiveDimension.getAllPrimitiveId': () => ['old'],
        'PCB_PrimitiveDimension.create': () => ({ state: { PrimitiveId: 'new' } }),
        'PCB_PrimitiveDimension.get': () => ({
          state: {
            PrimitiveId: 'old',
            DimensionType: 'Length Dimension',
            CoordinateSet: coordinates,
            Layer: 3,
            Unit: 'mm',
          },
        }),
      });
      const result = await registry
        .get('easyeda_pcb_add_dimension')
        ?.handler(context, { type: 'length', coordinates, layer: 3, unit: 'mm', ...apply });
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    const footprint = { libraryUuid: 'lib-1', uuid: 'fp-1', kind: 'footprint' };
    const placeInput = { component: footprint, x: 1000, y: 2000, rotation: 90, layer: 1, ...apply };
    const fpPlaced = {
      primitiveId: 'c-new',
      x: 1000,
      y: 2000,
      layer: 1,
      rotation: 90,
      footprintUuid: 'fp-1',
      footprintLibraryUuid: 'lib-1',
    };
    function lists(...seq: Array<{ total: number; items: unknown[] }>) {
      let index = 0;
      return (call: Call) => {
        if (call.method !== 'pcb.listComponents') throw new Error(`unexpected ${call.method}`);
        return seq[Math.min(index++, seq.length - 1)];
      };
    }
    const libFootprint = { 'LIB_Footprint.get': () => ({ uuid: 'fp-1', libraryUuid: 'lib-1' }) };

    it('verifies a footprint placement whose read-back names the requested footprint', async () => {
      native(
        {
          ...libFootprint,
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        lists({ total: 0, items: [] }, { total: 1, items: [fpPlaced] }),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('does not verify a footprint placement whose read-back names another footprint', async () => {
      native(
        {
          ...libFootprint,
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        lists(
          { total: 0, items: [] },
          { total: 1, items: [{ ...fpPlaced, footprintUuid: 'fp-9' }] },
        ),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
    });

    it('treats a component list shorter than its total as unreadable', async () => {
      native(
        { ...libFootprint, 'PCB_PrimitiveComponent.create': () => null },
        lists({ total: 0, items: [] }, { total: 2, items: [] }),
      );
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, placeInput);
      expect(result).toMatchObject({ writeOutcome: 'unknown', readBack: { readable: false } });
    });
  });
  describe('codex-r6 #1: arc, dimension and placement take the shared writer admission', () => {
    const apply = { mode: 'apply', confirmWrite: true };

    it('refuses an arc (nothing created) while another writer owns an internal group', async () => {
      recordBegin('pcb-focused', 'g-internal', 'other writer', 'internal');
      native({ 'PCB_PrimitiveArc.getAllPrimitiveId': () => [] });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect(result?.errors[0]).toContain('COMMAND_GROUP_BUSY');
      expect(nativePaths()).not.toContain('PCB_PrimitiveArc.create');
    });

    it('refuses a dimension while a dangling group holds the PCB', async () => {
      recordBegin('pcb-focused', 'g-old', 'user batch', 'external');
      const { markDangling } = await import('../../../src/tools/pcb-command-group.js');
      markDangling('pcb-focused', 'timed out');
      native({ 'PCB_PrimitiveDimension.getAllPrimitiveId': () => [] });
      const result = await registry.get('easyeda_pcb_add_dimension')?.handler(context, {
        type: 'radius',
        coordinates: [0, 0, 10, 10, 20, 20],
        ...apply,
      });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(result?.errors[0]).toContain('COMMAND_GROUP_DANGLING');
      expect(nativePaths()).not.toContain('PCB_PrimitiveDimension.create');
    });

    it('settles a timed-out arc create with an ungrouped-write marker before release', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => {
          throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
        },
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'unknown' });
      expect(result?.errors.join(' ')).toContain('COMMAND_GROUP_DANGLING');
      expect(getOpenGroup('pcb-focused')).toMatchObject({ owner: 'ungrouped-write' });
    });

    it('joins an open user group for a verified arc and leaves it open', async () => {
      recordBegin('pcb-focused', 'g-user', 'user batch', 'external');
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => ({ state: arcState }),
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(getOpenGroup('pcb-focused')).toMatchObject({ groupId: 'g-user', state: 'open' });
    });

    it('does not verify an arc whose no-net read-back is unobservable (null)', async () => {
      native({
        'PCB_PrimitiveArc.getAllPrimitiveId': () => [],
        'PCB_PrimitiveArc.create': () => ({ state: { PrimitiveId: 'arc-1' } }),
        'PCB_PrimitiveArc.get': () => ({ state: { ...arcState, Net: null } }),
      });
      const result = await registry
        .get('easyeda_pcb_add_arc')
        ?.handler(context, { ...arcInput, ...apply });
      expect(result).toMatchObject({ writeOutcome: 'applied', verified: false });
    });

    it('refuses a placement while an internal group holds the PCB', async () => {
      recordBegin('pcb-focused', 'g-internal', 'other writer', 'internal');
      native({ 'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-1' }) }, () => ({
        total: 0,
        items: [],
      }));
      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, {
        component: { libraryUuid: 'lib-1', uuid: 'dev-1' },
        x: 1000,
        y: 2000,
        ...apply,
      });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(result?.error).toContain('COMMAND_GROUP_BUSY');
      expect(nativePaths()).not.toContain('PCB_PrimitiveComponent.create');
    });
  });

  describe('codex-r6 #3: placement pins the PCB before library resolution', () => {
    const input = {
      component: { libraryUuid: 'lib-1', uuid: 'dev-1' },
      x: 1000,
      y: 2000,
      rotation: 90,
      layer: 1,
      mode: 'apply',
      confirmWrite: true,
    };

    it('refuses when focus moves to another PCB during LIB_Device.get', async () => {
      // The extension guard refuses any pinned call while another document is focused.
      const guarded = (call: Call) => {
        const pin = call.params.expectedPcbUuid;
        if (pin !== undefined && pin !== focused.uuid) {
          throw Object.assign(new Error('Refusing: focused document changed'), {
            code: 'TARGET_DOCUMENT_MISMATCH',
          });
        }
      };
      native(
        {
          'LIB_Device.get': () => {
            focused = { uuid: 'pcb-B', documentType: 3, parentProjectUuid: 'project-1' };
            return { uuid: 'dev-1', libraryUuid: 'lib-1' };
          },
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        () => ({ total: 0, items: [] }),
      );
      const inner = respond;
      respond = (call) => {
        guarded(call);
        return inner(call);
      };
      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, input);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect(nativePaths()).not.toContain('PCB_PrimitiveComponent.create');
      const focusRead = calls.findIndex((c) => c.params.path === FOCUS_PATH);
      const libRead = calls.findIndex((c) => c.params.path === 'LIB_Device.get');
      expect(focusRead).toBeGreaterThanOrEqual(0);
      expect(focusRead).toBeLessThan(libRead);
    });

    it('refuses a library item owned by another library than requested', async () => {
      native(
        {
          'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-other' }),
          'PCB_PrimitiveComponent.create': () => ({ state: { PrimitiveId: 'c-new' } }),
        },
        () => ({ total: 0, items: [] }),
      );
      const result = await registry.get('easyeda_pcb_place_component')?.handler(context, input);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted', verified: false });
      expect(result?.error).toContain('LIBRARY_ITEM_MISMATCH');
      expect(result?.libraryItem).toBeUndefined();
      expect(nativePaths()).toEqual(['LIB_Device.get']);
    });

    it('also refuses a contradictory library owner in preview', async () => {
      native({ 'LIB_Device.get': () => ({ uuid: 'dev-1', libraryUuid: 'lib-other' }) });
      const result = await registry
        .get('easyeda_pcb_place_component')
        ?.handler(context, { ...input, mode: 'preview', confirmWrite: undefined });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted', success: false });
      expect(result?.error).toContain('LIBRARY_ITEM_MISMATCH');
    });
  });
});
