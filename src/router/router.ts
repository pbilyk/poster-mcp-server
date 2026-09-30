import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createGateway, generateText, jsonSchema, tool, type LanguageModelUsage } from 'ai';
import { z } from 'zod';
import type { Config } from '../config.js';
import { ConfigError } from '../errors.js';
import { logger, redactSecrets } from '../logger.js';
import type { PosterClient } from '../posterClient.js';
import { expandQuery } from '../tools/queryTerms.js';
import { createToolExecutor, isToolEnabled } from '../tools/registry.js';
import { createRanker, inputJsonSchema } from '../tools/toolSearch.js';
import { summarize } from '../tools/toolSignature.js';
import type { ErasedToolDefinition } from '../tools/types.js';
import { issueConfirmToken, redeemConfirmToken } from './confirm.js';
import { routeWithJev } from './jev.js';

/** Jev's `is_write` probability at or above which a question is treated as a write request. */
const WRITE_THRESHOLD = 0.5;
/** Candidates handed to the args model when Jev is unavailable. */
const FALLBACK_CANDIDATES = 8;
/** Poster result characters the answer model sees; the rest is cut and the cut is announced. */
const MAX_ANSWER_INPUT_CHARS = 60_000;
const LLM_TIMEOUT_MS = 20_000;

const argsSystem = (kind: 'read' | 'write') =>
  `You fill the arguments of exactly one Poster POS ${kind} tool for a ` +
  `${kind === 'read' ? 'question' : 'change request'} from restaurant ` +
  'staff, usually in Ukrainian. Call exactly one tool. Resolve relative dates ("сьогодні", ' +
  '"вчора", "цього тижня") against the date given in the message, in the format each ' +
  'parameter asks for. Leave out optional parameters the message gives no basis for.';

const answerSystem = (maxChars: number) =>
  'Ти відповідаєш працівникам закладу на питання про їхню касу Poster. Відповідай українською, ' +
  `не більше ${maxChars} символів, лише фактами з наданих даних: без коментарів, припущень, ` +
  'порад і висновків. Без JSON, таблиць і заголовків. Список — не більше 10 пунктів: якщо ' +
  'їх більше, наведи 10 і допиши «…і ще N». Суми ' +
  'подавай у гривнях; якщо в описі даних сказано, що суми в мінорних одиницях (копійках), ' +
  'поділи їх на 100. Якщо даних не вистачає для відповіді, так і ' +
  'скажи одним реченням. Не згадуй назви інструментів.';
/** Enough for ten list lines; a longer answer is the model padding, not the data. */
const ANSWER_MAX_TOKENS = 400;

const writeHint = (doRegistered: boolean) =>
  'poster_ask лише читає дані з Poster і нічого не змінює. ' +
  (doRegistered
    ? 'Щоб змінити дані, скористайтеся poster_do: він спершу покаже, що саме зміниться.'
    : 'Створити, змінити чи видалити запис тут не можна — зробіть це в самому Poster.');

const READ_HINT =
  'poster_do лише змінює дані, а це схоже на питання. Щоб щось дізнатися, скористайтеся ' +
  'poster_ask. Якщо ж потрібно щось змінити, уточніть, будь ласка, що саме?';

const SUMMARY_SYSTEM =
  'Одним-двома реченнями українською опиши, що саме зміниться в Poster, якщо виконати цей ' +
  'виклик. Лише факти з параметрів, без порад і застережень. Не згадуй назви інструментів.';

const TOKEN_REFUSED = {
  invalid: 'Код підтвердження недійсний. Нічого не змінено — запросіть новий попередній перегляд.',
  expired:
    'Термін дії коду підтвердження минув (10 хвилин). Нічого не змінено — запросіть новий ' +
    'попередній перегляд.',
  used: 'Цей код підтвердження вже використано. Нічого не змінено повторно.',
  not_allowlisted: 'Ця дія більше не дозволена. Нічого не змінено.',
  args_invalid: 'Параметри в коді підтвердження більше не проходять перевірку. Нічого не змінено.',
} as const;

const ARGS_FAILED =
  'Не вдалося підібрати параметри запиту до Poster. Переформулюйте питання, будь ласка.';

