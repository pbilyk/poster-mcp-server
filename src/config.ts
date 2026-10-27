import { z } from 'zod';
import { ConfigError } from './errors.js';

// Poster access tokens look like "<account_number>:<hash>", e.g.
// "861052:02391570ff9af128e93c5a771055ba88". Validated eagerly so a malformed token fails
// fast at startup instead of leaking into confusing runtime errors later.
const TOKEN_PATTERN = /^[0-9]{1,15}:[A-Za-z0-9]{8,128}$/;

const boolFromEnv = z.preprocess((val) => {
  if (typeof val !== 'string') return false;
  return ['true', '1', 'yes'].includes(val.trim().toLowerCase());
}, z.boolean());

// Same shape as `boolFromEnv`, for the one flag that is on unless you say otherwise: an unset
// env var has to mean true here, which the opt-in preprocessor above cannot express.
const boolFromEnvDefaultTrue = z.preprocess((val) => {
  if (typeof val !== 'string') return true;
  return !['false', '0', 'no'].includes(val.trim().toLowerCase());
}, z.boolean());

// A gateway secret guarding a network-reachable server needs real entropy -- unlike the Poster
// token (whose shape we don't control), we pick this length ourselves, so we hold it to a
// meaningfully hard-to-guess minimum.
const MIN_HTTP_AUTH_TOKEN_LENGTH = 32;

const baseEnvSchema = z.object({
  POSTER_API_TOKEN: z
    .string({ required_error: 'POSTER_API_TOKEN is required' })
    .min(1, 'POSTER_API_TOKEN is required')
    .regex(
      TOKEN_PATTERN,
      'POSTER_API_TOKEN must look like "<account_number>:<hash>" (see .env.example)',
    ),
  POSTER_ALLOW_WRITE: boolFromEnv,
  POSTER_ALLOW_DELETE: boolFromEnv,
  POSTER_AUDIT_LOG: boolFromEnv,
  POSTER_TOOL_SEARCH: boolFromEnvDefaultTrue,
  POSTER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
  POSTER_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  MCP_HTTP_AUTH_TOKEN: z.string().optional(),
  MCP_PUBLIC_URL: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  AI_GATEWAY_API_KEY: z.string().optional(),
  POSTER_JEV_MODEL: z.string().min(1).default('typesafe-ai/jev'),
  WRITE_CONFIRM: boolFromEnv,
  CONFIRM_TTL_MIN: z.coerce.number().int().min(1).max(1440).default(60),
});

const envSchema = baseEnvSchema.superRefine((env, ctx) => {
  // The confirmation step lives on poster_call_write_tool; in flat mode every write tool is its
  // own MCP tool and would go straight to Poster, so the flag would promise a gate that isn't there.
  if (env.WRITE_CONFIRM && !env.POSTER_TOOL_SEARCH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['WRITE_CONFIRM'],
      message:
        'WRITE_CONFIRM=true requires POSTER_TOOL_SEARCH=true (the default): the confirmation step runs in poster_call_write_tool, which flat mode does not register.',
    });
  }

  if (env.MCP_TRANSPORT !== 'http') {
    return;
  }
  if (!env.MCP_HTTP_AUTH_TOKEN || env.MCP_HTTP_AUTH_TOKEN.length < MIN_HTTP_AUTH_TOKEN_LENGTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['MCP_HTTP_AUTH_TOKEN'],
      message: `MCP_HTTP_AUTH_TOKEN is required and must be at least ${MIN_HTTP_AUTH_TOKEN_LENGTH} characters when MCP_TRANSPORT=http (e.g. \`openssl rand -hex 32\`)`,
    });
  }

  if (!env.MCP_PUBLIC_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['MCP_PUBLIC_URL'],
      message:
        'MCP_PUBLIC_URL is required when MCP_TRANSPORT=http: the public HTTPS URL this server is reachable at, e.g. https://your-service.onrender.com (falls back to RENDER_EXTERNAL_URL if set).',
    });
    return;
  }

  let publicUrl: URL;
  try {
    publicUrl = new URL(env.MCP_PUBLIC_URL);
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['MCP_PUBLIC_URL'],
      message: 'MCP_PUBLIC_URL must be a valid absolute URL.',
    });
    return;
  }

  const isLoopback = publicUrl.hostname === 'localhost' || publicUrl.hostname === '127.0.0.1';
  if (publicUrl.protocol !== 'https:' && !isLoopback) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['MCP_PUBLIC_URL'],
      message: 'MCP_PUBLIC_URL must use https (localhost is exempted, for local testing only).',
    });
  }
  if (publicUrl.search || publicUrl.hash) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['MCP_PUBLIC_URL'],
      message: 'MCP_PUBLIC_URL must not include a query string or fragment.',
    });
  }
});

