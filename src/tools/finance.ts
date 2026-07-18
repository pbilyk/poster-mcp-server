import { z } from 'zod';
import { dateYmdCompact, dateYmdHis, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

const zeroOrOne = z.union([z.literal(0), z.literal(1)]);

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
];
