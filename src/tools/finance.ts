import { z } from 'zod';
import { dateYmdCompact, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({ query: { transaction_id: input.transaction_id } }),
  }),
];
