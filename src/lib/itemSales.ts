/**
 * Item-wise sales and invoice line statistics (v1.1.3, extended for v1.2.0).
 *
 * Definitions kept identical to analytics.ts so the Analytics table, Reports
 * and the invoice list all reconcile with the headline figures:
 *
 *  line gross      qty × rate − line discount            (pre-tax)
 *  line net        line gross × (subtotal − invoice discount) / subtotal
 *  item revenue    Σ line net for completed invoices      → sums to `netSalesPaisa`
 *
 * Invoice-level discounts are allocated proportionally, so the item table and
 * the sales summary can never disagree. Returns are reported separately by the
 * summary; they are not silently subtracted from item quantities here, so a
 * return cannot hide a sale that actually happened in the period.
 *
 * Since v1.2.0 the sales reports cover **every** billed line — spare parts,
 * workshop services and labour — with the item type, the unit selling price
 * as billed and the invoice references behind each row. Callers pass kind
 * 'all' for complete item-wise reporting; the default stays 'part' only for
 * compatibility with older part-only call sites.
 */
import type { Invoice, LineItem, Piece } from './types';

/** Item category/type label shown in the item-wise sales reports. */
export type ItemKindLabel = 'Spare Part' | 'Service' | 'Labour';

export function itemKindLabel(kind: LineItem['kind']): ItemKindLabel {
  return kind === 'part' ? 'Spare Part' : kind === 'service' ? 'Service' : 'Labour';
}

export interface ItemSalesRow {
  /** Stable grouping key: ref id + piece for catalogue items, name otherwise. */
  key: string;
  refId?: string;
  kind: LineItem['kind'];
  /** Item category/type: Spare Part, Service or Labour. */
  typeLabel: ItemKindLabel;
  name: string;
  piece?: Piece;
  qty: number;
  /** Quantity-weighted average unit selling price as billed (invoice line rate). */
  unitPaisa: number;
  /** Pre-tax value after line and allocated invoice discounts. */
  revenuePaisa: number;
  /** Gross line value before discounts — useful for "list price" reporting. */
  grossPaisa: number;
  costPaisa: number;
  invoiceCount: number;
  /** Invoice numbers (transaction references) of every sale behind this row. */
  invoiceNumbers: string[];
}

export interface ItemSalesTotals {
  qty: number;
  revenuePaisa: number;
  grossPaisa: number;
  distinctProducts: number;
  lineCount: number;
}

export interface ItemSalesResult {
  rows: ItemSalesRow[];
  totals: ItemSalesTotals;
}

/**
 * Allocates an invoice-level discount across its lines so the parts always add
 * back up to `subtotal − invoice discount`, to the paisa.
 *
 * Rounding each share independently leaves a residual of a paisa or two (a
 * report could read 349,999.99 against a 350,000.00 invoice). The residual is
 * therefore given to the lines with the largest remainder, which keeps every
 * share within one paisa of its proportional value and makes the item-wise
 * totals reconcile exactly with the sales summary.
 */
