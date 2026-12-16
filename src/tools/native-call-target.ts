import { callNative, type NativeCallOptions } from './native-call.js';
import type { ToolContext } from './types.js';

/**
 * Pin the target PCB / schematic page of a multi-call write before the first native call.
 * Every subsequent pcb.* / api.call request must carry the pinned UUID as
 * expectedPcbUuid / expectedSchematicPageUuid: the extension's focused-document guard
 * (document-target-guard.ts assertExpectedDocument, run by dispatch() for every method)
 * then refuses the call with TARGET_DOCUMENT_MISMATCH if the user switched tabs.
 * Do not pass the pinned UUID to sys.* / library.* methods: the guard rejects them.
 */

export type PinnedDocumentKind = 'pcb' | 'schematic';

/** EasyEDA DMT document types: 1 schematic page, 3 PCB. */
export const DOCUMENT_TYPE_BY_KIND = { pcb: 3, schematic: 1 } as const;

export interface PinnedTargetDocument {
  uuid: string;
  documentType: 1 | 3;
  /** 'input' = caller/registry expectation (not re-read); 'focused' = read once from native focus. */
  source: 'input' | 'focused';
  /** Owning project UUID when the focused-document read reported it. */
  projectUuid?: string;
}

export type TargetDocumentErrorCode = 'TARGET_DOCUMENT_MISMATCH' | 'NO_FOCUSED_DOCUMENT';

/** Typed pin failure; callers map it to writeOutcome 'not_attempted'. */
export class TargetDocumentError extends Error {
  readonly code: TargetDocumentErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: TargetDocumentErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    cause?: unknown,
  ) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'TargetDocumentError';
    this.code = code;
    this.details = details;
  }
}

export function isTargetDocumentError(err: unknown): err is TargetDocumentError {
  return err instanceof TargetDocumentError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const INPUT_KEY = { pcb: 'expectedPcbUuid', schematic: 'expectedSchematicPageUuid' } as const;

function expectedFromInput(input: unknown, kind: PinnedDocumentKind): string | undefined {
  const key = INPUT_KEY[kind];
  const value = isRecord(input) ? input[key] : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      `${key} must be a non-empty UUID string.`,
    );
  }
  return value;
}

async function readFocusedDocument(ctx: ToolContext): Promise<Record<string, unknown>> {
  let focused: unknown;
  try {
    focused = await callNative(ctx, 'DMT_SelectControl.getCurrentDocumentInfo', []);
  } catch (err) {
    throw new TargetDocumentError(
      'NO_FOCUSED_DOCUMENT',
      `Could not read the focused EasyEDA document (${err instanceof Error ? err.message : String(err)}). No write attempted.`,
      {},
      err,
    );
  }
  if (!isRecord(focused) || typeof focused.uuid !== 'string' || focused.uuid.trim() === '') {
    throw new TargetDocumentError(
      'NO_FOCUSED_DOCUMENT',
      'No focused EasyEDA document is available. Open and focus the target document. No write attempted.',
    );
  }
  return focused;
}

export interface PinTargetOptions {
  /**
   * Also resolve the owning project for an explicit (input) pin: the focused document is read
   * once and must be the pinned document, and its parentProjectUuid is kept. Without it an
   * explicit pin carries no project identity (review R6 #19).
   */
  resolveProject?: boolean;
}

function projectOf(focused: Record<string, unknown>): string | undefined {
  const project = focused.parentProjectUuid;
  return typeof project === 'string' && project.trim() !== '' ? project : undefined;
}

/** Explicit pin with resolveProject: the focused document must be exactly the pinned one. */
async function resolveExplicitPin(
  ctx: ToolContext,
  expected: string,
  kind: PinnedDocumentKind,
): Promise<PinnedTargetDocument> {
  const documentType = DOCUMENT_TYPE_BY_KIND[kind];
  const focused = await readFocusedDocument(ctx);
  if (focused.uuid !== expected || focused.documentType !== documentType) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      `The focused document is not the pinned ${kind === 'pcb' ? 'PCB' : 'schematic page'} ${expected}. Focus the target document. No write attempted.`,
      {
        expectedUuid: expected,
        focusedUuid: focused.uuid,
        focusedDocumentType: focused.documentType,
      },
    );
  }
  const projectUuid = projectOf(focused);
  return {
    uuid: expected,
    documentType,
    source: 'input',
    ...(projectUuid !== undefined ? { projectUuid } : {}),
  };
}

/**
 * Resolve the document a write must target. With input.expectedPcbUuid /
 * input.expectedSchematicPageUuid (kind-specific) it is returned as-is (the extension
 * verifies it on every call), or, with options.resolveProject, checked against the focused
 * document once so its project identity is kept. Otherwise
 * DMT_SelectControl.getCurrentDocumentInfo is read once and must report documentType 3 (pcb)
 * or 1 (schematic page).
 * Throws TargetDocumentError (TARGET_DOCUMENT_MISMATCH | NO_FOCUSED_DOCUMENT).
 */
export async function pinTargetDocument(
  ctx: ToolContext,
  input: unknown,
  kind: PinnedDocumentKind,
  options: PinTargetOptions = {},
): Promise<PinnedTargetDocument> {
  const documentType = DOCUMENT_TYPE_BY_KIND[kind];
  const expected = expectedFromInput(input, kind);
  if (expected !== undefined) {
    if (options.resolveProject === true) return resolveExplicitPin(ctx, expected, kind);
    return { uuid: expected, documentType, source: 'input' };
  }
  const focused = await readFocusedDocument(ctx);
  if (focused.documentType !== documentType) {
    throw new TargetDocumentError(
      'TARGET_DOCUMENT_MISMATCH',
      `The focused document is not a ${kind === 'pcb' ? 'PCB' : 'schematic page'} (document type ${String(focused.documentType)}). Focus the target document. No write attempted.`,
      { expectedDocumentType: documentType, focusedDocumentType: focused.documentType },
    );
  }
  const projectUuid = projectOf(focused);
  return {
    uuid: focused.uuid as string,
    documentType,
    source: 'focused',
    ...(projectUuid !== undefined ? { projectUuid } : {}),
  };
}

/** Bridge params (pcb.* / schematic.* / api.call) with the pinned document guard added.
 * Any guard for the other document kind is dropped (the extension accepts exactly one). */
export function withPinnedTarget<T extends Record<string, unknown>>(
  params: T,
  pinned: Pick<PinnedTargetDocument, 'uuid' | 'documentType'>,
): Omit<T, 'expectedPcbUuid' | 'expectedSchematicPageUuid'> &
  ({ expectedPcbUuid: string } | { expectedSchematicPageUuid: string }) {
  const {
    expectedPcbUuid: _pcb,
    expectedSchematicPageUuid: _page,
    ...rest
  } = params as Record<string, unknown>;
  const guard =
    pinned.documentType === 3
      ? { expectedPcbUuid: pinned.uuid }
      : { expectedSchematicPageUuid: pinned.uuid };
  return { ...(rest as Omit<T, 'expectedPcbUuid' | 'expectedSchematicPageUuid'>), ...guard };
}

/** callNative options with the pinned document guard added. */
export function pinnedNativeOptions(
  pinned: Pick<PinnedTargetDocument, 'uuid' | 'documentType'>,
  opts: NativeCallOptions = {},
): NativeCallOptions {
  const { expectedPcbUuid: _pcb, expectedSchematicPageUuid: _page, ...rest } = opts;
  return pinned.documentType === 3
    ? { ...rest, expectedPcbUuid: pinned.uuid }
    : { ...rest, expectedSchematicPageUuid: pinned.uuid };
}
