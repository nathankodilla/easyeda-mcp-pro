import { type ToolRegistry } from './registry.js';

/** PCB layer, net-class, differential-pair, equal-length and routing setup tools. */
export function registerPcbSetupTools(_registry: Pick<ToolRegistry, 'register'>): void {
  // Tools are added by the owning implementation stream.
}
