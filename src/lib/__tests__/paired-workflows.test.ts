import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace, owner } from '../../test/workspace';
import { createCustomer, createPart, createSupplier, createVehicle } from '../repo';
import {
  computeInvoice, createJobCard, createPurchase, createReturn, invoiceJobCard,
  receivePurchase, sell, voidInvoice
} from '../transactions';
import { dbGet, dbAll } from '../db';
import { components, lineName, restock } from '../paired';
import type { Customer, Invoice, Part, Supplier, Vehicle } from '../types';

let mirror: Part;

beforeEach(async () => {
  await resetWorkspace();
  mirror = await createPart({
    name: 'Side Mirror', sku: 'MIR-PAIR', costPaisa: 100_000, pricePaisa: 200_000,
    piecePricePaisa: 120_000, qty: 10, unit: 'pair', pairMode: 'fraction', pairLabel: 'mirror'
  }, owner);
});

const cashFor = (lines: Parameters<typeof computeInvoice>[0]) => {
  const total = computeInvoice(lines).totalPaisa;
  return [{ method: 'cash' as const, amountPaisa: total }];
};

describe('paired sales, voids and returns', () => {
  it('sells a pair and a left piece from fractional stock in one invoice', async () => {
    const lines = [
      { kind: 'part' as const, refId: mirror.id, name: mirror.name, qty: 1, ratePaisa: 200_000, taxRate: 0, piece: 'pair' as const },
      { kind: 'part' as const, refId: mirror.id, name: mirror.name, qty: 1, ratePaisa: 120_000, taxRate: 0, piece: 'left' as const }
    ];
    const invoice = await sell({
      customerId: null, vehicleId: null, lines, payments: cashFor(lines), actor: owner, opId: 'op-pair-sale'
    });

    expect(invoice.totalPaisa).toBe(320_000);
    expect(invoice.lines[0].name).toBe('Side Mirror (pair)');
    expect(invoice.lines[1].name).toBe('Side Mirror (left)');
    expect(invoice.lines[1].piece).toBe('left');

    const stock = await dbGet<Part>('parts', mirror.id);
    expect(stock?.qty).toBe(8.5); // 10 − 1 pair − 1 piece (half pair)
    expect((await dbAll('stockMoves' as never) as { piece?: string }[]).filter((m) => m.piece).length).toBe(2);
  });

  it('restores exactly what was sold when the invoice is voided', async () => {
    const lines = [
      { kind: 'part' as const, refId: mirror.id, name: mirror.name, qty: 1, ratePaisa: 120_000, taxRate: 0, piece: 'right' as const }
    ];
    const invoice = await sell({
      customerId: null, vehicleId: null, lines, payments: cashFor(lines), actor: owner, opId: 'op-pair-void-sale'
    });
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(9.5);

    await voidInvoice(invoice.id, 'Customer cancelled', owner);
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(10);
  });

  it('restocks a returned piece and refunds the piece price', async () => {
    const lines = [
      { kind: 'part' as const, refId: mirror.id, name: mirror.name, qty: 2, ratePaisa: 120_000, taxRate: 0, piece: 'left' as const }
    ];
    const invoice = await sell({
      customerId: null, vehicleId: null, lines, payments: cashFor(lines), actor: owner, opId: 'op-pair-return-sale'
    });
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(9);

    const doc = await createReturn({
      invoiceId: invoice.id,
      lines: [{ lineId: invoice.lines[0].id, qty: 1, restock: true }],
      refundMethod: 'cash',
      reason: 'Wrong side fitted',
      actor: owner,
      opId: 'op-pair-return'
    });

    expect(doc.totalPaisa).toBe(120_000);
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(9.5);
  });

  it('refuses to sell more pieces than are on hand without changing stock', async () => {
    const lines = [
      { kind: 'part' as const, refId: mirror.id, name: mirror.name, qty: 21, ratePaisa: 200_000, taxRate: 0, piece: 'pair' as const }
    ];
    await expect(sell({
      customerId: null, vehicleId: null, lines, payments: cashFor(lines), actor: owner, opId: 'op-pair-over'
    })).rejects.toThrow(/Insufficient stock|pairs available/i);
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(10);
  });

  it('adds received left pieces as half pairs', async () => {
    const supplier: Supplier = await createSupplier({ name: 'Mirror House' }, owner);
    const purchase = await createPurchase({
      supplierId: supplier.id,
      lines: [{ partId: mirror.id, name: mirror.name, sku: mirror.sku, qty: 3, costPaisa: 90_000, piece: 'left' }]
    }, owner);
    await receivePurchase(purchase.id, owner);

    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(11.5);
  });
});

describe('job cards with paired stock', () => {
  it('deducts the chosen piece when the job is invoiced', async () => {
    const customer: Customer = await createCustomer({ name: 'Nadia Iqbal', phone: '0300-7778899' }, owner);
    const vehicle: Vehicle = await createVehicle({ customerId: customer.id, regNo: 'LEB-9090', make: 'Kia', model: 'Sportage' }, owner);
    const job = await createJobCard({
      customerId: customer.id,
      vehicleId: vehicle.id,
      complaint: 'Replace right mirror',
      priority: 'normal',
      lines: [{
        id: 'jl-pair', kind: 'part', refId: mirror.id, name: lineName(mirror, 'right'),
        qty: 1, ratePaisa: 120_000, taxRate: 0, piece: 'right'
      }]
    }, owner);

    const invoice = await invoiceJobCard(job.id, [{ method: 'cash', amountPaisa: 120_000 }], 0, owner, 'op-job-pair');
    expect(invoice.totalPaisa).toBe(120_000);
    expect(invoice.lines[0]).toMatchObject({ piece: 'right', name: 'Side Mirror (right)' });
    expect((await dbGet<Part>('parts', mirror.id))?.qty).toBe(9.5);
  });
});

describe('component stock workflows', () => {
  it('deducts left and right independently and restocks the same side', async () => {
    const part = await createPart({
      name: 'Footrest', sku: 'FTR-1', costPaisa: 50_000, pricePaisa: 140_000,
      qty: 8, leftQty: 5, rightQty: 3, unit: 'pcs', pairMode: 'components'
    }, owner);
    expect(components(part)).toEqual({ left: 5, right: 3 });

    const lines = [
      { kind: 'part' as const, refId: part.id, name: part.name, qty: 2, ratePaisa: 70_000, taxRate: 0, piece: 'left' as const }
    ];
    const invoice = await sell({
      customerId: null, vehicleId: null, lines, payments: cashFor(lines), actor: owner, opId: 'op-comp-sale'
    });
    expect(components((await dbGet<Part>('parts', part.id))!)).toEqual({ left: 3, right: 3 });

    await voidInvoice(invoice.id, 'Duplicate sale', owner);
    expect(components((await dbGet<Part>('parts', part.id))!)).toEqual({ left: 5, right: 3 });
  });

  it('uses the shared restock helper symmetrically', () => {
    const part: Part = {
      id: 'x', createdAt: 0, updatedAt: 0, sku: 'X', name: 'X', category: 'X', costPaisa: 0,
      pricePaisa: 0, qty: 4, reorderLevel: 0, unit: 'pcs', taxRate: 0, archived: false,
      pairMode: 'components', leftQty: 2, rightQty: 2
    };
    expect(components(restock(part, 2, 'left'))).toEqual({ left: 4, right: 2 });
    expect(components(restock(part, 1, 'pair'))).toEqual({ left: 3, right: 3 });
  });
});
