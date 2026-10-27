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
    toolSearch: false,
    transport: 'stdio',
    httpAuthToken: undefined,
    publicUrl: undefined,
    port: 8080,
    writeConfirm: false,
    confirmTtlMin: 60,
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

  it('builds a REST path under /api/ when `path` is given, overriding the method name', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ response: { data: [] } }));
    const client = new PosterClient(baseConfig());

    await client.call({
      method: 'storage.getButcheries',
      path: 'storage/butcheries',
      httpMethod: 'GET',
      query: { perPage: 50 },
    });

    const [calledUrl] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(calledUrl.toString()).toBe(
      'https://joinposter.com/api/storage/butcheries?token=861052%3A02391570ff9af128e93c5a771055ba88&perPage=50',
    );
  });

  it('accepts a per-call id segment and the PUT/DELETE verbs those endpoints use', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ response: true }));
    const client = new PosterClient(baseConfig());

    await client.call({
      method: 'storage.deleteButchery',
      path: 'storage/butcheries/3',
      httpMethod: 'DELETE',
    });

    const [calledUrl, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(calledUrl.pathname).toBe('/api/storage/butcheries/3');
    expect(init.method).toBe('DELETE');
  });

  // The path is what decides where the request goes, so it is a trust boundary, not a formatting
  // rule: every one of these would redirect the call off Poster's API (or off /api/) if the
  // segment allowlist let it through. None may reach the network.
  it.each([
    ['empty path', ''],
    ['bare traversal', '..'],
    ['single dot', '.'],
    ['relative traversal', '../admin'],
    ['traversal mid-path', 'storage/../../admin'],
    ['traversal in the id segment', 'storage/butcheries/../../../admin'],
    ['absolute path', '/etc/passwd'],
    ['leading slash on a real path', '/storage/butcheries'],
    ['protocol-relative host', '//evil.com/api'],
    ['protocol-relative with credentials', '//user:pass@evil.com/'],
    ['absolute https URL', 'https://evil.com/api'],
    ['absolute http URL', 'http://evil.com'],
    ['scheme-only prefix', 'javascript://evil.com'],
    ['bare authority with a port', 'evil.com:443/x'],
    ['userinfo authority', 'user@evil.com/x'],
    ['encoded traversal, lowercase', '%2e%2e/%2e%2e/admin'],
    ['encoded traversal, uppercase', '%2E%2E/admin'],
    ['encoded slash', 'storage%2F..%2Fadmin'],
    ['backslash traversal', 'storage\\..\\admin'],
    ['bare backslash', 'storage\\butcheries'],
    ['null byte', 'storage/butcheries\u0000/1'],
    ['empty interior segment', 'storage//butcheries'],
    ['trailing slash', 'storage/butcheries/'],
    ['query injection', 'storage/butcheries?token=leak'],
    ['fragment injection', 'storage/butcheries#/../admin'],
    ['whitespace segment', 'storage/ butcheries'],
    ['newline injection', 'storage/butcheries\n/1'],
  ])(
    'refuses a path that escapes the API base (%s) without making a network request',
    async (_label, path) => {
      const client = new PosterClient(baseConfig());

      await expect(
        client.call({ method: 'storage.getButcheries', path, httpMethod: 'GET' }),
      ).rejects.toThrow(/malformed/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('still validates the method name when a path is supplied', async () => {
    const client = new PosterClient(baseConfig());

    await expect(
      client.call({ method: 'not a method!', path: 'storage/butcheries', httpMethod: 'GET' }),
    ).rejects.toThrow(/malformed/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps every accepted path resolving under https://joinposter.com/api/', async () => {
    const client = new PosterClient(baseConfig());

    for (const path of ['orders', 'feedbacks/stats', 'storage/butcheries/9007199254740991']) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ response: {} }));
      await client.call({ method: 'transactions.createOrder', path, httpMethod: 'GET' });
    }

    for (const [calledUrl] of fetchMock.mock.calls as [URL, RequestInit][]) {
      expect(calledUrl.toString().startsWith('https://joinposter.com/api/')).toBe(true);
    }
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
