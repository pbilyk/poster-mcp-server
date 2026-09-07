import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Config } from '../config.js';
import type { PosterClient } from '../posterClient.js';
import { createToolExecutor, isToolEnabled } from './registry.js';
import { compactSignature, propertySchema, summarize } from './toolSignature.js';
import type { ErasedToolDefinition, ToolKind } from './types.js';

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

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function score(def: ErasedToolDefinition, tokens: readonly string[]): number {
  const name = def.name.toLowerCase();
  const title = def.title.toLowerCase();
  const description = def.description.toLowerCase();

  let total = 0;
  for (const token of tokens) {
    if (name.includes(token)) total += 3;
    if (title.includes(token)) total += 2;
    if (description.includes(token)) total += 1;
  }
  return total;
}

function rank(
  searchable: readonly ErasedToolDefinition[],
  tokens: readonly string[],
): ErasedToolDefinition[] {
  return (
    searchable
      .map((def) => ({ def, score: score(def, tokens) }))
      .filter((hit) => hit.score > 0)
      // Name tie-break only so the same query never returns two different orderings.
      .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name))
      .map((hit) => hit.def)
  );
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
function compactHit(def: ErasedToolDefinition): string {
  return `${def.name} [${def.kind}] ${summarize(def.description)}\n  ${compactSignature(inputJsonSchema(def))}`;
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
  };
}

/**
 * Keeps only `fields` on each returned record, for the read endpoints that answer with wide rows
 * (a product carries some 40 columns, a transaction more) when the caller wanted two of them.
 * Nothing is dropped unless asked for, and a projection that matched nothing anywhere is an
 * error naming the keys that do exist rather than a silently empty answer.
 */
export function projectFields(
  result: unknown,
  fields: readonly string[],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const wanted = new Set(fields);
  const keysSeen = new Set<string>();
  let matched = false;

  const pick = (row: unknown): unknown => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
    const picked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      keysSeen.add(key);
      if (wanted.has(key)) {
        picked[key] = value;
        matched = true;
      }
    }
    return picked;
  };

  const value = Array.isArray(result) ? result.map(pick) : pick(result);

  if (!matched) {
    const available = [...keysSeen].slice(0, 40).join(', ');
    return {
      ok: false,
      message:
        `None of the requested fields (${fields.join(', ')}) exist on this response. ` +
        (available.length > 0
          ? `Available keys: ${available}. Retry with those, or omit "fields".`
          : 'The response holds no records to project -- omit "fields".'),
    };
  }

  return { ok: true, value };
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
 */
export function registerToolSearch(
  server: McpServer,
  client: PosterClient,
  config: Config,
  definitions: readonly ErasedToolDefinition[],
): { searchable: number; skipped: number } {
  const searchable = definitions.filter((def) => isToolEnabled(def.kind, config));
  const byName = new Map(searchable.map((def) => [def.name, def]));
  const reads = searchable.filter((def) => def.kind === 'read');
  const namespaces = [...new Set(searchable.map(namespaceOf))].sort().join(', ');

  server.registerTool(
    'poster_search_tools',
    {
      title: 'Search Poster tools',
      // The only discovery surface the model gets: it has to explain the two-step flow and how
      // to read a signature line, since no other tool listing hints that ~190 Poster tools exist
      // behind this one.
      description:
        `Keyword search over the ${searchable.length} Poster POS tools this server can reach. ` +
        'Two-step flow: search here by what you want to do ("stock leftovers", "close cash ' +
        'shift", "create customer") -- not by Poster method name -- then run the tool you picked ' +
        'with poster_call_tool if the hit says [read], or poster_call_write_tool if it says ' +
        '[write] or [delete], passing its exact name plus an "arguments" object. Each hit is two ' +
        'lines: name, kind and summary, then its parameters as "name:type", where a trailing ' +
        '"!" on the name means required, "--" means the tool takes none, and a nested shape ' +
        'appears inline ({a!:int, b:str}[]). That signature is enough to build almost any call; ' +
        'ask for detail:"full" to get whole descriptions and JSON Schemas instead. Skip the ' +
        `search entirely when you already know the tool name. Namespaces: ${namespaces}.`,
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
    ({ query, limit, detail }) => {
      const mode = detail ?? 'compact';
      const ranked = rank(searchable, tokenize(query));
      const hits = ranked.slice(0, limit ?? DEFAULT_LIMIT[mode]);

      if (hits.length === 0) {
        return textResult(
          `No Poster tool matched "${query}". Try a single plain-English keyword, or a ` +
            `namespace: ${namespaces}.`,
        );
      }

      if (mode === 'full') {
        return textResult(JSON.stringify(hits.map(fullHit)));
      }

      // The count tells the model whether narrowing the query would surface anything new, and
      // the escape hatch is repeated here rather than left to the tool description because a
      // signature is a lossy rendering -- it has to be visible at the moment it falls short.
      const header =
        `${hits.length}/${ranked.length} matches for "${query}".` +
        (hits.length < ranked.length ? ' Raise "limit" for more.' : '') +
        ' Whole schema: detail:"full".';

      return textResult(`${header}\n\n${hits.map(compactHit).join('\n')}`);
    },
  );

  /**
   * Body of both dispatchers: lookup, gating refusal, argument validation, execute. `kinds` is
   * the half of the catalog this dispatcher owns; a name from the other half is bounced to
   * `sibling` before anything reaches Poster, which is what keeps the two names a usable
   * read/write split for the client's permission rules.
   */
  const dispatch = async (
    name: string,
    args: Record<string, unknown> | undefined,
    kinds: readonly ToolKind[],
    sibling: string,
    fields?: readonly string[],
  ): Promise<CallToolResult> => {
    const def = byName.get(name);
    if (!def) {
      // A tool whose flags are off is reported as disabled rather than as callable, and an
      // unrecognized name gets no hint about which of the two it was -- only the nearest
      // callable names, so a near-miss costs one retry instead of a search round-trip.
      const disabled = definitions.find((candidate) => candidate.name === name);
      const nearest = rank(searchable, tokenize(name)).slice(0, 3);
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

    return createToolExecutor(
      def,
      client,
      config,
      fields && fields.length > 0 ? (result) => projectFields(result, fields) : undefined,
    )(parsed.data);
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
        'a name you already know. Write and delete tools are refused here; they go through ' +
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
    server.registerTool(
      'poster_call_write_tool',
      {
        title: 'Call a Poster write tool',
        description:
          'Runs one Poster POS tool that changes data (create, update, delete) by name -- a ' +
          '[write] or [delete] hit from poster_search_tools, or a name you already know. Read ' +
          'tools are refused here; they go through poster_call_tool.',
        inputSchema: dispatchInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: config.allowDelete,
          // One name covers every write tool, so nothing useful can be promised about repeating.
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      ({ name, arguments: args }) => dispatch(name, args, ['write', 'delete'], 'poster_call_tool'),
    );
  }

  return { searchable: searchable.length, skipped: definitions.length - searchable.length };
}
