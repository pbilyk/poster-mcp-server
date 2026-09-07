import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { PosterClient } from '../src/posterClient.js';
import { registerToolSearch } from '../src/tools/toolSearch.js';
import { defineTool } from '../src/tools/types.js';

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
    allowWrite: false,
    allowDelete: false,
    auditLog: false,
    requestTimeoutMs: 15_000,
    maxConcurrency: 4,
    toolSearch: true,
    ...overrides,
  } as Config;
}

function fakeServer() {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const configs = new Map<string, { description?: string; annotations?: unknown }>();
  const server = {
    registerTool: vi.fn(
      (
        name: string,
        config: { description?: string; annotations?: unknown },
        handler: (input: unknown) => Promise<unknown>,
      ) => {
        handlers.set(name, handler);
        configs.set(name, config);
      },
    ),
  };
  return {
    server: server as unknown as McpServer,
    handlers,
    configs,
    registerTool: server.registerTool,
  };
}

function fakeClient(impl: (args: unknown) => Promise<unknown> = () => Promise.resolve({})) {
  const call = vi.fn(impl);
  return { client: { call } as unknown as PosterClient, call };
}

const readTool = defineTool({
  name: 'poster_menu_get_products',
  title: 'List products',
  description: 'Lists menu products',
  kind: 'read',
  posterMethod: 'menu.getProducts',
  httpMethod: 'GET',
  inputSchema: { product_id: z.coerce.number().int().optional(), limit: z.number().default(50) },
  buildRequest: (input) => ({ query: { product_id: input.product_id, limit: input.limit } }),
});

/** Matches a "products" query only through its description, so it must rank below `readTool`. */
const describedTool = defineTool({
  name: 'poster_storage_get_leftovers',
  title: 'Stock leftovers',
  description: 'Current stock for every ingredient and products in storage',
  kind: 'read',
  posterMethod: 'storage.getLeftovers',
  httpMethod: 'GET',
  inputSchema: { storage_id: z.number() },
  buildRequest: (input) => ({ query: { storage_id: input.storage_id } }),
});

const writeTool = defineTool({
  name: 'poster_clients_create_client',
  title: 'Create customer',
  description: 'Creates a customer record',
  kind: 'write',
  posterMethod: 'clients.createClient',
  httpMethod: 'POST',
  inputSchema: { client_name: z.string() },
  buildRequest: (input) => ({ body: { client_name: input.client_name } }),
});

const deleteTool = defineTool({
  name: 'poster_clients_remove_client',
  title: 'Delete customer',
  description: 'Removes a customer record',
  kind: 'delete',
  posterMethod: 'clients.removeClient',
  httpMethod: 'DELETE',
  inputSchema: { client_id: z.number() },
  buildRequest: (input) => ({ query: { client_id: input.client_id } }),
});

const allTools = [readTool, describedTool, writeTool, deleteTool];

interface SearchHit {
  name: string;
  title: string;
  description: string;
  kind: string;
  callWith: string;
  inputSchema: Record<string, unknown>;
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]!.text;
}

async function search(
  handlers: Map<string, (input: unknown) => Promise<unknown>>,
  input: { query: string; limit?: number },
): Promise<SearchHit[]> {
  return JSON.parse(textOf(await handlers.get('poster_search_tools')!(input))) as SearchHit[];
}

