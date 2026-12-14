import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream C: pcb_edit
/** PCB primitive modify/delete, pad/fill creation, pad-pair groups and netlist import tools. */
export function registerPcbEditTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
