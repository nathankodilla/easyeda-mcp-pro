import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream F: layers
/** PCB layer management and stackup edit tools. */
export function registerPcbLayerTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