describe('registerToolSearch', () => {
  it('registers exactly the two meta-tools, whatever the catalog size', () => {
    const { server, registerTool, handlers } = fakeServer();
    const { client } = fakeClient();

    const counts = registerToolSearch(server, client, baseConfig(), allTools);

    expect(registerTool).toHaveBeenCalledTimes(2);
    expect([...handlers.keys()].sort()).toEqual(['poster_call_tool', 'poster_search_tools']);
    expect(counts).toEqual({ searchable: 2, skipped: 2 });
  });

  it('adds the write dispatcher only once a write tool is actually enabled', () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();

    registerToolSearch(server, client, baseConfig({ allowWrite: true }), allTools);

    expect([...handlers.keys()].sort()).toEqual([
      'poster_call_tool',
      'poster_call_write_tool',
      'poster_search_tools',
    ]);
  });

  it('names the namespaces it can reach in the search description, for a model with no catalog', () => {
    const { server, configs } = fakeServer();
    const { client } = fakeClient();

    registerToolSearch(server, client, baseConfig(), allTools);

    const description = configs.get('poster_search_tools')!.description!;
    expect(description).toContain('poster_call_tool');
    expect(description).toContain('poster_call_write_tool');
    expect(description).toContain('menu');
    expect(description).toContain('storage');
    // Write-only namespace, gated off in this config -- nothing there is callable.
    expect(description).not.toContain('clients');
  });

  it('ranks a name match above a description-only match', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const hits = await search(handlers, { query: 'products' });

    expect(hits.map((h) => h.name)).toEqual([
      'poster_menu_get_products',
      'poster_storage_get_leftovers',
    ]);
  });

  it('hides write and delete tools until their flags are set', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    expect(textOf(await handlers.get('poster_search_tools')!({ query: 'customer' }))).toContain(
      'No Poster tool matched',
    );

    const open = fakeServer();
    registerToolSearch(
      open.server,
      client,
      baseConfig({ allowWrite: true, allowDelete: true }),
      allTools,
    );
    const hits = await search(open.handlers, { query: 'customer' });

    expect(hits.map((h) => h.name).sort()).toEqual([
      'poster_clients_create_client',
      'poster_clients_remove_client',
    ]);
  });

  it('returns a usable JSON Schema for the matched tool, not just its name', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const [hit] = await search(handlers, { query: 'products' });

    expect(hit!.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        product_id: { type: 'integer' },
        limit: { type: 'number', default: 50 },
      },
    });
    expect(hit!.inputSchema['$schema']).toBeUndefined();
  });

  it('points at the available namespaces when nothing matches', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const text = textOf(await handlers.get('poster_search_tools')!({ query: 'zzzz' }));

    expect(text).toContain('menu');
    expect(text).toContain('storage');
  });

  it('honors the result limit', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    expect(await search(handlers, { query: 'products', limit: 1 })).toHaveLength(1);
  });

  it('dispatches a valid call through the shared executor, path and verb intact', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient(() => Promise.resolve({ product_id: 7 }));
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_products',
      // A string id the tool's own z.coerce schema is expected to turn into a number.
      arguments: { product_id: '7' },
    });

    expect(call.mock.calls[0]?.[0]).toMatchObject({
      method: 'menu.getProducts',
      httpMethod: 'GET',
      query: { product_id: 7, limit: 50 },
    });
    expect(textOf(result)).toBe(JSON.stringify({ product_id: 7 }, null, 2));
  });

  it('rejects arguments of the wrong shape with the failing paths spelled out', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_storage_get_leftovers',
      arguments: { storage_id: 'not-a-number' },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('storage_id');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses a gated-off tool by name, naming the flag, without calling Poster', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Ada' },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('POSTER_ALLOW_WRITE');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses an unknown tool name and points back at search', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_nothing',
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('poster_search_tools');
    expect(call).not.toHaveBeenCalled();
  });

  it('splits the dispatch annotations: read-only on one name, destructive on the other', () => {
    const { server, configs } = fakeServer();
    const { client } = fakeClient();

    registerToolSearch(server, client, baseConfig(), allTools);
    expect(configs.get('poster_call_tool')!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });

    const open = fakeServer();
    registerToolSearch(open.server, client, baseConfig({ allowWrite: true }), allTools);
    expect(open.configs.get('poster_call_tool')!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(open.configs.get('poster_call_write_tool')!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });

    const full = fakeServer();
    registerToolSearch(
      full.server,
      client,
      baseConfig({ allowWrite: true, allowDelete: true }),
      allTools,
    );
    expect(full.configs.get('poster_call_write_tool')!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it('bounces a write tool off poster_call_tool without reaching Poster', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig({ allowWrite: true }), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Ada' },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('poster_call_write_tool');
    expect(call).not.toHaveBeenCalled();
  });

  it('bounces a read tool off poster_call_write_tool without reaching Poster', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig({ allowWrite: true }), allTools);

    const result = (await handlers.get('poster_call_write_tool')!({
      name: 'poster_menu_get_products',
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('poster_call_tool');
    expect(call).not.toHaveBeenCalled();
  });

  it('dispatches a write tool through the write dispatcher, verb intact', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient(() => Promise.resolve({ client_id: 3 }));
    registerToolSearch(server, client, baseConfig({ allowWrite: true }), allTools);

    await handlers.get('poster_call_write_tool')!({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Ada' },
    });

    expect(call.mock.calls[0]?.[0]).toMatchObject({
      method: 'clients.createClient',
      httpMethod: 'POST',
      body: { client_name: 'Ada' },
    });
  });

  it('tells each hit which dispatcher to use, so the model never has to infer it', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig({ allowWrite: true }), allTools);

    const [read] = await search(handlers, { query: 'products', limit: 1 });
    const [write] = await search(handlers, { query: 'customer', limit: 1 });

    expect(read).toMatchObject({ kind: 'read', callWith: 'poster_call_tool' });
    expect(write).toMatchObject({ kind: 'write', callWith: 'poster_call_write_tool' });
  });
});
