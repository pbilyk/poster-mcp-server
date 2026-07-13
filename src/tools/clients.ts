import { z } from 'zod';
import { positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

export const clientsTools = [
  defineTool({
    name: 'poster_clients_get_clients',
    title: 'List customers',
    description:
      'Lists customers (loyalty program members), with pagination, filtering, and sorting.',
    kind: 'read',
    posterMethod: 'clients.getClients',
    httpMethod: 'GET',
    inputSchema: {
      num: z.coerce
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('Page size. Omit to return all customers.'),
      offset: z.coerce.number().int().min(0).optional().describe('Number of customers to skip.'),
      group_id: positiveInt.optional().describe('Filter by customer group ID.'),
      phone: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe('Filter by phone number (international format).'),
      order_by: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Property to sort by. Defaults to client_id.'),
      sort: z.enum(['asc', 'desc']).optional(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: {
        num: input.num,
        offset: input.offset,
        group_id: input.group_id,
        phone: input.phone,
        order_by: input.order_by,
        sort: input.sort,
      },
    }),
  }),

  defineTool({
    name: 'poster_clients_get_client',
    title: 'Get a customer',
    description: 'Retrieves the full profile of a single customer by ID.',
    kind: 'read',
    posterMethod: 'clients.getClient',
    httpMethod: 'GET',
    inputSchema: {
      id: positiveInt.describe('Customer ID.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({ query: { id: input.id } }),
  }),

  defineTool({
    name: 'poster_clients_get_groups',
    title: 'List customer groups',
    description: 'Lists customer (loyalty) groups.',
    kind: 'read',
    posterMethod: 'clients.getGroups',
    httpMethod: 'GET',
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_clients_create_client',
    title: 'Create a customer',
    description:
      'Creates a new customer/loyalty member. Requires POSTER_ALLOW_WRITE=true. Phone numbers must be unique.',
    kind: 'write',
    posterMethod: 'clients.createClient',
    httpMethod: 'POST',
    inputSchema: {
      client_name: z.string().min(1).max(255),
      client_groups_id_client: positiveInt.optional(),
      phone: z.string().min(1).max(32).optional(),
      email: z.string().email().max(255).optional(),
      birthday: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      comment: z.string().max(2000).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_update_client',
    title: 'Update a customer',
    description: 'Updates an existing customer. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.updateClient',
    httpMethod: 'POST',
    inputSchema: {
      client_id: positiveInt,
      client_name: z.string().min(1).max(255).optional(),
      phone: z.string().min(1).max(32).optional(),
      email: z.string().email().max(255).optional(),
      comment: z.string().max(2000).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    buildRequest: (input) => {
      const { client_id, ...rest } = input;
      return { query: { client_id }, body: rest };
    },
  }),

  defineTool({
    name: 'poster_clients_change_client_bonus',
    title: "Adjust a customer's bonus points",
    description:
      'Adds or subtracts loyalty points from a customer balance. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.changeClientBonus',
    httpMethod: 'POST',
    inputSchema: {
      clientId: positiveInt,
      points: z.coerce.number().int().describe('Positive to add points, negative to subtract.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({ query: { clientId: input.clientId, points: input.points } }),
  }),

  defineTool({
    name: 'poster_clients_remove_client',
    title: 'Remove a customer',
    description:
      'Permanently removes a customer. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'clients.removeClient',
    httpMethod: 'DELETE',
    inputSchema: {
      id: positiveInt,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    buildRequest: (input) => ({ query: { id: input.id } }),
  }),
];
