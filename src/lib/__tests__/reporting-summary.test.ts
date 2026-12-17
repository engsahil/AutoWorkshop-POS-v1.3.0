import { beforeEach, describe, expect, it } from 'vitest';
import { expensesBetween } from '../queries';
import { remainingBalancePaisa, summarise, summariseExpenses } from '../analytics';
import { putOne } from '../db';
import { resetWorkspace } from '../../test/workspace';
import type { Expense, Invoice, ReturnDoc } from '../types';

function expense(
  id: string,
  status: Expense['status'],
  amountPaisa: number,
  date = 100,
  updatedAt = 1
): Expense {
  return {
    id, createdAt: 1, updatedAt, category: 'Utilities', date, amountPaisa,
    method: 'cash', description: id, status, createdBy: 'Owner'
  };
}

function invoice(patch: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv_1', createdAt: 1, updatedAt: 1, number: 'INV-1', type: 'pos',
    customerId: null, vehicleId: null, jobCardId: null, date: 1, lines: [],
    subtotalPaisa: 2_110_000, discountPaisa: 0, taxPaisa: 0, totalPaisa: 2_110_000,
    paidPaisa: 2_110_000, duePaisa: 0, paymentStatus: 'paid', status: 'completed',
    shiftId: null, createdBy: 'Owner', ...patch
  };
}

function returned(subtotalPaisa: number, refundPaisa = 0): ReturnDoc {
  return {
    id: `ret_${subtotalPaisa}_${refundPaisa}`, createdAt: 2, updatedAt: 2,
    number: 'RET-1', invoiceId: 'inv_1', customerId: null, date: 2, lines: [],
    subtotalPaisa, taxPaisa: 0, totalPaisa: subtotalPaisa,
    refundMethod: refundPaisa ? 'cash' : 'credit', refundPaisa, reason: 'Test return',
    shiftId: null, createdBy: 'Owner'
  };
}

describe('approved expense summaries', () => {
  beforeEach(resetWorkspace);

  it('uses approved amounts, counts valid recorded entries, and excludes void or duplicate rows', () => {
    const approved = expense('exp_1', 'approved', 500_000, 100, 2);
    const result = summariseExpenses([
      approved,
      { ...approved },
      expense('exp_2', 'pending', 125_000),
      { ...expense('exp_3', 'approved', 999_000), status: 'void' } as unknown as Expense,
      { ...expense('', 'approved', 99_000) }
    ]);

    expect(result.totalPaisa).toBe(500_000);
    expect(result.recordedCount).toBe(2);
    expect(result.approved).toEqual([approved]);
    expect(result.records.map((row) => row.id).sort()).toEqual(['exp_1', 'exp_2']);
  });

  it('uses the latest record for a repeated ID without counting it twice', () => {
    const pending = expense('exp_1', 'pending', 500_000, 100, 1);
    const approved = expense('exp_1', 'approved', 500_000, 100, 2);
    const result = summariseExpenses([pending, approved]);
    expect(result.recordedCount).toBe(1);
    expect(result.totalPaisa).toBe(500_000);
  });

  it('returns zero totals and count for an empty period', () => {
    expect(summariseExpenses([])).toMatchObject({ recordedCount: 0, totalPaisa: 0, records: [], approved: [] });
  });

  it('filters by inclusive report dates before applying the expense rules', async () => {
    await putOne('expenses', expense('exp_before', 'approved', 50_000, 99));
    await putOne('expenses', expense('exp_start', 'approved', 100_000, 100));
    await putOne('expenses', expense('exp_end', 'pending', 80_000, 200));
    await putOne('expenses', expense('exp_after', 'approved', 70_000, 201));

    const result = summariseExpenses(await expensesBetween(100, 200));
    expect(result.totalPaisa).toBe(100_000);
    expect(result.recordedCount).toBe(2);
    expect(result.records.map((row) => row.id).sort()).toEqual(['exp_end', 'exp_start']);
  });
});

describe('Daily Overview net revenue after returns', () => {
  it('does not change the engine netSales definition when there are no returns', () => {
    const result = summarise([invoice()], []);
    expect(result.netSalesPaisa).toBe(2_110_000);
    expect(result.netRevenuePaisa).toBe(2_110_000);
  });

  it('deducts a partial credit note once, not again for its refund payment', () => {
    const result = summarise([invoice()], [returned(110_000, 110_000)], [
      { method: 'cash', amountPaisa: 110_000, kind: 'refund' }
    ]);

    expect(result.grossSalesPaisa).toBe(2_110_000);
    expect(result.netSalesPaisa).toBe(2_110_000);
    expect(result.returnsNetPaisa).toBe(110_000);
    expect(result.netRevenuePaisa).toBe(2_000_000);
    expect(result.refundsPaisa).toBe(110_000);
  });

  it('deducts credit-only returns without inventing a refund payment', () => {
    const result = summarise([invoice()], [returned(110_000)]);
    expect(result.netRevenuePaisa).toBe(2_000_000);
    expect(result.refundsPaisa).toBe(0);
  });

  it('supports a full return and preserves invoice discounts', () => {
    const discounted = invoice({ discountPaisa: 10_000, totalPaisa: 2_100_000 });
    const partial = summarise([discounted], [returned(110_000)]);
    const full = summarise([discounted], [returned(2_100_000)]);

    expect(partial.netSalesPaisa).toBe(2_100_000);
    expect(partial.netRevenuePaisa).toBe(1_990_000);
    expect(full.netRevenuePaisa).toBe(0);
  });

  it('continues to exclude void invoices from net sales', () => {
    const result = summarise([invoice({ status: 'void' })], []);
    expect(result.invoiceCount).toBe(0);
    expect(result.netSalesPaisa).toBe(0);
  });
});

describe('remaining balance is not physical drawer cash', () => {
  it('uses all non-void sale methods and subtracts actual refund payments and approved expenses once', () => {
    const result = summarise([], [], [
      { method: 'cash', amountPaisa: 10_000, kind: 'sale' },
      { method: 'card', amountPaisa: 20_000, kind: 'sale' },
      { method: 'bank', amountPaisa: 30_000, kind: 'sale' },
      { method: 'online', amountPaisa: 40_000, kind: 'sale' },
      { method: 'cash', amountPaisa: 5_000, kind: 'refund' },
      { method: 'cash', amountPaisa: 1_000_000, kind: 'sale', voided: true },
      { method: 'cash', amountPaisa: 8_000, kind: 'purchase' }
    ]);
    const collectedMethods = Object.values(result.byMethod).reduce((sum, amount) => sum + amount, 0);

    expect(result.collectedPaisa).toBe(100_000);
    expect(collectedMethods).toBe(100_000);
    expect(result.refundsPaisa).toBe(5_000);
    expect(remainingBalancePaisa(result.collectedPaisa, result.refundsPaisa, 25_000)).toBe(70_000);
  });

  it('handles zero and negative balances without clamping', () => {
    expect(remainingBalancePaisa(0, 0, 0)).toBe(0);
    expect(remainingBalancePaisa(10_000, 20_000, 10_000)).toBe(-20_000);
  });
});
