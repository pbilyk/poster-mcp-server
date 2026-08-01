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

103 tools covering the Poster Web API: menu & tech cards, orders, customers & loyalty,
finance, inventory, locations/tables, and account settings. Every tool is prefixed `poster_`
and named after the Poster method it wraps. `write` and
`delete` tools are only registered — they don't just error, they don't exist as far as the MCP
client can see — when the corresponding env flag(s) are set.

| Tool                                       | Kind   | Poster method                                | Description                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `poster_menu_get_categories`               | read   | `menu.getCategories`                         | Lists all product categories in the Poster menu, including nesting and fiscal status.                                                                                                                                                                                                                                        |
| `poster_menu_get_products`                 | read   | `menu.getProducts`                           | Lists products and dishes from the Poster menu, with prices, categories, and modifications.                                                                                                                                                                                                                                  |
| `poster_menu_get_product`                  | read   | `menu.getProduct`                            | Retrieves the full properties of a single product or dish by ID, including its tech-card ingredient list (brutto/netto/cost per ingredient) and overall cost/cost_netto.                                                                                                                                                     |
| `poster_menu_create_category`              | write  | `menu.createCategory`                        | Creates a product category.                                                                                                                                                                                                                                                                                                  |
| `poster_menu_update_category`              | write  | `menu.updateCategory`                        | Updates a product category (name, parent, color, hidden status, tax).                                                                                                                                                                                                                                                        |
| `poster_menu_remove_category`              | delete | `menu.removeCategory`                        | Permanently removes a product category.                                                                                                                                                                                                                                                                                      |
| `poster_menu_create_product`               | write  | `menu.createProduct`                         | Creates a simple product -- a bought-and-resold item without a tech card (for dishes with recipes, use poster_menu_create_dish).                                                                                                                                                                                             |
| `poster_menu_remove_product`               | delete | `menu.removeProduct`                         | Permanently removes a product from the menu.                                                                                                                                                                                                                                                                                 |
| `poster_menu_create_dish`                  | write  | `menu.createDish`                            | Creates a dish -- a menu item manufactured from a tech card of ingredients (for simple resold items, use poster_menu_create_product).                                                                                                                                                                                        |
| `poster_menu_remove_dish`                  | delete | `menu.removeDish`                            | Permanently removes a dish (tech-card item) from the menu.                                                                                                                                                                                                                                                                   |
| `poster_menu_create_ingredient`            | write  | `menu.createIngredient`                      | Creates an ingredient in the master list, for use on tech cards.                                                                                                                                                                                                                                                             |
| `poster_menu_get_ingredients`              | read   | `menu.getIngredients`                        | Lists every ingredient on the account (id, name, category, unit, current stock, prep-loss rates).                                                                                                                                                                                                                            |
| `poster_menu_get_ingredient`               | read   | `menu.getIngredient`                         | Retrieves one ingredient by ID: name, category, unit (kg/p/l), current stock, low-stock threshold, and prep-loss rates (clean/cook/fry/stew/bake).                                                                                                                                                                           |
| `poster_menu_remove_ingredient`            | delete | `menu.removeIngredient`                      | Removes an ingredient from the master list; may be a soft delete.                                                                                                                                                                                                                                                            |
| `poster_menu_get_prepacks`                 | read   | `menu.getPrepacks`                           | Lists semi-finished products (prepacks) with their full tech cards: cost, weight (out), and per-ingredient brutto/netto/selfprice.                                                                                                                                                                                           |
| `poster_menu_get_prepack`                  | read   | `menu.getPrepack`                            | Retrieves one semi-finished product (prepack) by its product_id, including its tech-card ingredient list (brutto/netto/selfprice per ingredient) and overall cost.                                                                                                                                                           |
| `poster_menu_create_prepack`               | write  | `menu.createPrepack`                         | Creates a semi-finished product (prepack) -- a tech-card intermediate that dishes and other prepacks reference as ingredient type 2.                                                                                                                                                                                         |
| `poster_menu_update_prepack`               | write  | `menu.updatePrepack`                         | Updates a semi-finished product (prepack): its name and its tech-card ingredient list (brutto/netto plus prep-step flags per ingredient, same shape as poster_menu_create_prepack).                                                                                                                                          |
| `poster_menu_remove_prepack`               | delete | `menu.removePrepack`                         | Permanently removes a semi-finished product (prepack).                                                                                                                                                                                                                                                                       |
| `poster_menu_update_dish_ingredients`      | write  | `menu.updateDish`                            | Sets a dish's tech-card ingredient list (brutto/netto weights per ingredient).                                                                                                                                                                                                                                               |
| `poster_clients_get_clients`               | read   | `clients.getClients`                         | Lists customers (loyalty program members), with pagination, filtering, and sorting.                                                                                                                                                                                                                                          |
| `poster_clients_get_client`                | read   | `clients.getClient`                          | Retrieves the full profile of a single customer by ID.                                                                                                                                                                                                                                                                       |
| `poster_clients_get_groups`                | read   | `clients.getGroups`                          | Lists customer (loyalty) groups.                                                                                                                                                                                                                                                                                             |
| `poster_clients_create_client`             | write  | `clients.createClient`                       | Creates a new customer/loyalty member.                                                                                                                                                                                                                                                                                       |
| `poster_clients_update_client`             | write  | `clients.updateClient`                       | Updates an existing customer.                                                                                                                                                                                                                                                                                                |
| `poster_clients_change_client_bonus`       | write  | `clients.changeClientBonus`                  | Adds or subtracts loyalty points from a customer balance.                                                                                                                                                                                                                                                                    |
| `poster_clients_create_group`              | write  | `clients.createGroup`                        | Creates a customer (loyalty) group.                                                                                                                                                                                                                                                                                          |
| `poster_clients_update_group`              | write  | `clients.updateGroup`                        | Updates a customer (loyalty) group.                                                                                                                                                                                                                                                                                          |
| `poster_clients_remove_group`              | delete | `clients.removeGroup`                        | Permanently removes a customer group -- Poster documents removed group data as unrecoverable.                                                                                                                                                                                                                                |
| `poster_clients_create_clients`            | write  | `clients.createClients`                      | Creates multiple customers in one call (the array itself is the request body).                                                                                                                                                                                                                                               |
| `poster_clients_remove_clients`            | delete | `clients.removeClients`                      | Permanently removes multiple customers by ID in one call.                                                                                                                                                                                                                                                                    |
| `poster_clients_add_ewallet_payment`       | write  | `clients.addEWalletPayment`                  | Adds funds to a customer's e-Wallet, linked to an order.                                                                                                                                                                                                                                                                     |
| `poster_clients_withdraw_ewallet`          | write  | `clients.addEWalletTransaction`              | Withdraws funds from a customer's e-Wallet (Poster method name: addEWalletTransaction, despite being a withdrawal).                                                                                                                                                                                                          |
| `poster_clients_change_payed_sum`          | write  | `clients.changeClientPayedSum`               | Accrues (positive count) or writes off (negative count) from a customer's lifetime total purchase sum -- the figure loyalty group thresholds are based on.                                                                                                                                                                   |
| `poster_clients_get_promotions`            | read   | `clients.getPromotions`                      | Lists loyalty promotions with their full rule set (conditions, active weekdays/periods, eligible client groups, bonus products, discount values).                                                                                                                                                                            |
| `poster_clients_get_promotion`             | read   | `clients.getPromotion`                       | Retrieves one loyalty promotion by ID, with its full rule set.                                                                                                                                                                                                                                                               |
| `poster_clients_get_accumulations`         | read   | `clients.getClientsAccumulations`            | Lists per-customer accumulation progress toward promotions (e.g.                                                                                                                                                                                                                                                             |
| `poster_clients_remove_client`             | delete | `clients.removeClient`                       | Permanently removes a customer.                                                                                                                                                                                                                                                                                              |
| `poster_transactions_get_transactions`     | read   | `transactions.getTransactions`               | Lists closed orders (with line items) in a date range, paginated.                                                                                                                                                                                                                                                            |
| `poster_dash_get_transactions_products`    | read   | `dash.getTransactionsProducts`               | Retrieves the product line items for one or more order (transaction) IDs.                                                                                                                                                                                                                                                    |
| `poster_dash_get_products_sales`           | read   | `dash.getProductsSales`                      | Retrieves per-product sales totals (count sold, revenue, profit) aggregated over a date range, in one call regardless of order volume.                                                                                                                                                                                       |
| `poster_dash_get_employee_sales`           | read   | `dash.getWaitersSales`                       | Retrieves per-employee sales totals (revenue, profit, closed order count, average check, average service time, hours worked) over a date range -- the "sales by cashier/waiter" report.                                                                                                                                      |
| `poster_dash_get_categories_sales`         | read   | `dash.getCategoriesSales`                    | Retrieves per-category sales totals (count, revenue, profit) aggregated over a date range -- the one-level-up counterpart of poster_dash_get_products_sales.                                                                                                                                                                 |
| `poster_dash_get_analytics`                | read   | `dash.getAnalytics`                          | Poster's most flexible report: time-series or grouped sales analytics over a date range.                                                                                                                                                                                                                                     |
| `poster_dash_get_transaction`              | read   | `dash.getTransaction`                        | Retrieves a single order in full detail: status, per-method payment breakdown, profit, table/waiter/customer, plus -- via the include flags -- its line items, its full audit history (open/additem/print/close events with timestamps), and delivery details.                                                               |
| `poster_transactions_get_order_write_offs` | read   | `transactions.getTransactionsWriteOffs`      | Lists stock written off by closed orders, grouped per order (transaction_id + write_offs[]) -- what selling each dish actually consumed.                                                                                                                                                                                     |
| `poster_transactions_get_dish_composition` | read   | `transactions.getTransactionDishComposition` | Retrieves the recipe of one dish as it was sold on one specific order -- the ingredient list (ingredient_id, type 1=ingredient / 2=prepack, weight) captured at sale time, which can differ from the current tech card if the recipe has changed since.                                                                      |
| `poster_transactions_create_transaction`   | write  | `transactions.createTransaction`             | Opens a new order/check at a table.                                                                                                                                                                                                                                                                                          |
| `poster_transactions_add_product`          | write  | `transactions.addTransactionProduct`         | Adds a product or dish to an open order.                                                                                                                                                                                                                                                                                     |
| `poster_transactions_change_product_count` | write  | `transactions.changeTransactionProductCount` | Updates the quantity of a product already on an open order.                                                                                                                                                                                                                                                                  |
| `poster_transactions_remove_product`       | delete | `transactions.removeTransactionProduct`      | Removes a product or dish from an open order.                                                                                                                                                                                                                                                                                |
| `poster_transactions_close_transaction`    | delete | `transactions.closeTransaction`              | Closes an order with payment (or, with a reason code, without payment) and optionally prints a fiscal receipt.                                                                                                                                                                                                               |
| `poster_transactions_remove_transaction`   | delete | `transactions.removeTransaction`             | Permanently deletes an order.                                                                                                                                                                                                                                                                                                |
| `poster_finance_get_accounts`              | read   | `finance.getAccounts`                        | Lists cash/bank/card accounts and their balances.                                                                                                                                                                                                                                                                            |
| `poster_finance_get_categories`            | read   | `finance.getCategories`                      | Lists financial transaction categories (income/expense buckets).                                                                                                                                                                                                                                                             |
| `poster_finance_get_transactions`          | read   | `finance.getTransactions`                    | Lists financial ledger transactions (income/expense), filterable by account, category, type, and date range (YYYYMMDD).                                                                                                                                                                                                      |
| `poster_finance_get_transaction`           | read   | `finance.getTransaction`                     | Retrieves a single financial ledger transaction by ID.                                                                                                                                                                                                                                                                       |
| `poster_finance_create_transaction`        | write  | `finance.createTransactions`                 | Records a financial ledger entry.                                                                                                                                                                                                                                                                                            |
| `poster_finance_create_account`            | write  | `finance.createAccount`                      | Creates a cash/bank/card account for the finance ledger.                                                                                                                                                                                                                                                                     |
| `poster_finance_create_category`           | write  | `finance.createCategory`                     | Creates a financial transaction category (income/expense bucket).                                                                                                                                                                                                                                                            |
| `poster_finance_get_taxes`                 | read   | `finance.getTaxes`                           | Lists the tax groups on the account: tax_id, country, tax_name, tax_value (percent for standard tax groups; the undocumented `fixed` flag may mean an absolute amount), type, fiscal, fiscal_program, fixed, and delete.                                                                                                     |
| `poster_finance_get_tax`                   | read   | `finance.getTax`                             | Retrieves a single tax group by ID, with the same fields as poster_finance_get_taxes.                                                                                                                                                                                                                                        |
| `poster_finance_create_tax`                | write  | `finance.createTax`                          | Creates a tax group.                                                                                                                                                                                                                                                                                                         |
| `poster_finance_update_tax`                | write  | `finance.updateTax`                          | Updates a tax group.                                                                                                                                                                                                                                                                                                         |
| `poster_finance_remove_tax`                | delete | `finance.removeTax`                          | Removes a tax group; may be a soft delete.                                                                                                                                                                                                                                                                                   |
| `poster_storage_get_leftovers`             | read   | `storage.getStorageLeftovers`                | Retrieves current stock levels for ingredients, products, and semi-finished goods across storages. Its `type` filter's enum is endpoint-specific and near-reversed against getReportMovement's.                                                                                                                              |
| `poster_storage_get_inventory_ingredients` | read   | `storage.getInventoryIngredients`            | Retrieves an ingredient inventory check by storage ID or inventory check ID.                                                                                                                                                                                                                                                 |
| `poster_storage_get_inventories`           | read   | `storage.getStorageInventories`              | Lists the inventory-check history for one storage: inventory_id, period (date_start/date_end), date_inventory, total sum, and inventory_status.                                                                                                                                                                              |
| `poster_storage_get_supplies`              | read   | `storage.getSupplies`                        | Lists stock supply deliveries in a date range, for drafting a supplier payment report.                                                                                                                                                                                                                                       |
| `poster_storage_get_supply`                | read   | `storage.getSupply`                          | Retrieves one supply by ID, broken down per line (quantity, sum, ingredient name/unit, pack, tax). Each line is annotated with a derived `entity_kind` and the `supply_line_type` the update tool wants, since Poster's read and write type enums differ (an ingredient reads as 10, writes as 4).                           |
| `poster_storage_get_suppliers`             | read   | `storage.getSuppliers`                       | Lists suppliers on the account (name, phone, address, comment, EDRPOU code, TIN) -- the source of the `supplier_id` the supply tools require, and for resolving who to contact when reconciling a payment report.                                                                                                            |
| `poster_storage_create_supplier`           | write  | `storage.createSupplier`                     | Creates a supplier, returning the new `supplier_id`. Poster has no updateSupplier/deleteSupplier in its public API -- editing or retiring a supplier is admin-UI-only.                                                                                                                                                       |
| `poster_storage_get_write_offs`            | read   | `storage.getIngredientWriteOff`              | Lists ingredient-level write-off rows in a date range -- one row per ingredient consumed, across every mechanism that consumes stock. Its `type` is an operation type (waste / manual waste / transfer), not an entity type.                                                                                                 |
| `poster_storage_get_wastes`                | read   | `storage.getWastes`                          | Lists manual waste documents in a date range (date, storage, user, reason, total). The document-level view of what get_write_offs reports per ingredient; manual wastes only.                                                                                                                                                |
| `poster_storage_get_waste`                 | read   | `storage.getWaste`                           | Retrieves one manual waste with its items and their ingredients. Elements are annotated with a derived `entity_kind` and `write_off_line_type`; per-ingredient `cost` is a line total in minor units, so food cost is cost/weight.                                                                                           |
| `poster_storage_get_storages`              | read   | `storage.getStorages`                        | Lists storage locations (storage_id, name, address) -- the source for the storage_id every other storage tool filters by.                                                                                                                                                                                                    |
| `poster_storage_get_storage`               | read   | `storage.getStorage`                         | Retrieves one storage location by ID (name, address, and the soft-delete flag).                                                                                                                                                                                                                                              |
| `poster_storage_get_waste_reasons`         | read   | `storage.getWasteReasons`                    | Lists the waste/write-off reasons configured on the account -- the source of the `reason_id` the write-off tools accept.                                                                                                                                                                                                     |
| `poster_storage_get_packs`                 | read   | `storage.getPacks`                           | Lists packaging units (name, unit, count, basic vs custom) -- the source of the `pack_id` the optional `packing` field on supply/transfer/write-off lines takes.                                                                                                                                                             |
| `poster_storage_get_pack`                  | read   | `storage.getPack`                            | Retrieves one packaging unit by ID.                                                                                                                                                                                                                                                                                          |
| `poster_storage_get_moves`                 | read   | `storage.getMoves`                           | Lists transfers of stock between storages in a date range: from/to storage, user, date, and total sum (in major currency units per Poster's docs).                                                                                                                                                                           |
| `poster_storage_get_move`                  | read   | `storage.getMove`                            | Retrieves one stock transfer by ID, including its per-ingredient contents (ingredient_id, count, cost).                                                                                                                                                                                                                      |
| `poster_storage_get_manufactures`          | read   | `storage.getManufactures`                    | Lists production batches of dishes and semi-finished products: storage, date, total sum (major currency units per Poster's docs), and the dishes/prepacks produced with counts.                                                                                                                                              |
| `poster_storage_get_manufacture`           | read   | `storage.getManufacture`                     | Retrieves one production batch by ID, including the products made and counts.                                                                                                                                                                                                                                                |
| `poster_storage_create_moving`             | write  | `storage.createMoving`                       | Transfers stock between two storages.                                                                                                                                                                                                                                                                                        |
| `poster_storage_update_moving`             | write  | `storage.updateMoving`                       | Rewrites an existing transfer: date, both storages, and full line list (the lines replace the existing ones).                                                                                                                                                                                                                |
| `poster_storage_create_manufacture`        | write  | `storage.createManufacture`                  | Records production of dishes and/or semi-finished products into a storage (consuming their tech-card ingredients).                                                                                                                                                                                                           |
| `poster_storage_update_manufacture`        | write  | `storage.updateManufacture`                  | Rewrites an existing production batch: date, storage, and full product list. Changing what was produced also changes which tech-card ingredients were consumed.                                                                                                                                                              |
| `poster_storage_create_supply`             | write  | `storage.createSupply`                       | Records a supply delivery (adds stock) from a supplier. Each line is priced per UNIT excluding tax (Poster's `sum`), not by line total -- pass `total_cost` instead to have a whole-line cost divided by `num` for you.                                                                                                      |
| `poster_storage_update_supply`             | write  | `storage.updateSupply`                       | Rewrites an existing supply: supplier, storage, date, and full line list (the lines replace the existing ones, so send every line the supply should end up with).                                                                                                                                                            |
| `poster_storage_create_storage`            | write  | `storage.createStorage`                      | Creates a storage location. Poster has no deleteStorage -- retiring one is admin-UI-only.                                                                                                                                                                                                                                    |
| `poster_storage_update_storage`            | write  | `storage.updateStorage`                      | Renames a storage or changes its address. Stock is untouched.                                                                                                                                                                                                                                                                |
| `poster_storage_update_write_off`          | write  | `storage.updateWriteOff`                     | Rewrites an existing write-off record: its date (which must fall inside the same inventory-check period the waste was made in -- Poster rejects dates outside it), storage, and full ingredient list (this replaces the lines, like a tech-card edit). Lines carry no price: Poster values the waste itself from stock cost. |
| `poster_storage_create_write_off`          | delete | `storage.createWriteOff`                     | Writes off stock as waste/loss. Lines carry no price -- Poster values the waste itself from stock cost.                                                                                                                                                                                                                      |
| `poster_storage_delete_supply`             | delete | `storage.deleteSupply`                       | Permanently deletes a supply delivery, reversing the stock it added. Any finance transaction recorded as paying it off is a separate record and is NOT removed.                                                                                                                                                              |
| `poster_storage_delete_manufacture`        | delete | `storage.deleteManufacture`                  | Permanently deletes a production batch, reversing both halves: produced items leave stock, their tech-card ingredients return to it.                                                                                                                                                                                         |
| `poster_storage_delete_moving`             | delete | `storage.deleteMoving`                       | Permanently deletes a transfer between storages, returning the stock to the origin storage.                                                                                                                                                                                                                                  |
| `poster_storage_delete_write_off`          | delete | `storage.deleteWriteOff`                     | Permanently deletes a write-off record, returning the written-off stock to the storage.                                                                                                                                                                                                                                      |
| `poster_access_get_spots`                  | read   | `access.getSpots`                            | Lists all locations/spots on the account and their attached storages.                                                                                                                                                                                                                                                        |
| `poster_access_get_employees`              | read   | `access.getEmployees`                        | Lists employees on the account with their role and access permissions.                                                                                                                                                                                                                                                       |
| `poster_spots_get_table_halls`             | read   | `spots.getSpotTablesHalls`                   | Lists floor sections (halls) across locations -- hall_id/hall_name per spot_id.                                                                                                                                                                                                                                              |
| `poster_spots_get_tables`                  | read   | `spots.getTableHallTables`                   | Lists tables (table_id, number, name, hall, position) -- the source for the table_id that poster_transactions_create_transaction requires.                                                                                                                                                                                   |
| `poster_settings_get_settings`             | read   | `settings.getAllSettings`                    | Retrieves account-wide settings: company name/type, currency (currency_code_iso, symbol), timezone, language, and feature flags (uses_tables, uses_cash_shifts, uses_taxes, uses_manufacturing, uses_fiscality, ...).                                                                                                        |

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

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for the dev setup and
the conventions for adding tools (naming, `kind` gating, snake_case params, test-first).

## Security

See [SECURITY.md](./SECURITY.md) for the threat model, default posture, and how to report a
vulnerability.

## License

[MIT](./LICENSE)
