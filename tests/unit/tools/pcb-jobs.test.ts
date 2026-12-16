import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../../../src/tools/registry.js';
import {
  registerPcbJobsTools,
  resetAutoJobBaselinesForTests,
} from '../../../src/tools/L1_pcb_jobs.js';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS, pcbWritesIn } from './pcb-admission-blockers.js';

type Json = Record<string, unknown>;
type Fault = 'timeout' | 'false' | 'null' | 'throw' | 'mismatch' | 'not_found';

/** Stand-in for PCB_Document jobs, SCH_Document arrange and the list bridge methods. */
class FakeEda {
  focused: Json = { uuid: 'pcb-1', documentType: 3, parentProjectUuid: 'proj-1' };
  tracks = 10;
  vias = 2;
  components: Json[] = [
    { primitiveId: 'c1', x: 0, y: 0, rotation: 0, layer: 1 },
    { primitiveId: 'c2', x: 100, y: 0, rotation: 0, layer: 1 },
  ];
  jobs: Record<string, Json> = {};
  wires = ['w1'];
  schComponents: Json[] = [{ primitiveId: 'u1', x: 10, y: 10, rotation: 0 }];
  pages = new Set(['page-1']);
  /** Overrides the page listing (malformed-row tests). */
  pageRows: unknown[] | undefined;
  parentOf: (id: string) => string = () => 'sch-1';
  faults = new Map<string, Fault>();
  /** Overrides the component listing replies (incomplete-inventory tests). */
  pcbReply: unknown;
  schReply: unknown;
  calls: Array<{ method: string; params: Json; timeoutMs?: number }> = [];
  arrangeEffect: () => void = () => {
    this.wires.push('w2');
  };

  private fault(path: string): Fault | undefined {
    const fault = this.faults.get(path);
    if (fault === 'timeout') {
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    }
    if (fault === 'throw') throw new Error('native exploded');
    if (fault === 'not_found') {
      throw Object.assign(new Error('No EasyEDA API implementation found'), {
        code: 'METHOD_NOT_FOUND',
      });
    }
    return fault;
  }

  private readonly handlers: Record<string, (args: unknown[]) => unknown> = {
    'DMT_SelectControl.getCurrentDocumentInfo': () => this.focused,
    'DMT_Project.getCurrentProjectInfo': () => ({ uuid: 'proj-1' }),
    'PCB_Document.startAutoRouting': () => {
      this.jobs['job-1'] = { jobId: 'job-1', state: 'running', progress: 5 };
      return { jobId: 'job-1' };
    },
    'PCB_Document.startAutoLayout': () => {
      this.jobs['job-2'] = { jobId: 'job-2', state: 'queued', progress: 0 };
      return { jobId: 'job-2' };
    },
    'PCB_Document.getAutoJobStatus': ([id]) => this.jobs[id as string] ?? null,
    'PCB_Document.cancelAutoJob': ([id]) => {
      const job = this.jobs[id as string];
      if (job) job.state = 'canceled';
      return true;
    },
    'PCB_Document.getAutoJobLog': () => ({
      logs: Array.from({ length: 250 }, (_, i) => ({ at: i, level: 'info', message: `m${i}` })),
      result: { iterationId: 3, stage: 1, progress: 0.5, traces: [{}, {}], vias: [{}] },
      progress: { progress: 0.5, routabitity: 0.9 },
    }),
    'SCH_PrimitiveWire.getAllPrimitiveId': () => [...this.wires],
    'DMT_Schematic.copySchematicPage': () => {
      this.pages.add('page-copy');
      return 'page-copy';
    },
    'DMT_Schematic.getSchematicPageInfo': ([id]) =>
      this.pages.has(id as string)
        ? { uuid: id, name: 'P1 copy', parentSchematicUuid: this.parentOf(id as string) }
        : null,
    'DMT_Schematic.getAllSchematicPagesInfo': () =>
      this.pageRows ??
      [...this.pages].map((uuid) => ({ uuid, name: uuid, parentSchematicUuid: 'sch-1' })),
    'SCH_Document.autoRouting': () => {
      this.arrangeEffect();
      return { success: true };
    },
    'SCH_Document.autoLayout': () => {
      (this.schComponents[0] as Json).x = 500;
      return { success: true };
    },
  };

