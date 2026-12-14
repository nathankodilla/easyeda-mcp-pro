import { z } from 'zod';
import {
  KIND_CLASS,
  buildCreateDeviceArgs,
  buildCreateFootprintArgs,
  buildCreateSymbolArgs,
  buildDeviceLinkArgs,
  buildFootprintLinkArgs,
  checkDeviceItem,
  checkDeviceLink,
  checkEditorDocument,
  checkFootprintLink,
  checkNamedItem,
  checkSymbolItem,
  createDeviceInputSchema,
  createFootprintInputSchema,
  createSymbolInputSchema,
  getItemInputSchema,
  isRecord,
  link3dModelInputSchema,
  listLibrariesInputSchema,
  mergeLibraries,
  openInEditorInputSchema,
  preservationChecks,
  type CreateDeviceInput,
  type CreateFootprintInput,
  type CreateSymbolInput,
  type Link3dModelInput,
  type ReadBackCheck,
  type ResolvedModelRef,
} from '../library-authoring/catalog.js';
import {
  NATIVE_API_CONTRACT,
  bridgeErrorCode,
  callNative,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeEvidenceSchema,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  writeOutcomeForError,
  type WriteOutcome,
} from './native-call.js';
import { type ToolRegistry } from './registry.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const WRITE_TIMEOUT_MS = 30_000;
const EDITOR_READY_TIMEOUT_MS = 10_000;
const EVIDENCE = { contract: NATIVE_API_CONTRACT, liveVerified: false } as const;

// ── Errors ───────────────────────────────────────────────────────────────────

