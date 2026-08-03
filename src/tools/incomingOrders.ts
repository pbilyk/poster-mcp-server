import { z } from 'zod';
import { dateYmd, dateYmdHis, positiveInt } from '../schemas/common.js';
import { type ValueEnum, describeValueEnum, valueEnumSchema } from '../schemas/posterEnums.js';
import { dishModification, modificationQuery } from './transactions.js';
import { defineTool } from './types.js';

/**
 * Poster's `status` on every incomingOrders read and create response. Non-contiguous on purpose:
 * there is no 2-6, so a caller inventing "2 = in progress" gets nothing back.
 */
const INCOMING_ORDER_STATUS: ValueEnum = { 0: 'new', 1: 'accepted', 7: 'canceled' };

/** `service_mode` on an online order -- the same three values transactions.createTransaction takes. */
const SERVICE_MODE: ValueEnum = { 1: 'dine-in', 2: 'takeout', 3: 'delivery' };

/** `sex` on the customer fields of both create methods. 0 is a real value, not "absent". */
const CUSTOMER_SEX: ValueEnum = { 0: 'not specified', 1: 'male', 2: 'female' };

/** `payment.type`: whether the order arrives already paid for. */
const PREPAYMENT_TYPE: ValueEnum = { 0: 'not prepaid', 1: 'prepaid' };

/** Poster returns times in account time by default; 'client' is the only other documented value. */
const timezone = z
  .literal('client')
  .optional()
  .describe("Pass 'client' to receive times in the customer's timezone instead of the account's.");

const orderProduct = z.object({
  product_id: positiveInt.describe('Product or dish ID (see poster_menu_get_products).'),
  count: z.coerce.number().positive().describe('Quantity ordered. May be fractional.'),
  modificator_id: positiveInt
    .optional()
    .describe('Product modifier ID, for products sold in variants.'),
  modification: dishModification
    .array()
    .max(50)
    .optional()
    .describe('Dish modifications, e.g. [{"m": 34, "a": 1}]. Serialized to JSON for Poster.'),
  price: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Line price override in MINOR currency units (cents). Omit to use the price configured at ' +
        'the spot. When sent, it REPLACES the product price and excludes the cost of modifications.',
    ),
});

const promotionProduct = z.object({
  id: positiveInt.describe('Product ID.'),
  count: z.coerce
    .number()
    .positive()
    .optional()
    .describe(
      "Product count. Mandatory on involved_products; Poster's docs call it mandatory on " +
        'result_products too but its own example omits it, so it is optional here.',
    ),
  modification: dishModification
    .array()
    .max(50)
    .optional()
    .describe('Dish modifications for this promotion line. Serialized to JSON for Poster.'),
});

type PromotionProduct = z.infer<typeof promotionProduct>;

function toPromotionProduct(product: PromotionProduct): Record<string, unknown> {
  const { modification, ...rest } = product;
  return { ...rest, modification: modificationQuery(modification) };
}

const promotion = z.object({
  id: positiveInt.describe('Promotion ID to apply (see poster_clients_get_promotions).'),
  involved_products: promotionProduct
    .array()
    .max(100)
    .optional()
    .describe('Products that take part in the promotion. These DO belong in `products` as well.'),
  result_products: promotionProduct
    .array()
    .max(100)
    .optional()
    .describe(
      'Products granted BY the promotion (points-based promotions only). Do NOT also list these ' +
        'in `products` -- the register adds them itself.',
    ),
});

const clientAddress = z.object({
  address1: z.string().min(1).max(255).describe('Street and house number.'),
  address2: z.string().max(255).optional().describe('Entrance, floor, apartment, etc.'),
  comment: z.string().max(2000).optional().describe('Comment for the courier about the address.'),
  lat: z.coerce.number().optional().describe('Address latitude.'),
  lng: z.coerce.number().optional().describe('Address longitude.'),
});

