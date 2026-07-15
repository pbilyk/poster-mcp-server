import type { Server } from 'node:http';
import express, { type Request, type Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Config } from './config.js';
import { logger } from './logger.js';
import { PosterOAuthProvider } from './oauth/provider.js';

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';
const APPROVE_PATH = '/authorize/approve';

/**
 * Starts the MCP server over Streamable HTTP for remote deployments (e.g. Render), fronted by a
 * minimal single-operator OAuth 2.1 authorization server (see src/oauth/provider.ts) so clients
 * that require OAuth discovery before using a remote MCP server (e.g. Cowork's connector
 * installer) can register and authorize against it. The pre-existing static bearer token
 * (`MCP_HTTP_AUTH_TOKEN`, e.g. for Claude Code's `.mcp.json` headers) keeps working unchanged,
 * verified by the same provider.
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
  if (!config.publicUrl) {
    // loadConfig() already enforces this before we get here; this is a defensive backstop.
    throw new Error('MCP_PUBLIC_URL is required to start the HTTP transport');
  }

  const issuerUrl = new URL(config.publicUrl);
  const resourceServerUrl = new URL(MCP_PATH, issuerUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);
  const provider = new PosterOAuthProvider(authToken);

  const app = express();
  app.disable('x-powered-by');

  app.get(HEALTH_PATH, (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Registered before mounting the SDK's auth router so it's matched unambiguously, rather than
  // relying on Express's sub-router fallthrough behavior for a security-relevant route.
  app.post(APPROVE_PATH, express.urlencoded({ extended: false }), (req, res) => {
    const body = req.body as Record<string, unknown>;
    const ticket = typeof body['ticket'] === 'string' ? body['ticket'] : '';
    const secret = typeof body['secret'] === 'string' ? body['secret'] : '';
    const result = provider.approveAuthorization(ticket, secret);

    if ('redirectUrl' in result) {
      res.redirect(302, result.redirectUrl);
    } else if ('retryHtml' in result) {
      res.status(401).set('Content-Type', 'text/html; charset=utf-8').send(result.retryHtml);
    } else {
      res.status(400).set('Content-Type', 'text/plain; charset=utf-8').send(result.fatal);
    }
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      resourceServerUrl,
      resourceName: 'Poster POS connector',
    }),
  );

  app.all(MCP_PATH, requireBearerAuth({ verifier: provider, resourceMetadataUrl }), (req, res) => {
    handleMcpRequest(req, res, createMcpServer).catch((error: unknown) => {
      logger.error('Unhandled error in HTTP request handler', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error' });
      }
    });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  const httpServer = app.listen(config.port);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.once('listening', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return httpServer;
}

async function handleMcpRequest(
  req: Request,
  res: Response,
  createMcpServer: () => McpServer,
): Promise<void> {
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
