import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from '../config.js';
import { PosterApiError, PosterTransportError } from '../errors.js';
import { logger, redactSecrets } from '../logger.js';
import type { PosterClient } from '../posterClient.js';
import type { ErasedToolDefinition, ToolDefinition } from './types.js';

export function isToolEnabled(kind: ToolDefinition['kind'], config: Config): boolean {
  if (kind === 'read') return true;
  if (kind === 'write') return config.allowWrite;
  // Deleting requires both flags: write access is a prerequisite for destructive access.
  return config.allowWrite && config.allowDelete;
}

function toSafeErrorMessage(error: unknown): string {
  if (error instanceof PosterApiError) {
    return `Poster API error ${error.code}: ${error.message}`;
  }
  if (error instanceof PosterTransportError) {
    return error.message;
  }
  logger.error('Unexpected error in tool handler', {
    error: error instanceof Error ? error.message : String(error),
  });
  return 'Internal error while calling the Poster API.';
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
): (input: unknown) => Promise<CallToolResult> {
  return async (input: unknown) => {
    const startedAt = Date.now();
    const request = def.buildRequest(input);

    try {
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

      if (config.auditLog) {
        logger.audit('tool_call', {
          tool: def.name,
          posterMethod: def.posterMethod,
          durationMs: Date.now() - startedAt,
          outcome: 'success',
          input: redactSecrets(input),
        });
      }

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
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
