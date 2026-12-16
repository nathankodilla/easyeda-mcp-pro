import { vi } from 'vitest';
import type { ToolContext } from '../../../src/tools/types.js';

export type Json = Record<string, unknown>;
export type Fault =
  | 'timeout'
  | 'unavailable'
  | 'not_connected'
  | 'throw'
  | 'false'
  | 'undefined'
  | 'distort'
  | 'noop'
  | 'guard';

export const PCB_UUID = 'pcb-1';

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function capitalize(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/** Native IPCB_Polygon as the extension normalises it: own field `polygon`. */
function storedValue(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const tagged = value as Json;
    if (Array.isArray(tagged.$polygon))
      return { __class: 'IPCB_Polygon', polygon: tagged.$polygon };
    if (Array.isArray(tagged.$complexPolygon)) {
      return { __class: 'IPCB_ComplexPolygon', complexPolygon: tagged.$complexPolygon };
    }
  }
  return value;
}

/** Stateful stand-in for the EasyEDA Pro native API reached through api.call. */
export class FakePcb {
  focused: Json = { uuid: PCB_UUID, documentType: 3, parentProjectUuid: 'proj-1' };
  store = new Map<string, Map<string, Json>>();
  faults = new Map<string, Fault>();
  calls: Array<{ path: string; args: unknown[]; params: Json; timeoutMs?: number }> = [];
  groupSupported = true;
  openGroup: { id: string; snapshot: Map<string, Map<string, Json>> } | undefined;
  nextId = 100;
  nextGroup = 1;
  /** When set, getAllPrimitiveId returns [] after a delete (silent failure). */
  emptyInventoryAfterDelete = false;
  padPairGroups: Array<{ name: string; padPairs: Array<[string, string]> }> | 'unavailable' = [];
  /** When set, create returns this existing primitive instead of creating one. */
  createReturnsExisting: string | undefined;
  /** Side effect run inside create (e.g. another editor removing a primitive). */
  onCreate: (() => void) | undefined;
  netlist = 'NETLIST v1\nGND: R1.1\n';
  nets = ['GND', 'VCC'];
  /** Optional distortion applied by modify/create when the fault is 'distort'. */
  distort: (state: Json) => void = (state) => {
    for (const key of Object.keys(state)) {
      if (typeof state[key] === 'number' && key !== 'Layer')
        state[key] = (state[key] as number) + 5;
    }
  };

  constructor() {
    for (const cls of [
      'PCB_PrimitiveLine',
      'PCB_PrimitivePad',
      'PCB_PrimitiveFill',
      'PCB_PrimitiveRegion',
      'PCB_PrimitiveVia',
      'PCB_PrimitiveComponent',
      'PCB_PrimitiveDimension',
    ]) {
      this.store.set(cls, new Map());
    }
    this.put('PCB_PrimitiveLine', {
      PrimitiveId: 'line-1',
      Net: 'GND',
      Layer: 1,
      StartX: 0,
      StartY: 0,
      EndX: 100,
      EndY: 0,
      LineWidth: 10,
      PrimitiveLock: false,
    });
    this.put('PCB_PrimitiveLine', {
      PrimitiveId: 'line-2',
      Net: '',
      Layer: 3,
      StartX: 5,
      StartY: 5,
      EndX: 6,
      EndY: 6,
      LineWidth: 6,
      PrimitiveLock: false,
    });
    this.put('PCB_PrimitiveLine', {
      PrimitiveId: 'line-3',
      Net: '',
      Layer: 3,
      StartX: 7,
      StartY: 7,
      EndX: 8,
      EndY: 8,
      LineWidth: 6,
      PrimitiveLock: false,
    });
    this.put('PCB_PrimitiveRegion', {
      PrimitiveId: 'region-1',
      Layer: 1,
      ComplexPolygon: { __class: 'IPCB_Polygon', polygon: ['R', 0, 0, 10, 10, 0, 0] },
      RuleType: [5],
      RegionName: 'keepout',
      LineWidth: 10,
      PrimitiveLock: false,
    });
    this.put('PCB_PrimitiveComponent', {
      PrimitiveId: 'comp-1',
      Designator: 'R1',
      AddIntoBom: true,
      Manufacturer: null,
      X: 100,
      Y: 100,
      PrimitiveLock: false,
    });
  }

