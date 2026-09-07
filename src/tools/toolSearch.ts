import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Config } from '../config.js';
import type { PosterClient } from '../posterClient.js';
import { createToolExecutor, isToolEnabled } from './registry.js';
import type { ErasedToolDefinition } from './types.js';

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

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

/**
 * Registers `poster_search_tools` + `poster_call_tool` in place of the whole catalog: a client
 * pays for two tool schemas instead of ~190. Deliberately not the SDK's `enable()`/`disable()`
 * + `tools/list_changed` route, which needs per-client state the stateless HTTP transport
 * (see httpServer.ts) has nowhere to keep.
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
  const namespaces = [...new Set(searchable.map(namespaceOf))].sort().join(', ');

  server.registerTool(
    'poster_search_tools',
    {
      title: 'Search Poster tools',
      // The only discovery surface the model gets: it has to explain the two-step flow, since
      // no other tool listing hints that ~190 Poster tools exist behind this one.
      description:
        `Keyword search over the ${searchable.length} Poster POS tools this server can reach. ` +
        'Two-step flow: search here first, then run the tool you picked with poster_call_tool, ' +
        'passing its exact "name" plus an "arguments" object built from the "inputSchema" this ' +
        `search returns. Available namespaces: ${namespaces}. Search by what you want to do ` +
        '("stock leftovers", "close cash shift", "create customer"), not by Poster method name.',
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
            inputSchema: inputJsonSchema(def),
          })),
          null,
          2,
        ),
      );
    },
  );

  server.registerTool(
    'poster_call_tool',
    {
      title: 'Call a Poster tool',
      description:
        'Runs one Poster POS tool by name. Get the name and its input schema from ' +
        'poster_search_tools first; "arguments" must match that schema.',
      inputSchema: {
        name: z
          .string()
          .describe('Exact tool name from poster_search_tools, e.g. "poster_menu_get_products".'),
        arguments: z
          .record(z.unknown())
          .optional()
          .describe(
            'Arguments matching the tool\'s "inputSchema". Omit for a tool that takes none.',
          ),
      },
      annotations: {
        readOnlyHint: !isToolEnabled('write', config) && !isToolEnabled('delete', config),
        destructiveHint: config.allowWrite && config.allowDelete,
        // One name covers ~190 tools, so nothing useful can be promised about repeating a call.
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ name, arguments: args }): Promise<CallToolResult> => {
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

      // The client validated this call against poster_call_tool's own loose schema, not against
      // the target tool's, so this is the only place the real shape is enforced.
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
    },
  );

  return { searchable: searchable.length, skipped: definitions.length - searchable.length };
}
