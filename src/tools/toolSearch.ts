import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Config } from '../config.js';
import type { PosterClient } from '../posterClient.js';
import { createToolExecutor, isToolEnabled } from './registry.js';
import type { ErasedToolDefinition, ToolKind } from './types.js';

const DEFAULT_LIMIT = 10;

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
      // The only discovery surface the model gets: it has to explain the two-step flow, since
      // no other tool listing hints that ~190 Poster tools exist behind this one.
      description:
        `Keyword search over the ${searchable.length} Poster POS tools this server can reach. ` +
        'Two-step flow: search here first, then run the tool you picked with the dispatcher its ' +
        '"callWith" field names -- poster_call_tool for read tools, poster_call_write_tool for ' +
        'write and delete ones -- passing its exact "name" plus an "arguments" object built from ' +
        `the "inputSchema" this search returns. Available namespaces: ${namespaces}. Search by ` +
        'what you want to do ("stock leftovers", "close cash shift", "create customer"), not by ' +
        'Poster method name.',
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
          .describe(`Max results to return. Defaults to ${DEFAULT_LIMIT}.`),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Searching is a local lookup over this server's own catalog -- no Poster call.
        openWorldHint: false,
      },
    },
    ({ query, limit }) => {
      const tokens = query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length > 0);

      const hits = searchable
        .map((def) => ({ def, score: score(def, tokens) }))
        .filter((hit) => hit.score > 0)
        // Name tie-break only so the same query never returns two different orderings.
        .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name))
        .slice(0, limit ?? DEFAULT_LIMIT);

      if (hits.length === 0) {
        return textResult(
          `No Poster tool matched "${query}". Try a single plain-English keyword, or a ` +
            `namespace: ${namespaces}.`,
        );
      }

      return textResult(
        JSON.stringify(
          hits.map(({ def }) => ({
            name: def.name,
            title: def.title,
            description: def.description,
            kind: def.kind,
            callWith: dispatcherFor(def),
            inputSchema: inputJsonSchema(def),
          })),
          null,
          2,
        ),
      );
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
  ): Promise<CallToolResult> => {
    const def = byName.get(name);
    if (!def) {
      // A tool whose flags are off is reported as disabled rather than as callable, and an
      // unrecognized name gets no hint about which of the two it was.
      const disabled = definitions.find((candidate) => candidate.name === name);
      return textResult(
        disabled
          ? `Tool "${name}" is a ${disabled.kind} tool and is disabled on this server. Set ` +
              `${disabled.kind === 'delete' ? 'POSTER_ALLOW_WRITE and POSTER_ALLOW_DELETE' : 'POSTER_ALLOW_WRITE'} to enable it.`
          : `No callable Poster tool named "${name}". Use poster_search_tools to find one.`,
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
      return textResult(
        `Invalid arguments for ${name}:\n${issues.join('\n')}\n` +
          `Call poster_search_tools with "${name}" to see its full input schema.`,
        true,
      );
    }

    return createToolExecutor(def, client, config)(parsed.data);
  };

  const dispatchInputSchema = {
    name: z
      .string()
      .describe('Exact "name" from a poster_search_tools hit whose "callWith" is this tool.'),
    arguments: z
      .record(z.unknown())
      .optional()
      .describe('Arguments matching the tool\'s "inputSchema". Omit for a tool that takes none.'),
  };

  server.registerTool(
    'poster_call_tool',
    {
      title: 'Call a Poster read tool',
      description:
        'Runs one read-only Poster POS tool by name. Get the name and its input schema from ' +
        'poster_search_tools first; "arguments" must match that schema. Write and delete tools ' +
        'are refused here -- they go through poster_call_write_tool.',
      inputSchema: dispatchInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Only read tools route here, and a read tool is idempotent unless it says otherwise.
        idempotentHint: reads.every((def) => def.annotations.idempotentHint),
        openWorldHint: true,
      },
    },
    ({ name, arguments: args }) => dispatch(name, args, ['read'], 'poster_call_write_tool'),
  );

  // Skipped entirely with writes gated off: a permanently-failing tool costs a schema slot for
  // nothing, and `allowWrite` is a prerequisite for delete too (see `isToolEnabled`).
  if (config.allowWrite) {
    server.registerTool(
      'poster_call_write_tool',
      {
        title: 'Call a Poster write tool',
        description:
          'Runs one Poster POS tool that changes data (create, update, delete) by name. Get the ' +
          'name and its input schema from poster_search_tools first; "arguments" must match that ' +
          'schema. Read tools are refused here -- they go through poster_call_tool.',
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
