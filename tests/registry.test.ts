import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { PosterApiError } from '../src/errors.js';
import type { PosterClient } from '../src/posterClient.js';
import { createToolExecutor, registerTools } from '../src/tools/registry.js';
import { menuTools } from '../src/tools/menu.js';
import { defineTool } from '../src/tools/types.js';

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
    allowWrite: false,
    allowDelete: false,
    auditLog: false,
    requestTimeoutMs: 15_000,
    maxConcurrency: 4,
    toolSearch: false,
    transport: 'stdio',
    httpAuthToken: undefined,
    publicUrl: undefined,
    port: 8080,
    writeConfirm: false,
    confirmTtlMin: 60,
    ...overrides,
  };
}

function fakeServer() {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const server = {
    registerTool: vi.fn(
      (name: string, _config: unknown, handler: (input: unknown) => Promise<unknown>) => {
        handlers.set(name, handler);
      },
    ),
  };
  return { server: server as unknown as McpServer, handlers, registerTool: server.registerTool };
}

const readTool = defineTool({
  name: 'poster_test_read',
  title: 'Read tool',
  description: 'A read-only test tool',
  kind: 'read',
  posterMethod: 'menu.getProducts',
  httpMethod: 'GET',
  inputSchema: { id: z.number() },
  buildRequest: (input) => ({ query: { id: input.id } }),
});

const writeTool = defineTool({
  name: 'poster_test_write',
  title: 'Write tool',
  description: 'A write test tool',
  kind: 'write',
  posterMethod: 'clients.createClient',
  httpMethod: 'POST',
  inputSchema: { name: z.string() },
  buildRequest: (input) => ({ body: { name: input.name } }),
});

const deleteTool = defineTool({
  name: 'poster_test_delete',
  title: 'Delete tool',
  description: 'A delete test tool',
  kind: 'delete',
  posterMethod: 'clients.removeClient',
  httpMethod: 'DELETE',
  inputSchema: { id: z.number() },
  buildRequest: (input) => ({ query: { id: input.id } }),
});

/** A tool on one of Poster's REST endpoints, whose path is built per call from its input. */
const restTool = defineTool({
  name: 'poster_test_rest',
  title: 'REST tool',
  description: 'A tool on a REST path with a per-call id segment',
  kind: 'read',
  posterMethod: 'storage.getButchery',
  httpMethod: 'GET',
  inputSchema: { id: z.number() },
  buildRequest: (input) => ({ path: `storage/butcheries/${input.id}` }),
});

function fakeClient(impl: (args: unknown) => Promise<unknown>): PosterClient {
  return { call: vi.fn(impl) } as unknown as PosterClient;
}

