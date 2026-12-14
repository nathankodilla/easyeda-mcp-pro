import { type EnvConfig } from '../config/env.js';
import { type ToolRegistry } from './registry.js';

// Stream E: document_manage
/** Project document rename/copy/delete/reorder tools. */
export function registerDocumentManageTools(
  _registry: Pick<ToolRegistry, 'register'>,
  _config?: EnvConfig,
): void {
  // Tools are added by the owning implementation stream.
}
