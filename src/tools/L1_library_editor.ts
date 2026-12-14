import { z } from 'zod';
import { type ToolRegistry } from './registry.js';
import type { ToolContext, ToolDefinition } from './types.js';
import {
  bridgeErrorCode,
  isBridgeNotSent,
  isBridgeTimeout,
  isNativeUnavailable,
  nativeWriteEnvelope,
  nativeWriteEnvelopeShape,
  nativeWriteModeSchema,
  rollbackStatusSchema,
  writeOutcomeSchema,
  type NativeWriteMode,
  type WriteOutcome,
} from './native-call.js';
import {
  editorKindSchema,
  editorTargetSchema,
  footprintPrimitiveSchema,
  footprintWizardParamsSchema,
  libraryItemIdSchema,
  symbolPrimitiveSchema,
  symbolWizardParamsSchema,
  toNativeFootprintPrimitive,
  toNativeSymbolPrimitive,
  type EditorTarget,
} from '../library-authoring/editor-schemas.js';

/** Footprint/symbol editor tools (easyeda_library_*), bridge library.editorState/editorApply.
 * The extension re-checks the focused editor tab before every native write and delete. */

const EVIDENCE: ToolDefinition['evidence'] = ['pro-api-types', 'inferred'];
const APPLY_TIMEOUT_MS = 60_000;
const SAVE_TIMEOUT_MS = 30_000;
const MAX_PRIMITIVES = 500;

type Operation = 'add_primitives' | 'wizard' | 'save';

const writeControls = {
  mode: nativeWriteModeSchema.default('preview'),
  confirmWrite: z.boolean().optional(),
};
const applyNeedsConfirm = {
  check: (input: { mode: NativeWriteMode; confirmWrite?: boolean }) =>
    input.mode !== 'apply' || input.confirmWrite === true,
  message: { path: ['confirmWrite'], message: 'Apply requires confirmWrite=true.' },
};

const editorWriteOutputSchema = z.object({
  ...nativeWriteEnvelopeShape,
  operation: z.enum(['add_primitives', 'wizard', 'save']),
  target: editorTargetSchema,
  planned: z.unknown().optional(),
  focus: z.unknown().optional(),
  createdIds: z
    .array(z.string())
    .describe('Primitive ids created by this call; see rollback for whether they remain.'),
  saveStatus: z.enum(['saved_ack', 'not_saved', 'unknown']).optional(),
  persistenceVerified: z.literal(false).optional(),
  warnings: z.array(z.string()),
});
type EditorWriteOutput = z.infer<typeof editorWriteOutputSchema>;

const editorReplySchema = z.looseObject({
  writeOutcome: writeOutcomeSchema,
  verified: z.boolean().optional(),
  rollback: rollbackStatusSchema.optional(),
  created: z.array(z.looseObject({ id: z.string() })).optional(),
  errors: z.array(z.string()).optional(),
});

const editorStateOutputSchema = z.object({
  document: z.record(z.string(), z.unknown()).nullable(),
  kind: editorKindSchema.nullable(),
  focusMatches: z.boolean().optional(),
  inventory: z.record(z.string(), z.array(z.record(z.string(), z.unknown())).nullable()).optional(),
  errors: z.array(z.string()).default([]),
});

