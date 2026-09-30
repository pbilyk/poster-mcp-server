import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { generateText } from 'ai';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { logger } from '../src/logger.js';
import type { PosterClient } from '../src/posterClient.js';
import { registerRouter } from '../src/router/router.js';
import { allToolDefinitions } from '../src/tools/index.js';
import { expandQuery } from '../src/tools/queryTerms.js';
import { createRanker } from '../src/tools/toolSearch.js';
import { defineTool } from '../src/tools/types.js';

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  generateText: vi.fn(),
}));

const generate = vi.mocked(generateText);

const config = {
  posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
  allowWrite: false,
  allowDelete: false,
  auditLog: false,
  router: {
    aiGatewayApiKey: 'gw-key',
    jevModel: 'typesafe-ai/jev',
    argsModel: 'anthropic/claude-haiku-4.5',
    confidenceHigh: 0.8,
    confidenceLow: 0.5,
    maxResponseChars: 1500,
  },
} as Config;

function readTool(name: string, title: string) {
  return defineTool({
    name,
    title,
    description: `${title} from Poster.`,
    kind: 'read',
    posterMethod: 'menu.getProducts',
    httpMethod: 'GET',
    inputSchema: { limit: z.number().int().optional() },
    buildRequest: (input) => ({ query: { limit: input.limit } }),
  });
}

const tools = [
  readTool('poster_menu_get_products', 'List products'),
  readTool('poster_storage_get_leftovers', 'Stock leftovers'),
  readTool('poster_dash_get_analytics', 'Sales analytics'),
  defineTool({
    name: 'poster_clients_create_client',
    title: 'Create customer',
    description: 'Creates a customer.',
    kind: 'write',
    posterMethod: 'clients.createClient',
    httpMethod: 'POST',
    inputSchema: { client_name: z.string() },
    buildRequest: (input) => ({ body: input }),
  }),
];

/** A Jev answer: tool probabilities, overall confidence, and the write-intent score. */
function jevReply(confidence: number, isWrite = 0.01) {
  return new Response(
    JSON.stringify({
      model: 'typesafe-ai/jev',
      answers: {
        tool: {
          type: 'choice',
          choice: 'poster_menu_get_products',
          probabilities: {
            poster_menu_get_products: 0.7,
            poster_storage_get_leftovers: 0.2,
            poster_dash_get_analytics: 0.1,
          },
          confidence,
        },
        is_write: { type: 'noul', noul: isWrite },
      },
    }),
    { status: 200 },
  );
}

const usage = { inputTokens: 10, outputTokens: 5 };

/** Tool-call reply for the args step, plain text for the answer step. */
function llmReplies(...inputs: unknown[]) {
  const queue = [...inputs];
  generate.mockImplementation(((options: { tools?: Record<string, unknown> }) =>
    Promise.resolve(
      options.tools
        ? {
            toolCalls: [{ toolName: Object.keys(options.tools)[0], input: queue.shift() }],
            usage,
          }
        : { text: 'Продуктів: 2.', usage },
    )) as never);
}

