import { z } from 'zod';
import {
  dateYmd,
  dateYmdCompact,
  dateYmdHis,
  page,
  perPage,
  positiveInt,
} from '../schemas/common.js';
import { numericEnumSchema } from '../schemas/posterEnums.js';
import { toMajorUnits } from './supplySettlement.js';
import { defineTool } from './types.js';

/**
 * Rewrites the named money fields of each row from minor units (kopecks) to major units, so a
 * caller reading "441600" does not report 441 600 грн for 4 416 грн. Only for endpoints whose
 * minor units are live-verified; everything else in the row passes through untouched.
 */
function moneyToMajor(fields: readonly string[]) {
  return (result: unknown): unknown =>
    Array.isArray(result)
      ? result.map((row: Record<string, unknown>) => ({
          ...row,
          ...Object.fromEntries(
            fields
              .filter((field) => field in row)
              .map((field) => [field, toMajorUnits(row[field]) ?? row[field]]),
          ),
        }))
      : result;
}

export const dishModification = z.object({
  m: positiveInt.describe('Dish modification ID.'),
  a: positiveInt.describe('Dish modification count.'),
});

// Sorted by "m" so the string stays stable across add -> change count -> remove, which pass
// `modification` to identify an existing line item. Poster mandates this order only for
// createIncomingOrder's promotion involved_products[]; it says nothing either way here.
export function modificationQuery(
  mods: z.infer<typeof dishModification>[] | undefined,
): string | undefined {
  return mods && mods.length > 0 ? JSON.stringify([...mods].sort((a, b) => a.m - b.m)) : undefined;
}

/**
 * transactions.createOrder is Poster's newer REST endpoint (POST /api/orders) and takes a nested
 * camelCase JSON body, unlike the flat snake_case bodies of every `namespace.verb` transaction
 * method. Parameters stay snake_case caller-facing and are translated in buildRequest.
 */
const orderClientAddress = z.object({
  street: z.string().max(255).optional().describe('Street and building number.'),
  additional_info: z.string().max(255).optional().describe('Entrance, floor, apartment.'),
  comment: z.string().max(1000).optional().describe('Note about finding the address.'),
  lat: z.string().max(32).optional().describe('Latitude, as a string.'),
  lng: z.string().max(32).optional().describe('Longitude, as a string.'),
});

const orderClient = z
  .object({
    client_id: positiveInt
      .optional()
      .describe('Existing customer ID (poster_clients_get_clients). Omit to identify by phone.'),
    first_name: z.string().max(255).optional().describe('Customer given name.'),
    last_name: z.string().max(255).optional().describe('Customer family name.'),
    phone: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Contact number. Required if client_id is absent.'),
    email: z.string().email().max(255).optional().describe('Customer email.'),
    address: orderClientAddress.optional().describe('Delivery address.'),
  })
  .refine((client) => client.client_id !== undefined || client.phone !== undefined, {
    message: 'Provide client_id or phone -- Poster needs one of them to identify the customer.',
  });

/**
 * Note the shape: a real array of {id, count}, unlike poster_transactions_add_product, which wants
 * the same information as a JSON STRING of {m, a} pairs. Same concept, two encodings, one Poster.
 */
const orderModification = z.object({
  id: positiveInt.describe('Dish modification ID.'),
  count: z.coerce.number().positive().describe('Dish modification quantity.'),
});

const orderProduct = z.object({
  product_id: positiveInt.describe('Product or dish ID (poster_menu_get_products).'),
  count: z.coerce.number().positive().describe('Quantity. Fractional for weighed items.'),
  price: z.coerce
    .number()
    .nonnegative()
    .optional()
    .describe('Unit price override, in MAJOR currency units. Omit to use the menu price.'),
  comment: z.string().max(1000).optional().describe('Note for this line, e.g. "Without onion".'),
  modificator_id: positiveInt.optional().describe('Product modifier ID.'),
  modification: orderModification
    .array()
    .max(50)
    .optional()
    .describe('Dish modifications, as objects -- not the JSON string the older order tools take.'),
});

/** transactions.changeFiscalStatus line: which items the fiscal receipt actually printed. */
const fiscalProduct = z.object({
  product_id: positiveInt.describe('Product or dish ID.'),
  count: z.coerce.number().positive().describe('Count printed or returned. May be fractional.'),
  modification_id: positiveInt.optional().describe('Modifier ID, if one was applied.'),
  promotion_id: positiveInt.optional().describe('Promotion ID, if the line came from a promotion.'),
});

