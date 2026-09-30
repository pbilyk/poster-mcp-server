import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createGateway, generateText, jsonSchema, tool, type LanguageModelUsage } from 'ai';
import { z } from 'zod';
import type { Config } from '../config.js';
import { logger, redactSecrets } from '../logger.js';
import type { PosterClient } from '../posterClient.js';
import { expandQuery } from '../tools/queryTerms.js';
import { createToolExecutor, isToolEnabled } from '../tools/registry.js';
import { createRanker, inputJsonSchema } from '../tools/toolSearch.js';
import { summarize } from '../tools/toolSignature.js';
import type { ErasedToolDefinition } from '../tools/types.js';
import { routeWithJev } from './jev.js';

/** Jev's `is_write` probability at or above which a question is treated as a write request. */
const WRITE_THRESHOLD = 0.5;
/** Candidates handed to the args model when Jev is unavailable. */
const FALLBACK_CANDIDATES = 8;
/** Poster result characters the answer model sees; the rest is cut and the cut is announced. */
const MAX_ANSWER_INPUT_CHARS = 60_000;
const LLM_TIMEOUT_MS = 20_000;

const ARGS_SYSTEM =
  'You fill the arguments of exactly one Poster POS read tool for a question from restaurant ' +
  'staff, usually in Ukrainian. Call exactly one tool. Resolve relative dates ("сьогодні", ' +
  '"вчора", "цього тижня") against the date given in the message, in the format each ' +
  'parameter asks for. Leave out optional parameters the question gives no basis for.';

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

const WRITE_HINT =
  'poster_ask лише читає дані з Poster і нічого не змінює. Створити, змінити чи видалити запис ' +
  'тут не можна — зробіть це в самому Poster.';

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

/**
 * Registers `poster_ask`: one natural-language question in, one short Ukrainian answer out. The
 * client never sees the catalog; routing happens here, in order: Jev picks among the enabled
 * read tools (keyword ranker if Jev is down), a confidence gate decides between taking its pick,
 * letting the args model choose among the top 3, or asking back; the args model fills the
 * arguments (validated like `poster_call_tool`), the shared executor calls Poster, and the answer
 * model condenses the result.
 *
 * Only read tools are ever candidates, so a write cannot be executed from here by construction;
 * Jev's `is_write` answer exists to say so instead of answering a write request with a read.
 */
export function registerRouter(
  server: McpServer,
  client: PosterClient,
  config: Config,
  definitions: readonly ErasedToolDefinition[],
): { searchable: number; skipped: number } {
  const router = config.router!;
  const reads = definitions.filter((def) => def.kind === 'read' && isToolEnabled(def.kind, config));
  const byName = new Map(reads.map((def) => [def.name, def]));
  const options = Object.fromEntries(
    reads.map((def) => [def.name, `${def.title}: ${summarize(def.description)}`]),
  );
  const rank = createRanker(reads);
  const model = createGateway({ apiKey: router.aiGatewayApiKey })(router.argsModel);

  /** Pick + fill in one forced tool call; one retry carrying the zod issues. */
  const pickArgs = async (
    prompt: string,
    candidates: readonly ErasedToolDefinition[],
    tokens: { input: number; output: number },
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
        system: ARGS_SYSTEM,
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
      const startedAt = Date.now();
      const ms: Record<string, number> = {};
      const tokens = { args: { input: 0, output: 0 }, answer: { input: 0, output: 0 } };
      const log: Record<string, unknown> = {
        questionHash: createHash('sha256').update(question).digest('hex').slice(0, 16),
      };
      const timed = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
        const stepStart = Date.now();
        try {
          return await fn();
        } finally {
          ms[step] = Date.now() - stepStart;
        }
      };

      const run = async (): Promise<CallToolResult> => {
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(
          new Date(),
        );
        const state =
          `Сьогодні ${today} (Europe/Kyiv).` +
          (context ? `\nКонтекст: ${context}` : '') +
          `\nПитання: ${question}`;

        let candidates: ErasedToolDefinition[];
        let confidence: number | undefined;
        try {
          const jev = await timed('jev', () =>
            routeWithJev(state, options, router.aiGatewayApiKey, router.jevModel),
          );
          log['jevTop3'] = jev.top;
          log['confidence'] = jev.confidence;
          log['isWrite'] = jev.isWrite;
          const top = jev.top.flatMap((hit) => byName.get(hit.tool) ?? []);
          if (jev.isWrite >= WRITE_THRESHOLD) {
            log['gate'] = 'write';
            return textResult(WRITE_HINT);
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

        const picked = await timed('args', () => pickArgs(state, candidates, tokens.args));
        if (!picked) return textResult(ARGS_FAILED, true);
        log['tool'] = picked.def.name;
        log['args'] = redactSecrets(picked.args);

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
          `джерело: ${picked.def.name} (впевненість ${confidence?.toFixed(2) ?? 'н/д'})`;
        log['bytesAfter'] = text.length;
        return textResult(text);
      };

      try {
        return await run();
      } catch (error) {
        log['error'] = error instanceof Error ? error.message : String(error);
        return textResult(UNAVAILABLE, true);
      } finally {
        ms['total'] = Date.now() - startedAt;
        // Not `tokens`: redactSecrets masks any key that looks like a credential.
        logger.audit('route_decision', { ...log, ms, llmUsage: tokens });
      }
    },
  );

  return { searchable: reads.length, skipped: definitions.length - reads.length };
}
