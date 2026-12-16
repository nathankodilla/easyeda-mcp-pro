import type { ApiRuntime, BridgeErrorFactory } from './api-runtime.js';
import { DESIGN_FILE_SPECS } from './export-operations.js';
import { isRecord } from './utils.js';

export interface TargetDocumentEvidence {
  uuid: string;
  name: string;
  documentType: 'pcb' | 'schematic';
  projectUuid?: string;
}

type ExpectedDocument = {
  uuid: string;
  documentType: TargetDocumentEvidence['documentType'];
  projectUuid?: string;
};

type FocusedDocument = {
  uuid: string;
  name?: string;
  documentType: unknown;
  parentProjectUuid: unknown;
};

function parseExpectedProject(
  project: unknown,
  createBridgeError: BridgeErrorFactory,
): string | undefined {
  if (project === undefined) return undefined;
  if (typeof project !== 'string' || !project.trim()) {
    throw createBridgeError(
      'INVALID_PARAMS',
      'Expected project UUID must be a non-empty string.',
      'Provide the exact owning project UUID.',
    );
  }
  return project;
}

function parseDocumentUuid(
  pcb: unknown,
  page: unknown,
  createBridgeError: BridgeErrorFactory,
): ExpectedDocument | undefined {
  if (pcb === undefined && page === undefined) return undefined;
  const uuid = pcb !== undefined ? pcb : page;
  if ((pcb !== undefined && page !== undefined) || typeof uuid !== 'string' || !uuid.trim()) {
    throw createBridgeError(
      'INVALID_PARAMS',
      'Specify exactly one non-empty expectedPcbUuid or expectedSchematicPageUuid.',
      'Provide the intended focused document UUID.',
    );
  }
  return { uuid, documentType: pcb !== undefined ? 'pcb' : 'schematic' };
}

function parseExpectedDocument(
  params: Record<string, unknown>,
  createBridgeError: BridgeErrorFactory,
): ExpectedDocument | undefined {
  const document = parseDocumentUuid(
    params.expectedPcbUuid,
    params.expectedSchematicPageUuid,
    createBridgeError,
  );
  const project = parseExpectedProject(params.expectedProjectUuid, createBridgeError);
  if (!document) {
    if (project !== undefined) {
      throw createBridgeError(
        'INVALID_PARAMS',
        'Project expectation requires an expected PCB or schematic document UUID.',
        'Provide both intended project and document identifiers.',
      );
    }
    return undefined;
  }
  return { ...document, ...(project !== undefined ? { projectUuid: project } : {}) };
}

type FocusRoute = (
  params: Record<string, unknown>,
) => TargetDocumentEvidence['documentType'] | 'either';

const pcbRoute: FocusRoute = () => 'pcb';

/** Board reads and exports whose native call acts on whatever document is focused. Each one
 * accepts an expectation of the listed kind, is rechecked around the native call, and its
 * result carries the verified targetDocument evidence. */
const FOCUS_DEPENDENT_ROUTES: Readonly<Record<string, FocusRoute>> = {
  'board.getDimensions': pcbRoute,
  'board.getDesignRules': pcbRoute,
  'board.getFeatures': pcbRoute,
  'board.getStackup': pcbRoute,
  'board.listLayers': pcbRoute,
  'board.exportGerbers': pcbRoute,
  'board.export3d': pcbRoute,
  'board.preview3d': pcbRoute,
  'export.pickPlace': pcbRoute,
  'export.odb': pcbRoute,
  'export.pdf': (params) => (params.what === 'schematic' ? 'schematic' : 'pcb'),
  'export.netlist': () => 'either',
  'export.designFile': (params) => {
    const kind = typeof params.kind === 'string' ? params.kind : '';
    return Object.prototype.hasOwnProperty.call(DESIGN_FILE_SPECS, kind) &&
      DESIGN_FILE_SPECS[kind].documentType === 1
      ? 'schematic'
      : 'pcb';
  },
  'pcb.exportBom': pcbRoute,
  'pcb.exportRouteContext': pcbRoute,
  'pcb.zonePreflight': pcbRoute,
};

