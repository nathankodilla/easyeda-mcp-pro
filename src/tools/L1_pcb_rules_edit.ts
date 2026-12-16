import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  type NativeWriteEnvelopeInput,
  type RollbackStatus,
  type WriteOutcome,
} from './native-call.js';
import {
  isTargetDocumentError,
  pinTargetDocument,
  pinnedNativeOptions,
  type PinnedTargetDocument,
} from './native-call-target.js';
import { outcomeUnknown, runAdmittedWrite, tryAdmitPcbWriter } from './pcb-command-group.js';
import { INLINE_SOURCE_LIMIT_BYTES } from '../library-authoring/source-edit.js';
import { isFileRefusal, writeArtifactFile } from './bridge-file-transfer.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';
import {
  checkRuleDocument,
  deepEqualJson,
  diffJson,
  findTruncationMarkers,
  proposeRuleDocument,
  ruleEditSizeProblem,
  sha256Json,
  unwrapRuleConfiguration,
  type RuleDocumentKind,
} from '../pcb-layout/rule-patch.js';

// Stream D: rules_edit

/** api.call result depth for rule documents (extension maximum). */
const RULE_READ_DEPTH = 16;
/** getAllRuleConfigurations is read for names only: array → configuration → name. */
const RULE_NAMES_DEPTH = 3;
const RULE_WRITE_TIMEOUT_MS = 30_000;
/** Proposed documents up to this size are echoed in full in the result. */
const MAX_ECHO_BYTES = 64 * 1024;
const DIFF_CAP = 200;
const BACKUP_SUBDIR = 'design-rule-backups';

type RuleTarget = 'current' | 'net' | 'net_by_net' | 'region';

interface TargetSpec {
  getter: string;
  setter: string;
  kind: RuleDocumentKind;
  /** Getter may return the documented { config, name } wrapper. */
  wrapped: boolean;
  label: string;
}

/** d.ts PCB_Drc: getters 12528/12688/12718/12745, overwrites 12667/12711/12738/12765. */
const RULE_TARGETS: Record<RuleTarget, TargetSpec> = {
  current: {
    getter: 'PCB_Drc.getCurrentRuleConfiguration',
    setter: 'PCB_Drc.overwriteCurrentRuleConfiguration',
    kind: 'object',
    wrapped: true,
    label: 'current rule configuration',
  },
  net: {
    getter: 'PCB_Drc.getNetRules',
    setter: 'PCB_Drc.overwriteNetRules',
    kind: 'array',
    wrapped: false,
    label: 'net rules',
  },
  net_by_net: {
    getter: 'PCB_Drc.getNetByNetRules',
    setter: 'PCB_Drc.overwriteNetByNetRules',
    kind: 'object',
    wrapped: false,
    label: 'net-by-net rules',
  },
  region: {
    getter: 'PCB_Drc.getRegionRules',
    setter: 'PCB_Drc.overwriteRegionRules',
    kind: 'array',
    wrapped: false,
    label: 'region rules',
  },
};

// ── schemas ─────────────────────────────────────────────────────────────────

/** patch/replace are caller JSON: bound depth and serialised size before any processing. */
function boundedEditDocument(value: unknown, ctx: z.RefinementCtx): void {
  const problem = ruleEditSizeProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
}

const inputSchema = z.object({
  mode: z
    .enum(['preview', 'apply'])
    .default('preview')
    .describe('preview reads and diffs only; apply writes and needs confirmWrite=true.'),
  target: z
    .enum(['current', 'net', 'net_by_net', 'region'])
    .describe(
      'current = the PCB rule configuration (object); net = net rules (array); net_by_net = net-to-net rules (object); region = region rules (array).',
    ),
  patch: z
    .unknown()
    .optional()
    .superRefine(boundedEditDocument)
    .describe(
      'RFC 7396 JSON merge patch applied to the current document (null deletes a key, arrays are replaced whole). Exactly one of patch or replace.',
    ),
  replace: z
    .unknown()
    .optional()
    .superRefine(boundedEditDocument)
    .describe(
      'Complete replacement document of the same JSON type. Exactly one of patch or replace.',
    ),
  saveAs: z
    .object({
      name: z.string().trim().min(1).max(128),
      allowOverwrite: z.boolean().default(false),
    })
    .optional()
    .describe(
      'target=current only: save the edited configuration under this name instead of overwriting the PCB current configuration.',
    ),
  allowEmptyBaseline: z
    .boolean()
    .default(false)
    .describe(
      'Allow editing an empty net_by_net or region document. The current configuration and net rules never accept an empty baseline.',
    ),
  expectedBaselineSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe('baselineSha256 from a preview; apply refuses when the rules changed since.'),
  confirmWrite: z
    .literal(true)
    .optional()
    .describe('Must be the literal boolean true to allow mode=apply.'),
});
type RulesEditInput = z.infer<typeof inputSchema>;

