import { describe, expect, it } from 'vitest';
import { redactSecrets, redactToken } from '../src/logger.js';

describe('redactToken', () => {
  it('keeps the account-number prefix but masks the hash', () => {
    expect(redactToken('861052:02391570ff9af128e93c5a771055ba88')).toBe('861052:***');
  });

  it('fully masks a value with no account-number separator', () => {
    expect(redactToken('not-shaped-like-a-token')).toBe('***');
  });
});

describe('redactSecrets', () => {
  it('redacts keys that look like secrets, anywhere in a nested structure', () => {
    const input = {
      tool: 'poster_clients_create_client',
      posterApiToken: '861052:02391570ff9af128e93c5a771055ba88',
      nested: { access_token: 'abc', application_secret: 'xyz', ok: 'fine' },
      list: [{ password: 'hunter2' }, { name: 'safe' }],
    };

    const result = redactSecrets(input) as Record<string, unknown>;

    expect(result['posterApiToken']).toBe('[redacted]');
    expect((result['nested'] as Record<string, unknown>)['access_token']).toBe('[redacted]');
    expect((result['nested'] as Record<string, unknown>)['application_secret']).toBe('[redacted]');
    expect((result['nested'] as Record<string, unknown>)['ok']).toBe('fine');
    expect(((result['list'] as unknown[])[0] as Record<string, unknown>)['password']).toBe(
      '[redacted]',
    );
    expect(((result['list'] as unknown[])[1] as Record<string, unknown>)['name']).toBe('safe');
    expect(result['tool']).toBe('poster_clients_create_client');
  });

  it('redacts employee credential fields (pass, pos_pass) without over-matching unrelated words', () => {
    const input = { pass: 'hunter2', pos_pass: '1234', compass: 'north', login: 'marketer1' };

    const result = redactSecrets(input) as Record<string, unknown>;

    expect(result['pass']).toBe('[redacted]');
    expect(result['pos_pass']).toBe('[redacted]');
    expect(result['compass']).toBe('north');
    expect(result['login']).toBe('marketer1');
  });

  it('leaves primitives untouched', () => {
    expect(redactSecrets('hello')).toBe('hello');
    expect(redactSecrets(42)).toBe(42);
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets(undefined)).toBe(undefined);
  });
});
