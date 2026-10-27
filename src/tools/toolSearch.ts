import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import type { PosterClient } from '../posterClient.js';
import { MAX_JEV_OPTIONS, rankWithJev } from './jev.js';
import { expandQuery } from './queryTerms.js';
import { createToolExecutor, isToolEnabled } from './registry.js';
import { compactSignature, propertySchema, summarize } from './toolSignature.js';
import type { ErasedToolDefinition, ToolKind } from './types.js';
import { type WriteConfirmer, confirmWrite } from './writeConfirm.js';

/** Compact hits are cheap enough to show a few of; a full hit costs ~40x as much. */
const DEFAULT_LIMIT = { compact: 8, full: 3 } as const;

/** Cap on the per-field schemas echoed back when a call fails validation. */
const MAX_ECHOED_FIELDS = 3;

/**
 * Converting ~190 zod shapes costs real startup time for schemas a single search will never
 * look at, so each one is converted the first time it is returned and kept. Keyed by definition
 * object, which is a module-level constant, so nothing here outlives the process.
 */
const jsonSchemaCache = new WeakMap<ErasedToolDefinition, Record<string, unknown>>();

function inputJsonSchema(def: ErasedToolDefinition): Record<string, unknown> {
  const cached = jsonSchemaCache.get(def);
  if (cached) return cached;

  // `$schema` is dropped because this schema is embedded in a tool listing, not served as a
  // standalone document; `$refStrategy: 'none'` keeps every hit self-contained and inlined.
  const schema = zodToJsonSchema(z.object(def.inputSchema), {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
  delete schema['$schema'];
  jsonSchemaCache.set(def, schema);
  return schema;
}

/**
 * Poster's own namespace, in the spelling the tool names use (`incomingOrders` -> the
 * `poster_incoming_orders_*` prefix), so the advertised list can't drift from the catalog.
 */
function namespaceOf(def: ErasedToolDefinition): string {
  return def.posterMethod.split('.')[0]!.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Where a term matched, weighted: the name is the strongest signal that a tool is the one being
 * asked for, the description the weakest.
 */
function termScore(def: ErasedToolDefinition, term: string): number {
  return (
    (def.name.toLowerCase().includes(term) ? 3 : 0) +
    (def.title.toLowerCase().includes(term) ? 2 : 0) +
    (def.description.toLowerCase().includes(term) ? 1 : 0)
  );
}

/**
 * Ranks the catalog against one expanded query (see `expandQuery`). Two rules beyond where a
 * term matched:
 *
 * - A query word counts once, at its best-matching alternative. A Ukrainian word that could mean
 *   three English things is one word's worth of evidence, not three.
 * - A term is weighted by how rare it is in the catalog. "transaction" appears in a third of the
 *   tools and barely narrows anything; "leftover" or "average" points at a handful. Without this,
 *   a broad word drowns out the specific one next to it -- "середній чек" ranked every tool with
 *   `transaction` in its name above the one report that actually has an average check.
 *
 * The corpus is fixed for the life of the process, so document frequencies are computed once per
 * term and kept.
 */
function createRanker(
  searchable: readonly ErasedToolDefinition[],
): (groups: readonly string[][]) => ErasedToolDefinition[] {
  const corpus = searchable.map((def) =>
    `${def.name} ${def.title} ${def.description}`.toLowerCase(),
  );
  const weights = new Map<string, number>();

  const weightOf = (term: string): number => {
    const cached = weights.get(term);
    if (cached !== undefined) return cached;
    const matches = corpus.reduce((total, text) => total + (text.includes(term) ? 1 : 0), 0);
    const weight = Math.log(1 + searchable.length / (1 + matches));
    weights.set(term, weight);
    return weight;
  };

  const score = (def: ErasedToolDefinition, groups: readonly string[][]): number => {
    let total = 0;
    for (const group of groups) {
      total += Math.max(...group.map((term) => termScore(def, term) * weightOf(term)), 0);
    }
    return total;
  };

  return (groups) =>
    searchable
      .map((def) => ({ def, score: score(def, groups) }))
      .filter((hit) => hit.score > 0)
      // Name tie-break only so the same query never returns two different orderings.
      .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name))
      .map((hit) => hit.def);
}

/**
 * The dispatcher a tool has to go through. Read and write live under separate MCP tool names
 * because a client's permission rules match on name and cannot look at arguments.
 */
function dispatcherFor(def: ErasedToolDefinition): string {
  return def.kind === 'read' ? 'poster_call_tool' : 'poster_call_write_tool';
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

/**
 * Two lines per hit: what the tool is, and the exact shape of its input. This is what a search
 * returns by default, because the full-schema rendering below is what made discovery the most
 * expensive step of a Poster call -- a ten-hit search over the write catalog serialized past
 * 10k tokens of JSON Schema, for a call whose own request and response were a few hundred.
 */
function compactHit(def: ErasedToolDefinition, p?: number): string {
  // Jev's probability as "p=.85": enough to tell a confident pick from a coin toss.
  const prob = p === undefined ? '' : ` p=${p.toFixed(2).replace(/^0/, '')}`;
  const oneOf = def.requiresOneOf ? `; one of ${def.requiresOneOf.join('|')} is required` : '';
  return `${def.name} [${def.kind}]${prob} ${summarize(def.description)}\n  ${compactSignature(inputJsonSchema(def))}${oneOf}`;
}

/** Everything the catalog holds about one tool, for the rare call a signature can't pin down. */
function fullHit(def: ErasedToolDefinition): Record<string, unknown> {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    kind: def.kind,
    callWith: dispatcherFor(def),
    inputSchema: inputJsonSchema(def),
    ...(def.requiresOneOf && { requiresOneOf: def.requiresOneOf }),
  };
}

/**
 * Registers `poster_search_tools` plus one dispatcher per half of the catalog in place of the
 * whole thing: a client pays for two or three tool schemas instead of ~190. Deliberately not the
 * SDK's `enable()`/`disable()` + `tools/list_changed` route, which needs per-client state the
 * stateless HTTP transport (see httpServer.ts) has nowhere to keep.
 *
 * Reads and writes get separate tool names (`poster_call_tool`, `poster_call_write_tool`) because
 * MCP clients gate permissions on tool name and can't match on arguments -- behind one name,
 * "always confirm writes" is unexpressible.
 *
 * Gating is the same `isToolEnabled` the direct registration path uses, applied twice: a
 * disabled tool is absent from search results and refused by dispatch.
 *
 * `confirmer` (required with WRITE_CONFIRM) holds the confirm_token state, so it has to outlive
 * this call: the HTTP transport registers a fresh server per request.
 */
export function registerToolSearch(
  server: McpServer,
  client: PosterClient,
  config: Config,
  definitions: readonly ErasedToolDefinition[],
  confirmer?: WriteConfirmer,
): { searchable: number; skipped: number } {
  if (config.writeConfirm && !confirmer) {
    throw new Error('WRITE_CONFIRM is on but no WriteConfirmer was passed to registerToolSearch');
  }
  const searchable = definitions.filter((def) => isToolEnabled(def.kind, config));
  // Where a write plan reads its "before" from. Reads are never gated, so the whole catalog's.
  const readTools = new Map(
    definitions.filter((def) => def.kind === 'read').map((def) => [def.name, def]),
  );
  const byName = new Map(searchable.map((def) => [def.name, def]));
  const reads = searchable.filter((def) => def.kind === 'read');
  const namespaces = [...new Set(searchable.map(namespaceOf))].sort().join(', ');
  const rank = createRanker(searchable);

  // Jev ranks over exactly what search can reach. Checked here rather than per call so a catalog
  // that outgrew the API fails at startup instead of silently degrading every search.
  if (config.jev && searchable.length > MAX_JEV_OPTIONS) {
    throw new Error(
      `Jev ranks at most ${MAX_JEV_OPTIONS} tools; ${searchable.length} are enabled. Unset AI_GATEWAY_API_KEY.`,
    );
  }
  const jevOptions = Object.fromEntries(
    searchable.map((def) => [def.name, `${def.title}. ${summarize(def.description)}`]),
  );

  /** Jev's ranking with its probabilities, or the error that sends the caller to the ranker. */
  const jevRank = async (
    query: string,
  ): Promise<{ ranked: ErasedToolDefinition[]; p: Record<string, number> } | { error: string }> => {
    try {
      const p = await rankWithJev(query, jevOptions, config.jev!.apiKey, config.jev!.model);
      const ranked = searchable
        .filter((def) => (p[def.name] ?? 0) > 0)
        .sort((a, b) => p[b.name]! - p[a.name]! || a.name.localeCompare(b.name));
      return ranked.length > 0 ? { ranked, p } : { error: 'Jev ranked nothing' };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };

  server.registerTool(
    'poster_search_tools',
    {
      title: 'Search Poster tools',
      // The only discovery surface the model gets: it has to explain the two-step flow and how
      // to read a signature line, since no other tool listing hints that ~190 Poster tools exist
      // behind this one.
      description:
        `${config.jev ? 'Search' : 'Keyword search'} over the ${searchable.length} Poster POS tools this server can reach. ` +
        'Two-step flow: search here by what you want to do ("stock leftovers", "close cash ' +
        'shift", "create customer") -- not by Poster method name -- then run the tool you picked ' +
        'with poster_call_tool if the hit says [read], or poster_call_write_tool if it says ' +
        '[write] or [delete], passing its exact name plus an "arguments" object. Each hit is two ' +
        'lines: name, kind and summary, then its parameters as "name:type", where a trailing ' +
        '"!" on the name means required, "--" means the tool takes none, and a nested shape ' +
        'appears inline ({a!:int, b:str}[]). That signature is enough to build almost any call; ' +
        'ask for detail:"full" to get whole descriptions and JSON Schemas instead. Skip the ' +
        'search entirely when you already know the tool name. The catalog is indexed in English, ' +
        'so translate the intent before searching; common Ukrainian domain words (чек, залишки, ' +
        `постачання) are mapped to it as a fallback. Namespaces: ${namespaces}.`,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe('Keywords, e.g. "product price" or "supply ingredients".'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe(
            `Max results. Defaults to ${DEFAULT_LIMIT.compact} (${DEFAULT_LIMIT.full} when detail is "full").`,
          ),
        detail: z
          .enum(['compact', 'full'])
          .optional()
          .describe(
            'How much to return per hit: "compact" (default) is a summary plus a one-line ' +
              'parameter signature; "full" is the whole description and JSON Schema, which costs ' +
              'roughly 40x as much -- ask for it for one named tool, not to browse.',
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Searching is a local lookup over this server's own catalog -- no Poster call.
        openWorldHint: false,
      },
    },
    async ({ query, limit, detail }) => {
      const mode = detail ?? 'compact';
      const started = Date.now();
      const jev = config.jev ? await jevRank(query) : undefined;
      const p = jev && 'p' in jev ? jev.p : undefined;
      const { groups, translated, unresolved } = p
        ? { groups: [], translated: [], unresolved: [] }
        : expandQuery(query);
      const ranked = jev && 'ranked' in jev ? jev.ranked : rank(groups);
      const hits = ranked.slice(0, limit ?? DEFAULT_LIMIT[mode]);

      // No query text: a hash is enough to spot repeats without logging what staff asked.
      logger.info('tool_search', {
        queryHash: createHash('sha256').update(query).digest('hex').slice(0, 12),
        source: p ? 'jev' : 'ranker',
        top: hits.slice(0, 3).map((def) => (p ? { tool: def.name, p: p[def.name] } : def.name)),
        ms: Date.now() - started,
        ...(jev && 'error' in jev && { jevError: jev.error }),
      });

      if (hits.length === 0) {
        // Naming the words that carried no meaning here is the difference between "search again,
        // differently" and a second identical dead query.
        return textResult(
          `No Poster tool matched "${query}".` +
            (unresolved.length > 0
              ? ` Not in the Ukrainian glossary, and the catalog itself is English: ${unresolved.join(', ')}.`
              : '') +
            ` Try a single plain-English keyword, or a namespace: ${namespaces}.`,
        );
      }

      if (mode === 'full') {
        return textResult(JSON.stringify(hits.map(fullHit)));
      }

      // The count tells the model whether narrowing the query would surface anything new, and
      // the escape hatch is repeated here rather than left to the tool description because a
      // signature is a lossy rendering -- it has to be visible at the moment it falls short.
      const header =
        `${hits.length}/${ranked.length} matches for "${query}"` +
        // What a Ukrainian query actually searched for, so a bad glossary hit is visible rather
        // than mysterious -- the model can re-search in English instead of trusting the ranking.
        (translated.length > 0 ? ` (searched: ${translated.join(', ')})` : '') +
        (p ? ' (ranked by Jev)' : '') +
        '.' +
        (hits.length < ranked.length ? ' Raise "limit" for more.' : '') +
        ' Whole schema: detail:"full".';

      return textResult(
        `${header}\n\n${hits.map((def) => compactHit(def, p?.[def.name])).join('\n')}`,
      );
    },
  );

  /**
   * Body of both dispatchers: lookup, gating refusal, argument validation, execute. `kinds` is
   * the half of the catalog this dispatcher owns; a name from the other half is bounced to
   * `sibling` before anything reaches Poster, which is what keeps the two names a usable
   * read/write split for the client's permission rules. `confirm` is set only by the write
   * dispatcher with WRITE_CONFIRM on, and routes the validated call through the two-step write.
   */
  const dispatch = async (
    name: string,
    args: Record<string, unknown> | undefined,
    kinds: readonly ToolKind[],
    sibling: string,
    fields?: readonly string[],
    confirm?: { token: string | undefined; caller: string },
  ): Promise<CallToolResult> => {
    const def = byName.get(name);
    if (!def) {
      // A tool whose flags are off is reported as disabled rather than as callable, and an
      // unrecognized name gets no hint about which of the two it was -- only the nearest
      // callable names, so a near-miss costs one retry instead of a search round-trip.
      const disabled = definitions.find((candidate) => candidate.name === name);
      const nearest = rank(expandQuery(name).groups).slice(0, 3);
      return textResult(
        disabled
          ? `Tool "${name}" is a ${disabled.kind} tool and is disabled on this server. Set ` +
              `${disabled.kind === 'delete' ? 'POSTER_ALLOW_WRITE and POSTER_ALLOW_DELETE' : 'POSTER_ALLOW_WRITE'} to enable it.`
          : `No callable Poster tool named "${name}".` +
              (nearest.length > 0
                ? ` Closest: ${nearest.map((hit) => hit.name).join(', ')}.`
                : ' Use poster_search_tools to find one.'),
        true,
      );
    }

    if (!kinds.includes(def.kind)) {
      return textResult(`Tool "${name}" is a ${def.kind} tool -- call it with ${sibling}.`, true);
    }

    // The client validated this call against the dispatcher's own loose schema, not against the
    // target tool's, so this is the only place the real shape is enforced.
    const parsed = z.object(def.inputSchema).safeParse(args ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        (issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`,
      );
      // The schemas of the fields that failed, rather than a pointer back at search: the fix is
      // almost always in the failing field's own description, and echoing three of them is far
      // cheaper than a second round-trip through detail:"full".
      const schema = inputJsonSchema(def);
      const offenders = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))]
        .slice(0, MAX_ECHOED_FIELDS)
        .flatMap((field) => {
          const property = propertySchema(schema, field);
          return property ? [`${field}: ${JSON.stringify(property)}`] : [];
        });

      return textResult(
        `Invalid arguments for ${name}:\n${issues.join('\n')}\n` +
          `Signature: ${compactSignature(schema)}` +
          (offenders.length > 0 ? `\n${offenders.join('\n')}` : ''),
        true,
      );
    }

    if (confirm && confirmer) {
      return confirmWrite({
        def,
        input: parsed.data,
        token: confirm.token,
        caller: confirm.caller,
        confirmer,
        readTools,
        client,
        execute: () => createToolExecutor(def, client, config)(parsed.data),
      });
    }

    return createToolExecutor(def, client, config, fields)(parsed.data);
  };

  const dispatchInputSchema = {
    name: z
      .string()
      .describe('Exact tool name from a poster_search_tools hit whose kind this tool dispatches.'),
    arguments: z
      .record(z.unknown())
      .optional()
      .describe(
        "Arguments matching the tool's signature or schema. Omit for a tool that takes none.",
      ),
  };

  server.registerTool(
    'poster_call_tool',
    {
      title: 'Call a Poster read tool',
      description:
        'Runs one read-only Poster POS tool by name -- a [read] hit from poster_search_tools, or ' +
        'a name you already know. Use a known name only if you have seen its signature in this ' +
        'conversation; otherwise search first, since some tools need arguments you cannot guess ' +
        '(e.g. poster_menu_get_products needs name or category_id). Write and delete tools are ' +
        'refused here; they go through ' +
        'poster_call_write_tool. Pass "fields" to keep only the columns you need out of a wide ' +
        'list response.',
      inputSchema: {
        ...dispatchInputSchema,
        fields: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Top-level keys to keep on each returned record, e.g. ["product_id","product_name"]. ' +
              'Omit to get the whole response.',
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Only read tools route here, and a read tool is idempotent unless it says otherwise.
        idempotentHint: reads.every((def) => def.annotations.idempotentHint),
        openWorldHint: true,
      },
    },
    ({ name, arguments: args, fields }) =>
      dispatch(name, args, ['read'], 'poster_call_write_tool', fields),
  );

  // Skipped entirely with writes gated off: a permanently-failing tool costs a schema slot for
  // nothing, and `allowWrite` is a prerequisite for delete too (see `isToolEnabled`).
  if (config.allowWrite) {
    // Beside `arguments`, never inside it: those are the target tool's own, passed on untouched.
    const confirmTokenField = z
      .string()
      .min(1)
      .optional()
      .describe(
        "Omit on the first call. Pass the confirm_token from the first call's response, with " +
          'the same name and arguments, once the user has confirmed the plan.',
      );

    server.registerTool(
      'poster_call_write_tool',
      {
        title: 'Call a Poster write tool',
        description:
          'Runs one Poster POS tool that changes data (create, update, delete) by name -- a ' +
          '[write] or [delete] hit from poster_search_tools, or a name you already know. Read ' +
          'tools are refused here; they go through poster_call_tool.' +
          (confirmer
            ? ' Writes take two calls: the first one writes nothing and returns a plan (current ' +
              'value -> new value) with a confirm_token; the write runs when the same call is ' +
              'repeated with that confirm_token. Follow the "instruction" in the first response.'
            : ''),
        // Flag off, the schema is exactly what it was before WRITE_CONFIRM existed.
        inputSchema: (confirmer
          ? { ...dispatchInputSchema, confirm_token: confirmTokenField }
          : dispatchInputSchema) as typeof dispatchInputSchema & {
          confirm_token: typeof confirmTokenField;
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: config.allowDelete,
          // One name covers every write tool, so nothing useful can be promised about repeating.
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      ({ name, arguments: args, confirm_token }, extra) =>
        dispatch(
          name,
          args,
          ['write', 'delete'],
          'poster_call_tool',
          undefined,
          confirmer && {
            token: confirm_token,
            // The credential the request authenticated with: the only caller identity that
            // reaches this server (a Slack user id does not -- see README).
            caller: extra?.authInfo?.clientId ?? 'local',
          },
        ),
    );
  }

  return { searchable: searchable.length, skipped: definitions.length - searchable.length };
}
