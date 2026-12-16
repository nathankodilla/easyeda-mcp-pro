/**
 * Test double of the extension's focused-document guard (document-target-guard.ts):
 * a request carrying expectedSchematicPageUuid is refused unless that page (and the
 * expected project, when given) is focused, and a plain-object reply gains the
 * verified targetDocument evidence.
 */
export interface FocusedSchematicPage {
  projectId: string;
  pageId: string;
  name?: string;
}

type BridgeCall = (method: string, params?: any, opts?: any) => Promise<any>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function withSchematicPageGuard(
  call: BridgeCall,
  focus: () => FocusedSchematicPage,
): BridgeCall {
  // Forward exactly the caller's arguments, so call assertions on the inner mock still hold.
  const forward = (method: string, params: any, opts: any) =>
    opts === undefined ? call(method, params) : call(method, params, opts);
  return async (method, params, opts) => {
    const expectedPage = isPlainRecord(params) ? params.expectedSchematicPageUuid : undefined;
    if (expectedPage === undefined) return forward(method, params, opts);
    const current = focus();
    const expectedProject = params.expectedProjectUuid;
    if (
      expectedPage !== current.pageId ||
      (expectedProject !== undefined && expectedProject !== current.projectId)
    ) {
      throw Object.assign(new Error(`Refusing ${method}: expected ${String(expectedPage)}`), {
        code: 'TARGET_DOCUMENT_MISMATCH',
      });
    }
    const result = await forward(method, params, opts);
    return isPlainRecord(result)
      ? {
          ...result,
          targetDocument: {
            uuid: current.pageId,
            name: current.name ?? 'Sheet',
            documentType: 'schematic',
            ...(expectedProject !== undefined ? { projectUuid: current.projectId } : {}),
          },
        }
      : result;
  };
}
