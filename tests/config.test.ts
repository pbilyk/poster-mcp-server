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

  // POSTER_TOOL_SEARCH is the one flag that defaults on, so it needs the opposite parsing to
  // the POSTER_ALLOW_* flags: only an explicit falsy spelling turns it off.
  it('defaults POSTER_TOOL_SEARCH on and only an explicit falsy spelling turns it off', () => {
    expect(loadConfig({ POSTER_API_TOKEN: VALID_TOKEN }).toolSearch).toBe(true);
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_TOOL_SEARCH: 'true' }).toolSearch,
    ).toBe(true);
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_TOOL_SEARCH: 'nonsense' }).toolSearch,
    ).toBe(true);
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_TOOL_SEARCH: 'false' }).toolSearch,
    ).toBe(false);
    expect(loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_TOOL_SEARCH: '0' }).toolSearch).toBe(
      false,
    );
    expect(
      loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_TOOL_SEARCH: ' NO ' }).toolSearch,
    ).toBe(false);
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

  it('accepts http mode with a valid gateway token, public URL, and custom port', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      MCP_PUBLIC_URL: 'https://poster-mcp-server.onrender.com',
      PORT: '3000',
    });
    expect(config.transport).toBe('http');
    expect(config.httpAuthToken).toBe('a'.repeat(32));
    expect(config.publicUrl).toBe('https://poster-mcp-server.onrender.com');
    expect(config.port).toBe(3000);
  });

  it('refuses to start in http mode without MCP_PUBLIC_URL', () => {
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      }),
    ).toThrow(ConfigError);
  });

  it('falls back to RENDER_EXTERNAL_URL when MCP_PUBLIC_URL is unset', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      RENDER_EXTERNAL_URL: 'https://poster-mcp-server.onrender.com',
    });
    expect(config.publicUrl).toBe('https://poster-mcp-server.onrender.com');
  });

  it('prefers an explicit MCP_PUBLIC_URL over RENDER_EXTERNAL_URL', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      MCP_PUBLIC_URL: 'https://explicit.example.com',
      RENDER_EXTERNAL_URL: 'https://from-render.onrender.com',
    });
    expect(config.publicUrl).toBe('https://explicit.example.com');
  });

  it('rejects a non-HTTPS MCP_PUBLIC_URL that is not localhost', () => {
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
        MCP_PUBLIC_URL: 'http://example.com',
      }),
    ).toThrow(ConfigError);
  });

  it('allows a plain http MCP_PUBLIC_URL on localhost for local testing', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
      MCP_PUBLIC_URL: 'http://localhost:8080',
    });
    expect(config.publicUrl).toBe('http://localhost:8080');
  });

  it('rejects an MCP_PUBLIC_URL with a query string or fragment', () => {
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
        MCP_PUBLIC_URL: 'https://example.com/?x=1',
      }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_AUTH_TOKEN: 'a'.repeat(32),
        MCP_PUBLIC_URL: 'https://example.com/#frag',
      }),
    ).toThrow(ConfigError);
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
  it('leaves router mode off by default and needs no router keys', () => {
    expect(loadConfig({ POSTER_API_TOKEN: VALID_TOKEN }).router).toBeUndefined();
  });

  it('refuses POSTER_ROUTER=true without AI_GATEWAY_API_KEY', () => {
    expect(() => loadConfig({ POSTER_API_TOKEN: VALID_TOKEN, POSTER_ROUTER: 'true' })).toThrow(
      /AI_GATEWAY_API_KEY/,
    );
  });

  it('loads router defaults once the gateway key is set', () => {
    const config = loadConfig({
      POSTER_API_TOKEN: VALID_TOKEN,
      POSTER_ROUTER: 'true',
      AI_GATEWAY_API_KEY: 'gw-key',
    });
    expect(config.router).toEqual({
      aiGatewayApiKey: 'gw-key',
      jevModel: 'typesafe-ai/jev',
      argsModel: 'anthropic/claude-haiku-4.5',
      confidenceHigh: 0.8,
      confidenceLow: 0.5,
      maxResponseChars: 1500,
      writeTools: [],
      confirmSecret: undefined,
    });
  });

  it('requires a 32+ char ROUTER_CONFIRM_SECRET only once poster_do would register', () => {
    const env = {
      POSTER_API_TOKEN: VALID_TOKEN,
      POSTER_ROUTER: 'true',
      AI_GATEWAY_API_KEY: 'gw-key',
      POSTER_ROUTER_WRITE_TOOLS: ' poster_menu_update_dish , poster_storage_create_supply ',
    };
    expect(loadConfig(env).router?.writeTools).toHaveLength(2);
    expect(() => loadConfig({ ...env, POSTER_ALLOW_WRITE: 'true' })).toThrow(
      /ROUTER_CONFIRM_SECRET/,
    );
    expect(() =>
      loadConfig({ ...env, POSTER_ALLOW_WRITE: 'true', ROUTER_CONFIRM_SECRET: 'short' }),
    ).toThrow(/ROUTER_CONFIRM_SECRET/);
    expect(
      loadConfig({ ...env, POSTER_ALLOW_WRITE: 'true', ROUTER_CONFIRM_SECRET: 'x'.repeat(32) })
        .router?.writeTools,
    ).toEqual(['poster_menu_update_dish', 'poster_storage_create_supply']);
  });

  it('rejects a low confidence threshold above the high one', () => {
    expect(() =>
      loadConfig({
        POSTER_API_TOKEN: VALID_TOKEN,
        POSTER_ROUTER: 'true',
        AI_GATEWAY_API_KEY: 'gw-key',
        ROUTER_CONFIDENCE_LOW: '0.9',
      }),
    ).toThrow(ConfigError);
  });
});
