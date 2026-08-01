import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { storageTools } from '../src/tools/storage.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = storageTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('storage.getReportMovement', () => {
  it('sends camelCase dates and its own near-reversed type enum', () => {
    const tool = find('poster_storage_get_report_movement');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getReportMovement');
    expect(tool.httpMethod).toBe('GET');

    const schema = z.object(tool.inputSchema);
    // Every parameter is optional: Poster defaults to the last month, all storages, all kinds.
    expect(tool.buildRequest(schema.parse({})).query).toEqual({
      dateFrom: undefined,
      dateTo: undefined,
      storage_id: undefined,
      type: undefined,
    });

    const parsed = schema.parse({
      date_from: '20250101',
      date_to: '20250131',
      storage_id: 2,
      type: 1,
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      dateFrom: '20250101',
      dateTo: '20250131',
      storage_id: 2,
      type: 1,
    });
  });

  it('accepts 1..5 for type and refuses anything outside its enum', () => {
    const schema = z.object(find('poster_storage_get_report_movement').inputSchema);
    for (const type of [1, 2, 3, 4, 5]) {
      expect(schema.parse({ type }).type).toBe(type);
    }
    expect(() => schema.parse({ type: 0 })).toThrow();
    expect(() => schema.parse({ type: 10 })).toThrow();
  });

  it('rejects a non-compact date', () => {
    const schema = z.object(find('poster_storage_get_report_movement').inputSchema);
    expect(() => schema.parse({ date_from: '2025-01-01' })).toThrow();
  });
});

describe('storage.getSupplyIngredients', () => {
  it('requires supply_id and passes it through', () => {
    const tool = find('poster_storage_get_supply_ingredients');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getSupplyIngredients');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ supply_id: 46 })).query).toEqual({ supply_id: 46 });
  });
});

describe('storage.getManufacturesWriteOffs', () => {
  it('requires a Y-m-d date range and passes pagination straight through', () => {
    const tool = find('poster_storage_get_manufactures_write_offs');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getManufacturesWriteOffs');

    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    // Poster wants Y-m-d here, not the Ymd every other storage list takes.
    expect(() => schema.parse({ date_from: '20171130', date_to: '20171130' })).toThrow();

    const parsed = schema.parse({
      date_from: '2017-11-30',
      date_to: '2017-12-01',
      per_page: 10,
      page: 5,
    });
    expect(tool.buildRequest(parsed).query).toEqual({
      date_from: '2017-11-30',
      date_to: '2017-12-01',
      per_page: 10,
      page: 5,
    });
  });

  it('caps per_page at the documented 1000', () => {
    const schema = z.object(find('poster_storage_get_manufactures_write_offs').inputSchema);
    const range = { date_from: '2017-11-30', date_to: '2017-12-01' };
    expect(schema.parse({ ...range, per_page: 1000 }).per_page).toBe(1000);
    expect(() => schema.parse({ ...range, per_page: 1001 })).toThrow();
  });
});

describe('storage.createPack', () => {
  it('posts name, unit and count as a flat body', () => {
    const tool = find('poster_storage_create_pack');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createPack');
    expect(tool.httpMethod).toBe('POST');

    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ name: 'Ящик', unit: 'kg', count: 0.5 });
    expect(tool.buildRequest(parsed).body).toEqual({ name: 'Ящик', unit: 'kg', count: 0.5 });
  });

  it('accepts only the three units Poster knows', () => {
    const schema = z.object(find('poster_storage_create_pack').inputSchema);
    for (const unit of ['kg', 'p', 'l']) {
      expect(schema.parse({ name: 'Box', unit, count: 1 }).unit).toBe(unit);
    }
    expect(() => schema.parse({ name: 'Box', unit: 'lb', count: 1 })).toThrow();
    expect(() => schema.parse({ name: 'Box', unit: 'kg', count: 0 })).toThrow();
    expect(() => schema.parse({ name: '', unit: 'kg', count: 1 })).toThrow();
  });
});

