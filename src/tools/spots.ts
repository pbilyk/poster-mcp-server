import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

export const spotsTools = [
  defineTool({
    name: 'poster_spots_get_table_halls',
    title: 'List floor sections (halls)',
    description:
      'Lists floor sections (halls) across locations -- hall_id/hall_name per spot_id. Use with ' +
      'poster_spots_get_tables to resolve the table_id that poster_transactions_create_transaction ' +
      'requires. Entries with delete="1" are soft-deleted in Poster.',
    kind: 'read',
    posterMethod: 'spots.getSpotTablesHalls',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_spots_get_tables',
    title: 'List tables',
    description:
      'Lists tables (table_id, number, name, hall, position) -- the source for the table_id that ' +
      'poster_transactions_create_transaction requires. Soft-deleted tables are excluded unless ' +
      'include_deleted=true.',
    kind: 'read',
    posterMethod: 'spots.getTableHallTables',
    httpMethod: 'GET',
    inputSchema: {
      spot_id: positiveInt.optional().describe('Only return tables at this location.'),
      hall_id: positiveInt.optional().describe('Only return tables in this floor section.'),
      include_deleted: z
        .boolean()
        .optional()
        .describe('Include soft-deleted tables. Defaults to false.'),
    },
    // Poster's own flag is inverted (without_deleted); exposed here as include_deleted so the
    // caller-facing default (exclude deleted) doesn't require knowing Poster's 0/1 convention.
    buildRequest: (input) => ({
      query: {
        spot_id: input.spot_id,
        hall_id: input.hall_id,
        without_deleted: input.include_deleted ? 0 : 1,
      },
    }),
  }),
];
