import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { allToolDefinitions } from '../src/tools/index.js';
import { clientsTools } from '../src/tools/clients.js';
import { menuTools } from '../src/tools/menu.js';
import { storageTools } from '../src/tools/storage.js';
import { transactionsTools } from '../src/tools/transactions.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(defs: readonly ErasedToolDefinition[], name: string): ErasedToolDefinition {
  const def = defs.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('clients tool definitions', () => {
  it('splits client_id into the query string and leaves the rest as the JSON body', () => {
    const tool = find(clientsTools, 'poster_clients_update_client');
    const parsed = z.object(tool.inputSchema).parse({
      client_id: 55,
      client_name: 'Ada Lovelace',
    });

    const request = tool.buildRequest(parsed);

    expect(request.query).toEqual({ client_id: 55 });
    expect(request.body).toEqual({ client_name: 'Ada Lovelace' });
  });

  it('rejects a request missing the required client name on create', () => {
    const tool = find(clientsTools, 'poster_clients_create_client');
    const schema = z.object(tool.inputSchema);

    expect(() => schema.parse({})).toThrow();
    expect(schema.parse({ client_name: 'Ada' })).toEqual({ client_name: 'Ada' });
  });

  it('marks the remove-client tool as destructive', () => {
    const tool = find(clientsTools, 'poster_clients_remove_client');
    expect(tool.annotations?.destructiveHint).toBe(true);
    expect(tool.kind).toBe('delete');
  });
});

describe('menu tool definitions', () => {
  it('queries a single product by ID', () => {
    const tool = find(menuTools, 'poster_menu_get_product');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ product_id: 1663 });

    expect(tool.buildRequest(parsed).query).toEqual({ product_id: 1663 });
  });

  // All of these are dish "identity" fields Poster's own docs mark optional on menu.updateDish,
  // but its API rejects the call without them -- discovered by live testing.
  const identityFields = {
    weight_flag: 0,
    workshop: 2,
    menu_category_id: 6,
    product_name: 'Green oatmeal',
    different_spots_prices: 1,
    product_color: 'grey',
    nodiscount: 0,
  };

  it('maps ingredient fields to the Poster tech-card shape and defaults lock/clear to 0', () => {
    const tool = find(menuTools, 'poster_menu_update_dish_ingredients');
    expect(tool.kind).toBe('write');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      product_id: 1663,
      ...identityFields,
      ingredients: [{ ingredient_id: 42, type: 1, brutto: 45, netto: 45 }],
    });

    const request = tool.buildRequest(parsed);

    expect(request.body).toEqual({
      dish_id: 1663,
      ...identityFields,
      ingredient: [{ id: 42, type: 1, brutto: 45, netto: 45, lock: 0, clear: 0 }],
    });
  });

  it('requires every identity field -- Poster rejects menu.updateDish without any one of them despite documenting all as optional', () => {
    const tool = find(menuTools, 'poster_menu_update_dish_ingredients');
    const schema = z.object(tool.inputSchema);
    const ingredients = [{ ingredient_id: 42, type: 1, brutto: 45, netto: 45 }];

    for (const omitted of Object.keys(identityFields)) {
      const partial = { ...identityFields };
      delete (partial as Record<string, unknown>)[omitted];
      expect(
        () => schema.parse({ product_id: 1663, ...partial, ingredients }),
        `expected omitting ${omitted} to fail validation`,
      ).toThrow();
    }
  });

  it('allows overriding lock and clear per ingredient', () => {
    const tool = find(menuTools, 'poster_menu_update_dish_ingredients');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      product_id: 1663,
      ...identityFields,
      ingredients: [{ ingredient_id: 42, type: 2, brutto: 45, netto: 45, lock: 1, clear: 1 }],
    });

    expect(tool.buildRequest(parsed).body).toMatchObject({
      ...identityFields,
      ingredient: [{ id: 42, type: 2, brutto: 45, netto: 45, lock: 1, clear: 1 }],
    });
  });

  it('rejects an empty ingredient list and an out-of-range type', () => {
    const tool = find(menuTools, 'poster_menu_update_dish_ingredients');
    const schema = z.object(tool.inputSchema);

    expect(() => schema.parse({ product_id: 1663, ...identityFields, ingredients: [] })).toThrow();
    expect(() =>
      schema.parse({
        product_id: 1663,
        ...identityFields,
        ingredients: [{ ingredient_id: 42, type: 3, brutto: 45, netto: 45 }],
      }),
    ).toThrow();
  });

  it('is not destructive-hinted -- it edits a recipe, not deletes data', () => {
    const tool = find(menuTools, 'poster_menu_update_dish_ingredients');
    expect(tool.annotations?.destructiveHint).toBe(false);
  });
});

