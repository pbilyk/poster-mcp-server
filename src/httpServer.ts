import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Config } from './config.js';
import { logger } from './logger.js';

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';

/**
 * Constant-time comparison against the configured gateway secret. A network-reachable server
 * has no other gate keeping arbitrary internet traffic from calling into a real Poster account,
 * so this check runs before anything else -- including before the request reaches the MCP
 * transport at all.
 */
function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return false;
  }
  const provided = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(expectedToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Starts the MCP server over Streamable HTTP for remote deployments (e.g. Render).
 *
 * Stateless by design (`sessionIdGenerator: undefined`): no session storage between requests, so
 * a restart or redeploy never strands a client mid-conversation. The MCP SDK's stateless
 * transport is explicitly single-use -- it throws if a second request reuses it -- so a fresh
 * `McpServer` + `StreamableHTTPServerTransport` pair is created per request via `createMcpServer`
 * and discarded once the response closes. `createMcpServer` is expected to reuse the same
 * underlying `PosterClient` (and its concurrency limiter) across calls; only the per-request MCP
 * plumbing is rebuilt, not the Poster API connection itself.
 */
export async function startHttpServer(
  config: Config,
  createMcpServer: () => McpServer,
): Promise<Server> {
  const authToken = config.httpAuthToken;
  if (!authToken) {
    // loadConfig() already enforces this before we get here; this is a defensive backstop.
    throw new Error('MCP_HTTP_AUTH_TOKEN is required to start the HTTP transport');
  }

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, createMcpServer, authToken).catch((error: unknown) => {
      logger.error('Unhandled error in HTTP request handler', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return httpServer;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  createMcpServer: () => McpServer,
  authToken: string,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === HEALTH_PATH) {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (url.pathname !== MCP_PATH) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }

  if (!isAuthorized(req, authToken)) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="poster-mcp-server"');
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  // enableJsonResponse: this server's tools never send server-initiated notifications, so a
  // plain request/response cycle is simpler and more robust behind a hosting platform's proxy
  // than a long-lived SSE stream that idle-timeouts can interrupt.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const mcpServer = createMcpServer();
  res.on('close', () => {
    transport.close().catch(() => undefined);
    mcpServer.close().catch(() => undefined);
  });

  await mcpServer.connect(transport);
  await transport.handleRequest(req, res);
}
