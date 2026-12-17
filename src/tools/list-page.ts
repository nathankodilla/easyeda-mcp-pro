import { z } from 'zod';

/**
 * Server-side paging for read tools whose bridge call returns the complete list. `total` stays
 * the size of the complete list; `nextOffset` is the offset of the next page, null on the last.
 */
export function pageInputShape(defaultLimit: number, maxLimit: number) {
  return {
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(maxLimit)
      .default(defaultLimit)
      .describe(`Items per page (1-${maxLimit}, default ${defaultLimit}).`),
    offset: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('Index of the first item; pass the previous nextOffset to continue.'),
  };
}

export const pageOutputShape = {
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  nextOffset: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('Offset of the next page; null when this page ends the list.'),
};

export interface Page<T> {
  page: T[];
  offset: number;
  limit: number;
  nextOffset: number | null;
}

export function slicePage<T>(items: readonly T[], offset: number, limit: number): Page<T> {
  const page = items.slice(offset, offset + limit);
  const end = offset + page.length;
  return { page, offset, limit, nextOffset: end < items.length ? end : null };
}

/** Paging input of a handler, re-parsed so direct (unvalidated) handler calls also get a page. */
export function pageParams(
  params: unknown,
  defaultLimit: number,
  maxLimit: number,
): { limit: number; offset: number } {
  return z.object(pageInputShape(defaultLimit, maxLimit)).parse(params ?? {});
}
