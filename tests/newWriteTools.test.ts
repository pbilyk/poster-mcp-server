import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { describe, expect, it } from 'vitest';
import { clientsTools } from '../src/tools/clients.js';
import { financeTools } from '../src/tools/finance.js';
import { storageTools } from '../src/tools/storage.js';
import { menuTools } from '../src/tools/menu.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(defs: readonly ErasedToolDefinition[], name: string): ErasedToolDefinition {
  const def = defs.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('menu category CRUD tools', () => {
  it('creates a category with a required name and optional properties in the body', () => {
    const tool = find(menuTools, 'poster_menu_create_category');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.createCategory');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    const parsed = schema.parse({ category_name: 'Pizza', category_color: 'red' });
    expect(tool.buildRequest(parsed).body).toEqual({
      category_name: 'Pizza',
      category_color: 'red',
    });
  });

  it('rejects a color outside the Poster palette', () => {
    const tool = find(menuTools, 'poster_menu_create_category');
    expect(() =>
      z.object(tool.inputSchema).parse({ category_name: 'Pizza', category_color: 'magenta' }),
    ).toThrow();
  });

  it('updates a category by required category_id', () => {
    const tool = find(menuTools, 'poster_menu_update_category');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.updateCategory');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ category_name: 'Pizza' })).toThrow();

    const parsed = schema.parse({ category_id: 34, category_name: 'Pizza' });
    expect(tool.buildRequest(parsed).body).toEqual({ category_id: 34, category_name: 'Pizza' });
  });

  it('removes a category as a delete-kind (destructive) tool', () => {
    const tool = find(menuTools, 'poster_menu_remove_category');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('menu.removeCategory');

    const parsed = z.object(tool.inputSchema).parse({ category_id: 52 });
    expect(tool.buildRequest(parsed).body).toEqual({ category_id: 52 });
  });
});

describe('customer group CRUD tools', () => {
  it('creates a group requiring name, loyalty type, and percentage', () => {
    const tool = find(clientsTools, 'poster_clients_create_group');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('clients.createGroup');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ client_groups_name: 'Regulars' })).toThrow();

    const parsed = schema.parse({
      client_groups_name: 'Regulars',
      loyalty_type: 2,
      client_groups_discount: 10,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      client_groups_name: 'Regulars',
      loyalty_type: 2,
      client_groups_discount: 10,
    });
  });

  it('updates a group by required client_groups_id with partial fields', () => {
    const tool = find(clientsTools, 'poster_clients_update_group');
    expect(tool.posterMethod).toBe('clients.updateGroup');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ client_groups_name: 'VIP' })).toThrow();

    const parsed = schema.parse({ client_groups_id: 5, client_groups_discount: 15 });
    expect(tool.buildRequest(parsed).body).toEqual({
      client_groups_id: 5,
      client_groups_discount: 15,
    });
  });

  it('removes a group as a delete-kind tool (unrecoverable per Poster docs)', () => {
    const tool = find(clientsTools, 'poster_clients_remove_group');
    expect(tool.kind).toBe('delete');
    expect(tool.posterMethod).toBe('clients.removeGroup');
    const parsed = z.object(tool.inputSchema).parse({ group_id: 6 });
    expect(tool.buildRequest(parsed).body).toEqual({ group_id: 6 });
  });
});

describe('finance write tools', () => {
  it('records an expenditure with type, category, date, and account/amount', () => {
    const tool = find(financeTools, 'poster_finance_create_transaction');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.createTransactions');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    const parsed = schema.parse({
      type: 0,
      category: 7,
      date: '2025-01-15 12:00:00',
      account_from: 1,
      amount_from: 250.5,
      comment: 'Utility bill',
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      type: 0,
      category: 7,
      date: '2025-01-15 12:00:00',
      account_from: 1,
      amount_from: 250.5,
      comment: 'Utility bill',
    });
  });

  it('rejects an unknown finance transaction type', () => {
    const tool = find(financeTools, 'poster_finance_create_transaction');
    expect(() =>
      z.object(tool.inputSchema).parse({ type: 5, category: 7, date: '2025-01-15 12:00:00' }),
    ).toThrow();
  });

  it('creates an account with name, currency, and type', () => {
    const tool = find(financeTools, 'poster_finance_create_account');
    expect(tool.posterMethod).toBe('finance.createAccount');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ account_name: 'Safe' })).toThrow();

    const parsed = schema.parse({ account_name: 'Safe', currency_id: 1, type: 3 });
    expect(tool.buildRequest(parsed).body).toEqual({
      account_name: 'Safe',
      currency_id: 1,
      type: 3,
    });
  });

  it('creates a finance category with income/expenditure validity flags', () => {
    const tool = find(financeTools, 'poster_finance_create_category');
    expect(tool.posterMethod).toBe('finance.createCategory');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ category_name: 'Utilities' })).toThrow();

    const parsed = schema.parse({
      category_name: 'Utilities',
      category_parent: 0,
      operations_in: 0,
      operations_out: 1,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      category_name: 'Utilities',
      category_parent: 0,
      operations_in: 0,
      operations_out: 1,
    });
  });
});

