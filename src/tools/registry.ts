import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from '../config.js';
import { PosterApiError, PosterTransportError, ToolInputError } from '../errors.js';
import { logger, redactSecrets } from '../logger.js';
import type { PosterClient } from '../posterClient.js';
import type { ErasedToolDefinition, ToolDefinition } from './types.js';

export function isToolEnabled(kind: ToolDefinition['kind'], config: Config): boolean {
  if (kind === 'read') return true;
  if (kind === 'write') return config.allowWrite;
  // Deleting requires both flags: write access is a prerequisite for destructive access.
  return config.allowWrite && config.allowDelete;
}

export function toSafeErrorMessage(error: unknown): string {
  if (error instanceof PosterApiError) {
    return `Poster API error ${error.code}: ${error.message}`;
  }
  if (error instanceof PosterTransportError || error instanceof ToolInputError) {
    return error.message;
  }
  logger.error('Unexpected error in tool handler', {
    error: error instanceof Error ? error.message : String(error),
  });
  return 'Internal error while calling the Poster API.';
}

/**
 * Keeps only `fields` on each returned record, for the read endpoints that answer with wide rows
 * (a product carries some 40 columns, a transaction more) when the caller wanted two of them.
 * Nothing is dropped unless asked for (or the tool sets `defaultFields`), and a projection that matched nothing anywhere is an
 * error naming the keys that do exist rather than a silently empty answer.
 */
function projectFields(
  result: unknown,
  fields: readonly string[],
  keep: readonly string[] = [],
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
      } else if (keep.includes(key)) {
        // Kept but not counted: a projection naming only unknown fields is still an error.
        picked[key] = value;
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
 * The one path from validated input to a Poster call: request building, response transform,
 * audit trail, and error redaction. Shared so `poster_call_tool` (see toolSearch.ts) dispatches
 * through exactly the same code as a directly registered tool rather than a copy of it.
 */
export function createToolExecutor(
  def: ErasedToolDefinition,
  client: PosterClient,
  config: Config,
  fields?: readonly string[],
): (input: unknown) => Promise<CallToolResult> {
  const explicit = fields !== undefined && fields.length > 0;
  return async (input: unknown) => {
    const startedAt = Date.now();

    try {
      const preloaded = def.preload ? await def.preload(input, client) : undefined;
      const request = def.buildRequest(input, preloaded);
      const rawResult = await client.call({
        method: def.posterMethod,
        path: request.path,
        httpMethod: def.httpMethod,
        query: request.query,
        body: request.body,
      });

      const result = def.transformResponse
        ? await def.transformResponse(rawResult, input, client)
        : rawResult;

      // Explicit fields win outright. The tool's slim default only applies without them, and a
      // response it cannot project (an empty list) passes through rather than as an error.
      let mapped: ReturnType<typeof projectFields> = { ok: true, value: result };
      if (explicit) {
        mapped = projectFields(result, fields, def.keepFields);
      } else if (def.defaultFields) {
        const slim = projectFields(result, def.defaultFields, def.keepFields);
        if (slim.ok) mapped = slim;
      }

      if (config.auditLog) {
        logger.audit('tool_call', {
          tool: def.name,
          posterMethod: def.posterMethod,
          durationMs: Date.now() - startedAt,
          // The Poster call itself succeeded even when the result mapper then refused: the audit
          // trail records what was asked of Poster, not what the caller did with the answer.
          outcome: 'success',
          input: redactSecrets(input),
          ...(explicit && { fields }),
        });
      }

      if (!mapped.ok) {
        return { content: [{ type: 'text' as const, text: mapped.message }], isError: true };
      }

      // Serialized without indentation: for a response of any size, pretty-printing is pure
      // token cost to the model reading it, and no client renders this text as a document.
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(mapped.value) }],
      };
    } catch (error) {
      const message = toSafeErrorMessage(error);

      if (config.auditLog) {
        logger.audit('tool_call', {
          tool: def.name,
          posterMethod: def.posterMethod,
          durationMs: Date.now() - startedAt,
          outcome: 'error',
          input: redactSecrets(input),
          ...(explicit && { fields }),
          error: message,
        });
      }

      return {
        content: [{ type: 'text' as const, text: message }],
        isError: true,
      };
    }
  };
}

export function registerTools(
  server: McpServer,
  client: PosterClient,
  config: Config,
  definitions: readonly ErasedToolDefinition[],
): { registered: number; skipped: number } {
  let registered = 0;
  let skipped = 0;

  for (const def of definitions) {
    if (!isToolEnabled(def.kind, config)) {
      skipped += 1;
      continue;
    }

    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        annotations: def.annotations,
      },
      createToolExecutor(def, client, config),
    );
    registered += 1;
  }

  return { registered, skipped };
}