interface Failure {
  code: string;
  message: string;
  outcome: WriteOutcome;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failureCode(err: unknown): string {
  if (isNativeUnavailable(err)) return 'NATIVE_API_UNAVAILABLE';
  if (isBridgeTimeout(err)) return 'BRIDGE_TIMEOUT';
  return bridgeErrorCode(err) ?? (isBridgeNotSent(err) ? 'BRIDGE_NOT_SENT' : 'NATIVE_CALL_FAILED');
}

/** Classify a thrown native/bridge error. Unavailable natives fail closed. */
function classify(err: unknown): Failure {
  const code = failureCode(err);
  const hint =
    code === 'NATIVE_API_UNAVAILABLE'
      ? ' The required EasyEDA native method is not available in this runtime; nothing was changed.'
      : '';
  return { code, message: `${code}: ${errorText(err)}${hint}`, outcome: writeOutcomeForError(err) };
}

const UNKNOWN_HINT =
  'The outcome is unknown. Read the library back before any retry; no automatic retry was made.';

// ── Result builders ──────────────────────────────────────────────────────────

const planSchema = z.object({ nativeCall: z.string(), args: z.array(z.unknown()) });
type Plan = z.infer<typeof planSchema>;

const writeShape = {
  success: z.boolean(),
  ...nativeWriteEnvelopeShape,
  errorCode: z.string().optional(),
  warnings: z.array(z.string()),
  plan: planSchema.optional(),
};

interface WriteExtras {
  success?: boolean;
  verified?: boolean;
  readBack?: unknown;
  errors?: readonly string[];
  errorCode?: string;
  warnings?: readonly string[];
  plan?: Plan;
}

function writeResult<F extends object>(
  mode: 'preview' | 'apply',
  outcome: WriteOutcome,
  extras: WriteExtras,
  fields: F,
) {
  const errors = extras.errors ?? [];
  const verified = outcome === 'applied' && extras.verified === true;
  const success = extras.success ?? (mode === 'preview' ? errors.length === 0 : verified);
  return {
    ...fields,
    success,
    ...nativeWriteEnvelope({
      mode,
      writeOutcome: outcome,
      verified,
      readBack: extras.readBack,
      errors,
    }),
    ...(extras.errorCode ? { errorCode: extras.errorCode } : {}),
    warnings: [...(extras.warnings ?? [])],
    ...(extras.plan ? { plan: extras.plan } : {}),
  };
}

function failureResult<F extends object>(
  mode: 'preview' | 'apply',
  failure: Failure,
  outcome: WriteOutcome,
  fields: F,
  extras: WriteExtras = {},
) {
  const errors = [failure.message, ...(extras.errors ?? [])];
  if (outcome === 'unknown') errors.push(UNKNOWN_HINT);
  return writeResult(mode, outcome, { ...extras, errors, errorCode: failure.code }, fields);
}

function preflightFailureResult<F extends object>(
  mode: 'preview' | 'apply',
  errors: readonly string[],
  fields: F,
  plan?: Plan,
) {
  return writeResult(
    mode,
    'not_attempted',
    { errors, errorCode: 'PREFLIGHT_FAILED', plan },
    fields,
  );
}

// ── Native read helpers ──────────────────────────────────────────────────────

async function getItem(ctx: ToolContext, cls: string, uuid: string, libraryUuid: string) {
  return callNative(ctx, `${cls}.get`, [uuid, libraryUuid], { maxDepth: 8 });
}

/** A best-effort read after a failed/unknown write: never throws. */
async function bestEffort(read: () => Promise<unknown>): Promise<unknown> {
  try {
    return await read();
  } catch (err) {
    return { readBackFailed: errorText(err) };
  }
}

// ── Read tools ───────────────────────────────────────────────────────────────

const readShape = {
  success: z.boolean(),
  errorCode: z.string().optional(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  evidence: nativeEvidenceSchema,
};

function readFailure<F extends object>(err: unknown, fields: F) {
  const failure = classify(err);
  return {
    ...fields,
    success: false,
    errorCode: failure.code,
    errors: [failure.message],
    warnings: [],
    evidence: EVIDENCE,
  };
}

type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };

async function settle(ctx: ToolContext, path: string): Promise<Settled> {
  try {
    return { ok: true, value: await callNative(ctx, path, []) };
  } catch (error) {
    return { ok: false, error };
  }
}

const LIBRARY_PATHS = [
  'LIB_LibrariesList.getPersonalLibraryUuid',
  'LIB_LibrariesList.getProjectLibraryUuid',
  'LIB_LibrariesList.getSystemLibraryUuid',
  'LIB_LibrariesList.getAllLibrariesList',
] as const;

async function handleListLibraries(ctx: ToolContext) {
  const settled = await Promise.all(LIBRARY_PATHS.map((path) => settle(ctx, path)));
  const failed = settled.flatMap((entry, index) =>
    entry.ok ? [] : [{ path: LIBRARY_PATHS[index], error: entry.error }],
  );
  if (failed.length === settled.length) return readFailure(failed[0]?.error, { libraries: [] });
  const value = (index: number) => {
    const entry = settled[index];
    return entry?.ok ? entry.value : undefined;
  };
  const libraries = mergeLibraries(
    { personal: value(0), project: value(1), system: value(2) },
    value(3),
  );
  const warnings = failed.map((entry) => `${entry.path} failed: ${errorText(entry.error)}`);
  return { success: true, libraries, warnings, errors: [], evidence: EVIDENCE };
}

async function readGeometry(
  ctx: ToolContext,
  input: z.infer<typeof getItemInputSchema>,
): Promise<{ geometry?: unknown; warnings: string[] }> {
  if (!input.includeGeometry) return { warnings: [] };
  const geometry = await callNative(ctx, `${KIND_CLASS[input.kind]}.getGeometry`, [
    input.uuid,
    input.libraryUuid,
  ]);
  if (!isRecord(geometry))
    return { warnings: ['Geometry was requested but the native call returned nothing.'] };
  return { geometry, warnings: [] };
}

async function handleGetItem(ctx: ToolContext, input: z.infer<typeof getItemInputSchema>) {
  const fields = { kind: input.kind, uuid: input.uuid, libraryUuid: input.libraryUuid };
  try {
    const item = await getItem(ctx, KIND_CLASS[input.kind], input.uuid, input.libraryUuid);
    if (!isRecord(item)) {
      return {
        ...fields,
        success: false,
        errorCode: 'ITEM_NOT_FOUND',
        errors: [`No ${input.kind} ${input.uuid} was found in library ${input.libraryUuid}.`],
        warnings: [],
        evidence: EVIDENCE,
      };
    }
    const { geometry, warnings } = await readGeometry(ctx, input);
    return {
      ...fields,
      success: true,
      item,
      ...(geometry !== undefined ? { geometry } : {}),
      errors: [],
      warnings,
      evidence: EVIDENCE,
    };
  } catch (err) {
    return readFailure(err, fields);
  }
}

// ── Create tools ─────────────────────────────────────────────────────────────

interface CreateBaseInput {
  libraryUuid: string;
  name: string;
  description?: string;
  mode: 'preview' | 'apply';
}

interface CreateSpec<I extends CreateBaseInput> {
  kind: 'footprint' | 'symbol' | 'device';
  cls: string;
  buildArgs(input: I): unknown[];
  checkReadBack(item: unknown, input: I): ReadBackCheck;
  preflight?(ctx: ToolContext, input: I): Promise<string[]>;
}

async function searchByName(ctx: ToolContext, cls: string, name: string, libraryUuid: string) {
  const found = await callNative(ctx, `${cls}.search`, [name, libraryUuid]);
  const candidates = (Array.isArray(found) ? found : [])
    .filter(isRecord)
    .filter((entry) => entry.name === name)
    .map((entry) => ({ uuid: entry.uuid, name: entry.name }));
  return { candidates };
}

async function createThrew<I extends CreateBaseInput>(
  ctx: ToolContext,
  spec: CreateSpec<I>,
  input: I,
  err: unknown,
  fields: CreateFields,
  plan: Plan,
) {
  const failure = classify(err);
  const readBack =
    failure.outcome === 'unknown'
      ? await bestEffort(() => searchByName(ctx, spec.cls, input.name, input.libraryUuid))
      : undefined;
  return failureResult('apply', failure, failure.outcome, fields, { readBack, plan });
}

async function verifyCreate<I extends CreateBaseInput>(
  ctx: ToolContext,
  spec: CreateSpec<I>,
  input: I,
  uuid: string,
  fields: CreateFields,
  plan: Plan,
) {
  const withUuid = { ...fields, uuid };
  let item: unknown;
  try {
    item = await getItem(ctx, spec.cls, uuid, input.libraryUuid);
  } catch (err) {
    const failure = classify(err);
    return failureResult('apply', failure, 'applied', withUuid, {
      errors: ['The item was created but the read-back failed; it is unverified.'],
      plan,
    });
  }
  if (!isRecord(item)) {
    return writeResult(
      'apply',
      'unknown',
      {
        errors: [
          `${spec.cls}.create returned ${uuid} but ${spec.cls}.get found no such item.`,
          UNKNOWN_HINT,
        ],
        errorCode: 'READBACK_MISSING',
        plan,
      },
      withUuid,
    );
  }
  const check = spec.checkReadBack(item, input);
  const ok = check.mismatches.length === 0;
  return writeResult(
    'apply',
    'applied',
    {
      success: ok,
      verified: ok && check.warnings.length === 0,
      readBack: { item },
      errors: check.mismatches.map((entry) => `Read-back mismatch: ${entry}`),
      errorCode: ok ? undefined : 'READBACK_MISMATCH',
      warnings: check.warnings,
      plan,
    },
    withUuid,
  );
}

async function applyCreate<I extends CreateBaseInput>(
  ctx: ToolContext,
  spec: CreateSpec<I>,
  input: I,
  fields: CreateFields,
  plan: Plan,
) {
  let uuid: unknown;
  try {
    uuid = await callNative(ctx, plan.nativeCall, plan.args, { timeoutMs: WRITE_TIMEOUT_MS });
  } catch (err) {
    return createThrew(ctx, spec, input, err, fields, plan);
  }
  if (typeof uuid !== 'string' || uuid.trim() === '') {
    return writeResult(
      'apply',
      'not_applied',
      {
        errors: [
          `${plan.nativeCall} returned no UUID (native result ${JSON.stringify(uuid ?? null)}); no item was confirmed. Check the library before retrying.`,
        ],
        errorCode: 'NATIVE_RETURNED_NO_RESULT',
        plan,
      },
      fields,
    );
  }
  return verifyCreate(ctx, spec, input, uuid, fields, plan);
}

async function runCreate<I extends CreateBaseInput>(
  ctx: ToolContext,
  spec: CreateSpec<I>,
  input: I,
) {
  const fields = { kind: spec.kind, libraryUuid: input.libraryUuid, name: input.name };
  const plan: Plan = { nativeCall: `${spec.cls}.create`, args: spec.buildArgs(input) };
  let preflightErrors: string[];
  try {
    preflightErrors = spec.preflight ? await spec.preflight(ctx, input) : [];
  } catch (err) {
    return failureResult(input.mode, classify(err), 'not_attempted', fields, { plan });
  }
  if (preflightErrors.length > 0)
    return preflightFailureResult(input.mode, preflightErrors, fields, plan);
  if (input.mode === 'preview') return writeResult('preview', 'not_attempted', { plan }, fields);
  return applyCreate(ctx, spec, input, fields, plan);
}

const FOOTPRINT_SPEC: CreateSpec<CreateFootprintInput> = {
  kind: 'footprint',
  cls: 'LIB_Footprint',
  buildArgs: buildCreateFootprintArgs,
  checkReadBack: checkNamedItem,
};

const SYMBOL_SPEC: CreateSpec<CreateSymbolInput> = {
  kind: 'symbol',
  cls: 'LIB_Symbol',
  buildArgs: buildCreateSymbolArgs,
  checkReadBack: checkSymbolItem,
};

async function devicePreflight(ctx: ToolContext, input: CreateDeviceInput): Promise<string[]> {
  const refs = [
    { label: 'symbol', cls: KIND_CLASS.symbol, ref: input.symbol },
    { label: 'footprint', cls: KIND_CLASS.footprint, ref: input.footprint },
    { label: '3D model', cls: KIND_CLASS.model3d, ref: input.model3d },
  ];
  const errors: string[] = [];
  for (const { label, cls, ref } of refs) {
    if (!ref) continue;
    const item = await getItem(ctx, cls, ref.uuid, ref.libraryUuid);
    if (!isRecord(item))
      errors.push(`Referenced ${label} ${ref.uuid} was not found in library ${ref.libraryUuid}.`);
  }
  return errors;
}

const DEVICE_SPEC: CreateSpec<CreateDeviceInput> = {
  kind: 'device',
  cls: 'LIB_Device',
  buildArgs: buildCreateDeviceArgs,
  checkReadBack: checkDeviceItem,
  preflight: devicePreflight,
};

const createOutputShape = {
  ...writeShape,
  kind: z.enum(['footprint', 'symbol', 'device']),
  libraryUuid: z.string(),
  name: z.string(),
  uuid: z.string().optional(),
};
const createOutputSchema = z.object(createOutputShape);
interface CreateFields {
  kind: 'footprint' | 'symbol' | 'device';
  libraryUuid: string;
  name: string;
  uuid?: string;
}

// ── Link 3D model ────────────────────────────────────────────────────────────

interface LinkFields {
  target: 'footprint' | 'device';
  uuid: string;
  libraryUuid: string;
  model3d: { uuid: string; libraryUuid: string } | null;
  preservationChecks: Array<{ field: string; preserved: boolean }>;
}

interface LinkPreflight {
  current: Record<string, unknown>;
  model: ResolvedModelRef | null;
  errors: string[];
}

async function resolveModel(
  ctx: ToolContext,
  input: Link3dModelInput,
): Promise<{ model: ResolvedModelRef | null; errors: string[] }> {
  if (!input.model3d) return { model: null, errors: [] };
  const ref = input.model3d;
  const found = await getItem(ctx, KIND_CLASS.model3d, ref.uuid, ref.libraryUuid);
  if (!isRecord(found))
    return {
      model: null,
      errors: [`3D model ${ref.uuid} was not found in library ${ref.libraryUuid}.`],
    };
  const name = ref.name ?? (typeof found.name === 'string' ? found.name : undefined);
  if (!name)
    return { model: null, errors: ['The 3D model has no readable name; pass model3d.name.'] };
  return { model: { uuid: ref.uuid, libraryUuid: ref.libraryUuid, name }, errors: [] };
}

async function linkPreflight(ctx: ToolContext, input: Link3dModelInput): Promise<LinkPreflight> {
  const current = await getItem(ctx, KIND_CLASS[input.target], input.uuid, input.libraryUuid);
  const { model, errors } = await resolveModel(ctx, input);
  if (!isRecord(current)) {
    errors.push(`${input.target} ${input.uuid} was not found in library ${input.libraryUuid}.`);
    return { current: {}, model, errors };
  }
  return { current, model, errors };
}

function buildLinkArgs(input: Link3dModelInput, pre: LinkPreflight): unknown[] {
  return input.target === 'footprint' && pre.model
    ? buildFootprintLinkArgs(pre.current, input, pre.model)
    : buildDeviceLinkArgs(pre.current, input, pre.model);
}

function linkReadBackCheck(input: Link3dModelInput, pre: LinkPreflight, after: unknown) {
  const check =
    input.target === 'footprint' && pre.model
      ? checkFootprintLink(after, pre.model.uuid)
      : checkDeviceLink(after, pre.model?.uuid ?? null);
  const checks = preservationChecks(input.target, pre.current, after);
  for (const lost of checks.filter((entry) => !entry.preserved)) {
    check.mismatches.push(`${lost.field} changed during the link and was not auto-repaired`);
  }
  return { check, checks };
}

async function verifyLink(
  ctx: ToolContext,
  input: Link3dModelInput,
  pre: LinkPreflight,
  fields: LinkFields,
  plan: Plan,
) {
  let after: unknown;
  try {
    after = await getItem(ctx, KIND_CLASS[input.target], input.uuid, input.libraryUuid);
  } catch (err) {
    return failureResult('apply', classify(err), 'applied', fields, {
      errors: ['The link was acknowledged but the read-back failed; it is unverified.'],
      plan,
    });
  }
  const { check, checks } = linkReadBackCheck(input, pre, after);
  const ok = check.mismatches.length === 0;
  return writeResult(
    'apply',
    'applied',
    {
      success: ok,
      verified: ok && check.warnings.length === 0,
      readBack: { item: after },
      errors: check.mismatches.map((entry) => `Read-back mismatch: ${entry}`),
      errorCode: ok ? undefined : 'READBACK_MISMATCH',
      warnings: check.warnings,
      plan,
    },
    { ...fields, preservationChecks: checks },
  );
}

async function applyLink(
  ctx: ToolContext,
  input: Link3dModelInput,
  pre: LinkPreflight,
  fields: LinkFields,
  plan: Plan,
) {
  let ack: unknown;
  try {
    ack = await callNative(ctx, plan.nativeCall, plan.args, { timeoutMs: WRITE_TIMEOUT_MS });
  } catch (err) {
    const failure = classify(err);
    const readBack =
      failure.outcome === 'unknown'
        ? await bestEffort(() =>
            getItem(ctx, KIND_CLASS[input.target], input.uuid, input.libraryUuid),
          )
        : undefined;
    return failureResult('apply', failure, failure.outcome, fields, { readBack, plan });
  }
  if (ack !== true) {
    return writeResult(
      'apply',
      'not_applied',
      {
        errors: [
          `${plan.nativeCall} returned ${JSON.stringify(ack ?? null)} instead of true; the link was not confirmed.`,
        ],
        errorCode: 'NATIVE_RETURNED_NO_RESULT',
        plan,
      },
      fields,
    );
  }
  return verifyLink(ctx, input, pre, fields, plan);
}

async function handleLink(ctx: ToolContext, input: Link3dModelInput) {
  const fields = {
    target: input.target,
    uuid: input.uuid,
    libraryUuid: input.libraryUuid,
    model3d: input.model3d
      ? { uuid: input.model3d.uuid, libraryUuid: input.model3d.libraryUuid }
      : null,
    preservationChecks: [],
  };
  let pre: LinkPreflight;
  try {
    pre = await linkPreflight(ctx, input);
  } catch (err) {
    return failureResult(input.mode, classify(err), 'not_attempted', fields);
  }
  if (pre.errors.length > 0) return preflightFailureResult(input.mode, pre.errors, fields);
  const plan: Plan = {
    nativeCall: `${KIND_CLASS[input.target]}.modify`,
    args: buildLinkArgs(input, pre),
  };
  if (input.mode === 'preview') return writeResult('preview', 'not_attempted', { plan }, fields);
  return applyLink(ctx, input, pre, fields, plan);
}

const linkOutputSchema = z.object({
  ...writeShape,
  target: z.enum(['footprint', 'device']),
  uuid: z.string(),
  libraryUuid: z.string(),
  model3d: z.object({ uuid: z.string(), libraryUuid: z.string() }).nullable(),
  preservationChecks: z.array(z.object({ field: z.string(), preserved: z.boolean() })),
});

// ── Open in editor ───────────────────────────────────────────────────────────

const openOutputSchema = z.object({
  success: z.boolean(),
  status: z.enum(['verified', 'opened_unverified', 'failed', 'not_attempted', 'unknown']),
  kind: z.enum(['footprint', 'symbol']),
  uuid: z.string(),
  libraryUuid: z.string(),
  tabId: z.string().optional(),
  ready: z.boolean().optional(),
  focused: z.unknown().optional(),
  errorCode: z.string().optional(),
  errors: z.array(z.string()),
  evidence: nativeEvidenceSchema,
});

type OpenInput = z.infer<typeof openInEditorInputSchema>;
type OpenStatus = z.infer<typeof openOutputSchema>['status'];

function openResult(
  input: OpenInput,
  status: OpenStatus,
  extra: Record<string, unknown> = {},
  errors: readonly string[] = [],
) {
  return {
    success: status === 'verified',
    status,
    kind: input.kind,
    uuid: input.uuid,
    libraryUuid: input.libraryUuid,
    ...extra,
    errors: [...errors],
    evidence: EVIDENCE,
  };
}

async function openThrew(ctx: ToolContext, input: OpenInput, err: unknown, tabId?: string) {
  const failure = classify(err);
  const status: OpenStatus =
    failure.outcome === 'not_attempted' ? 'not_attempted' : tabId ? 'opened_unverified' : 'unknown';
  const focused =
    failure.outcome === 'unknown'
      ? await bestEffort(() => callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', []))
      : undefined;
  const errors = status === 'unknown' ? [failure.message, UNKNOWN_HINT] : [failure.message];
  return openResult(input, status, { errorCode: failure.code, tabId, focused }, errors);
}

async function handleOpenInEditor(ctx: ToolContext, input: OpenInput) {
  const cls = KIND_CLASS[input.kind];
  let tabId: unknown;
  try {
    tabId = await callNative(ctx, `${cls}.openInEditor`, [input.uuid, input.libraryUuid], {
      timeoutMs: WRITE_TIMEOUT_MS,
    });
  } catch (err) {
    return openThrew(ctx, input, err);
  }
  if (typeof tabId !== 'string' || tabId.trim() === '') {
    return openResult(input, 'failed', { errorCode: 'NATIVE_RETURNED_NO_RESULT' }, [
      `${cls}.openInEditor returned no tab id; the editor did not open.`,
    ]);
  }
  return verifyOpen(ctx, input, tabId);
}

async function verifyOpen(ctx: ToolContext, input: OpenInput, tabId: string) {
  let ready: unknown;
  let focused: unknown;
  try {
    ready = await callNative(
      ctx,
      'DMT_EditorControl.waitForDocumentReady',
      [tabId, EDITOR_READY_TIMEOUT_MS],
      { timeoutMs: EDITOR_READY_TIMEOUT_MS + 10_000 },
    );
    focused = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', []);
  } catch (err) {
    return openThrew(ctx, input, err, tabId);
  }
  const problems = checkEditorDocument(focused, input);
  if (ready !== true) problems.push('waitForDocumentReady did not report the document as ready');
  const status: OpenStatus = problems.length === 0 ? 'verified' : 'opened_unverified';
  return openResult(input, status, { tabId, ready: ready === true, focused }, problems);
}

// ── Registration ─────────────────────────────────────────────────────────────

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const listOutputSchema = z.object({
  ...readShape,
  libraries: z.array(
    z.object({
      role: z.enum(['personal', 'project', 'system', 'other']),
      uuid: z.string(),
      name: z.string().optional(),
    }),
  ),
});

const getItemOutputSchema = z.object({
  ...readShape,
  kind: z.enum(['footprint', 'symbol', 'device', 'model3d']),
  uuid: z.string(),
  libraryUuid: z.string(),
  item: z.record(z.string(), z.unknown()).optional(),
  geometry: z.unknown().optional(),
});

/** Library catalog and item authoring tools (easyeda_library_*). */
export function registerLibraryAuthoringTools(registry: Pick<ToolRegistry, 'register'>): void {
  const common = { profile: 'full', group: 'library', version: '1.0.0' } as const;
  const writeCommon = {
    ...common,
    evidence: ['pro-api-types'],
    risk: 'medium',
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    annotations: WRITE_ANNOTATIONS,
  } as const satisfies Partial<ToolDefinition>;

  registry.register({
    ...common,
    name: 'easyeda_library_list_libraries',
    title: 'List EasyEDA libraries',
    description:
      'List the personal, project and system library UUIDs plus all named libraries known to the editor, using native library list getters. Read-only; use the UUIDs as libraryUuid in other library tools.',
    evidence: ['pro-api-types'],
    risk: 'low',
    sideEffect: 'read-only',
    confirmWrite: false,
    annotations: READ_ANNOTATIONS,
    inputSchema: listLibrariesInputSchema,
    outputSchema: listOutputSchema,
    handler: async (ctx: ToolContext) => handleListLibraries(ctx),
  });

  registry.register({
    ...common,
    name: 'easyeda_library_get_item',
    title: 'Get a library footprint, symbol, device or 3D model',
    description:
      'Read one library item by kind, uuid and libraryUuid through the native get call. Optionally include footprint or symbol geometry. Read-only; reports not found instead of guessing.',
    evidence: ['pro-api-types'],
    risk: 'low',
    sideEffect: 'read-only',
    confirmWrite: false,
    annotations: READ_ANNOTATIONS,
    inputSchema: getItemInputSchema,
    outputSchema: getItemOutputSchema,
    handler: async (ctx: ToolContext, input) => handleGetItem(ctx, getItemInputSchema.parse(input)),
  });

  registry.register({
    ...writeCommon,
    name: 'easyeda_library_create_footprint',
    title: 'Create an empty library footprint',
    description:
      'Create an empty footprint in a library by name. Preview makes no write; apply needs confirmWrite true, reads the item back by uuid and checks the name. Add pads afterwards with the footprint editor tools.',
    inputSchema: createFootprintInputSchema,
    outputSchema: createOutputSchema,
    handler: async (ctx: ToolContext, input) =>
      runCreate(ctx, FOOTPRINT_SPEC, createFootprintInputSchema.parse(input)),
  });

  registry.register({
    ...writeCommon,
    name: 'easyeda_library_create_symbol',
    title: 'Create an empty library symbol',
    description:
      'Create an empty symbol in a library by name and symbol type. Preview makes no write; apply needs confirmWrite true, reads the item back by uuid and checks name and type. Pin and body drawing is separate.',
    inputSchema: createSymbolInputSchema,
    outputSchema: createOutputSchema,
    handler: async (ctx: ToolContext, input) =>
      runCreate(ctx, SYMBOL_SPEC, createSymbolInputSchema.parse(input)),
  });

  registry.register({
    ...writeCommon,
    name: 'easyeda_library_create_device',
    title: 'Create a library device from a symbol and footprint',
    description:
      'Create a device that references existing symbol, optional footprint and optional 3D model items. Preflight reads each reference. Apply needs confirmWrite true and verifies name, symbol, footprint and properties by read-back.',
    inputSchema: createDeviceInputSchema,
    outputSchema: createOutputSchema,
    handler: async (ctx: ToolContext, input) =>
      runCreate(ctx, DEVICE_SPEC, createDeviceInputSchema.parse(input)),
  });

  registry.register({
    ...writeCommon,
    name: 'easyeda_library_link_3d_model',
    title: 'Link a 3D model to a footprint or device',
    description:
      'Link an existing library 3D model to a footprint or device, or clear a device link. No offset or rotation API exists. Apply needs confirmWrite true; read-back checks the link and that name, symbol, footprint and thumbnail were preserved.',
    evidence: ['pro-api-types', 'inferred'],
    inputSchema: link3dModelInputSchema,
    outputSchema: linkOutputSchema,
    handler: async (ctx: ToolContext, input) =>
      handleLink(ctx, link3dModelInputSchema.parse(input)),
  });

  registry.register({
    ...common,
    name: 'easyeda_library_open_in_editor',
    title: 'Open a library footprint or symbol in its editor',
    description:
      'Open a library footprint or symbol in the editor, wait for the document to be ready and verify the focused document by read-back. Changes only editor tabs and focus, never library data.',
    evidence: ['pro-api-types', 'inferred'],
    risk: 'low',
    sideEffect: 'local-state-write',
    confirmWrite: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: openInEditorInputSchema,
    outputSchema: openOutputSchema,
    handler: async (ctx: ToolContext, input) =>
      handleOpenInEditor(ctx, openInEditorInputSchema.parse(input)),
  });
}
