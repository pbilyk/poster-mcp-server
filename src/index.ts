#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type Config, loadConfig } from './config.js';
import { ConfigError } from './errors.js';
import { startHttpServer } from './httpServer.js';
import { logger, redactToken } from './logger.js';
import { PosterClient } from './posterClient.js';
import { allToolDefinitions, registerToolSearch, registerTools } from './tools/index.js';
import { WriteConfirmer } from './tools/writeConfirm.js';

function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const client = new PosterClient(config);
  const version = readPackageVersion();

  function createServer(): McpServer {
    return new McpServer({ name: 'poster-mcp-server', version });
  }

  // Created once, like `client`: a confirm_token issued while serving one HTTP request is
  // redeemed while serving another. Keyed off MCP_HTTP_AUTH_TOKEN so tokens survive a redeploy.
  const confirmer = config.writeConfirm
    ? new WriteConfirmer({ ttlMs: config.confirmTtlMin * 60_000, secret: config.httpAuthToken })
    : undefined;

  // One place, so the stdio server and every per-request HTTP server expose the same tool set.
  function registerToolset(server: McpServer) {
    return config.toolSearch
      ? registerToolSearch(server, client, config, allToolDefinitions, confirmer)
      : registerTools(server, client, config, allToolDefinitions);
  }

  // In stdio mode this instance goes on to serve the one long-lived connection. In http mode
  // it's used only to report registered/skipped counts at startup and then discarded, since the
  // stateless HTTP transport requires a fresh McpServer per request (see httpServer.ts) --
  // `client` (and its concurrency limiter) is still shared across every one of them.
  const initialServer = createServer();
  const counts = registerToolset(initialServer);

  logger.info('Poster MCP server starting', {
    posterAccount: redactToken(config.posterApiToken),
    toolMode: config.toolSearch ? 'search' : 'flat',
    // In search mode the client sees two meta-tools; this counts what they can reach through
    // them, which is the number that matters when checking the write/delete flags took effect.
    toolsRegistered: 'searchable' in counts ? counts.searchable : counts.registered,
    toolsSkipped: counts.skipped,
    allowWrite: config.allowWrite,
    allowDelete: config.allowDelete,
    auditLog: config.auditLog,
    writeConfirm: config.writeConfirm,
    ...(config.writeConfirm && { confirmTtlMin: config.confirmTtlMin }),
    transport: config.transport,
  });

  if (config.transport === 'http') {
    const httpServer = await startHttpServer(config, () => {
      const server = createServer();
      registerToolset(server);
      return server;
    });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        logger.info(`Received ${signal}, shutting down HTTP server`);
        httpServer.close(() => process.exit(0));
      });
    }
    logger.info('Poster MCP server ready on Streamable HTTP', { port: config.port });
  } else {
    await initialServer.connect(new StdioServerTransport());
    logger.info('Poster MCP server ready on stdio');
  }
}

main().catch((error: unknown) => {
  logger.error('Fatal error starting Poster MCP server', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
