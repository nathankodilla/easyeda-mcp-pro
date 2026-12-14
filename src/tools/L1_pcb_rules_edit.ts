import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream D: rules_edit
/** PCB design-rule edit tools. */
export function registerPcbRulesEditTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