export interface Config {
  posterApiToken: string;
  allowWrite: boolean;
  allowDelete: boolean;
  auditLog: boolean;
  /**
   * When true (the default), the client sees two meta-tools -- `poster_search_tools` and
   * `poster_call_tool` -- instead of the whole ~190-tool catalog, which otherwise costs every
   * client a large chunk of its context window. Set POSTER_TOOL_SEARCH=false for a client that
   * would rather have each tool's own schema up front.
   */
  toolSearch: boolean;
  requestTimeoutMs: number;
  maxConcurrency: number;
  transport: 'stdio' | 'http';
  /** Only set (and only meaningful) when transport is 'http'. */
  httpAuthToken: string | undefined;
  /** Only set (and only meaningful) when transport is 'http'. Used as the OAuth issuer/resource URL. */
  publicUrl: string | undefined;
  port: number;
  /**
   * Set when AI_GATEWAY_API_KEY is: `poster_search_tools` then ranks with TypeSafe's Jev through
   * AI Gateway, keeping the keyword ranker as its fallback (see toolSearch.ts).
   */
  jev?: { apiKey: string; model: string };
  /**
   * When true, `poster_call_write_tool` only plans a write on its first call (a before -> after
   * diff plus a confirm_token) and performs it when the call is repeated with that token -- see
   * writeConfirm.ts.
   */
  writeConfirm: boolean;
  /** How long a confirm_token stays valid, in minutes. */
  confirmTtlMin: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Render sets RENDER_EXTERNAL_URL automatically for web services; fall back to it so a Render
  // deployment doesn't need to duplicate its own public URL into a second env var by hand.
  const effectiveEnv = {
    ...env,
    MCP_PUBLIC_URL: env.MCP_PUBLIC_URL ?? env.RENDER_EXTERNAL_URL,
  };

  const parsed = envSchema.safeParse(effectiveEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  - ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new ConfigError(`Invalid configuration:\n${issues.join('\n')}`);
  }

  const env_ = parsed.data;
  return {
    posterApiToken: env_.POSTER_API_TOKEN,
    allowWrite: env_.POSTER_ALLOW_WRITE,
    allowDelete: env_.POSTER_ALLOW_DELETE,
    auditLog: env_.POSTER_AUDIT_LOG,
    toolSearch: env_.POSTER_TOOL_SEARCH,
    requestTimeoutMs: env_.POSTER_REQUEST_TIMEOUT_MS,
    maxConcurrency: env_.POSTER_MAX_CONCURRENCY,
    transport: env_.MCP_TRANSPORT,
    httpAuthToken: env_.MCP_HTTP_AUTH_TOKEN,
    publicUrl: env_.MCP_PUBLIC_URL,
    port: env_.PORT,
    // An empty value (as copied from .env.example) means off, not a key.
    jev: env_.AI_GATEWAY_API_KEY
      ? { apiKey: env_.AI_GATEWAY_API_KEY, model: env_.POSTER_JEV_MODEL }
      : undefined,
    writeConfirm: env_.WRITE_CONFIRM,
    confirmTtlMin: env_.CONFIRM_TTL_MIN,
  };
}
