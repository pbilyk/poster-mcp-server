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

/** What a confirm_token is bound to. `args` is already a digest; the token carries no values. */
interface Binding {
  tool: string;
  caller: string;
  args: string;
}

/**
 * The model reads a token once and writes it back once, so its length is paid for twice per
 * write. Hence a dot-separated string rather than signed JSON, and short digests: 96 bits is far
 * past guessing a second set of arguments with the same digest, and the HMAC, cut to 128 bits as
 * is standard for HMAC-SHA256, is what actually makes the fields unforgeable.
 */
const DIGEST_CHARS = 16;
const MAC_CHARS = 22;

const sha256 = (text: string) => createHash('sha256').update(text).digest('base64url');
const digest = (text: string) => sha256(text).slice(0, DIGEST_CHARS);

/** expiry . nonce . tool . caller . arguments . plan -- the part the MAC signs. */
interface TokenFields {
  exp: number;
  jti: string;
  tool: string;
  caller: string;
  args: string;
  /** Digest of the plan the user was shown, re-checked against Poster before the write. */
  plan: string;
}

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
  return digest(canonicalJson({ ...plan, current: undefined }));
}

/**
 * Issues and redeems confirm_tokens. Tokens are self-contained and HMAC-signed, like the OAuth
 * provider's, so one issued before a restart or redeploy still verifies after it -- the user may
 * take an hour to reply. Two pieces of state are in memory only:
 *
 * - the spent set, making a token single-use within one process. Across a restart, the plan
 *   re-check in `confirmWrite` covers any write whose target is read back or whose duplicate is
 *   looked for (once applied, its plan no longer matches); a create with neither, replayed after
 *   a restart within its TTL, is not caught.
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
    const key = digest(canonicalJson(binding));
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
    this.plans.delete(digest(canonicalJson(binding)));
  }

  issue(binding: Binding, plan: string): { token: string; expiresAt: number } {
    const exp = this.now() + this.ttlMs;
    const signed = [
      exp.toString(36),
      randomBytes(9).toString('base64url'),
      digest(binding.tool),
      digest(binding.caller),
      binding.args,
      plan,
    ].join('.');
    return { token: `${signed}.${this.mac(signed)}`, expiresAt: exp };
  }

  /**
   * Checks a token against the call it came back with and spends it. Spent before the write runs
   * (and before the plan is re-read), so two concurrent confirmations of one token can't both win.
   * Returns the plan digest the token was issued for.
   */
  redeem(
    token: string,
    binding: Binding,
  ): { ok: true; plan: string } | { ok: false; code: ConfirmErrorCode; reason: string } {
    const fields = this.verify(token);
    if (!fields) {
      return { ok: false, code: 'CONFIRM_MISMATCH', reason: 'confirm_token is not a valid token.' };
    }

    const now = this.now();
    if (fields.exp < now) {
      return {
        ok: false,
        code: 'CONFIRM_EXPIRED',
        reason: `confirm_token expired (tokens are valid for ${Math.round(this.ttlMs / 60_000)} min).`,
      };
    }
    if (this.spent.has(fields.jti)) {
      return { ok: false, code: 'CONFIRM_MISMATCH', reason: 'confirm_token was already used.' };
    }
    if (fields.tool !== digest(binding.tool)) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: `confirm_token was issued for a different tool than ${binding.tool}.`,
      };
    }
    if (fields.caller !== digest(binding.caller)) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: 'confirm_token was issued to a different caller.',
      };
    }
    if (fields.args !== binding.args) {
      return {
        ok: false,
        code: 'CONFIRM_MISMATCH',
        reason: 'The arguments differ from the ones the plan was made for.',
      };
    }

    for (const [jti, exp] of this.spent) {
      if (exp < now) this.spent.delete(jti);
    }
    this.spent.set(fields.jti, fields.exp);
    return { ok: true, plan: fields.plan };
  }

  private mac(data: string): string {
    return createHmac('sha256', this.signingKey)
      .update(data)
      .digest('base64url')
      .slice(0, MAC_CHARS);
  }

  /** Signature and shape only; expiry is the caller's call, so it can be reported as such. */
  private verify(token: string): TokenFields | undefined {
    const parts = token.split('.');
    if (parts.length !== 7) return undefined;
    const signature = parts.pop()!;
    const expected = Buffer.from(this.mac(parts.join('.')));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    const [exp, jti, tool, caller, args, plan] = parts as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const expiry = parseInt(exp, 36);
    return Number.isFinite(expiry) ? { exp: expiry, jti, tool, caller, args, plan } : undefined;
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
  const binding: Binding = { tool: def.name, caller, args: digest(canonicalJson(input)) };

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
