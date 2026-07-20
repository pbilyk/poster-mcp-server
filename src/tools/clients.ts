import { z } from 'zod';
import { dateYmd, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

/** One customer in a clients.createClients bulk payload. */
const bulkClient = z.object({
  client_name: z.string().min(1).max(255).describe('Customer full name.'),
  client_groups_id_client: positiveInt.describe('Customer group ID.'),
  client_sex: z
    .union([z.literal(0), z.literal(1), z.literal(2)])
    .optional()
    .describe('0 = not specified, 1 = male, 2 = female.'),
  card_number: z.string().max(64).optional().describe('Customer card number.'),
  discount_per: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Personal discount/points percentage.'),
  phone: z.string().min(1).max(32).optional().describe('Unique phone number.'),
  email: z.string().email().max(255).optional(),
  birthday: dateYmd.optional(),
  city: z.string().max(255).optional(),
  country: z.string().max(255).optional(),
  address: z.string().max(500).optional(),
  comment: z.string().max(2000).optional(),
  bonus: z.coerce.number().int().min(0).optional().describe('Starting points balance.'),
  total_payed_sum: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Total purchase sum so far, in minor currency units.'),
  skip_phone_validation: z.boolean().optional().describe('Bypass phone validation.'),
});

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
    name: 'poster_clients_create_clients',
    title: 'Bulk-create customers',
    description:
      'Creates multiple customers in one call (the array itself is the request body). Unlike the ' +
      'single-customer tool, Poster requires a customer group ID on every entry here. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the array of new customer IDs.',
    kind: 'write',
    posterMethod: 'clients.createClients',
    httpMethod: 'POST',
    inputSchema: {
      clients: bulkClient.array().min(1).max(100).describe('Customers to create.'),
    },
    buildRequest: (input) => ({ body: input.clients }),
  }),

  defineTool({
    name: 'poster_clients_remove_clients',
    title: 'Bulk-remove customers',
    description:
      'Permanently removes multiple customers by ID in one call. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'clients.removeClients',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      ids: positiveInt.array().min(1).max(100).describe('Customer IDs to remove.'),
    },
    buildRequest: (input) => ({ body: { ids: input.ids } }),
  }),

  defineTool({
    name: 'poster_clients_add_ewallet_payment',
    title: "Top up a customer's e-Wallet",
    description:
      "Adds funds to a customer's e-Wallet, linked to an order. The amount unit (minor vs major " +
      "currency units) is not stated in Poster's docs and is not yet live-verified -- test with a " +
      'small amount first. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.addEWalletPayment',
    httpMethod: 'POST',
    inputSchema: {
      client_id: positiveInt.describe('Customer ID.'),
      transaction_id: positiveInt.describe('Associated order ID.'),
      amount: z.coerce.number().positive().describe('Sum to add to the e-Wallet.'),
      type: z
        .union([z.literal(1), z.literal(2)])
        .describe('Top-up method: 1 = cash, 2 = ID card / e-Wallet transaction.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_withdraw_ewallet',
    title: "Withdraw from a customer's e-Wallet",
    description:
      "Withdraws funds from a customer's e-Wallet (Poster method name: addEWalletTransaction, " +
      'despite being a withdrawal). Amount unit not live-verified -- test small first. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.addEWalletTransaction',
    httpMethod: 'POST',
    inputSchema: {
      client_id: positiveInt.describe('Customer ID.'),
      amount: z.coerce.number().positive().describe('Sum to withdraw from the e-Wallet.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_change_payed_sum',
    title: "Adjust a customer's total purchase sum",
    description:
      "Accrues (positive count) or writes off (negative count) from a customer's lifetime total " +
      'purchase sum -- the figure loyalty group thresholds are based on. Returns the new total. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.changeClientPayedSum',
    httpMethod: 'POST',
    inputSchema: {
      client_id: positiveInt.describe('Customer ID.'),
      count: z.coerce.number().describe('Amount to accrue (positive) or write off (negative).'),
      block_webhook: z
        .boolean()
        .optional()
        .describe('Suppress the customer-updated webhook for this change.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_get_promotions',
    title: 'List promotions',
    description:
      'Lists loyalty promotions with their full rule set (conditions, active weekdays/periods, ' +
      'eligible client groups, bonus products, discount values).',
    kind: 'read',
    posterMethod: 'clients.getPromotions',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_clients_get_promotion',
    title: 'Get a promotion',
    description: 'Retrieves one loyalty promotion by ID, with its full rule set.',
    kind: 'read',
    posterMethod: 'clients.getPromotion',
    httpMethod: 'GET',
    inputSchema: {
      promotion_id: positiveInt.describe('Promotion ID.'),
    },
    buildRequest: (input) => ({ query: { promotion_id: input.promotion_id } }),
  }),

  defineTool({
    name: 'poster_clients_get_accumulations',
    title: "List customers' promotion accumulations",
    description:
      'Lists per-customer accumulation progress toward promotions (e.g. "buy N, get one free" ' +
      'counters): promotion, customer, product, status (1 = active, 2 = closed, 3 = deleted). ' +
      'Paginated; Poster defaults to 10 records.',
    kind: 'read',
    posterMethod: 'clients.getClientsAccumulations',
    httpMethod: 'GET',
    inputSchema: {
      num: positiveInt.optional().describe('Records per page. Poster defaults to 10.'),
      offset: z.coerce.number().int().min(0).optional().describe('Records to skip.'),
    },
    buildRequest: (input) => ({ query: { num: input.num, offset: input.offset } }),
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
