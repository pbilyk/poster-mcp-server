import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { PosterClient } from '../posterClient.js';
import type { ErasedToolDefinition } from './types.js';
import { type WritePlan, planWrite } from './writePlan.js';

/** Returned verbatim with every plan: the whole protocol, for a client configured with nothing. */
export const CONFIRM_INSTRUCTION =
  'This is a pending write to Poster POS. Show this plan to the user in the thread and call the ' +
  'tool again with confirm_token only after their explicit confirmation. If you get ' +
  'CONFIRM_EXPIRED, repeat the first step; if unchanged=true, proceed without asking again.';

/**
 * How long a plan is remembered for `unchanged`. Longer than any sensible token TTL, so the first
 * step repeated after CONFIRM_EXPIRED -- the case `unchanged` exists for -- still finds it.
 */
const PLAN_MEMORY_MS = 24 * 60 * 60 * 1000;

/** Fixed HKDF context label: never the same subkey as the OAuth provider's (see provider.ts). */
const SIGNING_KEY_INFO = 'poster-mcp-server/write-confirm/v1';

export type ConfirmErrorCode = 'CONFIRM_EXPIRED' | 'CONFIRM_MISMATCH';

/** What a confirm_token is bound to. Hashes only: the token carries no arguments or identity. */
interface Binding {
  tool: string;
  caller: string;
  args: string;
}

interface TokenPayload {
  typ: 'confirm';
  t: string;
  c: string;
  a: string;
  /** Hash of the plan the user was shown, re-checked against Poster before the write. */
  p: string;
  exp: number;
  jti: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('base64url');

/** JSON with sorted keys, so the same arguments hash the same whatever order they arrived in. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) =>
    typeof val === 'object' && val !== null && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : val,
  );
}

/**
 * Everything that would make a confirmed write differ from the one approved. `current` is left
 * out: on a delete it is the whole record, with counters (a client's spend, a bonus balance) that
 * move without anyone touching what is being confirmed.
 */
function planHash(plan: WritePlan): string {
  return sha256(canonicalJson({ ...plan, current: undefined }));
}

/**
 * Issues and redeems confirm_tokens. Tokens are self-contained HMAC-signed blobs, like the OAuth
 * provider's, so one issued before a restart or redeploy still verifies after it -- the user may
 * take an hour to reply. Two pieces of state are in memory only:
 *
 * - the spent set, making a token single-use within one process. Across a restart, the plan
 *   re-check in `confirmWrite` covers any write whose target is read back (once applied, its plan
 *   no longer matches); a create token replayed after a restart within its TTL is not caught.
 * - the last plan per caller, tool and arguments, behind `unchanged`. After a restart the first
 *   step reports unchanged=false, so the model asks the user again: the safe direction.
 */
export class WriteConfirmer {
  readonly ttlMs: number;
  private readonly signingKey: Buffer;
  private readonly now: () => number;
  /** jti -> exp of tokens already redeemed. */
  private readonly spent = new Map<string, number>();
  /** binding key -> the last plan issued for it. */
  private readonly plans = new Map<string, { plan: string; until: number }>();

  /**
   * `secret` is MCP_HTTP_AUTH_TOKEN in http mode, so tokens survive a restart; without one (stdio),
   * a random per-process key -- tokens then end with the process, which is the client's own.
   */
  constructor(options: { ttlMs: number; secret?: string; now?: () => number }) {
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    this.signingKey = options.secret
      ? Buffer.from(hkdfSync('sha256', options.secret, '', SIGNING_KEY_INFO, 32))
      : randomBytes(32);
  }

  /** Records a first step; true when the last one for the same binding planned the same diff. */
  remember(binding: Binding, plan: string): boolean {
    const now = this.now();
    for (const [key, entry] of this.plans) {
      if (entry.until < now) this.plans.delete(key);
    }
    const key = sha256(canonicalJson(binding));
    const unchanged = this.plans.get(key)?.plan === plan;
    this.plans.set(key, { plan, until: now + PLAN_MEMORY_MS });
    return unchanged;
  }

  /**
   * Called once the write went through: the next first step for the same arguments is a new
   * request -- a second create of the same record must not come back unchanged=true and skip the
   * user.
   */
  forget(binding: Binding): void {
    this.plans.delete(sha256(canonicalJson(binding)));
  }

