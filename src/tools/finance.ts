import { z } from 'zod';
import { dateYmdCompact, dateYmdHis, positiveInt } from '../schemas/common.js';
import {
  TAX_TYPE,
  describeValueEnum,
  numericEnumSchema,
  numericStringOnly,
} from '../schemas/posterEnums.js';
import { defineTool } from './types.js';

const zeroOrOne = z.union([z.literal(0), z.literal(1)]);

const taxType = numericEnumSchema(
  Object.keys(TAX_TYPE).map(Number),
  `Tax type: ${describeValueEnum(TAX_TYPE)}.`,
);

/**
 * `fiscal` reaches a fiscal printer, so it stays a strict 0/1 union rather than a coerced boolean.
 * `'1'` is admitted because string -> number is lossless and Poster writes the value that way;
 * everything else (2, true, 'yes', '') is refused instead of being rounded to a plausible value.
 */
const taxFiscal = numericEnumSchema(
  [0, 1],
  'Whether the tax is applied fiscally: 0 = no (Poster default), 1 = yes.',
);

// Same strictness as `fiscal`, and for the same reason: this addresses a physical fiscal printer,
// and 0 is Poster's meaningful default, so junk must not be silently indistinguishable from a
// deliberate reset. `z.coerce` would turn null/'' into 0 and true into 1.
const taxFiscalProgram = z
  .preprocess(numericStringOnly, z.number().int().min(0))
  .describe('Tax program number on the fiscal printer. Poster defaults to 0.');

const taxName = z.string().min(1).max(255).describe('Tax group name.');

/**
 * The rate decides what customers are charged, so it gets the strict preprocess rather than
 * `z.coerce`: coercion sends every falsy junk value (null, '', ' ', false, []) to 0 -- the one
 * number that means "no tax" -- and true to 1. A caller passing `value: null` on updateTax to mean
 * "leave the rate alone" would otherwise write a live 0% rate to every menu category on that
 * tax_id. Only a lossless numeric string is converted; everything else is refused.
 */
const taxValue = z
  .preprocess(numericStringOnly, z.number().min(0).max(100))
  .describe(
    'Tax rate, e.g. 20 for 20%. Read as a percentage for standard tax groups, and capped at 100 ' +
      "here on that basis; Poster's `fixed` flag on the read side is undocumented, and such taxes " +
      'may carry an absolute amount rather than a percentage -- not verified.',
  );

const taxDeleteFieldNote =
  'Poster documents the `delete` field inconsistently: its prose says 0 means removed, while its own response example shows an active tax with "delete":0 (the latter also matching how the rest of Poster\'s API numbers soft deletion). 0 appears to mean active, but this is not live-verified -- confirm against your own account before filtering on it.';

const taxIdNote =
  'The tax_id is most likely the ID poster_menu_create_category and poster_menu_update_category take as their tax_id, though those endpoints only call that field "Tax ID" and the link between the two namespaces is not verified -- either way, resolve tax IDs with poster_finance_get_taxes rather than guessing.';

