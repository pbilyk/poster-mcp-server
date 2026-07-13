import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';

const VALID_TOKEN = '861052:02391570ff9af128e93c5a771055ba88';

describe('loadConfig', () => {
  it('loads sane defaults from a minimal env', () => {
    const config = loadConfig({ POSTER_API_TOKEN: VALID_TOKEN });
    expect(config.posterApiToken).toBe(VALID_TOKEN);
    expect(config.allowWrite).toBe(false);
    expect(config.allowDelete).toBe(false);
    expect(config.auditLog).toBe(false);
    expect(config.requestTimeoutMs).toBe(15_000);
    expect(config.maxConcurrency).toBe(4);
  });

  it('throws ConfigError when the token is missing', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it('throws ConfigError when the token has the wrong shape', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: 'not-a-token' })).toThrow(ConfigError);
    expect(() => loadConfig({ POSTER_API_TOKEN: '861052' })).toThrow(ConfigError);
    expect(() => loadConfig({ POSTER_API_TOKEN: ':nohash' })).toThrow(ConfigError);
  });

  it('never echoes the token value in a ConfigError message', () => {
    try {
      loadConfig({ POSTER_API_TOKEN: 'super-secret-value' });
      expect.fail('expected loadConfig to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain('super-secret-value');
    }
  });

  it('parses boolean flags from common truthy/falsy string spellings', () => {
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_ALLOW_WRITE: 'true' }).allowWrite,
    ).toBe(true);
    expect(loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_ALLOW_WRITE: '1' }).allowWrite).toBe(
      true,
    );
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_ALLOW_WRITE: 'false' }).allowWrite,
    ).toBe(false);
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_ALLOW_WRITE: 'nonsense' }).allowWrite,
    ).toBe(false);
  });

  it('rejects a request timeout outside the allowed bounds', () => {
    expect(() =>
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_REQUEST_TIMEOUT_MS: '500' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_REQUEST_TIMEOUT_MS: '999999' }),
    ).toThrow(ConfigError);
  });

  it('rejects a concurrency setting outside the allowed bounds', () => {
    expect(() =>
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_MAX_CONCURRENCY: '0' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_MAX_CONCURRENCY: '100' }),
    ).toThrow(ConfigError);
  });

  it('defaults to stdio transport with no HTTP auth token required', () => {
    const config = loadConfig({ POSTER_API_TOKEN: VALID_TOKEN });
    expect(config.transport).toBe('stdio');
    expect(config.httpAuthToken).toBeUndefined();
    expect(config.port).toBe(8080);
  });

  it('refuses to start in http mode without a sufficiently long MCP_HTTP_AUTH_TOKEN', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, MCP_TRANSPORT: 'http' })).toThrow(
      ConfigError,
    );
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_AUTH_TOKEN: 'too-short',
      }),
    ).toThrow(ConfigError);
  });

  it('accepts http mode with a valid gateway token and custom port', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      PORT: '3000',
    });
    expect(config.transport).toBe('http');
    expect(config.httpAuthToken).toBe('a'.repeat(32));
    expect(config.port).toBe(3000);
  });

  it('rejects an unknown MCP_TRANSPORT value', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, MCP_TRANSPORT: 'websocket' })).toThrow(
      ConfigError,
    );
  });

  it('rejects a port outside the valid range', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, PORT: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, PORT: '70000' })).toThrow(ConfigError);
  });
});
