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

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export type QueryValue = string | number | boolean | undefined;

export interface PosterCallOptions {
  /** Poster API method, e.g. "menu.getProducts". */
  method: string;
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
    const url = new URL(options.method, API_BASE);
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

    if (isErrorPayload(payload)) {
      throw new PosterApiError(payload.error.code, payload.error.message);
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

function isErrorPayload(payload: unknown): payload is { error: { code: number; message: string } } {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'error' in payload &&
    typeof (payload as { error?: unknown }).error === 'object' &&
    (payload as { error: object }).error !== null
  );
}

function isResponsePayload(payload: unknown): payload is { response: unknown } {
  return typeof payload === 'object' && payload !== null && 'response' in payload;
}
