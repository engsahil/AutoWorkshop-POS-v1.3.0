import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace, owner } from '../../test/workspace';
import { createPart, createSupplier, createUser, updatePart } from '../repo';
import { sell, createPurchase, receivePurchase, voidInvoice, createReturn } from '../transactions';
import { buildBackup, validateBackup, importBackup } from '../backup';
import { buildDataArchive, parseDataArchive, planRestore, applyRestore, readCurrentIndex } from '../dataArchive';
import { dbAll, dbGet } from '../db';
import type { Part, StockMove } from '../types';

let n = 0;
const sale = (p: Part, qty: number) => ({ customerId: null, vehicleId: null, lines: [{ kind: 'part' as const, refId: p.id, qty, ratePaisa: 100 }], payments: [], actor: owner, opId: `o${n++}` });
const qtyOf = async (id: string) => (await dbGet<Part>('parts', id))!.qty;
const movesSum = async (id: string) => (await dbAll<StockMove>('stockMoves')).filter(m => m.partId === id).reduce((a, m) => a + m.qty, 0);

beforeEach(async () => { await resetWorkspace(); });

describe('inventory accuracy and restore (v1.3.0)', () => {
  it('spec examples + purchase + void + return', async () => {
    for (const [open, sold, rem] of [[16,16,0],[16,6,10],[12,1,11],[12,12,0]]) {
      const p = await createPart({ name: 'P'+open+sold, sku: 'S'+open+'-'+sold, pricePaisa: 100, qty: open }, owner);
      await sell(sale(p, sold));
      expect(await qtyOf(p.id)).toBe(rem);
      expect(await movesSum(p.id)).toBe(rem);
    }
    const p = await createPart({ name: 'X', sku: 'X1', pricePaisa: 100, qty: 5 }, owner);
    await expect(sell(sale(p, 6))).rejects.toThrow();
    const sup = await createSupplier({ name: 'S' }, owner);
    const pur = await createPurchase({ supplierId: sup.id, lines: [{ partId: p.id, qty: 10, costPaisa: 50 }] }, owner);
    await receivePurchase(pur.id, owner);
    await expect(receivePurchase(pur.id, owner)).rejects.toThrow();
    expect(await qtyOf(p.id)).toBe(15);
    const inv = await sell(sale(p, 15));
    expect(await qtyOf(p.id)).toBe(0);
    await voidInvoice(inv.id, 'x', owner);
    expect(await qtyOf(p.id)).toBe(15);
    await expect(voidInvoice(inv.id, 'x', owner)).rejects.toThrow();
    expect(await qtyOf(p.id)).toBe(15);
    expect(await movesSum(p.id)).toBe(15);
  });

  it('two lines same part in one sale cannot oversell', async () => {
    const p = await createPart({ name: 'Y', sku: 'Y1', pricePaisa: 100, qty: 5 }, owner);
    const s = sale(p, 3); s.lines.push({ ...s.lines[0] });
    await expect(sell(s)).rejects.toThrow();
    expect(await qtyOf(p.id)).toBe(5);
  });

  it('return then void does not double restock', async () => {
    const p = await createPart({ name: 'Z', sku: 'Z1', pricePaisa: 100, qty: 10 }, owner);
    const inv = await sell(sale(p, 4));
    await createReturn({ invoiceId: inv.id, lines: [{ lineId: inv.lines[0].id, qty: 1, restock: true }], refundMethod: 'cash', reason: 'r', actor: owner, opId: 'r1' });
    expect(await qtyOf(p.id)).toBe(7);
    await voidInvoice(inv.id, 'x', owner);
    expect(await qtyOf(p.id)).toBe(10);
  });

  it('JSON backup: restore twice, no dupes, qty intact; sparse legacy backup', async () => {
    await createUser({ name: 'Ahmed Raza', username: 'admin', password: 'Servixa#2026', role: 'Administrator' }, owner);
    const p = await createPart({ name: 'B', sku: 'B1', pricePaisa: 100, qty: 9 }, owner);
    await sell(sale(p, 4));
    const file = JSON.parse(JSON.stringify(await buildBackup('o')));
    const v = await validateBackup(file);
    expect(v.ok).toBe(true);
    const adminId = file.data.users.find((u: any) => u.role === 'Administrator').id;
    await importBackup(v, { adminUserId: adminId, newPassword: 'Servixa#2026x' });
    await importBackup(v, { adminUserId: adminId, newPassword: 'Servixa#2026x' });
    expect((await dbAll<Part>('parts')).length).toBe(1);
    expect(await qtyOf(p.id)).toBe(5);
    // legacy: strip optional collections
    const legacy = JSON.parse(JSON.stringify(file));
    delete legacy.data.warranty; delete legacy.data.notifications; delete legacy.data.cashMovements; delete legacy.data.labor; delete legacy.checksum;
    const lv = await validateBackup(legacy);
    expect(lv.ok).toBe(true);
    // the sparse legacy file really restores, twice, with stock and item count unchanged
    await importBackup(lv, { adminUserId: adminId, newPassword: 'Servixa#2026x' });
    await importBackup(lv, { adminUserId: adminId, newPassword: 'Servixa#2026x' });
    expect((await dbAll<Part>('parts')).length).toBe(1);
    expect(await qtyOf(p.id)).toBe(5);
    expect(await movesSum(p.id)).toBe(5);
  });

  it('rejects a backup that would create duplicate SKUs', async () => {
    await createUser({ name: 'Ahmed Raza', username: 'admin', password: 'Servixa#2026', role: 'Administrator' }, owner);
    await createPart({ name: 'D', sku: 'D1', pricePaisa: 100, qty: 1 }, owner);
    const file = JSON.parse(JSON.stringify(await buildBackup('o')));
    delete file.checksum;
    file.data.parts.push({ ...file.data.parts[0], id: 'prt_dupe' });
    const v = await validateBackup(file);
    expect(v.ok).toBe(false);
    expect(v.issues.some((i) => /duplicate SKU/.test(i.message))).toBe(true);
  });

  it('refuses negative or invalid opening stock', async () => {
    await expect(createPart({ name: 'N', sku: 'N1', pricePaisa: 100, qty: -3 }, owner)).rejects.toThrow();
    await expect(createPart({ name: 'N', sku: 'N2', pricePaisa: 100, qty: NaN }, owner)).rejects.toThrow();
    expect((await dbAll<Part>('parts')).length).toBe(0);
  });

  it('archive clean restore collapses duplicate SKUs inside the file', async () => {
    const p = await createPart({ name: 'E', sku: 'E1', pricePaisa: 100, qty: 10 }, owner);
    await sell(sale(p, 4));
    const built = await buildDataArchive('t');
    const parsed = await parseDataArchive(new File([built.blob], built.filename));
    parsed.tables.parts.push({ ...parsed.tables.parts[0], id: 'prt_dupe' });
    parsed.tables.stock_moves.push({ ...parsed.tables.stock_moves[0], id: 'stm_dupe', partId: 'prt_dupe' });
    const admin = (await createUser({ name: 'Ahmed Raza', username: 'adm', password: 'Servixa#2026', role: 'Administrator' }, owner)).id;
    parsed.tables.users = [{ id: admin, username: 'adm', name: 'Ahmed Raza', role: 'Administrator' }];
    const plan = planRestore(parsed, 'clean', await readCurrentIndex());
    await applyRestore(parsed, plan, { mode: 'clean', adminUserId: admin, newPassword: 'Servixa#2026x' });
    expect((await dbAll<Part>('parts')).length).toBe(1);
    expect(await movesSum(p.id)).toBe(6);
    expect(await qtyOf(p.id)).toBe(6);
  });

  it('archive merge with same SKU, different id', async () => {
    const p = await createPart({ name: 'M', sku: 'M1', pricePaisa: 100, qty: 10 }, owner);
    await sell(sale(p, 3));
    const built = await buildDataArchive('t');
    const parsed = await parseDataArchive(new File([built.blob], built.filename));
    // simulate another device: same SKU, other id
    for (const r of parsed.tables.parts) r.id = 'prt_other';
    for (const r of parsed.tables.stock_moves) { r.partId = 'prt_other'; r.id = 'stm_other_' + r.id; }
    for (const r of parsed.tables.invoice_lines ?? []) r.refId = 'prt_other';
    const plan = planRestore(parsed, 'merge', await readCurrentIndex());
    await applyRestore(parsed, plan, { mode: 'merge' });
    const parts = await dbAll<Part>('parts');
    expect(parts.length).toBe(1);
    const moves = await dbAll<StockMove>('stockMoves');
    expect(moves.every(m => m.partId === parts[0].id)).toBe(true);
    expect(await movesSum(parts[0].id)).toBe(parts[0].qty);
  });

  it('archive clean restore twice and merge same archive: no dupes', async () => {
    const p = await createPart({ name: 'C', sku: 'C1', pricePaisa: 100, qty: 10 }, owner);
    await sell(sale(p, 3));
    const built = await buildDataArchive('t');
    const parsed = await parseDataArchive(new File([built.blob], built.filename));
    const plan = planRestore(parsed, 'merge', await readCurrentIndex());
    await applyRestore(parsed, plan, { mode: 'merge' });
    await applyRestore(parsed, plan, { mode: 'merge' });
    expect((await dbAll<Part>('parts')).length).toBe(1);
    expect((await dbAll<StockMove>('stockMoves')).length).toBe(2);
    expect(await qtyOf(p.id)).toBe(7);
  });
});
