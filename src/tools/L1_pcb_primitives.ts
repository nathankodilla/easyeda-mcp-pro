import { type ToolRegistry } from './registry.js';

/** PCB primitive creation tools (arc, dimension, component placement). */
export function registerPcbPrimitiveTools(_registry: Pick<ToolRegistry, 'register'>): void {
  // Tools are added by the owning implementation stream.
}
