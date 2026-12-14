import type { ApiRuntime } from './api-runtime.js';
import { isRecord } from './utils.js';

/** Footprint/symbol editor focus guard. EDMT_EditorDocumentType (pro-api-types 0.4.33):
 * FOOTPRINT=4; symbol editors SYMBOL_COMPONENT=2, SYMBOL_CBB=17, SYMBOL_NET_FLAG=18,
 * SYMBOL_NET_PORT=19, SYMBOL_DRAWING=20, SYMBOL_NON_ELECTRICAL=21,
 * SYMBOL_SHORT_CIRCUIT_FLAG=22, SYMBOL_OFF_PAGE_CONNECTOR_FLAG=25. ELIB_SymbolType 31
 * (differential-pairs flag) has no editor document type there, so it is never matched.
 * Keep in sync with SYMBOL_DOCUMENT_TYPES in src/library-authoring/catalog.ts. */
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

export const SYMBOL_EDITOR_DOCUMENT_TYPES: ReadonlySet<number> = new Set([
  2, 17, 18, 19, 20, 21, 22, 25,
]);

export function editorKindOf(document: FocusedDocument): EditorKind | undefined {
  const type = Number(document?.documentType);
  if (type === 4) return 'footprint';
  return SYMBOL_EDITOR_DOCUMENT_TYPES.has(type) ? 'symbol' : undefined;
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
