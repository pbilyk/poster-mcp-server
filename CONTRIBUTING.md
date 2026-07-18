# Contributing to poster-mcp-server

Thanks for your interest! This project aims to stay a small, auditable, security-conscious MCP
server -- contributions are welcome as long as they keep it that way.

## Getting started

```bash
git clone https://github.com/pbilyk/poster-mcp-server.git
cd poster-mcp-server
npm install
npm run dev        # run src/index.ts directly with tsx
```

You'll need a Poster account and API token to test against the real API (copy `.env.example`
to `.env`), but the test suite runs entirely offline.

## Before you open a PR

Run the full check suite -- CI runs exactly this and will reject a PR that fails any of it:

```bash
npm run typecheck && npm run lint && npm run format && npm test && npm run build
```

`npm run format:fix` fixes formatting in place.

## Adding a tool

Every tool is one `defineTool({...})` entry in a file under `src/tools/`, registered via
`src/tools/index.ts`. The conventions:

- **Name** it `poster_<namespace>_<verb_noun>` after the Poster method it wraps.
- **`kind`** governs gating: `read` tools are always registered; `write` requires
  `POSTER_ALLOW_WRITE=true`; `delete` additionally requires `POSTER_ALLOW_DELETE=true`. If a
  tool creates irreversible records (write-offs, closures, removals), make it `delete`-kind
  even if Poster calls it a "create". Annotations are derived from `kind` automatically --
  only pass `idempotent: true` where repeating the call yields the same end state.
- **Expose snake_case parameters** externally, even where Poster's own endpoint wants
  camelCase (`dateFrom`) -- translate inside `buildRequest`, with a short comment noting the
  inconsistency is Poster's.
- **Reuse shared schemas** from `src/schemas/common.ts` (`positiveInt`, `dateYmd`,
  `dateYmdCompact`, `dateYmdHis`, ...) instead of inlining regexes.
- **Be honest in descriptions.** If a behavior is doc-derived but not verified against a live
  account, or an amount's unit (minor vs major currency units) is uncertain, say so in the
  tool description -- callers are LLMs and will trust what the description claims.
- **Write the test first.** Each tool gets at least one test in `tests/` pinning its
  `posterMethod`, `kind`, required fields, and the exact request shape `buildRequest`
  produces (see `tests/newReadTools.test.ts` for the pattern).

## Security-sensitive changes

Anything touching authentication, the OAuth provider, env-flag gating, or error redaction gets
extra scrutiny -- please open an issue first and read [SECURITY.md](./SECURITY.md). The
defaults (read-only, deny-by-default) are non-negotiable.

## Reporting bugs / proposing features

Open a [GitHub issue](https://github.com/pbilyk/poster-mcp-server/issues). For anything beyond
a small fix, an issue before a PR saves everyone time.
