import { z } from 'zod';
import { positiveInt, spotIdKey } from '../schemas/common.js';
import { numericEnumSchema } from '../schemas/posterEnums.js';
import { defineTool } from './types.js';

/**
 * Payment-method icon colors. Poster hyphenates these ('navy-blue'), unlike the space-separated
 * menu category palette ('navy blue') -- same words, different endpoints, and neither accepts the
 * other's spelling.
 */
const paymentMethodColor = z
  .enum([
    'white',
    'red',
    'orange',
    'yellow',
    'green',
    'blue',
    'navy-blue',
    'purple',
    'black',
    'mint-blue',
    'lime-green',
    'pink',
  ])
  .describe("Payment method icon color in Poster's POS UI.");

const isActive = numericEnumSchema([0, 1], 'Active flag: 0 = inactive, 1 = active.');

/** Percent acquiring per location, keyed by spot ID (see poster_access_get_spots). */
const percentAcquiring = z
  .record(spotIdKey, z.coerce.number().min(0).max(100))
  .describe('Acquiring fee percentage per location, keyed by spot ID -- e.g. {"1": 5.125}.');

/** An account-wide on/off setting; anything but 0 or 1 is refused rather than coerced. */
const settingFlag = (what: string) =>
  numericEnumSchema([0, 1], `${what}: 0 = no, 1 = yes.`).optional();

export const settingsTools = [
  defineTool({
    name: 'poster_settings_get_settings',
    title: 'Get account settings',
    description:
      'Retrieves account-wide settings: company name/type, currency (currency_code_iso, symbol), ' +
      'timezone, language, and feature flags (uses_tables, uses_cash_shifts, uses_taxes, ' +
      'uses_manufacturing, uses_fiscality, ...). Useful first call for orienting in an unfamiliar ' +
      'account -- e.g. to learn which currency the minor-unit amounts elsewhere are denominated in.',
    kind: 'read',
    posterMethod: 'settings.getAllSettings',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_settings_change_settings',
    title: 'Change account settings',
    description:
      'Changes account-wide settings, affecting every location, register, and user on the ' +
      'account at once -- not one spot and not one order. Switching uses_taxes, uses_fiscality, ' +
      'or print_fiscal_by_default changes how receipts are taxed and whether they are fiscalized; ' +
      'switching uses_cash_shifts changes whether registers open and close shifts at all. Read ' +
      'the current values with poster_settings_get_settings first and send only the flags you ' +
      'intend to change: Poster transmits nothing for an omitted parameter. Requires ' +
      'POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'settings.changeSettings',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      uses_taxes: settingFlag('Whether the account applies taxes'),
      uses_cash_shifts: settingFlag('Whether registers use cash shifts'),
      uses_fiscality: settingFlag('Whether the account uses fiscalization'),
      print_fiscal_by_default: settingFlag('Whether a fiscal receipt prints by default'),
      timezones: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Account time zone as a tz database name, e.g. "America/Mexico_City".'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_settings_get_payment_methods',
    title: 'List payment methods',
    description:
      'Lists the payment methods orders can be settled with: payment_method_id, title, icon, ' +
      'color, money_type, payment_type, is_active, and percents_acquiring (the acquiring fee ' +
      'percentage per location).',
    kind: 'read',
    posterMethod: 'settings.getPaymentMethods',
    httpMethod: 'GET',
    inputSchema: {
      money_type: numericEnumSchema([1, 2, 3], '1 = cash, 2 = card, 3 = other.')
        .optional()
        .describe('Filter by money type: 1 = cash, 2 = card, 3 = other.'),
      payment_type: numericEnumSchema(
        [1, 2, 4, 5, 7],
        '1 = cash, 2 = card, 4 = certificate, 5 = deposit, 7 = custom.',
      )
        .optional()
        .describe(
          'Filter by payment type: 1 = cash, 2 = card, 4 = certificate, 5 = deposit, 7 = custom.',
        ),
    },
    buildRequest: (input) => ({
      query: { money_type: input.money_type, payment_type: input.payment_type },
    }),
  }),

  defineTool({
    name: 'poster_settings_get_payment_method',
    title: 'Get a payment method',
    description:
      'Retrieves one payment method by ID, with its title, icon, color, money_type, payment_type, ' +
      'is_active, and per-location acquiring percentages. Use ' +
      'poster_settings_get_payment_methods to find the ID.',
    kind: 'read',
    posterMethod: 'settings.getPaymentMethod',
    httpMethod: 'GET',
    inputSchema: {
      payment_method_id: positiveInt.describe('Payment method ID.'),
    },
    buildRequest: (input) => ({ query: { payment_method_id: input.payment_method_id } }),
  }),

  defineTool({
    name: 'poster_settings_create_payment_method',
    title: 'Create a payment method',
    description:
      'Creates a payment method that cashiers can settle orders with on every register. Poster ' +
      'documents only cash and card as creatable money types here (the read side additionally ' +
      'reports 3 = other). Returns the new payment method ID. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'settings.createPaymentMethod',
    httpMethod: 'POST',
    inputSchema: {
      title: z.string().min(1).max(255).describe('Payment method title shown on the POS.'),
      money_type: numericEnumSchema([1, 2], '1 = cash, 2 = card.'),
      color: paymentMethodColor.optional(),
      is_active: isActive.optional(),
      percent_acquiring: percentAcquiring.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_settings_update_payment_method',
    title: 'Update a payment method',
    description:
      'Updates a payment method. Only the fields given are sent; read the current values with ' +
      'poster_settings_get_payment_method first, since Poster does not document whether an ' +
      'omitted field is left alone. Setting is_active to 0 withdraws the method from every ' +
      'register. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'settings.updatePaymentMethod',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      payment_method_id: positiveInt.describe('Payment method ID to update.'),
      title: z.string().min(1).max(255).optional().describe('New payment method title.'),
      money_type: numericEnumSchema([1, 2, 3], '1 = cash, 2 = card, 3 = other.').optional(),
      color: paymentMethodColor.optional(),
      is_active: isActive.optional(),
      percent_acquiring: percentAcquiring.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_settings_remove_payment_method',
    title: 'Remove a payment method',
    description:
      'Removes a payment method from the account, withdrawing it from every register. Past orders ' +
      'settled with it are not documented as re-attributed. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'settings.removePaymentMethod',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      payment_method_id: positiveInt.describe('Payment method ID to remove.'),
    },
    buildRequest: (input) => ({ body: { payment_method_id: input.payment_method_id } }),
  }),

  defineTool({
    name: 'poster_settings_get_order_sources',
    title: 'List order sources',
    description:
      'Lists the order sources an order can be attributed to (Dine-in, Takeout, a delivery ' +
      'aggregator, ...): id, name, visible (shown on the POS), and type (0 = Poster default, ' +
      '1 = created by the account).',
    kind: 'read',
    posterMethod: 'settings.getOrderSources',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_settings_get_order_source',
    title: 'Get an order source',
    description:
      'Retrieves one order source by ID: name, visible (shown on the POS), and type ' +
      '(0 = Poster default, 1 = created by the account). Use poster_settings_get_order_sources ' +
      'to find the ID.',
    kind: 'read',
    posterMethod: 'settings.getOrderSource',
    httpMethod: 'GET',
    inputSchema: {
      id: positiveInt.describe('Order source ID.'),
    },
    buildRequest: (input) => ({ query: { id: input.id } }),
  }),
];