const diffEntrySchema = z.object({
  path: z.string(),
  op: z.enum(['add', 'remove', 'replace']),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});

const outputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  target: z.enum(['current', 'net', 'net_by_net', 'region']),
  pcbUuid: z.string().optional(),
  configurationName: z.string().optional(),
  baselineSha256: z.string().optional(),
  proposedSha256: z.string().optional(),
  diff: z
    .object({ total: z.number().int(), truncated: z.boolean(), entries: z.array(diffEntrySchema) })
    .optional(),
  proposed: z.unknown().optional(),
  saveAs: z
    .object({ name: z.string(), existed: z.boolean(), allowOverwrite: z.boolean() })
    .optional(),
  backup: z
    .object({
      path: z.string().optional(),
      content: z.string().optional(),
      sha256: z.string(),
      byteLength: z.number().int(),
    })
    .optional(),
  preflight: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
});
type RulesEditOutput = z.infer<typeof outputSchema>;

// ── errors ──────────────────────────────────────────────────────────────────

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeError(err: unknown, where: string): string {
  if (isNativeUnavailable(err)) {
    return `NATIVE_API_UNAVAILABLE: ${where} is not available in this EasyEDA runtime. ${errorText(err)}`;
  }
  if (isBridgeNotSent(err))
    return `BRIDGE_NOT_SENT: ${errorText(err)} The request did not reach EasyEDA.`;
  if (isBridgeTimeout(err)) {
    return `BRIDGE_TIMEOUT: ${where} timed out; the native outcome is unknown. It was not retried.`;
  }
  return `NATIVE_CALL_FAILED: ${where}: ${errorText(err)}`;
}

// ── context of one request ──────────────────────────────────────────────────

/** Where the write lands and what was there before it. */
interface WriteLocation {
  label: string;
  /** Pre-state of the write location (undefined = absent named configuration). */
  before: unknown;
  read: (ctx: ToolContext) => Promise<unknown>;
  write: (ctx: ToolContext, doc: unknown) => Promise<unknown>;
  restore: (ctx: ToolContext) => Promise<unknown>;
  /** Why compensation must not run (undefined = allowed); `acknowledged` = write returned true. */
  restoreRefusal: (acknowledged: boolean) => string | undefined;
}

interface EditContext {
  input: RulesEditInput;
  spec: TargetSpec;
  pinned: PinnedTargetDocument;
  baseline: unknown;
  configurationName?: string;
  proposed: unknown;
  location: WriteLocation;
  saveAs?: { name: string; existed: boolean; allowOverwrite: boolean };
  /** Problem proving the saveAs name absent (getAllRuleConfigurations), if any. */
  saveAsAbsenceProblem?: string;
}

