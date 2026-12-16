import { vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';

/** Fake EasyEDA editor: documents, tabs and focus behind api.call + guarded pcb./schematic. calls. */
export interface FakeDocument {
  uuid: string;
  name: string;
  type: 1 | 3;
  project: string;
}

export interface FakeFailures {
  openFails?: Set<string>;
  activateFailsForDocument?: Set<string>;
  readyFails?: Set<string>;
  /** activateDocument returns true but focus stays where it was. */
  focusStuck?: Set<string>;
  /** Thrown by the test tool handler bridge method for these focused documents. */
  readThrowsOn?: Set<string>;
  /** Native paths / bridge methods that throw a typed bridge timeout (after logging). */
  timeouts?: Set<string>;
  /** Guarded bridge methods that answer without targetDocument evidence. */
  dropEvidence?: Set<string>;
  /** getCurrentDocumentInfo answers without the focused tab id (or with this string). */
  hideFocusTab?: boolean | string;
}

export function bridgeTimeout(what: string): Error {
  return Object.assign(new Error(`Bridge call ${what} timed out`), { code: 'BRIDGE_TIMEOUT' });
}

export class FakeEditor {
  readonly project = 'proj-1';
  readonly tabs = new Map<string, string>();
  focusedTab: string;
  readonly log: string[] = [];
  readonly failures: FakeFailures = {};
  private nextTab = 1;

  constructor(
    readonly documents: FakeDocument[],
    focused: string,
  ) {
    this.focusedTab = this.tabFor(focused);
  }

  get focusedUuid(): string {
    return this.tabs.get(this.focusedTab) ?? '';
  }

  tabFor(uuid: string): string {
    for (const [tab, doc] of this.tabs) if (doc === uuid) return tab;
    const tab = `tab-${this.nextTab++}`;
    this.tabs.set(tab, uuid);
    return tab;
  }

  doc(uuid: string): FakeDocument | undefined {
    return this.documents.find((entry) => entry.uuid === uuid);
  }

  count(entry: string): number {
    return this.log.filter((line) => line === entry).length;
  }

  private focusInfo() {
    const doc = this.doc(this.focusedUuid);
    return doc
      ? {
          uuid: doc.uuid,
          documentType: doc.type,
          ...this.focusTab(),
          parentProjectUuid: doc.project,
        }
      : undefined;
  }

  private focusTab(): { tabId?: string } {
    const hidden = this.failures.hideFocusTab;
    if (hidden === true) return {};
    return { tabId: typeof hidden === 'string' ? hidden : this.focusedTab };
  }

  private native(path: string, args: unknown[]): unknown {
    const [first] = args as [string | undefined];
    switch (path) {
      case 'DMT_SelectControl.getCurrentDocumentInfo':
        return this.focusInfo();
      case 'DMT_Project.getCurrentProjectInfo':
        return { uuid: this.project };
      case 'DMT_Pcb.getPcbInfo': {
        const doc = this.doc(first ?? '');
        if (doc?.type !== 3) throw new Error('not a pcb');
        return { uuid: doc.uuid, name: doc.name, parentProjectUuid: doc.project };
      }
      case 'DMT_Pcb.getAllPcbsInfo':
        return this.documents
          .filter((doc) => doc.type === 3)
          .map((doc) => ({ uuid: doc.uuid, name: doc.name, parentProjectUuid: doc.project }));
      case 'DMT_Schematic.getAllSchematicPagesInfo':
        return this.documents
          .filter((doc) => doc.type === 1 && doc.project === this.project)
          .map((doc) => ({ uuid: doc.uuid, name: doc.name, parentSchematicUuid: 'sch-1' }));
      case 'DMT_EditorControl.openDocument':
        return this.failures.openFails?.has(first ?? '') ? undefined : this.tabFor(first ?? '');
      case 'DMT_EditorControl.activateDocument':
        return this.activate(first ?? '');
      case 'DMT_EditorControl.waitForDocumentReady':
        return !this.failures.readyFails?.has(this.tabs.get(first ?? '') ?? '');
      case 'PCB_SelectControl.getAllSelectedPrimitives_PrimitiveId':
      case 'SCH_SelectControl.getAllSelectedPrimitives_PrimitiveId':
        return [`sel@${this.focusedUuid}`];
      default:
        throw new Error(`unexpected native path ${path}`);
    }
  }

  private activate(tab: string): boolean {
    const uuid = this.tabs.get(tab);
    if (uuid === undefined || this.failures.activateFailsForDocument?.has(uuid)) return false;
    if (!this.failures.focusStuck?.has(uuid)) this.focusedTab = tab;
    return true;
  }

  /** Extension focused-document guard: refuse a mismatch, else add evidence. */
  private guard(params: Record<string, unknown>) {
    const expected = (params.expectedPcbUuid ?? params.expectedSchematicPageUuid) as
      string | undefined;
    if (expected === undefined) return undefined;
    const doc = this.doc(this.focusedUuid);
    if (!doc || doc.uuid !== expected) {
      throw Object.assign(new Error('TARGET_DOCUMENT_MISMATCH'), {
        code: 'TARGET_DOCUMENT_MISMATCH',
      });
    }
    return {
      uuid: doc.uuid,
      name: doc.name,
      documentType: doc.type === 3 ? ('pcb' as const) : ('schematic' as const),
    };
  }

  readonly call = vi.fn(async (method: string, params?: unknown) => {
    const record = (params ?? {}) as Record<string, unknown>;
    if (method === 'system.getStatus') {
      return { documentTargetGuard: true, documentProjectGuard: true };
    }
    if (method === 'api.call') {
      const path = String(record.path);
      this.log.push(`${path}(${((record.args as unknown[]) ?? []).join(',')})`);
      if (this.failures.timeouts?.has(path)) throw bridgeTimeout(path);
      return { result: this.native(path, (record.args as unknown[]) ?? []) };
    }
    this.log.push(`${method}@${this.focusedUuid}`);
    if (this.failures.timeouts?.has(method)) throw bridgeTimeout(method);
    const guarded = this.guard(record);
    const targetDocument = this.failures.dropEvidence?.has(method) ? undefined : guarded;
    if (this.failures.readThrowsOn?.has(this.focusedUuid)) {
      throw new Error(`read failed on ${this.focusedUuid}`);
    }
    return { focused: this.focusedUuid, ...(targetDocument ? { targetDocument } : {}) };
  });

  context(): ToolContext {
    return {
      profile: 'full',
      bridge: { connected: true, call: this.call as unknown as ToolContext['bridge']['call'] },
      config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    } as unknown as ToolContext;
  }
}

export function standardDocuments(): FakeDocument[] {
  return [
    { uuid: 'page-1', name: 'Sheet 1', type: 1, project: 'proj-1' },
    { uuid: 'page-2', name: 'Sheet 2', type: 1, project: 'proj-1' },
    { uuid: 'pcb-1', name: 'Main PCB', type: 3, project: 'proj-1' },
    { uuid: 'pcb-2', name: 'Daughter PCB', type: 3, project: 'proj-1' },
    { uuid: 'pcb-x', name: 'Foreign PCB', type: 3, project: 'proj-other' },
  ];
}
