import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { type Config, loadConfig } from '../src/config.js';
import { ConfigError, PosterApiError } from '../src/errors.js';
import { startHttpServer } from '../src/httpServer.js';
import type { PosterCallOptions, PosterClient } from '../src/posterClient.js';
import { allToolDefinitions } from '../src/tools/index.js';
import { registerToolSearch } from '../src/tools/toolSearch.js';
import { CONFIRM_INSTRUCTION, WriteConfirmer } from '../src/tools/writeConfirm.js';
import { DUPLICATES, SNAPSHOTS, planWrite, sameValue } from '../src/tools/writePlan.js';

const TOKEN = '861052:02391570ff9af128e93c5a771055ba88';

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    posterApiToken: TOKEN,
    allowWrite: true,
    allowDelete: true,
    auditLog: false,
    requestTimeoutMs: 15_000,
    maxConcurrency: 4,
    toolSearch: true,
    writeConfirm: true,
    confirmTtlMin: 60,
    ...overrides,
  } as Config;
}

type Handler = (input: unknown, extra?: unknown) => Promise<unknown>;

function fakeServer() {
  const handlers = new Map<string, Handler>();
  const configs = new Map<
    string,
    { description?: string; inputSchema?: Record<string, unknown> }
  >();
  const server = {
    registerTool: vi.fn(
      (
        name: string,
        config: { description?: string; inputSchema?: Record<string, unknown> },
        handler: Handler,
      ) => {
        handlers.set(name, handler);
        configs.set(name, config);
      },
    ),
  };
  return { server: server as unknown as McpServer, handlers, configs };
}

/** A trimmed live menu.getProduct response (Капучино, 2026-10-27), plus a second tech-card line. */
function cappuccino() {
  return {
    product_id: '3',
    product_name: 'Капучино',
    type: '2',
    menu_category_id: '8',
    workshop: '6',
    weight_flag: '0',
    different_spots_prices: '1',
    color: 'grey',
    nodiscount: '0',
    barcode: '',
    price: { '1': '12000' },
    spots: [{ spot_id: '1', price: '12000', profit: '11086', visible: '1' }],
    cost: '914',
    group_modifications: [],
    ingredients: [
      {
        ingredient_id: '9',
        ingredient_name: 'Зерно під еспресо',
        structure_type: '1',
        structure_brutto: 8,
        structure_netto: 20,
        structure_lock: '0',
        pr_in_clear: '0',
      },
      {
        ingredient_id: '8',
        ingredient_name: 'Молоко',
        structure_type: '1',
        structure_brutto: 180,
        structure_netto: 180,
        structure_lock: '0',
        pr_in_clear: '0',
      },
    ],
  };
}

/** Poster as far as these tests need it: one dish to read, any write accepted. */
function fakePoster() {
  let dish = cappuccino();
  const call = vi.fn((options: PosterCallOptions) => {
    if (options.method === 'menu.getProduct') return Promise.resolve(structuredClone(dish));
    return Promise.resolve({ response: 3 });
  });
  const writes = () => call.mock.calls.filter(([options]) => options.method !== 'menu.getProduct');
  return {
    client: { call } as unknown as PosterClient,
    call,
    writes,
    setDish: (next: ReturnType<typeof cappuccino>) => {
      dish = next;
    },
  };
}

/** Drops the milk line and doubles the espresso: a recipe change whose loss must be visible. */
const editArgs = {
  product_id: 3,
  weight_flag: 0,
  workshop: 6,
  menu_category_id: 8,
  product_name: 'Капучино',
  different_spots_prices: 1,
  product_color: 'grey',
  nodiscount: 0,
  ingredients: [{ ingredient_id: 9, type: 1, brutto: 16, netto: 40 }],
};

const call = { name: 'poster_menu_update_dish_ingredients', arguments: editArgs };
const asCaller = (clientId: string) => ({ authInfo: { clientId, token: 't', scopes: [] } });

