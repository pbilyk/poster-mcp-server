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
  POSTER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
  POSTER_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  MCP_HTTP_AUTH_TOKEN: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
});

const envSchema = baseEnvSchema.superRefine((env, ctx) => {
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
});

export interface Config {
  posterApiToken: string;
  allowWrite: boolean;
  allowDelete: boolean;
  auditLog: boolean;
  requestTimeoutMs: number;
  maxConcurrency: number;
  transport: 'stdio' | 'http';
  /** Only set (and only meaningful) when transport is 'http'. */
  httpAuthToken: string | undefined;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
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
    requestTimeoutMs: env_.POSTER_REQUEST_TIMEOUT_MS,
    maxConcurrency: env_.POSTER_MAX_CONCURRENCY,
    transport: env_.MCP_TRANSPORT,
    httpAuthToken: env_.MCP_HTTP_AUTH_TOKEN,
    port: env_.PORT,
  };
}
