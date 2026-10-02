import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { logger } from '../src/logger.js';
import type { PosterClient } from '../src/posterClient.js';
import { allToolDefinitions } from '../src/tools/index.js';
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

/** Compact search output: the default, one two-line block per hit. */
async function searchText(
  handlers: Map<string, (input: unknown) => Promise<unknown>>,
  input: { query: string; limit?: number },
): Promise<string> {
  return textOf(await handlers.get('poster_search_tools')!(input));
}

/** The names a compact search returned, in the order it ranked them. */
async function searchNames(
  handlers: Map<string, (input: unknown) => Promise<unknown>>,
  input: { query: string; limit?: number },
): Promise<string[]> {
  const text = await searchText(handlers, input);
  return [...text.matchAll(/^(poster_\w+) \[/gm)].map((match) => match[1]!);
}

async function search(
  handlers: Map<string, (input: unknown) => Promise<unknown>>,
  input: { query: string; limit?: number },
): Promise<SearchHit[]> {
  return JSON.parse(
    textOf(await handlers.get('poster_search_tools')!({ ...input, detail: 'full' })),
  ) as SearchHit[];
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

    expect(await searchNames(handlers, { query: 'products' })).toEqual([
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
    const hits = await searchNames(open.handlers, { query: 'customer' });

    expect(hits.sort()).toEqual(['poster_clients_create_client', 'poster_clients_remove_client']);
  });

  it('returns a usable JSON Schema for the matched tool on detail: "full"', async () => {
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

    expect(await searchNames(handlers, { query: 'products', limit: 1 })).toEqual([
      'poster_menu_get_products',
    ]);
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
    expect(textOf(result)).toBe('{"product_id":7}');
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

  it('refuses an unknown tool name and points back at search when nothing is close', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({ name: 'zzz' })) as {
      isError?: boolean;
    };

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

    // Compact hits carry the same split as a `[kind]` tag the description maps to a dispatcher.
    expect(await searchText(handlers, { query: 'customer', limit: 1 })).toContain(
      'poster_clients_create_client [write]',
    );
  });

  it('answers with a signature line instead of a schema by default, at a fraction of the size', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const compact = await searchText(handlers, { query: 'products' });
    const full = textOf(
      await handlers.get('poster_search_tools')!({ query: 'products', detail: 'full' }),
    );

    // `limit` has a default, so it is optional to the caller; `storage_id` is not.
    expect(compact).toContain('product_id:int, limit:num');
    expect(compact).toContain('storage_id!:num');
    expect(compact).not.toContain('inputSchema');
    expect(compact.length).toBeLessThan(full.length / 2);
  });

  it('reports how many matches it left behind, so a narrow limit is visible', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    expect(await searchText(handlers, { query: 'products', limit: 1 })).toContain(
      '1/2 matches for "products". Raise "limit" for more.',
    );
    expect(await searchText(handlers, { query: 'products' })).not.toContain('Raise "limit"');
  });

  it('answers a failed validation with the signature and the failing field own schema', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_storage_get_leftovers',
      arguments: { storage_id: 'not-a-number' },
    })) as { isError?: boolean };

    // No round-trip back through search: the shape and the offending field come back together.
    expect(textOf(result)).toContain('Signature: storage_id!:num');
    expect(textOf(result)).toContain('storage_id: {"type":"number"}');
    expect(call).not.toHaveBeenCalled();
  });

  it('names the nearest callable tools when a name is close but wrong', async () => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_product_list',
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Closest: poster_menu_get_products');
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps only the requested fields of a wide response when asked', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient(() =>
      Promise.resolve([
        { product_id: 1, product_name: 'Latte', cost: 900, spots: [{ price: 1 }] },
        { product_id: 2, product_name: 'Bun', cost: 300, spots: [{ price: 2 }] },
      ]),
    );
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_products',
      fields: ['product_id', 'product_name'],
    });

    expect(JSON.parse(textOf(result))).toEqual([
      { product_id: 1, product_name: 'Latte' },
      { product_id: 2, product_name: 'Bun' },
    ]);
  });

  it('refuses a projection that matches nothing, naming the keys that do exist', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient(() => Promise.resolve([{ product_id: 1, cost: 900 }]));
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = (await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_products',
      fields: ['name'],
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Available keys: product_id, cost');
  });

  it('resolves a Ukrainian query into the language the catalog is written in', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const text = await searchText(handlers, { query: 'залишки' });

    expect(await searchNames(handlers, { query: 'залишки' })).toEqual([
      'poster_storage_get_leftovers',
    ]);
    // What it actually searched for, so a wrong glossary hit is visible instead of mysterious.
    expect(text).toContain('(searched: leftover, stock)');
  });

  it('names the Ukrainian words it could not resolve when nothing matched', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    const text = await searchText(handlers, { query: 'борщ рецепт' });

    expect(text).toContain('No Poster tool matched');
    expect(text).toContain('борщ, рецепт');
  });

  it('ranks the rare word above one that half the catalog shares', async () => {
    // Both hits match in their name, so only rarity can separate them: "order" is in every
    // other tool here and says almost nothing, "leftovers" is in one and says everything.
    const crowd = Array.from({ length: 8 }, (_, index) =>
      defineTool({
        name: `poster_transactions_get_order_${index}`,
        title: 'Get one order',
        description: 'Retrieves one order',
        kind: 'read',
        posterMethod: 'transactions.getOrder',
        httpMethod: 'GET',
        inputSchema: {},
        buildRequest: () => ({}),
      }),
    );
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), [...crowd, describedTool]);

    const [first] = await searchNames(handlers, { query: 'order leftovers' });

    expect(first).toBe('poster_storage_get_leftovers');
  });

  it('leaves the response untouched when no fields are named', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient(() => Promise.resolve([{ product_id: 1, cost: 900 }]));
    registerToolSearch(server, client, baseConfig(), allTools);

    const result = await handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_products',
      fields: [],
    });

    expect(textOf(result)).toBe('[{"product_id":1,"cost":900}]');
  });
});