interface Pending {
  status: string;
  unchanged: boolean;
  plan: Record<string, unknown> & { ingredients?: Record<string, unknown[]> };
  confirm_token: string;
  expires_at: string;
  instruction: string;
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]!.text;
}

function setup(overrides: Partial<Config> = {}) {
  const config = baseConfig(overrides);
  const poster = fakePoster();
  const { server, handlers, configs } = fakeServer();
  const confirmer = config.writeConfirm
    ? new WriteConfirmer({ ttlMs: config.confirmTtlMin * 60_000, secret: 'x'.repeat(32) })
    : undefined;
  registerToolSearch(server, poster.client, config, allToolDefinitions, confirmer);
  const write = (input: Record<string, unknown>, extra: unknown = asCaller('slack-connector')) =>
    handlers.get('poster_call_write_tool')!(input, extra) as Promise<{ isError?: boolean }>;
  const plan = async (input: Record<string, unknown> = call, extra?: unknown) =>
    JSON.parse(textOf(await write(input, extra))) as Pending;
  return { ...poster, handlers, configs, write, plan };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('read/write classification', () => {
  it('agrees with the poster_*_get_* naming rule on every tool in the catalog', () => {
    const mismatched = allToolDefinitions.filter(
      (def) => (def.kind === 'read') !== /^poster_[a-z0-9_]+_get_/.test(def.name),
    );
    expect(mismatched.map((def) => `${def.name} [${def.kind}]`)).toEqual([]);
    expect(allToolDefinitions.filter((def) => def.kind !== 'read')).toHaveLength(99);
  });

  it('points every snapshot at a real read tool, from an id the write actually takes', () => {
    const byName = new Map(allToolDefinitions.map((def) => [def.name, def]));
    for (const [tool, spec] of Object.entries(SNAPSHOTS)) {
      const write = byName.get(tool);
      const read = byName.get(spec.read);
      expect(write?.kind, tool).not.toBe('read');
      expect(read?.kind, spec.read).toBe('read');
      expect(Object.keys(write!.inputSchema), tool).toContain(spec.id);
      expect(Object.keys(read!.inputSchema), spec.read).toContain(spec.readId ?? spec.id);
    }
  });

  it('leaves reads alone with WRITE_CONFIRM on: one Poster call, no token, same schema', async () => {
    const on = setup();
    const off = setup({ writeConfirm: false });

    const result = await on.handlers.get('poster_call_tool')!({
      name: 'poster_menu_get_product',
      arguments: { product_id: 3 },
    });

    expect(on.call).toHaveBeenCalledTimes(1);
    expect(JSON.parse(textOf(result))).toEqual(cappuccino());
    // Each registration builds its own zod instances, so the tools are compared as clients see them.
    const listed = (configs: typeof on.configs, name: string) => {
      const { inputSchema, ...rest } = configs.get(name)!;
      return { ...rest, inputSchema: zodToJsonSchema(z.object(inputSchema as z.ZodRawShape)) };
    };
    for (const name of ['poster_call_tool', 'poster_search_tools']) {
      expect(listed(on.configs, name)).toEqual(listed(off.configs, name));
    }
  });

  it('keeps today’s one-step write, and its schema, with WRITE_CONFIRM off', async () => {
    const { write, writes, configs } = setup({ writeConfirm: false });

    const result = await write(call);

    expect(result.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
    expect(Object.keys(configs.get('poster_call_write_tool')!.inputSchema!)).toEqual([
      'name',
      'arguments',
    ]);
  });
});

describe('WRITE_CONFIRM config', () => {
  it('is off by default, with a 60-minute token', () => {
    const config = loadConfig({ POSTER_API_TOKEN: TOKEN });
    expect(config.writeConfirm).toBe(false);
    expect(config.confirmTtlMin).toBe(60);
  });

  it('reads the flag and CONFIRM_TTL_MIN', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: TOKEN,
      WRITE_CONFIRM: 'true',
      CONFIRM_TTL_MIN: '15',
    });
    expect(config).toMatchObject({ writeConfirm: true, confirmTtlMin: 15 });
  });

  it('refuses to start in flat mode, where writes would bypass the confirmation', () => {
    expect(() =>
      loadConfig({ POSTER_API_TOKEN: TOKEN, WRITE_CONFIRM: 'true', POSTER_TOOL_SEARCH: 'false' }),
    ).toThrow(ConfigError);
  });

  it('refuses a TTL outside 1-1440 minutes', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: TOKEN, CONFIRM_TTL_MIN: '0' })).toThrow(
      ConfigError,
    );
  });

  it('refuses to register without a shared WriteConfirmer', () => {
    const { server } = fakeServer();
    expect(() =>
      registerToolSearch(server, fakePoster().client, baseConfig(), allToolDefinitions),
    ).toThrow(/WriteConfirmer/);
  });
});

