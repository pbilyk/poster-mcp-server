import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

const supplyIngredient = z.object({
  id: positiveInt.describe('Ingredient or product ID.'),
  type: z.coerce.number().int().min(1).max(5),
  num: z.coerce.number().positive().describe('Quantity supplied.'),
  sum: z.coerce.number().nonnegative().describe('Total cost for this line.'),
});

const writeOffIngredient = z.object({
  id: positiveInt.describe('Ingredient or product ID.'),
  type: z.coerce.number().int().min(1).max(5),
  weight: z.coerce.number().positive().describe('Quantity written off.'),
  sum: z.coerce.number().nonnegative().describe('Total cost for this line.'),
});

export const storageTools = [
  defineTool({
    name: 'poster_storage_get_leftovers',
    title: 'Get inventory leftovers',
    description:
      'Retrieves current stock levels for ingredients, products, and semi-finished goods across storages.',
    kind: 'read',
    posterMethod: 'storage.getStorageLeftovers',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional(),
      type: z.coerce.number().int().min(1).max(5).optional(),
      category_id: positiveInt.optional(),
      zero_leftovers: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: {
        storage_id: input.storage_id,
        type: input.type,
        category_id: input.category_id,
        zero_leftovers: input.zero_leftovers,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_inventory_ingredients',
    title: 'Get an inventory check',
    description: 'Retrieves an ingredient inventory check by storage ID or inventory check ID.',
    kind: 'read',
    posterMethod: 'storage.getInventoryIngredients',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional(),
      inventory_id: positiveInt.optional(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { storage_id: input.storage_id, inventory_id: input.inventory_id },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_supply',
    title: 'Record a stock supply',
    description:
      'Records a supply delivery (adds stock) from a supplier. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createSupply',
    httpMethod: 'POST',
    inputSchema: {
      supplier_id: positiveInt,
      storage_id: positiveInt,
      date: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      ingredients: supplyIngredient.array().min(1).max(200),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        supply: {
          supplier_id: input.supplier_id,
          storage_id: input.storage_id,
          date: input.date,
        },
        ingredient: input.ingredients,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_write_off',
    title: 'Record a stock write-off',
    description:
      'Writes off stock as waste/loss. Irreversible in Poster. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.createWriteOff',
    httpMethod: 'POST',
    inputSchema: {
      storage_id: positiveInt,
      date: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      ingredients: writeOffIngredient.array().min(1).max(200),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        write_off: { storage_id: input.storage_id, date: input.date },
        ingredient: input.ingredients,
      },
    }),
  }),
];
