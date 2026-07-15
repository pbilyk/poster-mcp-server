import { z } from 'zod';
import { dateYmd, dateYmdCompact, page, perPage, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

const dishModification = z.object({
  m: positiveInt.describe('Dish modification ID.'),
  a: positiveInt.describe('Dish modification count.'),
});

function modificationQuery(
  mods: z.infer<typeof dishModification>[] | undefined,
): string | undefined {
  return mods && mods.length > 0 ? JSON.stringify(mods) : undefined;
}

export const transactionsTools = [
  defineTool({
    name: 'poster_transactions_get_transactions',
    title: 'List orders',
    description:
      'Lists closed orders (with line items) in a date range, paginated. Dates are in YYYY-MM-DD format.',
    kind: 'read',
    posterMethod: 'transactions.getTransactions',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmd.optional(),
      date_to: dateYmd.optional(),
      per_page: perPage,
      page,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: {
        date_from: input.date_from,
        date_to: input.date_to,
        per_page: input.per_page,
        page: input.page,
      },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_transactions_products',
    title: 'Get order line items',
    description: 'Retrieves the product line items for one or more order (transaction) IDs.',
    kind: 'read',
    posterMethod: 'dash.getTransactionsProducts',
    httpMethod: 'GET',
    inputSchema: {
      transactions_id: positiveInt
        .array()
        .min(1)
        .max(100)
        .describe('Order (transaction) IDs to fetch line items for.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { transactions_id: input.transactions_id.join(',') },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_products_sales',
    title: 'Get product sales totals',
    description:
      'Retrieves per-product sales totals (count sold, revenue, profit) aggregated over a date ' +
      'range, in one call regardless of order volume. Products with zero sales in the range are ' +
      'simply absent from the response -- cross-reference against poster_menu_get_products to find ' +
      'which menu items did not sell at all in a given period (e.g. "not sold in the last 90 days" ' +
      'means present in the product list but missing from this report for that range).',
    kind: 'read',
    posterMethod: 'dash.getProductsSales',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      spot_id: positiveInt.optional().describe('Limit the report to a single location.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { date_from: input.date_from, date_to: input.date_to, spot_id: input.spot_id },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_employee_sales',
    title: 'Get employee (waiter/cashier) sales totals',
    description:
      'Retrieves per-employee sales totals (revenue, profit, closed order count, average check, ' +
      'average service time, hours worked) over a date range -- the "sales by cashier/waiter" ' +
      'report. Employees with no closed orders in the range are simply absent from the response.',
    kind: 'read',
    posterMethod: 'dash.getWaitersSales',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    // Poster's own query param names for this endpoint are camelCase (dateFrom/dateTo), unlike
    // dash.getProductsSales' snake_case date_from/date_to just above -- that inconsistency is
    // Poster's API, not ours, so it's translated here rather than exposed to the tool caller.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to },
    }),
  }),

  defineTool({
    name: 'poster_transactions_create_transaction',
    title: 'Open a new order (check)',
    description:
      'Opens a new order/check at a table. Requires POSTER_ALLOW_WRITE=true. Returns the transaction_id used by every other order tool.',
    kind: 'write',
    posterMethod: 'transactions.createTransaction',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      table_id: positiveInt.describe('Table ID.'),
      user_id: positiveInt.describe('Employee ID.'),
      guests_count: positiveInt.describe('Number of guests at the table.'),
      service_mode: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .optional()
        .describe('Order type: 1 = dine-in, 2 = takeout, 3 = delivery. Defaults to dine-in.'),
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
    name: 'poster_transactions_add_product',
    title: 'Add a product to an order',
    description: 'Adds a product or dish to an open order. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.addTransactionProduct',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe(
        'Order ID, from poster_transactions_create_transaction.',
      ),
      product_id: positiveInt.describe('Product or dish ID.'),
      modificator_id: positiveInt.optional().describe('Product modifier ID.'),
      modification: dishModification
        .array()
        .max(50)
        .optional()
        .describe('Dish modifications, e.g. [{"m": 19, "a": 1}].'),
      price: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe('Override cost for this line item. Omit to use the product default.'),
      guest_number: positiveInt.optional().describe('Guest number, to split items across guests.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        spot_id: input.spot_id,
        spot_tablet_id: input.spot_tablet_id,
        transaction_id: input.transaction_id,
        product_id: input.product_id,
        modificator_id: input.modificator_id,
        modification: modificationQuery(input.modification),
        price: input.price,
        guest_number: input.guest_number,
      },
    }),
  }),

  defineTool({
    name: 'poster_transactions_change_product_count',
    title: 'Change a product quantity on an order',
    description:
      'Updates the quantity of a product already on an open order. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.changeTransactionProductCount',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      product_id: positiveInt.describe('Product or dish ID.'),
      modification: dishModification.array().max(50).optional().describe('Dish modifications.'),
      count: z.coerce.number().min(0).describe('New quantity. 0 removes the line item.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        spot_id: input.spot_id,
        spot_tablet_id: input.spot_tablet_id,
        transaction_id: input.transaction_id,
        product_id: input.product_id,
        modification: modificationQuery(input.modification),
        count: input.count,
      },
    }),
  }),

  defineTool({
    name: 'poster_transactions_remove_product',
    title: 'Remove a product from an order',
    description:
      'Removes a product or dish from an open order. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'transactions.removeTransactionProduct',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      product_id: positiveInt.describe('Product or dish ID.'),
      modificator_id: positiveInt.optional().describe('Product modifier ID.'),
      modification: dishModification.array().max(50).optional().describe('Dish modifications.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        spot_id: input.spot_id,
        spot_tablet_id: input.spot_tablet_id,
        transaction_id: input.transaction_id,
        product_id: input.product_id,
        modificator_id: input.modificator_id,
        modification: modificationQuery(input.modification),
      },
    }),
  }),

  defineTool({
    name: 'poster_transactions_close_transaction',
    title: 'Close and pay out an order',
    description:
      'Closes an order with payment (or, with a reason code, without payment) and optionally prints a fiscal receipt. ' +
      'This finalizes the check -- it cannot be undone through this API. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'transactions.closeTransaction',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      payed_cash: z.coerce.number().nonnegative().optional().describe('Amount paid in cash.'),
      payed_card: z.coerce.number().nonnegative().optional().describe('Amount paid by card.'),
      payed_cert: z.coerce.number().nonnegative().optional().describe('Amount paid by gift card.'),
      tip_included: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .describe('Service charge included: 1 = included, 2 = not included.'),
      tip_sum: z.coerce.number().nonnegative().optional().describe('Service charge amount.'),
      reason: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .optional()
        .describe(
          'Required to close without payment (total payments must be zero): 1 = customer left, 2 = on the house, 3 = waiter error.',
        ),
      print_fiscal: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('Print a fiscal receipt: 0 = no, 1 = yes. Defaults to 0.'),
      payment_method_id: positiveInt.optional().describe('Custom payment method ID.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_transactions_remove_transaction',
    title: 'Delete an order',
    description:
      'Permanently deletes an order. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'transactions.removeTransaction',
    httpMethod: 'POST',
    inputSchema: {
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      user_id: positiveInt.optional().describe('Employee ID.'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    buildRequest: (input) => ({ body: input }),
  }),
];
