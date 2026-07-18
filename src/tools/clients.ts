import { z } from 'zod';
import { dateYmd, positiveInt } from '../schemas/common.js';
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
      birthday: dateYmd.optional(),
      comment: z.string().max(2000).optional(),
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
    idempotent: true,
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
    buildRequest: (input) => ({ query: { clientId: input.clientId, points: input.points } }),
  }),

  defineTool({
    name: 'poster_clients_create_group',
    title: 'Create a customer group',
    description:
      'Creates a customer (loyalty) group. loyalty_type 1 accrues points on paid orders at ' +
      'client_groups_discount percent; loyalty_type 2 applies client_groups_discount percent as a ' +
      'discount. Requires POSTER_ALLOW_WRITE=true. Returns the new group ID.',
    kind: 'write',
    posterMethod: 'clients.createGroup',
    httpMethod: 'POST',
    inputSchema: {
      client_groups_name: z.string().min(1).max(255).describe('Customer group name.'),
      loyalty_type: z
        .union([z.literal(1), z.literal(2)])
        .describe('Group type: 1 = points-based, 2 = discount-based.'),
      client_groups_discount: z.coerce
        .number()
        .nonnegative()
        .describe('Percentage: points accrual rate (type 1) or discount (type 2).'),
      birthday_bonus: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe(
          'Points accrued on the customer birthday, in minor currency units. Points-based groups only.',
        ),
      use_ewallet: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Whether the group uses e-Wallets: 0 = no, 1 = yes.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_update_group',
    title: 'Update a customer group',
    description:
      'Updates a customer (loyalty) group. Only the fields given are changed. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.updateGroup',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      client_groups_id: positiveInt.describe('Customer group ID to update.'),
      client_groups_name: z.string().min(1).max(255).optional().describe('New group name.'),
      loyalty_type: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .describe('Group type: 1 = points-based, 2 = discount-based.'),
      client_groups_discount: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe('Percentage: points accrual rate (type 1) or discount (type 2).'),
      birthday_bonus: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe(
          'Points accrued on the customer birthday, in minor currency units. Points-based groups only.',
        ),
      use_ewallet: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Whether the group uses e-Wallets: 0 = no, 1 = yes.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_remove_group',
    title: 'Remove a customer group',
    description:
      'Permanently removes a customer group -- Poster documents removed group data as ' +
      'unrecoverable. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'clients.removeGroup',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      group_id: positiveInt.describe('Customer group ID to remove.'),
    },
    buildRequest: (input) => ({ body: input }),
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
    idempotent: true,
    buildRequest: (input) => ({ query: { id: input.id } }),
  }),
];
