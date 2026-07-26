import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { clientsTools } from '../src/tools/clients.js';
import { menuTools } from '../src/tools/menu.js';
import { transactionsTools } from '../src/tools/transactions.js';
import { settingsTools } from '../src/tools/settings.js';
import { storageTools } from '../src/tools/storage.js';
import { spotsTools } from '../src/tools/spots.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function findClients(name: string): ErasedToolDefinition {
  return find(clientsTools, name);
}

function find(defs: readonly ErasedToolDefinition[], name: string): ErasedToolDefinition {
  const def = defs.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('spots tool definitions', () => {
  it('lists floor sections (halls) with no parameters', () => {
    const tool = find(spotsTools, 'poster_spots_get_table_halls');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('spots.getSpotTablesHalls');
    const parsed = z.object(tool.inputSchema).parse({});
    expect(tool.buildRequest(parsed)).toEqual({});
  });

  it('lists tables filtered by spot and hall, excluding deleted by default', () => {
    const tool = find(spotsTools, 'poster_spots_get_tables');
    expect(tool.posterMethod).toBe('spots.getTableHallTables');
    const parsed = z.object(tool.inputSchema).parse({ spot_id: 1, hall_id: 3 });

    expect(tool.buildRequest(parsed).query).toEqual({
      spot_id: 1,
      hall_id: 3,
      without_deleted: 1,
    });
  });

  it('can include deleted tables when asked', () => {
    const tool = find(spotsTools, 'poster_spots_get_tables');
    const parsed = z.object(tool.inputSchema).parse({ include_deleted: true });

    expect(tool.buildRequest(parsed).query).toMatchObject({ without_deleted: 0 });
  });
});

describe('settings tool definitions', () => {
  it('fetches account settings with no parameters', () => {
    const tool = find(settingsTools, 'poster_settings_get_settings');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('settings.getAllSettings');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });
});

describe('menu ingredient and prepack read tools', () => {
  it('lists all ingredients with no parameters', () => {
    const tool = find(menuTools, 'poster_menu_get_ingredients');
    expect(tool.posterMethod).toBe('menu.getIngredients');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('fetches a single ingredient by required ingredient_id', () => {
    const tool = find(menuTools, 'poster_menu_get_ingredient');
    expect(tool.posterMethod).toBe('menu.getIngredient');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ ingredient_id: 91 })).query).toEqual({
      ingredient_id: 91,
    });
  });

  it('lists all prepacks with no parameters', () => {
    const tool = find(menuTools, 'poster_menu_get_prepacks');
    expect(tool.posterMethod).toBe('menu.getPrepacks');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('fetches a single prepack tech card by required product_id', () => {
    const tool = find(menuTools, 'poster_menu_get_prepack');
    expect(tool.posterMethod).toBe('menu.getPrepack');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ product_id: 167 })).query).toEqual({
      product_id: 167,
    });
  });
});

describe('new dash report tools', () => {
  it("translates category sales dates to Poster's camelCase query params", () => {
    const tool = find(transactionsTools, 'poster_dash_get_categories_sales');
    expect(tool.posterMethod).toBe('dash.getCategoriesSales');
    const parsed = z.object(tool.inputSchema).parse({
      date_from: '20250101',
      date_to: '20250131',
      spot_id: 1,
    });

    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250131',
      spot_id: 1,
    });
  });

  it('builds an analytics query with dimension, metric, and interval', () => {
    const tool = find(transactionsTools, 'poster_dash_get_analytics');
    expect(tool.posterMethod).toBe('dash.getAnalytics');
    const parsed = z.object(tool.inputSchema).parse({
      date_from: '20250101',
      date_to: '20250630',
      type: 'waiters',
      select: 'revenue',
      interpolate: 'month',
    });

    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250630',
      type: 'waiters',
      select: 'revenue',
      interpolate: 'month',
      id: undefined,
    });
  });

  it('rejects an unknown analytics report type', () => {
    const tool = find(transactionsTools, 'poster_dash_get_analytics');
    expect(() => z.object(tool.inputSchema).parse({ type: 'nonsense' })).toThrow();
  });

  it('fetches one order with optional history/products/delivery includes', () => {
    const tool = find(transactionsTools, 'poster_dash_get_transaction');
    expect(tool.posterMethod).toBe('dash.getTransaction');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();

    const parsed = schema.parse({ transaction_id: 330660, include_history: true });
    expect(tool.buildRequest(parsed).query).toEqual({
      transaction_id: 330660,
      include_history: true,
      include_products: undefined,
      include_delivery: undefined,
    });
  });

  it('requires a Y-m-d date range for order write-offs and passes pagination through', () => {
    const tool = find(transactionsTools, 'poster_transactions_get_order_write_offs');
    expect(tool.posterMethod).toBe('transactions.getTransactionsWriteOffs');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ date_from: '20250101', date_to: '20250131' })).toThrow();

    const parsed = schema.parse({
      date_from: '2025-01-01',
      date_to: '2025-01-31',
      per_page: 100,
      page: 2,
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      date_from: '2025-01-01',
      date_to: '2025-01-31',
      per_page: 100,
      page: 2,
    });
  });

  it('fetches the as-sold dish composition for one order line', () => {
    const tool = find(transactionsTools, 'poster_transactions_get_dish_composition');
    expect(tool.posterMethod).toBe('transactions.getTransactionDishComposition');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ transaction_id: 76 })).toThrow();

    const parsed = schema.parse({ transaction_id: 76, product_id: 82, modificator_id: 22 });
    expect(tool.buildRequest(parsed).query).toEqual({
      transaction_id: 76,
      product_id: 82,
      modificator_id: 22,
    });
  });
});