const payment = z.object({
  type: valueEnumSchema(PREPAYMENT_TYPE, 'Defaults to 0.').optional(),
  sum: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Amount already paid, in MINOR currency units (cents).'),
  currency: z
    .string()
    .length(3)
    .optional()
    .describe('ISO currency code of the payment (UAH, USD, ...). Must match the account currency.'),
});

/** Shared by every list endpoint in this namespace -- Poster's filters are identical across all four. */
const listFilters = {
  status: valueEnumSchema(INCOMING_ORDER_STATUS, 'Omit for every status.').optional(),
  date_from: dateYmdHis
    .optional()
    .describe('Start of the range, "YYYY-MM-DD HH:MM:SS". Omit for no lower bound.'),
  date_to: dateYmdHis
    .optional()
    .describe('End of the range, "YYYY-MM-DD HH:MM:SS". Omit for no upper bound.'),
  timezone,
};

function listQuery(input: {
  status?: number;
  date_from?: string;
  date_to?: string;
  timezone?: 'client';
}): Record<string, string | number | undefined> {
  return {
    status: input.status,
    date_from: input.date_from,
    date_to: input.date_to,
    timezone: input.timezone,
  };
}

const singleOrderSchema = {
  incoming_order_id: positiveInt.describe('Online order / reservation ID.'),
  timezone,
};

/** Customer fields both create methods share, worded once so the two cannot drift apart. */
const customerFields = {
  client_id: positiveInt
    .optional()
    .describe(
      'Existing customer ID (see poster_clients_get_clients). If omitted, `phone` is used to ' +
        'match an existing customer; a genuinely new one is created by the cashier at the register.',
    ),
  phone: z
    .string()
    .min(1)
    .max(32)
    .optional()
    .describe('Customer phone number. Required unless client_id is given.'),
  first_name: z.string().max(255).optional().describe('Customer first name.'),
  last_name: z.string().max(255).optional().describe('Customer last name.'),
  email: z.string().max(255).optional().describe('Customer email.'),
  sex: valueEnumSchema(CUSTOMER_SEX).optional(),
  birthday: dateYmd.optional().describe('Customer birthday, YYYY-MM-DD.'),
  skip_phone_validation: z
    .boolean()
    .optional()
    .describe(
      'Bypass phone-number validation. Poster does NOT honor this for Ukrainian accounts or ' +
        'franchises, where an invalid number is rejected regardless.',
    ),
};

const STATUS_NOTE = `\`status\` is ${describeValueEnum(INCOMING_ORDER_STATUS)} (there is no 2-6). `;

const OWN_NOTE =
  'Scope is the ONLY difference from the non-own variant: this returns exclusively what the ' +
  'application whose API token is in use created itself, while the non-own variant returns every ' +
  'record on the account no matter which application or channel produced it. Parameters and ' +
  'response fields are otherwise identical. Use this one to reconcile what you sent; use the ' +
  'non-own one to see all traffic.';

