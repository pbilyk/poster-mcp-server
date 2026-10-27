import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { startHttpServer } from '../src/httpServer.js';
import { PosterOAuthProvider } from '../src/oauth/provider.js';

const AUTH_TOKEN = 'a'.repeat(32);
const REDIRECT_URI = 'http://127.0.0.1:9999/callback';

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

function createTestServer(): McpServer {
  return new McpServer({ name: 'test-server', version: '0.0.0' });
}

function pkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

let servers: Server[] = [];

async function boot(config: Config = baseConfig()) {
  const httpServer = await startHttpServer(config, createTestServer);
  servers.push(httpServer);
  const port = (httpServer.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  servers = [];
});

async function registerClient(baseUrl: string) {
  const res = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'Test Client',
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

function extractTicket(html: string): string {
  const match = /name="ticket" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error(`no ticket found in HTML: ${html}`);
  return match[1];
}

async function getAuthorizePage(
  baseUrl: string,
  params: { clientId: string; codeChallenge: string; state?: string },
) {
  const url = new URL(`${baseUrl}/authorize`);
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (params.state) url.searchParams.set('state', params.state);
  const res = await fetch(url, { redirect: 'manual' });
  expect(res.status).toBe(200);
  return res.text();
}

async function approve(baseUrl: string, ticket: string, secret: string) {
  return fetch(`${baseUrl}/authorize/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ticket, secret }).toString(),
    redirect: 'manual',
  });
}

async function fullyAuthorize(baseUrl: string, state = 'xyz') {
  const client = await registerClient(baseUrl);
  const { codeVerifier, codeChallenge } = pkcePair();
  const html = await getAuthorizePage(baseUrl, {
    clientId: client.client_id,
    codeChallenge,
    state,
  });
  const ticket = extractTicket(html);
  const res = await approve(baseUrl, ticket, AUTH_TOKEN);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  expect(location.searchParams.get('state')).toBe(state);
  const code = location.searchParams.get('code')!;
  expect(code).toBeTruthy();
  return { clientId: client.client_id, code, codeVerifier };
}

async function exchangeToken(baseUrl: string, body: Record<string, string>) {
  return fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
}

describe('OAuth authorization server', () => {
  it('advertises authorization server metadata', async () => {
    // Metadata reflects the server's configured public identity (MCP_PUBLIC_URL), not whatever
    // ephemeral port it happens to be bound to for this test.
    const config = baseConfig();
    const baseUrl = await boot(config);
    const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const metadata = (await res.json()) as Record<string, unknown>;
    expect(metadata['authorization_endpoint']).toBe(`${config.publicUrl}/authorize`);
    expect(metadata['token_endpoint']).toBe(`${config.publicUrl}/token`);
    expect(metadata['registration_endpoint']).toBe(`${config.publicUrl}/register`);
  });

  it('advertises protected resource metadata for /mcp', async () => {
    const config = baseConfig();
    const baseUrl = await boot(config);
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(res.status).toBe(200);
    const metadata = (await res.json()) as Record<string, unknown>;
    expect(metadata['resource']).toBe(`${config.publicUrl}/mcp`);
  });

  it('dynamically registers a public client', async () => {
    const baseUrl = await boot();
    const client = await registerClient(baseUrl);
    expect(client.client_id).toBeTruthy();
  });

  it('renders an authorization form containing a ticket, not the raw OAuth params', async () => {
    const baseUrl = await boot();
    const client = await registerClient(baseUrl);
    const { codeChallenge } = pkcePair();
    const html = await getAuthorizePage(baseUrl, { clientId: client.client_id, codeChallenge });

    expect(html).toContain('name="ticket"');
    expect(html).not.toContain(codeChallenge);
    expect(html).not.toContain(REDIRECT_URI);
  });

  it('rejects approval with the wrong secret and lets the user retry', async () => {
    const baseUrl = await boot();
    const client = await registerClient(baseUrl);
    const { codeChallenge } = pkcePair();
    const html = await getAuthorizePage(baseUrl, { clientId: client.client_id, codeChallenge });
    const ticket = extractTicket(html);

    const res = await approve(baseUrl, ticket, 'wrong-secret');

    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).toContain('Incorrect secret');
    // The ticket survives a wrong attempt so the user can retry.
    expect(body).toContain(ticket);
  });

  it('rejects approval for an unknown or already-used ticket', async () => {
    const baseUrl = await boot();
    const res = await approve(baseUrl, 'not-a-real-ticket', AUTH_TOKEN);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/expired|already used/i);
  });

  it('completes the full authorization code + PKCE flow end to end', async () => {
    const baseUrl = await boot();
    const { clientId, code, codeVerifier } = await fullyAuthorize(baseUrl);

    const tokenRes = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });

    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.token_type.toLowerCase()).toBe('bearer');

    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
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
    expect(mcpRes.status).toBe(200);
  });

  it('rejects a code exchange with the wrong PKCE verifier', async () => {
    const baseUrl = await boot();
    const { clientId, code } = await fullyAuthorize(baseUrl);

    const res = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: 'totally-the-wrong-verifier',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });

    expect(res.status).toBe(400);
  });

  it('rejects reusing an authorization code a second time', async () => {
    const baseUrl = await boot();
    const { clientId, code, codeVerifier } = await fullyAuthorize(baseUrl);

    const first = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(first.status).toBe(200);

    const second = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(second.status).toBe(400);
  });

  it('issues fresh tokens on refresh; the old refresh token stays valid until expiry (stateless)', async () => {
    const baseUrl = await boot();
    const { clientId, code, codeVerifier } = await fullyAuthorize(baseUrl);
    const tokenRes = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    const { refresh_token: refreshToken } = (await tokenRes.json()) as { refresh_token: string };

    const refreshed = await exchangeToken(baseUrl, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const newTokens = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(newTokens.access_token).toBeTruthy();
    expect(newTokens.refresh_token).not.toBe(refreshToken);

    // Accepted trade-off of signed (stateless) refresh tokens: no single-use rotation.
    const reused = await exchangeToken(baseUrl, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });
    expect(reused.status).toBe(200);
  });

  it('answers /revoke with 200 but cannot revoke a signed token individually (stateless)', async () => {
    const baseUrl = await boot();
    const { clientId, code, codeVerifier } = await fullyAuthorize(baseUrl);
    const tokenRes = await exchangeToken(baseUrl, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

    const revokeRes = await fetch(`${baseUrl}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: accessToken, client_id: clientId }).toString(),
    });
    expect(revokeRes.status).toBe(200);

    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    // Accepted trade-off: only rotating MCP_HTTP_AUTH_TOKEN logs tokens out.
    expect(mcpRes.status).not.toBe(401);
  });

  it('still accepts the static MCP_HTTP_AUTH_TOKEN directly, unaffected by OAuth', async () => {
    const baseUrl = await boot();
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
  });
});