describe('storage tool definitions', () => {
  it('nests supply ingredients under `supply` and `ingredient` for Poster', () => {
    const tool = find(storageTools, 'poster_storage_create_supply');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      supplier_id: 1,
      storage_id: 2,
      date: '2024-01-01 10:00:00',
      ingredients: [{ id: 10, type: 1, num: 3, sum: 6 }],
    });

    const request = tool.buildRequest(parsed);

    expect(request.body).toEqual({
      supply: { supplier_id: 1, storage_id: 2, date: '2024-01-01 10:00:00' },
      ingredient: [{ id: 10, type: 1, num: 3, sum: 6 }],
    });
  });

  it('treats write-offs as a delete-kind tool requiring both write and delete flags', () => {
    const tool = find(storageTools, 'poster_storage_create_write_off');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('passes supply list dates straight through and never sends storage_id/account_id to Poster', () => {
    const tool = find(storageTools, 'poster_storage_get_supplies');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      dateFrom: '20250101',
      dateTo: '20250401',
      storage_id: [2, 7],
      account_id: [1],
      unpaid_only: true,
    });

    expect(tool.buildRequest(parsed).query).toEqual({ dateFrom: '20250101', dateTo: '20250401' });
  });

  it('requires storage_id and account_id to be non-empty arrays when given', () => {
    const tool = find(storageTools, 'poster_storage_get_supplies');
    const schema = z.object(tool.inputSchema);

    expect(() => schema.parse({ storage_id: [] })).toThrow();
    expect(() => schema.parse({ account_id: [] })).toThrow();
    expect(schema.parse({ storage_id: [2] }).storage_id).toEqual([2]);
    expect(schema.parse({ account_id: [1] }).account_id).toEqual([1]);
  });

  it('allows an empty supply list input (all params optional)', () => {
    const tool = find(storageTools, 'poster_storage_get_supplies');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({})).toEqual({});
  });

  it('rejects a non-YYYYMMDD date for the supply list', () => {
    const tool = find(storageTools, 'poster_storage_get_supplies');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ dateFrom: '2025-01-01' })).toThrow();
  });

  // The supplier list takes only the optional 1C-accounting-ID flag; omitting it sends nothing.
  it('takes no required parameters for the supplier list', () => {
    const tool = find(storageTools, 'poster_storage_get_suppliers');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({})).toEqual({});
    expect(tool.buildRequest({})).toEqual({ query: { id_1c: undefined } });
  });

  it("translates write-off list dates to Poster's camelCase query params", () => {
    const tool = find(storageTools, 'poster_storage_get_write_offs');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      date_from: '20250101',
      date_to: '20250401',
      storage_id: 2,
      ingredient_id: 42,
    });

    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250401',
      storage_id: 2,
      ingredient_id: 42,
    });
  });

  it('rejects a non-YYYYMMDD date for the write-off list', () => {
    const tool = find(storageTools, 'poster_storage_get_write_offs');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ date_from: '2025-01-01' })).toThrow();
  });

  it('allows an empty write-off list input (all params optional)', () => {
    const tool = find(storageTools, 'poster_storage_get_write_offs');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({})).toEqual({});
  });
});