describe('storage write tools', () => {
  it("nests transfer fields under `moving` and `ingredient` using Poster's body keys", () => {
    const tool = find(storageTools, 'poster_storage_create_moving');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createMoving');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ from_storage_id: 1, to_storage_id: 2 })).toThrow();

    const parsed = schema.parse({
      date: '2025-01-15 10:00:00',
      from_storage_id: 1,
      to_storage_id: 2,
      ingredients: [{ id: 138, type: 4, num: 3, sum: 6 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      moving: { date: '2025-01-15 10:00:00', from_storage: 1, to_storage: 2, comment: undefined },
      ingredient: [{ id: 138, type: 4, num: 3, sum: 6 }],
    });
  });

  it('rejects a transfer ingredient type outside 1/4/5', () => {
    const tool = find(storageTools, 'poster_storage_create_moving');
    expect(() =>
      z.object(tool.inputSchema).parse({
        date: '2025-01-15 10:00:00',
        from_storage_id: 1,
        to_storage_id: 2,
        ingredients: [{ id: 138, type: 2, num: 3, sum: 6 }],
      }),
    ).toThrow();
  });

  it('creates a manufacture with date, storage, and produced dishes/prepacks', () => {
    const tool = find(storageTools, 'poster_storage_create_manufacture');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createManufacture');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ storage_id: 1 })).toThrow();

    const parsed = schema.parse({
      date: '2025-01-15 11:00:00',
      storage_id: 1,
      products: [{ id: 64, type: 1, num: 3 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      date: '2025-01-15 11:00:00',
      storage_id: 1,
      products: [{ id: 64, type: 1, num: 3 }],
    });
  });
});

describe('menu product/dish create+remove tools', () => {
  it('creates a simple product with prices in minor units, pinned to modifications: 0', () => {
    const tool = find(menuTools, 'poster_menu_create_product');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.createProduct');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ product_name: 'Donut' })).toThrow();

    const parsed = schema.parse({
      product_name: 'Donut',
      menu_category_id: 3,
      workshop: 1,
      color: 'red',
      cost: 2000,
      price: 3000,
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      product_name: 'Donut',
      menu_category_id: 3,
      workshop: 1,
      color: 'red',
      cost: 2000,
      price: 3000,
      modifications: 0,
    });
  });

  it('allows menu_category_id 0 (Home Screen) but rejects negatives', () => {
    const tool = find(menuTools, 'poster_menu_create_product');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({ product_name: 'X', menu_category_id: 0 }).menu_category_id).toBe(0);
    expect(() => schema.parse({ product_name: 'X', menu_category_id: -1 })).toThrow();
  });

  it('removes a product as a delete-kind tool', () => {
    const tool = find(menuTools, 'poster_menu_remove_product');
    expect(tool.kind).toBe('delete');
    expect(tool.posterMethod).toBe('menu.removeProduct');
    const parsed = z.object(tool.inputSchema).parse({ product_id: 48 });
    expect(tool.buildRequest(parsed).body).toEqual({ product_id: 48 });
  });

  it('creates a dish mapping tech-card ingredients to Poster ingredient shape', () => {
    const tool = find(menuTools, 'poster_menu_create_dish');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.createDish');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ menu_category_id: 151 })).toThrow();

    const parsed = schema.parse({
      product_name: 'Soup',
      menu_category_id: 151,
      workshop: 4,
      price: { '1': 5500 },
      ingredients: [{ ingredient_id: 813, type: 1, brutto: 10, netto: 10 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      product_name: 'Soup',
      menu_category_id: 151,
      workshop: 4,
      price: { '1': 5500 },
      ingredient: [{ id: 813, type: 1, brutto: 10, netto: 10, lock: 0 }],
    });
  });

  it('removes a dish by dish_id as a delete-kind tool', () => {
    const tool = find(menuTools, 'poster_menu_remove_dish');
    expect(tool.kind).toBe('delete');
    expect(tool.posterMethod).toBe('menu.removeDish');
    const parsed = z.object(tool.inputSchema).parse({ dish_id: 925 });
    expect(tool.buildRequest(parsed).body).toEqual({ dish_id: 925 });
  });
});

describe('prepack write tools', () => {
  it("creates a prepack matching Poster's docs example body (prep-step flags included)", () => {
    const tool = find(menuTools, 'poster_menu_create_prepack');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.createPrepack');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ product_name: 'Pickled mushrooms' })).toThrow();

    const parsed = schema.parse({
      product_name: 'Pickled mushrooms',
      ingredients: [{ ingredient_id: 88, type: 1, brutto: 3, netto: 6, stew: 1 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      product_name: 'Pickled mushrooms',
      ingredient: [
        {
          id: 88,
          type: 1,
          brutto: 3,
          netto: 6,
          lock: 0,
          clear: 0,
          cook: 0,
          fry: 0,
          stew: 1,
          bake: 0,
        },
      ],
    });
  });

  it('allows a prepack tech card to contain another prepack (type 2)', () => {
    const tool = find(menuTools, 'poster_menu_create_prepack');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({
      product_name: 'Broth base',
      ingredients: [{ ingredient_id: 269, type: 2, brutto: 500, netto: 500 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      product_name: 'Broth base',
      ingredient: [
        {
          id: 269,
          type: 2,
          brutto: 500,
          netto: 500,
          lock: 0,
          clear: 0,
          cook: 0,
          fry: 0,
          stew: 0,
          bake: 0,
        },
      ],
    });
    expect(() =>
      schema.parse({
        product_name: 'Broth base',
        ingredients: [{ ingredient_id: 269, type: 3, brutto: 500, netto: 500 }],
      }),
    ).toThrow();
  });

  it('updates a prepack requiring product_id, product_name, and the full ingredient list', () => {
    const tool = find(menuTools, 'poster_menu_update_prepack');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('menu.updatePrepack');
    const schema = z.object(tool.inputSchema);
    expect(() =>
      schema.parse({
        product_id: 269,
        ingredients: [{ ingredient_id: 75, type: 1, brutto: 1, netto: 1 }],
      }),
    ).toThrow();

    const parsed = schema.parse({
      product_id: 919,
      product_name: 'Pancakes',
      ingredients: [{ ingredient_id: 88, type: 1, brutto: 3, netto: 6, stew: 1 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      prepack_id: 919,
      product_name: 'Pancakes',
      ingredient: [
        {
          id: 88,
          type: 1,
          brutto: 3,
          netto: 6,
          lock: 0,
          clear: 0,
          cook: 0,
          fry: 0,
          stew: 1,
          bake: 0,
        },
      ],
    });
  });

  it('removes a prepack as a delete-kind tool, sending the ID as prepack_id', () => {
    const tool = find(menuTools, 'poster_menu_remove_prepack');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('menu.removePrepack');
    const parsed = z.object(tool.inputSchema).parse({ product_id: 269 });
    expect(tool.buildRequest(parsed).body).toEqual({ prepack_id: 269 });
  });
});

describe('remaining clients write tools', () => {
  it('bulk-creates customers, sending the array as the body', () => {
    const tool = find(clientsTools, 'poster_clients_create_clients');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('clients.createClients');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ clients: [] })).toThrow();

    const parsed = schema.parse({
      clients: [{ client_name: 'Amy Fowler', client_groups_id_client: 7 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual([
      { client_name: 'Amy Fowler', client_groups_id_client: 7 },
    ]);
  });

  it('bulk-removes customers by ids as a delete-kind tool', () => {
    const tool = find(clientsTools, 'poster_clients_remove_clients');
    expect(tool.kind).toBe('delete');
    expect(tool.posterMethod).toBe('clients.removeClients');
    const parsed = z.object(tool.inputSchema).parse({ ids: [1, 2] });
    expect(tool.buildRequest(parsed).body).toEqual({ ids: [1, 2] });
  });

  it('tops up an e-wallet with a required top-up method', () => {
    const tool = find(clientsTools, 'poster_clients_add_ewallet_payment');
    expect(tool.posterMethod).toBe('clients.addEWalletPayment');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ client_id: 1, amount: 200 })).toThrow();

    const parsed = schema.parse({ client_id: 1, transaction_id: 9, amount: 200, type: 1 });
    expect(tool.buildRequest(parsed).body).toEqual({
      client_id: 1,
      transaction_id: 9,
      amount: 200,
      type: 1,
    });
  });

  it('withdraws from an e-wallet (Poster method addEWalletTransaction)', () => {
    const tool = find(clientsTools, 'poster_clients_withdraw_ewallet');
    expect(tool.posterMethod).toBe('clients.addEWalletTransaction');
    const parsed = z.object(tool.inputSchema).parse({ client_id: 1, amount: 200 });
    expect(tool.buildRequest(parsed).body).toEqual({ client_id: 1, amount: 200 });
  });

  it('adjusts total purchase sum, allowing negative counts for write-off', () => {
    const tool = find(clientsTools, 'poster_clients_change_payed_sum');
    expect(tool.posterMethod).toBe('clients.changeClientPayedSum');
    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ client_id: 50, count: -20 });
    expect(parsed.count).toBe(-20);
    expect(tool.buildRequest(parsed).body).toEqual({ client_id: 50, count: -20 });
  });
});

describe('remaining menu and storage write tools', () => {
  it('creates an ingredient with a required kg/p/l unit', () => {
    const tool = find(menuTools, 'poster_menu_create_ingredient');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('menu.createIngredient');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ ingredient_name: 'Strawberry', category_id: 4 })).toThrow();
    expect(() =>
      schema.parse({ ingredient_name: 'Strawberry', category_id: 4, type: 'oz' }),
    ).toThrow();

    const parsed = schema.parse({ ingredient_name: 'Strawberry', category_id: 4, type: 'p' });
    expect(tool.buildRequest(parsed).body).toEqual({
      ingredient_name: 'Strawberry',
      category_id: 4,
      type: 'p',
    });
  });

  it("updates a write-off using Poster's nested write_off/ingredient body", () => {
    const tool = find(storageTools, 'poster_storage_update_write_off');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.updateWriteOff');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ write_off_id: 56 })).toThrow();

    const parsed = schema.parse({
      write_off_id: 56,
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      ingredients: [{ id: 138, type: 1, weight: 3 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      write_off: { id: 56, storage_id: 1, date: '2025-01-15 10:00:00', reason_id: undefined },
      ingredient: [{ id: 138, type: 1, weight: 3 }],
      reason_id: undefined,
    });
  });

  // Poster prices write-off lines itself from stock cost -- there is no per-line sum parameter,
  // so one passed by a caller must not reach the body dressed up as if Poster honored it.
  it('drops a per-line sum from write-off lines instead of forwarding it', () => {
    const tool = find(storageTools, 'poster_storage_update_write_off');
    const parsed = z.object(tool.inputSchema).parse({
      write_off_id: 56,
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      ingredients: [{ id: 138, type: 1, weight: 3, sum: 6 }],
    });
    const body = tool.buildRequest(parsed).body as { ingredient: Record<string, unknown>[] };
    expect(body.ingredient[0]).not.toHaveProperty('sum');
  });

  it('carries optional packing/reason on write-off lines and a record-level reason_id', () => {
    const tool = find(storageTools, 'poster_storage_create_write_off');
    expect(tool.kind).toBe('delete');
    const parsed = z.object(tool.inputSchema).parse({
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      reason_id: 4,
      ingredients: [{ id: 138, type: 3, weight: 3, packing: 2, reason: 'spoiled' }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      write_off: { storage_id: 1, date: '2025-01-15 10:00:00', reason_id: 4 },
      ingredient: [{ id: 138, type: 3, weight: 3, packing: 2, reason: 'spoiled' }],
      reason_id: 4,
    });
  });
});

describe('supply line pricing (sum is per unit, not per line)', () => {
  const supplyToolNames = ['poster_storage_create_supply', 'poster_storage_update_supply'] as const;

  function parseSupply(name: string, ingredients: unknown[]): Record<string, unknown>[] {
    const tool = find(storageTools, name);
    const parsed = z.object(tool.inputSchema).parse({
      supply_id: 51,
      supplier_id: 1,
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      ingredients,
    });
    const body = tool.buildRequest(parsed).body as { ingredient: Record<string, unknown>[] };
    return body.ingredient;
  }

  for (const name of supplyToolNames) {
    it(`${name} passes an explicit per-unit sum through untouched`, () => {
      expect(parseSupply(name, [{ id: 138, type: 4, num: 3, sum: 6 }])).toEqual([
        { id: 138, type: 4, num: 3, sum: 6, packing: undefined, tax_id: undefined },
      ]);
    });

    it(`${name} divides total_cost by num into a per-unit sum`, () => {
      expect(parseSupply(name, [{ id: 138, type: 4, num: 4, total_cost: 18 }])[0]).toMatchObject({
        sum: 4.5,
      });
      // A total that doesn't divide evenly is rounded to 4 places, not to whole cents.
      expect(parseSupply(name, [{ id: 138, type: 4, num: 3, total_cost: 100 }])[0]).toMatchObject({
        sum: 33.3333,
      });
    });

    it(`${name} never forwards total_cost as its own key`, () => {
      expect(
        parseSupply(name, [{ id: 138, type: 4, num: 4, total_cost: 18 }])[0],
      ).not.toHaveProperty('total_cost');
    });

    it(`${name} requires exactly one of sum or total_cost per line`, () => {
      expect(() => parseSupply(name, [{ id: 138, type: 4, num: 3 }])).toThrow();
      expect(() =>
        parseSupply(name, [{ id: 138, type: 4, num: 3, sum: 6, total_cost: 18 }]),
      ).toThrow();
    });

    it(`${name} rejects a supply line type outside Poster's documented 1/4/5`, () => {
      expect(() => parseSupply(name, [{ id: 138, type: 2, num: 3, sum: 6 }])).toThrow();
    });
  }

  it('creates a supply nesting supply/ingredient, with comment sent as supply_comment', () => {
    const tool = find(storageTools, 'poster_storage_create_supply');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createSupply');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ supplier_id: 1, storage_id: 1 })).toThrow();

    const parsed = schema.parse({
      supplier_id: 1,
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      comment: 'weekly delivery',
      account_id: 10,
      ingredients: [{ id: 138, type: 1, num: 3, sum: 6, packing: 2, tax_id: 5 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      supply: {
        supplier_id: 1,
        storage_id: 1,
        date: '2025-01-15 10:00:00',
        supply_comment: 'weekly delivery',
        account_id: 10,
      },
      ingredient: [{ id: 138, type: 1, num: 3, sum: 6, packing: 2, tax_id: 5 }],
    });
  });

  it('updates a supply by supply_id, requiring supplier/storage/date even when unchanged', () => {
    const tool = find(storageTools, 'poster_storage_update_supply');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.updateSupply');
    const schema = z.object(tool.inputSchema);
    expect(() =>
      schema.parse({ supply_id: 51, ingredients: [{ id: 138, type: 4, num: 3, sum: 6 }] }),
    ).toThrow();

    const parsed = schema.parse({
      supply_id: 51,
      supplier_id: 1,
      storage_id: 1,
      date: '2025-01-15 10:00:00',
      ingredients: [{ id: 138, type: 4, num: 3, sum: 6 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      supply: {
        supply_id: 51,
        supplier_id: 1,
        storage_id: 1,
        date: '2025-01-15 10:00:00',
        supply_comment: undefined,
        account_id: undefined,
      },
      ingredient: [{ id: 138, type: 4, num: 3, sum: 6, packing: undefined, tax_id: undefined }],
    });
  });
});

describe('supplier tools', () => {
  it('creates a supplier requiring only a name', () => {
    const tool = find(storageTools, 'poster_storage_create_supplier');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createSupplier');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ supplier_name: '' })).toThrow();

    const parsed = schema.parse({ supplier_name: 'Volodymyr' });
    expect(tool.buildRequest(parsed).body).toEqual({
      supplier_name: 'Volodymyr',
      supplier_adress: undefined,
      supplier_phone: undefined,
      supplier_code: undefined,
      supplier_tin: undefined,
      supplier_comment: undefined,
    });
  });

  // Poster's own body key is misspelled `supplier_adress`; we take the correct spelling and
  // translate, so a caller writing the obvious thing doesn't silently lose the address.
  it("maps supplier_address onto Poster's misspelled supplier_adress key", () => {
    const tool = find(storageTools, 'poster_storage_create_supplier');
    const parsed = z.object(tool.inputSchema).parse({
      supplier_name: 'Volodymyr',
      supplier_address: 'Nezalezhnosti st.',
      supplier_phone: '+380671234567',
      supplier_code: '32855961',
      supplier_tin: '6449013711',
      supplier_comment: 'Wine',
    });
    const body = tool.buildRequest(parsed).body as Record<string, unknown>;
    expect(body.supplier_adress).toBe('Nezalezhnosti st.');
    expect(body).not.toHaveProperty('supplier_address');
    // A leading "+" survives: Poster documents these as integers but stores strings.
    expect(body.supplier_phone).toBe('+380671234567');
  });

  it('passes the optional id_1c flag through on the suppliers list', () => {
    const tool = find(storageTools, 'poster_storage_get_suppliers');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getSuppliers');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({})).query).toEqual({
      id_1c: undefined,
    });
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({ id_1c: true })).query).toEqual({
      id_1c: true,
    });
  });
});

describe('tax group tools', () => {
  it('lists taxes with no parameters and reads one by tax_id', () => {
    const list = find(financeTools, 'poster_finance_get_taxes');
    expect(list.kind).toBe('read');
    expect(list.posterMethod).toBe('finance.getTaxes');
    expect(list.httpMethod).toBe('GET');
    expect(list.buildRequest(z.object(list.inputSchema).parse({}))).toEqual({});

    const one = find(financeTools, 'poster_finance_get_tax');
    expect(one.kind).toBe('read');
    expect(one.posterMethod).toBe('finance.getTax');
    const schema = z.object(one.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(one.buildRequest(schema.parse({ tax_id: 3 })).query).toEqual({ tax_id: 3 });
  });

  it('creates a tax requiring name, value, and type', () => {
    const tool = find(financeTools, 'poster_finance_create_tax');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.createTax');
    // A GET here would put the tax name and rate into a query string.
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ name: 'VAT 20%' })).toThrow();
    expect(() => schema.parse({ name: 'VAT 20%', value: 20 })).toThrow();

    const parsed = schema.parse({ name: 'VAT 20%', value: 20, type: 3, fiscal: 1 });
    expect(tool.buildRequest(parsed).body).toEqual({
      name: 'VAT 20%',
      value: 20,
      type: 3,
      fiscal: 1,
    });
  });

  // fiscal drives fiscal-printer behavior, so anything but 0/1 must be refused outright rather
  // than coerced into a truthy value. '1' is the exception: Poster's own docs write these values
  // as strings, and string -> number is lossless here, unlike true/'yes'/''.
  it('rejects a fiscal flag other than 0 or 1 on both create and update', () => {
    const cases = [
      ['poster_finance_create_tax', { name: 'VAT', value: 20, type: 3 }],
      ['poster_finance_update_tax', { tax_id: 1 }],
    ] as const;
    for (const [name, base] of cases) {
      const schema = z.object(find(financeTools, name).inputSchema);
      for (const fiscal of [2, true, 'yes', '', '1.5', null]) {
        expect(() => schema.parse({ ...base, fiscal })).toThrow();
      }
      expect(schema.parse({ ...base, fiscal: '1' }).fiscal).toBe(1);
      expect(schema.parse({ ...base, fiscal: '0' }).fiscal).toBe(0);
    }
  });

  // `value` decides what customers are charged, so it gets the same strictness as `fiscal`:
  // z.coerce would have turned null/''/' '/false/[] into 0 -- a live 0% tax group -- and true
  // into 1. An LLM passing `value: null` to mean "leave the rate alone" must be refused, not
  // silently write a 0% rate. `fiscal_program` addresses a fiscal printer and 0 is Poster's
  // meaningful default, so junk must not be indistinguishable from a deliberate reset either.
  it('refuses non-numeric junk for value and fiscal_program on both create and update', () => {
    const cases = [
      ['poster_finance_create_tax', { name: 'VAT', type: 3 }],
      ['poster_finance_update_tax', { tax_id: 1 }],
    ] as const;
    for (const [name, base] of cases) {
      const schema = z.object(find(financeTools, name).inputSchema);
      for (const junk of [null, '', ' ', false, true, []]) {
        expect(() => schema.parse({ ...base, value: junk })).toThrow();
        expect(() => schema.parse({ ...base, value: 20, fiscal_program: junk })).toThrow();
      }
      expect(schema.parse({ ...base, value: '20', fiscal_program: '2' })).toMatchObject({
        value: 20,
        fiscal_program: 2,
      });
      expect(schema.parse({ ...base, value: 20, fiscal_program: 0 })).toMatchObject({
        value: 20,
        fiscal_program: 0,
      });
    }
  });

  // The literal-union-plus-preprocess shape (as in posterEnums.entityTypeSchema) is what lets a
  // string through without costing the JSON Schema `enum` an MCP client is actually steered by.
  it('coerces string type/fiscal while keeping the JSON Schema enum', () => {
    const tool = find(financeTools, 'poster_finance_create_tax');
    const schema = z.object(tool.inputSchema);
    expect(schema.parse({ name: 'VAT', value: '20', type: '3', fiscal: '1' })).toMatchObject({
      value: 20,
      type: 3,
      fiscal: 1,
    });
    expect(() => schema.parse({ name: 'VAT', value: 20, type: 5 })).toThrow();
    expect(() => schema.parse({ name: 'VAT', value: 20, type: '5' })).toThrow();

    const json = zodToJsonSchema(schema) as {
      properties: Record<string, { enum?: number[] }>;
    };
    expect(json.properties.type?.enum).toEqual([1, 2, 3, 4]);
    expect(json.properties.fiscal?.enum).toEqual([0, 1]);
  });

  it('updates a tax by required tax_id with every other field optional', () => {
    const tool = find(financeTools, 'poster_finance_update_tax');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.updateTax');
    expect(tool.httpMethod).toBe('POST');
    expect(tool.annotations.idempotentHint).toBe(true);
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ name: 'VAT' })).toThrow();

    expect(tool.buildRequest(schema.parse({ tax_id: 4 })).body).toEqual({ tax_id: 4 });
    const parsed = schema.parse({ tax_id: 4, value: 7, fiscal_program: 2 });
    expect(tool.buildRequest(parsed).body).toEqual({ tax_id: 4, value: 7, fiscal_program: 2 });
  });

  it('removes a tax as a delete-kind tool', () => {
    const tool = find(financeTools, 'poster_finance_remove_tax');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('finance.removeTax');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ tax_id: 9 })).body).toEqual({ tax_id: 9 });
  });

  // The doc bug: Poster's prose and its own example disagree on what `delete` means, so the
  // description must hedge rather than assert either reading.
  it('flags the read-side `delete` field as documented inconsistently', () => {
    const description = find(financeTools, 'poster_finance_get_taxes').description;
    expect(description).toContain('inconsistently');
    expect(description).toContain('not live-verified');
    // Only the existence of a `country` field is established -- its format is not.
    expect(description).not.toContain('ISO 3166');
  });
});

