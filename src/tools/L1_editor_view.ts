import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream D: editor_view
/** Selection read/select/cross-probe and PCB view-state tools. */
export function registerEditorViewTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
