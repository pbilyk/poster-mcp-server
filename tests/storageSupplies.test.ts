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

describe('poster_storage_get_supplies transformResponse', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-15T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks a supply with account_id set as paid without any finance cross-check', async () => {
    const { client, calls } = fakeClient(() => Promise.resolve([]));
    const raw = [
      {
        supply_id: '48',
        storage_id: '1',
        supplier_id: '1',
        date: '2025-01-05 08:09:33',
        supply_sum: '1800',
        supply_comment: '',
        storage_name: 'Kitchen',
        supplier_name: 'Supplier',
        delete: '0',
        account_id: '3',
      },
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result).toEqual([
      {
        supply_id: 48,
        date: '2025-01-05 08:09:33',
        supplier_id: 1,
        supplier_name: 'Supplier',
        storage_id: 1,
        storage_name: 'Kitchen',
        sum: 18,
        sum_netto: undefined,
        comment: '',
        payment_status: 'paid',
      },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('cross-checks null-account_id supplies against finance.getTransactions binding_type=12', async () => {
    const { client, calls } = fakeClient((query) => {
      expect(query).toEqual({ dateFrom: '20250105', dateTo: '20250115', type: 0 });
      return Promise.resolve([
        { transaction_id: '900', binding_type: '12', binding_id: '47', type: '0' },
        { transaction_id: '901', binding_type: '11', binding_id: '46', type: '0' },
      ]);
    });
    const raw = [
      supplyFixture({ supply_id: '46', date: '2025-01-10 09:00:00', account_id: null }),
      supplyFixture({ supply_id: '47', date: '2025-01-05 09:00:00', account_id: '' }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result.find((r) => r.supply_id === 46)?.payment_status).toBe('unpaid');
    expect(result.find((r) => r.supply_id === 47)?.payment_status).toBe('paid');
    expect(calls).toHaveLength(1);
  });

  it('returns an empty array without calling the finance endpoint', async () => {
    const { client, calls } = fakeClient(() => Promise.resolve([]));

    const result = await transform([], {}, client);

    expect(result).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('filters by storage_id client-side', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({ supply_id: '1', storage_id: '2', account_id: '3' }),
      supplyFixture({ supply_id: '2', storage_id: '5', account_id: '3' }),
    ];

    const result = (await transform(raw, { storage_id: 2 }, client)) as Array<
      Record<string, unknown>
    >;

    expect(result.map((r) => r.supply_id)).toEqual([1]);
  });

  it('excludes soft-deleted supplies', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({ supply_id: '1', delete: '1', account_id: '3' }),
      supplyFixture({ supply_id: '2', delete: '0', account_id: '3' }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result.map((r) => r.supply_id)).toEqual([2]);
  });

  it('normalizes supply_sum and supply_sum_netto from minor units to major units', async () => {
    const { client } = fakeClient(() => Promise.resolve([]));
    const raw = [
      supplyFixture({
        supply_id: '46',
        account_id: '3',
        supply_sum: '669882890',
        supply_sum_netto: '558235742',
      }),
    ];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.sum).toBeCloseTo(6698828.9);
    expect(result[0]?.sum_netto).toBeCloseTo(5582357.42);
  });

  it('marks candidates unknown if the finance cross-check itself fails', async () => {
    const { client } = fakeClient(() => Promise.reject(new Error('network blip')));
    const raw = [supplyFixture({ supply_id: '1', account_id: null })];

    const result = (await transform(raw, {}, client)) as Array<Record<string, unknown>>;

    expect(result[0]?.payment_status).toBe('unknown');
  });
});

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
