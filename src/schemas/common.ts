import { z } from 'zod';

export const positiveInt = z.coerce.number().int().positive();

export const dateYmd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date in YYYY-MM-DD format');

export const dateYmdCompact = z.string().regex(/^\d{8}$/, 'Expected date in YYYYMMDD format');

export const dateYmdHis = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'Expected date in "YYYY-MM-DD HH:MM:SS" format');

/** Poster caps per_page at 1000 for paginated list endpoints. */
export const perPage = z.coerce.number().int().min(1).max(1000).optional();
export const page = z.coerce.number().int().min(1).optional();

const MAX_ID_LIST = 100;

/** A bounded list of positive integer IDs, serialized as a comma-separated string for Poster. */
export const idList = z
  .array(positiveInt)
  .min(1)
  .max(MAX_ID_LIST, `At most ${MAX_ID_LIST} IDs per request`);

export function toCsv(ids: readonly number[]): string {
  return ids.join(',');
}
