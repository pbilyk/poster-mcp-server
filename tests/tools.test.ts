import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { clientsTools } from '../src/tools/clients.js';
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
});
