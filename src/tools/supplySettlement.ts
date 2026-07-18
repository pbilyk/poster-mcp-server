import type { PosterClient } from '../posterClient.js';

/**
 * Everything about deriving a supply's settlement state (debt_sum / payment_status) lives here:
 * the finance.getTransactions cross-check, the paid/partially_paid/unpaid/unknown precedence
 * rules, and the unpaid_only filter's semantics. poster_storage_get_supplies is the only
 * consumer; it composes these pieces without re-encoding any of the rules itself.
 */

/** Poster's binding_type enum on finance.getTransactions -- 12 means the transaction pays off a supply. */
const FINANCE_BINDING_TYPE_SUPPLY = 12;

/** Amounts within a kopiyka of zero count as fully settled -- guards against float noise, not real debt. */
const PAID_EPSILON = 0.01;

export type PaymentStatus = 'paid' | 'partially_paid' | 'unpaid' | 'unknown';

export interface Settlement {
  /** Outstanding amount in major units, floored at 0. Absent exactly when payment_status is 'unknown'. */
  debt_sum: number | undefined;
  payment_status: PaymentStatus;
}

interface RawFinanceTransaction {
  binding_type?: unknown;
  binding_id?: unknown;
  amount?: unknown;
}

/** Poster's supply sums are documented in minor currency units (cents); converts to major units. */
export function toMajorUnits(value: unknown): number | undefined {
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

export interface PaidAmounts {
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
export async function resolvePaidAmounts(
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

/**
 * Derives one supply's settlement state. Precedence: a failed cross-check trumps everything
 * ('unknown', no debt_sum -- the amounts can't be trusted); otherwise debt within PAID_EPSILON of
 * zero is 'paid', and a real debt is 'partially_paid' or 'unpaid' depending on whether any
 * payment at all was found.
 */
export function deriveSettlement(
  supplySum: number,
  paidSoFar: number,
  crossCheckFailed: boolean,
): Settlement {
  if (crossCheckFailed) return { debt_sum: undefined, payment_status: 'unknown' };
  const debtSum = Math.max(0, round2(supplySum - paidSoFar));
  if (debtSum <= PAID_EPSILON) return { debt_sum: debtSum, payment_status: 'paid' };
  return { debt_sum: debtSum, payment_status: paidSoFar > 0 ? 'partially_paid' : 'unpaid' };
}

/**
 * unpaid_only keeps every supply not known to be fully paid: outstanding debt qualifies, and so
 * does 'unknown' -- an uncertain result is surfaced rather than silently hidden.
 */
export function unpaidOnlyKeeps(settlement: Pick<Settlement, 'payment_status'>): boolean {
  return settlement.payment_status !== 'paid';
}
