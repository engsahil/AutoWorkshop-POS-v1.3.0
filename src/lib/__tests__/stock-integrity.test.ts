import { beforeEach, describe, expect, it } from 'vitest';
import { owner, resetWorkspace } from '../../test/workspace';
import { createPart } from '../repo';
import { sell } from '../transactions';
import { dbAll, dbGet } from '../db';
import type { Part, StockMove } from '../types';

let black: Part;
let white: Part;
let blue: Part;
beforeEach(async () => {
  await resetWorkspace();
  black = await createPart({ name: 'Product Black', sku: 'BLACK', qty: 154, pricePaisa: 100 }, owner);
  white = await createPart({ name: 'Product White', sku: 'WHITE', qty: 80, pricePaisa: 100 }, owner);
  blue = await createPart({ name: 'Product Blue', sku: 'BLUE', qty: 45, pricePaisa: 100 }, owner);
});
const sale = (part: Part, qty: number, opId: string) => ({
  customerId: null, vehicleId: null,
  lines: [{ kind: 'part' as const, refId: part.id, qty, ratePaisa: 100 }],
  payments: [], actor: owner, opId
});

describe('stock sale integrity', () => {
  it.each([[1, 153], [3, 151]])('deducts %i from 154 once, without touching other products', async (qty, expected) => {
    const invoice = await sell(sale(black, qty, 'stock-sale'));
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(expected);
    expect((await dbGet<Part>('parts', white.id))?.qty).toBe(80);
    expect((await dbGet<Part>('parts', blue.id))?.qty).toBe(45);
    const moves = (await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id);
    expect(moves.map(m => m.qty)).toEqual([-qty]);
  });
  it('serializes concurrent duplicate and independent submissions', async () => {
    const same = sale(black, 1, 'same');
    const [first, duplicate] = await Promise.all([sell(same), sell(same)]);
    expect(first.id).toBe(duplicate.id);
    await Promise.all(Array.from({ length: 10 }, (_, i) => sell(sale(black, 1, `independent-${i}`))));
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(143);
    const moves = (await dbAll<StockMove>('stockMoves')).filter(m => m.type === 'sale');
    expect(moves).toHaveLength(11);
    expect(moves.reduce((sum, m) => sum + m.qty, 0)).toBe(-11);
  });
});

describe('component stock counts', () => {
  it('preserves a newer sale on the untouched side during a one-sided count', async () => {
    const paired = await createPart({ name: 'Mirror', sku: 'MIR', pricePaisa: 100,
      pairMode: 'components', leftQty: 77, rightQty: 77 }, owner);
    await sell({ ...sale(paired, 1, 'side-sale'), lines: [{ kind: 'part', refId: paired.id, qty: 1, ratePaisa: 100, piece: 'left' }] });
    const { adjustStock } = await import('../repo');
    // The right-side physical count was entered in a dialog opened before the sale.
    // Omitting leftQty makes adjustStock read the latest left side inside its transaction.
    await adjustStock({ partId: paired.id, rightQty: 80, reason: 'Count right side' }, owner);
    expect(await dbGet<Part>('parts', paired.id)).toMatchObject({ leftQty: 76, rightQty: 80, qty: 156 });
  });

  it('records a component pair as two physical pieces, not a duplicated transaction', async () => {
    const paired = await createPart({ name: 'Paired mirror', sku: 'PAIR', pricePaisa: 100,
      pairMode: 'components', leftQty: 77, rightQty: 77 }, owner);
    const invoice = await sell({ ...sale(paired, 1, 'pair-sale'), lines: [{ kind: 'part', refId: paired.id, qty: 1, ratePaisa: 100, piece: 'pair' }] });
    expect(await dbGet<Part>('parts', paired.id)).toMatchObject({ leftQty: 76, rightQty: 76, qty: 152 });
    expect((await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id).map(m => m.qty)).toEqual([-2]);
  });

  it('deducts the sum of repeated invoice lines exactly once each', async () => {
    const input = sale(black, 1, 'multiple-lines');
    const invoice = await sell({ ...input, lines: [...input.lines, ...input.lines] });
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(152);
    expect((await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id).map(m => m.qty)).toEqual([-1, -1]);
  });
});

describe('sale evidence and stale counts', () => {
  it.each([
    { label: 'normal piece', pairMode: undefined, piece: undefined, expected: 153, move: -1 },
    { label: 'component pair', pairMode: 'components' as const, piece: 'pair' as const, expected: 152, move: -2 },
    { label: 'component left', pairMode: 'components' as const, piece: 'left' as const, expected: 153, move: -1 }
  ])('$label has one invoice line and one correctly sized movement', async ({ pairMode, piece, expected, move }) => {
    const part = pairMode ? await createPart({ name: 'Paired', sku: 'EVIDENCE', pricePaisa: 100,
      pairMode, leftQty: 77, rightQty: 77 }, owner) : black;
    const invoice = await sell({ ...sale(part, 1, `evidence-${piece ?? 'normal'}`),
      lines: [{ kind: 'part', refId: part.id, qty: 1, ratePaisa: 100, piece }] });
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.lines[0]).toMatchObject({ qty: 1, piece });
    const moves = (await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id);
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ qty: move, partId: part.id });
    expect((await dbGet<Part>('parts', part.id))?.qty).toBe(expected);
  });
  it('rejects a stale count for a side changed by a sale', async () => {
    const part = await createPart({ name: 'Paired', sku: 'STALE', pricePaisa: 100,
      pairMode: 'components', leftQty: 77, rightQty: 77 }, owner);
    await sell({ ...sale(part, 1, 'stale-side'), lines: [{ kind: 'part', refId: part.id, qty: 1, ratePaisa: 100, piece: 'left' }] });
    const { adjustStock } = await import('../repo');
    await expect(adjustStock({ partId: part.id, leftQty: 75, reason: 'Count', expectedSides: { leftQty: 77, rightQty: 77 } }, owner))
      .rejects.toThrow(/changed since/i);
    expect(await dbGet<Part>('parts', part.id)).toMatchObject({ leftQty: 76, rightQty: 77, qty: 153 });
  });
  it('invoice payments and repeated payment opId do not deduct inventory again', async () => {
    const invoice = await sell(sale(black, 1, 'payment-sale'));
    const { payInvoice } = await import('../transactions');
    await payInvoice(invoice.id, [{ method: 'cash', amountPaisa: 100 }], owner, 'payment-op');
    await payInvoice(invoice.id, [{ method: 'cash', amountPaisa: 100 }], owner, 'payment-op');
    expect((await dbGet<Part>('parts', black.id))?.qty).toBe(153);
    expect((await dbAll<StockMove>('stockMoves')).filter(m => m.refId === invoice.id).map(m => m.qty)).toEqual([-1]);
  });
});

describe('tracking mode protection', () => {
  it('prevents reinterpreting existing stock and invoice history as paired stock', async () => {
    const { updatePart } = await import('../repo');
    await expect(updatePart(black.id, { pairMode: 'components' }, owner)).rejects.toThrow(/tracking mode/i);
    expect(await dbGet<Part>('parts', black.id)).toEqual(black);
    const empty = await createPart({ name: 'Empty', sku: 'EMPTY', qty: 0, pricePaisa: 100 }, owner);
    expect(await updatePart(empty.id, { pairMode: 'components' }, owner)).toMatchObject({ qty: 0, leftQty: 0, rightQty: 0 });
  });
});