export const incomingOrdersTools = [
  defineTool({
    name: 'poster_incoming_orders_create_order',
    title: 'Create an online order',
    description:
      'Places a REAL online order into the Poster account -- it appears on the register for a ' +
      'cashier to accept, exactly as an order from a delivery app would. This is not a draft and ' +
      'there is no delete method in this namespace: cancelling one is admin-UI/register work, so ' +
      'do not call this to "test" anything. Returns the new incoming_order_id and the order as ' +
      `stored; ${STATUS_NOTE}A created order always starts at 0 (new), and transaction_id stays ` +
      'null until the cashier accepts it and Poster opens a real order for it. Every money field ' +
      'here is in MINOR currency units (cents): per-line `price`, `delivery_price`, and ' +
      '`payment.sum` -- 24000 means 240.00, not 24. Only spot_id and products are required, plus ' +
      'either client_id or phone to identify the customer. Send `payment` ONLY when the order was ' +
      'genuinely prepaid; sending it with sum 0 tells the cashier the balance is settled. ' +
      'delivery_price applies to service_mode 3 (delivery) alone. Source the IDs from ' +
      'poster_access_get_spots (spot_id), poster_menu_get_products (product_id and its ' +
      'modificator_id), poster_clients_get_clients (client_id), and poster_clients_get_promotions ' +
      '(promotion id). Note fiscal_spreading and fiscal_method appear in the response but are NOT ' +
      'documented as request parameters, so they cannot be set here. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'incomingOrders.createIncomingOrder',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location the order arrives at (see poster_access_get_spots).'),
      products: orderProduct.array().min(1).max(200).describe('Order line items.'),
      ...customerFields,
      service_mode: valueEnumSchema(SERVICE_MODE, 'Defaults to dine-in.').optional(),
      delivery_price: z.coerce
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Delivery fee in MINOR currency units (cents). Only for service_mode 3.'),
      delivery_time: dateYmdHis
        .optional()
        .describe('Requested delivery/pickup time, "YYYY-MM-DD HH:MM:SS".'),
      client_address_id: positiveInt
        .optional()
        .describe('Saved customer address ID. When set, it OVERRIDES client_address entirely.'),
      client_address: clientAddress.optional().describe('Delivery address, given inline.'),
      comment: z.string().max(2000).optional().describe('Comment shown to the cashier.'),
      payment: payment.optional().describe('Prepayment details. Omit entirely if not prepaid.'),
      promotion: promotion.array().max(20).optional().describe('Promotions to apply to the order.'),
    },
    // Every input key is already Poster's own body key; only the two `modification` fields need
    // reshaping into the JSON strings Poster expects.
    buildRequest: (input) => ({
      body: {
        ...input,
        products: input.products.map(({ modification, ...rest }) => ({
          ...rest,
          modification: modificationQuery(modification),
        })),
        promotion: input.promotion?.map((entry) => ({
          ...entry,
          involved_products: entry.involved_products?.map(toPromotionProduct),
          result_products: entry.result_products?.map(toPromotionProduct),
        })),
      },
    }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_order',
    title: 'Get an online order',
    description:
      'Retrieves one online order by ID: its customer fields, address, comment, service_mode ' +
      `(${describeValueEnum(SERVICE_MODE)}), created_at/updated_at, the transaction_id of the ` +
      'real order Poster opened once a cashier accepted it (null while still pending), and the ' +
      `products array (io_product_id, product_id, modificator_id, count). ${STATUS_NOTE}Covers ` +
      'every online order on the account regardless of which application created it -- use ' +
      'poster_incoming_orders_get_own_order to see only your own.',
    kind: 'read',
    posterMethod: 'incomingOrders.getIncomingOrder',
    httpMethod: 'GET',
    inputSchema: singleOrderSchema,
    buildRequest: (input) => ({
      query: { incoming_order_id: input.incoming_order_id, timezone: input.timezone },
    }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_orders',
    title: 'List online orders',
    description:
      'Lists online orders, optionally filtered by status and a datetime range. Every filter is ' +
      'optional, and with none Poster returns the unfiltered list, which can be large -- prefer ' +
      `passing at least date_from. ${STATUS_NOTE}Both dates are full "YYYY-MM-DD HH:MM:SS" ` +
      'timestamps, not bare dates. There is no pagination on this endpoint: narrow the range ' +
      'instead. Each entry carries the same fields as poster_incoming_orders_get_order. Covers ' +
      'orders from every application on the account; poster_incoming_orders_get_own_orders is the ' +
      'same list scoped to your own.',
    kind: 'read',
    posterMethod: 'incomingOrders.getIncomingOrders',
    httpMethod: 'GET',
    inputSchema: listFilters,
    buildRequest: (input) => ({ query: listQuery(input) }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_own_order',
    title: 'Get an online order created by this application',
    description:
      `Retrieves one online order by ID, same fields as poster_incoming_orders_get_order. ${OWN_NOTE} ` +
      `${STATUS_NOTE}An incoming_order_id belonging to another application is simply not found here.`,
    kind: 'read',
    posterMethod: 'incomingOrders.getOwnIncomingOrder',
    httpMethod: 'GET',
    inputSchema: singleOrderSchema,
    buildRequest: (input) => ({
      query: { incoming_order_id: input.incoming_order_id, timezone: input.timezone },
    }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_own_orders',
    title: 'List online orders created by this application',
    description:
      'Lists online orders with the same filters and fields as poster_incoming_orders_get_orders. ' +
      `${OWN_NOTE} ${STATUS_NOTE}`,
    kind: 'read',
    posterMethod: 'incomingOrders.getOwnIncomingOrders',
    httpMethod: 'GET',
    inputSchema: listFilters,
    buildRequest: (input) => ({ query: listQuery(input) }),
  }),

  defineTool({
    name: 'poster_incoming_orders_create_reservation',
    title: 'Create a table reservation',
    description:
      'Books a REAL table reservation in the Poster account -- it shows up on the register for a ' +
      'cashier to accept and holds the table for the given window. There is no cancel or update ' +
      'method in this namespace, so undoing one is admin-UI/register work. Check the table is ' +
      'actually free for that window with poster_incoming_orders_get_free_tables first: this ' +
      'method does not verify availability, and Poster is documented as rejecting a duration ' +
      'under 1800 seconds (30 minutes). duration is in SECONDS, not minutes -- 2 hours is 7200. ' +
      'Source the IDs from poster_access_get_spots (spot_id), poster_spots_get_tables or ' +
      'poster_incoming_orders_get_free_tables (table_id), and poster_clients_get_clients ' +
      `(client_id). Returns the reservation as stored, keyed by incoming_order_id; ${STATUS_NOTE}` +
      'a new reservation starts at 0 (new). No money is involved: a reservation carries no ' +
      'products, no payment, and no sums. Poster documents a `type` field (1 = online order, ' +
      '2 = reservation) but fixes it to 2 for this method, so it is not exposed. guests_count is ' +
      "absent from Poster's parameter table yet present in its own request example, so it is " +
      'accepted here as optional. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'incomingOrders.createReservation',
    httpMethod: 'POST',
    inputSchema: {
      spot_id: positiveInt.describe('Location holding the table (see poster_access_get_spots).'),
      table_id: positiveInt.describe(
        'Table to reserve (see poster_incoming_orders_get_free_tables).',
      ),
      date_reservation: dateYmdHis.describe('Reservation start, "YYYY-MM-DD HH:MM:SS".'),
      duration: z.coerce
        .number()
        .int()
        .min(1800)
        .describe('Reservation length in SECONDS. Poster requires at least 1800 (30 minutes).'),
      guests_count: positiveInt.optional().describe('Number of guests the table is held for.'),
      ...customerFields,
      address: z.string().max(500).optional().describe('Customer address, free text.'),
      comment: z.string().max(2000).optional().describe('Comment shown to the cashier.'),
    },
    // Every input key is already Poster's own body key for this method.
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_reservation',
    title: 'Get a table reservation',
    description:
      'Retrieves one reservation by ID: date_reservation, duration (in SECONDS), guests_count, ' +
      'the customer fields, created_at/updated_at, and the transaction_id of the order Poster ' +
      `opened once the guests were seated (null until then). ${STATUS_NOTE}Note what the response ` +
      'does NOT include: table_id is absent from the documented fields, so a reservation read ' +
      'back cannot tell you which table it holds. Covers reservations from every application on ' +
      'the account -- poster_incoming_orders_get_own_reservation sees only your own.',
    kind: 'read',
    posterMethod: 'incomingOrders.getReservation',
    httpMethod: 'GET',
    inputSchema: singleOrderSchema,
    buildRequest: (input) => ({
      query: { incoming_order_id: input.incoming_order_id, timezone: input.timezone },
    }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_reservations',
    title: 'List table reservations',
    description:
      'Lists table reservations, optionally filtered by status and a datetime range. All filters ' +
      'are optional and Poster returns everything when none are given, so prefer passing at least ' +
      `date_from. ${STATUS_NOTE}Dates are full "YYYY-MM-DD HH:MM:SS" timestamps and there is no ` +
      'pagination. Each entry carries the same fields as poster_incoming_orders_get_reservation. ' +
      'Covers every application on the account; poster_incoming_orders_get_own_reservations is ' +
      'the same list scoped to your own.',
    kind: 'read',
    posterMethod: 'incomingOrders.getReservations',
    httpMethod: 'GET',
    inputSchema: listFilters,
    buildRequest: (input) => ({ query: listQuery(input) }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_own_reservation',
    title: 'Get a table reservation created by this application',
    description:
      'Retrieves one reservation by ID, same fields as poster_incoming_orders_get_reservation. ' +
      `${OWN_NOTE} ${STATUS_NOTE}An incoming_order_id belonging to another application is simply ` +
      'not found here.',
    kind: 'read',
    posterMethod: 'incomingOrders.getOwnReservation',
    httpMethod: 'GET',
    inputSchema: singleOrderSchema,
    buildRequest: (input) => ({
      query: { incoming_order_id: input.incoming_order_id, timezone: input.timezone },
    }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_own_reservations',
    title: 'List table reservations created by this application',
    description:
      'Lists reservations with the same filters and fields as ' +
      `poster_incoming_orders_get_reservations. ${OWN_NOTE} ${STATUS_NOTE}`,
    kind: 'read',
    posterMethod: 'incomingOrders.getOwnReservations',
    httpMethod: 'GET',
    inputSchema: listFilters,
    buildRequest: (input) => ({ query: listQuery(input) }),
  }),

  defineTool({
    name: 'poster_incoming_orders_get_free_tables',
    title: 'List tables free for a reservation',
    description:
      'Returns the tables available for a reservation window, as freeTables[] with table_id, ' +
      'table_num, table_capacity, spot_id and hall_id -- the availability check to run BEFORE ' +
      'poster_incoming_orders_create_reservation, which does not verify availability itself. ' +
      'duration is in SECONDS with a documented 1800 (30 minute) minimum, the same units the ' +
      'create tool takes. guests_count filters to tables large enough for the party. Unlike ' +
      'poster_spots_get_tables, which lists every table that exists, this one accounts for ' +
      "existing bookings in the window. One caveat: Poster's own example writes the timestamp " +
      'day-first ("15-07-2018 13:34") while its parameter table specifies Y-m-d H:i:s -- the ' +
      'table is followed here, so pass "YYYY-MM-DD HH:MM:SS". Its example response also contains ' +
      'a table from a different spot_id than the one requested, which is either a doc typo or a ' +
      'sign the spot filter is loose; it is not live-verified, so check the spot_id on each row ' +
      'before booking.',
    kind: 'read',
    posterMethod: 'incomingOrders.getTablesForReservation',
    httpMethod: 'GET',
    inputSchema: {
      spot_id: positiveInt.describe('Location to look for free tables in.'),
      date_reservation: dateYmdHis.describe('Reservation start, "YYYY-MM-DD HH:MM:SS".'),
      duration: z.coerce
        .number()
        .int()
        .min(1800)
        .describe('Reservation length in SECONDS. Poster requires at least 1800 (30 minutes).'),
      guests_count: positiveInt.optional().describe('Party size; filters out smaller tables.'),
    },
    buildRequest: (input) => ({
      query: {
        spot_id: input.spot_id,
        date_reservation: input.date_reservation,
        duration: input.duration,
        guests_count: input.guests_count,
      },
    }),
  }),
];
