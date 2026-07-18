import { describe, expect, it } from 'vitest';
import { deriveSettlement, toMajorUnits, unpaidOnlyKeeps } from '../src/tools/supplySettlement.js';

describe('deriveSettlement', () => {
  it('reports paid with zero debt when the full sum was paid', () => {
    expect(deriveSettlement(1000, 1000, false)).toEqual({
      debt_sum: 0,
      payment_status: 'paid',
    });
  });

  it('treats a residual within a kopiyka of zero as paid, not float-noise debt', () => {
    const settlement = deriveSettlement(1000, 999.995, false);
    expect(settlement.payment_status).toBe('paid');
  });

  it('reports partially_paid with the remaining debt when some but not all was paid', () => {
    expect(deriveSettlement(1000, 300, false)).toEqual({
      debt_sum: 700,
      payment_status: 'partially_paid',
    });
  });

  it('reports unpaid with the full sum as debt when nothing was paid', () => {
    expect(deriveSettlement(1000, 0, false)).toEqual({
      debt_sum: 1000,
      payment_status: 'unpaid',
    });
  });

  it('floors debt at zero on overpayment and still reports paid', () => {
    expect(deriveSettlement(1000, 1200, false)).toEqual({
      debt_sum: 0,
      payment_status: 'paid',
    });
  });

  it('a failed cross-check trumps everything: unknown, with no debt_sum', () => {
    // Even a paid-looking pair must come out unknown -- the amounts can't be trusted.
    expect(deriveSettlement(1000, 1000, true)).toEqual({
      debt_sum: undefined,
      payment_status: 'unknown',
    });
  });
});

describe('unpaidOnlyKeeps', () => {
  it('drops paid, keeps partially_paid and unpaid', () => {
    expect(unpaidOnlyKeeps({ payment_status: 'paid' })).toBe(false);
    expect(unpaidOnlyKeeps({ payment_status: 'partially_paid' })).toBe(true);
    expect(unpaidOnlyKeeps({ payment_status: 'unpaid' })).toBe(true);
  });

  it('keeps unknown -- an uncertain result is surfaced rather than silently hidden', () => {
    expect(unpaidOnlyKeeps({ payment_status: 'unknown' })).toBe(true);
  });
});

describe('toMajorUnits', () => {
  it('converts minor-unit strings to major units', () => {
    expect(toMajorUnits('669882890')).toBeCloseTo(6698828.9);
  });

  it('returns undefined for empty, null, undefined, and non-numeric values', () => {
    expect(toMajorUnits('')).toBeUndefined();
    expect(toMajorUnits(null)).toBeUndefined();
    expect(toMajorUnits(undefined)).toBeUndefined();
    expect(toMajorUnits('abc')).toBeUndefined();
  });
});
