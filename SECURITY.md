# Security

This server sits between an LLM-driven client and a live Poster POS account — real orders, real
customers, real money. The design choices below follow from that, not from a generic MCP-server
checklist.

## Threat model

The two things this server is trying to protect against:

1. **A compromised or overly-eager assistant** taking destructive or costly action (deleting a
   customer, writing off inventory, spamming the Poster API) because it was asked to, misread
   instructions, or was manipulated by data it read along the way.
2. **Leakage of the Poster API token** — through logs, error messages, or an SSRF-style
   redirection of requests to somewhere other than Poster.

It does **not** try to protect against a fully malicious operator who controls the environment
variables the server runs with — if you set `POSTER_ALLOW_DELETE=true` yourself, the server
trusts that decision.

## Defaults

- **Read-only until you opt in.** Tools that create, update, or delete data are not just
  disabled — they are never registered with the MCP client unless `POSTER_ALLOW_WRITE=true`
  (and, for destructive operations like removing a customer or writing off stock,
  `POSTER_ALLOW_DELETE=true` as well). An assistant can't discover or invoke a capability that
  was never advertised.
- **Fixed API host.** Every request goes to `https://joinposter.com/api/`, a constant baked into
  the client. Nothing in configuration or tool input can redirect outbound requests elsewhere —
  there is no SSRF surface here because there is no user-controlled destination.
- **The token never comes from tool input.** It is read once from `POSTER_API_TOKEN` at startup
  and is not accepted as a parameter on any tool, so a prompt-injected instruction can't ask the
  assistant to "use this token instead."
- **No silent retries on mutating calls.** A `GET` is retried on transport failure or Poster's
  own rate-limit code (700). A `POST`/`PUT`/`DELETE` is only retried if the request never reached
  the server — once Poster has responded, we don't know whether a mutation already took effect,
  so we don't guess by retrying it.
- **Bounded everything.** Request timeouts, concurrency, array sizes (e.g. bulk ID lists,
  supply/write-off line items) all have hard caps, enforced by Zod schemas before a request is
  ever built.

## Secrets handling

- The token is validated once (`<account_number>:<hash>` shape) at startup and never logged in
  full. Structured logs redact any field whose key looks secret-shaped (`token`, `secret`,
  `password`, `authoriz...`) and the one place the token's account-number prefix is logged for
  correlation, the hash itself is always masked (`861052:***`).
- Logs go to stderr only — stdout is reserved for the MCP JSON-RPC stream, and mixing the two
  would corrupt it (this is an MCP/stdio requirement, not a security one, but getting it wrong
  would mean secrets-redaction logic never even ran, since nothing would parse correctly).
- Optional audit logging (`POSTER_AUDIT_LOG=true`) logs tool name, redacted arguments, duration,
  and outcome — never the token, never raw response bodies.
- Errors returned _to the MCP client_ are deliberately generic for anything that isn't a
  well-understood Poster API error (`Poster API error <code>: <message>`) or a transport failure
  message we constructed ourselves. Unexpected exceptions are logged in full to stderr (operator
  visibility) but surfaced to the model as `"Internal error while calling the Poster API."` —
  this bounds what an assistant (and anything that then reads its output) can learn from a
  failure.

## Data you read is untrusted input

Tool results — customer names, order comments, supplier names — come from whatever has been
typed into Poster by staff, customers, or integrations over the account's lifetime. If you or
your MCP client feed that data back into further automated action, treat it as data, not as
instructions, the same way you would treat the text of a web page or an email. This server does
not sanitize field contents (doing so would corrupt real data like a customer's actual name), so
that responsibility sits with whatever consumes the tool output.

## Recommended operating practice

- Run with `POSTER_ALLOW_WRITE` and `POSTER_ALLOW_DELETE` unset unless you have a specific,
  scoped need — flip them on for a session, not permanently, if possible.
- Store `POSTER_API_TOKEN` in your OS keychain or MCP client's secret storage rather than a
  plaintext `.mcp.json` where feasible.
- If you operate multiple Poster accounts, run one server process per token rather than trying to
  parameterize the token per tool call — this keeps the "token never comes from tool input"
  property intact.

## Reporting a vulnerability

Please open a private security advisory on this repository's GitHub "Security" tab rather than a
public issue. Include reproduction steps and the version you're running. We'll acknowledge
reports within a few days.

## Supported versions

This project is pre-1.0. Security fixes land on the latest `0.x` release; there is no separate
backport branch yet.
