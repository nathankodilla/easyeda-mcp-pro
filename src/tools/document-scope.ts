import type { ToolDefinition } from './types.js';
import { normalizeApiClassName } from '../bridge/api-path-policy.js';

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
  easyeda_export_odb: 'pcb',
  easyeda_export_netlist: 'either',
  easyeda_export_design_file: 'either',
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
 * Tools that match a group/name rule but are not eligible for targetDocumentUuid: library
 * lookups, the focused-document save (it still takes the shared focus lock, see
 * focusLockModeFor) and a file-only DXF preview.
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
  // Arbitrary code or another extension's service: either may move focus, so never
  // interleave with a targeted switch.
  'easyeda_execute',
  'easyeda_dev_hot_swap',
  'easyeda_extension_call',
  // Imports into a new or existing project (may open it).
  'easyeda_project_import',
]);

/**
 * Tools that provably never read or act on the focused editor document: server-side
 * configuration/introspection and bridge-status reads. Every other tool (including tools
 * that are not eligible for targetDocumentUuid, such as easyeda_project_save, ODB++ export
 * and the raw API tools) takes the focus lock, so a temporary targeted switch can never
 * make it act on the temporarily focused document. Being absent here is the safe default.
 */
const FOCUS_INDEPENDENT_TOOLS = new Set([
  'easyeda_get_capabilities',
  'easyeda_get_feature_flags',
  'easyeda_get_server_config',
  'easyeda_get_tool_profiles',
  'easyeda_observability_report',
  'easyeda_bridge_status',
  'easyeda_health_check',
  'easyeda_run_self_test',
  'easyeda_bridge_probe_methods',
  'easyeda_api_inventory',
  'easyeda_design_rules_lookup',
  'easyeda_catalog_list',
  'easyeda_project_get_transaction_status',
]);

/** The raw native-path tool whose focus behavior depends on the requested path. */
const RAW_API_CALL_TOOL = 'easyeda_api_call';

const NATIVE_READ_METHOD = /^(get|is|has|list|search|query|check|find|wait)/;

/**
 * A native `Class.method` path that may move editor focus or change the open document set:
 * every non-getter DMT_ method (open/activate/close tabs, create/delete/copy documents,
 * open/toggle projects and workspaces) and any `open*` / `*InEditor` method (library editor
 * tabs). The class is canonicalized first: `dmt_EditorControl` is the same native class.
 */
export function isFocusChangingNativePath(path: string): boolean {
  const [rawClass = '', method = ''] = path.split('.');
  const className = normalizeApiClassName(rawClass);
  if (/^open|InEditor$/.test(method)) return true;
  return className.startsWith('DMT_') && !NATIVE_READ_METHOD.test(method);
}

function rawApiPath(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const path = (input as { path?: unknown }).path;
  return typeof path === 'string' ? path : undefined;
}

/**
 * Focus-lock mode for one call. Targeting eligibility (documentDomainForTool) and lock
 * participation are separate: exclusive for calls that switch focus (targeted calls,
 * focus-changing tools, focus-changing raw native paths), none for tools that provably
 * never touch the focused document, shared for everything else.
 */
export function focusLockModeFor(
  tool: Pick<ToolDefinition, 'name' | 'group'>,
  targeted: boolean,
  input?: unknown,
): 'shared' | 'exclusive' | undefined {
  if (FOCUS_CHANGING_TOOLS.has(tool.name)) return 'exclusive';
  if (targeted && documentDomainForTool(tool) !== undefined) return 'exclusive';
  if (tool.name === RAW_API_CALL_TOOL) {
    const path = rawApiPath(input);
    // An unreadable path is refused by the handler; locking exclusively costs nothing.
    return path === undefined || isFocusChangingNativePath(path) ? 'exclusive' : 'shared';
  }
  return FOCUS_INDEPENDENT_TOOLS.has(tool.name) ? undefined : 'shared';
}

/** EasyEDA DMT document types: 1 schematic page, 3 PCB. */
export type TargetDocumentType = 1 | 3;

export function domainAccepts(domain: DocumentDomain, documentType: TargetDocumentType): boolean {
  if (domain === 'either') return true;
  return domain === 'pcb' ? documentType === 3 : documentType === 1;
}