/** Poster's delivery order status, shared by transactions.updateTransaction and its docs. */
const processingStatus = numericEnumSchema([40, 50], '40 = in route, 50 = delivered.');

const orderDelivery = z.object({
  courier_id: positiveInt.optional().describe('Courier (employee) ID.'),
  processing_status: processingStatus.optional(),
  delivery_price: z.coerce
    .number()
    .nonnegative()
    .optional()
    .describe('Delivery charge, in major currency units.'),
  time: dateYmdHis
    .optional()
    .describe('Requested delivery time, "YYYY-MM-DD HH:MM:SS" -- not ISO-8601 here.'),
  payment_method_id: positiveInt
    .optional()
    .describe('Payment method ID (poster_settings_get_payment_methods).'),
});

const orderPayment = z.object({
  sum: z.coerce.number().nonnegative().describe('Amount paid, in major currency units.'),
});

/**
 * A record of a card payment an external acquirer has ALREADY taken, written onto the order for
 * reconciliation. `pan` is the masked number the acquirer returns; a full card number must never
 * be sent here.
 */
const orderAcquirerPayment = z.object({
  amount: z.coerce.number().nonnegative().describe('Amount charged, in major currency units.'),
  bank_acquirer: z.string().max(255).describe('Acquiring bank name.'),
  payment_system_name: z.string().max(255).describe('Payment system, e.g. "liqpay".'),
  pan: z
    .string()
    .max(32)
    .describe(
      'MASKED card number as the acquirer returned it, e.g. "544535*51". Never a full PAN.',
    ),
  auth_code: z.string().max(64).describe('Authorization code.'),
  rrn: z.string().max(64).describe('Retrieval reference number from the payment system.'),
  terminal_id: z.string().max(64).describe('Payment terminal ID.'),
  company_code: z.string().max(64).optional().describe('Tax/company identifier.'),
  payment_system_method: z
    .string()
    .max(64)
    .optional()
    .describe('Method type, e.g. "cardTransfer".'),
});