describe('confirm_token lifecycle', () => {
  it('issues: the first call writes nothing and returns the plan, token and instruction', async () => {
    const { plan, writes, configs } = setup();

    const pending = await plan();

    expect(writes()).toEqual([]);
    expect(pending).toMatchObject({ status: 'pending_confirmation', unchanged: false });
    expect(pending.instruction).toBe(CONFIRM_INSTRUCTION);
    expect(pending.confirm_token).toEqual(expect.any(String));
    expect(Date.parse(pending.expires_at) - Date.now()).toBeGreaterThan(59 * 60_000);
    // The dropped milk line is spelled out, not left for the reader to infer.
    expect(pending.plan.ingredients).toEqual({
      removed: [{ ingredient_id: '8', name: 'Молоко', brutto: 180, netto: 180 }],
      added: [],
      changed: [
        {
          ingredient_id: 9,
          name: 'Зерно під еспресо',
          changes: [
            { field: 'brutto', before: 8, after: 16 },
            { field: 'netto', before: 20, after: 40 },
          ],
        },
      ],
      unchanged: 0,
    });
    expect(Object.keys(configs.get('poster_call_write_tool')!.inputSchema!)).toContain(
      'confirm_token',
    );
  });

  it('uses: the same call with the token writes once, with the arguments untouched', async () => {
    const confirmed = setup();
    const direct = setup({ writeConfirm: false });

    const { confirm_token } = await confirmed.plan();
    const result = await confirmed.write({ ...call, confirm_token });
    await direct.write(call);

    expect(result.isError).toBeUndefined();
    expect(confirmed.writes()).toHaveLength(1);
    expect(confirmed.writes()[0]).toEqual(direct.writes()[0]);
  });

  it('refuses reuse of a spent token', async () => {
    const { plan, write, writes } = setup();
    const { confirm_token } = await plan();
    await write({ ...call, confirm_token });

    const again = await write({ ...call, confirm_token });

    expect(again.isError).toBe(true);
    expect(JSON.parse(textOf(again))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(writes()).toHaveLength(1);
  });

  it('keeps the token short: the model reads it once and writes it back once', async () => {
    const { plan } = setup();

    const { confirm_token } = await plan();

    expect(confirm_token.length).toBeLessThanOrEqual(120);
    expect(confirm_token).toMatch(/^[\w-]+(\.[\w-]+){6}$/);
  });

  it('expires after CONFIRM_TTL_MIN with CONFIRM_EXPIRED and "repeat the first step"', async () => {
    vi.useFakeTimers();
    const { plan, write, writes } = setup({ confirmTtlMin: 5 });
    const { confirm_token } = await plan();

    vi.advanceTimersByTime(6 * 60_000);
    const result = await write({ ...call, confirm_token });

    expect(result.isError).toBe(true);
    const error = JSON.parse(textOf(result)) as { error: string; message: string };
    expect(error.error).toBe('CONFIRM_EXPIRED');
    expect(error.message).toContain('repeat the first step');
    expect(writes()).toEqual([]);
  });

  it('refuses changed arguments with CONFIRM_MISMATCH', async () => {
    const { plan, write, writes } = setup();
    const { confirm_token } = await plan();

    const result = await write({
      ...call,
      arguments: { ...editArgs, product_name: 'Капучино XL' },
      confirm_token,
    });

    expect(JSON.parse(textOf(result))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(textOf(result)).toContain('repeat the first step');
    expect(writes()).toEqual([]);
  });

  it('refuses a token presented by a different caller', async () => {
    const { plan, write, writes } = setup();
    const { confirm_token } = await plan(call, asCaller('slack-connector'));

    const result = await write({ ...call, confirm_token }, asCaller('someone-else'));

    expect(JSON.parse(textOf(result))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(writes()).toEqual([]);
  });

  it('refuses a tampered or foreign token', async () => {
    const { plan, write, writes } = setup();
    const { confirm_token } = await plan();
    const [body] = confirm_token.split('.');

    for (const token of [`${body}.forged`, 'not-a-token']) {
      const result = await write({ ...call, confirm_token: token });
      expect(JSON.parse(textOf(result))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    }
    expect(writes()).toEqual([]);
  });

  it('refuses when Poster changed after the plan was shown', async () => {
    const { plan, write, writes, setDish } = setup();
    const { confirm_token } = await plan();

    const edited = cappuccino();
    edited.ingredients[1]!.structure_brutto = 200;
    setDish(edited);
    const result = await write({ ...call, confirm_token });

    expect(JSON.parse(textOf(result))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(textOf(result)).toContain('changed since the plan');
    expect(writes()).toEqual([]);
  });

  it('ignores fields the write does not touch: a new cost is not a changed plan', async () => {
    const { plan, write, writes, setDish } = setup();
    const { confirm_token } = await plan();

    setDish({ ...cappuccino(), cost: '1020' });
    const result = await write({ ...call, confirm_token });

    expect(result.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
  });

  it('answers a repeated first step with unchanged=true and a new working token', async () => {
    vi.useFakeTimers();
    const { plan, write, writes } = setup();
    const first = await plan();

    vi.advanceTimersByTime(61 * 60_000);
    const expired = await write({ ...call, confirm_token: first.confirm_token });
    expect(JSON.parse(textOf(expired))).toMatchObject({ error: 'CONFIRM_EXPIRED' });

    const second = await plan();
    expect(second.unchanged).toBe(true);
    expect(second.confirm_token).not.toBe(first.confirm_token);
    expect(second.plan).toEqual(first.plan);

    const result = await write({ ...call, confirm_token: second.confirm_token });
    expect(result.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
  });

  it('reports unchanged=false when Poster moved between the two first steps', async () => {
    const { plan, setDish } = setup();
    await plan();

    setDish({ ...cappuccino(), product_name: 'Капучино (новий)' });

    expect((await plan()).unchanged).toBe(false);
  });

  it('starts over after a successful write: the same request is asked about again', async () => {
    const { plan, write } = setup();
    const { confirm_token } = await plan();
    await write({ ...call, confirm_token });

    expect((await plan()).unchanged).toBe(false);
  });

  it('plans a create from its arguments alone, without reading Poster', async () => {
    const { plan, call: posterCall } = setup();

    const pending = await plan({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Олена', client_groups_id_client: 1 },
    });

    expect(posterCall).not.toHaveBeenCalled();
    expect(pending.plan).toMatchObject({
      tool: 'poster_clients_create_client',
      set: { client_name: 'Олена', client_groups_id_client: 1 },
    });
  });

  it('still validates arguments before planning', async () => {
    const { write, call: posterCall } = setup();

    const result = await write({ ...call, arguments: { product_id: 3 } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Invalid arguments');
    expect(posterCall).not.toHaveBeenCalled();
  });
});

describe('planWrite', () => {
  const readTools = new Map(
    allToolDefinitions.filter((def) => def.kind === 'read').map((def) => [def.name, def]),
  );
  const toolNamed = (name: string) => allToolDefinitions.find((def) => def.name === name)!;
  const clientReturning = (value: unknown) =>
    ({ call: vi.fn(() => Promise.resolve(value)) }) as unknown as PosterClient;

  it('compares across read/write encodings: strings, per-spot maps, renamed fields', async () => {
    const plan = await planWrite(
      toolNamed('poster_menu_update_dish'),
      {
        ...editArgs,
        product_name: 'Капучино 300',
        price: 12000,
        visible: { '1': 1 },
        ingredients: [
          { ingredient_id: 9, type: 1, brutto: 8, netto: 20, lock: 0, clear: 0 },
          { ingredient_id: 8, type: 1, brutto: 180, netto: 180, lock: 0, clear: 0 },
        ],
      },
      readTools,
      clientReturning(cappuccino()),
    );

    expect(plan.changes).toEqual([
      { field: 'product_name', before: 'Капучино', after: 'Капучино 300' },
    ]);
    expect(plan.unchanged).toEqual(
      expect.arrayContaining(['product_color', 'price', 'visible', 'workshop']),
    );
    expect(plan.ingredients).toMatchObject({ removed: [], added: [], changed: [], unchanged: 2 });
    expect(plan.before_from).toEqual({
      tool: 'poster_menu_get_product',
      arguments: { product_id: 3 },
    });
  });

  it('reports a failed read instead of an empty diff', async () => {
    const posterClient = {
      call: vi.fn(() => Promise.reject(new PosterApiError(10, 'Product not found'))),
    } as unknown as PosterClient;

    const plan = await planWrite(
      toolNamed('poster_menu_remove_product'),
      { product_id: 404 },
      readTools,
      posterClient,
    );

    expect(plan.before_error).toBe('Poster API error 10: Product not found');
    expect(plan.set).toEqual({ product_id: 404 });
  });

  it('shows what a delete removes, unwrapping a one-record list', async () => {
    const plan = await planWrite(
      toolNamed('poster_clients_remove_client'),
      { id: 7 },
      readTools,
      clientReturning([{ client_id: '7', firstname: 'Олена' }]),
    );

    expect(plan.current).toEqual({ client_id: '7', firstname: 'Олена' });
    expect(plan.before_from).toEqual({ tool: 'poster_clients_get_client', arguments: { id: 7 } });
  });

  it('shows a deleted dish by what identifies it, not the whole read', async () => {
    const plan = await planWrite(
      toolNamed('poster_menu_remove_product'),
      { product_id: 3 },
      readTools,
      clientReturning({
        ...cappuccino(),
        category_name: 'Класика',
        photo: '/upload/x.jpeg',
        group_modifications: [{ dish_modification_group_id: 12, modifications: [] }],
      }),
    );

    expect(plan.current).toEqual({
      product_id: '3',
      product_name: 'Капучино',
      category_name: 'Класика',
      type: '2',
    });
  });

  it('narrows a modifier removal to the group, by id and name only', async () => {
    const dish = {
      ...cappuccino(),
      group_modifications: [
        {
          dish_modification_group_id: 12,
          name: 'Молоко',
          num_min: 1,
          num_max: 1,
          type: 1,
          modifications: [
            {
              dish_modification_id: 224,
              name: 'Соєве Банан',
              ingredient_id: 1386,
              brutto: 180,
              price: 0,
              photo_large: '/upload/m.jpeg',
              last_modified_time: '2026-10-01 08:29:24',
            },
          ],
        },
      ],
    };

    const plan = await planWrite(
      toolNamed('poster_menu_remove_dish_modifiers'),
      { product_id: 3, dish_modification_group_id: 12, dish_modification_ids: [224] },
      readTools,
      clientReturning(dish),
    );

    expect(plan.current).toEqual({
      dish_modification_group_id: 12,
      name: 'Молоко',
      num_min: 1,
      num_max: 1,
      modifications: [{ dish_modification_id: 224, name: 'Соєве Банан' }],
    });
  });

  it('falls back to top-level scalars for a record with no field list', async () => {
    const plan = await planWrite(
      toolNamed('poster_finance_remove_tax'),
      { tax_id: 2 },
      readTools,
      clientReturning({ tax_id: '2', name: 'ПДВ', value: '20', rates: [{ a: 1 }], photo: 'x' }),
    );

    expect(plan.current).toEqual({ tax_id: '2', name: 'ПДВ', value: '20' });
  });

  it('treats Poster number strings and per-spot maps as the numbers they hold', () => {
    expect(sameValue('12000', 12000)).toBe(true);
    expect(sameValue('1.50', 1.5)).toBe(true);
    expect(sameValue({ '1': '12000', '2': '12000' }, 12000)).toBe(true);
    expect(sameValue({ '1': '12000', '2': '13000' }, 12000)).toBe(false);
    expect(sameValue({ '1': '12000' }, { '1': 12500 })).toBe(false);
    expect(sameValue('', undefined)).toBe(true);
    expect(sameValue('grey', 'red')).toBe(false);
  });
});

describe('over Streamable HTTP', () => {
  let httpServer: Server | undefined;

  afterEach(async () => {
    await new Promise((resolve) => httpServer?.close(resolve));
  });

  it('plans, then writes on the confirmed repeat, bound to the authenticated credential', async () => {
    const secret = 'a'.repeat(32);
    const config = baseConfig({
      transport: 'http',
      httpAuthToken: secret,
      publicUrl: 'http://localhost:8080',
      port: 0,
    });
    const poster = fakePoster();
    // One confirmer for the process, a fresh McpServer per request -- as index.ts wires it.
    const confirmer = new WriteConfirmer({ ttlMs: 60 * 60_000, secret });
    httpServer = await startHttpServer(config, () => {
      const server = new McpServer({ name: 'test', version: '0.0.0' });
      registerToolSearch(server, poster.client, config, allToolDefinitions, confirmer);
      return server;
    });
    const url = new URL(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      }),
    );

    const first = await client.callTool({ name: 'poster_call_write_tool', arguments: call });
    const pending = JSON.parse(textOf(first)) as Pending;
    expect(pending.status).toBe('pending_confirmation');
    expect(poster.writes()).toEqual([]);

    const second = await client.callTool({
      name: 'poster_call_write_tool',
      arguments: { ...call, confirm_token: pending.confirm_token },
    });
    expect(second.isError).toBeFalsy();
    expect(poster.writes()).toHaveLength(1);

    // The binding is the credential the request authenticated with: a token planned over HTTP
    // is refused when presented by a caller with no credential, through the same confirmer.
    const third = JSON.parse(
      textOf(await client.callTool({ name: 'poster_call_write_tool', arguments: call })),
    ) as Pending;
    const local = fakeServer();
    registerToolSearch(local.server, poster.client, config, allToolDefinitions, confirmer);
    const foreign = await local.handlers.get('poster_call_write_tool')!({
      ...call,
      confirm_token: third.confirm_token,
    });
    expect(textOf(foreign)).toContain('issued to a different caller');
    expect(poster.writes()).toHaveLength(1);
    await client.close();
  });
});

/**
 * Poster for creates: the lists the duplicate check reads, and creates that land in them -- or,
 * with `loseResponse`, land in them while the caller sees a timeout.
 */
function listPoster() {
  const products = [
    { product_id: '7', product_name: 'Лате ', category_name: 'Класика', type: '2' },
    { product_id: '1215', product_name: 'Гарбузовий лате', category_name: 'Класика', type: '2' },
    { product_id: '3', product_name: 'Капучино', category_name: 'Класика', type: '2' },
  ];
  const clients = [
    { client_id: '11', firstname: 'Олена', lastname: 'К', phone: '+380671234567', delete: '0' },
    { client_id: '12', firstname: 'Ігор', lastname: 'М', phone: '+380509998877', delete: '1' },
  ];
  let loseResponse = false;
  let failLists = false;
  const call = vi.fn((options: PosterCallOptions) => {
    const lists: Record<string, unknown[]> = {
      'menu.getProducts': products,
      'menu.getPrepacks': [],
      // Poster matches the phone filter exactly as stored, which is what makes spelling matter.
      'clients.getClients': clients.filter((c) => c.phone === options.query?.['phone']),
    };
    if (options.method in lists) {
      return failLists
        ? Promise.reject(new PosterApiError(42, 'Temporarily unavailable'))
        : Promise.resolve(structuredClone(lists[options.method]));
    }
    if (options.method === 'menu.createProduct') {
      const body = options.body as { product_name: string };
      products.push({
        product_id: '900',
        product_name: body.product_name,
        category_name: 'Класика',
        type: '3',
      });
      return loseResponse ? Promise.reject(new Error('socket hang up')) : Promise.resolve(900);
    }
    return Promise.resolve({ response: 1 });
  });
  const writes = () => call.mock.calls.filter(([options]) => !options.method.includes('.get'));
  return {
    client: { call } as unknown as PosterClient,
    call,
    writes,
    loseResponses: () => {
      loseResponse = true;
    },
    failLists: () => {
      failLists = true;
    },
  };
}

describe('creates: the duplicate check stands in for "before"', () => {
  const secret = 'x'.repeat(32);
  const newConfirmer = () => new WriteConfirmer({ ttlMs: 60 * 60_000, secret });

  function register(poster: ReturnType<typeof listPoster>, confirmer = newConfirmer()) {
    const { server, handlers } = fakeServer();
    registerToolSearch(server, poster.client, baseConfig(), allToolDefinitions, confirmer);
    const write = (input: Record<string, unknown>) =>
      handlers.get('poster_call_write_tool')!(input, asCaller('slack-connector')) as Promise<{
        isError?: boolean;
      }>;
    const plan = async (input: Record<string, unknown>) =>
      JSON.parse(textOf(await write(input))) as Pending;
    return { write, plan };
  }

  const createProduct = (product_name: string) => ({
    name: 'poster_menu_create_product',
    arguments: { product_name, menu_category_id: 8 },
  });

  it('still waits for approval when nothing matches', async () => {
    const poster = listPoster();
    const { plan } = register(poster);

    const pending = await plan(createProduct('Флет вайт XL'));

    expect(pending.status).toBe('pending_confirmation');
    expect(pending.instruction).toBe(CONFIRM_INSTRUCTION);
    expect(pending.plan.existing).toEqual([]);
    expect(pending.plan.existing_check).toContain('"Флет вайт XL"');
    expect(pending.plan.note).toContain('not an approval');
    expect(poster.writes()).toEqual([]);
  });

  it('lists an existing record across case, stray spaces and і/и spellings', async () => {
    const { plan } = register(listPoster());

    const latte = await plan(createProduct('лате'));
    const cappuccino = await plan(createProduct('Капучіно'));

    expect(latte.plan.existing).toEqual([
      { product_id: '7', product_name: 'Лате ', category_name: 'Класика' },
    ]);
    expect(cappuccino.plan.existing).toEqual([
      { product_id: '3', product_name: 'Капучино', category_name: 'Класика' },
    ]);
  });

  it('does not count a name that only shares a word', async () => {
    const { plan } = register(listPoster());

    const pending = await plan(createProduct('Гарбузовий'));

    expect(pending.plan.existing).toEqual([]);
  });

  it('writes when the user approves despite a listed match', async () => {
    const poster = listPoster();
    const { plan, write } = register(poster);
    const { confirm_token } = await plan(createProduct('Лате'));

    const result = await write({ ...createProduct('Лате'), confirm_token });

    expect(result.isError).toBeUndefined();
    expect(poster.writes()).toHaveLength(1);
  });

  it('turns a lost response into a question, not a second create', async () => {
    const poster = listPoster();
    const { plan, write } = register(poster);
    const first = await plan(createProduct('Раф'));

    // Poster creates it, the reply never arrives.
    poster.loseResponses();
    const lost = await write({ ...createProduct('Раф'), confirm_token: first.confirm_token });
    // The model retries with its token: spent.
    const retry = await write({ ...createProduct('Раф'), confirm_token: first.confirm_token });
    // It repeats the first step: the record is there, and this is not the plan the user approved.
    const second = await plan(createProduct('Раф'));

    expect(lost.isError).toBe(true);
    expect(JSON.parse(textOf(retry))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(second.unchanged).toBe(false);
    expect(second.plan.existing).toEqual([
      { product_id: '900', product_name: 'Раф', category_name: 'Класика' },
    ]);
    expect(poster.writes()).toHaveLength(1);
  });

  it('refuses a replayed token after a restart once the record exists', async () => {
    const poster = listPoster();
    const before = register(poster);
    const { confirm_token } = await before.plan(createProduct('Раф'));
    await before.write({ ...createProduct('Раф'), confirm_token });

    // A new process: same signing secret, empty spent set.
    const after = register(poster, newConfirmer());
    const replay = await after.write({ ...createProduct('Раф'), confirm_token });

    expect(JSON.parse(textOf(replay))).toMatchObject({ error: 'CONFIRM_MISMATCH' });
    expect(textOf(replay)).toContain('matching record now exists');
    expect(poster.writes()).toHaveLength(1);
  });

  it('matches customers by phone in any spelling, skipping deleted ones', async () => {
    const { plan } = register(listPoster());
    const createClient = (phone: string) => ({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Олена', phone },
    });

    const found = await plan(createClient('067 123 45 67'));
    const deleted = await plan(createClient('+380509998877'));

    expect(found.plan.existing).toEqual([
      { client_id: '11', firstname: 'Олена', lastname: 'К', phone: '+380671234567' },
    ]);
    expect(deleted.plan.existing).toEqual([]);
  });

  it('says so when a customer has no phone to check, and still waits for approval', async () => {
    const poster = listPoster();
    const { plan } = register(poster);

    const pending = await plan({
      name: 'poster_clients_create_client',
      arguments: { client_name: 'Олена' },
    });

    expect(pending.status).toBe('pending_confirmation');
    expect(pending.plan.existing).toBeUndefined();
    expect(pending.plan.existing_check).toMatch(/^Not checked/);
    expect(poster.call).not.toHaveBeenCalled();
  });

  it('reports a failed check instead of an empty list', async () => {
    const poster = listPoster();
    poster.failLists();
    const { plan } = register(poster);

    const pending = await plan(createProduct('Раф'));

    expect(pending.status).toBe('pending_confirmation');
    expect(pending.plan.existing).toBeUndefined();
    expect(pending.plan.existing_error).toBe('Poster API error 42: Temporarily unavailable');
  });

  it('reads every duplicate list through a method the catalog reads too', () => {
    const readMethods = new Set(
      allToolDefinitions.filter((def) => def.kind === 'read').map((def) => def.posterMethod),
    );
    for (const [tool, spec] of Object.entries(DUPLICATES)) {
      const def = allToolDefinitions.find((candidate) => candidate.name === tool);
      expect(def?.kind, tool).toBe('write');
      expect(tool, tool).toMatch(/_create_/);
      expect(readMethods, tool).toContain(spec.method);
      expect(SNAPSHOTS[tool], tool).toBeUndefined();
    }
  });
});
