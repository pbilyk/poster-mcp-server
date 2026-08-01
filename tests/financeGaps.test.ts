import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { financeTools } from '../src/tools/finance.js';
import type { ErasedToolDefinition } from '../src/tools/types.js';

function find(name: string): ErasedToolDefinition {
  const def = financeTools.find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

function parse(tool: ErasedToolDefinition, input: unknown): unknown {
  return z.object(tool.inputSchema).parse(input);
}

describe('cash shift read tools', () => {
  it('lists cash shifts, translating snake_case dates to Poster camelCase', () => {
    const tool = find('poster_finance_get_cash_shifts');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getCashShifts');

    const request = tool.buildRequest(
      parse(tool, { spot_id: 1, date_from: '20170701', date_to: '20170901' }),
    );
    expect(request.query).toEqual({
      spot_id: 1,
      dateFrom: '20170701',
      dateTo: '20170901',
      timezone: undefined,
      timezones: undefined,
    });
  });

  it('sends the account-timezone flag under both parameter spellings Poster documents', () => {
    const tool = find('poster_finance_get_cash_shifts');
    const request = tool.buildRequest(parse(tool, { timezone: 'client' }));
    expect(request.query?.timezone).toBe('client');
    expect(request.query?.timezones).toBe('client');
  });

  it('rejects a non-YYYYMMDD date', () => {
    const tool = find('poster_finance_get_cash_shifts');
    expect(() => parse(tool, { date_from: '2017-07-01' })).toThrow();
  });

  it('gets one cash shift by required id', () => {
    const tool = find('poster_finance_get_cash_shift');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getCashShift');
    expect(() => parse(tool, {})).toThrow();
    expect(tool.buildRequest(parse(tool, { cash_shift_id: 333 })).query).toEqual({
      cash_shift_id: 333,
    });
  });

  it('lists cash shift transactions under Poster’s shift_id parameter', () => {
    const tool = find('poster_finance_get_cash_shift_transactions');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getCashShiftTransactions');
    expect(() => parse(tool, {})).toThrow();
    expect(tool.buildRequest(parse(tool, { shift_id: 333 })).query).toEqual({ shift_id: 333 });
  });

  it('gets one cash shift transaction by cash_shift_transaction_id', () => {
    const tool = find('poster_finance_get_cash_shift_transaction');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getCashShiftTransaction');
    expect(() => parse(tool, {})).toThrow();
    expect(tool.buildRequest(parse(tool, { cash_shift_transaction_id: 840 })).query).toEqual({
      cash_shift_transaction_id: 840,
    });
  });
});

describe('cash shift open/close tools', () => {
  it('opens a shift with spot, employee and opening float', () => {
    const tool = find('poster_finance_open_cash_shift');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.openCashShift');
    expect(tool.httpMethod).toBe('POST');
    expect(() => parse(tool, { spot_id: 1, user_id: 1 })).toThrow();

    const body = tool.buildRequest(
      parse(tool, {
        spot_id: 1,
        user_id: 1,
        amount: 123.45,
        time: '2017-09-21 10:00',
        is_fiscal: 1,
      }),
    ).body;
    expect(body).toEqual({
      spot_id: 1,
      user_id: 1,
      amount: 123.45,
      time: '2017-09-21 10:00',
      is_fiscal: 1,
    });
  });

  it('accepts a zero opening float but refuses junk that would coerce to zero', () => {
    const tool = find('poster_finance_open_cash_shift');
    expect(parse(tool, { spot_id: 1, user_id: 1, amount: 0 })).toMatchObject({ amount: 0 });
    expect(() => parse(tool, { spot_id: 1, user_id: 1, amount: '' })).toThrow();
    expect(() => parse(tool, { spot_id: 1, user_id: 1, amount: null })).toThrow();
  });

  it('rejects a seconds-precision timestamp: Poster wants "Y-m-d H:i"', () => {
    const tool = find('poster_finance_open_cash_shift');
    expect(() =>
      parse(tool, { spot_id: 1, user_id: 1, amount: 10, time: '2017-09-21 10:00:00' }),
    ).toThrow();
  });

  // delete-kind, not write: closing finalizes the Z-report irreversibly, so it is gated behind
  // POSTER_ALLOW_DELETE as well -- the same call CONTRIBUTING.md makes for close_transaction.
  it('closes a shift, requiring the closing time Poster marks mandatory', () => {
    const tool = find('poster_finance_close_cash_shift');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('finance.closeCashShift');
    expect(() => parse(tool, { cash_shift_id: 335, user_id: 3, amount: 234.56 })).toThrow();

    const body = tool.buildRequest(
      parse(tool, {
        cash_shift_id: 335,
        user_id: 3,
        amount: 234.56,
        time: '2017-09-21 20:00',
        comment: 'bar',
      }),
    ).body;
    expect(body).toEqual({
      cash_shift_id: 335,
      user_id: 3,
      amount: 234.56,
      time: '2017-09-21 20:00',
      comment: 'bar',
    });
  });
});

describe('cash shift transaction write tools', () => {
  it('creates a transaction and refuses the opening/closing types Poster reserves', () => {
    const tool = find('poster_finance_create_cash_shift_transaction');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.createCashShiftTransaction');

    const body = tool.buildRequest(
      parse(tool, {
        cash_shift_id: 333,
        type_id: 3,
        category_id: 4,
        user_id: 1,
        amount: 499.99,
        time: '2017-09-21 15:00',
        is_fiscal: 1,
        comment: 'Consumption',
      }),
    ).body;
    expect(body).toEqual({
      cash_shift_id: 333,
      type_id: 3,
      category_id: 4,
      user_id: 1,
      amount: 499.99,
      time: '2017-09-21 15:00',
      is_fiscal: 1,
      comment: 'Consumption',
    });

    for (const type_id of [1, 5]) {
      expect(() =>
        parse(tool, {
          cash_shift_id: 333,
          type_id,
          user_id: 1,
          amount: 10,
          time: '2017-09-21 15:00',
        }),
      ).toThrow();
    }
  });

  it('updates a transaction by id alone, and is not idempotent (Poster returns a new id)', () => {
    const tool = find('poster_finance_update_cash_shift_transaction');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.updateCashShiftTransaction');
    expect(tool.annotations.idempotentHint).toBe(false);
    expect(() => parse(tool, { amount: 10 })).toThrow();

    const body = tool.buildRequest(
      parse(tool, { cash_shift_transaction_id: 611, amount: 499.99, comment: 'Waste' }),
    ).body;
    expect(body).toEqual({ cash_shift_transaction_id: 611, amount: 499.99, comment: 'Waste' });
    expect(() => parse(tool, { cash_shift_transaction_id: 611, type_id: 1 })).toThrow();
  });

  it('removes a transaction as a destructive delete-kind tool', () => {
    const tool = find('poster_finance_remove_cash_shift_transaction');
    expect(tool.kind).toBe('delete');
    expect(tool.annotations.destructiveHint).toBe(true);
    expect(tool.posterMethod).toBe('finance.removeCashShiftTransaction');
    expect(tool.buildRequest(parse(tool, { cash_shift_transaction_id: 611 })).body).toEqual({
      cash_shift_transaction_id: 611,
    });
  });
});

describe('account, category, transaction and report tools', () => {
  it('gets one account by required account_id', () => {
    const tool = find('poster_finance_get_account');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getAccount');
    expect(() => parse(tool, {})).toThrow();
    expect(tool.buildRequest(parse(tool, { account_id: 3, type: 1 })).query).toEqual({
      account_id: 3,
      type: 1,
    });
  });

  it('updates an account by required account_id', () => {
    const tool = find('poster_finance_update_account');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.updateAccount');
    expect(() => parse(tool, { account_name: 'Safe' })).toThrow();

    const body = tool.buildRequest(
      parse(tool, {
        account_id: 3,
        account_name: 'Safe',
        currency_id: 3,
        type: 1,
        balance_start: 0,
      }),
    ).body;
    expect(body).toEqual({
      account_id: 3,
      account_name: 'Safe',
      currency_id: 3,
      type: 1,
      balance_start: 0,
    });
  });

  it('updates a finance category by required category_id', () => {
    const tool = find('poster_finance_update_category');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.updateCategory');
    expect(() => parse(tool, { category_name: 'Utilities' })).toThrow();

    const body = tool.buildRequest(
      parse(tool, {
        category_id: 13,
        category_name: 'Utilities',
        category_parent: 0,
        operations_in: 1,
        operations_out: 1,
        visible_pnl: 1,
        pnl_group: 2,
      }),
    ).body;
    expect(body).toEqual({
      category_id: 13,
      category_name: 'Utilities',
      category_parent: 0,
      operations_in: 1,
      operations_out: 1,
      visible_pnl: 1,
      pnl_group: 2,
    });
  });

  it('updates a ledger transaction through the plural Poster method', () => {
    const tool = find('poster_finance_update_transaction');
    expect(tool.kind).toBe('write');
    expect(tool.posterMethod).toBe('finance.updateTransactions');
    expect(() => parse(tool, { type: 1, category: 7, date: '2021-11-16 22:05:13' })).toThrow();

    const body = tool.buildRequest(
      parse(tool, {
        transaction_id: 600,
        type: 2,
        category: 7,
        user_id: 4,
        amount_from: 1000,
        amount_to: 900,
        account_from: 1,
        account_to: 2,
        date: '2021-11-16 22:05:13',
        comment: 'My test finance transaction',
      }),
    ).body;
    expect(body).toEqual({
      transaction_id: 600,
      type: 2,
      category: 7,
      user_id: 4,
      amount_from: 1000,
      amount_to: 900,
      account_from: 1,
      account_to: 2,
      date: '2021-11-16 22:05:13',
      comment: 'My test finance transaction',
    });
  });

  it('accepts both date spellings Poster contradicts itself with on update', () => {
    const tool = find('poster_finance_update_transaction');
    const base = { transaction_id: 600, type: 1, category: 7 };
    expect(parse(tool, { ...base, date: '16112017' })).toMatchObject({ date: '16112017' });
    expect(() => parse(tool, { ...base, date: '16/11/2017' })).toThrow();
  });

  it('reports category totals over a period, translating the date parameters', () => {
    const tool = find('poster_finance_get_report');
    expect(tool.kind).toBe('read');
    expect(tool.posterMethod).toBe('finance.getReport');

    const request = tool.buildRequest(
      parse(tool, { date_from: '20171001', date_to: '20171130', account_id: 3, period: 3 }),
    );
    expect(request.query).toEqual({
      dateFrom: '20171001',
      dateTo: '20171130',
      account_id: 3,
      period: 3,
    });
    expect(() => parse(tool, { period: 6 })).toThrow();
  });
});

describe('finance tool registry hygiene', () => {
  it('keeps every finance tool name unique and namespaced', () => {
    const names = financeTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((n) => n.startsWith('poster_finance_'))).toBe(true);
  });

  it('gates each new tool behind the right env flag via its kind', () => {
    const expected: Record<string, string> = {
      poster_finance_get_cash_shifts: 'read',
      poster_finance_get_cash_shift: 'read',
      poster_finance_get_cash_shift_transactions: 'read',
      poster_finance_get_cash_shift_transaction: 'read',
      poster_finance_get_account: 'read',
      poster_finance_get_report: 'read',
      poster_finance_open_cash_shift: 'write',
      poster_finance_create_cash_shift_transaction: 'write',
      poster_finance_update_cash_shift_transaction: 'write',
      poster_finance_update_account: 'write',
      poster_finance_update_category: 'write',
      poster_finance_update_transaction: 'write',
      poster_finance_close_cash_shift: 'delete',
      poster_finance_remove_cash_shift_transaction: 'delete',
    };
    for (const [name, kind] of Object.entries(expected)) {
      expect(find(name).kind).toBe(kind);
    }
  });
});
