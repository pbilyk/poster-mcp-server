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
  POSTER_ROUTER: boolFromEnv,
  AI_GATEWAY_API_KEY: z.string().optional(),
  ROUTER_JEV_MODEL: z.string().min(1).default('typesafe-ai/jev'),
  ROUTER_ARGS_MODEL: z.string().min(1).default('anthropic/claude-haiku-4.5'),
  ROUTER_CONFIDENCE_HIGH: z.coerce.number().min(0).max(1).default(0.8),
  ROUTER_CONFIDENCE_LOW: z.coerce.number().min(0).max(1).default(0.5),
  ROUTER_MAX_RESPONSE_CHARS: z.coerce.number().int().min(200).max(20_000).default(1500),
  POSTER_ROUTER_WRITE_TOOLS: z
    .string()
    .default('')
    .transform((val) =>
      val
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ROUTER_CONFIRM_SECRET: z.string().optional(),
});

const envSchema = baseEnvSchema.superRefine((env, ctx) => {
  if (env.POSTER_ROUTER) {
    if (!env.AI_GATEWAY_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AI_GATEWAY_API_KEY'],
        message: 'AI_GATEWAY_API_KEY is required when POSTER_ROUTER=true',
      });
    }
    if (env.ROUTER_CONFIDENCE_LOW > env.ROUTER_CONFIDENCE_HIGH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ROUTER_CONFIDENCE_LOW'],
        message: 'ROUTER_CONFIDENCE_LOW must not exceed ROUTER_CONFIDENCE_HIGH',
      });
    }
    const doEnabled = env.POSTER_ALLOW_WRITE && env.POSTER_ROUTER_WRITE_TOOLS.length > 0;
    if (
      doEnabled &&
      (!env.ROUTER_CONFIRM_SECRET || env.ROUTER_CONFIRM_SECRET.length < MIN_HTTP_AUTH_TOKEN_LENGTH)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ROUTER_CONFIRM_SECRET'],
        message: `ROUTER_CONFIRM_SECRET is required and must be at least ${MIN_HTTP_AUTH_TOKEN_LENGTH} characters when POSTER_ROUTER_WRITE_TOOLS is set with POSTER_ALLOW_WRITE=true (e.g. \`openssl rand -hex 32\`)`,
      });
    }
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
   * Set only when POSTER_ROUTER=true: the client then sees one `poster_ask` tool that routes a
   * natural-language question to a read tool itself (see src/router/router.ts). Wins over
   * `toolSearch`.
   */
  router: RouterConfig | undefined;
}

export interface RouterConfig {
  /** One AI Gateway key covers both Jev and the args/answer model. */
  aiGatewayApiKey: string;
  /** AI Gateway model id for Jev routing. */
  jevModel: string;
  /** AI Gateway model id for the args and answer steps. */
  argsModel: string;
  /** Jev confidence at or above which its top tool is taken as is. */
  confidenceHigh: number;
  /** Below this, `poster_ask` asks a clarifying question instead of calling Poster. */
  confidenceLow: number;
  maxResponseChars: number;
  /**
   * Write tools `poster_do` may route to (POSTER_ROUTER_WRITE_TOOLS). `poster_do` is registered
   * only when this is non-empty and writes are allowed; names are checked against the catalog
   * at startup (see registerRouter).
   */
  writeTools: string[];
  /** HMAC key for `poster_do` confirm tokens; set whenever `poster_do` is registered. */
  confirmSecret: string | undefined;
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
    router: env_.POSTER_ROUTER
      ? {
          aiGatewayApiKey: env_.AI_GATEWAY_API_KEY!,
          jevModel: env_.ROUTER_JEV_MODEL,
          argsModel: env_.ROUTER_ARGS_MODEL,
          confidenceHigh: env_.ROUTER_CONFIDENCE_HIGH,
          confidenceLow: env_.ROUTER_CONFIDENCE_LOW,
          maxResponseChars: env_.ROUTER_MAX_RESPONSE_CHARS,
          writeTools: env_.POSTER_ROUTER_WRITE_TOOLS,
          confirmSecret: env_.ROUTER_CONFIRM_SECRET,
        }
      : undefined,
  };
}
