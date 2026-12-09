import { describe, it, expect } from 'vitest';
import { filterItemSales, invoiceStats, itemSales, lineUnit, sortItemSales } from '../itemSales';
import type { Invoice, LineItem } from '../types';

const line = (patch: Partial<LineItem> & { name: string }): LineItem => ({
  id: `ln_${patch.name}`, kind: 'part', refId: patch.name.toLowerCase(), qty: 1,
  ratePaisa: 10_000, discountPaisa: 0, taxRate: 0, taxPaisa: 0, totalPaisa: 10_000, costPaisa: 4_000, ...patch
});

const invoice = (patch: Partial<Invoice> & { id: string; lines: LineItem[] }): Invoice => ({
  createdAt: 0, updatedAt: 0, number: `INV-${patch.id}`, type: 'pos', customerId: null,
  vehicleId: null, jobCardId: null, date: 0,
  subtotalPaisa: patch.lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0),
  discountPaisa: 0, taxPaisa: 0,
  totalPaisa: patch.lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0),
  paidPaisa: 0, duePaisa: 0, paymentStatus: 'unpaid', status: 'completed', shiftId: null, createdBy: 'x',
  ...patch
});

describe('itemSales', () => {
  const invoices: Invoice[] = [
    invoice({
      id: 'a',
      lines: [
        line({ name: 'Brake pad set', refId: 'p1', qty: 2, ratePaisa: 50_000, costPaisa: 20_000 }),
        line({ name: 'Wheel alignment', refId: 's1', kind: 'service', qty: 1, ratePaisa: 30_000 })
      ]
    }),
    invoice({
      id: 'b',
      lines: [
        line({ name: 'Brake pad set', refId: 'p1', qty: 1, ratePaisa: 50_000, costPaisa: 20_000 }),
        line({ name: 'Oil change', refId: 'l1', kind: 'labor', qty: 1, ratePaisa: 5_000 })
      ]
    }),
    invoice({ id: 'void', status: 'void', lines: [line({ name: 'Brake pad set', refId: 'p1', qty: 9 })] })
  ];

  it('groups part lines by catalogue item and ignores voided invoices', () => {
    const result = itemSales(invoices);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      refId: 'p1', name: 'Brake pad set', qty: 3, grossPaisa: 150_000,
      revenuePaisa: 150_000, costPaisa: 60_000, invoiceCount: 2
    });
    expect(result.totals).toMatchObject({ qty: 3, distinctProducts: 1, lineCount: 2 });
  });

  it('can include services and labour', () => {
    const all = itemSales(invoices, 'all');
    expect(all.rows.map((r) => r.name)).toEqual(expect.arrayContaining(['Wheel alignment', 'Oil change']));
    expect(all.totals.distinctProducts).toBe(3); // p1, s1 and l1
  });

  it('allocates an invoice discount proportionally so revenue equals net sales', () => {
    const discounted = invoice({
      id: 'c', discountPaisa: 10_000,
      lines: [
        line({ name: 'Battery', refId: 'p2', qty: 1, ratePaisa: 80_000 }),
        line({ name: 'Bulb', refId: 'p3', qty: 2, ratePaisa: 10_000 })
      ]
    });
    const result = itemSales([discounted]);
    expect(result.totals.revenuePaisa).toBe(90_000);
    const battery = result.rows.find((r) => r.refId === 'p2');
    const bulbs = result.rows.find((r) => r.refId === 'p3');
    expect(battery?.revenuePaisa).toBe(72_000);
    expect(bulbs?.revenuePaisa).toBe(18_000);
    expect(battery?.grossPaisa).toBe(80_000);
  });

  it('keeps pair and piece sales of the same product separate rows', () => {
    const result = itemSales([
      invoice({
        id: 'p',
        lines: [
          line({ name: 'Footrest (pair)', refId: 'p4', piece: 'pair', qty: 1 }),
          line({ name: 'Footrest (left)', refId: 'p4', piece: 'left', qty: 2 })
        ]
      })
    ]);
    expect(result.rows).toHaveLength(2);
    expect(result.totals.distinctProducts).toBe(1);
    expect(result.rows.find((r) => r.piece === 'left')?.qty).toBe(2);
  });

  it('sorts and searches rows without changing the source array', () => {
    const { rows } = itemSales(invoices, 'all');
    const sorted = sortItemSales(rows, 'revenue', 'desc');
    expect(sorted[0].name).toBe('Brake pad set');
    expect(sortItemSales(rows, 'name', 'asc')[0].name).toBe('Brake pad set');
    expect(filterItemSales(sorted, 'brake pad')).toHaveLength(1);
    expect(filterItemSales(sorted, 'pad brake')).toHaveLength(1);
    expect(filterItemSales(sorted, 'nothing here')).toHaveLength(0);
    expect(filterItemSales(sorted, '  ')).toHaveLength(rows.length);
  });
});

describe('invoiceStats and lineUnit', () => {
  const inv = invoice({
    id: 'x',
    lines: [
      line({ name: 'Mirror (pair)', piece: 'pair', qty: 1 }),
      line({ name: 'Mirror (left)', piece: 'left', qty: 2 }),
      line({ name: 'Fitting', kind: 'service', qty: 1 })
    ]
  });

  it('counts distinct products separately from lines', () => {
    expect(invoiceStats(inv)).toMatchObject({ distinctProducts: 3, totalQty: 4, partLines: 2, serviceLines: 1 });
  });

  it('describes the sold unit only for parts', () => {
    expect(lineUnit(inv.lines[0])).toBe('pair');
    expect(lineUnit(inv.lines[1])).toBe('pc');
    expect(lineUnit(inv.lines[2])).toBe('');
    expect(lineUnit(line({ name: 'Legacy part' }))).toBe('');
  });
});