  issue(binding: Binding, plan: string): { token: string; expiresAt: number } {
    const payload: TokenPayload = {
      typ: 'confirm',
      t: binding.tool,
      c: sha256(binding.caller),
      a: binding.args,
      p: plan,
      exp: this.now() + this.ttlMs,
      jti: randomBytes(12).toString('base64url'),
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return { token: `${body}.${this.mac(body)}`, expiresAt: payload.exp };
  }

  /**
   * Checks a token against the call it came back with and spends it. Spent before the write runs
   * (and before the plan is re-read), so two concurrent confirmations of one token can't both win.
   * Returns the plan hash the token was issued for.
   */
  redeem(
    token: string,
    binding: Binding,
  ): { ok: true; plan: string } | { ok: false; code: ConfirmErrorCode; reason: string } {
    const payload = this.verify(token);
    if (!payload) {
      return { ok: false, code: 'CONFIRM_MISMATCH', reason: 'confirm_token is not a valid token.' };
    }

    const now = this.now();
    if (payload.exp < now) {
      return {
        ok: false,
        code: 'CONFIRM_EXPIRED',
        reason: `confirm_token expired (tokens are valid for ${Math.round(this.ttlMs / 60_000)} min).`,
      };
    }
    if (this.spent.has(payload.jti)) {
      return { ok: false, code: 'CONFIRM_MISMATCH', reason: 'confirm_token was already used.' };
    }
    if (payload.t !== binding.tool) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: `confirm_token was issued for ${payload.t}, not ${binding.tool}.`,
      };
    }
    if (payload.c !== sha256(binding.caller)) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: 'confirm_token was issued to a different caller.',
      };
    }
    if (payload.a !== binding.args) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: 'The arguments differ from the ones the plan was made for.',
      };
    }

    for (const [jti, exp] of this.spent) {
      if (exp < now) this.spent.delete(jti);
    }
    this.spent.set(payload.jti, payload.exp);
    return { ok: true, plan: payload.p };
  }

  private mac(data: string): string {
    return createHmac('sha256', this.signingKey).update(data).digest('base64url');
  }

  /** Signature and shape only; expiry is the caller's call, so it can be reported as such. */
  private verify(token: string): TokenPayload | undefined {
    const [body, signature, ...rest] = token.split('.');
    if (!body || !signature || rest.length > 0) return undefined;
    const expected = Buffer.from(this.mac(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
      return payload.typ === 'confirm' && typeof payload.exp === 'number' ? payload : undefined;
    } catch {
      return undefined;
    }
  }
}

function jsonResult(value: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Both error codes send the model back to the same place, so the way back is spelled out once. */
function confirmError(code: ConfirmErrorCode, reason: string): CallToolResult {
  return jsonResult(
    {
      error: code,
      message:
        `${reason} No write was made; repeat the first step: call poster_call_write_tool again ` +
        'with the same name and arguments and no confirm_token.',
    },
    true,
  );
}

/**
 * The two-step write. Without a token: plan, remember, issue -- nothing reaches Poster but the
 * read for "before". With one: redeem it against this exact call, re-plan, and write only if the
 * plan still matches what the user approved. `input` is the validated arguments, which `execute`
 * sends on untouched.
 */
export async function confirmWrite(options: {
  def: ErasedToolDefinition;
  input: Record<string, unknown>;
  token: string | undefined;
  caller: string;
  confirmer: WriteConfirmer;
  readTools: ReadonlyMap<string, ErasedToolDefinition>;
  client: PosterClient;
  execute: () => Promise<CallToolResult>;
}): Promise<CallToolResult> {
  const { def, input, token, caller, confirmer, readTools, client, execute } = options;
  const binding: Binding = { tool: def.name, caller, args: sha256(canonicalJson(input)) };

  if (token === undefined) {
    const plan = await planWrite(def, input, readTools, client);
    const hash = planHash(plan);
    const unchanged = confirmer.remember(binding, hash);
    const { token: confirmToken, expiresAt } = confirmer.issue(binding, hash);
    return jsonResult({
      status: 'pending_confirmation',
      unchanged,
      plan,
      confirm_token: confirmToken,
      expires_at: new Date(expiresAt).toISOString(),
      instruction: CONFIRM_INSTRUCTION,
    });
  }

  const redeemed = confirmer.redeem(token, binding);
  if (!redeemed.ok) return confirmError(redeemed.code, redeemed.reason);

  const plan = await planWrite(def, input, readTools, client);
  if (planHash(plan) !== redeemed.plan) {
    const unreadable = plan.before_error ?? plan.existing_error;
    return confirmError(
      'CONFIRM_MISMATCH',
      unreadable
        ? `The current state could not be re-read to check the plan (${unreadable}).`
        : plan.existing?.length
          ? 'A matching record now exists in Poster that the plan did not show.'
          : 'The data in Poster changed since the plan was shown.',
    );
  }

  const result = await execute();
  if (!result.isError) confirmer.forget(binding);
  return result;
}