export const financeTools = [
  defineTool({
    name: 'poster_finance_get_accounts',
    title: 'List finance accounts',
    description: 'Lists cash/bank/card accounts and their balances.',
    kind: 'read',
    posterMethod: 'finance.getAccounts',
    httpMethod: 'GET',
    inputSchema: {
      type: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .optional()
        .describe('Account type: 1 = non-cash, 2 = bank card, 3 = cash. Omit for all.'),
    },
    buildRequest: (input) => ({ query: { type: input.type } }),
  }),

  defineTool({
    name: 'poster_finance_get_categories',
    title: 'List finance categories',
    description: 'Lists financial transaction categories (income/expense buckets).',
    kind: 'read',
    posterMethod: 'finance.getCategories',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_finance_get_transactions',
    title: 'List finance transactions',
    description:
      'Lists financial ledger transactions (income/expense), filterable by account, category, type, and date range (YYYYMMDD).',
    kind: 'read',
    posterMethod: 'finance.getTransactions',
    httpMethod: 'GET',
    inputSchema: {
      account_id: positiveInt.optional(),
      category_id: positiveInt.optional(),
      type: z
        .union([z.literal(0), z.literal(1)])
        .optional()
        .describe('0 = expenditure, 1 = income.'),
      dateFrom: dateYmdCompact.optional(),
      dateTo: dateYmdCompact.optional(),
    },
    buildRequest: (input) => ({
      query: {
        account_id: input.account_id,
        category_id: input.category_id,
        type: input.type,
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
      },
    }),
  }),

  defineTool({
    name: 'poster_finance_get_transaction',
    title: 'Get a finance transaction',
    description: 'Retrieves a single financial ledger transaction by ID.',
    kind: 'read',
    posterMethod: 'finance.getTransaction',
    httpMethod: 'GET',
    inputSchema: {
      transaction_id: positiveInt,
    },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),

  defineTool({
    name: 'poster_finance_create_transaction',
    title: 'Record a finance transaction',
    description:
      'Records a financial ledger entry. type 0 (expenditure) needs account_from + amount_from; ' +
      'type 1 (income) needs account_to + amount_to; type 2 (transfer between own accounts) needs ' +
      'all four. Amounts are in major currency units. Which fields a given type needs is enforced ' +
      "by Poster server-side, not by this schema. Requires POSTER_ALLOW_WRITE=true. (Poster's " +
      'docs also list an `id` "group ID" parameter whose meaning they leave undocumented; it is ' +
      'exposed here as optional and untested against a live account.)',
    kind: 'write',
    posterMethod: 'finance.createTransactions',
    httpMethod: 'POST',
    inputSchema: {
      type: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .describe('0 = expenditure, 1 = income, 2 = transfer between own accounts.'),
      category: positiveInt.describe(
        'Finance category ID (see poster_finance_get_categories or poster_finance_create_category).',
      ),
      date: dateYmdHis.describe('Transaction date, "YYYY-MM-DD HH:MM:SS".'),
      account_from: positiveInt
        .optional()
        .describe('Source account ID. Required for expenditures (type 0) and transfers (type 2).'),
      amount_from: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount leaving account_from, in major currency units.'),
      account_to: positiveInt
        .optional()
        .describe('Destination account ID. Required for income (type 1) and transfers (type 2).'),
      amount_to: z.coerce
        .number()
        .positive()
        .optional()
        .describe('Amount entering account_to, in major currency units.'),
      user_id: positiveInt.optional().describe('Employee ID to attribute the entry to.'),
      comment: z.string().max(2000).optional().describe('Commentary on the transaction.'),
      id: positiveInt
        .optional()
        .describe('Transaction group ID, per Poster docs (meaning underdocumented).'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_create_account',
    title: 'Create a finance account',
    description:
      'Creates a cash/bank/card account for the finance ledger. Requires POSTER_ALLOW_WRITE=true. ' +
      'Returns the new account ID.',
    kind: 'write',
    posterMethod: 'finance.createAccount',
    httpMethod: 'POST',
    inputSchema: {
      account_name: z.string().min(1).max(255).describe('Account name.'),
      currency_id: positiveInt.describe(
        'Poster currency ID: 1 = hryvnia, 3 = dollar, 4 = euro, 5 = tenge, 6 = lari, 7 = baht, 8 = dram.',
      ),
      type: z
        .union([z.literal(1), z.literal(2), z.literal(3)])
        .describe('Account type: 1 = non-cash, 2 = bank card, 3 = cash.'),
      balance_start: z.coerce
        .number()
        .nonnegative()
        .optional()
        .describe('Opening balance in major currency units. Defaults to 0.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_create_category',
    title: 'Create a finance category',
    description:
      'Creates a financial transaction category (income/expense bucket). Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new category ID.',
    kind: 'write',
    posterMethod: 'finance.createCategory',
    httpMethod: 'POST',
    inputSchema: {
      category_name: z.string().min(1).max(255).describe('Category name.'),
      category_parent: z.coerce
        .number()
        .int()
        .min(0)
        .describe('Parent category ID; 0 puts the category at the top level.'),
      operations_in: zeroOrOne.describe('Whether income transactions are valid: 0 = no, 1 = yes.'),
      operations_out: zeroOrOne.describe(
        'Whether expenditure transactions are valid: 0 = no, 1 = yes.',
      ),
      visible_pnl: zeroOrOne.optional().describe('Show in the P&L report: 0 = no, 1 = yes.'),
      pnl_group: z.coerce
        .number()
        .int()
        .min(0)
        .max(4)
        .optional()
        .describe('P&L group: 0 = none, 1 = income, 2 = cost, 3 = selfcost, 4 = profit after tax.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_get_taxes',
    title: 'List tax groups',
    description:
      'Lists the tax groups on the account: tax_id, country, tax_name, ' +
      `tax_value (percent), type (${describeValueEnum(TAX_TYPE)}), fiscal, fiscal_program, fixed, ` +
      `and delete. ${taxIdNote} ${taxDeleteFieldNote}`,
    kind: 'read',
    posterMethod: 'finance.getTaxes',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_finance_get_tax',
    title: 'Get a tax group',
    description:
      'Retrieves a single tax group by ID, with the same fields as poster_finance_get_taxes. ' +
      taxDeleteFieldNote,
    kind: 'read',
    posterMethod: 'finance.getTax',
    httpMethod: 'GET',
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID (see poster_finance_get_taxes).'),
    },
    buildRequest: (input) => ({ query: { tax_id: input.tax_id } }),
  }),

  defineTool({
    name: 'poster_finance_create_tax',
    title: 'Create a tax group',
    description:
      'Creates a tax group. Requires POSTER_ALLOW_WRITE=true. Returns the new tax_id. ' + taxIdNote,
    kind: 'write',
    posterMethod: 'finance.createTax',
    httpMethod: 'POST',
    inputSchema: {
      name: taxName,
      value: taxValue,
      type: taxType,
      fiscal: taxFiscal.optional(),
      fiscal_program: taxFiscalProgram.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  // Why patch-vs-full-state is treated as unverified: Poster's sibling update endpoints behave as
  // full state (poster_menu_update_prepack) or reject calls omitting fields their own docs mark
  // optional (poster_menu_update_dish_ingredients).
  defineTool({
    name: 'poster_finance_update_tax',
    title: 'Update a tax group',
    description:
      'Updates a tax group. Call poster_finance_get_tax first and pass every field that should ' +
      'keep its current value back explicitly: whether Poster treats this endpoint as a patch or ' +
      'as the new full state is not verified. If it is full-state, omitting `fiscal` would reset ' +
      "it to Poster's default 0 -- silently un-fiscalizing a tax that drives a fiscal printer. " +
      'Changing a tax rate affects every menu category already pointing at this tax_id -- check ' +
      'poster_menu_get_categories first. Requires POSTER_ALLOW_WRITE=true. Returns the tax_id.',
    kind: 'write',
    posterMethod: 'finance.updateTax',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID to update (see poster_finance_get_taxes).'),
      name: taxName.optional(),
      value: taxValue.optional(),
      type: taxType.optional(),
      fiscal: taxFiscal.optional(),
      fiscal_program: taxFiscalProgram.optional(),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_finance_remove_tax',
    title: 'Remove a tax group',
    description:
      'Removes a tax group. This may be a soft delete rather than a permanent one -- the record ' +
      'can come back from poster_finance_get_taxes with its `delete` flag set, the way Poster ' +
      'soft-deletes elsewhere in this API -- and which it is here is not live-verified, so check ' +
      'poster_finance_get_taxes afterward rather than assuming the tax is gone. Menu categories ' +
      'still referencing this tax_id may be affected in ways Poster does not document -- check ' +
      'poster_menu_get_categories first. Requires POSTER_ALLOW_WRITE=true and ' +
      'POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'finance.removeTax',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      tax_id: positiveInt.describe('Tax group ID to remove (see poster_finance_get_taxes).'),
    },
    buildRequest: (input) => ({ body: input }),
  }),
];
