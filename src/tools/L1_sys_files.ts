import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream B: sys_files
/** Project/library import, library conversion, source-file export and design compare tools (bridge sys.*). */
export function registerSysFileTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