  apiCall(path: string, args: unknown[]): unknown {
    const fault = this.fault(path);
    if (fault === 'false') return false;
    if (fault === 'null') return null;
    const handler = this.handlers[path];
    if (!handler) throw new Error(`unexpected native call ${path}`);
    return handler(args);
  }

  bridge(method: string, params: Json): unknown {
    if (method === 'api.call') {
      return { result: this.apiCall(params.path as string, (params.args as unknown[]) ?? []) };
    }
    this.fault(method);
    if (method === 'pcb.listTracks') return { total: this.tracks, items: [] };
    if (method === 'pcb.listVias') return { total: this.vias, items: [] };
    if (method === 'pcb.listComponents')
      return this.pcbReply ?? { total: this.components.length, items: this.components };
    if (method === 'schematic.listComponents')
      return this.schReply ?? { total: this.schComponents.length, items: this.schComponents };
    throw new Error(`unexpected bridge method ${method}`);
  }

  nativePaths(): string[] {
    return this.calls.filter((c) => c.method === 'api.call').map((c) => c.params.path as string);
  }
}

function contextFor(eda: FakeEda): ToolContext {
  const call = vi.fn(async (method: string, params: Json, opts?: { timeoutMs?: number }) => {
    eda.calls.push({ method, params: params ?? {}, timeoutMs: opts?.timeoutMs });
    return eda.bridge(method, params ?? {});
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: {},
    vendors: {},
  } as unknown as ToolContext;
}

describe('PCB auto job and schematic auto-arrange tools (stream F)', () => {
  let registry: ToolRegistry;
  let eda: FakeEda;
  let ctx: ToolContext;

  async function run(name: string, input: Json): Promise<Json> {
    const tool = registry.get(name)!;
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }
  const job = (input: Json) => run('easyeda_pcb_auto_job', input);
  const arrange = (input: Json) => run('easyeda_schematic_auto_arrange', input);
  const apply = { mode: 'apply', confirmWrite: true };

  beforeEach(() => {
    resetAutoJobBaselinesForTests();
    registry = new ToolRegistry();
    registerPcbJobsTools(registry);
    eda = new FakeEda();
    ctx = contextFor(eda);
  });

  it('registers both as high-risk full-profile design mutations', () => {
    const autoJob = registry.get('easyeda_pcb_auto_job');
    const sch = registry.get('easyeda_schematic_auto_arrange');
    for (const tool of [autoJob, sch]) {
      expect(tool?.profile).toBe('full');
      expect(tool?.risk).toBe('high');
      expect(tool?.sideEffect).toBe('design-mutation');
      expect(tool?.confirmWrite).toBe(true);
      expect(tool?.confirmationPolicy).toBe('apply-mode');
      expect(tool?.annotations.destructiveHint).toBe(true);
      expect(tool?.evidence).toContain('inferred');
    }
    expect(autoJob?.group).toBe('pcb-write');
    expect(sch?.group).toBe('schematic');
    expect(sch?.description).toMatch(/not reversible/i);
  });

  describe('easyeda_pcb_auto_job', () => {
    it('previews start_route with the baseline only', async () => {
      const out = await job({ action: 'start_route', props: { cornerStyle: '90' } });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted', mode: 'preview' });
      expect((out.readBack as Json).before).toEqual({ tracks: 10, vias: 2 });
      expect(out.plan).toEqual([
        { path: 'PCB_Document.startAutoRouting', args: [{ cornerStyle: 1 }] },
      ]);
      expect(eda.nativePaths()).not.toContain('PCB_Document.startAutoRouting');
      const list = eda.calls.find((c) => c.method === 'pcb.listTracks');
      expect(list?.params).toMatchObject({ projectId: 'proj-1', expectedPcbUuid: 'pcb-1' });
    });

    it('starts a route job, maps props to native enums and reads its status back', async () => {
      const out = await job({
        action: 'start_route',
        props: { optimization: 'ultra_fast', layers: [1, 2], engineConfig: { layers: [] } },
        ...apply,
      });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(out.job).toMatchObject({ jobId: 'job-1', status: { state: 'running' } });
      const start = eda.calls.find((c) => c.params.path === 'PCB_Document.startAutoRouting');
      expect(start?.params).toMatchObject({
        args: [{ optimization: 2, layers: [1, 2], engineConfig: { layers: [] } }],
        expectedPcbUuid: 'pcb-1',
      });
      expect(start?.timeoutMs).toBe(30_000);
    });

    it('returns the track/via diff when the started job reaches a terminal state', async () => {
      await job({ action: 'start_route', ...apply });
      const running = await job({ action: 'status', jobId: 'job-1' });
      expect(running.job).toMatchObject({ state: 'running' });
      expect(running.diff).toBeUndefined();
      eda.jobs['job-1'] = { jobId: 'job-1', state: 'completed', progress: 100 };
      eda.tracks = 25;
      eda.vias = 5;
      const done = await job({ action: 'status', jobId: 'job-1' });
      expect(done.writeOutcome).toBe('not_attempted');
      expect(done.diff).toMatchObject({
        kind: 'route',
        tracks: { before: 10, after: 25, delta: 15 },
        vias: { before: 2, after: 5, delta: 3 },
      });
    });

    it('diffs component positions for a finished layout job', async () => {
      await job({ action: 'start_layout', ...apply });
      eda.jobs['job-2'] = { jobId: 'job-2', state: 'completed', progress: 100 };
      (eda.components[1] as Json).x = 300;
      const done = await job({ action: 'status', jobId: 'job-2' });
      expect(done.diff).toMatchObject({ kind: 'layout', moved: 1, movedIds: ['c2'] });
    });

    it('refuses a layout baseline with a malformed or duplicate component (R4 #17)', async () => {
      for (const components of [
        [{ primitiveId: '', x: 0, y: 0 }],
        [
          { primitiveId: 'c1', x: 0, y: 0 },
          { primitiveId: 'c1', x: 1, y: 1 },
        ],
      ]) {
        eda = new FakeEda();
        ctx = contextFor(eda);
        eda.components = components;
        const out = await job({ action: 'start_layout', ...apply });
        expect(out.writeOutcome).toBe('not_attempted');
        expect(eda.nativePaths()).not.toContain('PCB_Document.startAutoLayout');
      }
    });

    it('does not diff a finished layout whose after-inventory is incomplete (R4 #17)', async () => {
      await job({ action: 'start_layout', ...apply });
      eda.jobs['job-2'] = { jobId: 'job-2', state: 'completed', progress: 100 };
      (eda.components[1] as Json).y = undefined;
      const done = await job({ action: 'status', jobId: 'job-2' });
      expect(done.diff).toBeUndefined();
      expect(done.warnings).toEqual([expect.stringMatching(/DIFF_UNAVAILABLE/)]);
    });

    it('warns instead of diffing a job this server did not start', async () => {
      eda.jobs['job-x'] = { jobId: 'job-x', state: 'failed', progress: 10 };
      const out = await job({ action: 'status', jobId: 'job-x' });
      expect(out.diff).toBeUndefined();
      expect(out.warnings).toEqual([expect.stringMatching(/NO_BASELINE/)]);
    });

    it('reports JOB_NOT_FOUND for an unknown job id', async () => {
      const out = await job({ action: 'status', jobId: 'missing' });
      expect(String((out.errors as string[])[0])).toMatch(/JOB_NOT_FOUND/);
    });

    it('returns a bounded log snapshot without raw geometry', async () => {
      const out = await job({ action: 'log', jobId: 'job-1' });
      const snapshot = out.job as Json;
      expect((snapshot.logs as unknown[]).length).toBe(200);
      expect(snapshot).toMatchObject({ logCount: 250, truncatedLogs: true });
      expect(snapshot.result).toEqual({
        iterationId: 3,
        stage: 1,
        progress: 0.5,
        tracesCount: 2,
        viasCount: 1,
      });
    });

    it('cancels a running job and verifies the canceled state', async () => {
      await job({ action: 'start_route', ...apply });
      const out = await job({ action: 'cancel', jobId: 'job-1', ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
    });

    it('reads a timed-out cancel back with exactly one status call (R3 #17)', async () => {
      await job({ action: 'start_route', ...apply });
      eda.faults.set('PCB_Document.cancelAutoJob', 'timeout');
      eda.calls = [];
      const out = await job({ action: 'cancel', jobId: 'job-1', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      const paths = eda.nativePaths();
      const after = paths.slice(paths.indexOf('PCB_Document.cancelAutoJob') + 1);
      expect(after).toEqual(['PCB_Document.getAutoJobStatus']);
    });

    it('refuses to cancel a finished job', async () => {
      eda.jobs['job-9'] = { jobId: 'job-9', state: 'completed', progress: 100 };
      const out = await job({ action: 'cancel', jobId: 'job-9', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(eda.nativePaths()).not.toContain('PCB_Document.cancelAutoJob');
    });

    it('needs acknowledgeRoutingRemoval to remove existing routing', async () => {
      const out = await job({
        action: 'start_route',
        props: { existingPrimitiveMode: 'remove' },
        ...apply,
      });
      expect(String((out.errors as string[])[0])).toMatch(/ACKNOWLEDGEMENT_REQUIRED/);
      expect(eda.calls).toHaveLength(0);
    });

    it('rejects non-copper layers and engineConfig without ultra_fast', async () => {
      const out = await job({
        action: 'start_route',
        props: { layers: [3], engineConfig: {} },
      });
      expect(out.errors).toEqual([
        expect.stringMatching(/INVALID_LAYER/),
        expect.stringMatching(/ENGINE_CONFIG_IGNORED/),
      ]);
    });

    it.each(ADMISSION_BLOCKERS)('refuses to start or cancel a job while %s', async (_, block) => {
      await job({ action: 'start_route', ...apply });
      block('pcb-1');
      for (const input of [
        { action: 'start_layout' },
        { action: 'cancel', jobId: 'job-1' },
      ] as const) {
        eda.calls = [];
        const out = await job({ ...input, ...apply });
        expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
        expect(JSON.stringify(out)).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
        expect(pcbWritesIn(eda.calls.map((c) => [c.method, c.params]))).toEqual([]);
      }
    });

    it('reports unknown (no retry) when the start times out', async () => {
      eda.faults.set('PCB_Document.startAutoRouting', 'timeout');
      const out = await job({ action: 'start_route', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      // Settled as a dangling marker before the admission was released.
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
      expect(eda.nativePaths().filter((p) => p === 'PCB_Document.startAutoRouting')).toHaveLength(
        1,
      );
    });

    it('keeps a started job unknown when its status read-back times out (R7 #18)', async () => {
      resetPcbCommandGroupsForTests();
      eda.faults.set('PCB_Document.getAutoJobStatus', 'timeout');
      const out = await job({ action: 'start_route', ...apply });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(getOpenGroup('pcb-1')).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
      expect(eda.nativePaths().filter((p) => p === 'PCB_Document.getAutoJobStatus')).toHaveLength(
        1,
      );
    });

    it('reports unknown when native returns no job handle', async () => {
      eda.faults.set('PCB_Document.startAutoLayout', 'null');
      const out = await job({ action: 'start_layout', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(String((out.errors as string[])[0])).toMatch(/no job handle/);
    });

    it('fails closed when the native job API is unavailable', async () => {
      eda.faults.set('PCB_Document.startAutoLayout', 'not_found');
      const out = await job({ action: 'start_layout', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(String((out.errors as string[])[0])).toMatch(/NATIVE_API_UNAVAILABLE/);
    });
  });

  describe('easyeda_schematic_auto_arrange', () => {
    beforeEach(() => {
      eda.focused = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
    });

    it('previews the inventory without backup or write', async () => {
      const out = await arrange({ action: 'route' });
      expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
      expect((out.readBack as Json).before).toEqual({ wireCount: 1, componentCount: 1 });
      expect(eda.nativePaths()).not.toContain('DMT_Schematic.copySchematicPage');
      const list = eda.calls.find((c) => c.method === 'schematic.listComponents');
      expect(list?.params).toEqual({ scope: 'focused', expectedSchematicPageUuid: 'page-1' });
    });

    it('backs the page up, routes and returns the wire diff', async () => {
      const out = await arrange({ action: 'route', ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(out.backup).toEqual({
        requested: true,
        pageUuid: 'page-copy',
        verified: true,
        mutation: 'applied',
        warning: expect.stringMatching(/^BACKUP_DUPLICATES_DESIGNATORS/),
      });
      expect((out.diff as Json).wires).toMatchObject({ before: 1, after: 2, added: ['w2'] });
      const paths = eda.nativePaths();
      expect(paths.indexOf('DMT_Schematic.copySchematicPage')).toBeLessThan(
        paths.indexOf('SCH_Document.autoRouting'),
      );
      const copy = eda.calls.find((c) => c.params.path === 'DMT_Schematic.copySchematicPage');
      expect(copy?.params).toMatchObject({ args: ['page-1'], expectedSchematicPageUuid: 'page-1' });
    });

    it('passes uuids to auto-layout and diffs component positions', async () => {
      const out = await arrange({ action: 'layout', uuids: ['u1'], backupPage: false, ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
      expect(out.backup).toEqual({ requested: false, verified: false });
      expect((out.diff as Json).components).toMatchObject({ moved: 1, movedIds: ['u1'] });
      const call = eda.calls.find((c) => c.params.path === 'SCH_Document.autoLayout');
      expect(call?.params.args).toEqual([{ uuids: ['u1'] }]);
    });

    it('does not arrange when the backup cannot be verified, and reports the copy as unknown', async () => {
      eda.faults.set('DMT_Schematic.copySchematicPage', 'null');
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(out.errors).toEqual([
        expect.stringMatching(/BACKUP_REQUIRED/),
        expect.stringMatching(/BACKUP_STATE_UNKNOWN/),
      ]);
      expect(out.backup).toMatchObject({ mutation: 'unknown', verified: false });
      expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
    });

    it('reports a timed-out backup copy as unknown (R2 F9)', async () => {
      eda.faults.set('DMT_Schematic.copySchematicPage', 'timeout');
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(eda.nativePaths().filter((p) => p.endsWith('copySchematicPage'))).toHaveLength(1);
      expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
    });

    it('reports a copied but unverifiable backup as unknown', async () => {
      eda.pages.delete('page-copy');
      const copy = vi.fn(() => 'page-ghost');
      (eda as unknown as { handlers: Record<string, unknown> }).handlers[
        'DMT_Schematic.copySchematicPage'
      ] = copy;
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(out.backup).toMatchObject({ pageUuid: 'page-ghost', mutation: 'unknown' });
    });

    it('keeps not_attempted when the backup copy was refused before native', async () => {
      eda.faults.set('DMT_Schematic.copySchematicPage', 'not_found');
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(out.backup).toMatchObject({ mutation: 'none' });
    });

    it('discloses a verified backup as a partial applied result when arrange is refused', async () => {
      eda.faults.set('SCH_Document.autoRouting', 'not_found');
      const out = await arrange({ action: 'route', ...apply });
      expect(out).toMatchObject({ writeOutcome: 'applied', verified: false });
      expect(out.backup).toMatchObject({ pageUuid: 'page-copy', mutation: 'applied' });
      expect((out.errors as string[]).join(' ')).toMatch(/PARTIAL_APPLIED: backup page page-copy/);
    });

    it('reports unknown, not not_applied, when native returns false and the partial inventory is unchanged', async () => {
      eda.faults.set('SCH_Document.autoRouting', 'false');
      const out = await arrange({ action: 'route', backupPage: false, ...apply });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.errors).toEqual([
        expect.stringMatching(/NATIVE_REJECTED/),
        expect.stringMatching(/NO_CHANGE_OBSERVED/),
        expect.stringMatching(/PARTIAL_INVENTORY/),
      ]);
    });

    it('reports an acknowledged arrange that changed nothing observable as unknown', async () => {
      eda.arrangeEffect = () => undefined;
      const out = await arrange({ action: 'route', backupPage: false, ...apply });
      expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      expect(out.errors).toEqual([
        expect.stringMatching(/NO_CHANGE_OBSERVED/),
        expect.stringMatching(/PARTIAL_INVENTORY/),
      ]);
    });

    it('reports unknown on timeout after one read-back', async () => {
      eda.faults.set('SCH_Document.autoRouting', 'timeout');
      const out = await arrange({ action: 'route', backupPage: false, ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect(eda.nativePaths().filter((p) => p === 'SCH_Document.autoRouting')).toHaveLength(1);
    });

    it('refuses a backup whose returned UUID existed before the copy (R3 #11)', async () => {
      for (const returned of ['page-1', 'page-old']) {
        eda = new FakeEda();
        ctx = contextFor(eda);
        eda.focused = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
        eda.pages.add('page-old');
        (eda as unknown as { handlers: Record<string, unknown> }).handlers[
          'DMT_Schematic.copySchematicPage'
        ] = () => returned;
        const out = await arrange({ action: 'route', ...apply });
        expect(out.writeOutcome).toBe('unknown');
        expect(out.backup).toMatchObject({ verified: false, mutation: 'unknown' });
        expect((out.backup as Json).error).toMatch(/BACKUP_NOT_FRESH/);
        expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
      }
    });

    it('refuses a backup copy that landed in another schematic', async () => {
      eda.parentOf = (id) => (id === 'page-copy' ? 'sch-other' : 'sch-1');
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('unknown');
      expect((out.backup as Json).error).toMatch(/belongs to sch-other/);
      expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
    });

    it('refuses to copy or arrange when the page list cannot prove freshness', async () => {
      const lists: unknown[][] = [
        [{ uuid: 'page-1', parentSchematicUuid: 'sch-1' }, null],
        [{ uuid: 'page-1' }],
        [{ uuid: 'page-other', parentSchematicUuid: 'sch-1' }],
      ];
      for (const rows of lists) {
        eda.calls = [];
        eda.pageRows = rows;
        const out = await arrange({ action: 'route', ...apply });
        expect(out.writeOutcome).toBe('not_attempted');
        expect(out.backup).toMatchObject({ mutation: 'none', verified: false });
        expect((out.backup as Json).error).toMatch(/BACKUP_FRESHNESS_UNPROVABLE/);
        expect(eda.nativePaths()).not.toContain('DMT_Schematic.copySchematicPage');
        expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
      }
    });

    it('makes no inventory read-back after an arrange timeout (R3 #17)', async () => {
      eda.faults.set('SCH_Document.autoRouting', 'timeout');
      const out = await arrange({ action: 'route', backupPage: false, ...apply });
      expect(out.writeOutcome).toBe('unknown');
      const index = eda.calls.findIndex((c) => c.params.path === 'SCH_Document.autoRouting');
      expect(eda.calls.slice(index + 1)).toEqual([]);
      expect((out.errors as string[]).join(' ')).toMatch(/READ_BACK_SKIPPED/);
    });

    it('never verifies an arrange from an incomplete component read-back (R4 #17)', async () => {
      const afterStates: Array<() => void> = [
        // The same component becomes unreadable (the old code dropped it as "removed").
        () => {
          (eda.schComponents[0] as Json).y = null;
        },
        // The extension's legacy shape: an unreadable native inventory reported as [].
        () => {
          eda.schReply = { total: 0, items: [] };
        },
        // The new shape: an unreadable inventory stays unreadable.
        () => {
          eda.schReply = { items: null };
        },
        () => {
          eda.schComponents.push({ ...eda.schComponents[0] });
        },
        () => {
          eda.schReply = { total: 5, items: eda.schComponents };
        },
      ];
      for (const corrupt of afterStates) {
        eda = new FakeEda();
        ctx = contextFor(eda);
        eda.focused = { uuid: 'page-1', documentType: 1, parentProjectUuid: 'proj-1' };
        // A wire change alongside: an incomplete component read-back still cannot verify.
        eda.arrangeEffect = () => {
          eda.wires.push('w2');
          corrupt();
        };
        const out = await arrange({ action: 'route', backupPage: false, ...apply });
        expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
      }
    });

    it('refuses to arrange when the pre-write component inventory is incomplete (R4 #17)', async () => {
      eda.schComponents = [{ primitiveId: 'u1', x: 10, y: 'n/a' }];
      const out = await arrange({ action: 'route', backupPage: false, ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(eda.nativePaths()).not.toContain('SCH_Document.autoRouting');
    });

    it('refuses when the focused document is a PCB', async () => {
      eda.focused = { uuid: 'pcb-1', documentType: 3 };
      const out = await arrange({ action: 'route', ...apply });
      expect(out.writeOutcome).toBe('not_attempted');
      expect(eda.nativePaths()).toEqual(['DMT_SelectControl.getCurrentDocumentInfo']);
    });
  });
});