  put(cls: string, state: Json): void {
    this.store.get(cls)!.set(state.PrimitiveId as string, { ...state });
  }

  state(cls: string, id: string): Json | undefined {
    return this.store.get(cls)?.get(id);
  }

  private snapshot(): Map<string, Map<string, Json>> {
    return new Map(
      [...this.store.entries()].map(([cls, items]) => [
        cls,
        new Map([...items.entries()].map(([id, s]) => [id, structuredClone(s)])),
      ]),
    );
  }

  private raiseFault(path: string): Fault | undefined {
    const fault = this.faults.get(path);
    if (fault === 'timeout') throw coded('Bridge request timed out', 'BRIDGE_TIMEOUT');
    if (fault === 'unavailable')
      throw coded('No EasyEDA API implementation found', 'METHOD_NOT_FOUND');
    if (fault === 'not_connected') throw coded('Bridge not connected', 'BRIDGE_NOT_CONNECTED');
    if (fault === 'throw') throw coded('native exploded', 'NATIVE_ERROR');
    if (fault === 'guard') throw coded('focused PCB changed', 'TARGET_DOCUMENT_MISMATCH');
    return fault;
  }

  private group(path: string, args: unknown[]): unknown {
    if (!this.groupSupported)
      throw coded('No EasyEDA API implementation found', 'METHOD_NOT_FOUND');
    if (path.endsWith('beginCommandGroup')) {
      const id = `g${this.nextGroup++}`;
      this.openGroup = { id, snapshot: this.snapshot() };
      return { groupId: id };
    }
    if (path.endsWith('commitCommandGroup')) {
      if (this.openGroup?.id !== args[0]) return false;
      this.openGroup = undefined;
      return true;
    }
    if (path.endsWith('rollbackCommandGroup')) {
      if (this.openGroup?.id !== args[0]) return false;
      this.store = this.openGroup.snapshot;
      this.openGroup = undefined;
      return true;
    }
    return true;
  }

  private get(cls: string, arg: unknown): unknown {
    const items = this.store.get(cls) ?? new Map();
    if (Array.isArray(arg)) {
      return arg.filter((id) => items.has(id)).map((id) => ({ state: { ...items.get(id) } }));
    }
    const state = items.get(arg as string);
    return state ? { __class: cls, state: { ...state } } : null;
  }

  private modify(cls: string, args: unknown[], fault: Fault | undefined): unknown {
    const state = this.state(cls, args[0] as string);
    if (!state) return null;
    if (fault === 'noop') return { state: { ...state } };
    if (fault === 'undefined') return null;
    for (const [key, value] of Object.entries(args[1] as Json)) {
      state[capitalize(key)] = storedValue(value);
    }
    if (fault === 'distort') this.distort(state);
    return { state: { ...state } };
  }

  private create(cls: string, args: unknown[], fault: Fault | undefined): unknown {
    this.onCreate?.();
    if (this.createReturnsExisting !== undefined) {
      return { state: { ...this.state(cls, this.createReturnsExisting) } };
    }
    if (fault === 'noop') return null;
    const id = `${cls === 'PCB_PrimitivePad' ? 'pad' : 'fill'}-${this.nextId++}`;
    const state: Json =
      cls === 'PCB_PrimitivePad'
        ? {
            PrimitiveId: id,
            Layer: args[0],
            PadNumber: args[1],
            X: args[2],
            Y: args[3],
            Rotation: args[4],
            Pad: args[5],
            Net: args[6],
            Hole: args[7],
            Metallization: args[11],
          }
        : {
            PrimitiveId: id,
            Layer: args[0],
            ComplexPolygon: storedValue(args[1]),
            Net: args[2],
            FillMode: args[3],
            LineWidth: args[4] ?? 10,
          };
    if (fault === 'distort') this.distort(state);
    this.put(cls, state);
    return fault === 'undefined' ? null : { state: { ...state } };
  }