interface WriteRequest {
  target: EditorTarget;
  operation: Operation;
  mode: NativeWriteMode;
  payload: Record<string, unknown>;
  planned: unknown;
  warnings: string[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function saveFields(operation: Operation, outcome: WriteOutcome) {
  if (operation !== 'save') return {};
  const saveStatus: EditorWriteOutput['saveStatus'] =
    outcome === 'applied' ? 'saved_ack' : outcome === 'unknown' ? 'unknown' : 'not_saved';
  return { saveStatus, persistenceVerified: false as const };
}

function result(
  req: WriteRequest,
  envelope: Parameters<typeof nativeWriteEnvelope>[0],
  extra: Partial<EditorWriteOutput> = {},
): EditorWriteOutput {
  return {
    ...nativeWriteEnvelope(envelope),
    operation: req.operation,
    target: req.target,
    createdIds: [],
    warnings: req.warnings,
    ...saveFields(req.operation, envelope.writeOutcome),
    ...extra,
  };
}

/** Best-effort read of the focused editor; never throws. */
async function readEditorState(ctx: ToolContext, target: EditorTarget, includeInventory: boolean) {
  try {
    return await ctx.bridge.call('library.editorState', { expected: target, includeInventory });
  } catch (err) {
    return { error: message(err) };
  }
}

async function applyFailure(ctx: ToolContext, req: WriteRequest, err: unknown) {
  const code = bridgeErrorCode(err);
  if (isNativeUnavailable(err)) {
    return result(req, {
      mode: 'apply',
      writeOutcome: 'not_attempted',
      errors: [`NATIVE_API_UNAVAILABLE: ${message(err)}. Update the bridge extension.`],
    });
  }
  if (isBridgeNotSent(err) || code === 'INVALID_PARAMS') {
    return result(req, {
      mode: 'apply',
      writeOutcome: 'not_attempted',
      errors: [`${code ?? 'BRIDGE_ERROR'}: ${message(err)}`],
    });
  }
  const timedOut = isBridgeTimeout(err);
  // One read-back only, and never a retry: the native write may have committed.
  const readBack = timedOut ? await readEditorState(ctx, req.target, true) : undefined;
  return result(req, {
    mode: 'apply',
    writeOutcome: 'unknown',
    readBack,
    errors: [
      `${timedOut ? 'BRIDGE_TIMEOUT' : (code ?? 'BRIDGE_ERROR')}: ${message(err)}. Write outcome unknown; inspect the read-back before any retry.`,
    ],
  });
}

function fromReply(req: WriteRequest, reply: unknown): EditorWriteOutput {
  const parsed = editorReplySchema.safeParse(reply);
  if (!parsed.success) {
    return result(req, {
      mode: 'apply',
      writeOutcome: 'unknown',
      readBack: reply,
      errors: ['NATIVE_RESULT_INVALID: the extension reply did not match the editor contract.'],
    });
  }
  const r = parsed.data;
  return result(
    req,
    {
      mode: 'apply',
      writeOutcome: r.writeOutcome,
      verified: r.verified === true,
      readBack: r,
      rollback: r.rollback,
      errors: r.errors ?? [],
    },
    { createdIds: (r.created ?? []).map((c) => c.id) },
  );
}

async function runEditorWrite(ctx: ToolContext, req: WriteRequest): Promise<EditorWriteOutput> {
  if (req.mode === 'preview') {
    const focus = await readEditorState(ctx, req.target, false);
    return result(
      req,
      { mode: 'preview', writeOutcome: 'not_attempted' },
      {
        planned: req.planned,
        focus,
      },
    );
  }
  const timeoutMs = Math.max(
    ctx.config.bridgeTimeoutMs,
    req.operation === 'save' ? SAVE_TIMEOUT_MS : APPLY_TIMEOUT_MS,
  );
  try {
    const reply = await ctx.bridge.call(
      'library.editorApply',
      { ...req.target, operation: req.operation, ...req.payload },
      { timeoutMs },
    );
    return fromReply(req, reply);
  } catch (err) {
    return applyFailure(ctx, req, err);
  }
}

interface WriteToolSpec<S extends z.ZodType> {
  name: string;
  title: string;
  description: string;
  risk: 'medium' | 'high';
  destructive: boolean;
  idempotent: boolean;
  inputSchema: S;
  toRequest: (input: z.infer<S>) => Omit<WriteRequest, 'mode'>;
}

function writeTool<S extends z.ZodType>(spec: WriteToolSpec<S>): ToolDefinition {
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    profile: 'full',
    evidence: EVIDENCE,
    risk: spec.risk,
    sideEffect: 'design-mutation',
    confirmWrite: true,
    confirmationPolicy: 'apply-mode',
    group: 'library',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: spec.destructive,
      idempotentHint: spec.idempotent,
      openWorldHint: false,
    },
    inputSchema: spec.inputSchema,
    outputSchema: editorWriteOutputSchema,
    handler: async (ctx, input) => {
      const parsed = spec.inputSchema.parse(input) as z.infer<S> & { mode: NativeWriteMode };
      return runEditorWrite(ctx, { ...spec.toRequest(parsed), mode: parsed.mode });
    },
  };
}

