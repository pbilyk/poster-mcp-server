export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** An error surfaced by the Poster API itself (a JSON `{ error: { code, message } }` body). */
export class PosterApiError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'PosterApiError';
    this.code = code;
  }
}

/** The request never reached (or never returned from) the Poster API: network failure, timeout, bad gateway, etc. */
export class PosterTransportError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'PosterTransportError';
  }
}

/** Raised by write/delete tools when the operator has not opted in via env flags. */
export class ToolDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolDisabledError';
  }
}

/** A tool refused the input after looking at live state (e.g. an id that is not on the dish). */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}