describe('ingredient delete tool', () => {
  it('removes an ingredient by ingredient_id as a delete-kind tool', () => {
    const tool = find(menuTools, 'poster_menu_remove_ingredient');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('menu.removeIngredient');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ ingredient_id: 12 })).body).toEqual({
      ingredient_id: 12,
    });
  });
});

// Poster soft-deletes elsewhere in this API (menu.getIngredients returns delete="1"), and neither
// endpoint's semantics are live-verified, so these hedges must survive rewording rather than be
// quietly hardened into a claim that the record is gone or that an update only patches.
describe('removal and update descriptions keep their unverified-semantics hedges', () => {
  it('hedges removal as possibly-soft and update as possibly-full-state', () => {
    expect(find(financeTools, 'poster_finance_remove_tax').description).toContain('soft delete');
    expect(find(menuTools, 'poster_menu_remove_ingredient').description).toContain('soft delete');

    const update = find(financeTools, 'poster_finance_update_tax').description;
    expect(update).toContain('not verified');
    expect(update).toContain('poster_finance_get_tax');
    expect(update).toContain('fiscal');
  });
});

describe('supply and write-off delete tools', () => {
  it('deletes a supply by supply_id as a delete-kind tool', () => {
    const tool = find(storageTools, 'poster_storage_delete_supply');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.deleteSupply');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    const parsed = schema.parse({ supply_id: 7 });
    expect(tool.buildRequest(parsed).body).toEqual({ supply_id: 7 });
  });

  it('deletes a write-off by write_off_id as a delete-kind tool', () => {
    const tool = find(storageTools, 'poster_storage_delete_write_off');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.deleteWriteOff');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    const parsed = schema.parse({ write_off_id: 60 });
    expect(tool.buildRequest(parsed).body).toEqual({ write_off_id: 60 });
  });
});