function focusRoute(method: string): FocusRoute | undefined {
  return Object.prototype.hasOwnProperty.call(FOCUS_DEPENDENT_ROUTES, method)
    ? FOCUS_DEPENDENT_ROUTES[method]
    : undefined;
}

function assertTargetSupportsMethod(
  method: string,
  params: Record<string, unknown>,
  expected: ExpectedDocument,
  createBridgeError: BridgeErrorFactory,
): void {
  const routed = focusRoute(method)?.(params);
  const accepted =
    method === 'api.call' ||
    (routed === undefined
      ? method.startsWith(`${expected.documentType}.`)
      : routed === 'either' || routed === expected.documentType);
  if (!accepted) {
    throw createBridgeError(
      'INVALID_PARAMS',
      `Expected document UUID cannot guard ${method}.`,
      'Use a document-specific write method.',
    );
  }
  if (method !== 'api.call') return;
  const nativePath = typeof params.path === 'string' ? params.path.toUpperCase() : '';
  const wrongDomain = expected.documentType === 'pcb' ? 'SCH_' : 'PCB_';
  if (nativePath.startsWith(wrongDomain)) {
    throw createBridgeError(
      'INVALID_PARAMS',
      `A ${expected.documentType} UUID cannot guard ${String(params.path)}.`,
      'Provide a matching expected document UUID.',
    );
  }
}

async function focusedDocument(
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
): Promise<FocusedDocument> {
  const selector = readFirstPath<unknown>(['DMT_SelectControl', 'dmt_SelectControl']);
  const project = readFirstPath<unknown>(['DMT_Project', 'dmt_Project']);
  const readDocument = isRecord(selector) ? selector.getCurrentDocumentInfo : undefined;
  const readProject = isRecord(project) ? project.getCurrentProjectInfo : undefined;
  if (typeof readDocument !== 'function' || typeof readProject !== 'function') {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      'Focused document identity API is unavailable; write refused.',
      'Focus the intended design document in EasyEDA Pro.',
    );
  }
  let selected: unknown;
  let activeProject: unknown;
  try {
    selected = await readDocument.call(selector);
    activeProject = await readProject.call(project);
  } catch {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      'Could not read focused document identity; write refused.',
      'Focus the intended design document in EasyEDA Pro.',
    );
  }
  const projectUuid = isRecord(activeProject) ? activeProject.uuid : undefined;
  if (
    !isRecord(selected) ||
    typeof selected.uuid !== 'string' ||
    !selected.uuid ||
    typeof projectUuid !== 'string' ||
    !projectUuid ||
    selected.parentProjectUuid !== projectUuid
  ) {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      'Focused document/project identity is not verifiable; write refused.',
      'Open the expected design document in its project.',
    );
  }
  return {
    uuid: selected.uuid,
    ...(typeof selected.name === 'string' ? { name: selected.name } : {}),
    documentType: selected.documentType,
    parentProjectUuid: selected.parentProjectUuid,
  };
}

/** The native focused-document getter exposes identity but not a display name in
 * EasyEDA Pro 3.2.209. Resolve the focused PCB/page name from its owning DMT
 * class and cross-check it against the already verified selected document.
 * A stale or unavailable metadata getter must not turn into a best-effort write. */
async function verifiedFocusedName(
  current: FocusedDocument,
  kind: TargetDocumentEvidence['documentType'],
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
): Promise<string> {
  const pcb = kind === 'pcb';
  const api = readFirstPath<unknown>(
    pcb ? ['DMT_Pcb', 'dmt_Pcb'] : ['DMT_Schematic', 'dmt_Schematic'],
  );
  const method = pcb ? 'getCurrentPcbInfo' : 'getCurrentSchematicPageInfo';
  const getter = isRecord(api) ? api[method] : undefined;
  if (typeof getter !== 'function') {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      `Focused ${kind} name API is unavailable; write refused.`,
      `Focus the intended ${kind} document in EasyEDA Pro.`,
    );
  }
  let native: unknown;
  try {
    native = await getter.call(api);
  } catch {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      `Focused ${kind} metadata could not be read; write refused.`,
      'Reload the intended document and retry.',
    );
  }
  if (
    !isRecord(native) ||
    native.uuid !== current.uuid ||
    (typeof native.parentProjectUuid === 'string' &&
      native.parentProjectUuid !== current.parentProjectUuid) ||
    typeof native.name !== 'string' ||
    !native.name.trim()
  ) {
    throw createBridgeError(
      'CONTEXT_UNAVAILABLE',
      `Focused ${kind} name/identity could not be cross-verified; write refused.`,
      'Read the focused document and project again before retrying.',
    );
  }
  return native.name;
}

