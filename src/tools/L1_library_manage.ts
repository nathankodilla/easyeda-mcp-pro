import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream E: library_manage
/** Library search, item management and source get/update tools. */
export function registerLibraryManageTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