describe('new storage read tools', () => {
  it('lists storages with no parameters', () => {
    const tool = find(storageTools, 'poster_storage_get_storages');
    expect(tool.posterMethod).toBe('storage.getStorages');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it("translates transfer list dates to Poster's camelCase query params", () => {
    const tool = find(storageTools, 'poster_storage_get_moves');
    expect(tool.posterMethod).toBe('storage.getMoves');
    const parsed = z.object(tool.inputSchema).parse({
      date_from: '20250101',
      date_to: '20250131',
    });

    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250131',
    });
  });

  it('fetches one transfer by required move_id', () => {
    const tool = find(storageTools, 'poster_storage_get_move');
    expect(tool.posterMethod).toBe('storage.getMove');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ move_id: 2 })).query).toEqual({ move_id: 2 });
  });

  it('lists manufactures with optional num/offset paging', () => {
    const tool = find(storageTools, 'poster_storage_get_manufactures');
    expect(tool.posterMethod).toBe('storage.getManufactures');
    const parsed = z.object(tool.inputSchema).parse({ num: 50, offset: 100 });
    expect(tool.buildRequest(parsed).query).toEqual({ num: 50, offset: 100 });
    expect(z.object(tool.inputSchema).parse({})).toEqual({});
  });

  it('fetches one manufacture by required manufacture_id', () => {
    const tool = find(storageTools, 'poster_storage_get_manufacture');
    expect(tool.posterMethod).toBe('storage.getManufacture');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ manufacture_id: 4 })).query).toEqual({
      manufacture_id: 4,
    });
  });
});

describe('clients promotions and accumulations read tools', () => {
  it('lists promotions with no parameters', () => {
    const tool = findClients('poster_clients_get_promotions');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('clients.getPromotions');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('fetches one promotion by required promotion_id', () => {
    const tool = findClients('poster_clients_get_promotion');
    expect(tool.posterMethod).toBe('clients.getPromotion');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ promotion_id: 8 })).query).toEqual({
      promotion_id: 8,
    });
  });

  it('lists promotion accumulations with num/offset paging', () => {
    const tool = findClients('poster_clients_get_accumulations');
    expect(tool.posterMethod).toBe('clients.getClientsAccumulations');
    const parsed = z.object(tool.inputSchema).parse({ num: 50, offset: 10 });
    expect(tool.buildRequest(parsed).query).toEqual({ num: 50, offset: 10 });
  });
});

describe('storage inventory history tool', () => {
  it('lists inventory checks for a required storage_id', () => {
    const tool = find(storageTools, 'poster_storage_get_inventories');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getStorageInventories');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ storage_id: 1 })).query).toEqual({ storage_id: 1 });
  });
});

describe('single-supply detail tool', () => {
  it('fetches one supply by required supply_id', () => {
    const tool = find(storageTools, 'poster_storage_get_supply');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getSupply');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ supply_id: 46 })).query).toEqual({ supply_id: 46 });
  });

  // This endpoint's sums are already in major units, unlike getSupplies -- the transform annotates
  // line types and must leave every amount exactly as Poster sent it.
  it('annotates line types without touching any amount', async () => {
    const tool = find(storageTools, 'poster_storage_get_supply');
    const raw = {
      supply_id: '46',
      supply_sum: '6698828.90',
      ingredients: [
        {
          ingredient_id: '66',
          type: 10,
          supply_ingredient_num: '3.0000000',
          supply_ingredient_sum: '150.00',
        },
      ],
    };

    const out = (await tool.transformResponse!(raw, {}, {} as never)) as {
      supply_sum: string;
      ingredients: Record<string, unknown>[];
    };

    expect(out.supply_sum).toBe('6698828.90');
    expect(out.ingredients[0]).toMatchObject({
      type: 10,
      supply_ingredient_sum: '150.00',
      entity_kind: 'ingredient',
      supply_line_type: 4,
    });
  });
});
