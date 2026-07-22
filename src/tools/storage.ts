import { z } from 'zod';
import { dateYmdCompact, dateYmdHis, positiveInt } from '../schemas/common.js';
import {
  deriveSettlement,
  resolvePaidAmounts,
  toMajorUnits,
  unpaidOnlyKeeps,
} from './supplySettlement.js';
import { defineTool } from './types.js';

const supplyIngredient = z.object({
  id: positiveInt.describe('Ingredient or product ID.'),
  type: z.coerce.number().int().min(1).max(5),
  num: z.coerce.number().positive().describe('Quantity supplied.'),
  sum: z.coerce.number().nonnegative().describe('Total cost for this line.'),
});

const writeOffIngredient = z.object({
  id: positiveInt.describe('Ingredient or product ID.'),
  type: z.coerce.number().int().min(1).max(5),
  weight: z.coerce.number().positive().describe('Quantity written off.'),
  sum: z.coerce.number().nonnegative().describe('Total cost for this line.'),
});

/** Poster's transfer line type enum -- differs from the tech-card 1/2 enum. */
const movingIngredient = z.object({
  id: positiveInt.describe('Ingredient, product, or product-modifier ID.'),
  type: z
    .union([z.literal(1), z.literal(4), z.literal(5)])
    .describe('1 = product/dish/prepack, 4 = ingredient, 5 = product modifier.'),
  num: z.coerce.number().positive().describe('Quantity transferred.'),
  sum: z.coerce.number().nonnegative().describe('Cost per unit, in major currency units.'),
  packing: positiveInt.optional().describe('Pack ID.'),
});

const manufactureProduct = z.object({
  id: positiveInt.describe('Dish or semi-finished product ID.'),
  type: z.union([z.literal(1), z.literal(2)]).describe('1 = semi-finished product, 2 = dish.'),
  num: z.coerce.number().positive().describe('Count produced, in pieces or kilograms.'),
});

interface RawSupply {
  supply_id?: unknown;
  storage_id?: unknown;
  supplier_id?: unknown;
  date?: unknown;
  supply_sum?: unknown;
  supply_sum_netto?: unknown;
  supply_comment?: unknown;
  storage_name?: unknown;
  supplier_name?: unknown;
  delete?: unknown;
  account_id?: unknown;
}

