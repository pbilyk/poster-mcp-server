import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

export const menuTools = [
  defineTool({
    name: 'poster_menu_get_categories',
    title: 'List menu categories',
    description:
      'Lists all product categories in the Poster menu, including nesting and fiscal status.',
    kind: 'read',
    posterMethod: 'menu.getCategories',
    httpMethod: 'GET',
    inputSchema: {
      fiscal: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Filter by fiscal status: 0 = non-fiscal, 1 = fiscal. Omit for all categories.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({ query: { fiscal: input.fiscal } }),
  }),

  defineTool({
    name: 'poster_menu_get_products',
    title: 'List menu products and dishes',
    description:
      'Lists products and dishes from the Poster menu, with prices, categories, and modifications. Optionally filter by category.',
    kind: 'read',
    posterMethod: 'menu.getProducts',
    httpMethod: 'GET',
    inputSchema: {
      category_id: positiveInt.optional().describe('Only return products in this category.'),
      type: z
        .enum(['products', 'dishes'])
        .optional()
        .describe('Restrict results to plain products or manufactured dishes.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { category_id: input.category_id, type: input.type },
    }),
  }),
];