describe('keyword ranker over the real catalog', () => {
  // The smoke questions (scripts/smoke-search.ts): what staff actually ask, and the tool that answers.
  it.each([
    ['Яка була виручка вчора?', 'poster_dash_get_spots_sales'],
    ['Який виторг за тиждень?', 'poster_dash_get_spots_sales'],
    ['середній чек за вчора', 'poster_dash_get_spots_sales'],
    ['Скільки чеків було сьогодні?', 'poster_transactions_get_transactions'],
    ['Скільки залишилося молока на складі?', 'poster_storage_get_leftovers'],
    ['Які категорії є в меню?', 'poster_menu_get_categories'],
    ['Які товари найкраще продавалися цього тижня?', 'poster_dash_get_products_sales'],
  ])('ranks "%s" -> %s first', async (query, expected) => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allToolDefinitions);

    expect((await searchNames(handlers, { query }))[0]).toBe(expected);
  });
});

describe('poster_search_tools with Jev', () => {
  const jevConfig = (overrides: Partial<Config> = {}) =>
    baseConfig({ jev: { apiKey: 'gw-key', model: 'typesafe-ai/jev' }, ...overrides });

  function jevReturns(probabilities: Record<string, number>) {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ answers: { tool: { probabilities, confidence: 0.9 } } })),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('orders hits by Jev probability over every enabled tool', async () => {
    const fetchMock = jevReturns({
      poster_menu_get_products: 0.1,
      poster_storage_get_leftovers: 0.85,
      poster_clients_create_client: 0.05,
    });
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig({ allowWrite: true }), allTools);

    const text = await searchText(handlers, { query: 'скільки молока', limit: 2 });

    expect([...text.matchAll(/^(poster_\w+) \[/gm)].map((m) => m[1])).toEqual([
      'poster_storage_get_leftovers',
      'poster_menu_get_products',
    ]);
    expect(text).toContain('p=.85');
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { state: string; questions: { tool: { criteria: Record<string, string> } } };
    expect(body.state).toBe('скільки молока');
    // Writes are enabled, deletes are not: the options are exactly what search can reach.
    expect(Object.keys(body.questions.tool.criteria).sort()).toEqual([
      'poster_clients_create_client',
      'poster_menu_get_products',
      'poster_storage_get_leftovers',
    ]);
  });

  it('falls back to the keyword ranker when Jev errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: 'No access to this model' } }), {
            status: 403,
          }),
        ),
      ),
    );
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);
    const { server: plainServer, handlers: plainHandlers } = fakeServer();
    registerToolSearch(plainServer, client, baseConfig(), allTools);

    expect(await searchText(handlers, { query: 'products' })).toBe(
      await searchText(plainHandlers, { query: 'products' }),
    );
  });

  it('does not retry a 429 that means the model is not accessible', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: { message: 'No access to this model at this time.' } }),
          { status: 429 },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);

    await searchText(handlers, { query: 'products' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a burst rate limit once', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ answers: { tool: { probabilities: { poster_menu_get_products: 1 } } } }),
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);

    expect(await searchText(handlers, { query: 'products' })).toContain('ranked by Jev');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a 529 once, waiting retry-after-ms', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"error":{"message":"Overloaded"}}', {
          status: 529,
          headers: { 'retry-after-ms': '5' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ answers: { tool: { probabilities: { poster_menu_get_products: 1 } } } }),
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);

    const started = Date.now();
    expect(await searchText(handlers, { query: 'products' })).toContain('ranked by Jev');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // retry-after-ms wins over the 1 s default.
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('never retries a 403, and logs the gateway request id', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response('{"error":{"message":"Forbidden"}}', {
          status: 403,
          headers: { 'x-typesafe-request-id': 'req_123' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);

    await searchText(handlers, { query: 'products' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      'tool_search',
      expect.objectContaining({ jevError: 'Jev HTTP 403: Forbidden (request req_123)' }),
    );
    info.mockRestore();
  });

  it('falls back to the keyword ranker when Jev times out', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new DOMException('timed out', 'TimeoutError'))),
    );
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, jevConfig(), allTools);

    expect(await searchNames(handlers, { query: 'products' })).toEqual([
      'poster_menu_get_products',
      'poster_storage_get_leftovers',
    ]);
  });

  it('never calls Jev without a gateway key', async () => {
    const fetchMock = jevReturns({});
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerToolSearch(server, client, baseConfig(), allTools);

    await searchText(handlers, { query: 'products' });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a catalog larger than Jev accepts as options', () => {
    const many = Array.from({ length: 256 }, (_, i) => ({ ...readTool, name: `poster_t_${i}` }));
    const { server } = fakeServer();
    const { client } = fakeClient();

    expect(() => registerToolSearch(server, client, jevConfig(), many)).toThrow(/255/);
  });
});

