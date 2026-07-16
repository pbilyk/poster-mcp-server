import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PosterClient } from '../src/posterClient.js';
import { storageTools } from '../src/tools/storage.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = storageTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

const tool = find('poster_storage_get_supplies');

function fakeClient(financeImpl: (query: Record<string, unknown>) => Promise<unknown>) {
  const calls: { method: string; query?: Record<string, unknown> }[] = [];
  const client = {
    call: vi.fn(async (opts: { method: string; query?: Record<string, unknown> }) => {
      calls.push(opts);
      if (opts.method === 'finance.getTransactions') return financeImpl(opts.query ?? {});
      throw new Error(`unexpected call to ${opts.method}`);
    }),
  } as unknown as PosterClient;
  return { client, calls };
}

function transform(raw: unknown, input: Record<string, unknown>, client: PosterClient) {
  const parsed = z.object(tool.inputSchema).parse(input);
  return tool.transformResponse!(raw, parsed, client);
}

function supplyFixture(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    supply_id: '1',
    storage_id: '1',
    supplier_id: '1',
    date: '2025-01-10 09:00:00',
    supply_sum: '1000',
    supply_comment: '',
    storage_name: 'Kitchen',
    supplier_name: 'Supplier',
    delete: '0',
    account_id: '3',
    ...overrides,
  };
}

describe('poster_storage_get_supplies transformResponse', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-15T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('cross-checks every supply against finance.getTransactions regardless of account_id', async () => {
    const { client, calls } = fakeClient((query) => {
      expect(query).toEqual({ dateFrom: '20250105', dateTo: '20250115', type: 0 });
      return Promise.resolve([
        { transaction_id: '900', binding_type: '12', binding_id: '47', amount: '-1000' },
      ]);
    });
    // account_id is set on both -- must NOT be treated as "already paid" on its own.
    const raw = [
      supplyFixture({ supply_id: '46', date: '2025-01-10 09:00:00', account_id: '1' }),
      supplyFixture({ supply_id: '47', date: '2025-01-05 09:00:00', account_id: '1' }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result.find((r) => r.supply_id === 46)?.payment_status).toBe('unpaid');
    expect(result.find((r) => r.supply_id === 47)?.payment_status).toBe('paid');
    expect(calls).toHaveLength(1);
  });

  it('sums multiple partial payments and reports partially_paid with the remaining debt_sum', async () => {
    const { client } = fakeClient(() =>
      Promise.resolve([
        { binding_type: '12', binding_id: '1', amount: '-30000' },
        { binding_type: '12', binding_id: '1', amount: '-20000' },
      ]),
    );
    const raw = [supplyFixture({ supply_id: '1', supply_sum: '100000', account_id: null })];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.payment_status).toBe('partially_paid');
    expect(result[0]?.debt_sum).toBeCloseTo(500);
  });

  it('returns an empty array without calling the finance endpoint', async () => {
    const { client, calls } = fakeClient(() => Promise.resolve([]));

    const result = await transform([], {}, client);

    expect(result).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('filters by storage_id and account_id client-side', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({ supply_id: '1', storage_id: '2', account_id: '1' }),
      supplyFixture({ supply_id: '2', storage_id: '5', account_id: '1' }),
      supplyFixture({ supply_id: '3', storage_id: '2', account_id: '5' }),
    ];

    const result = (await transform(raw, { storage_id: [2], account_id: [1] }, client)) as Array<
      Record<string, unknown>
    >;

    expect(result.map((r) => r.supply_id)).toEqual([1]);
  });

  it('excludes soft-deleted supplies', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({ supply_id: '1', delete: '1' }),
      supplyFixture({ supply_id: '2', delete: '0' }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result.map((r) => r.supply_id)).toEqual([2]);
  });

  it('normalizes supply_sum and supply_sum_netto from minor units to major units', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({
        supply_id: '46',
        supply_sum: '669882890',
        supply_sum_netto: '558235742',
      }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.sum).toBeCloseTo(6698828.9);
    expect(result[0]?.sum_netto).toBeCloseTo(5582357.42);
  });

  it('marks every result unknown (with no debt_sum) if the finance cross-check itself fails', async () => {
    const { client } = fakeClient(() => Promise.reject(new Error('network blip')));
    const raw = [supplyFixture({ supply_id: '1' })];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.payment_status).toBe('unknown');
    expect(result[0]?.debt_sum).toBeUndefined();
  });

  it('unpaid_only keeps only supplies with debt_sum > 0', async () => {
    const { client } = fakeClient(() =>
      Promise.resolve([{ binding_type: '12', binding_id: '2', amount: '-1000' }]),
    );
    const raw = [
      supplyFixture({ supply_id: '1', supply_sum: '1000' }), // no payment -> unpaid
      supplyFixture({ supply_id: '2', supply_sum: '1000' }), // fully paid
    ];

    const result = (await transform(raw, { unpaid_only: true }, client)) as Array<
      Record<string, unknown>
    >;

    expect(result.map((r) => r.supply_id)).toEqual([1]);
  });

  it('does not apply unpaid_only when the finance cross-check fails, to avoid hiding uncertain results', async () => {
    const { client } = fakeClient(() => Promise.reject(new Error('network blip')));
    const raw = [supplyFixture({ supply_id: '1' }), supplyFixture({ supply_id: '2' })];

    const result = (await transform(raw, { unpaid_only: true }, client)) as Array<
      Record<string, unknown>
    >;

    expect(result).toHaveLength(2);
  });

  it('exposes account_id on the mapped output, distinct from payment status', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [supplyFixture({ supply_id: '1', account_id: '5' })];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.account_id).toBe(5);
  });
});
