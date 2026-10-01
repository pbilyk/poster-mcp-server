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
3. **In `MCP_TRANSPORT=http` mode, an unauthenticated internet caller** reaching a server that
   otherwise assumes its caller is a trusted, locally-spawned MCP client.
4. **In `MCP_TRANSPORT=http` mode, the OAuth surface itself becoming a bypass** of the gateway
   secret -- since dynamic client registration is, by design, open to anyone, the authorization
   step has to be the one place that still requires the real secret (see
   [OAuth authorization server](#oauth-authorization-server)).

It does **not** try to protect against a fully malicious operator who controls the environment
variables the server runs with — if you set `POSTER_ALLOW_DELETE=true` yourself, the server
trusts that decision.

## Defaults

- **Read-only until you opt in.** Tools that create, update, or delete data are not just
  disabled — they are never registered with the MCP client unless `POSTER_ALLOW_WRITE=true`
  (and, for destructive operations like removing a customer, writing off stock, or closing/
  deleting an order, `POSTER_ALLOW_DELETE=true` as well). An assistant can't discover or invoke
  a capability that was never advertised.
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

## Remote (HTTP) mode

`MCP_TRANSPORT=http` runs the server as a long-lived process reachable over the network (see
[README.md](./README.md#remote-deployment)) instead of a locally-spawned stdio child process. The
trust assumption changes accordingly: a stdio server's caller is whatever locally spawned it; an
HTTP server's caller is, by default, anyone who can reach the port.

- **A gateway secret is mandatory, not optional.** `loadConfig()` refuses to start in HTTP mode
  without `MCP_HTTP_AUTH_TOKEN` set to at least 32 characters — there is no "run it open" escape
  hatch. Every request to `/mcp` is checked against it (`Authorization: Bearer <token>`) with a
  constant-time comparison, before the request reaches MCP or Poster at all.
- **This token is not your Poster token**, and is generated by you (`openssl rand -hex 32`), not
  issued by Poster — treat a leak of it the same as a leak of a password: rotate it immediately
  by setting a new `MCP_HTTP_AUTH_TOKEN` and redeploying.
- **`/healthz` is intentionally unauthenticated.** It returns a static `{"status":"ok"}` with no
  account data, so hosting platforms (Render) can liveness-check the service without a secret.
  Everything else, including `/mcp`, requires the token.
- **Stateless by design** (`sessionIdGenerator: undefined`) — no session state is kept in memory
  between requests, so a redeploy or restart can't leak one client's in-flight session to
  another, and there's nothing to invalidate on shutdown.
- **`/mcp` itself sets no CORS headers.** It's designed for direct client-to-server calls (e.g.
  Claude Code's `.mcp.json` with a `url` + `headers`), not for a browser page to call directly, so
  browsers block cross-origin reads of its responses by default. The OAuth endpoints
  (`/register`, `/token`, `/revoke`) do allow cross-origin requests -- that's normal for OAuth
  flows, which are commonly driven from a browser or a client-side app, and none of them can
  themselves read or write Poster data.

## OAuth authorization server

Some MCP clients (Cowork's connector installer, for one) require a remote server to support
OAuth discovery and dynamic client registration before they'll use it, rather than accepting a
static bearer header. `MCP_TRANSPORT=http` mode runs a small, purpose-built OAuth 2.1
authorization server (`src/oauth/provider.ts`) to satisfy that requirement, without asking you to
run a separate identity provider or hand-manage per-client secrets.

**The design in one sentence:** dynamic client registration is intentionally left open (that's
normal for OAuth DCR -- it just creates a client identity, not a grant of access), and the one
real gate is the `/authorize` step, which only issues a usable authorization code to someone who
supplies `MCP_HTTP_AUTH_TOKEN` -- the same secret that already gates the static bearer path.
Concretely:

- **`POST /register` (RFC 7591) is unauthenticated by design.** Anyone can register a client
  identity; this alone grants no access to Poster data. This mirrors how public OAuth
  authorization servers work in general -- DCR establishes "an app exists," not "this app may act
  on your behalf."
- **`GET /authorize` can't be tampered with from the browser.** The client_id, redirect_uri,
  PKCE code_challenge, state, etc. travel in a single signed ticket (see "Stateless signed
  state" below); the rendered HTML form only carries that ticket plus a password field. Editing
  the ticket breaks its signature, so the form can't be used to change the request. The ticket is
  signed, not encrypted: its contents (all of which the browser already sent in the `/authorize`
  URL) are readable, just not changeable.
- **`POST /authorize/approve` is the actual security boundary.** It compares the submitted secret
  against `MCP_HTTP_AUTH_TOKEN` with a constant-time comparison; only a match turns the pending
  ticket into a real, redirect-carrying authorization code. Wrong secrets get a re-rendered form
  (not a generic error), and the ticket survives a wrong attempt so you can retry -- but a missing
  or expired ticket is a hard failure, not a silent retry, since a ticket is meant to be single-use
  once approved.
- **Authorization codes are short-lived** (5 minutes) and single-use within a process; across
  a restart, PKCE (only the client holding the `code_verifier` can exchange a code) plus the 5
  minute TTL cover the gap. **Access tokens live 1 hour; refresh tokens live 90 days.** Refreshing
  issues a new pair, but the old refresh token keeps working until it expires (see trade-offs
  below).
- **The static bearer path and OAuth-issued tokens are verified by the same code path**
  (`verifyAccessToken`), so there's exactly one place that decides what counts as a valid token,
  not two independent implementations that could quietly drift apart.
- **Stateless signed state, so restarts/redeploys don't log anyone out.** Client ids, pending
  authorization tickets, authorization codes, access tokens and refresh tokens are all
  self-contained tokens: `base64url(JSON payload) + "." + base64url(HMAC-SHA256)`. The signing
  key is derived from `MCP_HTTP_AUTH_TOKEN` with HKDF-SHA256 and a fixed context label (the raw
  secret is never used as the key), and signatures are compared in constant time. Every payload
  carries a type (`client` / `ticket` / `code` / `access` / `refresh`) that is checked on use, so
  one kind can't stand in for another (e.g. a refresh token or client_id as a bearer token), and
  an expiry in milliseconds. Codes and tokens are bound to the client_id, scopes and resource
  they were issued for; refresh and code exchange reject a different client. A client_id is a
  signed copy of the registered metadata the SDK needs (redirect_uris, grant/response types, auth
  method, name, scope) and effectively never expires (100-year `exp`). A confidential client's
  secret is not stored in its (public) client_id: it is re-derived as an HMAC of the client_id.
  The only in-memory state left is a small set of already-used ticket/code ids, pruned by expiry.
- **Accepted trade-offs of going stateless:** refresh tokens are not single-use (a leaked one
  works until its 90-day expiry rather than until the legitimate client next refreshes), and
  there is no per-token revocation -- `/revoke` still answers 200, but is a no-op. **To log
  everyone out** (every OAuth client, every issued token, every registered client_id), rotate
  `MCP_HTTP_AUTH_TOKEN` and redeploy; every client then re-registers and re-authorizes with the
  new secret. Do this if you suspect any token leaked.
- PKCE verification itself (matching `code_verifier` against the stored `code_challenge`) is
  performed by the MCP SDK's own token handler before our code ever runs, using the well-reviewed
  `pkce-challenge` package -- we didn't reimplement that comparison ourselves.

## Recommended operating practice

- Run with `POSTER_ALLOW_WRITE` and `POSTER_ALLOW_DELETE` unset unless you have a specific,
  scoped need — flip them on for a session, not permanently, if possible. This applies doubly to
  a remote (`MCP_TRANSPORT=http`) deployment, where the blast radius of a leaked gateway token is
  larger than a locally-spawned process only your machine can invoke.
- Store `POSTER_API_TOKEN` in your OS keychain or MCP client's secret storage rather than a
  plaintext `.mcp.json` where feasible.
- If you operate multiple Poster accounts, run one server process per token rather than trying to
  parameterize the token per tool call — this keeps the "token never comes from tool input"
  property intact.
- For remote deployments, set `POSTER_API_TOKEN` and `MCP_HTTP_AUTH_TOKEN` as platform-managed
  secrets (e.g. Render's dashboard, marked `sync: false` in `render.yaml`) — never commit them,
  and never pass them as URL query parameters or in client-side code.
- **The order/check tools (`poster_transactions_*`) carry the highest real-world stakes of any
  tool in this server.** `close_transaction` finalizes payment and can print a fiscal receipt —
  Poster gives no API-level "undo" for a fiscalized check. `remove_transaction` permanently
  deletes an order. Both are `delete`-kind (need `POSTER_ALLOW_DELETE`, not just
  `POSTER_ALLOW_WRITE`) specifically so enabling "can create orders" doesn't silently also enable
  "can close out payments and delete them" — those are two different decisions. If your use case
  is only building/adjusting orders (not closing or deleting them), keep `POSTER_ALLOW_DELETE`
  off and leave those two tools unregistered.
- **`poster_menu_update_dish_ingredients` edits a dish's recipe, not a single order** — a mistake
  here silently skews food cost and margin for every future sale of that dish until someone
  notices, not just one transaction. It replaces Poster's whole stored ingredient list for the
  dish with exactly what's given, and Poster does not document whether the underlying
  `menu.updateDish` call merges or fully overwrites server-side, so treat it as full-replace and
  verify on a low-stakes dish before relying on it in production.

## Reporting a vulnerability

Please open a private security advisory on this repository's GitHub "Security" tab rather than a
public issue. Include reproduction steps and the version you're running. We'll acknowledge
reports within a few days.

## Supported versions

This project is pre-1.0. Security fixes land on the latest `0.x` release; there is no separate
backport branch yet.
