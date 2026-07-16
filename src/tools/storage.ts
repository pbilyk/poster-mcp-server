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

type PaymentStatus = 'paid' | 'unpaid' | 'unknown';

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
}

/** Poster's supply sums are documented in minor currency units (cents); converts to major units. */
function toMajorUnits(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) / 100 : undefined;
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

/**
 * Resolves payment status for supplies whose own `account_id` was null at creation (i.e. not
 * paid immediately) by cross-referencing finance.getTransactions: Poster's docs give
 * binding_type=12 as "supply" and binding_id as the linked supply_id, so an expenditure
 * transaction bearing that link means the supply was paid later. Bounds the finance query to
 * [earliest candidate date, today] so it also catches payments recorded after the supplies
 * query's own dateTo. Falls back to "unknown" for every candidate if the finance call itself
 * fails, rather than failing the whole tool call over a secondary lookup.
 */
async function resolvePaymentStatuses(
  candidates: { supply_id: number; date: string }[],
  client: PosterClient,
): Promise<Map<number, PaymentStatus>> {
  const statuses = new Map<number, PaymentStatus>();
  if (candidates.length === 0) return statuses;

  const earliestDate = candidates.reduce(
    (min, c) => (c.date < min ? c.date : min),
    candidates[0]!.date,
  );

  let paidSupplyIds: Set<number>;
  try {
    const transactions = await client.call({
      method: 'finance.getTransactions',
      httpMethod: 'GET',
      query: { dateFrom: dateToYmd(earliestDate), dateTo: toYmd(new Date()), type: 0 },
    });
    const list = Array.isArray(transactions) ? (transactions as RawFinanceTransaction[]) : [];
    paidSupplyIds = new Set(
      list
        .filter((t) => Number(t.binding_type) === FINANCE_BINDING_TYPE_SUPPLY)
        .map((t) => Number(t.binding_id)),
    );
  } catch {
    for (const c of candidates) statuses.set(c.supply_id, 'unknown');
    return statuses;
  }

  for (const c of candidates) {
    statuses.set(c.supply_id, paidSupplyIds.has(c.supply_id) ? 'paid' : 'unpaid');
  }
  return statuses;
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
      "passing at least dateFrom. storage_id filters client-side after fetching -- Poster's " +
      "storage.getSupplies has no server-side storage filter. Deleted supplies (Poster's own " +
      'soft-delete flag) are always excluded. supplier_name and storage_name come straight from ' +
      "Poster's response -- storage.getSupplies already embeds them, so no extra lookup is made " +
      '(poster_storage_get_suppliers exists for reconciliation/contact lookups, not for joining ' +
      'here). sum/sum_netto are supply_sum/supply_sum_netto converted from minor currency units ' +
      "(cents, per Poster's docs) to major units by dividing by 100 -- this conversion is based " +
      "on Poster's documentation, not yet live-verified against a real account (Poster's own docs " +
      'show the single-supply detail endpoint returning the same amount already in major units, ' +
      "one endpoint's worth of drift ahead of this one), so sanity-check the first real result's " +
      "totals against Poster's admin UI before trusting this for a payment report. payment_status " +
      'is derived, not a Poster field: "paid" when the supply\'s account_id was set at creation ' +
      "(paid immediately from that account, per Poster's docs on storage.createSupply), or when a " +
      'later finance.getTransactions expenditure is found linked to it via the documented ' +
      'binding_type=12 ("supply") / binding_id=<supply_id> pairing; "unpaid" when account_id is ' +
      'unset and no such linked transaction is found; "unknown" only if that secondary ' +
      'finance.getTransactions lookup itself fails. No storage-to-legal-entity grouping is done ' +
      'here -- that grouping/ordering logic belongs in the caller.',
    kind: 'read',
    posterMethod: 'storage.getSupplies',
    httpMethod: 'GET',
    inputSchema: {
      dateFrom: dateYmdCompact.optional().describe('Start date, YYYYMMDD, inclusive.'),
      dateTo: dateYmdCompact.optional().describe('End date, YYYYMMDD, inclusive.'),
      storage_id: positiveInt
        .optional()
        .describe('Only return supplies to this storage. Filtered client-side.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    buildRequest: (input) => ({
      query: { dateFrom: input.dateFrom, dateTo: input.dateTo },
    }),
    transformResponse: async (result, input, client) => {
      const rawList = Array.isArray(result) ? (result as RawSupply[]) : [];

      const active = rawList.filter((s) => s.delete !== '1');
      const filtered =
        input.storage_id === undefined
          ? active
          : active.filter((s) => Number(s.storage_id) === input.storage_id);

      const directlyPaid = new Set<number>();
      const candidates: { supply_id: number; date: string }[] = [];
      for (const s of filtered) {
        const supplyId = Number(s.supply_id);
        if (s.account_id) {
          directlyPaid.add(supplyId);
        } else {
          candidates.push({ supply_id: supplyId, date: String(s.date) });
        }
      }
      const crossChecked = await resolvePaymentStatuses(candidates, client);

      return filtered.map((s) => {
        const supplyId = Number(s.supply_id);
        const payment_status: PaymentStatus = directlyPaid.has(supplyId)
          ? 'paid'
          : (crossChecked.get(supplyId) ?? 'unknown');

        return {
          supply_id: supplyId,
          date: String(s.date),
          supplier_id: Number(s.supplier_id),
          supplier_name: s.supplier_name,
          storage_id: Number(s.storage_id),
          storage_name: s.storage_name,
          sum: toMajorUnits(s.supply_sum),
          sum_netto: toMajorUnits(s.supply_sum_netto),
          comment: s.supply_comment,
          payment_status,
        };
      });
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
