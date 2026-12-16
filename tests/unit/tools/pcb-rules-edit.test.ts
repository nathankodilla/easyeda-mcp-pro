import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolRegistry,
  getRequiredToolScopes,
  handleRegisteredToolCall,
  remoteRiskForTool,
} from '../../../src/tools/registry.js';
import { registerPcbRulesEditTools } from '../../../src/tools/L1_pcb_rules_edit.js';
import { sha256Json } from '../../../src/pcb-layout/rule-patch.js';
import type { ToolContext } from '../../../src/tools/types.js';
import {
  getOpenGroup,
  resetPcbCommandGroupsForTests,
} from '../../../src/tools/pcb-command-group.js';
import { ADMISSION_BLOCKERS } from './pcb-admission-blockers.js';

type Json = Record<string, unknown>;
type WriteMode = 'ok' | 'false' | 'false-applied' | 'mangle' | 'timeout' | 'not_connected';

const PCB = 'pcb-rules-1';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

class FakeRules {
  focused: Json = { documentType: 3, uuid: PCB };
  current: Json = {
    config: { 'Safe Spacing': { Default: { track: 6 } }, Track: { Default: { min: 6, max: 100 } } },
    name: 'Board Rules',
  };
  netRules: unknown = [{ type: 'net', name: 'GND', Track: 'Default' }];
  netByNet: unknown = { 'Safe Spacing': [] };
  regionRules: unknown = [];
  named = new Map<string, Json>([['Existing', { Track: { Default: { min: 5 } } }]]);
  writeMode: WriteMode = 'ok';
  /** timeout: the restore lands, then the bridge reports a timeout. */
  restoreMode: 'ok' | 'false' | 'timeout' = 'ok';
  /** ok: list mirrors `named`; unreadable: list call returns null; hidden: list has extra names. */
  listMode: 'ok' | 'unreadable' = 'ok';
  hiddenNames: string[] = [];
  /** Every getter after the first write times out (a timed-out verification read). */
  readTimeoutAfterWrite = false;
  writes: Array<{ path: string; args: unknown[] }> = [];
  calls: Array<{ path: string; params: Json }> = [];

  private setters: Record<string, (doc: unknown) => void> = {
    'PCB_Drc.overwriteCurrentRuleConfiguration': (doc) => {
      this.current = { config: doc as Json, name: this.current.name };
    },
    'PCB_Drc.overwriteNetRules': (doc) => {
      this.netRules = doc;
    },
    'PCB_Drc.overwriteNetByNetRules': (doc) => {
      this.netByNet = doc;
    },
    'PCB_Drc.overwriteRegionRules': (doc) => {
      this.regionRules = doc;
    },
  };

  private read(path: string, args: unknown[]): unknown {
    if (path === 'PCB_Drc.getCurrentRuleConfiguration') return clone(this.current);
    if (path === 'PCB_Drc.getNetRules') return clone(this.netRules);
    if (path === 'PCB_Drc.getNetByNetRules') return clone(this.netByNet);
    if (path === 'PCB_Drc.getRegionRules') return clone(this.regionRules);
    if (path === 'PCB_Drc.getAllRuleConfigurations') {
      if (this.listMode === 'unreadable') return undefined;
      return [...this.named.keys(), ...this.hiddenNames, 'System Default'].map((name) => ({
        name,
        config: '[MaxDepth]',
      }));
    }
    if (path === 'PCB_Drc.getRuleConfiguration') {
      const found = this.named.get(args[0] as string);
      return found ? { config: clone(found), name: args[0] } : undefined;
    }
    return undefined;
  }

  private write(path: string, args: unknown[]): unknown {
    const isRestore = this.writes.length > 1;
    if (isRestore) {
      if (this.restoreMode === 'false') return false;
      this.apply(path, args);
      if (this.restoreMode === 'timeout') {
        throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
      }
      return true;
    }
    if (this.writeMode === 'timeout') {
      throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
    }
    if (this.writeMode === 'not_connected') {
      throw Object.assign(new Error('Bridge not connected'), { code: 'BRIDGE_NOT_CONNECTED' });
    }
    if (this.writeMode === 'false') return false;
    if (this.writeMode === 'mangle') {
      this.apply(path, [{ mangled: true }, ...args.slice(1)]);
      return true;
    }
    this.apply(path, args);
    return this.writeMode !== 'false-applied';
  }