/** Primitive IDs may be identical on copied PCBs; verify the caller's selected
 * document against native focus at the extension boundary before a write. */
export async function assertExpectedDocument(
  method: string,
  params: Record<string, unknown>,
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
): Promise<TargetDocumentEvidence | undefined> {
  const expected = parseExpectedDocument(params, createBridgeError);
  if (!expected) return undefined;
  assertTargetSupportsMethod(method, params, expected, createBridgeError);
  const current = await focusedDocument(readFirstPath, createBridgeError);
  if (expected.projectUuid !== undefined && current.parentProjectUuid !== expected.projectUuid) {
    throw createBridgeError(
      'TARGET_PROJECT_MISMATCH',
      'Refusing operation: the focused document belongs to a different project.',
      'Open the expected EasyEDA project and recheck its focused document.',
    );
  }
  if (current.documentType !== 1 && current.documentType !== 3) {
    throw createBridgeError(
      'TARGET_DOCUMENT_MISMATCH',
      `Refusing ${method}: the focused tab is not a PCB or schematic page (document type ${String(current.documentType)}).`,
      'Focus the intended PCB or schematic page; footprint, symbol and 3D preview tabs cannot be targeted.',
      {
        expectedUuid: expected.uuid,
        focusedUuid: current.uuid,
        focusedDocumentType: current.documentType,
      },
    );
  }
  const type = expected.documentType === 'pcb' ? 3 : 1;
  const name = await verifiedFocusedName(
    current,
    current.documentType === 3 ? 'pcb' : 'schematic',
    readFirstPath,
    createBridgeError,
  );
  if (current.uuid !== expected.uuid || current.documentType !== type) {
    throw createBridgeError(
      'TARGET_DOCUMENT_MISMATCH',
      `Refusing ${method}: expected ${expected.uuid}, focused ${current.uuid} (${name}).`,
      'Focus the intended document or update the expected UUID after a fresh read.',
      {
        expectedUuid: expected.uuid,
        focusedUuid: current.uuid,
        focusedName: name,
        focusedDocumentType: current.documentType,
      },
    );
  }
  return {
    uuid: current.uuid,
    name,
    documentType: expected.documentType,
    ...(expected.projectUuid !== undefined
      ? { projectUuid: current.parentProjectUuid as string }
      : {}),
  };
}

export function withTargetDocumentEvidence(
  value: unknown,
  target?: TargetDocumentEvidence,
): unknown {
  return target && isRecord(value) && !Array.isArray(value)
    ? { ...value, targetDocument: target }
    : value;
}

/** Private project+document+type key of the focused PCB or schematic page, or undefined. */
async function focusIdentity(
  readFirstPath: ApiRuntime['readFirstPath'],
): Promise<string | undefined> {
  const project = readFirstPath<Record<string, unknown>>(['DMT_Project', 'dmt_Project']);
  const selection = readFirstPath<Record<string, unknown>>([
    'DMT_SelectControl',
    'dmt_SelectControl',
  ]);
  if (
    typeof project?.getCurrentProjectInfo !== 'function' ||
    typeof selection?.getCurrentDocumentInfo !== 'function'
  )
    return undefined;
  const p = (await project.getCurrentProjectInfo()) as { uuid?: unknown } | undefined;
  const d = (await selection.getCurrentDocumentInfo()) as Record<string, unknown> | undefined;
  if (
    typeof p?.uuid !== 'string' ||
    !p.uuid ||
    typeof d?.uuid !== 'string' ||
    !d.uuid ||
    (d.documentType !== 1 && d.documentType !== 3) ||
    d.parentProjectUuid !== p.uuid
  )
    return undefined;
  return JSON.stringify([p.uuid, d.uuid, d.documentType]);
}

