import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream F: schematic_connectors
/** Schematic off-page connector, short-circuit flag and port tools. */
export function registerSchematicConnectorTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