function opts(pinned: PinnedTargetDocument, timeoutMs?: number) {
  return pinnedNativeOptions(pinned, {
    maxDepth: RULE_READ_DEPTH,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

async function readTargetDocument(
  ctx: ToolContext,
  spec: TargetSpec,
  pinned: PinnedTargetDocument,
): Promise<{ document: unknown; name?: string }> {
  const raw = await callNative(ctx, spec.getter, [], opts(pinned));
  if (!spec.wrapped) return { document: raw ?? undefined };
  const view = unwrapRuleConfiguration(raw);
  return view ? { document: view.document, name: view.name } : { document: raw ?? undefined };
}

async function readNamedConfiguration(
  ctx: ToolContext,
  name: string,
  pinned: PinnedTargetDocument,
): Promise<unknown> {
  const raw = await callNative(ctx, 'PCB_Drc.getRuleConfiguration', [name], opts(pinned));
  if (raw === null || raw === undefined) return undefined;
  return unwrapRuleConfiguration(raw)?.document ?? raw;
}

/**
 * A rejected write gives no positive attribution of an observed change: someone else may have
 * edited the rules, so restoring the baseline could overwrite their work (review R3 #13).
 */
const TARGET_RESTORE_UNATTRIBUTED =
  'RESTORE_SKIPPED: the write was rejected, so the observed change cannot be attributed to this call; the rules were not restored automatically.';

function targetLocation(
  spec: TargetSpec,
  pinned: PinnedTargetDocument,
  baseline: unknown,
): WriteLocation {
  return {
    label: spec.label,
    before: baseline,
    read: async (ctx) => (await readTargetDocument(ctx, spec, pinned)).document,
    write: (ctx, doc) => callNative(ctx, spec.setter, [doc], opts(pinned, RULE_WRITE_TIMEOUT_MS)),
    restore: (ctx) => callNative(ctx, spec.setter, [baseline], opts(pinned, RULE_WRITE_TIMEOUT_MS)),
    restoreRefusal: (acknowledged) => (acknowledged ? undefined : TARGET_RESTORE_UNATTRIBUTED),
  };
}

/**
 * Restoring a named configuration is only safe after OUR save was acknowledged: a rejected
 * save may have left someone else's configuration under the name. Deleting is only safe
 * when the name was proven absent from the full configuration list beforehand.
 */
function namedRestoreRefusal(
  name: string,
  before: unknown,
  absenceProven: boolean,
  acknowledged: boolean,
): string | undefined {
  if (!acknowledged) {
    return `RESTORE_SKIPPED: the save of "${name}" was not acknowledged; a named configuration is never compensated after a rejected write.`;
  }
  if (before === undefined && !absenceProven) {
    return `RESTORE_SKIPPED: "${name}" was not proven absent before the save; it is never deleted.`;
  }
  return undefined;
}

function namedLocation(
  name: string,
  allowOverwrite: boolean,
  pinned: PinnedTargetDocument,
  before: unknown,
  absenceProven: boolean,
): WriteLocation {
  const save = (ctx: ToolContext, doc: unknown, overwrite: boolean) =>
    callNative(
      ctx,
      'PCB_Drc.saveRuleConfiguration',
      [doc, name, overwrite],
      opts(pinned, RULE_WRITE_TIMEOUT_MS),
    );
  return {
    label: `rule configuration "${name}"`,
    before,
    read: (ctx) => readNamedConfiguration(ctx, name, pinned),
    write: (ctx, doc) => save(ctx, doc, allowOverwrite),
    restore: (ctx) =>
      before === undefined
        ? callNative(
            ctx,
            'PCB_Drc.deleteRuleConfiguration',
            [name],
            opts(pinned, RULE_WRITE_TIMEOUT_MS),
          )
        : save(ctx, before, true),
    restoreRefusal: (acknowledged) =>
      namedRestoreRefusal(name, before, absenceProven, acknowledged),
  };
}

// ── output helpers ──────────────────────────────────────────────────────────

function baseOutput(input: RulesEditInput, edit?: Partial<EditContext>): RulesEditOutput {
  return {
    ...nativeWriteEnvelope({ mode: input.mode, writeOutcome: 'not_attempted' }),
    target: input.target,
    ...(edit?.pinned ? { pcbUuid: edit.pinned.uuid } : {}),
    ...(edit?.configurationName !== undefined ? { configurationName: edit.configurationName } : {}),
    preflight: { ok: true, problems: [] },
  };
}

function refusal(
  input: RulesEditInput,
  problems: string[],
  edit?: Partial<EditContext>,
  extra: Partial<RulesEditOutput> = {},
): RulesEditOutput {
  return {
    ...baseOutput(input, edit),
    ...extra,
    errors: problems,
    preflight: { ok: false, problems },
  };
}

function editSummary(edit: EditContext): Partial<RulesEditOutput> {
  const diff = diffJson(edit.baseline, edit.proposed, DIFF_CAP);
  const proposedText = JSON.stringify(edit.proposed) ?? '';
  return {
    baselineSha256: sha256Json(edit.baseline),
    proposedSha256: sha256Json(edit.proposed),
    diff,
    ...(Buffer.byteLength(proposedText, 'utf8') <= MAX_ECHO_BYTES
      ? { proposed: edit.proposed }
      : {}),
    ...(edit.saveAs ? { saveAs: edit.saveAs } : {}),
  };
}

function withEnvelope(
  edit: EditContext,
  envelope: NativeWriteEnvelopeInput,
  extra: Partial<RulesEditOutput> = {},
): RulesEditOutput {
  return {
    ...baseOutput(edit.input, edit),
    ...editSummary(edit),
    ...extra,
    ...nativeWriteEnvelope(envelope),
  };
}

// ── preflight ───────────────────────────────────────────────────────────────

function staticProblems(input: RulesEditInput): string[] {
  const problems: string[] = [];
  if (input.mode === 'apply' && input.confirmWrite !== true) {
    problems.push('CONFIRM_WRITE_REQUIRED: mode=apply needs confirmWrite=true.');
  }
  if ((input.patch === undefined) === (input.replace === undefined)) {
    problems.push('INVALID_EDIT: provide exactly one of patch or replace.');
  }
  if (input.saveAs && input.target !== 'current') {
    problems.push('INVALID_EDIT: saveAs is only valid with target=current.');
  }
  return problems;
}

function baselineAllowsEmpty(input: RulesEditInput): boolean {
  return input.allowEmptyBaseline && (input.target === 'net_by_net' || input.target === 'region');
}

function documentProblems(edit: EditContext): string[] {
  const allowEmpty = baselineAllowsEmpty(edit.input);
  const kind = edit.spec.kind;
  const baseline = checkRuleDocument(edit.baseline, { kind, allowEmpty, role: 'BASELINE' });
  if (baseline.length > 0) return baseline;
  const proposed = checkRuleDocument(edit.proposed, { kind, allowEmpty, role: 'PROPOSED' });
  if (proposed.length > 0) return proposed;
  const problems: string[] = [];
  const expected = edit.input.expectedBaselineSha256;
  if (expected !== undefined && expected !== sha256Json(edit.baseline)) {
    problems.push(
      'BASELINE_CHANGED: the rules changed since the preview (baselineSha256 differs).',
    );
  }
  if (!edit.saveAs && deepEqualJson(edit.baseline, edit.proposed)) {
    problems.push('NO_CHANGE: the edit leaves the rules document unchanged.');
  }
  return problems;
}

function saveAsProblems(edit: EditContext): string[] {
  const saveAs = edit.saveAs;
  if (edit.saveAsAbsenceProblem) return [edit.saveAsAbsenceProblem];
  if (!saveAs?.existed) return [];
  if (!saveAs.allowOverwrite) {
    return [
      `NAME_EXISTS: rule configuration "${saveAs.name}" exists; set saveAs.allowOverwrite=true.`,
    ];
  }
  const existing = checkRuleDocument(edit.location.before, {
    kind: 'object',
    allowEmpty: false,
    role: 'BASELINE',
  });
  return existing.map((p) => `${p} (existing configuration "${saveAs.name}")`);
}

async function buildEditContext(
  ctx: ToolContext,
  input: RulesEditInput,
  pinned: PinnedTargetDocument,
): Promise<EditContext> {
  const spec = RULE_TARGETS[input.target];
  const read = await readTargetDocument(ctx, spec, pinned);
  const proposed = proposeRuleDocument({
    baseline: read.document,
    patch: input.patch,
    replace: input.replace,
  });
  const edit: EditContext = {
    input,
    spec,
    pinned,
    baseline: read.document,
    ...(read.name !== undefined ? { configurationName: read.name } : {}),
    proposed,
    location: targetLocation(spec, pinned, read.document),
  };
  if (input.saveAs) await attachSaveAs(ctx, edit, input.saveAs);
  return edit;
}

async function attachSaveAs(
  ctx: ToolContext,
  edit: EditContext,
  saveAs: NonNullable<RulesEditInput['saveAs']>,
): Promise<void> {
  const before = await readNamedConfiguration(ctx, saveAs.name, edit.pinned);
  // getRuleConfiguration(name) === undefined alone is no proof of absence (d.ts 12536):
  // confirm against the full name list (system configurations included) before saving.
  const absenceProblem =
    before === undefined ? await absenceProblemFor(ctx, saveAs.name, edit.pinned) : undefined;
  edit.saveAs = {
    name: saveAs.name,
    existed: before !== undefined,
    allowOverwrite: saveAs.allowOverwrite,
  };
  if (absenceProblem) edit.saveAsAbsenceProblem = absenceProblem;
  edit.location = namedLocation(
    saveAs.name,
    saveAs.allowOverwrite,
    edit.pinned,
    before,
    before === undefined && absenceProblem === undefined,
  );
}

/** Names from getAllRuleConfigurations(true); undefined when the list is unreadable. */
function configurationNames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = raw.map((entry: unknown) =>
    entry !== null && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined,
  );
  return names.every((name) => typeof name === 'string') ? (names as string[]) : undefined;
}

async function absenceProblemFor(
  ctx: ToolContext,
  name: string,
  pinned: PinnedTargetDocument,
): Promise<string | undefined> {
  let raw: unknown;
  try {
    raw = await callNative(
      ctx,
      'PCB_Drc.getAllRuleConfigurations',
      [true],
      pinnedNativeOptions(pinned, { maxDepth: RULE_NAMES_DEPTH }),
    );
  } catch (err) {
    return `ABSENCE_UNPROVEN: ${describeError(err, 'PCB_Drc.getAllRuleConfigurations')}`;
  }
  const names = configurationNames(raw);
  if (!names) {
    return `ABSENCE_UNPROVEN: the rule configuration list is unreadable; "${name}" may exist.`;
  }
  return names.includes(name)
    ? `NAME_UNREADABLE: "${name}" is listed but its configuration could not be read; nothing written.`
    : undefined;
}

// ── backup ──────────────────────────────────────────────────────────────────

interface BackupInfo {
  /** Server file (local backends). */
  path?: string;
  /** Inline JSON backup (remote relay, which cannot keep a server file). */
  content?: string;
  sha256: string;
  byteLength: number;
}

function backupWhere(backup: BackupInfo): string {
  return backup.path ?? 'the inline backup.content field';
}

function safeToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 16) || 'pcb';
}