function matchesTargetIdentity(identity: string, target: TargetDocumentEvidence): boolean {
  const [project, uuid, type] = JSON.parse(identity) as [string, string, number];
  return (
    uuid === target.uuid &&
    type === (target.documentType === 'pcb' ? 3 : 1) &&
    (target.projectUuid === undefined || project === target.projectUuid)
  );
}

/** Recheck the same private project+document key after awaiting a focus-dependent native
 * board read or export. This is focus continuity evidence, never a saved revision. */
export async function withGuardedFocusInspection<T>(
  method: string,
  params: Record<string, unknown>,
  target: TargetDocumentEvidence | undefined,
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
  inspect: () => Promise<T>,
): Promise<T> {
  if (!focusRoute(method) || !target) return inspect();
  const failedFocus = () =>
    createBridgeError(
      'TARGET_CONTEXT_CHANGED',
      'The focused document/project changed or could not be verified during inspection.',
      'Focus the intended document and repeat the read-only call. No write attempted.',
    );
  const before = await focusIdentity(readFirstPath).catch(() => undefined);
  if (!before || !matchesTargetIdentity(before, target)) throw failedFocus();
  const response = await inspect();
  const after = await focusIdentity(readFirstPath).catch(() => undefined);
  if (!after || before !== after) throw failedFocus();
  let verified: TargetDocumentEvidence | undefined;
  try {
    verified = await assertExpectedDocument(method, params, readFirstPath, createBridgeError);
  } catch {
    // Native focus failures may contain private document identifiers.
    throw failedFocus();
  }
  if (
    !verified ||
    verified.uuid !== target.uuid ||
    verified.documentType !== target.documentType ||
    verified.projectUuid !== target.projectUuid ||
    verified.name !== target.name
  ) {
    throw failedFocus();
  }
  return response;
}

/** Rechecks the request's pinned document immediately before one native write. The caller
 * must invoke the native method in the same synchronous continuation, with no other await
 * between this gate resolving and the call. A no-op for requests without an expectation. */
export type NativeWriteGate = () => Promise<void>;

export const OPEN_WRITE_GATE: NativeWriteGate = async () => {};

/** One gate per request. Every failure is TARGET_CONTEXT_CHANGED; `nativeWriteDispatched`
 * says whether an earlier gated write of this request already reached the native API. */
export function createNativeWriteGate(
  method: string,
  params: Record<string, unknown>,
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
): NativeWriteGate {
  let dispatched = false;
  return async () => {
    try {
      await assertExpectedDocument(method, params, readFirstPath, createBridgeError);
    } catch {
      // Native focus failures may contain private document identifiers.
      throw createBridgeError(
        'TARGET_CONTEXT_CHANGED',
        `Refusing ${method}: the pinned document/project is no longer verifiably focused.`,
        dispatched
          ? 'An earlier native write of this request already ran; read the document back before any retry.'
          : 'No native write was sent for this step. Focus the intended document and retry.',
        { nativeWriteDispatched: dispatched },
      );
    }
    dispatched = true;
  };
}

/** Target evidence captured after the native call returned: the same verified document,
 * project and name as before, or TARGET_CONTEXT_CHANGED. Never returns pre-call evidence. */
export async function targetEvidenceAfterNative(
  method: string,
  params: Record<string, unknown>,
  target: TargetDocumentEvidence | undefined,
  readFirstPath: ApiRuntime['readFirstPath'],
  createBridgeError: BridgeErrorFactory,
): Promise<TargetDocumentEvidence | undefined> {
  // Focus-dependent reads were already re-verified after the call (withGuardedFocusInspection).
  if (!target || focusRoute(method)) return target;
  let after: TargetDocumentEvidence | undefined;
  try {
    after = await assertExpectedDocument(method, params, readFirstPath, createBridgeError);
  } catch {
    after = undefined;
  }
  if (
    !after ||
    after.uuid !== target.uuid ||
    after.documentType !== target.documentType ||
    after.projectUuid !== target.projectUuid ||
    after.name !== target.name
  ) {
    throw createBridgeError(
      'TARGET_CONTEXT_CHANGED',
      `The focused document/project changed or could not be verified after ${method} ran.`,
      'The native call may have run on another document. Read every candidate document back before any retry.',
      { nativeCallDispatched: true },
    );
  }
  return after;
}
