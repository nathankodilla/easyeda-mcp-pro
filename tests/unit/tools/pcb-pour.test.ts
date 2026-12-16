import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, handleRegisteredToolCall } from '../../../src/tools/registry.js';
import { type ToolContext } from '../../../src/tools/types.js';
import {
  IMAGE_TIMEOUT_MS,
  POUR_TIMEOUT_MS,
  REBUILD_POURS_TIMEOUT_MS,
  handlePcbRebuildPours,
  registerPcbPourTools,
} from '../../../src/tools/L1_pcb_pour.js';
import {
  activeWriterCount,
  getOpenGroup,
  markDangling,
  recordBegin,
  recordClosed,
  reserveClose,
  reserveGroup,
  resetPcbCommandGroupsForTests,
  runInPcbCommandGroup,
} from '../../../src/tools/pcb-command-group.js';
import {
  MAX_IMAGE_BYTES,
  parseImageHeader,
  pourGeometryIssues,
  pourPolygonSource,
  sourceBounds,
} from '../../../src/pcb-layout/pour-plan.js';

type Call = { method: string; params: Record<string, unknown>; opts?: { timeoutMs?: number } };

function timeoutError(): Error {
  return Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
}

function bridgeError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** Minimal PNG header (signature + IHDR) for width x height. */
function pngBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

const POUR_INPUT = {
  netName: 'GND',
  layer: 1,
  rectangle: { x: 0, y: 1000, width: 500, height: 300 },
};

describe('pour-plan', () => {
  it('validates polygons and builds native sources', () => {
    const triangle = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 50, y: 80 },
    ];
    expect(pourGeometryIssues({ kind: 'polygon', points: triangle })).toEqual([]);
    expect(pourPolygonSource({ kind: 'polygon', points: triangle })).toEqual([
      0,
      0,
      'L',
      100,
      0,
      50,
      80,
      0,
      0,
    ]);
    const bowtie = [
      { x: 0, y: 0 },
      { x: 200, y: 100 },
      { x: 200, y: 0 },
      { x: 0, y: 50 },
    ];
    expect(pourGeometryIssues({ kind: 'polygon', points: bowtie })).toEqual([
      'polygon edges cross or touch.',
    ]);
    expect(sourceBounds(['R', 1, 2, 3, 4, 0, 0])).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(sourceBounds([0, 0, 'L', 10, 0, 10, -5, 0, 0])).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 5,
    });
  });

  it('parses PNG and JPEG headers and rejects other bytes', () => {
    expect(parseImageHeader(pngBytes(20, 10))).toEqual({
      mimeType: 'image/png',
      width: 20,
      height: 10,
    });
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x30,
      0x00, 0x40, 0x03,
    ]);
    expect(parseImageHeader(jpeg)).toEqual({ mimeType: 'image/jpeg', width: 64, height: 48 });
    expect(parseImageHeader(Buffer.from('GIF89a........'))).toBeUndefined();
    expect(parseImageHeader(pngBytes(9000, 10))).toBeUndefined();
  });
});

