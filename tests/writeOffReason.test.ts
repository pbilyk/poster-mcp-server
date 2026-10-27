import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { PosterClient } from '../src/posterClient.js';
import { storageTools } from '../src/tools/storage.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = storageTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

const create = find('poster_storage_create_write_off');
const update = find('poster_storage_update_write_off');

const base = {
  storage_id: 2,
  date: '2026-10-25 13:00:00',
  ingredients: [{ id: 1550, type: 2, weight: 1 }],
};

function fakeClient(impl: () => Promise<unknown>) {
  const call = vi.fn(impl);
  return { client: { call } as unknown as PosterClient, call };
}

describe('write-off reason in the request body', () => {
  it('sends reason_id inside write_off as well as at the top level', () => {
    const parsed = z.object(create.inputSchema).parse({ ...base, reason_id: 8 });
    const body = create.buildRequest(parsed).body as Record<string, unknown>;
    expect(body.write_off).toEqual({ storage_id: 2, date: '2026-10-25 13:00:00', reason_id: 8 });
    expect(body.reason_id).toBe(8);
  });

  it('spreads a record-level comment onto every line that has no reason of its own', () => {
    const parsed = z.object(create.inputSchema).parse({
      ...base,
      reason_id: 8,
      comment: '  день народження постійника ',
      ingredients: [
        { id: 1550, type: 2, weight: 1 },
        { id: 138, type: 4, weight: 0.2, reason: 'впало на підлогу' },
      ],
    });
    expect((create.buildRequest(parsed).body as { ingredient: unknown[] }).ingredient).toEqual([
      { id: 1550, type: 2, weight: 1, reason: 'день народження постійника' },
      { id: 138, type: 4, weight: 0.2, reason: 'впало на підлогу' },
    ]);
  });

  it('leaves lines untouched without a comment, and rejects a blank one', () => {
    const schema = z.object(create.inputSchema);
    const body = create.buildRequest(schema.parse(base)).body as { ingredient: unknown[] };
    expect(body.ingredient).toEqual([{ id: 1550, type: 2, weight: 1 }]);
    expect(() => schema.parse({ ...base, comment: '   ' })).toThrow();
  });

  it('takes the same comment on update', () => {
    const parsed = z.object(update.inputSchema).parse({
      ...base,
      write_off_id: 6504,
      reason_id: 8,
      comment: 'помилка в страві',
    });
    expect(update.buildRequest(parsed).body).toEqual({
      write_off: { id: 6504, storage_id: 2, date: '2026-10-25 13:00:00', reason_id: 8 },
      ingredient: [{ id: 1550, type: 2, weight: 1, reason: 'помилка в страві' }],
      reason_id: 8,
    });
  });
});

describe('write-off reason read-back', () => {
  const parse = (input: Record<string, unknown>) => z.object(create.inputSchema).parse(input);

  it('passes the raw result through untouched when no reason_id was asked for', async () => {
    const { client, call } = fakeClient(() => Promise.resolve({}));
    expect(await create.transformResponse!(6504, parse(base), client)).toBe(6504);
    expect(call).not.toHaveBeenCalled();
  });

  it('reports the reason Poster stored when it matches', async () => {
    const { client, call } = fakeClient(() =>
      Promise.resolve({
        waste_id: '6504',
        storage_id: '2',
        reason_id: '8',
        reason_name: 'Пригощення',
      }),
    );
    const out = await create.transformResponse!(6504, parse({ ...base, reason_id: 8 }), client);
    expect(call).toHaveBeenCalledWith({
      method: 'storage.getWaste',
      httpMethod: 'GET',
      query: { waste_id: 6504 },
    });
    expect(out).toEqual({ waste_id: 6504, reason_id: 8, reason_name: 'Пригощення' });
  });

  it('warns when Poster saved the write-off without the requested reason', async () => {
    const { client } = fakeClient(() =>
      Promise.resolve({ waste_id: '6504', storage_id: '2', reason_id: '0', reason_name: '' }),
    );
    const out = (await create.transformResponse!(
      6504,
      parse({ ...base, reason_id: 8 }),
      client,
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ waste_id: 6504, reason_id: null, reason_name: null });
    expect(out.warning).toMatch(/did not store reason_id 8.*no reason/);
  });

  it('does not vouch for a record on another storage', async () => {
    const { client } = fakeClient(() =>
      Promise.resolve({ waste_id: '6504', storage_id: '7', reason_id: '8', reason_name: 'x' }),
    );
    const out = (await create.transformResponse!(
      6504,
      parse({ ...base, reason_id: 8 }),
      client,
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ response: 6504 });
    expect(out).not.toHaveProperty('reason_id');
    expect(out.warning).toMatch(/could not be confirmed/);
  });

  // The write has already gone through by the time this runs: a thrown error would read as a
  // failed write-off and invite a duplicate.
  it('never throws when the read-back fails', async () => {
    const { client } = fakeClient(() => Promise.reject(new Error('Poster down')));
    const out = (await create.transformResponse!(
      6504,
      parse({ ...base, reason_id: 8 }),
      client,
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ response: 6504 });
    expect(out.warning).toMatch(/could not be confirmed/);
  });

  it('skips the read-back when the create result is not an id', async () => {
    const { client, call } = fakeClient(() => Promise.resolve({}));
    const raw = { err: 'unexpected' };
    expect(await create.transformResponse!(raw, parse({ ...base, reason_id: 8 }), client)).toBe(
      raw,
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('reads back the updated record by write_off_id', async () => {
    const { client, call } = fakeClient(() =>
      Promise.resolve({
        waste_id: '6504',
        storage_id: '2',
        reason_id: '8',
        reason_name: 'Пригощення',
      }),
    );
    const parsed = z
      .object(update.inputSchema)
      .parse({ ...base, write_off_id: 6504, reason_id: 8 });
    const out = await update.transformResponse!(true, parsed, client);
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ query: { waste_id: 6504 } }));
    expect(out).toEqual({ waste_id: 6504, reason_id: 8, reason_name: 'Пригощення' });
  });
});
