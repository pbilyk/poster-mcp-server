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

| Variable                    | Default | Description                                                                |
| --------------------------- | ------- | -------------------------------------------------------------------------- |
| `POSTER_API_TOKEN`          | —       | **Required.** Your Poster access token, `<account_number>:<hash>`.         |
| `POSTER_ALLOW_WRITE`        | `false` | Enable tools that create/update records (customers, supplies, ...).        |
| `POSTER_ALLOW_DELETE`       | `false` | Enable tools that delete/write off records. Requires `POSTER_ALLOW_WRITE`. |
| `POSTER_AUDIT_LOG`          | `false` | Log every tool call (name, redacted args, duration, outcome) to stderr.    |
| `POSTER_REQUEST_TIMEOUT_MS` | `15000` | Per-request timeout, in milliseconds (1000–60000).                         |
| `POSTER_MAX_CONCURRENCY`    | `4`     | Max concurrent requests to the Poster API (1–16).                          |

The server speaks MCP over stdio and logs diagnostics to stderr (stdout is reserved for the
protocol).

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

## Tools

Every tool is prefixed `poster_` and named after the Poster method it wraps. `write` and
`delete` tools are only registered — they don't just error, they don't exist as far as the MCP
client can see — when the corresponding env flag(s) are set.

| Tool                                       | Kind   | Poster method                     | Description                                                                                                                |
| ------------------------------------------ | ------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `poster_menu_get_categories`               | read   | `menu.getCategories`              | Lists all product categories in the Poster menu, including nesting and fiscal status.                                      |
| `poster_menu_get_products`                 | read   | `menu.getProducts`                | Lists products and dishes from the Poster menu, with prices, categories, and modifications. Optionally filter by category. |
| `poster_clients_get_clients`               | read   | `clients.getClients`              | Lists customers (loyalty program members), with pagination, filtering, and sorting.                                        |
| `poster_clients_get_client`                | read   | `clients.getClient`               | Retrieves the full profile of a single customer by ID.                                                                     |
| `poster_clients_get_groups`                | read   | `clients.getGroups`               | Lists customer (loyalty) groups.                                                                                           |
| `poster_clients_create_client`             | write  | `clients.createClient`            | Creates a new customer/loyalty member.                                                                                     |
| `poster_clients_update_client`             | write  | `clients.updateClient`            | Updates an existing customer.                                                                                              |
| `poster_clients_change_client_bonus`       | write  | `clients.changeClientBonus`       | Adds or subtracts loyalty points from a customer balance.                                                                  |
| `poster_clients_remove_client`             | delete | `clients.removeClient`            | Permanently removes a customer.                                                                                            |
| `poster_transactions_get_transactions`     | read   | `transactions.getTransactions`    | Lists closed orders (with line items) in a date range, paginated.                                                          |
| `poster_dash_get_transactions_products`    | read   | `dash.getTransactionsProducts`    | Retrieves the product line items for one or more order (transaction) IDs.                                                  |
| `poster_finance_get_accounts`              | read   | `finance.getAccounts`             | Lists cash/bank/card accounts and their balances.                                                                          |
| `poster_finance_get_categories`            | read   | `finance.getCategories`           | Lists financial transaction categories (income/expense buckets).                                                           |
| `poster_finance_get_transactions`          | read   | `finance.getTransactions`         | Lists financial ledger transactions, filterable by account, category, type, and date range.                                |
| `poster_finance_get_transaction`           | read   | `finance.getTransaction`          | Retrieves a single financial ledger transaction by ID.                                                                     |
| `poster_storage_get_leftovers`             | read   | `storage.getStorageLeftovers`     | Retrieves current stock levels for ingredients, products, and semi-finished goods.                                         |
| `poster_storage_get_inventory_ingredients` | read   | `storage.getInventoryIngredients` | Retrieves an ingredient inventory check by storage ID or inventory check ID.                                               |
| `poster_storage_create_supply`             | write  | `storage.createSupply`            | Records a supply delivery (adds stock) from a supplier.                                                                    |
| `poster_storage_create_write_off`          | delete | `storage.createWriteOff`          | Writes off stock as waste/loss. Irreversible in Poster.                                                                    |
| `poster_access_get_spots`                  | read   | `access.getSpots`                 | Lists all locations/spots on the account and their attached storages.                                                      |
| `poster_access_get_employees`              | read   | `access.getEmployees`             | Lists employees on the account with their role and access permissions.                                                     |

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