function setup(posterReply: unknown = [{ product_id: 1 }, { product_id: 2 }]) {
  let handler!: (input: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  const server = {
    registerTool: vi.fn((_name: string, _config: unknown, h: typeof handler) => {
      handler = h;
    }),
  } as unknown as McpServer;
  const call = vi.fn(() => Promise.resolve(posterReply));
  const counts = registerRouter(server, { call } as unknown as PosterClient, config, tools);
  const ask = async (question: string) => (await handler({ question })).content[0]!.text;
  return { ask, call, counts };
}

const toolsOffered = (callIndex: number) =>
  Object.keys((generate.mock.calls[callIndex]![0] as { tools: object }).tools);

beforeEach(() => {
  generate.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('poster_ask', () => {
  it('routes only the enabled read tools', () => {
    expect(setup().counts).toEqual({ searchable: 3, skipped: 1 });
  });

  it('high confidence: offers one tool, calls Poster, cites the source, logs one decision', async () => {
    const fetchJev = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(jevReply(0.9)));
    vi.stubGlobal('fetch', fetchJev);
    const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
    llmReplies({ limit: 5 });
    const { ask, call } = setup();

    const text = await ask('скільки продуктів?');

    const [url, init] = fetchJev.mock.calls[0]!;
    expect(url).toBe('https://ai-gateway.vercel.sh/typesafe/v1/systemone');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer gw-key' });
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'typesafe-ai/jev' });
    expect(toolsOffered(0)).toEqual(['poster_menu_get_products']);
    expect(call).toHaveBeenCalledOnce();
    expect(text).toBe('Продуктів: 2.\nджерело: poster_menu_get_products (впевненість 0.90)');
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]![0]).toBe('route_decision');
    expect(audit.mock.calls[0]![1]).toMatchObject({
      gate: 'high',
      tool: 'poster_menu_get_products',
      args: { limit: 5 },
    });
  });

  it('mid confidence: lets the model pick among the top 3', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.6))),
    );
    llmReplies({});
    const { ask } = setup();

    await ask('залишки чи продажі?');

    expect(toolsOffered(0)).toEqual([
      'poster_menu_get_products',
      'poster_storage_get_leftovers',
      'poster_dash_get_analytics',
    ]);
  });

  it('low confidence: asks one clarifying question without calling Poster or the LLM', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.3))),
    );
    const { ask, call } = setup();

    const text = await ask('ну як там?');

    expect(text).toContain('?');
    expect(call).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('write intent: refuses without executing anything', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.95, 0.97))),
    );
    const { ask, call } = setup();

    const text = await ask('видали клієнта Івана');

    expect(text).toContain('лише читає');
    expect(call).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('retries the args step once with the zod issues, then executes the valid call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.9))),
    );
    llmReplies({ limit: 'five' }, { limit: 5 });
    const { ask, call } = setup();

    await ask('п’ять продуктів');

    expect(generate).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(generate.mock.calls[1]![0])).toContain('Expected number');
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]).toMatchObject([{ query: { limit: 5 } }]);
  });

  it('gives up after a second invalid attempt without calling Poster', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.9))),
    );
    llmReplies({ limit: 'five' }, { limit: 'still five' });
    const { ask, call } = setup();

    const text = await ask('п’ять продуктів');

    expect(generate).toHaveBeenCalledTimes(2);
    expect(call).not.toHaveBeenCalled();
    expect(text).toMatch(/не вдалося/i);
  });

  it('falls back to the keyword ranker when Jev fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network down'))),
    );
    llmReplies({});
    const { ask, call } = setup();

    const text = await ask('list products');

    expect(toolsOffered(0)).toContain('poster_menu_get_products');
    expect(toolsOffered(0).length).toBeLessThanOrEqual(8);
    expect(call).toHaveBeenCalledOnce();
    expect(text).toMatch(/джерело: poster_menu_get_products \(впевненість н\/д\)$/);
  });

  it('retries Jev once on 429, honoring Retry-After, before falling back', async () => {
    const fetchJev = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(jevReply(0.9));
    vi.stubGlobal('fetch', fetchJev);
    const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
    llmReplies({});
    const { ask } = setup();

    await ask('скільки продуктів?');

    expect(fetchJev).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls[0]![1]).toMatchObject({ gate: 'high' });
  });

  it("puts the gateway's error message in jevError", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: 'Model not enabled for team' } }), {
            status: 403,
          }),
        ),
      ),
    );
    const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
    llmReplies({});
    const { ask } = setup();

    await ask('list products');

    expect(audit.mock.calls[0]![1]).toMatchObject({
      gate: 'fallback',
      jevError: 'Jev HTTP 403: Model not enabled for team',
    });
  });

  it('narrows an oversized list to the rows the question names before answering', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.9))),
    );
    llmReplies({});
    const rows = Array.from({ length: 900 }, (_, i) => ({
      ingredient_name: `Інгредієнт номер ${i} з довгою назвою для обсягу`,
      ingredient_left: '1.0000000',
      prime_cost: 12345,
    }));
    rows.push({ ingredient_name: 'Молоко 2,5%', ingredient_left: '14.5000000', prime_cost: 4200 });
    const { ask } = setup(rows);

    await ask('Скільки залишилося молока на складі?');

    const prompt = (generate.mock.calls[1]![0] as { prompt: string }).prompt;
    expect(prompt).toContain('Молоко 2,5%');
    expect(prompt).not.toContain('Інгредієнт номер 5 ');
  });

  it('caps the answer length and asks for bare facts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jevReply(0.9))),
    );
    llmReplies({});
    const { ask } = setup();

    await ask('скільки продуктів?');

    const options = generate.mock.calls[1]![0] as { maxOutputTokens?: number; system: string };
    expect(options.maxOutputTokens).toBe(400);
    expect(options.system).toMatch(/без коментарів/i);
  });
});

describe('routing vocabulary', () => {
  const reads = allToolDefinitions.filter((def) => def.kind === 'read');

  it('ranks the receipts list first for "чеки", not online orders', () => {
    const [top] = createRanker(reads)(expandQuery('Скільки чеків було сьогодні?').groups);
    expect(top!.name).toBe('poster_transactions_get_transactions');
  });
});
