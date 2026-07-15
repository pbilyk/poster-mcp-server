/** Escapes text for safe interpolation into HTML. Every value below is client/registrant-controlled. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PAGE_STYLE = `
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 28rem; margin: 4rem auto; padding: 0 1.5rem; color: #1a1a1a; }
  h1 { font-size: 1.25rem; }
  .error { color: #b00020; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 0.6rem; margin: 0.75rem 0; font-size: 1rem; }
  button { padding: 0.6rem 1.25rem; font-size: 1rem; cursor: pointer; }
`;

/**
 * The page a browser lands on when an MCP client (e.g. Cowork) opens the /authorize URL. Dynamic
 * client registration itself is intentionally unauthenticated (that's normal for OAuth DCR --
 * it just establishes a client identity, not a grant of access), so this page is the one place
 * that actually gates whether a token gets issued: only someone who knows the connector secret
 * can complete this form. The real OAuth parameters (client_id, redirect_uri, code_challenge,
 * etc.) are never round-tripped through this page -- they're looked up server-side by `ticket`
 * so a browser can't tamper with them.
 */
export function renderAuthorizePage(options: {
  ticket: string;
  clientName?: string;
  error?: string;
}): string {
  const clientLabel = options.clientName ? escapeHtml(options.clientName) : 'An application';
  const errorHtml = options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize connector</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<h1>Authorize access</h1>
<p>${clientLabel} wants to access your Poster POS data through this connector.</p>
${errorHtml}
<form method="POST" action="/authorize/approve">
<input type="hidden" name="ticket" value="${escapeHtml(options.ticket)}">
<label for="secret">Connector secret</label>
<input type="password" id="secret" name="secret" autofocus autocomplete="off">
<button type="submit">Authorize</button>
</form>
</body>
</html>`;
}