const UNAVAILABLE = 'Не вдалося відповісти: сервіс тимчасово недоступний. Спробуйте пізніше.';

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

/**
 * One question back instead of a guess. ponytail: option labels are the catalog's English
 * titles; ask the LLM for a Ukrainian rephrasing if staff find them confusing.
 */
function clarify(options: readonly ErasedToolDefinition[]): string {
  if (options.length === 0) {
    return 'Не зрозумів, що саме потрібно знайти в Poster. Уточніть, будь ласка, питання?';
  }
  const titles = options.map((def) => `«${def.title}»`);
  const last = titles.pop()!;
  return `Уточніть, будь ласка: вас цікавить ${titles.length > 0 ? `${titles.join(', ')} чи ${last}` : last}?`;
}

/**
 * An oversized list is cut before the answer model sees it, and the cut can drop exactly the row
 * the question is about (918 leftovers, "молоко" far past the first 60k chars). So a list over
 * the limit is first narrowed to rows whose text mentions a question word. ponytail: prefix match
 * on raw question words ("молока" -> "моло"); stem via the glossary if it misses inflections.
 */
function narrowToQuestion(raw: string, question: string): { text: string; note?: string } {
  if (raw.length <= MAX_ANSWER_INPUT_CHARS) return { text: raw };
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    return { text: raw };
  }
  if (!Array.isArray(rows)) return { text: raw };
  const stems = [
    ...new Set(
      question
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 4)
        .map((word) => word.slice(0, Math.max(4, word.length - 2))),
    ),
  ];
  const hits = (rows as unknown[]).filter(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      Object.values(row).some(
        (value) =>
          typeof value === 'string' && stems.some((stem) => value.toLowerCase().includes(stem)),
      ),
  );
  if (hits.length === 0) return { text: raw };
  return {
    text: JSON.stringify(hits),
    note: `лише ${hits.length} з ${rows.length} записів, що згадують слова питання`,
  };
}

function addUsage(total: { input: number; output: number }, usage: LanguageModelUsage): void {
  total.input += usage.inputTokens ?? 0;
  total.output += usage.outputTokens ?? 0;
}

type Tokens = { input: number; output: number };
type Timed = <T>(step: string, fn: () => Promise<T>) => Promise<T>;
interface Picked {
  def: ErasedToolDefinition;
  args: unknown;
  confidence?: number;
}

/**
 * The routing pipeline over one pool of tools, shared by `poster_ask` (reads) and `poster_do`
 * (allowlisted writes): Jev picks (keyword ranker if Jev is down), the confidence gate takes its
 * pick, lets the args model choose among the top 3, or asks back; the args model fills the
 * arguments, validated with zod, one retry carrying the issues. `wrongIntent` turns Jev's
 * `is_write` into a refusal when the request belongs to the other tool.
 */
