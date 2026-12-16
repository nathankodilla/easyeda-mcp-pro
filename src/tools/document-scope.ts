import type { ToolDefinition } from './types.js';

/**
 * Which focused EasyEDA document a tool acts on. `either` tools follow whichever schematic
 * page or PCB is focused (selection, canvas capture). Tools with no entry act on the project,
 * a library, the file system or nothing at all, and never take `targetDocumentUuid`.
 */
export type DocumentDomain = 'pcb' | 'schematic' | 'either';

/** Groups whose tools all act on the focused PCB (unless listed in NOT_DOCUMENT_SCOPED). */
const PCB_GROUPS = new Set(['pcb-write', 'board', 'pcb-constraints']);

/** Groups whose tools all act on the focused schematic page. */
const SCHEMATIC_GROUPS = new Set(['workflows']);

/**
 * Explicit per-tool domains for tools outside the group rules: focused-document checks,
 * exports and visual tools that really act on the focused PCB or page.
 */
const DOCUMENT_TOOL_DOMAINS: Readonly<Record<string, DocumentDomain>> = {
  easyeda_drc_run: 'pcb',
  easyeda_drc_details: 'pcb',
  easyeda_pcb_import_from_schematic: 'pcb',
  easyeda_export_gerbers: 'pcb',
  easyeda_export_pick_place: 'pcb',
  easyeda_export_fabrication_package: 'pcb',
  easyeda_export_3d: 'pcb',
  easyeda_pcb_3d_preview: 'pcb',
  easyeda_pcb_export_route_context: 'pcb',
  easyeda_erc_run: 'schematic',
  easyeda_semantic_erc_auto: 'schematic',
  easyeda_post_write_qa: 'schematic',
  easyeda_schematic_capture_full_page: 'schematic',
  easyeda_get_selection: 'either',
  easyeda_select: 'either',
  easyeda_canvas_capture: 'either',
  easyeda_canvas_capture_region: 'either',
  easyeda_canvas_locate: 'either',
  easyeda_export_pdf: 'either',
};

/**
 * Tools that match a group/name rule but do not act on the focused document: library
 * lookups, a project-wide save and a file-only DXF preview.
 */
const NOT_DOCUMENT_SCOPED = new Set([
  'easyeda_schematic_search_device',
  'easyeda_schematic_device_subparts',
  'easyeda_project_save',
  'easyeda_pcb_preview_dxf_outline',
]);

/** The focused-document domain of a tool, or undefined when it is not document-scoped. */
export function documentDomainForTool(
  tool: Pick<ToolDefinition, 'name' | 'group'>,
): DocumentDomain | undefined {
  if (NOT_DOCUMENT_SCOPED.has(tool.name)) return undefined;
  if (Object.hasOwn(DOCUMENT_TOOL_DOMAINS, tool.name)) return DOCUMENT_TOOL_DOMAINS[tool.name];
  if (PCB_GROUPS.has(tool.group)) return 'pcb';
  if (SCHEMATIC_GROUPS.has(tool.group)) return 'schematic';
  if (tool.group === 'schematic' && tool.name.startsWith('easyeda_schematic_')) return 'schematic';
  return undefined;
}

/** Tool that runs another read-only tool across several documents (exclusive focus lock). */
export const READ_ACROSS_DOCUMENTS_TOOL = 'easyeda_read_across_documents';

/**
 * Untargeted tools that move editor focus themselves (open/activate/close tabs or projects).
 * They take the focus lock exclusively so they never interleave with a targeted switch.
 */
const FOCUS_CHANGING_TOOLS = new Set([
  READ_ACROSS_DOCUMENTS_TOOL,
  'easyeda_document_activate',
  'easyeda_project_open',
  'easyeda_project_create',
  'easyeda_project_close',
  'easyeda_project_create_document',
  'easyeda_project_manage_document',
  'easyeda_library_open_in_editor',
]);

/**
 * Focus-lock mode for one call: exclusive for calls that switch focus, shared for every
 * other document-scoped call, none for tools that never depend on the focused document.
 */
export function focusLockModeFor(
  tool: Pick<ToolDefinition, 'name' | 'group'>,
  targeted: boolean,
): 'shared' | 'exclusive' | undefined {
  if (FOCUS_CHANGING_TOOLS.has(tool.name)) return 'exclusive';
  if (documentDomainForTool(tool) === undefined) return undefined;
  return targeted ? 'exclusive' : 'shared';
}

/** EasyEDA DMT document types: 1 schematic page, 3 PCB. */
export type TargetDocumentType = 1 | 3;

export function domainAccepts(domain: DocumentDomain, documentType: TargetDocumentType): boolean {
  if (domain === 'either') return true;
  return domain === 'pcb' ? documentType === 3 : documentType === 1;
}