describe('stateless signed OAuth state (survives restarts)', () => {
  const OTHER_SECRET = 'b'.repeat(32);

  async function authorizeOn(provider: PosterOAuthProvider) {
    const client = await provider.clientsStore.registerClient!({
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'Test Client',
    });
    const { codeVerifier, codeChallenge } = pkcePair();
    let html = '';
    const res = { setHeader: () => undefined, send: (body: string) => (html = body) };
    await provider.authorize(
      client,
      { redirectUri: REDIRECT_URI, codeChallenge, scopes: ['mcp'], state: 's' },
      res as unknown as Response,
    );
    return { client, ticket: extractTicket(html), codeChallenge, codeVerifier };
  }

  function codeFrom(result: ReturnType<PosterOAuthProvider['approveAuthorization']>): string {
    if (!('redirectUrl' in result)) throw new Error(`approval failed: ${JSON.stringify(result)}`);
    return new URL(result.redirectUrl).searchParams.get('code')!;
  }

  async function tokensOn(provider: PosterOAuthProvider) {
    const { client, ticket } = await authorizeOn(provider);
    const code = codeFrom(provider.approveAuthorization(ticket, AUTH_TOKEN));
    const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT_URI);
    return { client, tokens };
  }

  /** Flip one character inside the payload part, keeping the signature as-is. */
  function tamper(token: string): string {
    const [payload, sig] = token.split('.');
    const json = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    json['cid'] = 'attacker';
    return `${Buffer.from(JSON.stringify(json)).toString('base64url')}.${sig}`;
  }

  /** The provider methods throw synchronously (the SDK awaits them in a try); normalize. */
  function attempt<T>(fn: () => Promise<T>): Promise<T> {
    return Promise.resolve().then(fn);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a fresh instance with the same secret accepts everything the old one issued', async () => {
    const before = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, ticket, codeChallenge } = await authorizeOn(before);
    const { client: tokenClient, tokens } = await tokensOn(before);

    const after = new PosterOAuthProvider(AUTH_TOKEN);
    expect(await after.clientsStore.getClient(client.client_id)).toMatchObject({
      client_id: client.client_id,
      redirect_uris: [REDIRECT_URI],
      client_name: 'Test Client',
      token_endpoint_auth_method: 'none',
    });

    // Restart mid-login: ticket from the old process, approved and exchanged on the new one.
    const code = codeFrom(after.approveAuthorization(ticket, AUTH_TOKEN));
    expect(await after.challengeForAuthorizationCode(client, code)).toBe(codeChallenge);
    const fromCode = await after.exchangeAuthorizationCode(client, code, undefined, REDIRECT_URI);
    expect(fromCode.access_token).toBeTruthy();

    const info = await after.verifyAccessToken(tokens.access_token);
    expect(info.clientId).toBe(tokenClient.client_id);
    expect(info.scopes).toEqual(['mcp']);

    const refreshed = await after.exchangeRefreshToken(tokenClient, tokens.refresh_token!);
    expect((await after.verifyAccessToken(refreshed.access_token)).clientId).toBe(
      tokenClient.client_id,
    );
  });

  it('an instance with a different secret rejects everything', async () => {
    const issuer = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, ticket } = await authorizeOn(issuer);
    const { client: tokenClient, tokens } = await tokensOn(issuer);
    const code = codeFrom(issuer.approveAuthorization(ticket, AUTH_TOKEN));

    const other = new PosterOAuthProvider(OTHER_SECRET);
    expect(await other.clientsStore.getClient(client.client_id)).toBeUndefined();
    await expect(attempt(() => other.verifyAccessToken(tokens.access_token))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(
      attempt(() => other.exchangeRefreshToken(tokenClient, tokens.refresh_token!)),
    ).rejects.toThrow(InvalidGrantError);
    await expect(attempt(() => other.challengeForAuthorizationCode(client, code))).rejects.toThrow(
      InvalidGrantError,
    );
    expect(other.approveAuthorization(ticket, OTHER_SECRET)).toHaveProperty('fatal');
  });

  it('rejects tampered and malformed tokens cleanly', async () => {
    const provider = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, tokens } = await tokensOn(provider);

    await expect(
      attempt(() => provider.verifyAccessToken(tamper(tokens.access_token))),
    ).rejects.toThrow(InvalidTokenError);
    await expect(
      attempt(() => provider.exchangeRefreshToken(client, tamper(tokens.refresh_token!))),
    ).rejects.toThrow(InvalidGrantError);
    expect(await provider.clientsStore.getClient(tamper(client.client_id))).toBeUndefined();
    for (const junk of ['', '.', 'a.b', 'not-a-token', `${tokens.access_token}.x`, '!!!.???']) {
      await expect(attempt(() => provider.verifyAccessToken(junk))).rejects.toThrow(
        InvalidTokenError,
      );
    }
    // A bare payload with no signature part.
    expect(await provider.clientsStore.getClient('e30')).toBeUndefined();
  });

  it('rejects expired access tokens, refresh tokens and codes', async () => {
    vi.useFakeTimers();
    const provider = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, ticket } = await authorizeOn(provider);
    const code = codeFrom(provider.approveAuthorization(ticket, AUTH_TOKEN));
    const { client: tokenClient, tokens } = await tokensOn(provider);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    await expect(
      attempt(() => provider.challengeForAuthorizationCode(client, code)),
    ).rejects.toThrow(InvalidGrantError);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await expect(attempt(() => provider.verifyAccessToken(tokens.access_token))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(
      attempt(() => provider.exchangeRefreshToken(tokenClient, tokens.refresh_token!)),
    ).resolves.toBeTruthy();
    vi.advanceTimersByTime(90 * 24 * 60 * 60 * 1000);
    await expect(
      attempt(() => provider.exchangeRefreshToken(tokenClient, tokens.refresh_token!)),
    ).rejects.toThrow(InvalidGrantError);
  });

  it('rejects one kind of token used as another', async () => {
    const provider = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, ticket } = await authorizeOn(provider);
    const { tokens } = await tokensOn(provider);

    await expect(attempt(() => provider.verifyAccessToken(tokens.refresh_token!))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(attempt(() => provider.verifyAccessToken(client.client_id))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(attempt(() => provider.verifyAccessToken(ticket))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(
      attempt(() => provider.exchangeRefreshToken(client, tokens.access_token)),
    ).rejects.toThrow(InvalidGrantError);
    await expect(
      attempt(() => provider.challengeForAuthorizationCode(client, tokens.access_token)),
    ).rejects.toThrow(InvalidGrantError);
    await expect(
      attempt(() => provider.challengeForAuthorizationCode(client, ticket)),
    ).rejects.toThrow(InvalidGrantError);
    expect(provider.approveAuthorization(tokens.access_token, AUTH_TOKEN)).toHaveProperty('fatal');
    expect(await provider.clientsStore.getClient(tokens.access_token)).toBeUndefined();
  });

  it('rejects a refresh token or code presented by a different client', async () => {
    const provider = new PosterOAuthProvider(AUTH_TOKEN);
    const { tokens } = await tokensOn(provider);
    const { client: otherClient, ticket } = await authorizeOn(provider);
    const { client: thirdClient } = await authorizeOn(provider);
    const code = codeFrom(provider.approveAuthorization(ticket, AUTH_TOKEN));

    await expect(
      attempt(() => provider.exchangeRefreshToken(otherClient, tokens.refresh_token!)),
    ).rejects.toThrow(InvalidGrantError);
    await expect(
      attempt(() => provider.exchangeAuthorizationCode(thirdClient, code, undefined, REDIRECT_URI)),
    ).rejects.toThrow(InvalidGrantError);
  });

  it('rejects reusing an authorization code or approved ticket within a process', async () => {
    const provider = new PosterOAuthProvider(AUTH_TOKEN);
    const { client, ticket } = await authorizeOn(provider);
    const code = codeFrom(provider.approveAuthorization(ticket, AUTH_TOKEN));
    expect(provider.approveAuthorization(ticket, AUTH_TOKEN)).toHaveProperty('fatal');

    await provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT_URI);
    await expect(
      attempt(() => provider.challengeForAuthorizationCode(client, code)),
    ).rejects.toThrow(InvalidGrantError);
    await expect(
      attempt(() => provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT_URI)),
    ).rejects.toThrow(InvalidGrantError);
  });

  it('issues a per-client secret for confidential clients that survives restarts', async () => {
    const before = new PosterOAuthProvider(AUTH_TOKEN);
    const client = await before.clientsStore.registerClient!({
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'client_secret_post',
      client_secret: 'sdk-generated-secret',
      client_secret_expires_at: 0,
    });
    expect(client.client_secret).toBeTruthy();
    expect(client.client_secret).not.toBe('sdk-generated-secret');
    // The secret must not be readable from the (public) client_id.
    expect(Buffer.from(client.client_id.split('.')[0]!, 'base64url').toString()).not.toContain(
      client.client_secret,
    );
    const after = new PosterOAuthProvider(AUTH_TOKEN);
    expect((await after.clientsStore.getClient(client.client_id))?.client_secret).toBe(
      client.client_secret,
    );
  });

  it('end to end over HTTP: a token from one server process works on a restarted one', async () => {
    const first = await boot();
    const { clientId, code, codeVerifier } = await fullyAuthorize(first);
    const second = await boot();
    const tokenRes = await exchangeToken(second, {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };

    const third = await boot();
    const mcpRes = await fetch(`${third}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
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
    expect(mcpRes.status).toBe(200);
  });
});
