import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream F: jobs
/** PCB auto-route/auto-layout job and schematic auto-arrange tools. */
export function registerPcbJobsTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
