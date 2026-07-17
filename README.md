# poster-mcp-server

A secure [Model Context Protocol](https://modelcontextprotocol.io) server for the
[Poster POS](https://joinposter.com) API. It lets MCP clients (Claude Desktop, Claude Code,
and other MCP-compatible assistants) read menu, order, customer, finance, and inventory data
from a Poster account, and optionally make changes, entirely through a locally-run process you
control.

## Why this exists

Poster's REST API is broad and covers real money, real inventory, and real customer data. This
server is built with that in mind: **read-only by default**, explicit opt-in for anything that
writes or deletes, a fixed API host, bounded retries, and no secret ever leaves your machine
except as a query parameter to `joinposter.com` itself. See [SECURITY.md](./SECURITY.md) for the
full threat model.

## Requirements

- Node.js >= 18.17
- A Poster API token: **Settings → Integrations → Personal access token** in your Poster back
  office, or the `access_token` issued to your own OAuth application (see
  [Poster's auth docs](https://dev.joinposter.com/en/docs/v3/start/authApi)). It looks like
  `861052:02391570ff9af128e93c5a771055ba88`.

## Install & run

```bash
npx poster-mcp-server
```

or install it globally / as a project dependency and run the built binary — see
[package.json](./package.json) for the `poster-mcp-server` bin entry.

Configuration is via environment variables (copy [.env.example](./.env.example) as a starting
point):

| Variable                    | Default | Description                                                                                                                                      |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POSTER_API_TOKEN`          | —       | **Required.** Your Poster access token, `<account_number>:<hash>`.                                                                               |
| `POSTER_ALLOW_WRITE`        | `false` | Enable tools that create/update records (customers, supplies, ...).                                                                              |
| `POSTER_ALLOW_DELETE`       | `false` | Enable tools that delete/write off records. Requires `POSTER_ALLOW_WRITE`.                                                                       |
| `POSTER_AUDIT_LOG`          | `false` | Log every tool call (name, redacted args, duration, outcome) to stderr.                                                                          |
| `POSTER_REQUEST_TIMEOUT_MS` | `15000` | Per-request timeout, in milliseconds (1000–60000).                                                                                               |
| `POSTER_MAX_CONCURRENCY`    | `4`     | Max concurrent requests to the Poster API (1–16).                                                                                                |
| `MCP_TRANSPORT`             | `stdio` | `stdio` (local) or `http` (remote, see [Remote deployment](#remote-deployment)).                                                                 |
| `MCP_HTTP_AUTH_TOKEN`       | —       | **Required if `MCP_TRANSPORT=http`.** Gateway secret, `openssl rand -hex 32`.                                                                    |
| `MCP_PUBLIC_URL`            | —       | **Required if `MCP_TRANSPORT=http`.** Public HTTPS URL, e.g. `https://your-service.onrender.com` (falls back to Render's `RENDER_EXTERNAL_URL`). |
| `PORT`                      | `8080`  | Listen port when `MCP_TRANSPORT=http`. Render sets this automatically.                                                                           |

By default (`MCP_TRANSPORT=stdio`) the server speaks MCP over stdio and logs diagnostics to
stderr (stdout is reserved for the protocol) — this is the mode a locally-spawned client like
Claude Code or Claude Desktop uses.

### Claude Desktop / Claude Code

Add to your MCP config (`claude_desktop_config.json`, or a project's `.mcp.json`):

```json
{
  "mcpServers": {
    "poster": {
      "command": "npx",
      "args": ["-y", "poster-mcp-server"],
      "env": {
        "POSTER_API_TOKEN": "861052:02391570ff9af128e93c5a771055ba88"
      }
    }
  }
}
```

Keep `POSTER_ALLOW_WRITE` / `POSTER_ALLOW_DELETE` unset (or `false`) unless you deliberately want
the assistant to be able to create customers, record supplies, adjust bonus points, or write off
stock.

## Remote deployment

Running with `command`/`args` (as above) spawns the server as a local child process — fine for
one machine, but it means every device you use needs its own copy and its own copy of your
Poster token. `MCP_TRANSPORT=http` runs the same server as a long-lived process reachable over
HTTP instead, using MCP's [Streamable HTTP](https://modelcontextprotocol.io/docs/concepts/transports)
transport, so one deployment can serve every client you use.

An HTTP-reachable server has no other way to tell who's calling, so this mode requires
`MCP_HTTP_AUTH_TOKEN` — a gateway secret, unrelated to your Poster token, checked as
`Authorization: Bearer <token>` on every request before it ever reaches MCP or Poster. Requests
missing it, or presenting the wrong one, get a `401` and go no further. Generate one with:

```bash
openssl rand -hex 32
```

It's stateless (no session storage between requests), so a restart or redeploy never strands a
client mid-conversation, and it's safe to run as a single always-on instance without sticky
sessions.

### Deploying to Render

This repo includes a [render.yaml](./render.yaml) blueprint. In the Render dashboard: **New →
Blueprint**, point it at this repo, and Render will provision a Web Service from it. You'll be
prompted to enter `POSTER_API_TOKEN` and `MCP_HTTP_AUTH_TOKEN` — they're marked `sync: false` in
the blueprint specifically so they're entered directly in Render's dashboard and never stored in
the repo. Everything else (`MCP_TRANSPORT=http`, read-only defaults, health check path) is
already configured.

Once deployed, your MCP endpoint is `https://<your-service>.onrender.com/mcp` (and
`https://<your-service>.onrender.com/healthz` for an unauthenticated liveness check).

### Connecting Claude Code to a remote deployment

Claude Code's `.mcp.json` supports remote HTTP servers with custom headers, which is exactly
what the bearer-token gateway expects:

```json
{
  "mcpServers": {
    "poster": {
      "type": "http",
      "url": "https://<your-service>.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <your MCP_HTTP_AUTH_TOKEN>"
      }
    }
  }
}
```

### Connecting via OAuth (Cowork, and other connector UIs)

Some MCP clients — Cowork's connector installer among them — require a remote server to support
OAuth discovery before they'll use it at all, rather than accepting a static header. This server
runs a minimal, single-operator OAuth 2.1 authorization server for exactly that case (see
[SECURITY.md](./SECURITY.md#oauth-authorization-server) for how it works and why it's safe with
only one real secret behind it). From the client's side it's the standard flow: point it at
`https://<your-service>.onrender.com/mcp`, let it register and open `/authorize` in a browser,
and paste in your `MCP_HTTP_AUTH_TOKEN` when prompted — that's the one and only "login step,"
there's no separate account or password. Once approved, the client holds its own issued token
and won't ask again until it expires.

## Tools

Every tool is prefixed `poster_` and named after the Poster method it wraps. `write` and
`delete` tools are only registered — they don't just error, they don't exist as far as the MCP
client can see — when the corresponding env flag(s) are set.

| Tool                                       | Kind   | Poster method                                | Description                                                                                                                |
| ------------------------------------------ | ------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `poster_menu_get_categories`               | read   | `menu.getCategories`                         | Lists all product categories in the Poster menu, including nesting and fiscal status.                                      |
| `poster_menu_get_products`                 | read   | `menu.getProducts`                           | Lists products and dishes from the Poster menu, with prices, categories, and modifications. Optionally filter by category. |
| `poster_menu_get_product`                  | read   | `menu.getProduct`                            | Retrieves a single product/dish, including its tech-card ingredient list (brutto/netto/cost) and overall cost.             |
| `poster_menu_update_dish_ingredients`      | write  | `menu.updateDish`                            | Sets a dish's tech-card ingredient list (brutto/netto weights). Replaces the full list, not a single-ingredient patch.     |
| `poster_clients_get_clients`               | read   | `clients.getClients`                         | Lists customers (loyalty program members), with pagination, filtering, and sorting.                                        |
| `poster_clients_get_client`                | read   | `clients.getClient`                          | Retrieves the full profile of a single customer by ID.                                                                     |
| `poster_clients_get_groups`                | read   | `clients.getGroups`                          | Lists customer (loyalty) groups.                                                                                           |
| `poster_clients_create_client`             | write  | `clients.createClient`                       | Creates a new customer/loyalty member.                                                                                     |
| `poster_clients_update_client`             | write  | `clients.updateClient`                       | Updates an existing customer.                                                                                              |
| `poster_clients_change_client_bonus`       | write  | `clients.changeClientBonus`                  | Adds or subtracts loyalty points from a customer balance.                                                                  |
| `poster_clients_remove_client`             | delete | `clients.removeClient`                       | Permanently removes a customer.                                                                                            |
| `poster_transactions_get_transactions`     | read   | `transactions.getTransactions`               | Lists closed orders (with line items) in a date range, paginated.                                                          |
| `poster_dash_get_transactions_products`    | read   | `dash.getTransactionsProducts`               | Retrieves the product line items for one or more order (transaction) IDs.                                                  |
| `poster_dash_get_products_sales`           | read   | `dash.getProductsSales`                      | Retrieves per-product sales totals (count, revenue, profit) over a date range, in one call.                                |
| `poster_dash_get_employee_sales`           | read   | `dash.getWaitersSales`                       | Retrieves per-employee sales totals (revenue, profit, orders, average check) over a date range.                            |
| `poster_transactions_create_transaction`   | write  | `transactions.createTransaction`             | Opens a new order/check at a table.                                                                                        |
| `poster_transactions_add_product`          | write  | `transactions.addTransactionProduct`         | Adds a product or dish to an open order.                                                                                   |
| `poster_transactions_change_product_count` | write  | `transactions.changeTransactionProductCount` | Updates the quantity of a product on an open order.                                                                        |
| `poster_transactions_remove_product`       | delete | `transactions.removeTransactionProduct`      | Removes a product or dish from an open order.                                                                              |
| `poster_transactions_close_transaction`    | delete | `transactions.closeTransaction`              | Closes and pays out an order (optionally prints a fiscal receipt). Cannot be undone through this API.                      |
| `poster_transactions_remove_transaction`   | delete | `transactions.removeTransaction`             | Permanently deletes an order.                                                                                              |
| `poster_finance_get_accounts`              | read   | `finance.getAccounts`                        | Lists cash/bank/card accounts and their balances.                                                                          |
| `poster_finance_get_categories`            | read   | `finance.getCategories`                      | Lists financial transaction categories (income/expense buckets).                                                           |
| `poster_finance_get_transactions`          | read   | `finance.getTransactions`                    | Lists financial ledger transactions, filterable by account, category, type, and date range.                                |
| `poster_finance_get_transaction`           | read   | `finance.getTransaction`                     | Retrieves a single financial ledger transaction by ID.                                                                     |
| `poster_storage_get_leftovers`             | read   | `storage.getStorageLeftovers`                | Retrieves current stock levels for ingredients, products, and semi-finished goods.                                         |
| `poster_storage_get_inventory_ingredients` | read   | `storage.getInventoryIngredients`            | Retrieves an ingredient inventory check by storage ID or inventory check ID.                                               |
| `poster_storage_get_supplies`              | read   | `storage.getSupplies`                        | Lists stock supply deliveries in a date range, filterable by storage/account, with a derived debt_sum/payment status.      |
| `poster_storage_get_suppliers`             | read   | `storage.getSuppliers`                       | Lists suppliers on the account (name, phone, address, comment).                                                            |
| `poster_storage_get_write_offs`            | read   | `storage.getIngredientWriteOff`              | Lists ingredient/stock write-off (waste) records in a date range, including transfers.                                     |
| `poster_storage_create_supply`             | write  | `storage.createSupply`                       | Records a supply delivery (adds stock) from a supplier.                                                                    |
| `poster_storage_create_write_off`          | delete | `storage.createWriteOff`                     | Writes off stock as waste/loss. Irreversible in Poster.                                                                    |
| `poster_access_get_spots`                  | read   | `access.getSpots`                            | Lists all locations/spots on the account and their attached storages.                                                      |
| `poster_access_get_employees`              | read   | `access.getEmployees`                        | Lists employees on the account with their role and access permissions.                                                     |

Adding a new endpoint is a matter of adding one `defineTool({...})` entry in `src/tools/`; see
that directory for the pattern (Zod input schema, Poster method/verb, request-building function).

## Development

```bash
npm install
npm run dev        # run src/index.ts directly with tsx
npm run build       # compile to dist/
npm test            # vitest
npm run lint         # eslint
npm run format       # prettier --check
npm run typecheck    # tsc --noEmit
```

Contributions are welcome — please open an issue for anything beyond a small fix before
sending a PR that adds new tools or changes the security defaults.

## Security

See [SECURITY.md](./SECURITY.md) for the threat model, default posture, and how to report a
vulnerability.

## License

[MIT](./LICENSE)
