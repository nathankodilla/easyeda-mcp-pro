import type { ApiRuntime } from './api-runtime.js';
import { isRecord } from './utils.js';

/** Footprint/symbol editor focus guard. EDMT_EditorDocumentType: SYMBOL_COMPONENT=2, FOOTPRINT=4. */
export type EditorKind = 'footprint' | 'symbol';

export interface EditorTarget {
  kind: EditorKind;
  uuid: string;
  libraryUuid: string;
}

export type FocusedDocument = Record<string, unknown> | null;

export interface FocusCheck {
  ok: boolean;
  document: FocusedDocument;
  error?: string;
}

const FIELDS = ['documentType', 'uuid', 'tabId', 'parentLibraryUuid', 'parentProjectUuid'];

/** Reads DMT_SelectControl.getCurrentDocumentInfo; null when the runtime reports nothing. */
export async function readFocusedDocument(
  callFirst: ApiRuntime['callFirst'],
): Promise<FocusedDocument> {
  const info = await callFirst(['DMT_SelectControl.getCurrentDocumentInfo']);
  if (!isRecord(info)) return null;
  const document: Record<string, unknown> = {};
  for (const key of FIELDS) if (info[key] !== undefined) document[key] = info[key];
  return document;
}

export function editorKindOf(document: FocusedDocument): EditorKind | undefined {
  const type = Number(document?.documentType);
  return type === 4 ? 'footprint' : type === 2 ? 'symbol' : undefined;
}

export function focusMatches(document: FocusedDocument, target: EditorTarget): boolean {
  return (
    document !== null &&
    editorKindOf(document) === target.kind &&
    document.uuid === target.uuid &&
    document.parentLibraryUuid === target.libraryUuid
  );
}

/** Never throws: an unreadable focus is reported as not ok. */
export async function checkFocus(
  callFirst: ApiRuntime['callFirst'],
  target: EditorTarget,
): Promise<FocusCheck> {
  try {
    const document = await readFocusedDocument(callFirst);
    return { ok: focusMatches(document, target), document };
  } catch (error) {
    return { ok: false, document: null, error: String((error as Error)?.message ?? error) };
  }
}