// storage/butcheries is one of Poster's newer REST endpoints: a slash path, with a per-call {id}
// segment on four of the five verbs. Both are expressed through `buildRequest`'s `path`.
describe('storage butchery tools', () => {
  const validLines = {
    from_ingredients: [{ ingredient_id: 71, storage_id: 1, count: 5 }],
    to_ingredients: [
      { ingredient_id: 87, storage_id: 1, count: 1, selfprice_percent: 40 },
      { ingredient_id: 844, storage_id: 1, count: 0.5, selfprice_percent: 60 },
    ],
  };

  it('lists butcheries on a collection path with ISO dates and pagination', () => {
    const tool = find('poster_storage_get_butcheries');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getButcheries');
    expect(tool.httpMethod).toBe('GET');

    const schema = z.object(tool.inputSchema);
    expect(tool.buildRequest(schema.parse({}))).toEqual({
      path: 'storage/butcheries',
      query: { page: undefined, perPage: undefined, dateFrom: undefined, dateTo: undefined },
    });

    const parsed = schema.parse({
      date_from: '2024-09-01T00:00Z',
      date_to: '2024-09-30T23:59Z',
      per_page: 50,
      page: 2,
    });
    expect(tool.buildRequest(parsed)).toEqual({
      path: 'storage/butcheries',
      query: {
        page: 2,
        perPage: 50,
        dateFrom: '2024-09-01T00:00Z',
        dateTo: '2024-09-30T23:59Z',
      },
    });
  });

  // These endpoints take ISO-8601, not the "YYYY-MM-DD HH:MM:SS" every older storage write wants.
  it('rejects the space-separated date format the older storage tools take', () => {
    const schema = z.object(find('poster_storage_get_butcheries').inputSchema);
    expect(() => schema.parse({ date_from: '2024-09-16 11:36:00' })).toThrow();
    expect(() => schema.parse({ date_from: '20240916' })).toThrow();
    // A bare date carries no zone, so Poster would have to guess one.
    expect(() => schema.parse({ date_from: '2024-09-16' })).toThrow();
  });

  it('reads one butchery by putting its id in the path, not the query', () => {
    const tool = find('poster_storage_get_butchery');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getButchery');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ butchery_id: 3 }))).toEqual({
      path: 'storage/butcheries/3',
    });
  });

  it('creates a butchery, translating snake_case lines into camelCase arrays', () => {
    const tool = find('poster_storage_create_butchery');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createButchery');
    expect(tool.httpMethod).toBe('POST');

    const schema = z.object(tool.inputSchema);
    const parsed = schema.parse({ date: '2024-09-16T11:36Z', comment: '', ...validLines });
    expect(tool.buildRequest(parsed)).toEqual({
      path: 'storage/butcheries',
      body: {
        date: '2024-09-16T11:36Z',
        comment: '',
        fromIngredients: [{ ingredientId: 71, storageId: 1, count: 5 }],
        toIngredients: [
          { ingredientId: 87, storageId: 1, count: 1, selfpricePercent: 40 },
          { ingredientId: 844, storageId: 1, count: 0.5, selfpricePercent: 60 },
        ],
      },
    });
  });

  // Poster answers 422/221 when the shares do not total 100, after the caller has already spent a
  // round trip on a stock-moving write. Cheaper to refuse it here.
  it('refuses result shares that do not total exactly 100 percent', () => {
    const schema = z.object(find('poster_storage_create_butchery').inputSchema);
    const base = { date: '2024-09-16T11:36Z', from_ingredients: validLines.from_ingredients };

    expect(() =>
      schema.parse({
        ...base,
        to_ingredients: [{ ingredient_id: 87, storage_id: 1, count: 1, selfprice_percent: 90 }],
      }),
    ).toThrow(/100/);
    expect(() =>
      schema.parse({
        ...base,
        to_ingredients: [
          { ingredient_id: 87, storage_id: 1, count: 1, selfprice_percent: 60 },
          { ingredient_id: 844, storage_id: 1, count: 1, selfprice_percent: 60 },
        ],
      }),
    ).toThrow(/100/);
    expect(
      schema.parse({ ...base, to_ingredients: validLines.to_ingredients }).to_ingredients,
    ).toHaveLength(2);
  });

  it('updates a butchery with PUT, id in the path and the full replacement line lists', () => {
    const tool = find('poster_storage_update_butchery');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.updateButchery');
    expect(tool.httpMethod).toBe('PUT');

    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ date: '2024-09-16T11:36Z', ...validLines })).toThrow();

    const parsed = schema.parse({ butchery_id: 1, date: '2024-09-16T11:36Z', ...validLines });
    expect(tool.buildRequest(parsed)).toEqual({
      path: 'storage/butcheries/1',
      body: {
        date: '2024-09-16T11:36Z',
        comment: undefined,
        fromIngredients: [{ ingredientId: 71, storageId: 1, count: 5 }],
        toIngredients: [
          { ingredientId: 87, storageId: 1, count: 1, selfpricePercent: 40 },
          { ingredientId: 844, storageId: 1, count: 0.5, selfpricePercent: 60 },
        ],
      },
    });
  });

  it('deletes a butchery with DELETE and no body', () => {
    const tool = find('poster_storage_delete_butchery');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.deleteButchery');
    expect(tool.httpMethod).toBe('DELETE');

    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ butchery_id: 1 }))).toEqual({
      path: 'storage/butcheries/1',
    });
  });

  // A butchery id reaches the URL, so nothing but a positive integer may get that far -- the
  // client re-checks the assembled path, and this keeps it from ever having to.
  it('accepts only positive integer ids into the path', () => {
    for (const name of [
      'poster_storage_get_butchery',
      'poster_storage_update_butchery',
      'poster_storage_delete_butchery',
    ]) {
      const schema = z.object(find(name).inputSchema);
      for (const junk of ['../admin', '1/../../x', 0, -1, 1.5, '', 'abc']) {
        expect(() => schema.parse({ butchery_id: junk })).toThrow();
      }
    }
  });

  it('states that the sum/sumNetto unit is unverified rather than guessing one', () => {
    expect(find('poster_storage_get_butcheries').description).toMatch(/not.*verified|unverified/i);
  });
});

describe('the storage tool list as a whole', () => {
  it('keeps every tool name unique', () => {
    const names = storageTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps every REST path a butchery tool builds inside Poster's API base", () => {
    // Same allowlist PosterClient enforces at call time; a tool must never produce anything else.
    for (const tool of storageTools.filter((t) => /butcher/i.test(t.name))) {
      const built = tool.buildRequest({
        butchery_id: 7,
        date: '2024-09-16T11:36Z',
        from_ingredients: [{ ingredient_id: 71, storage_id: 1, count: 5 }],
        to_ingredients: [{ ingredient_id: 87, storage_id: 1, count: 1, selfprice_percent: 100 }],
      });
      expect(built.path).toBeDefined();
      for (const segment of built.path!.split('/')) {
        expect(segment).toMatch(/^[A-Za-z0-9_-]+$/);
      }
    }
  });
});
