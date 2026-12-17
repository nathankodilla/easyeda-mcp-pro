import { z } from 'zod';
import { type ToolDefinition } from './types.js';

/**
 * Registry-level, opt-in list projection for large read results.
 *
 * A read tool declares which output key holds its list (`listProjection: { listKey }`). The
 * registry then advertises two optional input controls, `fields` and `format`, validates the
 * complete tool result strictly against the tool's own outputSchema, and only afterwards
 * projects the items of that one list. Every other output field (total, truncated,
 * not_available, nextOffset, units, outcome and verification fields) is returned unchanged.
 */
export interface ListProjection {
  /** Output key whose value is the array of item objects to project. */
  listKey: string;
}

// Interface merging requires the original type parameter names, which this member does not use.
declare module './types.js' {
  interface ToolDefinition<
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    TInput extends z.ZodType = z.ZodType,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    TOutput extends z.ZodType = z.ZodType,
  > {
    /**
     * Opt-in list projection: the output key holding this read tool's list. The registry adds
     * the optional `fields`/`format` input controls and projects only that list's items,
     * after strict output validation.
     */
    listProjection?: ListProjection;
  }
}

export const LIST_PROJECTION_CONTROL_KEYS = ['fields', 'format'] as const;

const MAX_PROJECTED_FIELDS = 64;

export const LIST_PROJECTION_CONTROL_SHAPE = {
  fields: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(MAX_PROJECTED_FIELDS)
    .optional()
    .describe('Return only these list-item fields. Totals, paging and status fields are kept.'),
  format: z
    .enum(['objects', 'rows'])
    .optional()
    .describe('rows: the list becomes {columns, rows}; null marks an absent value.'),
};

const listProjectionControlsSchema = z.object(LIST_PROJECTION_CONTROL_SHAPE);

export interface ListProjectionRequest {
  fields?: string[];
  format: 'objects' | 'rows';
}

export interface ListProjectionError {
  message: string;
  details: Record<string, unknown>;
}

const rowsSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listItemSchema(tool: ToolDefinition): z.ZodObject | undefined {
  const listKey = tool.listProjection?.listKey;
  const output = tool.outputSchema;
  if (listKey === undefined || !(output instanceof z.ZodObject)) return undefined;
  const list = output.shape[listKey];
  if (!(list instanceof z.ZodArray)) return undefined;
  const item = list.element;
  return item instanceof z.ZodObject ? item : undefined;
}

/** Item field names a client may request, in item-schema order. */
export function listItemFields(tool: ToolDefinition): string[] {
  return Object.keys(listItemSchema(tool)?.shape ?? {});
}

export function isListProjectable(tool: ToolDefinition): boolean {
  return tool.listProjection !== undefined;
}

/**
 * Fail registration of a misdeclared projection: only read-only tools, the list key must hold
 * an array of objects, and the tool must not already use the control names for its own input.
 */
export function assertListProjectionDeclaration(tool: ToolDefinition): void {
  if (!tool.listProjection) return;
  if (tool.confirmWrite || (tool.sideEffect ?? 'read-only') !== 'read-only') {
    throw new Error(
      `Tool "${tool.name}" cannot use listProjection: only read-only tools may be projected.`,
    );
  }
  if (!listItemSchema(tool)) {
    throw new Error(
      `Tool "${tool.name}" declares listProjection "${tool.listProjection.listKey}", which is not an array of objects in its outputSchema.`,
    );
  }
  const input = tool.inputSchema;
  const taken = LIST_PROJECTION_CONTROL_KEYS.filter(
    (key) => input instanceof z.ZodObject && key in input.shape,
  );
  if (!(input instanceof z.ZodObject) || taken.length > 0) {
    throw new Error(
      `Tool "${tool.name}" cannot use listProjection: its inputSchema must be an object without ${LIST_PROJECTION_CONTROL_KEYS.join('/')}.`,
    );
  }
}

