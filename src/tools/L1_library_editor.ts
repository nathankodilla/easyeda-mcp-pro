import { type ToolRegistry } from './registry.js';

/** Footprint/symbol editor tools (easyeda_library_*), bridge library.editorState/editorApply. */
export function registerLibraryEditorTools(_registry: Pick<ToolRegistry, 'register'>): void {
  // Tools are added by the owning implementation stream.
}
