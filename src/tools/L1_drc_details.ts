import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream D: drc_details
/** Detailed DRC result tools. */
export function registerDrcDetailsTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