export const storageTools = [
  defineTool({
    name: 'poster_storage_get_leftovers',
    title: 'Get inventory leftovers',
    description:
      'Retrieves current stock levels for ingredients, products, and semi-finished goods across storages.',
    kind: 'read',
    posterMethod: 'storage.getStorageLeftovers',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional(),
      type: z.coerce.number().int().min(1).max(5).optional(),
      category_id: positiveInt.optional(),
      zero_leftovers: z.boolean().optional(),
    },
    buildRequest: (input) => ({
      query: {
        storage_id: input.storage_id,
        type: input.type,
        category_id: input.category_id,
        zero_leftovers: input.zero_leftovers,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_inventory_ingredients',
    title: 'Get an inventory check',
    description: 'Retrieves an ingredient inventory check by storage ID or inventory check ID.',
    kind: 'read',
    posterMethod: 'storage.getInventoryIngredients',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.optional(),
      inventory_id: positiveInt.optional(),
    },
    buildRequest: (input) => ({
      query: { storage_id: input.storage_id, inventory_id: input.inventory_id },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_inventories',
    title: 'List inventory checks (history)',
    description:
      'Lists the inventory-check history for one storage: inventory_id, period ' +
      '(date_start/date_end), date_inventory, total sum, and inventory_status. Use ' +
      'poster_storage_get_inventory_ingredients with an inventory_id from here for the ' +
      'per-ingredient detail (estimated vs actual, differences). sum/sum_netto appear to be in ' +
      "minor currency units per Poster's response examples, not live-verified. Note: Poster's " +
      'public API cannot CREATE or submit an inventory check (enter counted amounts) -- that is ' +
      'admin-UI only; this and the ingredients tool are read-only views over checks made there.',
    kind: 'read',
    posterMethod: 'storage.getStorageInventories',
    httpMethod: 'GET',
    inputSchema: {
      storage_id: positiveInt.describe('Storage to list inventory checks for.'),
    },
    buildRequest: (input) => ({ query: { storage_id: input.storage_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_supplies',
    title: 'List stock supplies (Постачання)',
    description:
      'Lists stock supply deliveries in a date range, for drafting a supplier payment report. ' +
      'dateFrom/dateTo are in YYYYMMDD format, both optional -- omitting both returns every ' +
      'supply on the account (Poster\'s own "all time" default), which can be large, so prefer ' +
      'passing at least dateFrom. storage_id and account_id filter client-side after fetching -- ' +
      "Poster's storage.getSupplies has no server-side filter for either. account_id is the " +
      "account holder's own payer/settlement account the supply is billed against (an account can " +
      'have more than one, e.g. separate accounts per legal entity) -- see ' +
      'poster_finance_get_accounts for account_id/name pairs; it is NOT a payment-completion flag ' +
      "(a supply can carry an account_id and still be entirely unpaid). Deleted supplies (Poster's " +
      'own soft-delete flag) are always excluded. supplier_name and storage_name come straight ' +
      "from Poster's response -- storage.getSupplies already embeds them, so no extra lookup is " +
      'made (poster_storage_get_suppliers exists for reconciliation/contact lookups, not for ' +
      'joining here). sum/sum_netto are supply_sum/supply_sum_netto converted from minor currency ' +
      "units (cents, per Poster's docs) to major units by dividing by 100 -- this conversion is " +
      "based on Poster's documentation, not yet live-verified against a real account (Poster's " +
      'own docs show the single-supply detail endpoint returning the same amount already in ' +
      "major units, one endpoint's worth of drift ahead of this one), so sanity-check the first " +
      "real result's totals against Poster's admin UI before trusting this for a payment report. " +
      'debt_sum and payment_status are derived, not Poster fields: every finance.getTransactions ' +
      'expenditure linked to a supply via the documented binding_type=12 ("supply") / ' +
      'binding_id=<supply_id> pairing is summed (a supply can be settled through more than one ' +
      'partial payment) and subtracted from supply_sum to get debt_sum (floored at 0); ' +
      'payment_status is "paid" when debt_sum is ~0, "partially_paid" when some but not all of ' +
      'supply_sum has been paid, "unpaid" when nothing has, and "unknown" -- with debt_sum absent ' +
      '-- only if that finance.getTransactions cross-check itself fails, in which case unpaid_only ' +
      'is NOT applied (an uncertain result is returned in full rather than silently hidden). Set ' +
      'unpaid_only=true to filter to debt_sum > 0 directly. No storage/account-to-legal-entity ' +
      'grouping is done here -- that grouping/ordering logic belongs in the caller. (An internal ' +
      'admin-panel endpoint, /listings/calculations_supplies/data, exposes a similar report with a ' +
      'server-computed debt_sum, but it requires a logged-in admin session cookie -- confirmed by ' +
      "probing it, it rejects this server's API token outright -- so it is deliberately not used " +
      'here; this tool computes debt_sum itself from the public, token-authenticated API instead.)',
    kind: 'read',
    posterMethod: 'storage.getSupplies',
    httpMethod: 'GET',
    inputSchema: {
      dateFrom: dateYmdCompact.optional().describe('Start date, YYYYMMDD, inclusive.'),
      dateTo: dateYmdCompact.optional().describe('End date, YYYYMMDD, inclusive.'),
      storage_id: positiveInt
        .array()
        .min(1)
        .optional()
        .describe('Only return supplies to these storages. Filtered client-side.'),
      account_id: positiveInt
        .array()
        .min(1)
        .optional()
        .describe(
          'Only return supplies billed against these payer accounts. Filtered client-side.',
        ),
      unpaid_only: z
        .boolean()
        .optional()
        .describe('Only return supplies with an outstanding debt_sum > 0.'),
    },
    buildRequest: (input) => ({
      query: { dateFrom: input.dateFrom, dateTo: input.dateTo },
    }),
    transformResponse: async (result, input, client) => {
      const rawList = Array.isArray(result) ? (result as RawSupply[]) : [];
      const storageIds = input.storage_id ? new Set(input.storage_id) : undefined;
      const accountIds = input.account_id ? new Set(input.account_id) : undefined;

      const filtered = rawList.filter((s) => {
        if (s.delete === '1') return false;
        if (storageIds && !storageIds.has(Number(s.storage_id))) return false;
        if (accountIds && !accountIds.has(Number(s.account_id))) return false;
        return true;
      });

      const paid = await resolvePaidAmounts(
        filtered.map((s) => ({ supply_id: Number(s.supply_id), date: String(s.date) })),
        client,
      );

      const mapped = filtered.map((s) => {
        const supplyId = Number(s.supply_id);
        const settlement = deriveSettlement(
          toMajorUnits(s.supply_sum) ?? 0,
          paid.bySupplyId.get(supplyId) ?? 0,
          paid.failed,
        );

        return {
          supply_id: supplyId,
          date: String(s.date),
          supplier_id: Number(s.supplier_id),
          supplier_name: s.supplier_name,
          storage_id: Number(s.storage_id),
          storage_name: s.storage_name,
          account_id: s.account_id ? Number(s.account_id) : undefined,
          sum: toMajorUnits(s.supply_sum),
          sum_netto: toMajorUnits(s.supply_sum_netto),
          comment: s.supply_comment,
          ...settlement,
        };
      });

      return input.unpaid_only ? mapped.filter(unpaidOnlyKeeps) : mapped;
    },
  }),

  defineTool({
    name: 'poster_storage_get_suppliers',
    title: 'List suppliers',
    description:
      'Lists suppliers on the account (name, phone, address, comment) -- for resolving who to ' +
      'contact when reconciling a payment report drafted from poster_storage_get_supplies.',
    kind: 'read',
    posterMethod: 'storage.getSuppliers',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_storage_get_write_offs',
    title: 'List stock write-offs (Списання)',
    description:
      'Lists ingredient/stock write-off (waste) records in a date range. Covers both manual ' +
      'write-offs (created via poster_storage_create_write_off) and non-manual ones Poster ' +
      'records itself (e.g. stock transfers between storages) -- see the `type` field: 1 = ' +
      'waste, 2 = manual waste, 4 = transfer. cost/cost_netto are in minor currency units (e.g. ' +
      "cents), per Poster's docs, and are not converted here (unlike " +
      "poster_storage_get_supplies' sum/sum_netto, which are).",
    kind: 'read',
    posterMethod: 'storage.getIngredientWriteOff',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
      storage_id: positiveInt.optional().describe('Only return write-offs from this storage.'),
      ingredient_id: positiveInt.optional().describe('Only return write-offs of this ingredient.'),
    },
    buildRequest: (input) => ({
      query: {
        dateFrom: input.date_from,
        dateTo: input.date_to,
        storage_id: input.storage_id,
        ingredient_id: input.ingredient_id,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_storages',
    title: 'List storages',
    description:
      'Lists storage locations (storage_id, name, address) -- the source for the storage_id every ' +
      'other storage tool filters by. Entries with delete="1" are soft-deleted in Poster.',
    kind: 'read',
    posterMethod: 'storage.getStorages',
    httpMethod: 'GET',
    inputSchema: {},
    buildRequest: () => ({}),
  }),

  defineTool({
    name: 'poster_storage_get_moves',
    title: 'List stock transfers (Переміщення)',
    description:
      'Lists transfers of stock between storages in a date range: from/to storage, user, date, and ' +
      "total sum (in major currency units per Poster's docs). Use poster_storage_get_move for the " +
      'per-ingredient contents of one transfer.',
    kind: 'read',
    posterMethod: 'storage.getMoves',
    httpMethod: 'GET',
    inputSchema: {
      date_from: dateYmdCompact
        .optional()
        .describe('Start date, YYYYMMDD, inclusive. Defaults to one month ago.'),
      date_to: dateYmdCompact
        .optional()
        .describe('End date, YYYYMMDD, inclusive. Defaults to today.'),
    },
    // Poster wants camelCase dateFrom/dateTo here, like the write-offs list above.
    buildRequest: (input) => ({
      query: { dateFrom: input.date_from, dateTo: input.date_to },
    }),
  }),

  defineTool({
    name: 'poster_storage_get_move',
    title: 'Get a stock transfer (contents)',
    description:
      'Retrieves one stock transfer by ID, including its per-ingredient contents (ingredient_id, ' +
      'count, cost).',
    kind: 'read',
    posterMethod: 'storage.getMove',
    httpMethod: 'GET',
    inputSchema: {
      move_id: positiveInt.describe('Transfer ID (moving_id from poster_storage_get_moves).'),
    },
    buildRequest: (input) => ({ query: { move_id: input.move_id } }),
  }),

  defineTool({
    name: 'poster_storage_get_manufactures',
    title: 'List manufactures (production batches)',
    description:
      'Lists production batches of dishes and semi-finished products: storage, date, total sum ' +
      "(major currency units per Poster's docs), and the dishes/prepacks produced with counts.",
    kind: 'read',
    posterMethod: 'storage.getManufactures',
    httpMethod: 'GET',
    inputSchema: {
      num: positiveInt.optional().describe('Page size. Omit to return all manufactures.'),
      offset: z.coerce.number().int().min(0).optional().describe('Number of manufactures to skip.'),
    },
    buildRequest: (input) => ({ query: { num: input.num, offset: input.offset } }),
  }),

  defineTool({
    name: 'poster_storage_get_manufacture',
    title: 'Get a manufacture (production batch)',
    description: 'Retrieves one production batch by ID, including the products made and counts.',
    kind: 'read',
    posterMethod: 'storage.getManufacture',
    httpMethod: 'GET',
    inputSchema: {
      manufacture_id: positiveInt.describe(
        'Manufacture ID (from poster_storage_get_manufactures).',
      ),
    },
    buildRequest: (input) => ({ query: { manufacture_id: input.manufacture_id } }),
  }),

  defineTool({
    name: 'poster_storage_create_moving',
    title: 'Record a stock transfer',
    description:
      'Transfers stock between two storages. Each line needs a type: 1 = product/dish/prepack, ' +
      '4 = ingredient, 5 = product modifier -- note this enum differs from the tech-card type ' +
      'enum. sum is the cost per unit in major currency units. Requires POSTER_ALLOW_WRITE=true. ' +
      'Returns the new transfer ID.',
    kind: 'write',
    posterMethod: 'storage.createMoving',
    httpMethod: 'POST',
    inputSchema: {
      date: dateYmdHis.describe('Transfer date, "YYYY-MM-DD HH:MM:SS".'),
      from_storage_id: positiveInt.describe('Storage the stock leaves.'),
      to_storage_id: positiveInt.describe('Storage the stock arrives at.'),
      comment: z.string().max(2000).optional().describe('Comment for the transfer.'),
      ingredients: movingIngredient.array().min(1).max(200).describe('Lines to transfer.'),
    },
    // Poster's body keys are from_storage/to_storage (no _id suffix), nested under `moving`.
    buildRequest: (input) => ({
      body: {
        moving: {
          date: input.date,
          from_storage: input.from_storage_id,
          to_storage: input.to_storage_id,
          comment: input.comment,
        },
        ingredient: input.ingredients,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_manufacture',
    title: 'Record a manufacture (production batch)',
    description:
      'Records production of dishes and/or semi-finished products into a storage (consuming their ' +
      'tech-card ingredients). type: 1 = semi-finished product, 2 = dish. Requires ' +
      'POSTER_ALLOW_WRITE=true. Returns the new manufacture ID.',
    kind: 'write',
    posterMethod: 'storage.createManufacture',
    httpMethod: 'POST',
    inputSchema: {
      date: dateYmdHis.describe('Manufacture date, "YYYY-MM-DD HH:MM:SS".'),
      storage_id: positiveInt.describe('Storage the produced items go into.'),
      products: manufactureProduct.array().min(1).max(200).describe('Dishes/prepacks produced.'),
    },
    buildRequest: (input) => ({ body: input }),
  }),

  defineTool({
    name: 'poster_storage_create_supply',
    title: 'Record a stock supply',
    description:
      'Records a supply delivery (adds stock) from a supplier. Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.createSupply',
    httpMethod: 'POST',
    inputSchema: {
      supplier_id: positiveInt,
      storage_id: positiveInt,
      date: dateYmdHis,
      ingredients: supplyIngredient.array().min(1).max(200),
    },
    buildRequest: (input) => ({
      body: {
        supply: {
          supplier_id: input.supplier_id,
          storage_id: input.storage_id,
          date: input.date,
        },
        ingredient: input.ingredients,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_update_write_off',
    title: 'Update a stock write-off',
    description:
      'Rewrites an existing write-off record: its date (which must fall inside the same ' +
      'inventory-check period the waste was made in -- Poster rejects dates outside it), storage, ' +
      'and full ingredient list (this replaces the lines, like a tech-card edit). Line type enum: ' +
      '1 = product, 2 = dish, 3 = prepack, 4 = ingredient, 5 = product modifier -- broader than ' +
      "create_moving's 1/4/5. sum is cost per unit in major currency units per Poster's docs. " +
      'Requires POSTER_ALLOW_WRITE=true.',
    kind: 'write',
    posterMethod: 'storage.updateWriteOff',
    httpMethod: 'POST',
    idempotent: true,
    inputSchema: {
      write_off_id: positiveInt.describe(
        'Write-off ID to update (see poster_storage_get_write_offs).',
      ),
      storage_id: positiveInt.describe('Storage the waste belongs to.'),
      date: dateYmdHis.describe('Waste date, "YYYY-MM-DD HH:MM:SS", inside its inventory period.'),
      ingredients: writeOffIngredient
        .array()
        .min(1)
        .max(200)
        .describe('The complete replacement line list.'),
      reason_id: positiveInt.optional().describe('Waste reason ID.'),
    },
    buildRequest: (input) => ({
      body: {
        write_off: { id: input.write_off_id, storage_id: input.storage_id, date: input.date },
        ingredient: input.ingredients,
        reason_id: input.reason_id,
      },
    }),
  }),

  defineTool({
    name: 'poster_storage_create_write_off',
    title: 'Record a stock write-off',
    description:
      'Writes off stock as waste/loss. Irreversible in Poster. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.createWriteOff',
    httpMethod: 'POST',
    inputSchema: {
      storage_id: positiveInt,
      date: dateYmdHis,
      ingredients: writeOffIngredient.array().min(1).max(200),
    },
    buildRequest: (input) => ({
      body: {
        write_off: { storage_id: input.storage_id, date: input.date },
        ingredient: input.ingredients,
      },
    }),
  }),
];
