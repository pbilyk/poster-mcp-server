import { z } from 'zod';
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
