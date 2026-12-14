import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream C: command_group
/** Native PCB command group tool (begin/commit/rollback/undo/redo/status). */
export function registerPcbCommandGroupTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