export const transactionsTools = [
  defineTool({
    name: 'poster_transactions_get_transactions',
    title: 'List receipts (closed checks/orders)',
    description:
      'Lists receipts -- closed checks rung up at the till -- with line items in a date range, ' +
      'paginated; the source for "how many checks today". Dates are in YYYY-MM-DD format.',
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
    title: 'Get order line items in bulk (many orders)',
    description:
      'Retrieves the product line items for MANY orders at once (up to 100 transaction IDs per ' +
      'call) -- the batch tool, for reconciling a day of sales. Use ' +
      'poster_dash_get_transaction_products (singular) instead for ONE order: it is a different ' +
      'Poster method and returns a richer per-line record (tax, promotion, cost, profit, ' +
      'category). Amounts are in minor currency units.',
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
    name: 'poster_dash_get_transaction_products',
    title: 'Get line items for one order (detailed)',
    description:
      'Retrieves the line items of a SINGLE order in full detail: name, count, modifier, station, ' +
      'barcode/SKU, tax (tax_id, tax_value, tax_type 1=VAT / 2=turnover tax, tax_fiscal), ' +
      'promotion_id, discount, per-line cost, profit and category. For MANY orders at once use ' +
      'poster_dash_get_transactions_products (plural), a different Poster method that trades this ' +
      'detail for batching. Amounts are in minor currency units. Order IDs come from ' +
      'poster_transactions_get_transactions.',
    kind: 'read',
    posterMethod: 'dash.getTransactionProducts',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
    },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),

  defineTool({
    name: 'poster_dash_get_transaction_history',
    title: 'Get the audit history of one order',
    description:
      'Retrieves the full audit trail of a single order: every event with a millisecond timestamp ' +
      '-- open, additem, changeitemcount, deleteitem, comment, setclient, settable, ' +
      'changeservicemode, changeorderstatus, addpromotion/removepromotion, sendtokitchen, ' +
      'splitorder, toggle_tip, paybyterminal, print, close, delete. The meaning of value/value2/' +
      'value3 depends on type_history (e.g. on `close`, value2 is the order total in minor ' +
      'currency units and value_text carries the payment breakdown as JSON). Use this to answer ' +
      '"who changed what, when" on one check; poster_dash_get_transaction returns the same ' +
      'history alongside the order itself when include_history is set.',
    kind: 'read',
    posterMethod: 'dash.getTransactionHistory',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
    },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),

  defineTool({
    name: 'poster_dash_get_transaction_write_offs',
    title: 'Get stock write-offs for one order',
    description:
      'Retrieves the stock consumed by a SINGLE order: one row per ingredient with storage_id, ' +
      'ingredient_id/product_id/prepack_id, weight, unit (kg/p/l), cost and cost_netto. Scoped to ' +
      'one check, unlike poster_transactions_get_order_write_offs, which sweeps a date range. ' +
      'cost/cost_netto are in major currency units. Order IDs come from ' +
      'poster_transactions_get_transactions.',
    kind: 'read',
    // Poster's docs title this method getTransactionWriteOffs but every request example -- and the
    // "HTTP GET request" line itself -- spells the endpoint getTransactionWriteoffs. The endpoint
    // spelling is the one that has to go on the wire.
    posterMethod: 'dash.getTransactionWriteoffs',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
    },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),

  defineTool({
    name: 'poster_dash_get_clients_sales',
    title: 'Get customer sales totals',
    description:
      'Retrieves per-customer sales totals (sum, revenue, profit, profit_netto, order count, ' +
      'average check) over a date range -- the "sales by customer" report, for ranking regulars ' +
      'or spotting churn. Amounts are in minor currency units except middle_invoice, which Poster ' +
      'returns in major units. Customers with no orders in the range are absent from the response. ' +
      'Resolve client_id to a name with poster_clients_get_client.',
    kind: 'read',
    posterMethod: 'dash.getClientsSales',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
    },
    // Poster wants camelCase dateFrom/dateTo here, like getWaitersSales and unlike
    // getPaymentsReport just below; snake_case stays caller-facing for consistency.
    buildRequest: (input) => ({ query: { dateFrom: input.date_from, dateTo: input.date_to } }),
  }),

  defineTool({
    name: 'poster_dash_get_payments_report',
    title: 'Get payments report by day or month',
    description:
      'Retrieves takings broken down by payment method (cash, card, gift card in/out, points, ' +
      'incust, third party) per day, plus a `total` for the whole range. Poster switches the ' +
      'buckets from days to months automatically when the range exceeds 65 days, and the `date` ' +
      'field then reads YYYY-MM instead of YYYY-MM-DD. Amounts are in minor currency units. Use ' +
      'this for "how much came in by cash vs card"; poster_finance_get_transactions covers ' +
      'cash-flow entries instead.',
    kind: 'read',
    posterMethod: 'dash.getPaymentsReport',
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
    // One of the few dash endpoints that really does take snake_case dates -- see getClientsSales
    // directly above for the camelCase variant.
    buildRequest: (input) => ({
      query: { date_from: input.date_from, date_to: input.date_to, spot_id: input.spot_id },
    }),
  }),

  defineTool({
    name: 'poster_dash_get_spots_sales',
    title: 'Get location sales totals (revenue, average check)',
    description:
      'Retrieves headline sales totals for a date range -- revenue, profit, profit_netto, order ' +
      'count and average check -- for one location or, with spot_id omitted, the whole account. ' +
      'The single-number summary above poster_dash_get_products_sales and ' +
      'poster_dash_get_categories_sales. Unlike those two, every amount here (revenue, profit, ' +
      'middle_invoice) is already in MAJOR currency units (hryvnia) -- live-verified, despite ' +
      "Poster's docs. Location IDs come from " +
      'poster_access_get_spots.',
    kind: 'read',
    posterMethod: 'dash.getSpotsSales',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      spot_id: positiveInt
        .optional()
        .describe('Limit the report to a single location. Omit for all locations.'),
    },
    // camelCase dates again, with a snake_case spot_id in the same query string -- Poster's API.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to, spot_id: input.spot_id },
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
      'means present in the product list but missing from this report for that range). Money fields ' +
      '(payed_sum, product_sum, product_profit, product_profit_netto, discount, bonus_sum, cert_sum, ' +
      'tax_sum, vat_sum) are converted here from the minor units Poster sends to MAJOR units ' +
      '(hryvnia, e.g. 4416 for 441600).',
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
    transformResponse: moneyToMajor([
      'payed_sum',
      'product_sum',
      'product_profit',
      'product_profit_netto',
      'discount',
      'bonus_sum',
      'cert_sum',
      'tax_sum',
      'vat_sum',
    ]),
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
      '-- the one-level-up counterpart of poster_dash_get_products_sales. revenue/profit/' +
      'profit_netto are converted here from the minor units Poster sends to MAJOR units (hryvnia). ' +
      'Categories with zero sales in the range are absent from the response.',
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
    transformResponse: moneyToMajor(['revenue', 'profit', 'profit_netto']),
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
    name: 'poster_transactions_create_order',
    title: 'Place a complete order (creates AND closes it)',
    description:
      'Places a whole order in ONE call and closes it: customer, line items, delivery details and ' +
      'payment all go up together, and Poster records a real, closed check -- takings are booked, ' +
      'stock is written off, and loyalty accrues immediately. There is no separate close step to ' +
      'reconsider at, and no undo through this API. This is NOT the same tool as ' +
      'poster_transactions_create_transaction, which only OPENS an empty check at a table and ' +
      'leaves it open for poster_transactions_add_product and then ' +
      'poster_transactions_close_transaction; use that sequence when driving a POS session step by ' +
      'step, and this one when the entire order is already known, which is typically an order ' +
      'arriving from outside (delivery, web shop, aggregator). Poster serves it at POST /api/orders ' +
      'with a nested camelCase body. Set auto_accept=false to have the order land needing ' +
      'confirmation on the POS instead of being accepted outright (Poster defaults it to true). ' +
      'The customer is identified by client_id OR phone -- with a phone Poster matches or creates ' +
      'the customer itself. EVERY amount here (product price, delivery_price, payments[].sum, ' +
      'acquirer_payments[].amount) is in MAJOR currency units, e.g. 33.11 -- unlike the minor ' +
      'units the dash reporting tools return. `modification` on a line is a real array of ' +
      '{id, count} objects, NOT the JSON string of {m, a} pairs poster_transactions_add_product ' +
      'takes. acquirer_payments records card payments an external acquirer has ALREADY taken (pan ' +
      'must be the masked number, never a full card number); payments carries the plain total. ' +
      'Returns the created order: id, status, payType, sum, spotId, tableId, waiterId, ' +
      'guestsCount, serviceMode, client, products with resolved prices, and delivery. Requires ' +
      'POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    // Irreversible by CONTRIBUTING's rule: it books money and consumes stock with no close step of
    // its own to gate, exactly like poster_transactions_close_transaction.
    kind: 'delete',
    posterMethod: 'transactions.createOrder',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID (poster_access_get_spots).'),
      table_id: positiveInt.optional().describe('Table ID (poster_spots_get_tables).'),
      waiter_id: positiveInt.optional().describe('Waiter (employee) ID.'),
      guests_count: positiveInt.optional().describe('Number of guests.'),
      service_mode: numericEnumSchema(
        [1, 2, 3],
        '1 = dine-in, 2 = takeout, 3 = delivery.',
      ).optional(),
      auto_accept: z
        .boolean()
        .optional()
        .describe(
          'false leaves the order awaiting confirmation on the POS. Poster defaults to true.',
        ),
      comment: z.string().max(1000).optional().describe('Comment for the whole order.'),
      client: orderClient.describe('The customer, identified by client_id or phone.'),
      products: orderProduct.array().min(1).max(200).describe('The order line items.'),
      delivery: orderDelivery.optional().describe('Delivery details, for service_mode 3.'),
      payments: orderPayment.array().max(20).optional().describe('Payments recorded on the order.'),
      acquirer_payments: orderAcquirerPayment
        .array()
        .max(20)
        .optional()
        .describe('Card payments an external acquirer already took, for reconciliation.'),
    },
    buildRequest: (input) => ({
      path: 'orders',
      body: {
        spotId: input.spot_id,
        tableId: input.table_id,
        waiterId: input.waiter_id,
        guestsCount: input.guests_count,
        serviceMode: input.service_mode,
        autoAccept: input.auto_accept,
        comment: input.comment,
        client: {
          id: input.client.client_id,
          firstName: input.client.first_name,
          lastName: input.client.last_name,
          phone: input.client.phone,
          email: input.client.email,
          address: input.client.address && {
            street: input.client.address.street,
            additionalInfo: input.client.address.additional_info,
            comment: input.client.address.comment,
            lat: input.client.address.lat,
            lng: input.client.address.lng,
          },
        },
        products: input.products.map((product) => ({
          id: product.product_id,
          count: product.count,
          price: product.price,
          comment: product.comment,
          modificatorId: product.modificator_id,
          modification: product.modification,
        })),
        delivery: input.delivery && {
          courierId: input.delivery.courier_id,
          processingStatus: input.delivery.processing_status,
          deliveryPrice: input.delivery.delivery_price,
          time: input.delivery.time,
          paymentMethodId: input.delivery.payment_method_id,
        },
        payments: input.payments,
        acquirerPayments: input.acquirer_payments?.map((payment) => ({
          amount: payment.amount,
          bankAcquirer: payment.bank_acquirer,
          paymentSystemName: payment.payment_system_name,
          pan: payment.pan,
          authCode: payment.auth_code,
          rrn: payment.rrn,
          terminalId: payment.terminal_id,
          companyCode: payment.company_code,
          paymentSystemMethod: payment.payment_system_method,
        })),
      },
    }),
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

  defineTool({
    name: 'poster_transactions_update_transaction',
    title: 'Update a delivery order',
    description:
      'Updates the delivery fields of an existing order: courier, delivery processing status, ' +
      'order comment, and delivery price. Only delivery attributes -- line items go through ' +
      'poster_transactions_add_product / _change_product_count, and the customer through ' +
      'poster_transactions_change_client. Order IDs come from poster_transactions_get_transactions. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.updateTransaction',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      courier_id: positiveInt.optional().describe('Courier (employee) ID.'),
      processing_status: processingStatus.optional(),
      comment: z.string().max(1000).optional().describe('Order comment.'),
      delivery_price: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe('Delivery amount, in major currency units.'),
    },
    idempotent: true,
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_transactions_change_client',
    title: 'Attach a customer to an order',
    description:
      'Attaches an existing customer to an order, so the check counts toward their loyalty ' +
      'history and any group discount applies. Customer IDs come from poster_clients_get_clients. ' +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.changeClient',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      client_id: positiveInt.describe('Customer ID, from poster_clients_get_clients.'),
    },
    idempotent: true,
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_transactions_change_comment',
    title: 'Set an order comment',
    description:
      'Sets the comment on an order (the whole check, e.g. "Birthday"). Replaces any existing ' +
      'comment. For a note on a single line item use ' +
      'poster_transactions_change_product_comment. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.changeComment',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      comment: z.string().max(1000).describe('Order comment.'),
    },
    idempotent: true,
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_transactions_change_product_comment',
    title: 'Set a line-item comment on an order',
    description:
      'Sets the comment on one product or dish within an order (e.g. "Without onion") -- what the ' +
      'kitchen sees for that line. Scoped to a single line item; for a comment on the whole check ' +
      'use poster_transactions_change_comment. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.changeProductComment',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location ID.'),
      spot_tablet_id: positiveInt.describe('Register (POS terminal) ID.'),
      transaction_id: positiveInt.describe('Order ID.'),
      product_id: positiveInt.describe('Product or dish ID on that order.'),
      modificator_id: positiveInt.optional().describe('Product modifier ID.'),
      modification: dishModification
        .array()
        .max(50)
        .optional()
        .describe('Dish modifications identifying the line, e.g. [{"m": 19, "a": 1}].'),
      comment: z.string().max(1000).describe('Comment for this line item.'),
      guest_number: positiveInt
        .optional()
        .describe('Guest number, when items are split across guests.'),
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
        comment: input.comment,
        guest_number: input.guest_number,
      },
    }),
  }),

  defineTool({
    name: 'poster_transactions_change_fiscal_status',
    title: 'Record that an order was fiscalized (receipt printed or returned)',
    description:
      'Records fiscalization against an order: it sets the order\'s fiscal status to "fiscal ' +
      'receipt printed", or, with fiscal_return=true, to "fiscal return". This is the bookkeeping ' +
      'record an external fiscal-printer integration writes back after it has already printed or ' +
      'voided the receipt at the device -- it does not itself print anything, and Poster then ' +
      'treats the order as fiscally reported to the tax authority. `products` lists exactly which ' +
      'items (and counts) the receipt covered, which is what makes the record auditable, so send ' +
      'the real printed lines. Only call this when a receipt genuinely was printed or returned. ' +
      'To close a check and print in one step, use poster_transactions_close_transaction with ' +
      'print_fiscal=1 instead. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'transactions.changeFiscalStatus',
    httpMethod: 'POST',
    inputSchema: {
      transaction_id: positiveInt.describe('Order ID.'),
      products: fiscalProduct
        .array()
        .min(1)
        .max(200)
        .describe('The items the fiscal receipt printed or returned.'),
      fiscal_return: z
        .boolean()
        .optional()
        .describe(
          'true = the fiscal receipt was returned (voided), false = it was printed. Defaults to false.',
        ),
    },
    idempotent: true,
    buildRequest: (input) => ({ body: input }),
  }),
];