describe('poster_menu_get_products through the router', () => {
  const realTool = allToolDefinitions.find((def) => def.name === 'poster_menu_get_products')!;
  const products = [
    {
      product_id: '1',
      product_name: 'Колд брю',
      category_name: 'Кава',
      menu_category_id: '5',
      type: '3',
      price: { '1': '9000' },
      cost: '900',
    },
    {
      product_id: '2',
      product_name: 'Лимонад',
      category_name: 'Лимонади',
      menu_category_id: '6',
      type: '2',
      price: { '1': '7000' },
      cost: '700',
    },
  ];
  const setup = (config: Partial<Config> = {}) => {
    const { server, handlers } = fakeServer();
    const { client, call } = fakeClient((args) =>
      Promise.resolve(
        (args as { method: string }).method === 'menu.getCategories'
          ? [{ category_id: '5', category_name: 'Кава' }]
          : products,
      ),
    );
    registerToolSearch(server, client, baseConfig(config), [realTool]);
    const run = (input: Record<string, unknown>) =>
      handlers.get('poster_call_tool')!({ name: 'poster_menu_get_products', ...input });
    return { run, call };
  };
  const slim = (p: (typeof products)[number]) => ({
    product_id: p.product_id,
    product_name: p.product_name,
    category_name: p.category_name,
    type: p.type,
    price: p.price,
  });

  afterEach(() => vi.restoreAllMocks());

  it('says in the signature line that name or category_id is required', async () => {
    const { server, handlers } = fakeServer();
    registerToolSearch(server, fakeClient().client, baseConfig(), [realTool]);
    const compact = await searchText(handlers, { query: 'products' });
    expect(compact).toMatch(/^ {2}.*name:str; one of category_id\|name is required$/m);
  });

  it.each([{}, { all: true }])(
    'refuses %j with the category list and never fetches products',
    async (args) => {
      const { run, call } = setup();
      const result = (await run({ arguments: args })) as { isError?: boolean };
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('5 Кава');
      expect(call.mock.calls.map(([a]) => (a as { method: string }).method)).toEqual([
        'menu.getCategories',
      ]);
    },
  );

  it.each([{ category_id: 5 }, { name: 'колд брю' }])(
    'returns slim columns for %j',
    async (args) => {
      const { run } = setup();
      const out = JSON.parse(textOf(await run({ arguments: args }))) as unknown[];
      const expected = 'name' in args ? [slim(products[0]!)] : products.map(slim);
      expect(out).toEqual(expected);
    },
  );

  it('returns exactly the requested fields, including ones outside the slim set', async () => {
    const { run } = setup();
    const out = JSON.parse(
      textOf(await run({ arguments: { category_id: 5 }, fields: ['product_id', 'price'] })),
    ) as unknown;
    expect(out).toEqual(products.map((p) => ({ product_id: p.product_id, price: p.price })));
  });

  it('records the router fields in the audit entry', async () => {
    const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
    const { run } = setup({ auditLog: true });
    await run({ arguments: { category_id: 5 }, fields: ['price'] });
    const [message, entry] = audit.mock.calls[0]!;
    expect(message).toBe('tool_call');
    expect(entry).toMatchObject({ input: { category_id: 5 }, fields: ['price'] });
  });
});
