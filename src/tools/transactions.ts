import { z } from 'zod';
import { dateYmd, dateYmdCompact, page, perPage, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

const dishModification = z.object({
  m: positiveInt.describe('Dish modification ID.'),
  a: positiveInt.describe('Dish modification count.'),
});

// Sorted by "m" so the string stays stable across add -> change count -> remove, which pass
// `modification` to identify an existing line item. Poster mandates this order only for
// createIncomingOrder's promotion involved_products[]; it says nothing either way here.
function modificationQuery(
  mods: z.infer<typeof dishModification>[] | undefined,
): string | undefined {
  return mods && mods.length > 0 ? JSON.stringify([...mods].sort((a, b) => a.m - b.m)) : undefined;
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
    // Poster's own query param names for this endpoint are camelCase (dateFrom/dateTo), unlike
    // dash.getProductsSales' snake_case date_from/date_to just above -- that inconsistency is
    // Poster's API, not ours, so it's translated here rather than exposed to the tool caller.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_categories_sales',
    title: 'Get category sales totals',
    description:
      'Retrieves per-category sales totals (count, revenue, profit) aggregated over a date range ' +
      '-- the one-level-up counterpart of poster_dash_get_products_sales. revenue/profit are in ' +
      'minor currency units. Categories with zero sales in the range are absent from the response.',
    kind: 'read',
    posterMethod: 'dash.getCategoriesSales',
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
    // Poster wants camelCase dateFrom/dateTo here; snake_case is kept caller-facing for
    // consistency with every other tool.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to, spot_id: input.spot_id },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_analytics',
    title: 'Get sales analytics (flexible report)',
    description:
      "Poster's most flexible report: time-series or grouped sales analytics over a date range. " +
      'Pick a metric with `select` (revenue, profit, average_receipt, transactions, visitors, ' +
      'average_time), a grouping dimension with `type` (waiters, workshop, category, products, ' +
      'spots, clients), and a time bucket with `interpolate` (day, week, month). Pass `id` to ' +
      'drill into one entity of the chosen type. Amounts are in minor currency units. With no ' +
      'parameters, returns overall account analytics for the last thirty days.',
    kind: 'read',
    posterMethod: 'dash.getAnalytics',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to thirty days ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      select: z
        .enum(['revenue', 'profit', 'average_receipt', 'transactions', 'visitors', 'average_time'])
        .optional()
        .describe('Metric to sample.'),
      type: z
        .enum(['waiters', 'workshop', 'category', 'products', 'spots', 'clients'])
        .optional()
        .describe('Dimension to group by.'),
      interpolate: z
        .enum(['day', 'week', 'month'])
        .optional()
        .describe('Time bucket for the data series.'),
      id: positiveInt
        .optional()
        .describe('Drill into a single entity of the chosen `type` (e.g. one category ID).'),
    },
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        select: input.select,
        type: input.type,
        interpolate: input.interpolate,
        id: input.id,
      },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_transaction',
    title: 'Get one order (with audit history)',
    description:
      'Retrieves a single order in full detail: status, per-method payment breakdown, profit, ' +
      'table/waiter/customer, plus -- via the include flags -- its line items, its full audit ' +
      'history (open/additem/print/close events with timestamps), and delivery details. Richer ' +
      'than poster_transactions_get_transactions, which lists orders in bulk. Amounts are in ' +
      'minor currency units.',
    kind: 'read',
    posterMethod: 'dash.getTransaction',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
      include_history: z
        .boolean()
        .optional()
        .describe('Include the order audit history (open/additem/print/close events).'),
      include_products: z.boolean().optional().describe('Include the order line items.'),
      include_delivery: z.boolean().optional().describe('Include delivery details.'),
    },
    buildRequest: (input) => ({
      query: {
        transaction_id: input.transaction_id,
        include_history: input.include_history,
        include_products: input.include_products,
        include_delivery: input.include_delivery,
      },
    }),
  }),

  defineTool({
    name: 'poster_transactions_get_order_write_offs',
    title: 'List order-triggered stock write-offs',
    description:
      'Lists stock written off by closed orders, grouped per order (transaction_id + write_offs[]) ' +
      '-- what selling each dish actually consumed. Complements poster_storage_get_write_offs, ' +
      'which lists storage-level write-offs not tied to orders. Both dates are required, in ' +
      "YYYY-MM-DD format (unlike the storage tool's YYYYMMDD -- Poster's API, not ours). " +
      "cost/cost_netto are in major currency units per Poster's docs.",
    kind: 'read',
    posterMethod: 'transactions.getTransactionsWriteOffs',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmd.describe('Start date, YYYY-MM-DD, inclusive.'),
      date_to: dateYmd.describe('End date, YYYY-MM-DD, inclusive.'),
      per_page: perPage,
      page,
    },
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
    name: 'poster_transactions_get_dish_composition',
    title: 'Get the as-sold composition of an ordered dish',
    description:
      'Retrieves the recipe of one dish as it was sold on one specific order -- the ingredient ' +
      'list (ingredient_id, type 1=ingredient / 2=prepack, weight) captured at sale time, which ' +
      'can differ from the current tech card if the recipe has changed since.',
    kind: 'read',
    posterMethod: 'transactions.getTransactionDishComposition',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
      product_id: positiveInt.describe('Dish (product) ID on that order.'),
      modificator_id: positiveInt.optional().describe('Dish modifier ID, if one was applied.'),
    },
    buildRequest: (input) => ({
      query: {
        transaction_id: input.transaction_id,
        product_id: input.product_id,
        modificator_id: input.modificator_id,
      },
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
    idempotent: true,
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
    idempotent: true,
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
    idempotent: true,
    buildRequest: (input) => ({ body: input }),
  }),
];
