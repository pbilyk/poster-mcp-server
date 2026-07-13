import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { PosterApiError, PosterTransportError } from '../src/errors.js';
import { PosterClient } from '../src/posterClient.js';

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
    allowWrite: false,
    allowDelete: false,
    auditLog: false,
    requestTimeoutMs: 500,
    maxConcurrency: 4,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

describe('PosterClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls the fixed joinposter.com host and includes the token as a query param', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ response: [{ id: 1 }] }));
    const client = new PosterClient(baseConfig());

    await client.call({ method: 'menu.getProducts', httpMethod: 'GET', query: { category_id: 5 } });

    const [calledUrl] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(calledUrl.toString()).toBe(
      'https://joinposter.com/api/menu.getProducts?token=861052%3A02391570ff9af128e93c5a771055ba88&category_id=5',
    );
  });

  it('returns the unwrapped `response` field on success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ response: { count: 2 } }));
    const client = new PosterClient(baseConfig());

    const result = await client.call<{ count: number }>({
      method: 'menu.getCategories',
      httpMethod: 'GET',
    });

    expect(result).toEqual({ count: 2 });
  });

  it('throws PosterApiError for a Poster-level error payload, without retrying', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 11, message: 'Bad access token' } }),
    );
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'menu.getProducts', httpMethod: 'GET' }),
    ).rejects.toMatchObject({ code: 11, message: 'Bad access token' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws PosterApiError for Poster's alternate flat error shape ({ error: <code>, message })", async () => {
    // Observed in practice: an archived account returns HTTP 200 with this shape instead of
    // the documented `{ error: { code, message } }` nesting.
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 19, message: 'Database is archived' }));
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'menu.getCategories', httpMethod: 'GET' }),
    ).rejects.toMatchObject({ code: 19, message: 'Database is archived' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('is an instance of PosterApiError', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 32, message: 'not found' } }));
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'menu.getProducts', httpMethod: 'GET' }),
    ).rejects.toBeInstanceOf(PosterApiError);
  });

  it('retries a rate-limited GET and succeeds once the limit clears', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { code: 700, message: 'Rate restriction' } }))
      .mockResolvedValueOnce(jsonResponse({ response: [1, 2, 3] }));
    const client = new PosterClient(baseConfig());

    const result = await client.call({ method: 'menu.getProducts', httpMethod: 'GET' });

    expect(result).toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('retries a network failure and eventually throws PosterTransportError', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'menu.getProducts', httpMethod: 'GET' }),
    ).rejects.toBeInstanceOf(PosterTransportError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 10_000);

  it('does not retry a mutating call that received a definite (non-rate-limit) error response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 34, message: 'missing field' } }),
    );
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'clients.createClient', httpMethod: 'POST', body: {} }),
    ).rejects.toMatchObject({ code: 34 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends a JSON body with Content-Type for mutating calls', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ response: 7 }));
    const client = new PosterClient(baseConfig());

    await client.call({
      method: 'clients.createClient',
      httpMethod: 'POST',
      body: { client_name: 'Ada' },
    });

    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ client_name: 'Ada' }));
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('refuses to call a malformed Poster method name without making a network request', async () => {
    const client = new PosterClient(baseConfig());

    await expect(client.call({ method: 'not a method!', httpMethod: 'GET' })).rejects.toThrow(
      /malformed/i,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caps concurrent in-flight requests at maxConcurrency', async () => {
    let inFlight = 0;
    let maxObserved = 0;
    fetchMock.mockImplementation(async () => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return jsonResponse({ response: 'ok' });
    });
    const client = new PosterClient(baseConfig({ maxConcurrency: 2 }));

    await Promise.all(
      Array.from({ length: 6 }, () =>
        client.call({ method: 'menu.getProducts', httpMethod: 'GET' }),
      ),
    );

    expect(maxObserved).toBeLessThanOrEqual(2);
  });
});