export function allocateInvoiceDiscount(inv: Invoice): Map<string, number> {
  const shares = new Map<string, number>();
  const grosses = inv.lines.map((l) => Math.max(0, l.ratePaisa * l.qty - l.discountPaisa));
  const subtotal = grosses.reduce((a, g) => a + g, 0);
  const discount = Math.min(Math.max(0, Math.round(inv.discountPaisa || 0)), subtotal);
  if (subtotal <= 0) {
    for (const l of inv.lines) shares.set(l.id, 0);
    return shares;
  }
  // Planned shares are the gross values scaled by (subtotal − discount) / subtotal.
  const targets = grosses.map((g) => g * (subtotal - discount));
  const nets = targets.map((t) => Math.floor(t / subtotal));
  let residual = subtotal - discount - nets.reduce((a, n) => a + n, 0);
  const order = targets
    .map((t, i) => ({ i, remainder: t - nets[i] * subtotal }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (const { i } of order) {
    if (residual <= 0) break;
    nets[i] += 1;
    residual--;
  }
  inv.lines.forEach((l, i) => shares.set(l.id, nets[i]));
  return shares;
}

interface Aggregate {
  row: ItemSalesRow;
  invoices: Set<string>;
  invoiceNumbers: Set<string>;
  /** Σ rate × qty, to derive the quantity-weighted average unit selling price. */
  rateValuePaisa: number;
}

/**
 * Groups every line of every completed invoice. Pass 'all' for the complete
 * item-wise sales reports (spare parts and services/labour); 'part' returns
 * only inventory products and remains the default for compatibility.
 */
export function itemSales(invoices: Invoice[], kind: 'part' | 'service' | 'labor' | 'all' = 'part'): ItemSalesResult {
  const groups = new Map<string, Aggregate>();
  const seenInvoices = new Set<string>();
  let lineCount = 0;

  for (const inv of invoices) {
    if (inv.status !== 'completed') continue;
    // One invoice contributes once, however many times a caller lists it, so a
    // merged daily/weekly/monthly view can never double-count a sale.
    if (seenInvoices.has(inv.id)) continue;
    seenInvoices.add(inv.id);
    // Invoice discounts are allocated once per invoice (see allocateInvoiceDiscount).
    const shares = allocateInvoiceDiscount(inv);
    for (const line of inv.lines) {
      if (kind !== 'all' && line.kind !== kind) continue;
      const piece = line.kind === 'part' ? line.piece : undefined;
      const key = `${line.kind}:${line.refId ?? line.name.toLowerCase()}|${piece ?? ''}`;
      const gross = line.ratePaisa * line.qty - line.discountPaisa;
      const revenue = shares.get(line.id) ?? 0;
      const existing = groups.get(key);
      const entry: Aggregate = existing ?? {
        row: {
          key,
          refId: line.refId,
          kind: line.kind,
          typeLabel: itemKindLabel(line.kind),
          // Invoice lines already carry the piece suffix written by the sale
          // transaction ("Footrest (left)"), so the stored name is used as-is.
          name: line.name,
          piece,
          qty: 0,
          unitPaisa: 0,
          revenuePaisa: 0,
          grossPaisa: 0,
          costPaisa: 0,
          invoiceCount: 0,
          invoiceNumbers: []
        },
        invoices: new Set<string>(),
        invoiceNumbers: new Set<string>(),
        rateValuePaisa: 0
      };
      entry.row.qty += line.qty;
      entry.row.revenuePaisa += revenue;
      entry.row.grossPaisa += gross;
      entry.row.costPaisa += (line.costPaisa ?? 0) * line.qty;
      entry.rateValuePaisa += line.ratePaisa * line.qty;
      entry.invoices.add(inv.id);
      entry.invoiceNumbers.add(inv.number);
      groups.set(key, entry);
      lineCount++;
    }
  }

  const rows = Array.from(groups.values()).map((g) => ({
    ...g.row,
    invoiceCount: g.invoices.size,
    invoiceNumbers: Array.from(g.invoiceNumbers).sort(),
    unitPaisa: g.row.qty ? Math.round(g.rateValuePaisa / g.row.qty) : 0
  }));
  for (const row of rows) {
    row.qty = Math.round(row.qty * 1000) / 1000;
    row.revenuePaisa = Math.round(row.revenuePaisa);
    row.grossPaisa = Math.round(row.grossPaisa);
    row.costPaisa = Math.round(row.costPaisa);
    row.unitPaisa = Math.round(row.unitPaisa);
  }
  rows.sort((a, b) => b.revenuePaisa - a.revenuePaisa || a.name.localeCompare(b.name));

  const distinct = new Set<string>();
  for (const row of rows) distinct.add(`${row.kind}:${row.refId ?? row.name.toLowerCase()}`);

  return {
    rows,
    totals: {
      qty: Math.round(rows.reduce((a, r) => a + r.qty, 0) * 1000) / 1000,
      revenuePaisa: rows.reduce((a, r) => a + r.revenuePaisa, 0),
      grossPaisa: rows.reduce((a, r) => a + r.grossPaisa, 0),
      distinctProducts: distinct.size,
      lineCount
    }
  };
}

/** Text search across item name and ref id, token based so word order is free. */
export function filterItemSales(rows: ItemSalesRow[], term: string): ItemSalesRow[] {
  const tokens = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return rows;
  return rows.filter((r) => {
    const hay = `${r.name} ${r.piece ?? ''} ${r.refId ?? ''}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export type ItemSort = 'name' | 'qty' | 'revenue';

export function sortItemSales(rows: ItemSalesRow[], sort: ItemSort, dir: 'asc' | 'desc' = 'desc'): ItemSalesRow[] {
  const factor = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name) * factor;
    if (sort === 'qty') return (a.qty - b.qty) * factor;
    return (a.revenuePaisa - b.revenuePaisa) * factor;
  });
}

/* ------------------------------ invoice stats ------------------------------ */

export interface InvoiceStats {
  /** Different catalogue items / free-text lines on the invoice. */
  distinctProducts: number;
  /** Combined quantity of every line. */
  totalQty: number;
  partLines: number;
  serviceLines: number;
}

export function invoiceStats(invoice: Pick<Invoice, 'lines'>): InvoiceStats {
  const distinct = new Set<string>();
  let totalQty = 0;
  let partLines = 0;
  let serviceLines = 0;
  for (const line of invoice.lines) {
    distinct.add(`${line.kind}:${line.refId ?? line.name.toLowerCase()}`);
    totalQty += line.qty;
    if (line.kind === 'part') partLines++;
    else serviceLines++;
  }
  return {
    distinctProducts: distinct.size,
    totalQty: Math.round(totalQty * 1000) / 1000,
    partLines,
    serviceLines
  };
}

/** Unit suffix for a line, so a pair and a piece are not shown as the same. */
export function lineUnit(line: LineItem): string {
  if (line.kind !== 'part') return '';
  if (line.piece === 'left' || line.piece === 'right') return 'pc';
  if (line.piece === 'pair') return 'pair';
  return '';
}