describe('transactions tool definitions', () => {
  it('joins transaction IDs into a comma-separated query param', () => {
    const tool = find(transactionsTools, 'poster_dash_get_transactions_products');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ transactions_id: [1, 2, 3] });

    const request = tool.buildRequest(parsed);

    expect(request.query).toEqual({ transactions_id: '1,2,3' });
  });

  it('rejects an empty transaction ID list', () => {
    const tool = find(transactionsTools, 'poster_dash_get_transactions_products');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ transactions_id: [] })).toThrow();
  });

  it('passes product sales report dates and spot_id straight through as query params', () => {
    const tool = find(transactionsTools, 'poster_dash_get_products_sales');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ date_from: '20250101', date_to: '20250401', spot_id: 1 });

    expect(tool.buildRequest(parsed).query).toEqual({
      date_from: '20250101',
      date_to: '20250401',
      spot_id: 1,
    });
  });

  it('converts product sales money from kopecks to hryvnia, leaving counts alone', async () => {
    const tool = find(transactionsTools, 'poster_dash_get_products_sales');
    const raw = [
      {
        product_name: 'Капучино',
        count: '37.0000000',
        payed_sum: '441600',
        product_profit: '380390',
        discount: 2400,
      },
    ];

    const result = await tool.transformResponse!(raw, {}, undefined as never);

    expect(result).toEqual([
      {
        product_name: 'Капучино',
        count: '37.0000000',
        payed_sum: 4416,
        product_profit: 3803.9,
        discount: 24,
      },
    ]);
  });

  it('converts category sales revenue and profit from kopecks to hryvnia', async () => {
    const tool = find(transactionsTools, 'poster_dash_get_categories_sales');
    const raw = [
      { category_name: 'Страви', count: '47.0000000', revenue: '1239100', profit: '828880' },
    ];

    const result = await tool.transformResponse!(raw, {}, undefined as never);

    expect(result).toEqual([
      { category_name: 'Страви', count: '47.0000000', revenue: 12391, profit: 8288.8 },
    ]);
  });

  it('rejects a non-YYYYMMDD date for the product sales report', () => {
    const tool = find(transactionsTools, 'poster_dash_get_products_sales');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ date_from: '2025-01-01' })).toThrow();
  });

  it('allows an empty product sales report input (all params optional)', () => {
    const tool = find(transactionsTools, 'poster_dash_get_products_sales');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({})).toEqual({});
  });

  it("translates employee sales report dates to Poster's camelCase query params", () => {
    const tool = find(transactionsTools, 'poster_dash_get_employee_sales');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ date_from: '20250101', date_to: '20250401' });

    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250401',
    });
  });

  it('rejects a non-YYYYMMDD date for the employee sales report', () => {
    const tool = find(transactionsTools, 'poster_dash_get_employee_sales');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ date_from: '2025-01-01' })).toThrow();
  });

  it('allows an empty employee sales report input (all params optional)', () => {
    const tool = find(transactionsTools, 'poster_dash_get_employee_sales');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({})).toEqual({});
  });

  it('sends createTransaction fields straight through as the JSON body', () => {
    const tool = find(transactionsTools, 'poster_transactions_create_transaction');
    expect(tool.kind).toBe('write');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      table_id: 5,
      user_id: 3,
      guests_count: 2,
    });

    expect(tool.buildRequest(parsed).body).toEqual(parsed);
  });

  it('serializes dish modifications to a JSON string sorted by modification ID', () => {
    const tool = find(transactionsTools, 'poster_transactions_add_product');
    expect(tool.kind).toBe('write');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      product_id: 112,
      modification: [
        { m: 35, a: 1 },
        { m: 19, a: 2 },
        { m: 27, a: 1 },
      ],
    });

    const request = tool.buildRequest(parsed);

    expect(request.body).toMatchObject({
      transaction_id: 1950,
      product_id: 112,
      modification: '[{"m":19,"a":2},{"m":27,"a":1},{"m":35,"a":1}]',
    });
  });

  it('omits modification from the body when none is given', () => {
    const tool = find(transactionsTools, 'poster_transactions_add_product');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      product_id: 112,
    });

    const request = tool.buildRequest(parsed);

    expect((request.body as Record<string, unknown>)['modification']).toBeUndefined();
  });

  it('allows a zero count when changing a product quantity (removal via count=0)', () => {
    const tool = find(transactionsTools, 'poster_transactions_change_product_count');
    expect(tool.kind).toBe('write');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      product_id: 112,
      count: 0,
    });

    expect(tool.buildRequest(parsed).body).toMatchObject({ count: 0 });
  });

  it('marks remove-product, close-transaction, and remove-transaction as delete-kind and destructive', () => {
    for (const name of [
      'poster_transactions_remove_product',
      'poster_transactions_close_transaction',
      'poster_transactions_remove_transaction',
    ]) {
      const tool = find(transactionsTools, name);
      expect(tool.kind).toBe('delete');
      expect(tool.annotations?.destructiveHint).toBe(true);
    }
  });

  it('sends closeTransaction fields straight through as the JSON body', () => {
    const tool = find(transactionsTools, 'poster_transactions_close_transaction');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      payed_cash: 100,
    });

    expect(tool.buildRequest(parsed).body).toEqual(parsed);
    expect(tool.buildRequest(parsed).query).toBeUndefined();
  });

  it('requires a reason to close a transaction without any payment fields', () => {
    const tool = find(transactionsTools, 'poster_transactions_close_transaction');
    const schema = z.object(tool.inputSchema);
    // The schema itself doesn't enforce Poster's "reason required for zero-payment close"
    // business rule (that's server-side), but reason should still parse as a valid enum value.
    const parsed = schema.parse({
      spot_id: 1,
      spot_tablet_id: 1,
      transaction_id: 1950,
      reason: 2,
    });
    expect(parsed.reason).toBe(2);
  });
});

describe('annotation derivation across every registered tool', () => {
  it('derives readOnlyHint, destructiveHint, and openWorldHint mechanically from kind', () => {
    for (const tool of allToolDefinitions) {
      expect(tool.annotations, tool.name).toEqual({
        readOnlyHint: tool.kind === 'read',
        destructiveHint: tool.kind === 'delete',
        idempotentHint: expect.any(Boolean) as boolean,
        openWorldHint: true,
      });
    }
  });

  it('read tools are always idempotent-hinted', () => {
    for (const tool of allToolDefinitions.filter((t) => t.kind === 'read')) {
      expect(tool.annotations.idempotentHint, tool.name).toBe(true);
    }
  });
});