describe('PCB pour and image tools', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let calls: Call[];
  let respond: (call: Call) => unknown;
  let artifactDir: string;

  beforeEach(() => {
    resetPcbCommandGroupsForTests();
    registry = new ToolRegistry();
    registerPcbPourTools(registry);
    calls = [];
    respond = () => {
      throw new Error('unexpected bridge call');
    };
    artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pour-art-'));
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
      config: { bridgeTimeoutMs: 1000, artifactDir, BRIDGE_MAX_PAYLOAD_SIZE: 1_048_576 },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    } as unknown as ToolContext;
  });

  afterEach(() => {
    fs.rmSync(artifactDir, { recursive: true, force: true });
  });

  /** api.call by native path (focused PCB pcb-1 in project-1), other methods via `other`. */
  function bridge(
    other: (call: Call) => unknown,
    nativeHandlers: Record<string, () => unknown> = {},
  ) {
    respond = (call) => {
      if (call.method !== 'api.call') return other(call);
      const p = String(call.params.path);
      if (nativeHandlers[p]) return { result: nativeHandlers[p]!() };
      if (p === 'DMT_SelectControl.getCurrentDocumentInfo') {
        return { result: { uuid: 'pcb-1', documentType: 3, parentProjectUuid: 'project-1' } };
      }
      if (p === 'DMT_Project.getCurrentProjectInfo') return { result: { uuid: 'project-1' } };
      throw new Error(`unexpected ${p}`);
    };
  }

  const pourTool = () => registry.get('easyeda_pcb_add_pour')!;
  const imageTool = () => registry.get('easyeda_pcb_add_image')!;
  const methods = () =>
    calls.map((c) => (c.method === 'api.call' ? String(c.params.path) : c.method));

  it('registers the pour as high risk and the image as medium risk', () => {
    expect(pourTool()).toMatchObject({
      profile: 'full',
      risk: 'high',
      confirmWrite: true,
      confirmationPolicy: 'apply-mode',
      sideEffect: 'design-mutation',
      group: 'pcb-write',
      version: '1.0.0',
      annotations: { destructiveHint: true },
    });
    expect(imageTool()).toMatchObject({ risk: 'medium', group: 'pcb-write', profile: 'full' });
  });

  describe('easyeda_pcb_add_pour', () => {
    it('previews with pcb.zonePreflight (projectId + pinned PCB) and never writes', async () => {
      bridge((call) => {
        expect(call.method).toBe('pcb.zonePreflight');
        return { activePcb: true, netVerified: true, layerVerified: true, boardGeometry: null };
      });
      const result = await pourTool().handler(context, POUR_INPUT);
      expect(methods()).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
        'DMT_Project.getCurrentProjectInfo',
        'pcb.zonePreflight',
      ]);
      expect(calls[2]!.params).toEqual({
        netName: 'GND',
        layer: 1,
        rectangle: POUR_INPUT.rectangle,
        projectId: 'project-1',
        expectedPcbUuid: 'pcb-1',
      });
      expect(result).toMatchObject({
        success: true,
        mode: 'preview',
        writeOutcome: 'not_attempted',
        persisted: false,
        plan: { path: 'PCB_PrimitivePour.create', polygonSource: ['R', 0, 1000, 500, 300, 0, 0] },
        liveReadiness: { available: true, blockers: [] },
      });
    });

    it('refuses invalid geometry and unconfirmed apply before any bridge call', async () => {
      const { rectangle: _r, ...rest } = POUR_INPUT;
      const bowtie = await pourTool().handler(context, {
        ...rest,
        polygon: [
          { x: 0, y: 0 },
          { x: 100, y: 100 },
          { x: 100, y: 0 },
          { x: 0, y: 100 },
        ],
      });
      const unconfirmed = await pourTool().handler(context, { ...POUR_INPUT, mode: 'apply' });
      expect(calls).toHaveLength(0);
      expect(bowtie).toMatchObject({ writeOutcome: 'not_attempted', success: false });
      expect(unconfirmed.errors[0]).toContain('CONFIRM_WRITE_REQUIRED');
    });

    it('applies through one pcb.addPour RPC with a nonce name and maps created_filled', async () => {
      bridge(() => ({
        outcome: 'created_filled',
        pourId: 'p1',
        persisted: false,
        capabilities: { rebuildByIds: true, rebuildByLayer: true, commandGroup: true },
        commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'committed' },
        rebuild: [
          {
            strategy: 'ids',
            fillCount: 1,
            returnedCount: 1,
            returnedPourIds: ['p1'],
            matched: true,
          },
        ],
        fill: { pouredIds: ['f1'], fillCount: 1 },
        rollback: 'not_needed',
        collateralPourIds: [],
        warnings: ['priority: requested 1, effective 3.'],
        errors: [],
      }));
      const result = await pourTool().handler(context, {
        ...POUR_INPUT,
        pourName: 'GND top',
        priority: 1,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(methods()).toEqual(['DMT_SelectControl.getCurrentDocumentInfo', 'pcb.addPour']);
      const sent = calls[1]!;
      expect(sent.opts).toEqual({ timeoutMs: POUR_TIMEOUT_MS });
      expect(sent.params.expectedPcbUuid).toBe('pcb-1');
      expect(sent.params.pourName).toMatch(/^GND top mcp-[0-9a-f]{8}$/);
      expect(sent.params.commandGroup).toBeUndefined();
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: true,
        outcome: 'created_filled',
        pourId: 'p1',
        persisted: false,
        capabilities: { rebuildByIds: true },
        warnings: ['priority: requested 1, effective 3.'],
      });
      expect(result.nonce).toBe(String(sent.params.pourName).slice(-12));
    });

    it('maps a verified rollback to not_applied and a dangling group to a tracked dangling state', async () => {
      bridge(() => ({
        outcome: 'rolled_back',
        commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'rolled_back' },
        rollback: 'compensated',
        rollbackReadBack: { pourAbsent: true, layerCopperMatchesBaseline: true },
        errors: ['No copper fill is attributed to the new pour.'],
      }));
      const rolled = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(rolled).toMatchObject({
        success: false,
        writeOutcome: 'not_applied',
        rollback: 'compensated',
        outcome: 'rolled_back',
      });

      bridge(() => ({
        outcome: 'unknown',
        commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'dangling' },
        rollback: 'partial',
        errors: ['rollbackCommandGroup did not return true'],
      }));
      const dangling = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(dangling).toMatchObject({ writeOutcome: 'unknown', rollback: 'partial' });
      expect(getOpenGroup('pcb-1')?.state).toBe('dangling');
      calls = [];
      const refused = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(methods()).toEqual(['DMT_SelectControl.getCurrentDocumentInfo']);
      expect(refused.errors[0]).toContain('COMMAND_GROUP_DANGLING');
    });

    it('passes commandGroup external when a user group is open on the pinned PCB', async () => {
      recordBegin('pcb-1', 'g-user', 'user batch', 'external');
      bridge(() => ({
        outcome: 'created_filled',
        pourId: 'p1',
        commandGroup: { mechanism: 'external-group', state: 'external' },
        errors: [],
      }));
      await pourTool().handler(context, { ...POUR_INPUT, mode: 'apply', confirmWrite: true });
      expect(calls[1]!.params.commandGroup).toBe('external');
    });

    it('on timeout reports unknown, reads back once by nonce and never retries', async () => {
      let sentName = '';
      bridge(
        (call) => {
          sentName = String(call.params.pourName);
          throw timeoutError();
        },
        {
          'PCB_PrimitivePour.getAll': () => [
            {
              state: {
                PrimitiveId: 'p9',
                PourName: sentName,
                ComplexPolygon: { source: ['R', 0, 1000, 500, 300, 0, 0] },
              },
            },
            { state: { PrimitiveId: 'p-other', PourName: 'other' } },
          ],
        },
      );
      const result = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(methods()).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
        'pcb.addPour',
        'PCB_PrimitivePour.getAll',
      ]);
      expect(calls[2]!.params.args).toEqual(['GND', 1]);
      expect(result).toMatchObject({
        success: false,
        writeOutcome: 'unknown',
        readBack: {
          readable: true,
          matches: [{ primitiveId: 'p9', pourName: sentName, geometryMatches: true }],
        },
      });
      expect(result.errors.join(' ')).toContain('no automatic rollback or retry');
    });

    it('maps extension pre-write refusals to not_attempted without a read-back', async () => {
      bridge(() => {
        throw bridgeError('NET_NOT_FOUND', 'Net GND is not on this PCB.');
      });
      const result = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(methods()).toEqual(['DMT_SelectControl.getCurrentDocumentInfo', 'pcb.addPour']);
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(result.errors[0]).toContain('NET_NOT_FOUND');

      bridge(() => {
        throw bridgeError('COMMAND_GROUP_STATE_UNKNOWN');
      });
      await pourTool().handler(context, { ...POUR_INPUT, mode: 'apply', confirmWrite: true });
      expect(getOpenGroup('pcb-1')?.state).toBe('dangling');
    });

    it('refuses apply when the focused document is not a PCB', async () => {
      bridge(() => ({}), {
        'DMT_SelectControl.getCurrentDocumentInfo': () => ({ uuid: 'sch-1', documentType: 1 }),
      });
      const result = await pourTool().handler(context, {
        ...POUR_INPUT,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
      expect(result.errors[0]).toContain('TARGET_DOCUMENT_MISMATCH');
      expect(methods()).not.toContain('pcb.addPour');
    });

    it('returns schema-valid results through the registry wrapper', async () => {
      bridge((call) =>
        call.method === 'pcb.zonePreflight'
          ? { activePcb: true, netVerified: false, layerVerified: true, boardGeometry: null }
          : {
              outcome: 'created_unfilled',
              pourId: 'p1',
              capabilities: { rebuildByIds: false, rebuildByLayer: false, commandGroup: false },
              commandGroup: { mechanism: 'none', state: 'none' },
              rollback: 'not_needed',
              warnings: ['No copper fill is attributed to the new pour (allowUnfilled).'],
              errors: [],
            },
      );
      const preview = (await handleRegisteredToolCall(pourTool(), context, POUR_INPUT, {})) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      expect(preview.isError).toBeFalsy();
      expect(preview.structuredContent).toMatchObject({
        liveReadiness: { blockers: ['net-not-in-active-pcb'] },
      });
      const applied = (await handleRegisteredToolCall(
        pourTool(),
        context,
        { ...POUR_INPUT, allowUnfilled: true, mode: 'apply', confirmWrite: true },
        {},
      )) as { isError?: boolean; structuredContent?: Record<string, unknown> };
      expect(applied.isError).toBeFalsy();
      expect(applied.structuredContent).toMatchObject({
        writeOutcome: 'applied',
        outcome: 'created_unfilled',
        success: true,
      });
    });

    describe('command-group reservation protocol (R3 #7)', () => {
      const APPLY = { ...POUR_INPUT, mode: 'apply', confirmWrite: true };
      const committed = {
        outcome: 'created_filled',
        pourId: 'p1',
        commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'committed' },
        rebuild: [{ strategy: 'ids', fillCount: 2, returnedPourIds: ['p1'], matched: true }],
        errors: [],
      };

      it('refuses while an explicit begin or a close is in flight, without dispatching', async () => {
        bridge(() => committed);
        const begin = reserveGroup('pcb-1', 'explicit', 'external')!;
        const inFlight = await pourTool().handler(context, APPLY);
        expect(inFlight).toMatchObject({ writeOutcome: 'not_attempted' });
        expect(inFlight.errors[0]).toContain('COMMAND_GROUP_BUSY');
        begin.release();
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        reserveClose('pcb-1', 'commit', 'g-user', { name: 'user batch', owner: 'external' });
        const closing = await pourTool().handler(context, APPLY);
        expect(closing.errors[0]).toContain('COMMAND_GROUP_BUSY');
        expect(methods()).not.toContain('pcb.addPour');
      });

      it('reserves the PCB for the whole internally grouped RPC and releases on a settled reply', async () => {
        let reply!: (value: unknown) => void;
        bridge(
          () =>
            new Promise((resolve) => {
              reply = resolve;
            }),
        );
        const pour = pourTool().handler(context, APPLY);
        for (let i = 0; i < 50 && !methods().includes('pcb.addPour'); i++) await Promise.resolve();
        expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'internal', state: 'open' });
        expect(reserveGroup('pcb-1', 'explicit', 'external')).toBeUndefined();
        await expect(
          runInPcbCommandGroup(context, 'writer', { pcbUuid: 'pcb-1' }, async () => 1),
        ).rejects.toMatchObject({ code: 'COMMAND_GROUP_BUSY' });
        reply(committed);
        await expect(pour).resolves.toMatchObject({ writeOutcome: 'applied', verified: true });
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      });

      it('maps a timed-out group commit to unknown and keeps the reservation dangling', async () => {
        for (const commandGroup of [
          { mechanism: 'command-group', groupId: 'g1', state: 'dangling', timedOut: true },
          {
            mechanism: 'command-group',
            groupId: 'g1',
            state: 'committed',
            nativeStatus: 'timeout',
          },
          { mechanism: 'command-group', groupId: 'g1', state: 'timeout' },
        ]) {
          resetPcbCommandGroupsForTests();
          bridge(() => ({ ...committed, commandGroup }));
          const result = await pourTool().handler(context, APPLY);
          expect(result).toMatchObject({
            writeOutcome: 'unknown',
            verified: false,
            outcome: 'created_filled',
          });
          expect(result.errors.join(' ')).toContain('timed out');
          expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g1', state: 'dangling' });
        }
      });

      it('never maps the uncommittedOutcome of a timed-out extension commit to applied (z4 shape)', async () => {
        bridge(() => ({
          outcome: 'unknown',
          commitTimedOut: true,
          uncommittedOutcome: 'created_filled',
          pourId: 'p1',
          commandGroup: {
            mechanism: 'command-group',
            groupId: 'g1',
            state: 'dangling',
            closeTimedOut: 'commit',
          },
          rollback: 'not_needed',
          warnings: ['commitCommandGroup timed out and may still complete'],
          errors: [],
        }));
        const result = await pourTool().handler(context, APPLY);
        expect(pourTool().outputSchema.safeParse(result).success).toBe(true);
        expect(result).toMatchObject({
          success: false,
          writeOutcome: 'unknown',
          verified: false,
          outcome: 'unknown',
          commitTimedOut: true,
          uncommittedOutcome: 'created_filled',
        });
        expect(result.errors.join(' ')).toContain('timed out');
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g1', state: 'dangling' });
      });

      it('never reports applied when the extension could not close its group', async () => {
        bridge(() => ({
          ...committed,
          commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'dangling' },
        }));
        const result = await pourTool().handler(context, APPLY);
        expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g1', state: 'dangling' });
      });

      it('never releases an unknown outcome as settled: the internal reservation turns dangling', async () => {
        // The extension closed its own group (committed) but could not grade the pour.
        bridge(() => ({
          outcome: 'unknown',
          commandGroup: { mechanism: 'command-group', groupId: 'g1', state: 'committed' },
          errors: ['Pour.create returned no readable id'],
        }));
        const result = await pourTool().handler(context, APPLY);
        expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
        expect(result.errors.join(' ')).toContain('ended with an unknown outcome');
        expect(getOpenGroup('pcb-1')).toMatchObject({ state: 'dangling' });
        calls = [];
        const next = await pourTool().handler(context, APPLY);
        expect(next).toMatchObject({ writeOutcome: 'not_attempted' });
      });

      it('turns the reservation dangling after a timed-out RPC and releases it on a pre-write refusal', async () => {
        bridge(
          () => {
            throw timeoutError();
          },
          { 'PCB_PrimitivePour.getAll': () => [] },
        );
        await pourTool().handler(context, APPLY);
        expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'internal', state: 'dangling' });
        resetPcbCommandGroupsForTests();
        bridge(() => {
          throw bridgeError('NET_NOT_FOUND');
        });
        await pourTool().handler(context, APPLY);
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      });

      it('a late timeout inside a joined user group never dangles a later group', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        bridge(
          () => {
            // The user's group is closed and a new one begun while the RPC runs.
            recordBegin('pcb-1', 'g-next', 'next batch', 'external');
            throw timeoutError();
          },
          { 'PCB_PrimitivePour.getAll': () => [] },
        );
        const result = await pourTool().handler(context, APPLY);
        expect(calls.find((c) => c.method === 'pcb.addPour')?.params.commandGroup).toBe('external');
        expect(result).toMatchObject({ writeOutcome: 'unknown' });
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-next', state: 'open' });
      });

      it('holds a writer reservation on a joined user group until the reply settles (R4 #6)', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        let reply!: (value: unknown) => void;
        bridge(
          () =>
            new Promise((resolve) => {
              reply = resolve;
            }),
        );
        const pour = pourTool().handler(context, APPLY);
        for (let i = 0; i < 50 && !methods().includes('pcb.addPour'); i++) await Promise.resolve();
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(1);
        // Neither a commit/rollback nor a forget can close the group underneath the pour.
        expect(
          reserveClose('pcb-1', 'commit', 'g-user', { name: 'user batch', owner: 'external' }),
        ).toBeUndefined();
        markDangling('pcb-1', 'probe');
        expect(recordClosed('pcb-1', 'g-user')).toBe(false);
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        reply({
          outcome: 'created_filled',
          pourId: 'p1',
          commandGroup: { mechanism: 'external-group', state: 'external' },
          errors: [],
        });
        await expect(pour).resolves.toMatchObject({ writeOutcome: 'applied' });
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
        const close = reserveClose('pcb-1', 'commit', 'g-user', {
          name: 'user batch',
          owner: 'external',
        });
        expect(close).toBeDefined();
        close!.closed();
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      });

      it('releases the writer reservation when the joined RPC throws', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        bridge(() => {
          throw bridgeError('NET_NOT_FOUND');
        });
        await pourTool().handler(context, APPLY);
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'open' });
      });

      it('dangles a joined user group after any stage timeout or unknown outcome (R4 #11)', async () => {
        const replies: Array<Record<string, unknown>> = [
          // Rebuild timed out inside the joined group (evaluated before settlement).
          {
            outcome: 'created_filled',
            pourId: 'p1',
            commandGroup: { mechanism: 'external-group', state: 'external' },
            rebuild: [{ strategy: 'ids', timedOut: true }],
            errors: [],
          },
          // Current extension shape of a timed-out Pour.create: only outcome unknown + text.
          {
            outcome: 'unknown',
            commandGroup: { mechanism: 'external-group', state: 'external' },
            errors: ['Pour.create threw: TIMEOUT', 'Pour.create timed out (pour ids unreadable)'],
          },
          // Structured create/compensation timeout flags.
          {
            outcome: 'rolled_back',
            commandGroup: { mechanism: 'external-group', state: 'external' },
            create: { timedOut: true },
            errors: [],
          },
          {
            outcome: 'rolled_back',
            commandGroup: { mechanism: 'external-group', state: 'external' },
            compensation: { status: 'timeout' },
            errors: [],
          },
        ];
        for (const body of replies) {
          resetPcbCommandGroupsForTests();
          recordBegin('pcb-1', 'g-user', 'user batch', 'external');
          bridge(() => body);
          const result = await pourTool().handler(context, APPLY);
          expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
          expect(result.errors.join(' ')).toContain('easyeda_pcb_command_group');
          expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'dangling' });
          expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
        }
      });

      it('dangles a joined user group after a post-write RPC failure', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        bridge(
          () => {
            throw bridgeError('NATIVE_ERROR', 'boom');
          },
          { 'PCB_PrimitivePour.getAll': () => [] },
        );
        const result = await pourTool().handler(context, APPLY);
        expect(result).toMatchObject({ writeOutcome: 'unknown' });
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'dangling' });
      });

      it('keeps a joined user group open after a settled, known outcome', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        bridge(() => ({
          outcome: 'rolled_back',
          commandGroup: { mechanism: 'external-group', state: 'external' },
          rollback: 'compensated',
          errors: ['No copper fill is attributed to the new pour.'],
        }));
        const result = await pourTool().handler(context, APPLY);
        expect(result).toMatchObject({ writeOutcome: 'not_applied' });
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'open' });
      });

      it('maps top-level timedOut / nativeStatus / timedOutStages to unknown and names the stage', async () => {
        const shapes: Array<[Record<string, unknown>, string]> = [
          [{ timedOut: true, nativeStatus: 'timeout', timedOutStages: ['delete'] }, 'delete'],
          [{ timedOutStages: ['verify', 'inventory'] }, 'verify, inventory'],
          [{ nativeStatus: 'timeout' }, 'unnamed native step'],
          [{ timedOut: true, timedOutStages: ['readback'] }, 'readback'],
        ];
        for (const external of [true, false]) {
          for (const [flags, stage] of shapes) {
            resetPcbCommandGroupsForTests();
            if (external) recordBegin('pcb-1', 'g-user', 'user batch', 'external');
            bridge(() => ({
              outcome: 'rolled_back',
              commandGroup: external
                ? { mechanism: 'external-group', state: 'external' }
                : { mechanism: 'command-group', groupId: 'g1', state: 'dangling' },
              rollback: 'failed',
              errors: [],
              ...flags,
            }));
            const result = await pourTool().handler(context, APPLY);
            expect(result).toMatchObject({ writeOutcome: 'unknown', verified: false });
            expect(result.errors.join(' ')).toContain(`pcb.addPour timed out in: ${stage}`);
            expect(getOpenGroup('pcb-1')).toMatchObject({
              groupId: external ? 'g-user' : 'g1',
              state: 'dangling',
            });
          }
        }
      });

      it('names a timed-out group close in the message', async () => {
        bridge(() => ({
          ...committed,
          commandGroup: {
            mechanism: 'command-group',
            groupId: 'g1',
            state: 'dangling',
            closeTimedOut: 'rollback',
          },
        }));
        const result = await pourTool().handler(context, APPLY);
        expect(result.errors.join(' ')).toContain('timed out in: command-group rollback');
      });

      it('verifies created_filled only with a matched rebuild attempt for the new pour', async () => {
        const attempts: Array<Array<Record<string, unknown>>> = [
          [],
          [{ strategy: 'ids', fillCount: 2 }],
          [{ strategy: 'ids', fillCount: 2, returnedPourIds: ['p1'], matched: false }],
          [{ strategy: 'ids', fillCount: 2, returnedPourIds: ['other'], matched: true }],
          [{ strategy: 'ids', fillCount: 2, returnedPourIds: null, matched: true }],
        ];
        for (const rebuild of attempts) {
          resetPcbCommandGroupsForTests();
          bridge(() => ({ ...committed, rebuild }));
          const result = await pourTool().handler(context, APPLY);
          expect(result).toMatchObject({
            success: false,
            writeOutcome: 'applied',
            verified: false,
          });
          expect(result.errors.join(' ')).toContain('FILL_UNVERIFIED');
        }
        resetPcbCommandGroupsForTests();
        bridge(() => ({
          ...committed,
          rebuild: [
            { strategy: 'ids', timedOut: false, returnedPourIds: null, matched: false },
            { strategy: 'layer', fillCount: 2, returnedPourIds: ['x', 'p1'], matched: true },
          ],
        }));
        const verified = await pourTool().handler(context, APPLY);
        expect(verified).toMatchObject({ success: true, writeOutcome: 'applied', verified: true });
      });
    });

    it('requires confirmWrite through the registry wrapper', async () => {
      const response = await handleRegisteredToolCall(
        pourTool(),
        context,
        { ...POUR_INPUT, mode: 'apply' },
        {},
      );
      expect(JSON.stringify(response)).toContain('CONFIRM_WRITE_REQUIRED');
      expect(calls).toHaveLength(0);
    });
  });

  describe('handlePcbRebuildPours', () => {
    it('calls pcb.rebuildPours on the pinned PCB and maps per-pour results', async () => {
      bridge(() => ({
        strategy: 'ids',
        complete: true,
        nativeStatus: 'ok',
        nativeReturnedCount: 1,
        capabilities: { rebuildByIds: true, rebuildByLayer: false, commandGroup: true },
        returnedPourIds: ['p1', 'p2'],
        results: [
          { pourId: 'p1', status: 'rebuilt', fillCount: 2 },
          { pourId: 'p2', status: 'rebuilt', fillCount: 1 },
        ],
        unverifiedPourIds: [],
        allTargetsVerified: true,
        collateralPourIds: [],
      }));
      const result = await handlePcbRebuildPours(context, {
        strategy: 'ids',
        pourIds: ['p1', 'p2'],
      });
      expect(calls[1]).toMatchObject({
        method: 'pcb.rebuildPours',
        params: { strategy: 'ids', pourIds: ['p1', 'p2'], expectedPcbUuid: 'pcb-1' },
        opts: { timeoutMs: REBUILD_POURS_TIMEOUT_MS },
      });
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        verified: true,
        complete: true,
        persisted: false,
      });
      expect(result.results).toHaveLength(2);
    });

    describe('rebuild correlation (R4 #10, extension allTargetsVerified contract)', () => {
      const accepted = {
        strategy: 'ids',
        complete: true,
        nativeStatus: 'ok',
        collateralPourIds: [],
      };

      it('never verifies existing copper when native returned no record for the pour', async () => {
        // Inner-layer pour with old copper; native rebuildCopperRegions returned [].
        bridge(() => ({
          ...accepted,
          nativeReturnedCount: 0,
          returnedPourIds: [],
          copperChanged: false,
          results: [
            { pourId: 'p1', status: 'unverified', reason: 'unsupported-inner-layer', fillCount: 3 },
          ],
          unverifiedPourIds: ['p1'],
          allTargetsVerified: false,
        }));
        const result = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
        expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
        expect(result.errors.join(' ')).toContain(
          'REBUILD_UNVERIFIED: p1 (unverified: unsupported-inner-layer)',
        );
      });

      it('treats absent or contradictory verification fields as unverified', async () => {
        const rebuilt = [
          { pourId: 'p1', status: 'rebuilt' },
          { pourId: 'p2', status: 'rebuilt' },
        ];
        for (const reply of [
          // Older extension: no allTargetsVerified / unverifiedPourIds at all.
          { results: rebuilt },
          { results: rebuilt, unverifiedPourIds: [] },
          { results: rebuilt, allTargetsVerified: true },
          { results: rebuilt, allTargetsVerified: 'yes', unverifiedPourIds: [] },
          // allTargetsVerified contradicted by the per-id lists.
          { results: rebuilt, allTargetsVerified: true, unverifiedPourIds: ['p2'] },
          {
            results: [rebuilt[0], { pourId: 'p2', status: 'unverified', reason: 'omitted' }],
            allTargetsVerified: true,
            unverifiedPourIds: [],
          },
          // A requested id missing from the results.
          { results: [rebuilt[0]], allTargetsVerified: true, unverifiedPourIds: [] },
        ]) {
          resetPcbCommandGroupsForTests(); // an unknown ungrouped write leaves a marker
          bridge(() => ({ ...accepted, nativeReturnedCount: 2, ...reply }));
          const result = await handlePcbRebuildPours(context, {
            strategy: 'ids',
            pourIds: ['p1', 'p2'],
          });
          expect(result).toMatchObject({
            success: false,
            writeOutcome: 'unknown',
            verified: false,
          });
          expect(result.errors.join(' ')).toContain('REBUILD_UNVERIFIED');
        }
      });

      it('maps a timed-out post-state read of an accepted rebuild to unknown', async () => {
        bridge(() => ({
          ...accepted,
          nativeReturnedCount: 1,
          timedOut: true,
          readBackTimedOut: true,
          complete: false,
          returnedPourIds: ['p1'],
          results: [{ pourId: 'p1', status: 'unverified' }],
          unverifiedPourIds: ['p1'],
          allTargetsVerified: false,
        }));
        const result = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
        expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
        expect(result.errors.join(' ')).toContain('post-state read timed out');
      });

      it('verifies a layer rebuild only when every reported target is verified', async () => {
        bridge(() => ({
          ...accepted,
          strategy: 'layer',
          nativeReturnedCount: 0,
          results: [],
          unverifiedPourIds: [],
          allTargetsVerified: true,
        }));
        const empty = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(empty).toMatchObject({ writeOutcome: 'unknown', verified: false });
        resetPcbCommandGroupsForTests(); // an unknown ungrouped write leaves a marker
        bridge(() => ({
          ...accepted,
          strategy: 'layer',
          nativeReturnedCount: 1,
          returnedPourIds: ['p1'],
          results: [
            { pourId: 'p1', status: 'rebuilt' },
            { pourId: 'p3', status: 'unverified', reason: 'omitted' },
          ],
          unverifiedPourIds: ['p3'],
          allTargetsVerified: false,
        }));
        const partial = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(partial).toMatchObject({ writeOutcome: 'unknown', verified: false });
        expect(partial.errors.join(' ')).toContain('p3 (unverified: omitted)');
        resetPcbCommandGroupsForTests(); // an unknown ungrouped write leaves a marker
        bridge(() => ({
          ...accepted,
          strategy: 'layer',
          nativeReturnedCount: 1,
          returnedPourIds: ['p1'],
          results: [{ pourId: 'p1', status: 'rebuilt' }],
          unverifiedPourIds: [],
          allTargetsVerified: true,
        }));
        const full = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(full).toMatchObject({ success: true, writeOutcome: 'applied', verified: true });
      });
    });

    it('maps a thrown native rebuild with unchanged copper to not_applied, never verified', async () => {
      bridge(() => ({
        strategy: 'ids',
        complete: true,
        nativeStatus: 'error',
        nativeReturnedCount: null,
        error: 'native failed',
        copperChanged: false,
        results: [{ pourId: 'p1', status: 'error', fillCount: 3, changed: false }],
        collateralPourIds: [],
      }));
      const result = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
      expect(result).toMatchObject({
        success: false,
        writeOutcome: 'not_applied',
        verified: false,
      });
      expect(result.results).toEqual([
        { pourId: 'p1', status: 'error', fillCount: 3, changed: false },
      ]);
      expect(result.errors.join(' ')).toContain('native failed');
    });

    it('maps a timed-out native rebuild to unknown even when copper read back unchanged', async () => {
      bridge(() => ({
        strategy: 'ids',
        complete: true,
        nativeStatus: 'timeout',
        nativeReturnedCount: null,
        error: 'TIMEOUT: native call timed out',
        copperChanged: false,
        results: [{ pourId: 'p1', status: 'unverified', fillCount: 3, changed: false }],
        collateralPourIds: [],
      }));
      const result = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
      expect(result.errors.join(' ')).toContain('may still be running');
    });

    it('never reports old copper as rebuilt for an undefined native return', async () => {
      // Older extension shape: no nativeStatus; existing fill reported as 'rebuilt'.
      bridge(() => ({
        strategy: 'ids',
        complete: true,
        nativeReturnedCount: null,
        results: [{ pourId: 'p1', status: 'rebuilt', fillCount: 3, changed: true }],
        collateralPourIds: [],
      }));
      const result = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
      expect(result).toMatchObject({ success: false, writeOutcome: 'unknown', verified: false });
      expect(result.results?.[0]).toMatchObject({ status: 'error' });
      expect(result.errors.join(' ')).toContain('acceptance is unproven');
    });

    it('rejects mixed strategy inputs and reports timeouts as unknown', async () => {
      const bad = await handlePcbRebuildPours(context, { strategy: 'layer', pourIds: ['p1'] });
      expect(bad.writeOutcome).toBe('not_attempted');
      expect(calls).toHaveLength(0);
      bridge(() => {
        throw timeoutError();
      });
      const timedOut = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 2 });
      expect(timedOut).toMatchObject({ writeOutcome: 'unknown', success: false });
    });
  });

  describe('easyeda_pcb_add_image', () => {
    const png = pngBytes(20, 10);
    const imageInput = {
      contentBase64: png.toString('base64'),
      fileName: 'logo.png',
      x: 100,
      y: 200,
      layer: 3,
    };

    it('previews from base64 with header-derived pixel size and no bridge call', async () => {
      const result = await imageTool().handler(context, imageInput);
      expect(calls).toHaveLength(0);
      expect(result).toMatchObject({
        success: true,
        mode: 'preview',
        source: { mimeType: 'image/png', imageWidth: 20, imageHeight: 10, byteLength: png.length },
      });
    });

    it('reads an ARTIFACT_DIR file and refuses traversal, wrong type and oversize', async () => {
      fs.writeFileSync(path.join(artifactDir, 'logo.png'), png);
      const ok = await imageTool().handler(context, { filePath: 'logo.png', x: 0, y: 0, layer: 3 });
      expect(ok).toMatchObject({ success: true, source: { fileName: 'logo.png' } });
      const escape = await imageTool().handler(context, {
        filePath: '../x.png',
        x: 0,
        y: 0,
        layer: 3,
      });
      expect(escape.errorCode).toBe('PATH_NOT_ALLOWED');
      const gif = await imageTool().handler(context, {
        ...imageInput,
        contentBase64: Buffer.from('GIF89a-not-an-image').toString('base64'),
      });
      expect(gif.errorCode).toBe('UNSUPPORTED_IMAGE');
      fs.writeFileSync(path.join(artifactDir, 'big.png'), Buffer.alloc(MAX_IMAGE_BYTES + 1));
      const big = await imageTool().handler(context, { filePath: 'big.png', x: 0, y: 0, layer: 3 });
      expect(big.errorCode).toBe('IMAGE_TOO_LARGE');
      expect(calls).toHaveLength(0);
    });

    it('reads filePath through the hardened identity-checked reader (R2 F11)', async () => {
      fs.writeFileSync(path.join(artifactDir, 'swap.png'), png);
      const real = fs.lstatSync;
      const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
        const stats = real(p, o as fs.StatSyncOptions) as fs.BigIntStats;
        return { ...stats, ino: stats.ino + 1n } as unknown as fs.BigIntStats;
      }) as typeof fs.lstatSync);
      try {
        const out = await imageTool().handler(context, {
          filePath: 'swap.png',
          x: 0,
          y: 0,
          layer: 3,
        });
        expect(out).toMatchObject({ errorCode: 'FILE_UNAVAILABLE', writeOutcome: 'not_attempted' });
      } finally {
        spy.mockRestore();
      }
      expect(calls).toHaveLength(0);
    });

    it('applies with an inline file ref on the pinned PCB and maps created', async () => {
      bridge(
        () => ({
          outcome: 'created',
          primitiveId: 'img-1',
          readBack: { x: 100, y: 200, layer: 3, width: 400 },
          warnings: [],
          persisted: false,
          errors: [],
        }),
        { 'PCB_PrimitiveImage.getAllPrimitiveId': () => ['img-old'] },
      );
      const result = await imageTool().handler(context, {
        ...imageInput,
        width: 400,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(methods()).toEqual([
        'DMT_SelectControl.getCurrentDocumentInfo',
        'PCB_PrimitiveImage.getAllPrimitiveId',
        'pcb.addImage',
      ]);
      const sent = calls[2]!;
      expect(sent.opts).toEqual({ timeoutMs: IMAGE_TIMEOUT_MS });
      expect(sent.params).toMatchObject({
        file: {
          inline: {
            base64: png.toString('base64'),
            byteLength: png.length,
            fileName: 'logo.png',
            mimeType: 'image/png',
          },
        },
        imageWidth: 20,
        imageHeight: 10,
        x: 100,
        y: 200,
        layer: 3,
        width: 400,
        expectedPcbUuid: 'pcb-1',
      });
      expect(result).toMatchObject({
        success: true,
        writeOutcome: 'applied',
        outcome: 'created',
        primitiveId: 'img-1',
        persisted: false,
      });
    });

    it('does not verify a created image whose requested size or mirror differ (R2 F10)', async () => {
      bridge(
        () => ({
          outcome: 'created',
          primitiveId: 'img-1',
          readBack: { x: 100, y: 200, layer: 3, width: 380, height: 50 },
          warnings: ['width: requested 400, effective 380.'],
          persisted: false,
          errors: [],
        }),
        { 'PCB_PrimitiveImage.getAllPrimitiveId': () => [] },
      );
      const result = await imageTool().handler(context, {
        ...imageInput,
        width: 400,
        height: 50,
        mirror: true,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(result).toMatchObject({ success: false, writeOutcome: 'applied', verified: false });
      expect(result.errors).toEqual([
        'READ_BACK_MISMATCH: width is 380, requested 400.',
        'READ_BACK_FIELD_MISSING: requested mirror was not reported.',
      ]);
    });

    it('reports an unknown outcome with new candidate ids after a timeout', async () => {
      let reads = 0;
      bridge(
        () => {
          throw timeoutError();
        },
        {
          'PCB_PrimitiveImage.getAllPrimitiveId': () => {
            reads += 1;
            return reads === 1 ? ['img-old'] : ['img-old', 'img-new'];
          },
        },
      );
      const result = await imageTool().handler(context, {
        ...imageInput,
        mode: 'apply',
        confirmWrite: true,
      });
      expect(result).toMatchObject({ writeOutcome: 'unknown', candidateIds: ['img-new'] });
      expect(methods().filter((m) => m === 'pcb.addImage')).toHaveLength(1);
    });

    describe('structured extension timeouts (R4 #8/#11)', () => {
      const APPLY_IMAGE = { ...imageInput, mode: 'apply', confirmWrite: true };
      const timedOutReplies: Array<Record<string, unknown>> = [
        {
          outcome: 'unknown',
          candidateIds: ['img-new'],
          timedOut: true,
          nativeStatus: 'timeout',
          timedOutStages: ['verify'],
          errors: ['Image.get timed out; outcome unknown. No deletion or retry attempted.'],
        },
        // A timeout flag must win even over a claimed created outcome.
        { outcome: 'created', primitiveId: 'img-1', timedOutStages: ['inventory'], errors: [] },
        { outcome: 'created', primitiveId: 'img-1', nativeStatus: 'timeout', errors: [] },
      ];

      it('maps every timeout shape to unknown and names the stage', async () => {
        for (const reply of timedOutReplies) {
          resetPcbCommandGroupsForTests(); // an unknown ungrouped write leaves a marker
          bridge(() => reply, { 'PCB_PrimitiveImage.getAllPrimitiveId': () => [] });
          const result = await imageTool().handler(context, APPLY_IMAGE);
          expect(result).toMatchObject({
            success: false,
            writeOutcome: 'unknown',
            verified: false,
          });
          expect(result.errors.join(' ')).toMatch(/pcb\.addImage timed out in: \w+/);
        }
      });

      it('dangles a joined user group on an unknown outcome and holds a writer meanwhile', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        let reply!: (value: unknown) => void;
        bridge(
          () =>
            new Promise((resolve) => {
              reply = resolve;
            }),
          { 'PCB_PrimitiveImage.getAllPrimitiveId': () => [] },
        );
        const image = imageTool().handler(context, APPLY_IMAGE);
        for (let i = 0; i < 50 && !methods().includes('pcb.addImage'); i++) await Promise.resolve();
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(1);
        expect(
          reserveClose('pcb-1', 'commit', 'g-user', { name: 'user batch', owner: 'external' }),
        ).toBeUndefined();
        reply(timedOutReplies[0]);
        const result = await image;
        expect(result).toMatchObject({ writeOutcome: 'unknown' });
        expect(result.errors.join(' ')).toContain('easyeda_pcb_command_group');
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'dangling' });
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
      });

      it('keeps a joined user group open after a verified image', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        bridge(
          () => ({
            outcome: 'created',
            primitiveId: 'img-1',
            readBack: { x: 100, y: 200, layer: 3 },
            errors: [],
          }),
          { 'PCB_PrimitiveImage.getAllPrimitiveId': () => [] },
        );
        const result = await imageTool().handler(context, APPLY_IMAGE);
        expect(result).toMatchObject({ writeOutcome: 'applied' });
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'open' });
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
      });
    });

    describe('shared writer admission (R5 #5)', () => {
      const APPLY_IMAGE = { ...imageInput, mode: 'apply', confirmWrite: true };
      const cleanLayerReply = {
        strategy: 'layer',
        complete: true,
        nativeStatus: 'ok',
        nativeReturnedCount: 1,
        returnedPourIds: ['p1'],
        results: [{ pourId: 'p1', status: 'rebuilt' }],
        unverifiedPourIds: [],
        allTargetsVerified: true,
        collateralPourIds: [],
      };

      it('refuses an image while an internal, closing or dangling group is tracked', async () => {
        bridge(() => ({ outcome: 'created', primitiveId: 'img-1', errors: [] }), {
          'PCB_PrimitiveImage.getAllPrimitiveId': () => [],
        });
        const internal = reserveGroup('pcb-1', 'other writer', 'internal')!;
        const a = await imageTool().handler(context, APPLY_IMAGE);
        expect(a).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'COMMAND_GROUP_BUSY' });
        internal.release();
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        const close = reserveClose('pcb-1', 'commit', 'g-user', {
          name: 'user batch',
          owner: 'external',
        })!;
        const b = await imageTool().handler(context, APPLY_IMAGE);
        expect(b).toMatchObject({ writeOutcome: 'not_attempted', errorCode: 'COMMAND_GROUP_BUSY' });
        close.dangling('commit timed out');
        const c = await imageTool().handler(context, APPLY_IMAGE);
        expect(c).toMatchObject({
          writeOutcome: 'not_attempted',
          errorCode: 'COMMAND_GROUP_DANGLING',
        });
        expect(methods()).not.toContain('pcb.addImage');
      });

      it('refuses an image whose preflight inventory has duplicate ids', async () => {
        bridge(() => ({ outcome: 'created', primitiveId: 'img-1', errors: [] }), {
          'PCB_PrimitiveImage.getAllPrimitiveId': () => ['img-0', 'img-0'],
        });
        const result = await imageTool().handler(context, APPLY_IMAGE);
        expect(result).toMatchObject({ writeOutcome: 'not_attempted' });
        expect(methods()).not.toContain('pcb.addImage');
      });

      it('refuses a standalone rebuild on a dangling or internal group', async () => {
        bridge(() => ({ complete: true }));
        markDangling('pcb-1', 'earlier timeout');
        const a = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(a.writeOutcome).toBe('not_attempted');
        expect(a.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
        resetPcbCommandGroupsForTests();
        const internal = reserveGroup('pcb-1', 'other writer', 'internal')!;
        const b = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(b.writeOutcome).toBe('not_attempted');
        expect(b.errors.join(' ')).toMatch(/COMMAND_GROUP_BUSY/);
        internal.release();
        expect(methods()).not.toContain('pcb.rebuildPours');
      });

      it('dangles the joined user group when a standalone rebuild times out', async () => {
        recordBegin('pcb-1', 'g-user', 'user batch', 'external');
        let fail!: (err: unknown) => void;
        bridge(
          () =>
            new Promise((_resolve, reject) => {
              fail = reject;
            }),
        );
        const pending = handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        for (let i = 0; i < 50 && !methods().includes('pcb.rebuildPours'); i++)
          await Promise.resolve();
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(1);
        expect(recordClosed('pcb-1', 'g-user')).toBe(false);
        fail(timeoutError());
        const result = await pending;
        expect(result.writeOutcome).toBe('unknown');
        expect(getOpenGroup('pcb-1')).toMatchObject({ groupId: 'g-user', state: 'dangling' });
        expect(activeWriterCount('pcb-1', 'g-user')).toBe(0);
      });

      it('refuses a begin while an ungrouped rebuild is in flight', async () => {
        let reply!: (value: unknown) => void;
        bridge(
          () =>
            new Promise((resolve) => {
              reply = resolve;
            }),
        );
        const pending = handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        for (let i = 0; i < 50 && !methods().includes('pcb.rebuildPours'); i++)
          await Promise.resolve();
        expect(reserveGroup('pcb-1', 'user batch', 'external')).toBeUndefined();
        const pour = await pourTool().handler(context, {
          ...POUR_INPUT,
          mode: 'apply',
          confirmWrite: true,
        });
        expect(pour).toMatchObject({ writeOutcome: 'not_attempted' });
        expect(methods()).not.toContain('pcb.addPour');
        reply(cleanLayerReply);
        expect((await pending).writeOutcome).toBe('applied');
        // A clean ungrouped write leaves no marker: a begin is allowed again.
        expect(getOpenGroup('pcb-1')).toBeUndefined();
        const after = reserveGroup('pcb-1', 'user batch', 'external');
        expect(after).toBeDefined();
        after?.release();
      });

      it('leaves an ungrouped-write marker after a timed-out rebuild until forget', async () => {
        bridge(() => {
          throw timeoutError();
        });
        const out = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(out.writeOutcome).toBe('unknown');
        expect(out.errors.join(' ')).toMatch(/forget/);
        expect(getOpenGroup('pcb-1')).toMatchObject({
          owner: 'ungrouped-write',
          state: 'dangling',
        });
        expect(reserveGroup('pcb-1', 'user batch', 'external')).toBeUndefined();
        const next = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 1 });
        expect(next.writeOutcome).toBe('not_attempted');
        expect(next.errors.join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
        expect(recordClosed('pcb-1')).toBe(true);
        const begin = reserveGroup('pcb-1', 'user batch', 'external');
        expect(begin).toBeDefined();
        begin?.release();
      });
    });

    describe('z18 extension rebuild contract', () => {
      it('refuses an inner-layer ids rebuild as not_attempted with a layer hint', async () => {
        bridge(() => {
          throw bridgeError('POUR_LAYER_STRATEGY_REQUIRED', 'p9 is on inner layer 15.');
        });
        const out = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p9'] });
        expect(out.writeOutcome).toBe('not_attempted');
        expect(out.errors.join(' ')).toMatch(/POUR_LAYER_STRATEGY_REQUIRED/);
        expect(out.errors.join(' ')).toMatch(/strategy layer/);
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      });

      const base = {
        strategy: 'ids',
        complete: true,
        nativeStatus: 'ok',
        nativeReturnedCount: 2,
        collateralPourIds: [],
        returnedPourIds: ['p1', 'p2'],
      };

      it('maps settled unchanged copper to applied, unverified, reason unchanged-copper', async () => {
        bridge(() => ({
          ...base,
          results: [
            { pourId: 'p1', status: 'rebuilt' },
            { pourId: 'p2', status: 'unchanged', reason: 'unchanged-copper' },
          ],
          unverifiedPourIds: ['p2'],
          unchangedPourIds: ['p2'],
          allTargetsVerified: false,
          allTargetsSettled: true,
        }));
        const out = await handlePcbRebuildPours(context, {
          strategy: 'ids',
          pourIds: ['p1', 'p2'],
        });
        expect(out).toMatchObject({ writeOutcome: 'applied', verified: false, success: false });
        expect(out.errors.join(' ')).toMatch(/p2 \(unchanged-copper\)/);
        expect(getOpenGroup('pcb-1')).toBeUndefined();
      });

      it('keeps unknown for unlisted, unsettled or mixed unverified targets', async () => {
        const unchanged = { pourId: 'p2', status: 'unchanged', reason: 'unchanged-copper' };
        for (const reply of [
          // status unchanged but not listed in unchangedPourIds
          { results: [{ pourId: 'p1', status: 'rebuilt' }, unchanged], unchangedPourIds: [] },
          // listed but the set is not settled
          {
            results: [{ pourId: 'p1', status: 'rebuilt' }, unchanged],
            unchangedPourIds: ['p2'],
            allTargetsSettled: false,
          },
          // one omitted target besides an unchanged one
          {
            results: [{ pourId: 'p1', status: 'unverified', reason: 'omitted' }, unchanged],
            unchangedPourIds: ['p2'],
            allTargetsSettled: true,
          },
        ]) {
          resetPcbCommandGroupsForTests();
          bridge(() => ({
            ...base,
            unverifiedPourIds: ['p2'],
            allTargetsVerified: false,
            ...reply,
          }));
          const out = await handlePcbRebuildPours(context, {
            strategy: 'ids',
            pourIds: ['p1', 'p2'],
          });
          expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
        }
      });

      it('still requires allTargetsVerified for verified:true', async () => {
        bridge(() => ({
          ...base,
          results: [
            { pourId: 'p1', status: 'rebuilt' },
            { pourId: 'p2', status: 'rebuilt' },
          ],
          unverifiedPourIds: [],
          unchangedPourIds: [],
          allTargetsSettled: true,
        }));
        const out = await handlePcbRebuildPours(context, {
          strategy: 'ids',
          pourIds: ['p1', 'p2'],
        });
        expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      });
    });

    describe('empty-layer no-op (review r6 #14)', () => {
      const noOp = {
        strategy: 'layer',
        noOp: true,
        reason: 'no-targets',
        complete: true,
        copperChanged: false,
        nativeStatus: 'not-called',
        nativeReturnedCount: null,
        results: [],
        collateralPourIds: [],
        unverifiedPourIds: [],
        unchangedPourIds: [],
        allTargetsVerified: false,
        allTargetsSettled: false,
      };

      it('maps zero targets on a readable layer to not_applied no-targets, no marker', async () => {
        for (const reply of [
          noOp,
          { ...noOp, nativeStatus: 'ok', nativeReturnedCount: 0, returnedPourIds: [] },
        ]) {
          resetPcbCommandGroupsForTests();
          bridge(() => reply);
          const out = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 2 });
          expect(out).toMatchObject({
            success: true,
            writeOutcome: 'not_applied',
            verified: false,
            readBack: { reason: 'no-targets' },
            results: [],
            errors: [],
          });
          expect(getOpenGroup('pcb-1')).toBeUndefined();
        }
      });

      it('never maps disagreeing no-op evidence to a successful no-op', async () => {
        for (const reply of [
          { ...noOp, copperChanged: true },
          { ...noOp, complete: false },
          { ...noOp, results: [{ pourId: 'p1', status: 'rebuilt' }] },
          { ...noOp, collateralPourIds: ['plane:f1'] },
          { ...noOp, nativeStatus: 'ok', nativeReturnedCount: 1 },
          { ...noOp, nativeStatus: 'ok', nativeReturnedCount: 0, readBackTimedOut: true },
          { ...noOp, reason: 'other' },
          { ...noOp, noOp: undefined, nativeStatus: 'ok', nativeReturnedCount: 0 },
        ]) {
          resetPcbCommandGroupsForTests();
          bridge(() => reply);
          const out = await handlePcbRebuildPours(context, { strategy: 'layer', layer: 2 });
          expect(out.writeOutcome).not.toBe('applied');
          expect(out.success).toBe(false);
          expect(out.readBack).toBeUndefined();
        }
      });

      it('never treats a no-op claim on an ids rebuild as a no-op', async () => {
        bridge(() => ({ ...noOp, strategy: 'ids' }));
        const out = await handlePcbRebuildPours(context, { strategy: 'ids', pourIds: ['p1'] });
        expect(out.success).toBe(false);
        expect(out.readBack).toBeUndefined();
      });
    });
  });
});