function createRoute(
  pool: readonly ErasedToolDefinition[],
  config: Config,
  kind: 'read' | 'write',
  wrongIntent: (isWrite: number) => { gate: string; text: string } | undefined,
) {
  const router = config.router!;
  const byName = new Map(pool.map((def) => [def.name, def]));
  const options = Object.fromEntries(
    pool.map((def) => [def.name, `${def.title}: ${summarize(def.description)}`]),
  );
  const rank = createRanker(pool);
  const model = createGateway({ apiKey: router.aiGatewayApiKey })(router.argsModel);
  const jevInstructions =
    kind === 'read'
      ? 'Which Poster POS read tool answers this question?'
      : 'Which Poster POS write tool makes this change?';

  /** Pick + fill in one forced tool call; one retry carrying the zod issues. */
  const pickArgs = async (
    prompt: string,
    candidates: readonly ErasedToolDefinition[],
    tokens: Tokens,
  ): Promise<{ def: ErasedToolDefinition; args: unknown } | undefined> => {
    const tools = Object.fromEntries(
      candidates.map((def) => [
        def.name,
        tool({
          description: def.description,
          inputSchema: jsonSchema(inputJsonSchema(def) as Parameters<typeof jsonSchema>[0]),
        }),
      ]),
    );
    let feedback = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await generateText({
        model,
        system: argsSystem(kind),
        prompt: prompt + feedback,
        tools,
        toolChoice: 'required',
        abortSignal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      });
      addUsage(tokens, result.usage);
      const call = result.toolCalls[0];
      const def = call ? byName.get(call.toolName) : undefined;
      if (!call || !def) return undefined;

      const parsed = z.object(def.inputSchema).safeParse(call.input ?? {});
      if (parsed.success) return { def, args: parsed.data };
      const issues = parsed.error.issues
        .map((issue) => `- ${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('\n');
      feedback =
        `\n\nYour previous call ${def.name}(${JSON.stringify(call.input)}) failed validation:\n` +
        `${issues}\nCall again with corrected arguments.`;
    }
    return undefined;
  };

  const route = async (
    state: string,
    question: string,
    tokens: Tokens,
    log: Record<string, unknown>,
    timed: Timed,
  ): Promise<Picked | CallToolResult> => {
    let candidates: ErasedToolDefinition[];
    let confidence: number | undefined;
    try {
      const jev = await timed('jev', () =>
        routeWithJev(state, options, router.aiGatewayApiKey, router.jevModel, jevInstructions),
      );
      log['jevTop3'] = jev.top;
      log['confidence'] = jev.confidence;
      log['isWrite'] = jev.isWrite;
      const top = jev.top.flatMap((hit) => byName.get(hit.tool) ?? []);
      const refusal = wrongIntent(jev.isWrite);
      if (refusal) {
        log['gate'] = refusal.gate;
        return textResult(refusal.text);
      }
      if (jev.confidence < router.confidenceLow || top.length === 0) {
        log['gate'] = 'low';
        return textResult(clarify(top));
      }
      confidence = jev.confidence;
      log['gate'] = confidence >= router.confidenceHigh ? 'high' : 'mid';
      candidates = log['gate'] === 'high' ? top.slice(0, 1) : top;
    } catch (error) {
      log['gate'] = 'fallback';
      log['jevError'] = error instanceof Error ? error.message : String(error);
      candidates = rank(expandQuery(question).groups).slice(0, FALLBACK_CANDIDATES);
      if (candidates.length === 0) return textResult(clarify([]));
    }

    const picked = await timed('args', () => pickArgs(state, candidates, tokens));
    if (!picked) return textResult(ARGS_FAILED, true);
    log['tool'] = picked.def.name;
    log['args'] = redactSecrets(picked.args);
    return { ...picked, confidence };
  };

  return { route, model };
}

/** Per-request bookkeeping for one `route_decision` audit line. */
function startDecision(log: Record<string, unknown>) {
  const startedAt = Date.now();
  const ms: Record<string, number> = {};
  const timed: Timed = async (step, fn) => {
    const stepStart = Date.now();
    try {
      return await fn();
    } finally {
      ms[step] = Date.now() - stepStart;
    }
  };
  const finish = (llmUsage: Record<string, Tokens>) => {
    ms['total'] = Date.now() - startedAt;
    // Not `tokens`: redactSecrets masks any key that looks like a credential.
    logger.audit('route_decision', { ...log, ms, llmUsage });
  };
  return { timed, finish };
}

const todayState = (question: string, context?: string) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
  return (
    `Сьогодні ${today} (Europe/Kyiv).` +
    (context ? `\nКонтекст: ${context}` : '') +
    `\nПитання: ${question}`
  );
};

/**
 * The write tools `poster_do` may route to, checked once per registration (the first one runs at
 * startup, so a bad POSTER_ROUTER_WRITE_TOOLS stops the server). Empty = `poster_do` is off.
 */
function allowlistedWrites(
  config: Config,
  definitions: readonly ErasedToolDefinition[],
): ErasedToolDefinition[] {
  const names = config.router!.writeTools;
  if (!config.allowWrite || names.length === 0) return [];
  const byName = new Map(definitions.map((def) => [def.name, def]));
  return names.map((name) => {
    const def = byName.get(name);
    if (!def) throw new ConfigError(`POSTER_ROUTER_WRITE_TOOLS: unknown tool "${name}"`);
    if (def.kind === 'delete') {
      throw new ConfigError(
        `POSTER_ROUTER_WRITE_TOOLS: "${name}" is a delete tool; delete tools are never routable`,
      );
    }
    if (def.kind !== 'write') {
      throw new ConfigError(`POSTER_ROUTER_WRITE_TOOLS: "${name}" is not a write tool`);
    }
    return def;
  });
}

/**
 * Registers `poster_ask`: one natural-language question in, one short Ukrainian answer out. The
 * client never sees the catalog; routing happens here (see `createRoute`), then the shared
 * executor calls Poster and the answer model condenses the result.
 *
 * Only read tools are ever `poster_ask` candidates, so a write cannot be executed from it by
 * construction; Jev's `is_write` answer exists to say so instead of answering a write with a read.
 * With writes allowed and POSTER_ROUTER_WRITE_TOOLS set, `poster_do` is registered too.
 */
export function registerRouter(
  server: McpServer,
  client: PosterClient,
  config: Config,
  definitions: readonly ErasedToolDefinition[],
): { searchable: number; skipped: number } {
  const router = config.router!;
  const reads = definitions.filter((def) => def.kind === 'read' && isToolEnabled(def.kind, config));
  const writes = allowlistedWrites(config, definitions);
  const hint = writeHint(writes.length > 0);
  const { route, model } = createRoute(reads, config, 'read', (isWrite) =>
    isWrite >= WRITE_THRESHOLD ? { gate: 'write', text: hint } : undefined,
  );

  server.registerTool(
    'poster_ask',
    {
      title: 'Ask Poster',
      description:
        "Ask anything about Tovarystvo's Poster POS: sales, receipts, stock, menu, staff, " +
        'reports. One question per call.',
      inputSchema: {
        question: z.string().trim().min(1).max(2000).describe('The question, in any language.'),
        context: z
          .string()
          .max(4000)
          .optional()
          .describe('Earlier conversation facts the question depends on, if any.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ question, context }) => {
      const tokens = { args: { input: 0, output: 0 }, answer: { input: 0, output: 0 } };
      const log: Record<string, unknown> = {
        questionHash: createHash('sha256').update(question).digest('hex').slice(0, 16),
      };
      const { timed, finish } = startDecision(log);

      const run = async (): Promise<CallToolResult> => {
        const state = todayState(question, context);
        const picked = await route(state, question, tokens.args, log, timed);
        if ('content' in picked) return picked;

        const result = await timed('poster', () =>
          createToolExecutor(picked.def, client, config)(picked.args),
        );
        const raw = (result.content[0] as { text: string }).text;
        log['bytesBefore'] = raw.length;
        if (result.isError) return textResult(`Poster: ${raw}`, true);

        const data = narrowToQuestion(raw, question);
        if (data.note) log['narrowed'] = data.note;
        const truncated = data.text.length > MAX_ANSWER_INPUT_CHARS;
        const answer = await timed('answer', () =>
          generateText({
            model,
            system: answerSystem(router.maxResponseChars),
            prompt:
              `${state}\n\nОпис даних: ${picked.def.description}\n\nДані з Poster` +
              (data.note ? ` (${data.note})` : '') +
              (truncated
                ? ` (обрізано до перших ${MAX_ANSWER_INPUT_CHARS} символів, тож відповідь може бути неповною — скажи про це)`
                : '') +
              `:\n${truncated ? data.text.slice(0, MAX_ANSWER_INPUT_CHARS) : data.text}`,
            maxOutputTokens: ANSWER_MAX_TOKENS,
            abortSignal: AbortSignal.timeout(LLM_TIMEOUT_MS),
          }),
        );
        addUsage(tokens.answer, answer.usage);

        const text =
          `${answer.text.trim().slice(0, router.maxResponseChars)}\n` +
          `джерело: ${picked.def.name} (впевненість ${picked.confidence?.toFixed(2) ?? 'н/д'})`;
        log['bytesAfter'] = text.length;
        return textResult(text);
      };

      try {
        return await run();
      } catch (error) {
        log['error'] = error instanceof Error ? error.message : String(error);
        return textResult(UNAVAILABLE, true);
      } finally {
        finish(tokens);
      }
    },
  );

  if (writes.length > 0) registerDo(server, client, config, writes);
  return {
    searchable: reads.length + writes.length,
    skipped: definitions.length - reads.length - writes.length,
  };
}

/**
 * `poster_do`: a change request in, a preview + confirm token out; the same call with the token
 * executes exactly the previewed tool and args (taken from the token, `action` is ignored), once.
 * Candidates are only the allowlisted write tools, so nothing else is reachable from here.
 */
function registerDo(
  server: McpServer,
  client: PosterClient,
  config: Config,
  writes: readonly ErasedToolDefinition[],
): void {
  const secret = config.router!.confirmSecret!;
  const byName = new Map(writes.map((def) => [def.name, def]));
  // Jev confident this is a read (is_write this low) -> it belongs to poster_ask.
  const notWrite = 1 - config.router!.confidenceHigh;
  const { route, model } = createRoute(writes, config, 'write', (isWrite) =>
    isWrite <= notWrite ? { gate: 'read', text: READ_HINT } : undefined,
  );

  const execute = async (
    token: string,
    log: Record<string, unknown>,
    timed: Timed,
  ): Promise<CallToolResult> => {
    const redeemed = redeemConfirmToken(token, secret);
    if (!redeemed.ok) {
      log['outcome'] = redeemed.reason;
      return textResult(TOKEN_REFUSED[redeemed.reason], true);
    }
    log['tool'] = redeemed.tool;
    const def = byName.get(redeemed.tool);
    if (!def) {
      log['outcome'] = 'not_allowlisted';
      return textResult(TOKEN_REFUSED.not_allowlisted, true);
    }
    const parsed = z.object(def.inputSchema).safeParse(redeemed.args);
    if (!parsed.success) {
      log['outcome'] = 'args_invalid';
      return textResult(TOKEN_REFUSED.args_invalid, true);
    }
    log['args'] = redactSecrets(parsed.data);
    const result = await timed('poster', () =>
      createToolExecutor(def, client, config)(parsed.data),
    );
    log['outcome'] = result.isError ? 'poster_error' : 'executed';
    return result;
  };

  const preview = async (
    action: string,
    tokens: { args: Tokens; summary: Tokens },
    log: Record<string, unknown>,
    timed: Timed,
  ): Promise<CallToolResult> => {
    const picked = await route(todayState(action), action, tokens.args, log, timed);
    if ('content' in picked) {
      log['outcome'] = 'refused';
      return picked;
    }
    const summary = await timed('summary', () =>
      generateText({
        model,
        system: SUMMARY_SYSTEM,
        prompt:
          `Запит: ${action}\nОпис дії: ${picked.def.description}\n` +
          `Параметри: ${JSON.stringify(picked.args)}`,
        maxOutputTokens: ANSWER_MAX_TOKENS,
        abortSignal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      }),
    );
    addUsage(tokens.summary, summary.usage);
    log['outcome'] = 'preview';
    return textResult(
      `${summary.text.trim()}\n\n` +
        `інструмент: ${picked.def.name}\n` +
        `параметри: ${JSON.stringify(picked.args)}\n` +
        `Нічого ще не змінено. Щоб виконати, викличте poster_do ще раз з цим confirm_token ` +
        `(дійсний 10 хвилин, один раз):\n` +
        `confirm_token: ${issueConfirmToken(picked.def.name, picked.args, secret)}`,
    );
  };

  server.registerTool(
    'poster_do',
    {
      title: 'Change Poster data',
      description:
        'Change Poster data (stop-list, stock). Returns a preview first; call again with ' +
        'confirm_token to execute.',
      inputSchema: {
        action: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe('The change to make, in any language. Ignored when confirm_token is given.'),
        confirm_token: z
          .string()
          .max(4000)
          .optional()
          .describe('The token from the preview; executes exactly what the preview showed.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ action, confirm_token }) => {
      const tokens = { args: { input: 0, output: 0 }, summary: { input: 0, output: 0 } };
      const log: Record<string, unknown> = { phase: confirm_token ? 'execute' : 'preview' };
      const { timed, finish } = startDecision(log);
      try {
        return confirm_token
          ? await execute(confirm_token, log, timed)
          : await preview(action, tokens, log, timed);
      } catch (error) {
        log['outcome'] = 'error';
        log['error'] = error instanceof Error ? error.message : String(error);
        return textResult(UNAVAILABLE, true);
      } finally {
        finish(tokens);
      }
    },
  );
}
