import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream A: pour
/** Copper pour creation and pour rebuild tools (bridge pcb.addPour / pcb.rebuildPours), PCB image placement (pcb.addImage). */
export function registerPcbPourTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