/**
 * Exclusive-create a JSON backup under ARTIFACT_DIR; server-chosen name, never a caller path.
 * Written through the hardened artifact writer (component-wise directory checks, O_EXCL +
 * descriptor identity verified before any byte is written; review R3 #14).
 */
export function writeRuleBackup(ctx: ToolContext, edit: EditContext): BackupInfo {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${edit.input.target}-${safeToken(edit.pinned.uuid)}-${stamp}-${randomBytes(4).toString('hex')}.json`;
  const payload = {
    kind: 'easyeda-pcb-design-rules-backup',
    version: 1,
    capturedAt: new Date().toISOString(),
    pcbUuid: edit.pinned.uuid,
    target: edit.input.target,
    writeLocation: edit.location.label,
    configurationName: edit.configurationName ?? null,
    saveAs: edit.saveAs ?? null,
    before: edit.location.before ?? null,
    baseline: edit.baseline,
    proposedSha256: sha256Json(edit.proposed),
  };
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const written = writeArtifactFile(ctx, path.join(BACKUP_SUBDIR, name), bytes);
  if (!isFileRefusal(written)) {
    return { path: written.filePath, sha256, byteLength: bytes.byteLength };
  }
  // Only a backend without local files (remote relay) falls back to an inline backup, with
  // library-manage's bound; confinement and race refusals always refuse the write.
  if (written.code !== 'HOSTED_FILE_UNSUPPORTED') {
    throw new Error(`${written.code}: ${written.message}`);
  }
  if (bytes.byteLength > INLINE_SOURCE_LIMIT_BYTES) {
    throw new Error(
      `BACKUP_UNAVAILABLE: a remote relay cannot keep a server backup and the ${bytes.byteLength}-byte backup exceeds the ${INLINE_SOURCE_LIMIT_BYTES}-byte inline limit.`,
    );
  }
  return { content: bytes.toString('utf8'), sha256, byteLength: bytes.byteLength };
}

// ── apply ───────────────────────────────────────────────────────────────────

interface ReadBack {
  state?: unknown;
  error?: string;
  /** The read timed out: typed, so an acknowledged write can never read as applied. */
  timedOut?: boolean;
}

/** One read of the write location; truncated or (for a target) missing data is an error. */
async function readLocation(ctx: ToolContext, edit: EditContext): Promise<ReadBack> {
  try {
    const state = await edit.location.read(ctx);
    if (state === undefined && !edit.saveAs) {
      return { error: 'READ_BACK_UNREADABLE: the rules getter returned nothing.' };
    }
    if (findTruncationMarkers(state).length > 0) {
      return { error: 'READ_BACK_TRUNCATED: the read-back contains serialisation placeholders.' };
    }
    return { state };
  } catch (err) {
    return {
      error: describeError(err, 'rules read-back'),
      ...(isBridgeTimeout(err) ? { timedOut: true } : {}),
    };
  }
}

function readBackSummary(edit: EditContext, after: ReadBack, extra: Record<string, unknown> = {}) {
  if (after.state === undefined && after.error !== undefined)
    return { error: after.error, ...extra };
  return {
    afterSha256: after.state === undefined ? null : sha256Json(after.state),
    matchesProposed: deepEqualJson(after.state, edit.proposed),
    matchesBefore: deepEqualJson(after.state, edit.location.before),
    ...extra,
  };
}

interface RestoreResult {
  rollback: RollbackStatus;
  outcome: WriteOutcome;
  errors: string[];
  readBack: Record<string, unknown>;
}

/**
 * A timed-out restore may still land later, so it never counts as compensated even when the
 * one read-back already equals the baseline (review R3 #6): the outcome stays unknown.
 */
function rollbackStatus(
  edit: EditContext,
  after: ReadBack,
  ackOk: boolean,
  timedOut: boolean,
): RollbackStatus {
  const restored = after.error === undefined && deepEqualJson(after.state, edit.location.before);
  if (restored) return timedOut ? 'partial' : 'compensated';
  return ackOk ? 'partial' : 'failed';
}

function restoreErrors(
  restoreError: string | undefined,
  restoreAck: unknown,
  after: ReadBack,
  timedOut: boolean,
): string[] {
  const ackOk = restoreAck === true;
  return [
    ...(restoreError ? [restoreError] : []),
    ...(!restoreError && !ackOk
      ? [`RESTORE_REJECTED: restore returned ${JSON.stringify(restoreAck) ?? 'undefined'}.`]
      : []),
    ...(timedOut
      ? [
          'RESTORE_TIMED_OUT: the restore may still complete; no further writes were sent. Re-read the rules before acting.',
        ]
      : []),
    ...(after.error ? [after.error] : []),
  ];
}

/** Exactly one restore attempt after a confirmed mismatch, then one read. */
async function restoreOnce(
  ctx: ToolContext,
  edit: EditContext,
  mismatch: ReadBack,
): Promise<RestoreResult> {
  let restoreAck: unknown;
  let restoreError: string | undefined;
  let timedOut = false;
  try {
    restoreAck = await edit.location.restore(ctx);
  } catch (err) {
    timedOut = isBridgeTimeout(err);
    restoreError = describeError(err, `restore of ${edit.location.label}`);
  }
  // Exactly one diagnostic read, also after a restore timeout; never a second restore.
  const after = await readLocation(ctx, edit);
  const rollback = rollbackStatus(edit, after, restoreAck === true, timedOut);
  return {
    rollback,
    outcome: rollback === 'compensated' ? 'not_applied' : 'unknown',
    errors: restoreErrors(restoreError, restoreAck, after, timedOut),
    readBack: {
      mismatch: readBackSummary(edit, mismatch),
      afterRestore: readBackSummary(edit, after),
    },
  };
}

async function finishWithRestore(
  ctx: ToolContext,
  edit: EditContext,
  backup: BackupInfo,
  after: ReadBack,
  leadErrors: string[],
  acknowledged: boolean,
): Promise<RulesEditOutput> {
  const skipped = edit.location.restoreRefusal(acknowledged);
  if (skipped) {
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: {
          mismatch: readBackSummary(edit, after, {
            observedDiff: diffJson(edit.location.before, after.state, DIFF_CAP),
          }),
        },
        errors: [
          ...leadErrors,
          skipped,
          `BACKUP: pre-write rules saved at ${backupWhere(backup)}.`,
        ],
      },
      { backup },
    );
  }
  const restore = await restoreOnce(ctx, edit, after);
  return withEnvelope(
    edit,
    {
      mode: 'apply',
      writeOutcome: restore.outcome,
      rollback: restore.rollback,
      readBack: restore.readBack,
      errors: [
        ...leadErrors,
        ...restore.errors,
        `BACKUP: pre-write rules saved at ${backupWhere(backup)}.`,
      ],
    },
    { backup },
  );
}

async function onWriteThrew(
  ctx: ToolContext,
  edit: EditContext,
  backup: BackupInfo,
  err: unknown,
): Promise<RulesEditOutput> {
  const message = describeError(err, edit.spec.setter);
  if (isBridgeNotSent(err) || isNativeUnavailable(err)) {
    return withEnvelope(
      edit,
      { mode: 'apply', writeOutcome: 'not_attempted', errors: [message] },
      { backup },
    );
  }
  // Timeout or native throw: one read-back, never a retry or an automatic restore.
  const after = await readLocation(ctx, edit);
  return withEnvelope(
    edit,
    {
      mode: 'apply',
      writeOutcome: 'unknown',
      readBack: readBackSummary(edit, after),
      errors: [
        message,
        ...(after.error ? [after.error] : []),
        `BACKUP: inspect the rules; the pre-write document is saved at ${backupWhere(backup)}.`,
      ],
    },
    { backup },
  );
}

async function onWriteRejected(
  ctx: ToolContext,
  edit: EditContext,
  backup: BackupInfo,
  ack: unknown,
): Promise<RulesEditOutput> {
  const lead = `NATIVE_REJECTED: ${edit.spec.setter} returned ${JSON.stringify(ack) ?? 'undefined'} instead of true.`;
  const after = await readLocation(ctx, edit);
  if (after.error !== undefined) {
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: readBackSummary(edit, after),
        errors: [lead, after.error],
      },
      { backup },
    );
  }
  if (deepEqualJson(after.state, edit.location.before)) {
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: 'not_applied',
        readBack: readBackSummary(edit, after),
        errors: [lead],
      },
      { backup },
    );
  }
  if (deepEqualJson(after.state, edit.proposed)) {
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: 'unknown',
        readBack: readBackSummary(edit, after),
        errors: [
          lead,
          'READ_BACK_MATCHES_PROPOSED: native refused but the rules now match the request.',
        ],
      },
      { backup },
    );
  }
  return finishWithRestore(
    ctx,
    edit,
    backup,
    after,
    [lead, 'READ_BACK_MISMATCH: rules changed but not as requested.'],
    false,
  );
}

async function onWriteAcknowledged(
  ctx: ToolContext,
  edit: EditContext,
  backup: BackupInfo,
): Promise<RulesEditOutput> {
  const after = await readLocation(ctx, edit);
  if (after.error !== undefined) {
    // A timed-out verification read proves nothing: unknown, settled before release.
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: after.timedOut === true ? 'unknown' : 'applied',
        verified: false,
        readBack: readBackSummary(edit, after),
        errors: [after.error, `Native acknowledged the write. Backup at ${backupWhere(backup)}.`],
      },
      { backup },
    );
  }
  if (deepEqualJson(after.state, edit.proposed)) {
    return withEnvelope(
      edit,
      {
        mode: 'apply',
        writeOutcome: 'applied',
        verified: true,
        readBack: readBackSummary(edit, after),
        errors: [],
      },
      { backup },
    );
  }
  return finishWithRestore(
    ctx,
    edit,
    backup,
    after,
    ['READ_BACK_MISMATCH: the rules read back differ from the proposed document.'],
    true,
  );
}

async function applyEdit(ctx: ToolContext, edit: EditContext): Promise<RulesEditOutput> {
  let backup: BackupInfo;
  try {
    backup = writeRuleBackup(ctx, edit);
  } catch (err) {
    return refusal(
      edit.input,
      [`BACKUP_FAILED: ${errorText(err)} No write attempted.`],
      edit,
      editSummary(edit),
    );
  }
  let ack: unknown;
  try {
    ack = await edit.location.write(ctx, edit.proposed);
  } catch (err) {
    return onWriteThrew(ctx, edit, backup, err);
  }
  return ack === true
    ? onWriteAcknowledged(ctx, edit, backup)
    : onWriteRejected(ctx, edit, backup, ack);
}

// ── handler ─────────────────────────────────────────────────────────────────

async function pinOrRefuse(
  ctx: ToolContext,
  input: RulesEditInput,
): Promise<PinnedTargetDocument | RulesEditOutput> {
  try {
    return await pinTargetDocument(ctx, input, 'pcb');
  } catch (err) {
    if (isTargetDocumentError(err)) return refusal(input, [err.message]);
    throw err;
  }
}

async function loadEdit(
  ctx: ToolContext,
  input: RulesEditInput,
  pinned: PinnedTargetDocument,
): Promise<EditContext | RulesEditOutput> {
  try {
    return await buildEditContext(ctx, input, pinned);
  } catch (err) {
    return refusal(input, [describeError(err, 'design-rule read')], { pinned });
  }
}

export async function handleEditDesignRules(
  ctx: ToolContext,
  input: RulesEditInput,
): Promise<RulesEditOutput> {
  const problems = staticProblems(input);
  if (problems.length > 0) return refusal(input, problems);
  const pinned = await pinOrRefuse(ctx, input);
  if ('target' in pinned) return pinned;
  const edit = await loadEdit(ctx, input, pinned);
  if ('target' in edit) return edit;
  const blocking = [...documentProblems(edit), ...saveAsProblems(edit)];
  if (blocking.length > 0) return refusal(input, blocking, edit, editSummaryIfSafe(edit));
  if (input.mode === 'preview') {
    return withEnvelope(edit, { mode: 'preview', writeOutcome: 'not_attempted', errors: [] });
  }
  // Shared PCB writer admission immediately before the backup and write; held through the
  // read-back and any restore, and an unknown verdict is settled before it is released.
  const admission = tryAdmitPcbWriter(pinned.uuid);
  if ('refusal' in admission) return refusal(input, [admission.refusal], edit);
  return runAdmittedWrite(admission, edit.spec.setter, outcomeUnknown, () => applyEdit(ctx, edit));
}

/** Diff/hashes only when both documents are well-formed enough to describe. */
function editSummaryIfSafe(edit: EditContext): Partial<RulesEditOutput> {
  const kind = edit.spec.kind;
  const ok = (value: unknown) =>
    checkRuleDocument(value, { kind, allowEmpty: true, role: 'BASELINE' }).length === 0;
  return ok(edit.baseline) && ok(edit.proposed) ? editSummary(edit) : {};
}

// ── registration ────────────────────────────────────────────────────────────

const editDesignRulesTool: ToolDefinition<typeof inputSchema, typeof outputSchema> = {
  name: 'easyeda_pcb_edit_design_rules',
  title: 'Edit PCB design rules',
  description:
    'Preview or apply an edit to the focused PCB design rules (rule configuration, net, ' +
    'net-by-net or region rules) as an RFC 7396 merge patch or full replacement. Preview ' +
    'returns a diff. Apply needs confirmWrite, saves a JSON backup first, re-reads the rules ' +
    'and restores once on mismatch after an acknowledged write.',
  profile: 'full',
  evidence: ['pro-api-types', 'inferred'],
  risk: 'high',
  sideEffect: 'design-mutation',
  confirmWrite: true,
  confirmationPolicy: 'apply-mode',
  group: 'pcb-write',
  version: '1.0.0',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  inputSchema,
  outputSchema,
  // The registry-parsed input keeps the injected expectedPcbUuid guard; do not re-parse it away.
  handler: async (ctx, input) => handleEditDesignRules(ctx, input),
};

/** PCB design-rule edit tools. */
export function registerPcbRulesEditTools(
  registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  registry.register(editDesignRulesTool);
}
