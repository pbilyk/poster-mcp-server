import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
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

// All `exp` fields in this file's signed payloads are milliseconds since epoch (our own
// bookkeeping unit) -- converted to seconds-since-epoch only at the boundary where the MCP SDK
// expects it (AuthInfo.expiresAt), to avoid ever mixing units within this module.
const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;
const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** The static secret never really "expires" -- recomputed fresh, far out, on every check. */
const STATIC_SECRET_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
/** Client ids effectively never expire; rotating the owner secret is what invalidates them. */
const CLIENT_ID_TTL_MS = STATIC_SECRET_TTL_MS;

/** Fixed HKDF context label: the owner secret is never used as an HMAC key directly. */
const SIGNING_KEY_INFO = 'poster-mcp-server/oauth-state-signing/v1';

type TokenType = 'client' | 'ticket' | 'code' | 'access' | 'refresh';

/** Present on every signed payload; `typ` stops one kind of token being replayed as another. */
interface Envelope {
  typ: TokenType;
  exp: number;
  /** Random nonce: keeps otherwise-identical payloads distinct and keys the spent set. */
  jti: string;
}

/** The registered-client fields carried inside a client_id -- what the SDK's handlers read. */
type ClientMetadata = Pick<
  OAuthClientInformationFull,
  | 'redirect_uris'
  | 'client_name'
  | 'grant_types'
  | 'response_types'
  | 'token_endpoint_auth_method'
  | 'scope'
  | 'client_secret_expires_at'
>;

interface ClientPayload {
  m: ClientMetadata;
  iat: number;
  /** Confidential client: its secret is re-derived from the client_id, never stored in it. */
  sec: boolean;
}

/** Shared by tickets, codes, access and refresh tokens. `res` is the resource URL's href. */
interface GrantPayload {
  cid: string;
  sc: string[];
  res?: string;
}

interface CodePayload extends GrantPayload {
  ru: string;
  cc: string;
}

interface TicketPayload extends CodePayload {
  st?: string;
  cn?: string;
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
 * Stateless: client ids, pending-authorization tickets, auth codes, access and refresh tokens
 * are all self-contained signed blobs, `base64url(JSON payload) + "." + base64url(HMAC-SHA256)`,
 * keyed by an HKDF-derived subkey of `ownerSecret`. Any process holding the same secret accepts
 * them, so a restart or redeploy no longer logs clients out. Accepted trade-offs: refresh tokens
 * are valid until expiry rather than single-use, and there is no per-token revocation --
 * rotating `ownerSecret` (MCP_HTTP_AUTH_TOKEN) invalidates everything at once. The only
 * in-memory state is a best-effort spent set making tickets and codes single-use within one
 * process; PKCE plus their short TTLs cover the gap across a restart.
 */
export class PosterOAuthProvider implements OAuthServerProvider {
  private readonly signingKey: Buffer;
  /** jti -> exp (ms) of tickets and codes already used in this process. */
  private readonly spent = new Map<string, number>();

  constructor(private readonly ownerSecret: string) {
    this.signingKey = Buffer.from(hkdfSync('sha256', ownerSecret, '', SIGNING_KEY_INFO, 32));
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) => {
      const payload = this.verify<ClientPayload>(clientId, 'client');
      return payload && this.toClientInformation(clientId, payload);
    },
    registerClient: (client) => {
      const payload: ClientPayload = {
        m: {
          redirect_uris: client.redirect_uris,
          client_name: client.client_name,
          grant_types: client.grant_types,
          response_types: client.response_types,
          token_endpoint_auth_method: client.token_endpoint_auth_method,
          scope: client.scope,
          client_secret_expires_at: client.client_secret_expires_at,
        },
        iat: Math.floor(Date.now() / 1000),
        sec: client.client_secret !== undefined,
      };
      return this.toClientInformation(this.sign('client', CLIENT_ID_TTL_MS, payload), payload);
    },
  };

  authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const ticket = this.sign<TicketPayload>('ticket', PENDING_AUTHORIZATION_TTL_MS, {
      cid: client.client_id,
      ru: params.redirectUri,
      cc: params.codeChallenge,
      sc: params.scopes ?? [],
      res: params.resource?.href,
      st: params.state,
      cn: client.client_name,
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderAuthorizePage({ ticket, clientName: client.client_name }));
    return Promise.resolve();
  }

