/**
 * All logging goes to stderr. The MCP stdio transport uses stdout exclusively for the
 * JSON-RPC stream -- writing anything else there would corrupt it.
 */

// `pass`/`pin` are matched as whole word-ish segments (not preceded/followed by a letter) so
// `pos_pass` and `pin` are caught while `compass`, `bypass`, and `passed` are not.
const SECRET_KEY_PATTERN = /token|secret|password|authoriz|(?<![a-z])(pass|pin)(?![a-z])/i;

/** Masks a Poster access token, keeping only the account-number prefix for correlation. */
export function redactToken(token: string): string {
  const separatorIndex = token.indexOf(':');
  if (separatorIndex === -1) {
    return '***';
  }
  return `${token.slice(0, separatorIndex)}:***`;
}

/** Deep-clones a value, replacing any key that looks secret-shaped with a redaction marker. */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = SECRET_KEY_PATTERN.test(key) ? '[redacted]' : redactSecrets(val);
    }
    return result;
  }
  return value;
}

interface LogFields {
  [key: string]: unknown;
}

function write(level: 'info' | 'error' | 'audit', message: string, fields?: LogFields): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    message,
    ...(fields ? (redactSecrets(fields) as LogFields) : {}),
  };
  console.error(JSON.stringify(entry));
}

export const logger = {
  info: (message: string, fields?: LogFields): void => write('info', message, fields),
  error: (message: string, fields?: LogFields): void => write('error', message, fields),
  audit: (message: string, fields?: LogFields): void => write('audit', message, fields),
};
