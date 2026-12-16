import { vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';

export type Json = Record<string, unknown>;
export type PanelFault =
  | 'timeout'
  | 'unavailable'
  | 'throw'
  | 'guard'
  /** createPanelize: generate primitives, then return undefined. */
  | 'undefined_after_write'
  /** createPanelize: generate nothing and return undefined. */
  | 'undefined'
  /** createPanelize: add only a panel render primitive (no ordinary ids), return undefined. */
  | 'undefined_render_only'
  /** createPanelize: generate, then return a result with a non-string render id. */
  | 'malformed'
  /** createPanelize: generate, then also list the baseline id `staleId` (default line-1). */
  | 'stale'
  /** createPanelize: generate, then also list an id that was never created. */
  | 'ghost'
  /** modifyPanelize: return false and change nothing. */
  | 'false'
  /** modifyPanelize: change the state but return false. */
  | 'false_changed'
  /** modifyPanelize: return true and change nothing. */
  | 'noop';

export const PCB_UUID = 'pcb-1';

/** Every EPCB_PrimitiveType with its own class (d.ts 0.4.33), as the tool maps them. */
const CLASS_OF_TYPE: Record<string, string> = Object.fromEntries(
  [
    'Arc',
    'Component',
    'Pad',
    'Polyline',
    'Pour',
    'Fill',
    'Region',
    'Line',
    'Via',
    'Dimension',
    'Image',
    'Object',
    'Poured',
    'String',
    'Attribute',
  ].map((type) => [type, `PCB_Primitive${type}`]),
);

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function capitalize(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

interface Snapshot {
  primitives: Map<string, string>;
  renders: Map<string, Json>;
}

/** Stateful stand-in for PCB_Document.createPanelize/modifyPanelize reached through api.call. */
export class FakePanelPcb {
  focused: Json = { uuid: PCB_UUID, documentType: 3, parentProjectUuid: 'proj-1' };
  /** Real primitives: id → EPCB_PrimitiveType. */
  primitives = new Map<string, string>([
    ['line-1', 'Line'],
    ['pad-1', 'Pad'],
    ['comp-1', 'Component'],
  ]);
  /** Panel render primitives: id → state. */
  renders = new Map<string, Json>();
  /** False hides render primitives from PCB_Primitive getters (not exposed natively). */
  renderReadable = true;
  /**
   * The d.ts guarantees only getState_PrimitiveId/PrimitiveType on IPCB_Primitive, and
   * EPCB_PrimitiveType has no panel member: by default a render primitive reads back as its id
   * only. True opts in to OPTIONAL runtime getters for the IPCB_PanelizeParam fields.
   */
  renderFieldsExposed = false;
  /** How a render read identifies itself: its own id, no id, or another primitive's id. */
  renderIdentity: 'own' | 'missing' | 'other' = 'own';
  /** The baseline id the 'stale' fault lists as created. */
  staleId = 'line-1';
  /** Skip a path's fault for its first n calls. */
  faultSkip = new Map<string, number>();
  /** Replace a class's getAllPrimitiveId reply (malformed-inventory tests). */
  inventoryReply = new Map<string, unknown>();
  /** False drops PrimitiveType from primitive state (type not exposed). */
  typeExposed = true;
  faults = new Map<string, PanelFault>();
  calls: Array<{ path: string; args: unknown[]; params: Json; timeoutMs?: number }> = [];
  groupSupported = true;
  openGroup: { id: string; snapshot: Snapshot } | undefined;
  nextId = 1;
  nextGroup = 1;

  private snapshot(): Snapshot {
    return { primitives: new Map(this.primitives), renders: structuredClone(this.renders) };
  }

  private raiseFault(path: string): PanelFault | undefined {
    const skip = this.faultSkip.get(path) ?? 0;
    if (skip > 0) {
      this.faultSkip.set(path, skip - 1);
      return undefined;
    }
    const fault = this.faults.get(path);
    if (fault === 'timeout') throw coded('Bridge request timed out', 'BRIDGE_TIMEOUT');
    if (fault === 'unavailable')
      throw coded('No EasyEDA API implementation found', 'METHOD_NOT_FOUND');
    if (fault === 'throw') throw coded('native exploded', 'NATIVE_ERROR');
    if (fault === 'guard') throw coded('focused PCB changed', 'TARGET_DOCUMENT_MISMATCH');
    return fault;
  }

  private group(method: string, args: unknown[]): unknown {
    if (!this.groupSupported)
      throw coded('No EasyEDA API implementation found', 'METHOD_NOT_FOUND');
    if (method === 'beginCommandGroup') {
      const id = `g${this.nextGroup++}`;
      this.openGroup = { id, snapshot: this.snapshot() };
      return { groupId: id };
    }
    if (this.openGroup?.id !== args[0]) return false;
    if (method === 'rollbackCommandGroup') {
      this.primitives = this.openGroup.snapshot.primitives;
      this.renders = this.openGroup.snapshot.renders;
    }
    this.openGroup = undefined;
    return true;
  }

  /** Generate a panel: one outline line per cell plus four tooling-hole pads. */
  private generate(params: Json): { render: string; ids: string[] } {
    const n = this.nextId++;
    const cells = ((params.row as number) ?? 1) * ((params.column as number) ?? 1);
    const ids: string[] = [];
    for (let i = 0; i < cells; i++) ids.push(`pl-${n}-${i}`);
    if (params.createPositionHole !== false) for (let i = 0; i < 4; i++) ids.push(`ph-${n}-${i}`);
    for (const id of ids) this.primitives.set(id, id.startsWith('pl-') ? 'Line' : 'Pad');
    const render = `render-${n}`;
    const state: Json = { PrimitiveId: render, Row: 1, Column: 1 };
    for (const [key, value] of Object.entries(params)) state[capitalize(key)] = value;
    this.renders.set(render, state);
    return { render, ids };
  }

  private createPanelize(args: unknown[], fault: PanelFault | undefined): unknown {
    if (fault === 'undefined') return null;
    if (fault === 'undefined_render_only') {
      this.renders.set(`render-${this.nextId++}`, { Row: 1, Column: 1 });
      return null;
    }
    const { render, ids } = this.generate((args[0] as Json) ?? {});
    if (fault === 'undefined_after_write') return null;
    if (fault === 'malformed') return { renderPrimitiveId: 42, primitiveIds: ids };
    if (fault === 'stale')
      return { renderPrimitiveId: render, primitiveIds: [...ids, this.staleId] };
    if (fault === 'ghost') return { renderPrimitiveId: render, primitiveIds: [...ids, 'ghost-1'] };
    return { renderPrimitiveId: render, primitiveIds: ids };
  }

  private modifyPanelize(args: unknown[], fault: PanelFault | undefined): unknown {
    const state = this.renders.get(args[0] as string);
    if (!state || fault === 'false') return false;
    if (fault === 'noop') return true;
    for (const [key, value] of Object.entries((args[1] as Json) ?? {})) {
      state[capitalize(key)] = value;
    }
    return fault !== 'false_changed';
  }

  private primitiveState(id: string): Json | undefined {
    const type = this.primitives.get(id);
    if (type !== undefined) {
      return this.typeExposed ? { PrimitiveId: id, PrimitiveType: type } : { PrimitiveId: id };
    }
    const render = this.renderReadable ? this.renders.get(id) : undefined;
    return render ? this.renderState(id, render) : undefined;
  }

  private renderState(id: string, render: Json): Json {
    const state: Json = this.renderFieldsExposed ? { ...render } : { PrimitiveId: id };
    if (this.renderIdentity === 'missing') delete state.PrimitiveId;
    if (this.renderIdentity === 'other') state.PrimitiveId = 'line-1';
    return state;
  }

  private primitive(method: string, args: unknown[]): unknown {
    if (method === 'getPrimitiveByPrimitiveId') {
      const state = this.primitiveState(args[0] as string);
      return state ? { state } : null;
    }
    if (method === 'getPrimitivesByPrimitiveId') {
      return (args[0] as string[])
        .map((id) => this.primitiveState(id))
        .filter((state): state is Json => state !== undefined)
        .map((state) => ({ state }));
    }
    throw coded(`unexpected PCB_Primitive.${method}`, 'METHOD_NOT_FOUND');
  }

  private ids(cls: string): string[] {
    return [...this.primitives.entries()]
      .filter(([, type]) => CLASS_OF_TYPE[type] === cls)
      .map(([id]) => id);
  }

  private remove(cls: string, args: unknown[]): unknown {
    for (const id of args[0] as string[]) {
      if (CLASS_OF_TYPE[this.primitives.get(id) ?? ''] === cls) this.primitives.delete(id);
    }
    return true;
  }

  private dispatch(path: string, args: unknown[]): unknown {
    const fault = this.raiseFault(path);
    const [cls, method] = path.split('.') as [string, string];
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') return this.focused;
    if (path === 'PCB_Document.createPanelize') return this.createPanelize(args, fault);
    if (path === 'PCB_Document.modifyPanelize') return this.modifyPanelize(args, fault);
    if (cls === 'PCB_Document') return this.group(method, args);
    if (cls === 'PCB_Primitive') return this.primitive(method, args);
    if (method === 'getAllPrimitiveId') {
      return this.inventoryReply.has(cls) ? this.inventoryReply.get(cls) : this.ids(cls);
    }
    if (method === 'delete') return this.remove(cls, args);
    throw coded(`unexpected native path ${path}`, 'METHOD_NOT_FOUND');
  }

  apiCall(params: Json, opts?: { timeoutMs?: number }): unknown {
    const path = params.path as string;
    const args = (params.args as unknown[]) ?? [];
    this.calls.push({
      path,
      args,
      params,
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    return { result: this.dispatch(path, structuredClone(args)) };
  }

  paths(): string[] {
    return this.calls.map((c) => c.path);
  }

  writes(): string[] {
    return this.paths().filter(
      (p) => !/\.(getAllPrimitiveId|getPrimitives?ByPrimitiveId|getCurrentDocumentInfo)$/.test(p),
    );
  }

  deletes(): Array<{ path: string; ids: string[] }> {
    return this.calls
      .filter((c) => c.path.endsWith('.delete'))
      .map((c) => ({ path: c.path, ids: c.args[0] as string[] }));
  }
}

export function panelContext(pcb: FakePanelPcb): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown, opts?: { timeoutMs?: number }) => {
    if (method !== 'api.call') throw new Error(`unexpected bridge method ${method}`);
    return pcb.apiCall((params ?? {}) as Json, opts);
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts' },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as unknown as ToolContext;
}
