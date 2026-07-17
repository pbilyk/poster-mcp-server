import { z } from 'zod';
import { dateYmdCompact, positiveInt } from '../schemas/common.js';
import type { PosterClient } from '../posterClient.js';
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

/** Poster's binding_type enum on finance.getTransactions -- 12 means the transaction pays off a supply. */
const FINANCE_BINDING_TYPE_SUPPLY = 12;

/** Amounts within a kopiyka of zero count as fully settled -- guards against float noise, not real debt. */
const PAID_EPSILON = 0.01;

type PaymentStatus = 'paid' | 'partially_paid' | 'unpaid' | 'unknown';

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

interface RawFinanceTransaction {
  binding_type?: unknown;
  binding_id?: unknown;
  amount?: unknown;
}

/** Poster's supply sums are documented in minor currency units (cents); converts to major units. */
function toMajorUnits(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) / 100 : undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/** Poster's supply `date` is "YYYY-MM-DD HH:MM:SS"; the finance date filter wants "YYYYMMDD". */
function dateToYmd(date: string): string {
  return date.slice(0, 10).replace(/-/g, '');
}

interface PaidAmounts {
  /** Total paid so far per supply_id, in major units, summed across every matching transaction
   *  (a supply can be settled via more than one partial payment). */
  bySupplyId: Map<number, number>;
  /** True if the finance.getTransactions cross-check itself failed -- callers must treat debt/
   *  payment_status as unknown rather than assuming unpaid when this is set. */
  failed: boolean;
}

/**
 * Sums finance.getTransactions expenditures linked to each supply via Poster's documented
 * binding_type=12 ("supply") / binding_id=<supply_id> pairing, in one batched call bounded to
 * [earliest supply date, today] -- wide enough to also catch payments recorded after the
 * supplies query's own dateTo. A supply's own `account_id` is deliberately NOT treated as a
 * payment signal here: it identifies which of the account holder's own payer accounts the supply
 * is billed against (there can be more than one), not whether it has been paid -- an earlier
 * version of this tool conflated the two, which is why every supply is cross-checked here
 * regardless of whether it has an account_id.
 */
async function resolvePaidAmounts(
  supplies: { supply_id: number; date: string }[],
  client: PosterClient,
): Promise<PaidAmounts> {
  const bySupplyId = new Map<number, number>();
  if (supplies.length === 0) return { bySupplyId, failed: false };

  const earliestDate = supplies.reduce(
    (min, s) => (s.date < min ? s.date : min),
    supplies[0]!.date,
  );

  try {
    const transactions = await client.call({
      method: 'finance.getTransactions',
      httpMethod: 'GET',
      query: { dateFrom: dateToYmd(earliestDate), dateTo: toYmd(new Date()), type: 0 },
    });
    const list = Array.isArray(transactions) ? (transactions as RawFinanceTransaction[]) : [];
    for (const t of list) {
      if (Number(t.binding_type) !== FINANCE_BINDING_TYPE_SUPPLY) continue;
      const supplyId = Number(t.binding_id);
      const paid = Math.abs(toMajorUnits(t.amount) ?? 0);
      bySupplyId.set(supplyId, (bySupplyId.get(supplyId) ?? 0) + paid);
    }
    return { bySupplyId, failed: false };
  } catch {
    return { bySupplyId, failed: true };
  }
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { storage_id: input.storage_id, inventory_id: input.inventory_id },
    }),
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
        const supplySum = toMajorUnits(s.supply_sum) ?? 0;
        const paidSoFar = paid.bySupplyId.get(supplyId) ?? 0;
        const debtSum = paid.failed ? undefined : Math.max(0, round2(supplySum - paidSoFar));
        const payment_status: PaymentStatus = paid.failed
          ? 'unknown'
          : debtSum! <= PAID_EPSILON
            ? 'paid'
            : paidSoFar > 0
              ? 'partially_paid'
              : 'unpaid';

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
          debt_sum: debtSum,
          payment_status,
        };
      });

      return input.unpaid_only && !paid.failed
        ? mapped.filter((m) => (m.debt_sum ?? 0) > PAID_EPSILON)
        : mapped;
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
      date: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      ingredients: supplyIngredient.array().min(1).max(200),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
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
    name: 'poster_storage_create_write_off',
    title: 'Record a stock write-off',
    description:
      'Writes off stock as waste/loss. Irreversible in Poster. Requires POSTER_ALLOW_WRITE=true and POSTER_ALLOW_DELETE=true.',
    kind: 'delete',
    posterMethod: 'storage.createWriteOff',
    httpMethod: 'POST',
    inputSchema: {
      storage_id: positiveInt,
      date: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      ingredients: writeOffIngredient.array().min(1).max(200),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    buildRequest: (input) => ({
      body: {
        write_off: { storage_id: input.storage_id, date: input.date },
        ingredient: input.ingredients,
      },
    }),
  }),
];