  private apply(path: string, args: unknown[]): void {
    if (path === 'PCB_Drc.saveRuleConfiguration') {
      this.named.set(args[1] as string, clone(args[0] as Json));
    } else if (path === 'PCB_Drc.deleteRuleConfiguration') {
      this.named.delete(args[0] as string);
    } else {
      this.setters[path]?.(clone(args[0]));
    }
  }

  bridge(method: string, params: Json): unknown {
    if (method === 'system.getStatus') return { documentTargetGuard: true };
    if (method !== 'api.call') throw new Error(`unexpected ${method}`);
    const path = params.path as string;
    const args = (params.args as unknown[]) ?? [];
    this.calls.push({ path, params });
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') return { result: this.focused };
    if (params.expectedPcbUuid !== this.focused.uuid) {
      throw Object.assign(new Error('mismatch'), { code: 'TARGET_DOCUMENT_MISMATCH' });
    }
    if (/\.get/.test(path)) {
      if (this.readTimeoutAfterWrite && this.writes.length > 0) {
        throw Object.assign(new Error('Bridge request timed out'), { code: 'BRIDGE_TIMEOUT' });
      }
      return { result: this.read(path, args) ?? null };
    }
    this.writes.push({ path, args });
    return { result: this.write(path, args) };
  }
}

function contextFor(fake: FakeRules, artifactDir: string): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown) =>
    fake.bridge(method, (params ?? {}) as Json),
  );
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as ToolContext;
}

