import type { Config } from './config.js';
import { PosterApiError, PosterTransportError } from './errors.js';
import { logger, redactToken } from './logger.js';
import { Semaphore } from './semaphore.js';

/**
 * Fixed, non-configurable API host. Poster's Web API is reached at joinposter.com regardless
 * of account -- the account is encoded in the access token itself. Hardcoding this (instead of
 * accepting a base-URL override from config or tool input) closes off SSRF-via-redirect: nothing
 * in this process ever turns untrusted input into an outbound request destination.
 */
const API_BASE = 'https://joinposter.com/api/';

/** Poster method names are always `namespace.verb`, e.g. "menu.getProducts". */
const METHOD_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z][a-zA-Z0-9_]*$/;

/**
 * Poster's newer endpoints are REST paths ("storage/butcheries/3", "orders") rather than
 * `namespace.verb`, and a tool builds one per call from its own validated input. That makes the
 * path the thing deciding where the request goes -- a trust boundary, not a formatting rule -- so
 * every segment is checked against an allowlist of unreserved characters rather than blocklisting
 * the known tricks. Traversal (`..`, `%2e%2e`), a leading `/`, protocol-relative `//host`, `://`,
 * a userinfo `@`, a `?` or `#`, a backslash, whitespace and a null byte each contain a character
 * no segment is allowed to hold, so all of them are rejected by construction.
 */
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

function isSafePath(path: string): boolean {
  // '' and any leading/trailing/doubled slash yield an empty segment, which the pattern rejects.
  return path.split('/').every((segment) => PATH_SEGMENT_PATTERN.test(segment));
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export type QueryValue = string | number | boolean | undefined;

export interface PosterCallOptions {
  /** Poster API method, e.g. "menu.getProducts". Always used for logging, even when `path` is set. */
  method: string;
  /**
   * REST path relative to the API base, e.g. "storage/butcheries/3", for the endpoints Poster
   * exposes that way. Replaces `method` in the URL when present; `method` stays the logical name.
   */
  path?: string;
  httpMethod: HttpMethod;
  query?: Record<string, QueryValue>;
  /** JSON body for POST/PUT requests. */
  body?: unknown;
}

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 400;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffWithJitter(attempt: number): number {
  const exp = BASE_BACKOFF_MS * 2 ** (attempt - 1);
  const jitter = Math.random() * exp * 0.25;
  return exp + jitter;
}

/** Poster error code 700 is its own rate-limit signal, distinct from HTTP 429. */
const RATE_LIMIT_CODE = 700;

export class PosterClient {
  private readonly semaphore: Semaphore;

  constructor(private readonly config: Config) {
    this.semaphore = new Semaphore(config.maxConcurrency);
  }

  async call<T>(options: PosterCallOptions): Promise<T> {
    if (!METHOD_NAME_PATTERN.test(options.method)) {
      throw new Error(`Refusing to call malformed Poster method name: ${options.method}`);
    }
    // Checked here, not only where a tool builds it: a tool that gets its path wrong must not be
    // able to steer the request anywhere, so this is the single gate every call passes through.
    if (options.path !== undefined && !isSafePath(options.path)) {
      throw new Error(`Refusing to call malformed Poster API path: ${options.path}`);
    }

    const release = await this.semaphore.acquire();
    try {
      return await this.callWithRetry<T>(options);
    } finally {
      release();
    }
  }

  private async callWithRetry<T>(options: PosterCallOptions): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.attempt<T>(options);
      } catch (error) {
        lastError = error;

        if (!this.isRetryable(error) || attempt === MAX_ATTEMPTS) {
          break;
        }

        const delay = backoffWithJitter(attempt);
        logger.info('Retrying Poster API call', {
          posterMethod: options.method,
          attempt,
          delayMs: Math.round(delay),
        });
        await sleep(delay);
      }
    }

    throw lastError;
  }

  /**
   * Only two failure modes are safe to retry, for GET *and* mutating requests alike:
   * a transport failure (the request never reached, or a response never came back from, the
   * server) and Poster's explicit rate-limit code, which means the server rejected the call
   * before processing it. Any other error -- including a successful-but-erroring response to a
   * POST/PUT/DELETE -- is never retried automatically, since we can no longer tell whether the
   * mutation already took effect server-side.
   */
  private isRetryable(error: unknown): boolean {
    if (error instanceof PosterTransportError) {
      return true;
    }
    return error instanceof PosterApiError && error.code === RATE_LIMIT_CODE;
  }

  private async attempt<T>(options: PosterCallOptions): Promise<T> {
    const url = new URL(options.path ?? options.method, API_BASE);
    // Belt and braces behind the segment allowlist: whatever URL resolution produced, it has to
    // still sit under the fixed API base or the request does not go out at all.
    if (!url.href.startsWith(API_BASE)) {
      throw new Error(`Refusing to call a URL outside ${API_BASE}: ${url.href}`);
    }
    url.searchParams.set('token', this.config.posterApiToken);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method: options.httpMethod,
        headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      const reason = controller.signal.aborted ? 'timed out' : 'network failure';
      throw new PosterTransportError(
        `Poster API request to ${options.method} ${reason} (token ${redactToken(this.config.posterApiToken)})`,
        error,
      );
    } finally {
      clearTimeout(timeout);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new PosterTransportError(
        `Poster API returned a non-JSON response (HTTP ${response.status}) for ${options.method}`,
        error,
      );
    }

    const error = extractError(payload);
    if (error) {
      throw new PosterApiError(error.code, error.message);
    }

    if (!response.ok) {
      throw new PosterTransportError(
        `Poster API returned HTTP ${response.status} for ${options.method}`,
      );
    }

    if (isResponsePayload(payload)) {
      return payload.response as T;
    }

    // A handful of endpoints return the payload directly without a `response` wrapper.
    return payload as T;
  }
}

/**
 * Poster's error payload isn't consistently shaped. Documented errors nest as
 * `{ error: { code, message } }`, but some system-level failures (observed in practice: an
 * archived account returning HTTP 200 with `{ error: 19, message: "Database is archived" }`)
 * put the numeric code directly on `error` with `message` as a sibling. Both are treated as
 * errors so a malformed/edge-case payload is never mistaken for real data.
 */
function extractError(payload: unknown): { code: number; message: string } | null {
  if (typeof payload !== 'object' || payload === null || !('error' in payload)) {
    return null;
  }
  const { error } = payload as { error: unknown };

  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    const { code, message } = error as { code: unknown; message: unknown };
    if (typeof code === 'number' && typeof message === 'string') {
      return { code, message };
    }
  }

  if (typeof error === 'number' && 'message' in payload) {
    const { message } = payload as { message: unknown };
    if (typeof message === 'string') {
      return { code: error, message };
    }
  }

  return null;
}

function isResponsePayload(payload: unknown): payload is { response: unknown } {
  return typeof payload === 'object' && payload !== null && 'response' in payload;
}