/** Domain input without the registry-only projection controls. */
export function omitListProjectionControls(tool: ToolDefinition, input: unknown): unknown {
  if (!isListProjectable(tool) || !isRecord(input)) return input;
  if (!LIST_PROJECTION_CONTROL_KEYS.some((key) => key in input)) return input;
  const { fields: _fields, format: _format, ...domainInput } = input;
  return domainInput;
}

function unknownFieldsError(
  tool: ToolDefinition,
  unknown: string[],
  valid: string[],
): ListProjectionError {
  return {
    message: `Unknown field(s) for "${tool.name}": ${unknown.join(', ')}. Valid fields: ${valid.join(', ')}.`,
    details: { toolName: tool.name, unknownFields: unknown, validFields: valid },
  };
}

/**
 * The projection a call requested: undefined when none, or an error for malformed controls and
 * unknown field names (the tool is not run).
 */
export function parseListProjection(
  tool: ToolDefinition,
  raw: Record<string, unknown>,
): ListProjectionRequest | ListProjectionError | undefined {
  if (!isListProjectable(tool) || (raw.fields === undefined && raw.format === undefined)) {
    return undefined;
  }
  const parsed = listProjectionControlsSchema.safeParse({ fields: raw.fields, format: raw.format });
  if (!parsed.success) {
    return {
      message: `Invalid fields/format for "${tool.name}": ${parsed.error.message}`,
      details: { toolName: tool.name, issues: parsed.error.issues },
    };
  }
  const valid = listItemFields(tool);
  const fields = parsed.data.fields ? [...new Set(parsed.data.fields)] : undefined;
  const unknown = (fields ?? []).filter((field) => !valid.includes(field));
  if (unknown.length > 0) return unknownFieldsError(tool, unknown, valid);
  return { ...(fields ? { fields } : {}), format: parsed.data.format ?? 'objects' };
}

export function isListProjectionError(
  value: ListProjectionRequest | ListProjectionError | undefined,
): value is ListProjectionError {
  return value !== undefined && 'message' in value;
}

function pickFields(item: unknown, fields: string[]): unknown {
  if (!isRecord(item)) return item;
  const picked: Record<string, unknown> = {};
  for (const field of fields) if (item[field] !== undefined) picked[field] = item[field];
  return picked;
}

function toRows(items: unknown[], columns: string[]) {
  return {
    columns,
    rows: items.map((item) =>
      columns.map((column) => (isRecord(item) ? (item[column] ?? null) : null)),
    ),
  };
}

/**
 * Project the declared list of an already strictly validated result. Only the list value is
 * replaced; every other key is returned as is.
 */
export function projectListResult(
  tool: ToolDefinition,
  data: unknown,
  request: ListProjectionRequest | undefined,
): unknown {
  const listKey = tool.listProjection?.listKey;
  if (request === undefined || listKey === undefined || !isRecord(data)) return data;
  const items = data[listKey];
  if (!Array.isArray(items)) return data;
  if (request.format === 'rows') {
    return { ...data, [listKey]: toRows(items, request.fields ?? listItemFields(tool)) };
  }
  const fields = request.fields;
  return fields ? { ...data, [listKey]: items.map((item) => pickFields(item, fields)) } : data;
}

/**
 * Advertised output schema of a projectable tool: its list accepts full items, projected
 * (partial) items or the rows form, so strict MCP clients accept every projected result. The
 * registry still validates the unprojected result against the tool's own strict outputSchema.
 */
export function withListProjectionOutput(tool: ToolDefinition, schema: z.ZodType): z.ZodType {
  const listKey = tool.listProjection?.listKey;
  const item = listItemSchema(tool);
  if (listKey === undefined || !item || !(schema instanceof z.ZodObject)) return schema;
  return schema.safeExtend({
    [listKey]: z.union([z.array(item.partial()), rowsSchema]),
  });
}