describe('easyeda_pcb_edit_design_rules', () => {
  let registry: ToolRegistry;
  let fake: FakeRules;
  let ctx: ToolContext;
  let artifactDir: string;

  async function run(input: Json): Promise<Json> {
    const tool = registry.get('easyeda_pcb_edit_design_rules')!;
    return (await tool.handler(ctx, tool.inputSchema.parse(input))) as Json;
  }

  const apply = { mode: 'apply', confirmWrite: true };
  const trackPatch = { Track: { Default: { min: 8 } } };

  beforeEach(() => {
    registry = new ToolRegistry();
    registerPcbRulesEditTools(registry);
    fake = new FakeRules();
    artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-edit-'));
    ctx = contextFor(fake, artifactDir);
  });

  afterEach(() => {
    fs.rmSync(artifactDir, { recursive: true, force: true });
  });

  it('is a guarded high-risk design mutation', () => {
    const tool = registry.get('easyeda_pcb_edit_design_rules')!;
    expect(tool).toMatchObject({
      profile: 'full',
      risk: 'high',
      sideEffect: 'design-mutation',
      confirmWrite: true,
      confirmationPolicy: 'apply-mode',
      group: 'pcb-write',
      version: '1.0.0',
    });
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(remoteRiskForTool(tool)).toBe('destructive');
    expect(getRequiredToolScopes(tool)).toEqual(['pcb:write']);
    expect((tool.inputSchema as unknown as { shape: Json }).shape).toHaveProperty(
      'expectedPcbUuid',
    );
  });

  it('refuses apply without confirmWrite through the registry and writes nothing', async () => {
    const tool = registry.get('easyeda_pcb_edit_design_rules')!;
    const refused = await handleRegisteredToolCall(
      tool,
      ctx,
      { mode: 'apply', target: 'current', patch: trackPatch },
      undefined,
    );
    expect(JSON.stringify(refused)).toContain('CONFIRM_WRITE_REQUIRED');
    expect(fake.writes).toHaveLength(0);
  });

  it('previews a merge patch as a diff without writing', async () => {
    const out = await run({ target: 'current', patch: trackPatch });
    expect(out).toMatchObject({
      mode: 'preview',
      writeOutcome: 'not_attempted',
      pcbUuid: PCB,
      configurationName: 'Board Rules',
      preflight: { ok: true, problems: [] },
    });
    expect(out.diff).toEqual({
      total: 1,
      truncated: false,
      entries: [{ path: '/Track/Default/min', op: 'replace', before: 6, after: 8 }],
    });
    expect(out.baselineSha256).toBe(sha256Json(fake.current.config));
    expect(out.proposed).toMatchObject({ Track: { Default: { min: 8, max: 100 } } });
    expect(fake.writes).toHaveLength(0);
    const read = fake.calls.find((c) => c.path === 'PCB_Drc.getCurrentRuleConfiguration')!;
    expect(read.params).toMatchObject({ expectedPcbUuid: PCB, maxDepth: 16 });
  });

  it('applies, backs up, overwrites with the unwrapped config and verifies', async () => {
    const preview = await run({ target: 'current', patch: trackPatch });
    const out = await run({
      ...apply,
      target: 'current',
      patch: trackPatch,
      expectedBaselineSha256: preview.baselineSha256,
    });
    expect(out).toMatchObject({ mode: 'apply', writeOutcome: 'applied', verified: true });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0].path).toBe('PCB_Drc.overwriteCurrentRuleConfiguration');
    expect(fake.writes[0].args[0]).toMatchObject({ Track: { Default: { min: 8, max: 100 } } });
    const backup = out.backup as { path: string; sha256: string };
    expect(path.relative(fs.realpathSync(artifactDir), backup.path).startsWith('..')).toBe(false);
    const saved = JSON.parse(fs.readFileSync(backup.path, 'utf8')) as Json;
    expect(saved).toMatchObject({ pcbUuid: PCB, target: 'current' });
    expect((saved.before as Json).Track).toEqual({ Default: { min: 6, max: 100 } });
  });

  it.each(ADMISSION_BLOCKERS)('refuses the overwrite while %s', async (_, block) => {
    const preview = await run({ target: 'current', patch: trackPatch });
    block(PCB);
    const out = await run({
      ...apply,
      target: 'current',
      patch: trackPatch,
      expectedBaselineSha256: preview.baselineSha256,
    });
    expect(out).toMatchObject({ writeOutcome: 'not_attempted' });
    expect(JSON.stringify(out)).toMatch(/COMMAND_GROUP_(BUSY|DANGLING)/);
    expect(fake.writes).toHaveLength(0);
  });

  it('refuses when the baseline changed since preview', async () => {
    const out = await run({
      ...apply,
      target: 'current',
      patch: trackPatch,
      expectedBaselineSha256: 'a'.repeat(64),
    });
    expect(out.writeOutcome).toBe('not_attempted');
    expect((out.errors as string[])[0]).toMatch(/^BASELINE_CHANGED/);
    expect(fake.writes).toHaveLength(0);
  });

  it('replaces array net rules and refuses type changes and no-op edits', async () => {
    const replace = [{ type: 'net', name: 'GND', Track: 'Wide' }];
    const ok = await run({ ...apply, target: 'net', replace });
    expect(ok).toMatchObject({ writeOutcome: 'applied', verified: true });
    expect(fake.netRules).toEqual(replace);
    const typeChange = await run({ target: 'net', patch: { name: 'x' } });
    expect((typeChange.errors as string[])[0]).toMatch(/^PROPOSED_UNPARSEABLE/);
    const noop = await run({ target: 'net', replace });
    expect((noop.errors as string[])[0]).toMatch(/^NO_CHANGE/);
  });

  it.each([
    ['empty', {}, /^BASELINE_EMPTY/],
    ['unreadable', null, /^BASELINE_UNREADABLE/],
    ['truncated', { config: { a: '[MaxDepth]' } }, /^BASELINE_TRUNCATED/],
    ['class descriptor', { config: { a: { __class: 'Rule' } } }, /^BASELINE_NOT_PLAIN_JSON/],
  ])('refuses an %s baseline', async (_label, current, pattern) => {
    fake.current = current as Json;
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('not_attempted');
    expect((out.errors as string[])[0]).toMatch(pattern);
    expect(fake.writes).toHaveLength(0);
  });

  it('allows an empty region baseline only on request', async () => {
    const replace = [{ name: 'Keep', rule: 'R1' }];
    const refused = await run({ target: 'region', replace });
    expect((refused.errors as string[])[0]).toMatch(/^BASELINE_EMPTY/);
    const ok = await run({ ...apply, target: 'region', replace, allowEmptyBaseline: true });
    expect(ok).toMatchObject({ writeOutcome: 'applied', verified: true });
  });

  it('refuses reserved keys that api.call would reinterpret', async () => {
    const out = await run({ target: 'net_by_net', patch: { area: { $polygon: [[0, 0]] } } });
    expect((out.errors as string[])[0]).toMatch(/^PROPOSED_NOT_PLAIN_JSON/);
  });

  it('validates the edit shape statically', async () => {
    const both = await run({ target: 'current', patch: {}, replace: {} });
    expect((both.errors as string[])[0]).toMatch(/^INVALID_EDIT/);
    const neither = await run({ target: 'current' });
    expect((neither.errors as string[])[0]).toMatch(/^INVALID_EDIT/);
    const saveAsNet = await run({ target: 'net', replace: [], saveAs: { name: 'X' } });
    expect((saveAsNet.errors as string[])[0]).toContain('saveAs');
    expect(fake.calls).toHaveLength(0);
  });

  it('restores once on a read-back mismatch and reports compensated rollback', async () => {
    fake.writeMode = 'mangle';
    const before = clone(fake.current);
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({
      writeOutcome: 'not_applied',
      rollback: 'compensated',
      verified: false,
    });
    expect(fake.writes.map((w) => w.path)).toEqual([
      'PCB_Drc.overwriteCurrentRuleConfiguration',
      'PCB_Drc.overwriteCurrentRuleConfiguration',
    ]);
    expect(fake.current).toEqual(before);
    expect((out.errors as string[]).some((e) => e.startsWith('BACKUP:'))).toBe(true);
  });

  it('reports a failed restore as unknown with rollback failed', async () => {
    fake.writeMode = 'mangle';
    fake.restoreMode = 'false';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'failed' });
    expect(fake.writes).toHaveLength(2);
  });

  it('keeps a timed-out restore unknown even when the read-back matches (R3 #6)', async () => {
    fake.writeMode = 'mangle';
    fake.restoreMode = 'timeout';
    const before = clone(fake.current);
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(fake.current).toEqual(before);
    expect(out).toMatchObject({ writeOutcome: 'unknown', rollback: 'partial', verified: false });
    expect((out.errors as string[]).join(' ')).toContain('RESTORE_TIMED_OUT');
    expect(fake.writes).toHaveLength(2);
  });

  it('never restores over an unattributed change after a rejected write (R3 #13)', async () => {
    fake.writeMode = 'false';
    const foreign = { Track: { Default: { min: 42, max: 100 } } };
    const original = fake.bridge.bind(fake);
    fake.bridge = (method: string, params: Json) => {
      const result = original(method, params);
      if ((params.path as string) === 'PCB_Drc.overwriteCurrentRuleConfiguration') {
        fake.current = { config: clone(foreign), name: 'Board Rules' };
      }
      return result;
    };
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('unknown');
    expect(out.rollback).toBeUndefined();
    expect((out.errors as string[]).join(' ')).toContain('RESTORE_SKIPPED');
    expect(fake.writes).toHaveLength(1);
    expect(fake.current.config).toEqual(foreign);
    expect(out.backup).toBeDefined();
    const mismatch = (out.readBack as Json).mismatch as Json;
    expect((mismatch.observedDiff as Json).total).toBeGreaterThan(0);
  });

  it('never writes the backup through a folder swapped for a junction mid-write (R3 #14)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-race-'));
    const realpath = fs.realpathSync;
    let swapped = false;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, o?: never) => {
      const resolved = realpath(p, o);
      if (!swapped && String(p).endsWith('design-rule-backups')) {
        swapped = true;
        fs.renameSync(String(p), `${String(p)}-moved`);
        fs.symlinkSync(outside, String(p), 'junction');
      }
      return resolved;
    }) as typeof fs.realpathSync);
    try {
      const out = await run({ ...apply, target: 'current', patch: trackPatch });
      expect(swapped).toBe(true);
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED/);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fake.writes).toHaveLength(0);
    } finally {
      spy.mockRestore();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('treats native false as not_applied when the rules are unchanged', async () => {
    fake.writeMode = 'false';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'not_applied', verified: false });
    expect((out.errors as string[])[0]).toMatch(/^NATIVE_REJECTED/);
    expect(fake.writes).toHaveLength(1);
  });

  it('treats native false with matching rules as unknown, never verified', async () => {
    fake.writeMode = 'false-applied';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
  });

  it('reads back once after a timeout and never retries or restores', async () => {
    fake.writeMode = 'timeout';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(out.rollback).toBeUndefined();
    expect(fake.writes).toHaveLength(1);
    expect((out.errors as string[])[0]).toMatch(/^BRIDGE_TIMEOUT/);
    // The unknown overwrite is settled (dangling marker) before the admission is released.
    expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
  });

  it('keeps an acknowledged write unknown when its verification read times out (R7 #18)', async () => {
    resetPcbCommandGroupsForTests();
    fake.readTimeoutAfterWrite = true;
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'unknown', verified: false });
    expect(out.rollback).toBeUndefined();
    expect(fake.writes).toHaveLength(1);
    expect((out.errors as string[]).join(' ')).toMatch(/BRIDGE_TIMEOUT/);
    expect((out.errors as string[]).join(' ')).toMatch(/COMMAND_GROUP_DANGLING/);
    expect(getOpenGroup(PCB)).toMatchObject({ owner: 'ungrouped-write', state: 'dangling' });
  });

  it('maps a request that never reached EasyEDA to not_attempted', async () => {
    fake.writeMode = 'not_connected';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('not_attempted');
  });

  it('refuses to write when the backup cannot be created', async () => {
    const file = path.join(artifactDir, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    ctx = contextFor(fake, file);
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('not_attempted');
    expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED/);
    expect(fake.writes).toHaveLength(0);
  });

  it('refuses to back up into a backup folder that links outside ARTIFACT_DIR', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-outside-'));
    try {
      fs.symlinkSync(outside, path.join(artifactDir, 'design-rule-backups'), 'junction');
      const out = await run({ ...apply, target: 'current', patch: trackPatch });
      expect(out.writeOutcome).toBe('not_attempted');
      expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED/);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fake.writes).toHaveLength(0);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('falls back to an inline backup on a remote relay backend', async () => {
    ctx = contextFor(fake, artifactDir);
    (ctx.config as Json).MCP_BRIDGE_BACKEND = 'remote_relay';
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out).toMatchObject({ writeOutcome: 'applied', verified: true });
    const backup = out.backup as Json;
    expect(backup.path).toBeUndefined();
    const saved = JSON.parse(backup.content as string) as Json;
    expect(saved).toMatchObject({ pcbUuid: PCB, target: 'current' });
    expect((saved.before as Json).Track).toEqual({ Default: { min: 6, max: 100 } });
    expect(fs.readdirSync(artifactDir)).toEqual([]);
  });

  it('refuses on a remote relay when the backup exceeds the inline bound', async () => {
    ctx = contextFor(fake, artifactDir);
    (ctx.config as Json).MCP_BRIDGE_BACKEND = 'remote_relay';
    (fake.current.config as Json).Big = { Default: { blob: 'x'.repeat(200 * 1024) } };
    const out = await run({ ...apply, target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('not_attempted');
    expect((out.errors as string[])[0]).toMatch(/^BACKUP_FAILED: BACKUP_UNAVAILABLE/);
    expect(fake.writes).toHaveLength(0);
  });

  it('refuses a focused non-PCB document before reading rules', async () => {
    fake.focused = { documentType: 1, uuid: 'page' };
    const out = await run({ target: 'current', patch: trackPatch });
    expect(out.writeOutcome).toBe('not_attempted');
    expect(fake.calls.map((c) => c.path)).toEqual(['DMT_SelectControl.getCurrentDocumentInfo']);
  });

  describe('saveAs', () => {
    it('saves under a new name without touching the current configuration', async () => {
      const before = clone(fake.current);
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Wide' },
      });
      expect(out).toMatchObject({
        writeOutcome: 'applied',
        verified: true,
        saveAs: { name: 'Wide', existed: false, allowOverwrite: false },
      });
      expect(fake.writes[0]).toMatchObject({ path: 'PCB_Drc.saveRuleConfiguration' });
      expect(fake.writes[0].args.slice(1)).toEqual(['Wide', false]);
      expect(fake.named.get('Wide')).toMatchObject({ Track: { Default: { min: 8 } } });
      expect(fake.current).toEqual(before);
    });

    it('refuses an existing name unless allowOverwrite', async () => {
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Existing' },
      });
      expect((out.errors as string[])[0]).toMatch(/^NAME_EXISTS/);
      expect(fake.writes).toHaveLength(0);
    });

    it('deletes a newly saved configuration when the read-back mismatches', async () => {
      fake.writeMode = 'mangle';
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Fresh' },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(fake.writes.map((w) => w.path)).toEqual([
        'PCB_Drc.saveRuleConfiguration',
        'PCB_Drc.deleteRuleConfiguration',
      ]);
      expect(fake.named.has('Fresh')).toBe(false);
    });

    it('refuses saveAs when the configuration list cannot prove the name absent', async () => {
      fake.listMode = 'unreadable';
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Fresh' },
      });
      expect((out.errors as string[])[0]).toMatch(/^ABSENCE_UNPROVEN/);
      expect(fake.writes).toHaveLength(0);
    });

    it('refuses saveAs when the name is listed but getRuleConfiguration returns nothing', async () => {
      fake.hiddenNames = ['Hidden'];
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Hidden', allowOverwrite: true },
      });
      expect((out.errors as string[])[0]).toMatch(/^NAME_UNREADABLE/);
      expect(fake.writes).toHaveLength(0);
    });

    it('never deletes or restores a named configuration after a rejected save', async () => {
      fake.writeMode = 'false';
      // A rejected save that still left a (foreign) configuration under the name.
      const original = fake.bridge.bind(fake);
      fake.bridge = (method: string, params: Json) => {
        const result = original(method, params);
        if ((params.path as string) === 'PCB_Drc.saveRuleConfiguration') {
          fake.named.set('Fresh', { Track: { Default: { min: 99 } } });
        }
        return result;
      };
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Fresh' },
      });
      expect(out.writeOutcome).toBe('unknown');
      expect((out.errors as string[]).join(' ')).toContain('RESTORE_SKIPPED');
      expect(fake.writes.map((w) => w.path)).toEqual(['PCB_Drc.saveRuleConfiguration']);
      expect(fake.named.get('Fresh')).toEqual({ Track: { Default: { min: 99 } } });
    });

    it('restores the overwritten named configuration on mismatch', async () => {
      fake.writeMode = 'mangle';
      const out = await run({
        ...apply,
        target: 'current',
        patch: trackPatch,
        saveAs: { name: 'Existing', allowOverwrite: true },
      });
      expect(out).toMatchObject({ writeOutcome: 'not_applied', rollback: 'compensated' });
      expect(fake.named.get('Existing')).toEqual({ Track: { Default: { min: 5 } } });
    });
  });
});

describe('easyeda_pcb_edit_design_rules input bounds', () => {
  it('rejects an over-deep or oversized patch/replace at the schema', () => {
    const registry = new ToolRegistry();
    registerPcbRulesEditTools(registry);
    const schema = registry.get('easyeda_pcb_edit_design_rules')!.inputSchema;
    let deep: unknown = 1;
    for (let i = 0; i < 40; i += 1) deep = { a: deep };
    expect(schema.safeParse({ target: 'current', patch: deep }).success).toBe(false);
    const big = { blob: 'x'.repeat(1024 * 1024 + 1) };
    const parsed = schema.safeParse({ target: 'current', replace: big });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('EDIT_TOO_LARGE');
    expect(
      schema.safeParse({ target: 'current', patch: { Track: { Default: { min: 8 } } } }).success,
    ).toBe(true);
  });
});
