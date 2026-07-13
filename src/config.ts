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

const envSchema = z.object({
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
});

export interface Config {
  posterApiToken: string;
  allowWrite: boolean;
  allowDelete: boolean;
  auditLog: boolean;
  requestTimeoutMs: number;
  maxConcurrency: number;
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
  };
}
