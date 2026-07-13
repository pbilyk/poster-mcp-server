import { dateYmd, page, perPage, positiveInt } from '../schemas/common.js';
import { defineTool } from './types.js';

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
];