  /**
   * Called by the POST /authorize/approve route (not part of the SDK's router -- this is our
   * own endpoint the confirm page submits to). Validates the owner secret and, if correct,
   * returns the redirect URL carrying the authorization code; otherwise a re-rendered form with
   * an error, or a hard failure if the ticket itself is invalid/expired/already used.
   */
  approveAuthorization(
    ticket: string,
    providedSecret: string,
  ): { redirectUrl: string } | { retryHtml: string } | { fatal: string } {
    const pending = this.verify<TicketPayload>(ticket, 'ticket');
    if (!pending || this.spent.has(pending.jti)) {
      return {
        fatal:
          'This authorization request has expired or was already used. Please retry from the application.',
      };
    }

    if (!constantTimeEquals(providedSecret, this.ownerSecret)) {
      return {
        retryHtml: renderAuthorizePage({
          ticket,
          clientName: pending.cn,
          error: 'Incorrect secret. Please try again.',
        }),
      };
    }

    this.markSpent(pending);

    const code = this.sign<CodePayload>('code', AUTHORIZATION_CODE_TTL_MS, {
      cid: pending.cid,
      ru: pending.ru,
      cc: pending.cc,
      sc: pending.sc,
      res: pending.res,
    });

    const redirectUrl = new URL(pending.ru);
    redirectUrl.searchParams.set('code', code);
    if (pending.st !== undefined) {
      redirectUrl.searchParams.set('state', pending.st);
    }
    return { redirectUrl: redirectUrl.href };
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const entry = this.getValidAuthorizationCode(client, authorizationCode);
    return Promise.resolve(entry.cc);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const entry = this.getValidAuthorizationCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== entry.ru) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    // Single use (within this process): whether this call succeeds or the caller retries, the
    // code is now spent.
    this.markSpent(entry);

    return Promise.resolve(
      this.issueTokens(client.client_id, entry.sc, resource?.href ?? entry.res),
    );
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const entry = this.verify<GrantPayload>(refreshToken, 'refresh');
    if (!entry || entry.cid !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    // Not rotated: a stateless refresh token stays valid until it expires (see class doc).
    return Promise.resolve(
      this.issueTokens(client.client_id, scopes ?? entry.sc, resource?.href ?? entry.res),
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

    const entry = this.verify<GrantPayload>(token, 'access');
    if (!entry) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: entry.cid,
      scopes: entry.sc,
      expiresAt: Math.floor(entry.exp / 1000),
      resource: entry.res === undefined ? undefined : new URL(entry.res),
    });
  }

  /**
   * Deliberately a no-op: signed tokens can't be revoked individually (see class doc). Kept so
   * the SDK still serves /revoke and well-behaved clients get the 200 RFC 7009 expects. To log
   * everyone out, rotate MCP_HTTP_AUTH_TOKEN.
   */
  revokeToken(
    _client: OAuthClientInformationFull,
    _request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    return Promise.resolve();
  }

  private getValidAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): CodePayload & Envelope {
    const entry = this.verify<CodePayload>(authorizationCode, 'code');
    if (!entry || entry.cid !== client.client_id || this.spent.has(entry.jti)) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return entry;
  }

  private issueTokens(
    clientId: string,
    scopes: string[],
    resource: string | undefined,
  ): OAuthTokens {
    const grant: GrantPayload = { cid: clientId, sc: scopes, res: resource };
    return {
      access_token: this.sign('access', ACCESS_TOKEN_TTL_MS, grant),
      token_type: 'bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: this.sign('refresh', REFRESH_TOKEN_TTL_MS, grant),
      scope: scopes.length > 0 ? scopes.join(' ') : undefined,
    };
  }

  private toClientInformation(
    clientId: string,
    payload: ClientPayload,
  ): OAuthClientInformationFull {
    return {
      ...payload.m,
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_secret: payload.sec ? this.mac(`client_secret:${clientId}`) : undefined,
    };
  }

  private markSpent({ jti, exp }: Envelope): void {
    // ponytail: per-process only; a restart forgets spent jtis, PKCE + short TTLs cover that gap.
    const now = Date.now();
    for (const [key, expiresAt] of this.spent) {
      if (expiresAt < now) this.spent.delete(key);
    }
    this.spent.set(jti, exp);
  }

  private mac(data: string): string {
    return createHmac('sha256', this.signingKey).update(data).digest('base64url');
  }

  private sign<T extends object>(typ: TokenType, ttlMs: number, body: T): string {
    const envelope: Envelope = {
      typ,
      exp: Date.now() + ttlMs,
      jti: randomBytes(12).toString('base64url'),
    };
    const payload = Buffer.from(JSON.stringify({ ...body, ...envelope })).toString('base64url');
    return `${payload}.${this.mac(payload)}`;
  }

  /** Returns the payload only if signature, `typ` and `exp` all check out; never throws. */
  private verify<T>(token: string, typ: TokenType): (T & Envelope) | undefined {
    const [payload, signature, ...rest] = token.split('.');
    // Compare base64url strings, not decoded bytes: Node's base64 decoder is lenient, which
    // would let several distinct signature strings verify as the same MAC.
    if (
      !payload ||
      !signature ||
      rest.length > 0 ||
      !constantTimeEquals(signature, this.mac(payload))
    ) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const envelope = parsed as Partial<Envelope>;
    if (envelope.typ !== typ || typeof envelope.exp !== 'number' || envelope.exp < Date.now()) {
      return undefined;
    }
    return parsed as T & Envelope;
  }
}
