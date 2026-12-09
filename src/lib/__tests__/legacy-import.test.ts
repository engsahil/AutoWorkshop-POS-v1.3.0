import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace, owner } from '../../test/workspace';
import { applyLegacyImport, parseLegacyDate, parseLegacyJson, parseLegacySql } from '../legacyImport';
import { dbAll, dbGet } from '../db';
import type { Customer, Invoice, Part, Payment, Purchase } from '../types';

const LEGACY = JSON.stringify({
  customers: [{ Name: 'Imran Khan', Mobile: '0300-1234567', Address: 'Gulberg' }],
  suppliers: [{ supplierName: 'Parts Hub', phone: '042-1112223' }],
  products: [
    { 'Product Name': 'Side Mirror', SKU: 'mir-9', Stock: 4, 'Sale Price': 2500.5, Cost: 1200, Category: 'Body', Unit: 'pcs' },
    { 'Item Name': 'Paid Widget', Code: 'W-1', quantity: 1, pricePaisa: 12_345 }
  ],
  sales: [{
    'Invoice No': 'A-100', Date: '2025-12-01', Customer: 'Imran Khan', Total: 5000, Paid: 2000,
    items: [{ 'Item Name': 'Side Mirror', Qty: 2, Price: 2500 }]
  }],
  purchases: [{
    'Bill No': 'P-9', Date: '20/11/2025', Supplier: 'Parts Hub', Total: 1000,
    items: [{ Item: 'Side Mirror', Qty: 1, Price: 1000 }]
  }],
  payments: [{ Amount: 500, Date: '2025-12-02', Method: 'bank', Reference: 'TX-1' }],
  expenses: [{ description: 'Rent', amount: 9000 }]
});

