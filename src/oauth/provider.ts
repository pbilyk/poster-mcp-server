import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { renderAuthorizePage } from './confirmPage.js';

// All `expiresAt` fields in this file's internal stores are milliseconds since epoch (our own
// bookkeeping unit) -- converted to seconds-since-epoch only at the boundary where the MCP SDK
// expects it (AuthInfo.expiresAt), to avoid ever mixing units within this module.
const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;
const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** The static secret never really "expires" -- recomputed fresh, far out, on every check. */
const STATIC_SECRET_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: URL | undefined;
  state: string | undefined;
  clientName: string | undefined;
  expiresAt: number;
}

interface IssuedAuthorizationCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: URL | undefined;
  expiresAt: number;
}

interface IssuedAccessToken {
  clientId: string;
  scopes: string[];
  resource: URL | undefined;
  expiresAt: number;
}

interface IssuedRefreshToken {
  clientId: string;
  scopes: string[];
  resource: URL | undefined;
  expiresAt: number;
}

function pruneExpired<T extends { expiresAt: number }>(store: Map<string, T>, nowMs: number): void {
  for (const [key, value] of store) {
    if (value.expiresAt < nowMs) {
      store.delete(key);
    }
  }
}

function generateToken(): string {
  return randomBytes(32).toString('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * A minimal, single-operator OAuth 2.1 authorization server, so this MCP server can satisfy
 * clients (like Cowork's connector installer) that require OAuth discovery/registration before
 * they'll use a remote server -- see SECURITY.md for the full rationale.
 *
 * Dynamic client registration is intentionally left open (that's normal for OAuth DCR: it just
 * establishes a client identity, not a grant of access). The actual gate is the `/authorize`
 * step: only someone who supplies `ownerSecret` can turn a registered client's request into a
 * real, usable token. The pre-existing static-bearer-token path (`ownerSecret` presented
 * directly as `Authorization: Bearer <token>`) keeps working unchanged via `verifyAccessToken`,
 * so the already-working Claude Code integration doesn't regress.
 *
 * All state is in-memory and lost on restart -- acceptable for a single-operator deployment;
 * clients simply re-authorize.
 */
export class PosterOAuthProvider implements OAuthServerProvider {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly pendingAuthorizations = new Map<string, PendingAuthorization>();
  private readonly authorizationCodes = new Map<string, IssuedAuthorizationCode>();
  private readonly accessTokens = new Map<string, IssuedAccessToken>();
  private readonly refreshTokens = new Map<string, IssuedRefreshToken>();

  constructor(private readonly ownerSecret: string) {}

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) => this.clients.get(clientId),
    registerClient: (client) => {
      const fullClient: OAuthClientInformationFull = {
        ...client,
        client_id: randomUUID(),
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      this.clients.set(fullClient.client_id, fullClient);
      return fullClient;
    },
  };

  authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const now = Date.now();
    pruneExpired(this.pendingAuthorizations, now);

    const ticket = generateToken();
    this.pendingAuthorizations.set(ticket, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: params.scopes ?? [],
      resource: params.resource,
      state: params.state,
      clientName: client.client_name,
      expiresAt: now + PENDING_AUTHORIZATION_TTL_MS,
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderAuthorizePage({ ticket, clientName: client.client_name }));
    return Promise.resolve();
  }

  /**
   * Called by the POST /authorize/approve route (not part of the SDK's router -- this is our
   * own endpoint the confirm page submits to). Validates the owner secret and, if correct,
   * returns the redirect URL carrying the authorization code; otherwise a re-rendered form with
   * an error, or a hard failure if the ticket itself is missing/expired.
   */
  approveAuthorization(
    ticket: string,
    providedSecret: string,
  ): { redirectUrl: string } | { retryHtml: string } | { fatal: string } {
    const now = Date.now();
    pruneExpired(this.pendingAuthorizations, now);

    const pending = this.pendingAuthorizations.get(ticket);
    if (!pending) {
      return {
        fatal:
          'This authorization request has expired or was already used. Please retry from the application.',
      };
    }

    if (!constantTimeEquals(providedSecret, this.ownerSecret)) {
      return {
        retryHtml: renderAuthorizePage({
          ticket,
          clientName: pending.clientName,
          error: 'Incorrect secret. Please try again.',
        }),
      };
    }

    this.pendingAuthorizations.delete(ticket);

    const code = generateToken();
    pruneExpired(this.authorizationCodes, now);
    this.authorizationCodes.set(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource,
      expiresAt: now + AUTHORIZATION_CODE_TTL_MS,
    });

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (pending.state !== undefined) {
      redirectUrl.searchParams.set('state', pending.state);
    }
    return { redirectUrl: redirectUrl.href };
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const entry = this.getValidAuthorizationCode(client, authorizationCode);
    return Promise.resolve(entry.codeChallenge);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const entry = this.getValidAuthorizationCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== entry.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    // Single use: whether this call succeeds or the caller retries, the code is now spent.
    this.authorizationCodes.delete(authorizationCode);

    return Promise.resolve(
      this.issueTokens(client.client_id, entry.scopes, resource ?? entry.resource),
    );
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const now = Date.now();
    const entry = this.refreshTokens.get(refreshToken);
    if (!entry || entry.clientId !== client.client_id || entry.expiresAt < now) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    // Rotate: the old refresh token is single-use.
    this.refreshTokens.delete(refreshToken);

    return Promise.resolve(
      this.issueTokens(client.client_id, scopes ?? entry.scopes, resource ?? entry.resource),
    );
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    if (constantTimeEquals(token, this.ownerSecret)) {
      return Promise.resolve({
        token,
        clientId: 'static-secret',
        scopes: ['*'],
        expiresAt: Math.floor((Date.now() + STATIC_SECRET_TTL_MS) / 1000),
      });
    }

    const entry = this.accessTokens.get(token);
    if (!entry || entry.expiresAt < Date.now()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: entry.clientId,
      scopes: entry.scopes,
      expiresAt: Math.floor(entry.expiresAt / 1000),
      resource: entry.resource,
    });
  }

  revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    this.accessTokens.delete(request.token);
    this.refreshTokens.delete(request.token);
    return Promise.resolve();
  }

  private getValidAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): IssuedAuthorizationCode {
    const entry = this.authorizationCodes.get(authorizationCode);
    if (!entry || entry.clientId !== client.client_id || entry.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return entry;
  }

  private issueTokens(clientId: string, scopes: string[], resource: URL | undefined): OAuthTokens {
    const now = Date.now();
    pruneExpired(this.accessTokens, now);
    pruneExpired(this.refreshTokens, now);

    const accessToken = generateToken();
    const refreshToken = generateToken();
    this.accessTokens.set(accessToken, {
      clientId,
      scopes,
      resource,
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
    });
    this.refreshTokens.set(refreshToken, {
      clientId,
      scopes,
      resource,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });

    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: scopes.length > 0 ? scopes.join(' ') : undefined,
    };
  }
}