describe('registerTools', () => {
  // The one seam that could silently drop a path and quietly send the call to the wrong URL:
  // buildRequest produces it, but only the registry hands it to the client.
  it('forwards a buildRequest path to the client alongside the logical method name', async () => {
    const { server, handlers } = fakeServer();
    const calls: unknown[] = [];
    const client = fakeClient((args) => {
      calls.push(args);
      return Promise.resolve({ id: 3 });
    });

    registerTools(server, client, baseConfig(), [restTool]);
    await handlers.get('poster_test_rest')!({ id: 3 });

    expect(calls[0]).toMatchObject({
      method: 'storage.getButchery',
      path: 'storage/butcheries/3',
      httpMethod: 'GET',
    });
  });

  it('leaves path undefined for the namespace.verb tools that do not use one', async () => {
    const { server, handlers } = fakeServer();
    const calls: unknown[] = [];
    const client = fakeClient((args) => {
      calls.push(args);
      return Promise.resolve({});
    });

    registerTools(server, client, baseConfig(), [readTool]);
    await handlers.get('poster_test_read')!({ id: 1 });

    expect((calls[0] as { path?: string }).path).toBeUndefined();
  });

  it('always registers read tools', () => {
    const { server, registerTool } = fakeServer();
    const client = fakeClient(() => Promise.resolve({}));
    const { registered, skipped } = registerTools(server, client, baseConfig(), [readTool]);

    expect(registered).toBe(1);
    expect(skipped).toBe(0);
    expect(registerTool).toHaveBeenCalledTimes(1);
  });

  it('skips write tools unless POSTER_ALLOW_WRITE is set', () => {
    const { server } = fakeServer();
    const client = fakeClient(() => Promise.resolve({}));

    expect(
      registerTools(server, client, baseConfig({ allowWrite: false }), [writeTool]).registered,
    ).toBe(0);
    expect(
      registerTools(server, client, baseConfig({ allowWrite: true }), [writeTool]).registered,
    ).toBe(1);
  });

  it('skips delete tools unless both POSTER_ALLOW_WRITE and POSTER_ALLOW_DELETE are set', () => {
    const { server } = fakeServer();
    const client = fakeClient(() => Promise.resolve({}));

    expect(
      registerTools(server, client, baseConfig({ allowWrite: true, allowDelete: false }), [
        deleteTool,
      ]).registered,
    ).toBe(0);
    expect(
      registerTools(server, client, baseConfig({ allowWrite: false, allowDelete: true }), [
        deleteTool,
      ]).registered,
    ).toBe(0);
    expect(
      registerTools(server, client, baseConfig({ allowWrite: true, allowDelete: true }), [
        deleteTool,
      ]).registered,
    ).toBe(1);
  });

  it('returns tool results as unindented JSON text content on success', async () => {
    const { server, handlers } = fakeServer();
    const client = fakeClient(() => Promise.resolve({ product_id: 42 }));
    registerTools(server, client, baseConfig(), [readTool]);

    const handler = handlers.get('poster_test_read')!;
    const result = (await handler({ id: 42 })) as { content: { type: string; text: string }[] };

    // Unindented on purpose: pretty-printing is only token cost to the model reading it.
    expect(result.content[0]?.text).toBe('{"product_id":42}');
  });

  it('maps a PosterApiError to a safe isError result without leaking internals', async () => {
    const { server, handlers } = fakeServer();
    const client = fakeClient(() => Promise.reject(new PosterApiError(11, 'Bad access token')));
    registerTools(server, client, baseConfig(), [readTool]);

    const handler = handlers.get('poster_test_read')!;
    const result = (await handler({ id: 1 })) as {
      content: { type: string; text: string }[];
      isError: boolean;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('Poster API error 11: Bad access token');
  });

  it('never leaks the raw error object or token for unexpected failures', async () => {
    const { server, handlers } = fakeServer();
    const client = fakeClient(() =>
      Promise.reject(new Error('token 861052:02391570ff9af128e93c5a771055ba88 rejected')),
    );
    registerTools(server, client, baseConfig(), [readTool]);

    const handler = handlers.get('poster_test_read')!;
    const result = (await handler({ id: 1 })) as { content: { text: string }[]; isError: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('02391570ff9af128e93c5a771055ba88');
    expect(result.content[0]?.text).toBe('Internal error while calling the Poster API.');
  });
});

describe('registerTools default fields', () => {
  it('applies a tool’s slim default columns in flat mode too', async () => {
    const { server, handlers } = fakeServer();
    const client = fakeClient(() =>
      Promise.resolve([
        { product_id: '1', product_name: 'Латте', category_name: 'Кава', type: '2', cost: '9' },
      ]),
    );
    const getProducts = menuTools.find((def) => def.name === 'poster_menu_get_products')!;

    registerTools(server, client, baseConfig(), [getProducts]);
    const result = (await handlers.get('poster_menu_get_products')!({ category_id: 5 })) as {
      content: { text: string }[];
    };

    expect(JSON.parse(result.content[0]!.text)).toEqual([
      { product_id: '1', product_name: 'Латте', category_name: 'Кава', type: '2' },
    ]);
  });

  const fuzzyMenu = () =>
    fakeClient(() =>
      Promise.resolve([
        { product_id: '1', product_name: 'Паста з песто', category_name: 'Паста', type: '2' },
      ]),
    );
  const getProducts = () => menuTools.find((def) => def.name === 'poster_menu_get_products')!;
  const rows = (result: unknown) =>
    JSON.parse((result as { content: { text: string }[] }).content[0]!.text) as unknown;

  it('keeps `matched` on typo rows through the slim default', async () => {
    const run = createToolExecutor(getProducts(), fuzzyMenu(), baseConfig());
    expect(rows(await run({ name: 'апсти' }))).toEqual([
      {
        product_id: '1',
        product_name: 'Паста з песто',
        category_name: 'Паста',
        type: '2',
        matched: 'Паста',
      },
    ]);
  });

  it('keeps `matched` on typo rows even when explicit fields leave it out', async () => {
    const run = createToolExecutor(getProducts(), fuzzyMenu(), baseConfig(), ['product_id']);
    expect(rows(await run({ name: 'апсти' }))).toEqual([{ product_id: '1', matched: 'Паста' }]);
  });

  it('still refuses explicit fields that match nothing, `matched` aside', async () => {
    const run = createToolExecutor(getProducts(), fuzzyMenu(), baseConfig(), ['bogus']);
    expect(await run({ name: 'апсти' })).toMatchObject({ isError: true });
  });
});
