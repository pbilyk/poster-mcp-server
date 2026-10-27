import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { startHttpServer } from '../src/httpServer.js';

const AUTH_TOKEN = 'a'.repeat(32);

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
    allowWrite: false,
    allowDelete: false,
    auditLog: false,
    requestTimeoutMs: 15_000,
    maxConcurrency: 4,
    toolSearch: false,
    transport: 'http',
    httpAuthToken: AUTH_TOKEN,
    publicUrl: 'http://localhost:8080',
    port: 0,
    writeConfirm: false,
    confirmTtlMin: 60,
    ...overrides,
  };
}

let servers: Server[] = [];

function createTestServer(): McpServer {
  return new McpServer({ name: 'test-server', version: '0.0.0' });
}

async function boot(config: Config) {
  const httpServer = await startHttpServer(config, createTestServer);
  servers.push(httpServer);
  const port = (httpServer.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  servers = [];
});

describe('startHttpServer', () => {
  it('answers /healthz with no authentication required', async () => {
    const baseUrl = await boot(baseConfig());

    const res = await fetch(`${baseUrl}/healthz`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('rejects /mcp with no Authorization header', async () => {
    const baseUrl = await boot(baseConfig());

    const res = await fetch(`${baseUrl}/mcp`, { method: 'POST' });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('rejects /mcp with the wrong bearer token', async () => {
    const baseUrl = await boot(baseConfig());

    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token-wrong-token-wrong-token' },
    });

    expect(res.status).toBe(401);
  });

  it('does not fall for a bearer token that is merely a prefix or suffix of the real one', async () => {
    const baseUrl = await boot(baseConfig());

    const tooShort = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${AUTH_TOKEN.slice(0, -1)}` },
    });
    const tooLong = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}x` },
    });

    expect(tooShort.status).toBe(401);
    expect(tooLong.status).toBe(401);
  });

  it('forwards an authenticated request to the MCP transport', async () => {
    const baseUrl = await boot(baseConfig());

    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '0.0.0' },
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe('test-server');
  });

  it('handles multiple sequential requests against the same running server', async () => {
    // Regression test: the MCP SDK's stateless transport throws if reused across requests, so
    // this only passes if httpServer.ts builds a fresh transport/McpServer pair per request via
    // the factory rather than sharing one across the process lifetime.
    const baseUrl = await boot(baseConfig());
    const initializeRequest = (id: number) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${AUTH_TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '0.0.0' },
          },
        }),
      });

    const first = await initializeRequest(1);
    const second = await initializeRequest(2);
    const third = await initializeRequest(3);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
  });

  it('returns 404 for unknown paths', async () => {
    const baseUrl = await boot(baseConfig());

    const res = await fetch(`${baseUrl}/nope`);

    expect(res.status).toBe(404);
  });

  it('refuses to start without an auth token', async () => {
    await expect(
      startHttpServer(baseConfig({ httpAuthToken: undefined }), createTestServer),
    ).rejects.toThrow(/MCP_HTTP_AUTH_TOKEN/);
  });

  it('refuses to start without a public URL', async () => {
    await expect(
      startHttpServer(baseConfig({ publicUrl: undefined }), createTestServer),
    ).rejects.toThrow(/MCP_PUBLIC_URL/);
  });
});
