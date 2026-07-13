#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { ConfigError } from './errors.js';
import { logger, redactToken } from './logger.js';
import { PosterClient } from './posterClient.js';
import { allToolDefinitions, registerTools } from './tools/index.js';

function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

async function main(): Promise<void> {
  let config;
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
  const server = new McpServer({ name: 'poster-mcp-server', version: readPackageVersion() });

  const { registered, skipped } = registerTools(server, client, config, allToolDefinitions);

  logger.info('Poster MCP server starting', {
    posterAccount: redactToken(config.posterApiToken),
    toolsRegistered: registered,
    toolsSkipped: skipped,
    allowWrite: config.allowWrite,
    allowDelete: config.allowDelete,
    auditLog: config.auditLog,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('Poster MCP server ready on stdio');
}

main().catch((error: unknown) => {
  logger.error('Fatal error starting Poster MCP server', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
