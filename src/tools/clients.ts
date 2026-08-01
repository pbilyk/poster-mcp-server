import { z } from 'zod';
import { dateYmd, dateYmdHis, positiveInt } from '../schemas/common.js';
import { numericEnumSchema } from '../schemas/posterEnums.js';
import { defineTool } from './types.js';

/** Poster's loyalty system type, shared by the loyalty-rule tools. */
const loyaltyType = numericEnumSchema([1, 2], '1 = points (bonus), 2 = discount.');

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

  defineTool({
    name: 'poster_clients_get_group',
    title: 'Get a customer group',
    description:
      'Retrieves one customer (loyalty) group by ID: client_groups_name, loyalty_type ' +
      '(1 = points-based, 2 = discount-based), client_groups_discount percentage, birthday_bonus ' +
      '(in minor currency units), use_ewallet, count_groups_clients, and a `delete` flag ' +
      '(1 = removed). Use poster_clients_get_groups to find the group ID.',
    kind: 'read',
    posterMethod: 'clients.getGroup',
    httpMethod: 'GET',
    inputSchema: {
      group_id: positiveInt.describe('Customer group ID.'),
    },
    buildRequest: (input) => ({ query: { group_id: input.group_id } }),
  }),

  defineTool({
    name: 'poster_clients_get_prizes',
    title: 'List promotion prizes issued',
    description:
      'Lists the bonus products issued to customers by promotions (the payout side of the ' +
      'accumulations poster_clients_get_accumulations reports): prize_product_id, transaction_id, ' +
      'promotion_id, client_id, status (0 = not received, 1 = received, 2 = deleted), quantity, ' +
      'accrual/issuance dates, and the issuance `conditions` of the promotion. Poster names this ' +
      'method clients.getClientsPrizes.',
    kind: 'read',
    posterMethod: 'clients.getClientsPrizes',
    httpMethod: 'GET',
    inputSchema: {
      prize_id: positiveInt
        .optional()
        .describe('Deferred prize ID to filter by. Omit to return all issued prizes.'),
    },
    buildRequest: (input) => ({ query: { prize_id: input.prize_id } }),
  }),

  defineTool({
    name: 'poster_clients_update_accumulation',
    title: 'Edit a promotion accumulation',
    description:
      "Edits one customer's accumulation progress toward a promotion (Poster method name: " +
      'addClientsAccumulations, despite being an edit). Read the record first with ' +
      "poster_clients_get_accumulations and pass its fields back: Poster's docs mark none of them " +
      'optional and its own example sends the whole object, so omitting a field is not ' +
      'live-verified to leave it alone. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.addClientsAccumulations',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      accumulation_product_id: positiveInt.describe('Accumulation ID being edited.'),
      tr_product_id: positiveInt
        .optional()
        .describe('Unique ID of the product across all transactions.'),
      promotion_id: positiveInt.optional().describe('Promotion ID.'),
      client_id: positiveInt.optional().describe('Customer ID.'),
      product_id: positiveInt.optional().describe('Product ID.'),
      modification_id: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Modification ID, or 0 if the product has no modifications.'),
      status: numericEnumSchema([1, 2, 3], '1 = active, 2 = closed, 3 = deleted.').optional(),
      num: z.coerce.number().nonnegative().optional().describe('Quantity of the product issued.'),
      product_sum: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe(
          'Cost of one purchased product. Poster does not document the unit here; other client ' +
            'sums in this API are minor currency units -- not live-verified.',
        ),
      prize_product_id: positiveInt.optional().describe('Bonus product ID.'),
      date_add: dateYmdHis.optional().describe('Accumulation start, "YYYY-MM-DD HH:MM:SS".'),
      date_close: dateYmdHis.optional().describe('Accumulation end, "YYYY-MM-DD HH:MM:SS".'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_clients_remove_promotion',
    title: 'Remove a promotion',
    description:
      'Permanently removes a loyalty promotion -- Poster documents removed promotion data as ' +
      'unrecoverable. Customer accumulations already banked against it are not restored by ' +
      're-creating it. Use poster_clients_get_promotions to find the ID. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'clients.removePromotion',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      promotion_id: positiveInt.describe('Promotion ID to remove.'),
    },
    buildRequest: (input) => ({ body: { promotion_id: input.promotion_id } }),
  }),

  defineTool({
    name: 'poster_clients_get_loyalty_rules',
    title: 'List loyalty rules',
    description:
      'Lists the rules that move a customer into a loyalty group once their lifetime purchase ' +
      'total reaches a threshold: rule_id, loyalty_type, value (threshold in minor currency ' +
      'units), and group_id. The `value` is compared against the total poster_clients_change_payed_sum ' +
      "adjusts. Note: Poster's parameter table and PHP example name the filter `loyalty_type` " +
      'while its cURL example on the same page writes `loyalty_rule_type`; this tool sends ' +
      '`loyalty_type`.',
    kind: 'read',
    posterMethod: 'clients.getLoyaltyRules',
    httpMethod: 'GET',
    inputSchema: {
      loyalty_type: loyaltyType.optional().describe('Filter by loyalty type. Omit for all rules.'),
    },
    buildRequest: (input) => ({ query: { loyalty_type: input.loyalty_type } }),
  }),

  defineTool({
    name: 'poster_clients_create_loyalty_rules',
    title: 'Create loyalty rules',
    description:
      'Creates one or more loyalty rules in a single call. Each rule promotes a customer into ' +
      'client group group_id once their lifetime purchase total reaches `value`, given in minor ' +
      'currency units (e.g. 1000 = 10.00). Group IDs come from poster_clients_get_groups. Returns ' +
      'the array of new rule IDs. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.createLoyaltyRules',
    httpMethod: 'POST',
    inputSchema: {
      rules: z
        .object({
          loyalty_type: loyaltyType,
          value: z.coerce
            .number()
            .nonnegative()
            .describe('Purchase-total threshold, in minor currency units.'),
          group_id: positiveInt.describe('Customer group the rule promotes into.'),
        })
        .array()
        .min(1)
        .max(100)
        .describe('Loyalty rules to create.'),
    },
    buildRequest: (input) => ({ body: { rules: input.rules } }),
  }),

  defineTool({
    name: 'poster_clients_update_loyalty_rules',
    title: 'Update loyalty rules',
    description:
      'Updates one or more existing loyalty rules by rule_id. `value` is the purchase-total ' +
      'threshold in minor currency units and group_id the customer group the rule promotes into. ' +
      'Read current rules with poster_clients_get_loyalty_rules first -- Poster does not document ' +
      'whether an omitted field is left alone. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.updateLoyaltyRules',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      rules: z
        .object({
          rule_id: positiveInt.describe('Loyalty rule ID from poster_clients_get_loyalty_rules.'),
          value: z.coerce
            .number()
            .nonnegative()
            .optional()
            .describe('Purchase-total threshold, in minor currency units.'),
          group_id: positiveInt.optional().describe('Customer group the rule promotes into.'),
        })
        .array()
        .min(1)
        .max(100)
        .describe('Loyalty rules to update.'),
    },
    buildRequest: (input) => ({ body: { rules: input.rules } }),
  }),

  defineTool({
    name: 'poster_clients_remove_loyalty_rules',
    title: 'Remove loyalty rules',
    description:
      'Removes one or more loyalty rules by ID. Customers already promoted by a removed rule stay ' +
      'in their group; only future promotions stop. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'clients.removeLoyaltyRules',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      rule_ids: positiveInt
        .array()
        .min(1)
        .max(100)
        .describe('Loyalty rule IDs from poster_clients_get_loyalty_rules.'),
    },
    buildRequest: (input) => ({ body: { rule_ids: input.rule_ids } }),
  }),

  defineTool({
    name: 'poster_clients_get_feedbacks_stats',
    title: 'Get customer feedback stats',
    description:
      'Retrieves account-wide customer feedback statistics: `count`, how many feedbacks have been ' +
      'left in total, and `averageRating`, their mean score (Poster rates 1-5). That is the whole ' +
      'response -- there is no date range, no per-location or per-order breakdown, and no way to ' +
      'filter, so this is a single all-time figure for the account and cannot answer "how did we ' +
      'rate last month". Poster serves it at GET /api/feedbacks/stats, one of the newer REST ' +
      'paths, and returns the two fields at the TOP level rather than inside the usual `response` ' +
      'wrapper. The individual feedbacks behind these numbers are not exposed by this server: the ' +
      'endpoint that lists them also sends feedback requests to real customers, which is a side ' +
      'effect a read tool must not carry.',
    kind: 'read',
    posterMethod: 'clients.getFeedbacksStats',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({ path: 'feedbacks/stats' }),
  }),

  defineTool({
    name: 'poster_clients_set_1c_id',
    title: 'Set customers 1C IDs',
    description:
      'Attaches external 1C-system identifiers to existing Poster customers, in bulk. Only the ' +
      'id_1c field is touched -- no other customer property changes. Returns success: 1. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'clients.set1cClientId',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      id: z
        .object({
          client_id: positiveInt.describe('Poster customer ID.'),
          id_1c: z.string().min(1).max(255).describe('Customer ID in the 1C system.'),
        })
        .array()
        .min(1)
        .max(100)
        .describe('Customer-to-1C ID pairs.'),
    },
    buildRequest: (input) => ({ body: { id: input.id } }),
  }),
];