const footprintTarget = { footprintUuid: libraryItemIdSchema, libraryUuid: libraryItemIdSchema };
const symbolTarget = { symbolUuid: libraryItemIdSchema, libraryUuid: libraryItemIdSchema };

export const footprintAddPrimitivesInputSchema = z
  .object({
    ...footprintTarget,
    unit: z.enum(['mil', 'mm']).default('mil'),
    primitives: z.array(footprintPrimitiveSchema).min(1).max(MAX_PRIMITIVES),
    ...writeControls,
  })
  .refine(applyNeedsConfirm.check, applyNeedsConfirm.message);

export const footprintWizardInputSchema = z
  .object({ ...footprintTarget, params: footprintWizardParamsSchema, ...writeControls })
  .refine(applyNeedsConfirm.check, applyNeedsConfirm.message);

export const symbolAddPrimitivesInputSchema = z
  .object({
    ...symbolTarget,
    primitives: z.array(symbolPrimitiveSchema).min(1).max(MAX_PRIMITIVES),
    ...writeControls,
  })
  .refine(applyNeedsConfirm.check, applyNeedsConfirm.message);

export const symbolWizardInputSchema = z
  .object({ ...symbolTarget, params: symbolWizardParamsSchema, ...writeControls })
  .refine(applyNeedsConfirm.check, applyNeedsConfirm.message);

export const editorSaveInputSchema = z
  .object({
    kind: editorKindSchema,
    uuid: libraryItemIdSchema,
    libraryUuid: libraryItemIdSchema,
    ...writeControls,
  })
  .refine(applyNeedsConfirm.check, applyNeedsConfirm.message);

export const editorStateInputSchema = z.object({
  expected: editorTargetSchema.optional(),
  includeInventory: z.boolean().default(true),
});

const footprint = (input: { footprintUuid: string; libraryUuid: string }): EditorTarget => ({
  kind: 'footprint',
  uuid: input.footprintUuid,
  libraryUuid: input.libraryUuid,
});
const symbol = (input: { symbolUuid: string; libraryUuid: string }): EditorTarget => ({
  kind: 'symbol',
  uuid: input.symbolUuid,
  libraryUuid: input.libraryUuid,
});
const WIZARD_WARNING =
  'The native wizard clears the editor canvas before generating; EasyEDA records it as one undo step.';

const editorStateTool: ToolDefinition = {
  name: 'easyeda_library_editor_state',
  title: 'Read the focused footprint or symbol editor',
  description:
    'Read the focused EasyEDA footprint or symbol editor tab: document type, UUID, parent library and a primitive inventory (pads, lines, arcs, strings, regions, or pins, rectangles, texts, circles, polygons). Optionally reports whether it matches an expected target. Read-only.',
  profile: 'full',
  evidence: EVIDENCE,
  risk: 'low',
  sideEffect: 'read-only',
  confirmWrite: false,
  group: 'library',
  version: '1.0.0',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: editorStateInputSchema,
  outputSchema: editorStateOutputSchema,
  handler: async (ctx, input) => {
    const params = editorStateInputSchema.parse(input);
    let reply: unknown;
    try {
      reply = await ctx.bridge.call('library.editorState', params);
    } catch (err) {
      if (!isNativeUnavailable(err)) throw err;
      throw Object.assign(new Error(`NATIVE_API_UNAVAILABLE: ${message(err)}`), {
        code: 'NATIVE_API_UNAVAILABLE',
      });
    }
    const parsed = editorStateOutputSchema.safeParse(reply);
    if (!parsed.success) {
      throw Object.assign(new Error('library.editorState returned an invalid reply.'), {
        code: 'NATIVE_RESULT_INVALID',
      });
    }
    return parsed.data;
  },
};

