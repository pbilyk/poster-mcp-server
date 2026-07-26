import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { storageTools } from '../src/tools/storage.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = storageTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

describe('lookup tools for reason_id and packing', () => {
  it('lists waste reasons with no parameters', () => {
    const tool = find('poster_storage_get_waste_reasons');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getWasteReasons');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('lists packs with no parameters', () => {
    const tool = find('poster_storage_get_packs');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getPacks');
    expect(tool.buildRequest(z.object(tool.inputSchema).parse({}))).toEqual({});
  });

  it('fetches one pack by required pack_id', () => {
    const tool = find('poster_storage_get_pack');
    expect(tool.posterMethod).toBe('storage.getPack');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ pack_id: 3 })).query).toEqual({ pack_id: 3 });
  });

  // These two exist to make the reason_id / packing params on the write tools usable at all.
  it('covers the reason_id and packing params the write tools already accept', () => {
    const writeOff = find('poster_storage_create_write_off');
    expect(Object.keys(writeOff.inputSchema)).toContain('reason_id');
    const moving = find('poster_storage_create_moving');
    const line = z.object(moving.inputSchema).parse({
      date: '2025-01-15 10:00:00',
      from_storage_id: 1,
      to_storage_id: 2,
      ingredients: [{ id: 138, type: 4, num: 3, sum: 6, packing: 3 }],
    });
    expect((line.ingredients as { packing?: number }[])[0]?.packing).toBe(3);
  });
});

describe('single-storage read tool', () => {
  it('fetches one storage by required storage_id', () => {
    const tool = find('poster_storage_get_storage');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('storage.getStorage');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ storage_id: 1 })).query).toEqual({ storage_id: 1 });
  });
});

describe('storage location write tools', () => {
  it('creates a storage requiring only a name', () => {
    const tool = find('poster_storage_create_storage');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('storage.createStorage');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ storage_name: '' })).toThrow();

    expect(tool.buildRequest(schema.parse({ storage_name: 'Kitchen' })).body).toEqual({
      storage_name: 'Kitchen',
      storage_adress: undefined,
    });
  });

  // Same one-"d" typo as supplier_adress: we take the correct spelling and translate.
  it("maps storage_address onto Poster's misspelled storage_adress key", () => {
    for (const name of ['poster_storage_create_storage', 'poster_storage_update_storage']) {
      const tool = find(name);
      const parsed = z
        .object(tool.inputSchema)
        .parse({ storage_id: 7, storage_name: 'Kitchen', storage_address: 'Klenova 8' });
      const body = tool.buildRequest(parsed).body as Record<string, unknown>;
      expect(body.storage_adress).toBe('Klenova 8');
      expect(body).not.toHaveProperty('storage_address');
    }
  });

  it('updates a storage by required storage_id, name always sent', () => {
    const tool = find('poster_storage_update_storage');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.updateStorage');
    const schema = z.object(tool.inputSchema);
    // Poster wants both fields on every call, so the name is required even to change an address.
    expect(() => schema.parse({ storage_id: 7, storage_address: 'Klenova 8' })).toThrow();

    const parsed = schema.parse({ storage_id: 7, storage_name: 'Kitchen Storage' });
    expect(tool.buildRequest(parsed).body).toEqual({
      storage_id: 7,
      storage_name: 'Kitchen Storage',
      storage_adress: undefined,
    });
  });

  it('has no delete-storage tool, because Poster has no deleteStorage', () => {
    expect(storageTools.map((t) => t.posterMethod)).not.toContain('storage.deleteStorage');
  });
});

describe('manufacture update and delete', () => {
  it('updates a manufacture with a flat body, unlike the nested supply/transfer updates', () => {
    const tool = find('poster_storage_update_manufacture');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.updateManufacture');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ manufacture_id: 7 })).toThrow();

    const parsed = schema.parse({
      manufacture_id: 7,
      date: '2025-01-15 11:00:00',
      storage_id: 1,
      products: [{ id: 64, type: 1, num: 3 }],
    });
    expect(tool.buildRequest(parsed).body).toEqual({
      manufacture_id: 7,
      date: '2025-01-15 11:00:00',
      storage_id: 1,
      products: [{ id: 64, type: 1, num: 3 }],
    });
  });

  it('rejects a produced-item type outside 1/2', () => {
    const tool = find('poster_storage_update_manufacture');
    expect(() =>
      z.object(tool.inputSchema).parse({
        manufacture_id: 7,
        date: '2025-01-15 11:00:00',
        storage_id: 1,
        products: [{ id: 64, type: 3, num: 3 }],
      }),
    ).toThrow();
  });

  it('deletes a manufacture as a delete-kind tool', () => {
    const tool = find('poster_storage_delete_manufacture');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.deleteManufacture');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ manufacture_id: 1 })).body).toEqual({
      manufacture_id: 1,
    });
  });
});

describe('transfer update and delete', () => {
  // Poster's docs contradict themselves here: the parameter table says from_storage_id/
  // to_storage_id, the request example says from_storage/to_storage. We follow the example,
  // matching createMoving -- this test is what pins that choice.
  it('nests the update under `moving` with from_storage/to_storage, plus moving_id', () => {
    const tool = find('poster_storage_update_moving');
    expect(tool.kind).toBe('write');
    expect(tool.annotations.idempotentHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.updateMoving');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({ moving_id: 16 })).toThrow();

    const parsed = schema.parse({
      moving_id: 16,
      date: '2025-01-15 10:00:00',
      from_storage_id: 1,
      to_storage_id: 2,
      ingredients: [{ id: 138, type: 1, num: 3, sum: 6 }],
    });
    const body = tool.buildRequest(parsed).body as { moving: Record<string, unknown> };
    expect(body.moving).toEqual({
      moving_id: 16,
      date: '2025-01-15 10:00:00',
      from_storage: 1,
      to_storage: 2,
      comment: undefined,
    });
    expect(body.moving).not.toHaveProperty('from_storage_id');
  });

  it('accepts a per-line reason on transfer lines, on create as well as update', () => {
    for (const name of ['poster_storage_create_moving', 'poster_storage_update_moving']) {
      const tool = find(name);
      const parsed = z.object(tool.inputSchema).parse({
        moving_id: 16,
        date: '2025-01-15 10:00:00',
        from_storage_id: 1,
        to_storage_id: 2,
        ingredients: [{ id: 138, type: 4, num: 3, sum: 6, reason: 'recount' }],
      });
      const body = tool.buildRequest(parsed).body as { ingredient: Record<string, unknown>[] };
      expect(body.ingredient[0]?.reason).toBe('recount');
    }
  });

  it('rejects a transfer line type outside 1/4/5 on update too', () => {
    const tool = find('poster_storage_update_moving');
    expect(() =>
      z.object(tool.inputSchema).parse({
        moving_id: 16,
        date: '2025-01-15 10:00:00',
        from_storage_id: 1,
        to_storage_id: 2,
        ingredients: [{ id: 138, type: 2, num: 3, sum: 6 }],
      }),
    ).toThrow();
  });

  it('deletes a transfer as a delete-kind tool', () => {
    const tool = find('poster_storage_delete_moving');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('storage.deleteMoving');
    expect(tool.httpMethod).toBe('POST');
    const schema = z.object(tool.inputSchema);
    expect(() => schema.parse({})).toThrow();
    expect(tool.buildRequest(schema.parse({ moving_id: 7 })).body).toEqual({ moving_id: 7 });
  });
});
