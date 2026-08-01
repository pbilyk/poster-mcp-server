import { z } from 'zod';

export const positiveInt = z.coerce.number().int().positive();

export const dateYmd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date in YYYY-MM-DD format');

export const dateYmdCompact = z.string().regex(/^\d{8}$/, 'Expected date in YYYYMMDD format');

export const dateYmdHis = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'Expected date in "YYYY-MM-DD HH:MM:SS" format');

/**
 * ISO-8601 timestamp with an explicit zone, e.g. "2024-09-16T11:36Z" -- the format Poster's newer
 * REST endpoints take, unlike the space-separated `dateYmdHis` its `namespace.verb` methods want.
 * The zone is required rather than optional: these endpoints move stock and are rejected outside
 * the open inventory period, so leaving Poster to guess an offset is not worth the convenience.
 */
export const dateIso8601 = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/,
    'Expected an ISO-8601 timestamp with a zone, e.g. "2024-09-16T11:36Z"',
  );

/** Poster caps per_page at 1000 for paginated list endpoints. */
export const perPage = z.coerce.number().int().min(1).max(1000).optional();
export const page = z.coerce.number().int().min(1).optional();

/** A binary flag Poster represents as the literal integer 0 or 1, not a boolean. */
export const zeroOrOne = z.union([z.literal(0), z.literal(1)]);

/** A record key that must be a spot ID (see poster_access_get_spots), e.g. `price[spot_id]`. */
export const spotIdKey = z.string().regex(/^\d+$/, 'Expected a spot ID as the key');