const WRITE_TOOLS: ToolDefinition[] = [
  writeTool({
    name: 'easyeda_library_footprint_add_primitives',
    title: 'Add primitives to the focused footprint',
    description:
      'Add pads, lines, arcs and text to the footprint open in the focused editor tab. Preview first; apply requires confirmWrite. Lengths in mil or mm, converted to mil. Re-checks focus before every write, reads back pad number, position, shape and hole, and deletes created primitives on mismatch or failure.',
    risk: 'high',
    destructive: false,
    idempotent: false,
    inputSchema: footprintAddPrimitivesInputSchema,
    toRequest: (input) => {
      const primitives = input.primitives.map((p) => toNativeFootprintPrimitive(p, input.unit));
      return {
        target: footprint(input),
        operation: 'add_primitives',
        payload: { primitives },
        planned: { unit: input.unit, nativeUnit: 'mil', primitives },
        warnings: [],
      };
    },
  }),
  writeTool({
    name: 'easyeda_library_footprint_wizard',
    title: 'Generate the focused footprint with the wizard',
    description:
      'Regenerate the footprint open in the focused editor tab with the native footprint wizard (lengths in mm). Destructive: the wizard clears the canvas first. Preview first; apply requires confirmWrite. A false native result is unknown: a pending confirmation dialog may still regenerate; read back before any retry.',
    risk: 'high',
    destructive: true,
    idempotent: false,
    inputSchema: footprintWizardInputSchema,
    toRequest: (input) => ({
      target: footprint(input),
      operation: 'wizard',
      payload: { params: input.params },
      planned: { nativeUnit: 'mm', params: input.params },
      warnings: [WIZARD_WARNING],
    }),
  }),
  writeTool({
    name: 'easyeda_library_symbol_add_primitives',
    title: 'Add primitives to the focused symbol',
    description:
      'Add pins, rectangles, text, circles and polygons to the symbol open in the focused editor tab (schematic canvas units, unconverted). Preview first; apply requires confirmWrite. Re-checks focus before every write, reads back pin numbers, and deletes created primitives on mismatch; a text rollback stays partial.',
    risk: 'high',
    destructive: false,
    idempotent: false,
    inputSchema: symbolAddPrimitivesInputSchema,
    toRequest: (input) => {
      const primitives = input.primitives.map(toNativeSymbolPrimitive);
      return {
        target: symbol(input),
        operation: 'add_primitives',
        payload: { primitives },
        planned: { nativeUnit: 'schematic', primitives },
        warnings: [],
      };
    },
  }),
  writeTool({
    name: 'easyeda_library_symbol_wizard',
    title: 'Generate the focused symbol with the wizard',
    description:
      'Regenerate the symbol open in the focused editor tab with the native DIP, QFP or SIP symbol wizard. Destructive: the wizard clears the current sub-part first. Preview first; apply requires confirmWrite. Success requires pins to be read back afterwards.',
    risk: 'high',
    destructive: true,
    idempotent: false,
    inputSchema: symbolWizardInputSchema,
    toRequest: (input) => ({
      target: symbol(input),
      operation: 'wizard',
      payload: { params: input.params },
      planned: { params: input.params },
      warnings: [WIZARD_WARNING],
    }),
  }),
  writeTool({
    name: 'easyeda_library_editor_save',
    title: 'Save the focused footprint or symbol editor',
    description:
      'Save the footprint or symbol open in the focused editor tab after a focus check. Preview first; apply requires confirmWrite. A true native result is only a save acknowledgment: persistence to disk or cloud is not verified.',
    risk: 'medium',
    destructive: false,
    idempotent: true,
    inputSchema: editorSaveInputSchema,
    toRequest: (input) => ({
      target: { kind: input.kind, uuid: input.uuid, libraryUuid: input.libraryUuid },
      operation: 'save',
      payload: {},
      planned: {},
      warnings: ['A save acknowledgment does not prove the library item was persisted.'],
    }),
  }),
];

/** Footprint/symbol editor tools (easyeda_library_*), bridge library.editorState/editorApply. */
export function registerLibraryEditorTools(registry: Pick<ToolRegistry, 'register'>): void {
  registry.register(editorStateTool);
  for (const tool of WRITE_TOOLS) registry.register(tool);
}
