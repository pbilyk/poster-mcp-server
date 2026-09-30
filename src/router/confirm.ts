import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * `poster_do` confirm tokens: stateless and self-contained, so the preview and the confirming
 * call may land on different McpServer instances (HTTP mode builds one per request).
 * Token = base64url(JSON payload) + '.' + base64url(HMAC-SHA256(secret, payload part)).
 */

const TTL_MS = 10 * 60_000;

interface Payload {
  tool: string;
  /** Canonical JSON (sorted keys) of the validated args. */
  args: string;
  exp: number;
  nonce: string;
}

export type Redeemed =
  | { ok: true; tool: string; args: unknown }
  | { ok: false; reason: 'invalid' | 'expired' | 'used' };

/**
 * nonce -> exp. Module level on purpose: shared by every per-request server in this process.
 * ponytail: single instance only; move to a shared store (Redis SET NX PX) if scaled out.
 */
const usedNonces = new Map<string, number>();

/** JSON with object keys sorted at every level, so equal args always sign the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) =>
    val !== null && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : val,
  );
}

const sign = (body: string, secret: string) =>
  createHmac('sha256', secret).update(body).digest('base64url');

export function issueConfirmToken(
  tool: string,
  args: unknown,
  secret: string,
  now = Date.now(),
): string {
  const payload: Payload = {
    tool,
    args: canonicalJson(args),
    exp: now + TTL_MS,
    nonce: randomUUID(),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

/** Verifies signature and expiry, then burns the nonce: a token executes at most once. */
export function redeemConfirmToken(token: string, secret: string, now = Date.now()): Redeemed {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return { ok: false, reason: 'invalid' };
  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'invalid' };
  }

  let payload: Payload;
  let args: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
    args = JSON.parse(payload.args);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (typeof payload.exp !== 'number' || payload.exp <= now)
    return { ok: false, reason: 'expired' };

  for (const [nonce, exp] of usedNonces) if (exp <= now) usedNonces.delete(nonce);
  if (usedNonces.has(payload.nonce)) return { ok: false, reason: 'used' };
  usedNonces.set(payload.nonce, payload.exp);
  return { ok: true, tool: payload.tool, args };
}