describe('legacy JSON import', () => {
  beforeEach(async () => {
    await resetWorkspace();
  });

  it('maps common field names, converts rupees to paisa and flags unknown sections', async () => {
    const preview = await parseLegacyJson(LEGACY, 'shop.json');
    expect(preview.ok).toBe(true);
    expect(preview.format).toBe('legacy-json');
    expect(preview.issues.some((i) => i.level === 'warning' && /expenses/.test(i.message))).toBe(true);

    expect(preview.data.customers[0]).toMatchObject({ name: 'Imran Khan', phone: '0300-1234567' });
    expect(preview.data.parts[0]).toMatchObject({ sku: 'MIR-9', pricePaisa: 250_050, costPaisa: 120_000, qty: 4 });
    expect(preview.data.parts[1].pricePaisa).toBe(12_345); // explicit paisa field is not multiplied
    expect(preview.data.invoices[0]).toMatchObject({ number: 'A-100', totalPaisa: 500_000, paidPaisa: 200_000, customerName: 'Imran Khan' });
    expect(preview.data.invoices[0].date).toBe(new Date(2025, 11, 1, 12).getTime());
    expect(preview.data.purchases[0].date).toBe(new Date(2025, 10, 20, 12).getTime());
    expect(preview.data.payments[0]).toMatchObject({ amountPaisa: 50_000, method: 'bank', reference: 'TX-1' });
  });

  it('writes everything in one transaction and reports verification', async () => {
    const preview = await parseLegacyJson(LEGACY, 'shop.json');
    const report = await applyLegacyImport(preview, owner);

    expect(report.imported).toMatchObject({ customers: 1, suppliers: 1, parts: 2, invoices: 1, purchases: 1, payments: 1 });
    expect(report.verified.every((v) => v.ok)).toBe(true);
    expect(report.verified.map((v) => v.record)).toEqual(
      expect.arrayContaining(['invoice_totals', 'inventory_quantities', 'payment_total', 'relationships', 'customer_balances'])
    );

    const customers = await dbAll<Customer>('customers');
    expect(customers).toHaveLength(1);
    expect(customers[0].balancePaisa).toBe(300_000); // unpaid part of A-100

    const part = await dbGet<Part>('parts', (await dbAll<Part>('parts')).find((p) => p.sku === 'MIR-9')!.id);
    expect(part).toMatchObject({ name: 'Side Mirror', pricePaisa: 250_050, qty: 4, unit: 'pcs' });

    const invoices = await dbAll<Invoice>('invoices');
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ number: 'A-100', totalPaisa: 500_000, paidPaisa: 200_000, duePaisa: 300_000 });
    expect(invoices[0].lines[0]).toMatchObject({ name: 'Side Mirror', qty: 2, ratePaisa: 250_000 });

    const payments = await dbAll<Payment>('payments');
    expect(payments).toHaveLength(2); // invoice settlement + standalone receipt
    expect(payments.reduce((a, p) => a + p.amountPaisa, 0)).toBe(250_000);

    const purchases = await dbAll<Purchase>('purchases');
    expect(purchases[0]).toMatchObject({ number: 'P-9', status: 'received', totalPaisa: 100_000 });
  });

  it('reconciles an invoice-level discount and tax from the document total', async () => {
    const preview = await parseLegacyJson(JSON.stringify({
      invoices: [{
        'Invoice No': 'D-1', Total: 950, Tax: 50, Paid: 0,
        items: [{ Item: 'Seat cover', Qty: 1, Price: 1000 }]
      }]
    }), 'discount.json');

    expect(preview.data.invoices[0]).toMatchObject({
      totalPaisa: 95_000, taxPaisa: 5_000, discountPaisa: 10_000
    });

    const report = await applyLegacyImport(preview, owner);
    expect(report.verified.find((v) => v.record === 'invoice_totals')?.ok).toBe(true);
    const stored = (await dbAll<Invoice>('invoices'))[0];
    expect(stored).toMatchObject({ subtotalPaisa: 100_000, discountPaisa: 10_000, taxPaisa: 5_000, totalPaisa: 95_000 });
  });

  it('lists source fields it does not map instead of dropping them silently', async () => {
    const preview = await parseLegacyJson(JSON.stringify({
      parts: [{ 'Part Name': 'Horn', SKU: 'HRN-1', Price: 500, Colour: 'Black', Weight: 1.2 }]
    }), 'fields.json');
    const warning = preview.issues.find((i) => /Fields not imported/.test(i.message));
    expect(warning?.message).toMatch(/parts\.Colour/);
    expect(warning?.message).toMatch(/parts\.Weight/);
  });

  it('recognises a repeat of the same file and skips duplicates', async () => {
    const first = await parseLegacyJson(LEGACY, 'shop.json');
    expect(first.alreadyImported).toBe(false);
    await applyLegacyImport(first, owner);

    const again = await parseLegacyJson(LEGACY, 'shop.json');
    expect(again.alreadyImported).toBe(true);
    expect(again.entities.find((e) => e.entity === 'parts')?.duplicates).toBe(2);
    expect(again.entities.find((e) => e.entity === 'parts')?.willImport).toBe(0);
    expect(again.entities.every((e) => e.willImport === 0)).toBe(true);

    const second = await applyLegacyImport(again, owner);
    // Nothing new is written: every record is matched and skipped.
    expect(second.imported).toEqual({ customers: 0, suppliers: 0, parts: 0, invoices: 0, purchases: 0, payments: 0 });
    expect(second.skipped.parts).toBe(2);
    expect(await dbAll<Part>('parts')).toHaveLength(2);
  });

  it('detects arrays of parts and rejects unusable files', async () => {
    const arrayPreview = await parseLegacyJson(JSON.stringify([
      { 'Part Name': 'Oil Filter', 'Item Code': 'OF-1', Quantity: 6, Price: 450 }
    ]), 'parts.json');
    expect(arrayPreview.ok).toBe(true);
    expect(arrayPreview.data.parts[0]).toMatchObject({ name: 'Oil Filter', sku: 'OF-1', qty: 6, pricePaisa: 45_000 });

    const broken = await parseLegacyJson('{not json', 'broken.json');
    expect(broken.ok).toBe(false);
    expect(broken.issues[0].message).toMatch(/valid JSON/);

    const nothing = await parseLegacyJson(JSON.stringify({ foo: [1, 2, 3] }), 'odd.json');
    expect(nothing.ok).toBe(false);
    expect(nothing.issues.some((i) => i.level === 'error')).toBe(true);

    const backup = await parseLegacyJson(JSON.stringify({ format: 'servixa-backup', data: {} }), 'backup.json');
    expect(backup.format).toBe('servixa-backup');
    expect(backup.ok).toBe(false);
  });

  it('reads the INSERT subset of a SQL dump without executing anything', async () => {
    const dump = `
-- MySQL dump 10.13
CREATE TABLE \`tbl_parts\` (id int, part_name varchar(80));
INSERT INTO \`tbl_parts\` (\`part_name\`, \`sku\`, \`stock\`, \`sale_price\`, \`cost_price\`) VALUES
  ('Oil Filter', 'OF-2', 5, 450.5, 300),
  ('Brake "Pad"', 'BP-2', 2, 900, 600);
INSERT INTO customers (name, mobile, address) VALUES ('Zara, "Z"', '0300-1', 'Lahore');
INSERT INTO invoice_items (invoice_id, part_id, qty) VALUES (1, 2, 3);
`;
    const preview = await parseLegacySql(dump, 'dump.sql');
    expect(preview.format).toBe('legacy-sql');
    expect(preview.ok).toBe(true);
    expect(preview.data.parts).toHaveLength(2);
    expect(preview.data.parts[0]).toMatchObject({ name: 'Oil Filter', sku: 'OF-2', qty: 5, pricePaisa: 45_050, costPaisa: 30_000 });
    expect(preview.data.parts[1].name).toBe('Brake "Pad"');
    expect(preview.data.customers[0]).toMatchObject({ name: 'Zara, "Z"', phone: '0300-1' });
    expect(preview.issues.some((i) => /invoice_items/.test(i.message))).toBe(true);

    const report = await applyLegacyImport(preview, owner);
    expect(report.imported.parts).toBe(2);
    expect(await dbAll<Part>('parts')).toHaveLength(2);

    const empty = await parseLegacySql('CREATE TABLE x (id int);', 'schema.sql');
    expect(empty.ok).toBe(false);
  });

  it('parses the date formats found in workshop exports', () => {
    expect(parseLegacyDate('2025-12-01')).toBe(new Date(2025, 11, 1, 12).getTime());
    expect(parseLegacyDate('01/12/2025')).toBe(new Date(2025, 11, 1, 12).getTime());
    expect(parseLegacyDate(1_765_000_000_000)).toBe(1_765_000_000_000);
    expect(parseLegacyDate(1_765_000_000)).toBe(1_765_000_000_000); // seconds → ms
    expect(parseLegacyDate(null)).toBeGreaterThan(0);
  });
});