  private remove(cls: string, args: unknown[], fault: Fault | undefined): unknown {
    if (fault === 'false') return false;
    for (const id of args[0] as string[]) this.store.get(cls)?.delete(id);
    if (this.emptyInventoryAfterDelete) this.store.set(cls, new Map([['x', {}]]));
    return true;
  }

  private ids(cls: string): unknown {
    if (this.emptyInventoryAfterDelete && this.store.get(cls)?.has('x')) return [];
    return [...(this.store.get(cls) ?? new Map()).keys()];
  }

  private drc(method: string, args: unknown[], fault: Fault | undefined): unknown {
    if (method === 'getAllPadPairGroups') {
      if (this.padPairGroups === 'unavailable') {
        throw coded('No EasyEDA API implementation found', 'METHOD_NOT_FOUND');
      }
      return structuredClone(this.padPairGroups);
    }
    if (fault === 'false') return false;
    const groups = this.padPairGroups === 'unavailable' ? [] : this.padPairGroups;
    const [name, second] = args as [string, unknown];
    if (method === 'createPadPairGroup')
      groups.push({ name, padPairs: second as Array<[string, string]> });
    if (method === 'deletePadPairGroup')
      groups.splice(
        groups.findIndex((g) => g.name === name),
        1,
      );
    if (method === 'modifyPadPairGroupName')
      groups.find((g) => g.name === name)!.name = second as string;
    if (method === 'addPadPairToPadPairGroup') {
      groups.find((g) => g.name === name)!.padPairs.push(...(second as Array<[string, string]>));
    }
    return true;
  }

  private net(method: string, args: unknown[], fault: Fault | undefined): unknown {
    if (method === 'getNetlist') return this.netlist;
    if (method === 'getAllNetsName') return [...this.nets];
    if (fault === 'false') return false;
    this.netlist = args[1] as string;
    this.nets = [
      ...new Set([...(args[1] as string).matchAll(/^(\w+):/gm)].map((m) => m[1] as string)),
    ];
    return true;
  }

  private dispatch(path: string, args: unknown[]): unknown {
    const fault = this.raiseFault(path);
    const [cls, method] = path.split('.') as [string, string];
    if (path === 'DMT_SelectControl.getCurrentDocumentInfo') return this.focused;
    if (cls === 'PCB_Document') return this.group(path, args);
    if (cls === 'PCB_Drc') return this.drc(method, args, fault);
    if (cls === 'PCB_Net') return this.net(method, args, fault);
    if (method === 'get') return this.get(cls, args[0]);
    if (method === 'getAllPrimitiveId') return this.ids(cls);
    if (method === 'modify') return this.modify(cls, args, fault);
    if (method === 'create') return this.create(cls, args, fault);
    if (method === 'delete') return this.remove(cls, args, fault);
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
      (p) => !/\.(get|getAll\w*|getNetlist|getCurrentDocumentInfo)$/.test(p),
    );
  }
}

export function contextFor(pcb: FakePcb, config: Json = {}): ToolContext {
  const call = vi.fn(async (method: string, params?: unknown, opts?: { timeoutMs?: number }) => {
    if (method !== 'api.call') throw new Error(`unexpected bridge method ${method}`);
    return pcb.apiCall((params ?? {}) as Json, opts);
  });
  return {
    profile: 'full',
    bridge: { connected: true, call: call as unknown as ToolContext['bridge']['call'] },
    config: { bridgeTimeoutMs: 1000, artifactDir: '.easyeda-mcp-pro/artifacts', ...config },
    vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
  } as unknown as ToolContext;
}
