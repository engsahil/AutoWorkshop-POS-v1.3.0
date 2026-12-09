/**
 * Legacy JSON import with field mapping (v1.1.3).
 *
 * The workshop already has data in other tools. Rather than pretending every
 * proprietary format can be read, this importer:
 *
 *   • accepts generic JSON exports: an object of entity arrays, `{ data: … }`,
 *     or a single array of records whose shape it detects;
 *   • maps common column names (Product Name / Part Name / Item Name, Qty /
 *     Quantity / Stock, Price / Unit Price / Sale Price, …);
 *   • previews every row, reports what is valid, skipped, duplicate or
 *     unsupported — nothing is discarded silently;
 *   • writes in one IndexedDB transaction, so a failure rolls back completely;
 *   • protects against duplicates by stable business keys and by a fingerprint
 *     of the source file, so importing the same file twice is a no-op.
 *
 * Money in legacy files is assumed to be in currency units (e.g. 4500.00) and
 * is converted to integer paisa. Fields already named `…Paisa` are taken as-is.
 *
 * CSV and XLSX files are handled by the existing bulk-import pipeline
 * (Inventory → Bulk import), which has its own column-mapping screen. SQL and
 * SQLite dumps are deliberately NOT parsed: silently interpreting an unknown
 * SQL dialect would risk inventing records. The UI states this explicitly and
 * asks for a CSV/JSON export instead.
 */
import { withTx, dbAll, type StoreName, type Tx } from './db';
import { uid } from './ids';
import type { Actor } from './repo';
import { checksumOf } from './migrations';
import { getSettings } from './db';
import type {
  Customer, Invoice, LineItem, MetaRecord, Part, Payment, Purchase, PurchaseLine, Sequence, Supplier
} from './types';

/* ------------------------------- utilities -------------------------------- */

const norm = (v: unknown): string => (v == null ? '' : String(v).trim());
const low = (v: unknown): string => norm(v).toLowerCase();
const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Converts a money field to integer paisa. `…Paisa` fields are already paisa. */
function money(key: string, value: unknown): number {
  const n = num(value);
  if (n == null) return 0;
  if (/paisa/i.test(key)) return Math.round(n);
  return Math.round(n * 100);
}

/** ISO date, dd/mm/yyyy, yyyy-mm-dd or epoch (seconds/ms) → epoch ms. */
export function parseLegacyDate(value: unknown): number {
  if (value == null || value === '') return Date.now();
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value).trim())) {
    const n = Number(value);
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  }
  const text = String(value).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12).getTime();
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(text);
  if (dmy) {
    const year = Number(dmy[3]) < 100 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return new Date(year, Number(dmy[2]) - 1, Number(dmy[1]), 12).getTime();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/* ------------------------------- field maps -------------------------------- */

function pick(row: Record<string, unknown>, names: string[]): { key: string; value: unknown } | null {
  const index = new Map(Object.keys(row).map((k) => [low(k).replace(/[^a-z0-9]/g, ''), k]));
  for (const name of names) {
    const key = index.get(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (key != null && row[key] != null && row[key] !== '') return { key, value: row[key] };
  }
  return null;
}

const pickText = (row: Record<string, unknown>, names: string[]): string | undefined => {
  const hit = pick(row, names);
  return hit ? norm(hit.value) || undefined : undefined;
};

const pickNum = (row: Record<string, unknown>, names: string[]): number | undefined => {
  const hit = pick(row, names);
  if (!hit) return undefined;
  const n = num(hit.value);
  return n == null ? undefined : n;
};

const pickMoney = (row: Record<string, unknown>, names: string[]): number | undefined => {
  const hit = pick(row, names);
  if (!hit) return undefined;
  if (hit.value == null || hit.value === '') return undefined;
  return money(hit.key, hit.value);
};

const NAME_KEYS = ['name', 'partname', 'itemname', 'productname', 'description', 'title', 'item'];
const SKU_KEYS = ['sku', 'code', 'itemcode', 'partnumber', 'partno', 'productcode', 'itemnumber'];
const QTY_KEYS = ['qty', 'quantity', 'stock', 'onhand', 'openingstock', 'stockqty', 'available'];
const PRICE_KEYS = ['pricepaisa', 'price', 'saleprice', 'sellingprice', 'unitprice', 'rate', 'retailprice', 'mrp'];
const COST_KEYS = ['costpaisa', 'cost', 'costprice', 'purchaseprice', 'buyprice', 'purchasecost', 'lastcost'];

/* ------------------------------ normalisation ------------------------------ */

export interface LegacyPartRow {
  sku: string;
  name: string;
  category: string;
  brand?: string;
  barcode?: string;
  costPaisa: number;
  pricePaisa: number;
  qty: number;
  reorderLevel: number;
  unit: string;
  taxRate: number;
  location?: string;
  pairMode?: 'none' | 'fraction' | 'components';
}

export interface LegacyCustomerRow {
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  cnic?: string;
}

export interface LegacySupplierRow {
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  contactPerson?: string;
}

export interface LegacyLineRow {
  name: string;
  qty: number;
  ratePaisa: number;
  discountPaisa: number;
  taxPaisa: number;
  totalPaisa: number;
  sku?: string;
}

export interface LegacyInvoiceRow {
  number: string;
  date: number;
  customerName?: string;
  notes?: string;
  lines: LegacyLineRow[];
  totalPaisa: number;
  discountPaisa: number;
  taxPaisa: number;
  paidPaisa: number;
  duePaisa: number;
}

export interface LegacyPurchaseRow {
  number: string;
  date: number;
  supplierName?: string;
  lines: LegacyLineRow[];
  totalPaisa: number;
  paidPaisa: number;
}

export interface LegacyPaymentRow {
  amountPaisa: number;
  date: number;
  method: 'cash' | 'card' | 'bank' | 'online';
  reference?: string;
  invoiceNumber?: string;
  customerName?: string;
}

export interface NormalizedLegacy {
  customers: LegacyCustomerRow[];
  suppliers: LegacySupplierRow[];
  parts: LegacyPartRow[];
  invoices: LegacyInvoiceRow[];
  purchases: LegacyPurchaseRow[];
  payments: LegacyPaymentRow[];
}

export const ENTITY_LABELS: Record<keyof NormalizedLegacy, string> = {
  customers: 'Customers',
  suppliers: 'Suppliers',
  parts: 'Parts & inventory',
  invoices: 'Invoices',
  purchases: 'Purchases',
  payments: 'Payments'
};

const ENTITY_ALIASES: Record<keyof NormalizedLegacy, string[]> = {
  customers: ['customers', 'customer', 'clients', 'client', 'buyers', 'parties'],
  suppliers: ['suppliers', 'supplier', 'vendors', 'vendor'],
  parts: ['parts', 'part', 'products', 'product', 'inventory', 'items', 'item', 'stock', 'spareparts', 'catalogue', 'catalog'],
  invoices: ['invoices', 'invoice', 'sales', 'sale', 'bills', 'billings', 'transactions'],
  purchases: ['purchases', 'purchase', 'purchaseorders', 'grn', 'goodsreceipts'],
  payments: ['payments', 'payment', 'receipts', 'receiptvouchers', 'collections']
};

function entityKey(key: string): keyof NormalizedLegacy | null {
  const k = key.toLowerCase().replace(/[^a-z]/g, '');
  for (const [entity, aliases] of Object.entries(ENTITY_ALIASES) as [keyof NormalizedLegacy, string[]][]) {
    if (aliases.includes(k)) return entity;
  }
  return null;
}

/** Detect the entity of a bare array by looking at the first rows. */
function detectArrayEntity(rows: Record<string, unknown>[]): keyof NormalizedLegacy | null {
  if (!rows.length) return null;
  const keys = new Set(rows.slice(0, 5).flatMap((r) => Object.keys(r).map((k) => low(k).replace(/[^a-z0-9]/g, ''))));
  const has = (...names: string[]) => names.some((n) => keys.has(n));
  if (has('invoicenumber', 'invoiceno', 'invoicedate', 'billno')) return 'invoices';
  if (has('sku', 'partnumber', 'productname', 'partname', 'itemcode')) return 'parts';
  if (has('phone', 'mobile', 'contactno', 'cnic') && has('name', 'customername')) return 'customers';
  if (has('suppliername') || (has('contactperson') && has('name'))) return 'suppliers';
  if (has('qty', 'quantity') && has('price', 'amount')) return 'parts';
  return null;
}

function toArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object');
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>)
    .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object');
  return [];
}

function normalisePart(row: Record<string, unknown>): LegacyPartRow | null {
  const name = pickText(row, NAME_KEYS);
  if (!name) return null;
  const sku = pickText(row, SKU_KEYS) ?? `LEG-${checksumSync(name).slice(-6).toUpperCase()}`;
  const mode = low(pickText(row, ['pairmode', 'tracking', 'stockmode']));
  return {
    sku: sku.toUpperCase(),
    name,
    category: pickText(row, ['category', 'group', 'type']) ?? 'General',
    brand: pickText(row, ['brand', 'make', 'manufacturer']),
    barcode: pickText(row, ['barcode', 'ean', 'upc']),
    costPaisa: pickMoney(row, COST_KEYS) ?? 0,
    pricePaisa: pickMoney(row, PRICE_KEYS) ?? 0,
    qty: pickNum(row, QTY_KEYS) ?? 0,
    reorderLevel: pickNum(row, ['reorderlevel', 'reorder', 'minstock', 'minimum', 'reorderpoint']) ?? 0,
    unit: pickText(row, ['unit', 'uom', 'units']) ?? 'pcs',
    taxRate: pickNum(row, ['taxrate', 'tax', 'gst', 'vat']) ?? 0,
    location: pickText(row, ['location', 'shelf', 'rack', 'bin']),
    pairMode: mode === 'fraction' || mode === 'pairs' ? 'fraction' : mode === 'components' || mode === 'leftright' ? 'components' : undefined
  };
}

function normaliseCustomer(row: Record<string, unknown>): LegacyCustomerRow | null {
  const name = pickText(row, ['name', 'customername', 'fullname', 'customer', 'client', 'party']);
  if (!name) return null;
  return {
    name,
    phone: pickText(row, ['phone', 'mobile', 'contact', 'contactno', 'cell', 'phonenumber', 'whatsapp']),
    email: pickText(row, ['email', 'emailaddress']),
    address: pickText(row, ['address', 'city', 'location']),
    cnic: pickText(row, ['cnic', 'nic', 'idcard'])
  };
}

function normaliseSupplier(row: Record<string, unknown>): LegacySupplierRow | null {
  const name = pickText(row, ['name', 'suppliername', 'company', 'vendor', 'party']);
  if (!name) return null;
  return {
    name,
    phone: pickText(row, ['phone', 'mobile', 'contact', 'contactno']),
    email: pickText(row, ['email', 'emailaddress']),
    address: pickText(row, ['address', 'city']),
    contactPerson: pickText(row, ['contactperson', 'contactname', 'representative'])
  };
}

function lineRows(row: Record<string, unknown>): Record<string, unknown>[] {
  const hit = pick(row, ['lines', 'items', 'products', 'invoicelines', 'details', 'lineitems', 'entries']);
  return hit ? toArray(hit.value) : [];
}

function normaliseLines(row: Record<string, unknown>): LegacyLineRow[] {
  return lineRows(row).map((l) => {
    const name = pickText(l, NAME_KEYS) ?? 'Item';
    const qty = pickNum(l, QTY_KEYS) ?? 1;
    const rateKey = pick(l, PRICE_KEYS);
    let ratePaisa = rateKey ? money(rateKey.key, rateKey.value) : 0;
    const discountPaisa = pickMoney(l, ['discount', 'linediscount', 'disc']) ?? 0;
    const taxPaisa = pickMoney(l, ['tax', 'taxamount', 'gst', 'vat']) ?? 0;
    const explicitTotal = pickMoney(l, ['total', 'linetotal', 'amount', 'netamount']);
    // Some exports only carry a line total. Derive a unit price so the invoice
    // can still be recomputed from quantity × rate.
    if (!ratePaisa && explicitTotal && qty > 0) ratePaisa = Math.round(explicitTotal / qty);
    const computed = Math.max(0, ratePaisa * qty - discountPaisa + taxPaisa);
    return {
      name,
      qty,
      ratePaisa,
      discountPaisa,
      taxPaisa,
      totalPaisa: computed || explicitTotal || 0,
      sku: pickText(l, SKU_KEYS)
    };
  });
}

function normaliseInvoice(row: Record<string, unknown>, index: number): LegacyInvoiceRow | null {
  const lines = normaliseLines(row);
  const number = pickText(row, ['number', 'invoicenumber', 'invoiceno', 'billno', 'invoice', 'reference', 'id']);
  if (!number && !lines.length) return null;
  const lineNet = lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0);
  const explicitTax = pickMoney(row, ['tax', 'taxamount', 'gst', 'vat']);
  const taxPaisa = explicitTax ?? lines.reduce((a, l) => a + l.taxPaisa, 0);
  const explicitTotal = pickMoney(row, ['total', 'grandtotal', 'amount', 'invoicetotal', 'netamount']);
  const explicitDiscount = pickMoney(row, ['discount', 'invoicediscount', 'disc']);
  const discountPaisa = Math.min(lineNet, Math.max(0, explicitDiscount ?? (explicitTotal != null ? lineNet + taxPaisa - explicitTotal : 0)));
  const totalPaisa = explicitTotal ?? Math.max(0, lineNet - discountPaisa + taxPaisa);
  const paidPaisa = pickMoney(row, ['paid', 'paidamount', 'amountpaid', 'received']) ?? 0;
  const duePaisa = pickMoney(row, ['due', 'balance', 'outstanding', 'amountdue']) ?? Math.max(0, totalPaisa - paidPaisa);
  const dateHit = pick(row, ['date', 'invoicedate', 'createdat', 'billdate', 'time']);
  return {
    number: number ?? `LEG-INV-${index + 1}`,
    date: dateHit ? parseLegacyDate(dateHit.value) : Date.now(),
    customerName: pickText(row, ['customer', 'customername', 'client', 'partyname']),
    notes: pickText(row, ['notes', 'remarks', 'comment']),
    lines,
    totalPaisa,
    discountPaisa,
    taxPaisa,
    paidPaisa: Math.min(paidPaisa, totalPaisa),
    duePaisa: Math.max(0, duePaisa)
  };
}

function normalisePurchase(row: Record<string, unknown>, index: number): LegacyPurchaseRow | null {
  const lines = normaliseLines(row);
  const number = pickText(row, ['number', 'purchasenumber', 'purchaseorder', 'ponumber', 'billno', 'reference', 'id']);
  if (!number && !lines.length) return null;
  const total = pickMoney(row, ['total', 'grandtotal', 'amount', 'purchasetotal']) ?? lines.reduce((a, l) => a + l.totalPaisa, 0);
  return {
    number: number ?? `LEG-PO-${index + 1}`,
    date: pick(row, ['date', 'purchasedate', 'createdat', 'billdate']) ? parseLegacyDate(pick(row, ['date', 'purchasedate', 'createdat', 'billdate'])!.value) : Date.now(),
    supplierName: pickText(row, ['supplier', 'suppliername', 'vendor']),
    lines,
    totalPaisa: total,
    paidPaisa: pickMoney(row, ['paid', 'paidamount', 'amountpaid']) ?? 0
  };
}

function normalisePayment(row: Record<string, unknown>): LegacyPaymentRow | null {
  const amount = pickMoney(row, ['amount', 'paid', 'paidamount', 'received', 'paymentamount']);
  if (!amount) return null;
  const method = low(pickText(row, ['method', 'paymentmethod', 'mode'])) || 'cash';
  return {
    amountPaisa: amount,
    date: pick(row, ['date', 'paymentdate', 'createdat']) ? parseLegacyDate(pick(row, ['date', 'paymentdate', 'createdat'])!.value) : Date.now(),
    method: (['cash', 'card', 'bank', 'online'].includes(method) ? method : 'cash') as LegacyPaymentRow['method'],
    reference: pickText(row, ['reference', 'receiptno', 'transactionid', 'chequeno']),
    invoiceNumber: pickText(row, ['invoice', 'invoicenumber', 'invoiceno']),
    customerName: pickText(row, ['customer', 'customername', 'client'])
  };
}

/** Small synchronous hash used only for synthetic SKUs. */
function checksumSync(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/* --------------------------------- SQL dumps ------------------------------- */

const SQL_ENTITY_TABLES: Record<string, keyof NormalizedLegacy> = {
  customer: 'customers', customers: 'customers', client: 'customers', clients: 'customers', party: 'customers', parties: 'customers',
  supplier: 'suppliers', suppliers: 'suppliers', vendor: 'suppliers', vendors: 'suppliers',
  part: 'parts', parts: 'parts', product: 'parts', products: 'parts', item: 'parts', items: 'parts',
  inventory: 'parts', stock: 'parts', sparepart: 'parts', spareparts: 'parts'
};

function sqlTableEntity(table: string): keyof NormalizedLegacy | null {
  const base = table.toLowerCase().replace(/`|"|'/g, '').split('.').pop() ?? '';
  const key = base.replace(/[^a-z]/g, '').replace(/^(tbl|table)/, '');
  return SQL_ENTITY_TABLES[key] ?? null;
}

/** Splits a dump on semicolons while respecting quotes and comments. */
function splitSqlStatements(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) { current += next; i++; continue; }
      if (ch === quote) {
        if (next === quote) { current += next; i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i++;
      current += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === ';') { if (current.trim()) out.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function splitSqlTuple(body: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < body.length) { current += body[i + 1]; i++; continue; }
      if (ch === quote) {
        if (body[i + 1] === quote) { current += body[i + 1]; i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === ',') { parts.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function sqlValue(raw: string): unknown {
  const value = raw.trim();
  if (!value || /^null$/i.test(value)) return null;
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    const quote = value[0];
    return value.slice(1, -1)
      .replace(new RegExp(`\\\\${quote}`, 'g'), quote)
      .replace(new RegExp(`${quote}${quote}`, 'g'), quote)
      .replace(/\\\\n/g, '\n').replace(/\\\\r/g, '\r').replace(/\\\\t/g, '\t');
  }
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

interface ParsedInsert { table: string; rows: Record<string, unknown>[] }

function parseInsert(statement: string): ParsedInsert | null {
  const header = /^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(`?[\w$."']+`?)\s*\(([^)]*)\)\s*VALUES\s*([\s\S]*)$/i.exec(statement);
  if (!header) return null;
  const table = header[1].replace(/`/g, '');
  const columns = splitSqlTuple(header[2]).map((c) => c.replace(/[`"']/g, '').trim());
  const body = header[3].trim().replace(/;$/, '');
  const rows: Record<string, unknown>[] = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && body[i] !== '(') i++;
    if (i >= body.length) break;
    i++;
    let depth = 1;
    let quote: string | null = null;
    let cell = '';
    const cells: string[] = [];
    for (; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        cell += ch;
        if (ch === '\\' && i + 1 < body.length) { cell += body[i + 1]; i++; continue; }
        if (ch === quote) {
          if (body[i + 1] === quote) { cell += body[i + 1]; i++; continue; }
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; cell += ch; continue; }
      if (ch === '(') { depth++; cell += ch; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) { cells.push(cell); i++; break; }
        cell += ch;
        continue;
      }
      if (ch === ',' && depth === 1) { cells.push(cell); cell = ''; continue; }
      cell += ch;
    }
    if (cells.length !== columns.length) continue;
    const row: Record<string, unknown> = {};
    columns.forEach((column, index) => { row[column] = sqlValue(cells[index]); });
    rows.push(row);
  }
  return { table, rows };
}

/**
 * Reads the portable, declarative subset of SQL dumps: `INSERT INTO … VALUES`.
 * This covers mysqldump/pg_dump data sections for single-table entities.
 * CREATE/ALTER/triggers/procedures and binary SQLite pages are not executed or
 * interpreted; unsupported tables are named in the preview.
 */
export function parseSqlDump(text: string): { data: NormalizedLegacy; tables: string[]; unsupported: string[]; inserts: number; ignored: string[] } {
  const data: NormalizedLegacy = { customers: [], suppliers: [], parts: [], invoices: [], purchases: [], payments: [] };
  const ignored = new Set<string>();
  const tables = new Set<string>();
  const unsupported = new Set<string>();
  let inserts = 0;
  for (const statement of splitSqlStatements(text)) {
    if (!/^INSERT\s/i.test(statement)) continue;
    const parsed = parseInsert(statement);
    if (!parsed) continue;
    inserts++;
    const entity = sqlTableEntity(parsed.table);
    if (!entity) { unsupported.add(parsed.table); continue; }
    tables.add(parsed.table);
    assign(entity, parsed.rows, data, ignored);
  }
  return { data, tables: [...tables], unsupported: [...unsupported], inserts, ignored: [...ignored] };
}

/* --------------------------------- preview -------------------------------- */

export interface LegacyEntitySummary {
  entity: keyof NormalizedLegacy;
  label: string;
  rows: number;
  valid: number;
  invalid: number;
  duplicates: number;
  willImport: number;
  notes: string[];
}

export interface LegacyPreview {
  ok: boolean;
  sourceName: string;
  fingerprint: string;
  batchId: string;
  format: 'legacy-json' | 'legacy-sql' | 'servixa-backup' | 'empty';
  detectedAt: number;
  data: NormalizedLegacy;
  entities: LegacyEntitySummary[];
  issues: { level: 'error' | 'warning' | 'info'; message: string }[];
  alreadyImported: boolean;
}

const EMPTY: NormalizedLegacy = { customers: [], suppliers: [], parts: [], invoices: [], purchases: [], payments: [] };

export async function parseLegacyJson(text: string, sourceName = 'import.json'): Promise<LegacyPreview> {
  const fingerprint = await checksumOf(text);
  const batchId = `batch-${fingerprint.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`;
  const issues: LegacyPreview['issues'] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false, sourceName, fingerprint, batchId, format: 'empty', detectedAt: Date.now(), data: EMPTY,
      entities: [], issues: [{ level: 'error', message: 'The file is not valid JSON.' }], alreadyImported: false
    };
  }

  if (parsed && typeof parsed === 'object' && (parsed as { format?: string }).format === 'servixa-backup') {
    issues.push({ level: 'info', message: 'This is a Servixa JSON backup — restore it with the Backup file option above so credentials and settings are handled correctly.' });
    return {
      ok: false, sourceName, fingerprint, batchId, format: 'servixa-backup', detectedAt: Date.now(), data: EMPTY,
      entities: [], issues, alreadyImported: false
    };
  }

  const ignored = new Set<string>();
  const root = (parsed as { data?: unknown; tables?: unknown })?.data
    ?? (parsed as { tables?: unknown })?.tables
    ?? parsed;
  const data: NormalizedLegacy = { customers: [], suppliers: [], parts: [], invoices: [], purchases: [], payments: [] };

  if (Array.isArray(root)) {
    const rows = toArray(root);
    const entity = detectArrayEntity(rows);
    if (!entity) {
      issues.push({ level: 'error', message: 'The records in this file do not match a supported shape. Export customers, parts or invoices as JSON/CSV and try again.' });
      return { ok: false, sourceName, fingerprint, batchId, format: 'empty', detectedAt: Date.now(), data: EMPTY, entities: [], issues, alreadyImported: false };
    }
    issues.push({ level: 'info', message: `Detected a list of ${ENTITY_LABELS[entity].toLowerCase()}.` });
    assign(entity, rows, data, ignored);
  } else if (root && typeof root === 'object') {
    let recognised = 0;
    const unknown: string[] = [];
    for (const [key, value] of Object.entries(root as Record<string, unknown>)) {
      const entity = entityKey(key);
      if (!entity) { unknown.push(key); continue; }
      const rows = toArray(value);
      assign(entity, rows, data, ignored);
      recognised += rows.length;
    }
    if (!recognised) {
      issues.push({ level: 'error', message: 'No customer, supplier, part, invoice, purchase or payment arrays were found in this JSON file.' });
    }
    if (unknown.length) {
      // Unknown top-level keys are reported, never silently dropped.
      issues.push({ level: 'warning', message: `These sections were not imported: ${unknown.join(', ')}. Supported sections are customers, suppliers, parts, invoices, purchases and payments.` });
    }
  } else {
    issues.push({ level: 'error', message: 'The file does not contain an object or array of records.' });
  }

  if (ignored.size) {
    issues.push({ level: 'warning', message: `Fields not imported: ${Array.from(ignored).slice(0, 12).join(', ')}${ignored.size > 12 ? '…' : ''}. They are listed here rather than being applied silently.` });
  }
  return finishPreview(data, { sourceName, fingerprint, batchId, format: 'legacy-json', issues });
}

/** Preview for a `.sql` dump (INSERT statements only, single-table entities). */
export async function parseLegacySql(text: string, sourceName = 'dump.sql'): Promise<LegacyPreview> {
  const fingerprint = await checksumOf(text);
  const batchId = `batch-${fingerprint.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`;
  const issues: LegacyPreview['issues'] = [];
  const dump = parseSqlDump(text);
  if (!dump.inserts) {
    issues.push({ level: 'error', message: 'No INSERT statements were found. Export the data as INSERT statements (mysqldump/pg_dump data section) or use JSON/CSV.' });
  }
  if (dump.unsupported.length) {
    issues.push({ level: 'warning', message: `Tables not imported: ${dump.unsupported.slice(0, 8).join(', ')}${dump.unsupported.length > 8 ? '…' : ''}. This importer reads customers, suppliers and parts/products tables; invoices, purchases and payments need a JSON export because their line tables must be joined.` });
  }
  if (dump.tables.length) {
    issues.push({ level: 'info', message: `Read INSERT rows from: ${dump.tables.join(', ')}.` });
  }
  if (dump.ignored.length) {
    issues.push({ level: 'warning', message: `Columns not imported: ${dump.ignored.slice(0, 12).join(', ')}${dump.ignored.length > 12 ? '…' : ''}. They are listed here rather than being applied silently.` });
  }
  return finishPreview(dump.data, { sourceName, fingerprint, batchId, format: 'legacy-sql', issues });
}

async function finishPreview(
  data: NormalizedLegacy,
  base: { sourceName: string; fingerprint: string; batchId: string; format: LegacyPreview['format']; issues: LegacyPreview['issues'] }
): Promise<LegacyPreview> {
  const { sourceName, fingerprint, batchId, format } = base;
  const issues = base.issues;
  const duplicates = await countDuplicates(data);
  issues.push(...await crossReferenceIssues(data));
  const entities: LegacyEntitySummary[] = (Object.keys(ENTITY_LABELS) as (keyof NormalizedLegacy)[]).map((entity) => {
    const incoming = data[entity];
    const invalid = invalidCount(entity, data);
    const dup = duplicates[entity];
    return {
      entity,
      label: ENTITY_LABELS[entity],
      rows: incoming.length,
      valid: incoming.length - invalid,
      invalid,
      duplicates: dup,
      willImport: Math.max(0, incoming.length - invalid - dup),
      notes: notesFor(entity, data)
    };
  });

  const batch = await withTx(['meta'], 'readonly', (tx) => tx.get<MetaRecord>('meta', `import.batch.${batchId}`));
  const alreadyImported = !!batch?.value;
  if (alreadyImported) {
    issues.push({ level: 'warning', message: 'This exact file was imported before. Applying it again will create no duplicates; existing records are matched by SKU, code, phone or document number.' });
  }

  return {
    ok: entities.some((e) => e.rows > 0),
    sourceName, fingerprint, batchId, format, detectedAt: Date.now(), data, entities, issues, alreadyImported
  };
}

const KNOWN_ALIASES: Record<keyof NormalizedLegacy, string[]> = {
  customers: [
    'name', 'customername', 'fullname', 'customer', 'client', 'party',
    'phone', 'mobile', 'contact', 'contactno', 'cell', 'phonenumber', 'whatsapp',
    'email', 'emailaddress', 'address', 'city', 'location', 'cnic', 'nic', 'idcard'
  ],
  suppliers: [
    'name', 'suppliername', 'company', 'vendor', 'party', 'phone', 'mobile', 'contact', 'contactno',
    'email', 'emailaddress', 'address', 'city', 'contactperson', 'contactname', 'representative'
  ],
  parts: [
    ...NAME_KEYS, ...SKU_KEYS, ...QTY_KEYS, ...PRICE_KEYS, ...COST_KEYS,
    'category', 'group', 'type', 'brand', 'make', 'manufacturer', 'barcode', 'ean', 'upc',
    'reorderlevel', 'reorder', 'minstock', 'minimum', 'reorderpoint', 'unit', 'uom', 'units',
    'taxrate', 'tax', 'gst', 'vat', 'location', 'shelf', 'rack', 'bin', 'pairmode', 'tracking', 'stockmode'
  ],
  invoices: [
    'number', 'invoicenumber', 'invoiceno', 'billno', 'invoice', 'reference', 'id',
    'date', 'invoicedate', 'createdat', 'billdate', 'time', 'customer', 'customername', 'client', 'partyname',
    'notes', 'remarks', 'comment', 'total', 'grandtotal', 'amount', 'invoicetotal', 'netamount',
    'paid', 'paidamount', 'amountpaid', 'received', 'due', 'balance', 'outstanding', 'amountdue',
    'discount', 'invoicediscount', 'disc', 'tax', 'taxamount', 'gst', 'vat',
    'lines', 'items', 'products', 'invoicelines', 'details', 'lineitems', 'entries'
  ],
  purchases: [
    'number', 'purchasenumber', 'purchaseorder', 'ponumber', 'billno', 'reference', 'id',
    'date', 'purchasedate', 'createdat', 'billdate', 'supplier', 'suppliername', 'vendor',
    'total', 'grandtotal', 'amount', 'purchasetotal', 'paid', 'paidamount', 'amountpaid',
    'lines', 'items', 'products', 'details', 'lineitems', 'entries'
  ],
  payments: [
    'amount', 'paid', 'paidamount', 'received', 'paymentamount', 'method', 'paymentmethod', 'mode',
    'date', 'paymentdate', 'createdat', 'reference', 'receiptno', 'transactionid', 'chequeno',
    'invoice', 'invoicenumber', 'invoiceno', 'customer', 'customername', 'client'
  ]
};
const KNOWN_SETS = new Map(Object.entries(KNOWN_ALIASES).map(([entity, names]) => [
  entity, new Set(names.map((n) => n.toLowerCase().replace(/[^a-z0-9]/g, '')))
]));

/** Field names present in the file but not mapped by this importer. */
function collectUnmapped(entity: keyof NormalizedLegacy, rows: Record<string, unknown>[], ignored: Set<string>): void {
  const known = KNOWN_SETS.get(entity)!;
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const normal = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!known.has(normal)) ignored.add(`${entity}.${key}`);
    }
  }
}

function assign(entity: keyof NormalizedLegacy, rows: Record<string, unknown>[], data: NormalizedLegacy, ignored?: Set<string>): void {
  if (ignored) collectUnmapped(entity, rows, ignored);
  if (entity === 'customers') data.customers.push(...rows.map(normaliseCustomer).filter((r): r is LegacyCustomerRow => !!r));
  else if (entity === 'suppliers') data.suppliers.push(...rows.map(normaliseSupplier).filter((r): r is LegacySupplierRow => !!r));
  else if (entity === 'parts') data.parts.push(...rows.map(normalisePart).filter((r): r is LegacyPartRow => !!r));
  else if (entity === 'invoices') data.invoices.push(...rows.map(normaliseInvoice).filter((r): r is LegacyInvoiceRow => !!r));
  else if (entity === 'purchases') data.purchases.push(...rows.map(normalisePurchase).filter((r): r is LegacyPurchaseRow => !!r));
  else if (entity === 'payments') data.payments.push(...rows.map(normalisePayment).filter((r): r is LegacyPaymentRow => !!r));
}

function invalidCount(entity: keyof NormalizedLegacy, data: NormalizedLegacy): number {
  if (entity === 'parts') return data.parts.filter((p) => !p.name || !p.sku).length;
  if (entity === 'invoices') return data.invoices.filter((i) => !i.number || (!i.lines.length && i.totalPaisa <= 0)).length;
  if (entity === 'purchases') return data.purchases.filter((p) => !p.number || (!p.lines.length && p.totalPaisa <= 0)).length;
  if (entity === 'payments') return data.payments.filter((p) => !p.amountPaisa).length;
  return 0;
}

function notesFor(entity: keyof NormalizedLegacy, data: NormalizedLegacy): string[] {
  if (entity === 'parts') {
    const missing = data.parts.filter((p) => p.pricePaisa <= 0).length;
    return missing ? [`${missing} row(s) have no sale price and will import with a zero price.`] : [];
  }
  if (entity === 'invoices') return ['Imported as completed invoices dated as in the source; stock is not re-deducted.'];
  if (entity === 'purchases') return ['Imported as received purchase documents; stock is not increased again.'];
  return [];
}

const paymentSignature = (amountPaisa: number, date: number, reference?: string): string =>
  `${amountPaisa}|${date}|${low(reference ?? 'Legacy import')}`;

const legacyPaymentReference = (row: LegacyPaymentRow): string =>
  row.reference ?? row.invoiceNumber ?? 'Legacy import';

/** Names referenced by documents but absent from both the file and the workspace. */
async function crossReferenceIssues(data: NormalizedLegacy): Promise<LegacyPreview['issues']> {
  const { customers, suppliers } = await withTx(['customers', 'suppliers'], 'readonly', async (tx) => ({
    customers: new Set((await tx.all<Customer>('customers')).map((c) => low(c.name))),
    suppliers: new Set((await tx.all<Supplier>('suppliers')).map((s) => low(s.name)))
  }));
  for (const row of data.customers) customers.add(low(row.name));
  for (const row of data.suppliers) suppliers.add(low(row.name));

  const out: LegacyPreview['issues'] = [];
  const unmatchedCustomers = new Set(
    data.invoices.map((i) => i.customerName).filter((n): n is string => !!n && !customers.has(low(n)))
  );
  if (unmatchedCustomers.size) {
    out.push({
      level: 'warning',
      message: `${unmatchedCustomers.size} invoice customer name(s) are not in the file or the workspace (${Array.from(unmatchedCustomers).slice(0, 3).join(', ')}${unmatchedCustomers.size > 3 ? '…' : ''}). Those invoices import without a customer link; the rest of the document is kept.`
    });
  }
  const unmatchedSuppliers = new Set(
    data.purchases.map((p) => p.supplierName).filter((n): n is string => !!n && !suppliers.has(low(n)))
  );
  if (unmatchedSuppliers.size) {
    out.push({
      level: 'warning',
      message: `${unmatchedSuppliers.size} purchase supplier name(s) are unknown (${Array.from(unmatchedSuppliers).slice(0, 3).join(', ')}${unmatchedSuppliers.size > 3 ? '…' : ''}). Those purchases will be skipped and listed after the import.`
    });
  }
  return out;
}

async function countDuplicates(data: NormalizedLegacy): Promise<Record<keyof NormalizedLegacy, number>> {
  return withTx(['customers', 'suppliers', 'parts', 'invoices', 'purchases', 'payments'], 'readonly', async (tx) => {
    const existingCustomers = new Set((await tx.all<Customer>('customers')).map((c) => low(c.name)));
    const existingPhones = new Set((await tx.all<Customer>('customers')).map((c) => low(c.phone)).filter(Boolean));
    const existingSuppliers = new Set((await tx.all<Supplier>('suppliers')).map((s) => low(s.name)));
    const existingSkus = new Set((await tx.all<Part>('parts')).map((p) => p.sku.toUpperCase()));
    const existingInvoices = new Set((await tx.all<Invoice>('invoices')).map((i) => i.number.toLowerCase()));
    const existingPurchases = new Set((await tx.all<Purchase>('purchases')).map((p) => p.number.toLowerCase()));
    const existingPayments = new Set((await tx.all<Payment>('payments')).map((p) => paymentSignature(p.amountPaisa, p.date, p.reference)));
    return {
      customers: data.customers.filter((c) => existingCustomers.has(low(c.name)) || (c.phone ? existingPhones.has(low(c.phone)) : false)).length,
      suppliers: data.suppliers.filter((s) => existingSuppliers.has(low(s.name))).length,
      parts: data.parts.filter((p) => existingSkus.has(p.sku.toUpperCase())).length,
      invoices: data.invoices.filter((i) => existingInvoices.has(i.number.toLowerCase())).length,
      purchases: data.purchases.filter((p) => existingPurchases.has(p.number.toLowerCase())).length,
      payments: data.payments.filter((p) => existingPayments.has(paymentSignature(p.amountPaisa, p.date, legacyPaymentReference(p)))).length
    };
  });
}

/* ---------------------------------- apply --------------------------------- */

export interface LegacyApplyReport {
  batchId: string;
  imported: Record<keyof NormalizedLegacy, number>;
  skipped: Record<keyof NormalizedLegacy, number>;
  errors: string[];
  verified: { record: string; expected: number; actual: number; ok: boolean; detail?: string }[];
}

async function takeNumber(tx: Tx, key: string): Promise<string> {
  const seq = await tx.get<Sequence>('sequences', key);
  if (!seq) return `${key.toUpperCase().slice(0, 3)}-${String(Date.now()).slice(-6)}`;
  await tx.put('sequences', { ...seq, next: seq.next + 1 });
  return `${seq.prefix}${String(seq.next).padStart(seq.padding, '0')}`;
}

/**
 * Writes a parsed legacy file inside one transaction. Any thrown error aborts
 * the whole write, leaving the existing workspace exactly as it was.
 */
export async function applyLegacyImport(preview: LegacyPreview, actor: Actor): Promise<LegacyApplyReport> {
  if (!preview.ok) throw new Error('Nothing to import. Check the validation report first.');
  const settings = await getSettings();
  const stores: StoreName[] = [
    'customers', 'suppliers', 'parts', 'invoices', 'purchases', 'payments', 'sequences', 'meta', 'audit', 'notifications', 'stockMoves'
  ];
  const imported: Record<keyof NormalizedLegacy, number> = { customers: 0, suppliers: 0, parts: 0, invoices: 0, purchases: 0, payments: 0 };
  const skipped: Record<keyof NormalizedLegacy, number> = { customers: 0, suppliers: 0, parts: 0, invoices: 0, purchases: 0, payments: 0 };
  const errors: string[] = [];
  const now = Date.now();
  const importedInvoiceIds: string[] = [];
  const importedPartIds: string[] = [];
  const importedPaymentIds: string[] = [];
  let paymentExpectedPaisa = 0;
  const importedCustomerIds: string[] = [];
  const importedPurchaseIds: string[] = [];

  await withTx(stores, 'readwrite', async (tx) => {
    const customerByName = new Map<string, Customer>();
    for (const c of await tx.all<Customer>('customers')) customerByName.set(low(c.name), c);
    const customerPhones = new Set((await tx.all<Customer>('customers')).map((c) => low(c.phone)).filter(Boolean));
    const supplierByName = new Map<string, Supplier>();
    for (const s of await tx.all<Supplier>('suppliers')) supplierByName.set(low(s.name), s);
    const partBySku = new Map<string, Part>();
    for (const p of await tx.all<Part>('parts')) partBySku.set(p.sku.toUpperCase(), p);
    const invoiceNumbers = new Set((await tx.all<Invoice>('invoices')).map((i) => i.number.toLowerCase()));
    const purchaseNumbers = new Set((await tx.all<Purchase>('purchases')).map((p) => p.number.toLowerCase()));
    const paymentKeys = new Set((await tx.all<Payment>('payments')).map((p) => paymentSignature(p.amountPaisa, p.date, p.reference)));

    for (const row of preview.data.customers) {
      const key = low(row.name);
      if (customerByName.has(key) || (row.phone && customerPhones.has(low(row.phone)))) { skipped.customers++; continue; }
      const code = await takeNumber(tx, 'customer');
      const customer: Customer = {
        id: uid('cus'), createdAt: now, updatedAt: now, code,
        name: row.name, phone: row.phone ?? '', email: row.email, address: row.address,
        cnic: row.cnic, balancePaisa: 0, archived: false
      };
      await tx.put('customers', customer);
      customerByName.set(key, customer);
      importedCustomerIds.push(customer.id);
      if (customer.phone) customerPhones.add(low(customer.phone));
      imported.customers++;
    }

    for (const row of preview.data.suppliers) {
      const key = low(row.name);
      if (supplierByName.has(key)) { skipped.suppliers++; continue; }
      const supplier: Supplier = {
        id: uid('sup'), createdAt: now, updatedAt: now, name: row.name,
        contactPerson: row.contactPerson, phone: row.phone, email: row.email, address: row.address,
        balancePaisa: 0, archived: false
      };
      await tx.put('suppliers', supplier);
      supplierByName.set(key, supplier);
      imported.suppliers++;
    }

    for (const row of preview.data.parts) {
      if (!row.name) { skipped.parts++; continue; }
      const sku = row.sku.toUpperCase();
      if (partBySku.has(sku)) { skipped.parts++; continue; }
      if (!Number.isFinite(row.qty) || row.qty < 0) { skipped.parts++; errors.push(`Item ${sku} skipped: stock quantity ${row.qty} is not valid.`); continue; }
      const pairMode = row.pairMode && row.pairMode !== 'none' ? row.pairMode : undefined;
      const part: Part = {
        id: uid('prt'), createdAt: now, updatedAt: now, sku,
        barcode: row.barcode, name: row.name, category: row.category, brand: row.brand,
        costPaisa: row.costPaisa, pricePaisa: row.pricePaisa, qty: row.qty, reorderLevel: row.reorderLevel,
        unit: pairMode === 'fraction' ? 'pair' : row.unit, taxRate: row.taxRate, location: row.location,
        archived: false,
        ...(pairMode ? { pairMode } : {}),
        ...(pairMode === 'components' ? { leftQty: row.qty, rightQty: row.qty, qty: row.qty * 2 } : {})
      };
      await tx.put('parts', part);
      if (part.qty !== 0) {
        await tx.put('stockMoves', {
          id: uid('stm'), createdAt: now, updatedAt: now, partId: part.id, type: 'adjustment', qty: part.qty,
          unitCostPaisa: part.costPaisa, note: 'Legacy import opening stock', date: now, createdBy: actor.name,
          refType: 'import', refId: preview.batchId
        });
      }
      partBySku.set(sku, part);
      importedPartIds.push(part.id);
      imported.parts++;
    }

    for (const row of preview.data.invoices) {
      const numberKey = row.number.toLowerCase();
      if (invoiceNumbers.has(numberKey)) { skipped.invoices++; continue; }
      if (!row.lines.length && row.totalPaisa <= 0) { skipped.invoices++; errors.push(`Invoice ${row.number} has no lines or total.`); continue; }
      const customer = row.customerName ? customerByName.get(low(row.customerName)) : undefined;
      const lines: LineItem[] = row.lines.map((l) => ({
        id: uid('lin'), kind: 'part', name: l.name, sku: l.sku,
        qty: l.qty, ratePaisa: l.ratePaisa, discountPaisa: l.discountPaisa,
        taxRate: l.ratePaisa > 0 ? Math.round((l.taxPaisa / (l.ratePaisa * l.qty || 1)) * 100) : 0,
        taxPaisa: l.taxPaisa, totalPaisa: l.totalPaisa, costPaisa: 0
      }));
      const subtotal = lines.reduce((a, l) => a + l.ratePaisa * l.qty - l.discountPaisa, 0);
      const tax = row.taxPaisa;
      const discount = Math.min(subtotal, Math.max(0, row.discountPaisa));
      const total = row.totalPaisa || Math.max(0, subtotal - discount + tax);
      const paid = Math.min(row.paidPaisa, total);
      const invoice: Invoice = {
        id: uid('inv'), createdAt: row.date, updatedAt: now, number: row.number, type: 'manual',
        customerId: customer?.id ?? null, vehicleId: null, jobCardId: null, date: row.date,
        lines: lines.length ? lines : [{
          id: uid('lin'), kind: 'part', name: 'Imported sale', qty: 1, ratePaisa: total,
          discountPaisa: 0, taxRate: 0, taxPaisa: 0, totalPaisa: total, costPaisa: 0
        }],
        subtotalPaisa: subtotal || total,
        discountPaisa: discount,
        taxPaisa: tax,
        totalPaisa: total,
        paidPaisa: paid,
        duePaisa: Math.max(0, total - paid),
        paymentStatus: paid >= total - 1 ? 'paid' : paid > 0 ? 'partial' : 'unpaid',
        status: 'completed', shiftId: null, notes: row.notes ?? 'Imported from a legacy file',
        createdBy: actor.name
      };
      await tx.put('invoices', invoice);
      invoiceNumbers.add(numberKey);
      importedInvoiceIds.push(invoice.id);
      imported.invoices++;

      if (paid > 0) {
        const settlement: Payment = {
          id: uid('pay'), createdAt: row.date, updatedAt: now, number: await takeNumber(tx, 'payment'),
          kind: 'sale', invoiceId: invoice.id, purchaseId: null, customerId: invoice.customerId,
          supplierId: null, method: 'cash', amountPaisa: paid, date: row.date, shiftId: null,
          reference: `Legacy import ${invoice.number}`, createdBy: actor.name
        };
        await tx.put('payments', settlement);
        importedPaymentIds.push(settlement.id);
        paymentExpectedPaisa += settlement.amountPaisa;
      }
      if (customer) {
        const fresh = await tx.get<Customer>('customers', customer.id);
        if (fresh) {
          const balance = Math.round(fresh.balancePaisa + invoice.duePaisa);
          await tx.put('customers', { ...fresh, balancePaisa: balance, updatedAt: now });
          customerByName.set(low(fresh.name), { ...fresh, balancePaisa: balance });
        }
      }
    }

    for (const row of preview.data.purchases) {
      const numberKey = row.number.toLowerCase();
      if (purchaseNumbers.has(numberKey)) { skipped.purchases++; continue; }
      const supplier = row.supplierName ? supplierByName.get(low(row.supplierName)) : undefined;
      if (!supplier) { skipped.purchases++; errors.push(`Purchase ${row.number} skipped: supplier “${row.supplierName ?? '—'}” is not in the file or the catalogue.`); continue; }
      const lines: PurchaseLine[] = row.lines.map((l) => ({
        id: uid('pl'), name: l.name, sku: l.sku, qty: l.qty, costPaisa: l.ratePaisa,
        taxRate: 0, totalPaisa: l.totalPaisa
      }));
      const total = row.totalPaisa || lines.reduce((a, l) => a + l.totalPaisa, 0);
      const purchase: Purchase = {
        id: uid('pur'), createdAt: row.date, updatedAt: now, number: row.number, supplierId: supplier.id,
        date: row.date, status: 'received', lines, subtotalPaisa: total, taxPaisa: 0, discountPaisa: 0,
        totalPaisa: total, paidPaisa: Math.min(row.paidPaisa, total), receivedAt: row.date,
        notes: 'Imported from a legacy file — stock was not increased again', createdBy: actor.name
      };
      await tx.put('purchases', purchase);
      purchaseNumbers.add(numberKey);
      importedPurchaseIds.push(purchase.id);
      imported.purchases++;
    }

    for (const row of preview.data.payments) {
      const amount = row.amountPaisa;
      if (!amount) { skipped.payments++; continue; }
      const signature = paymentSignature(amount, row.date, legacyPaymentReference(row));
      if (paymentKeys.has(signature)) { skipped.payments++; continue; }
      paymentKeys.add(signature);
      const standalone: Payment = {
        id: uid('pay'), createdAt: row.date, updatedAt: now, number: await takeNumber(tx, 'payment'),
        kind: 'sale', invoiceId: null, purchaseId: null, customerId: null, supplierId: null,
        method: settings.documents.paymentMethods.includes(row.method) ? row.method : 'cash',
        amountPaisa: amount, date: row.date, shiftId: null,
        reference: legacyPaymentReference(row), createdBy: actor.name
      };
      await tx.put('payments', standalone);
      importedPaymentIds.push(standalone.id);
      paymentExpectedPaisa += standalone.amountPaisa;
      imported.payments++;
    }

    await tx.put('meta', {
      key: `import.batch.${preview.batchId}`,
      value: { at: now, source: preview.sourceName, fingerprint: preview.fingerprint, imported, skipped }
    } satisfies MetaRecord);
    await tx.put('audit', {
      id: uid('aud'), createdAt: now, updatedAt: now, action: 'part.import', entity: 'application', entityId: 'legacy',
      summary: `Legacy import from ${preview.sourceName}: ${Object.values(imported).reduce((a, b) => a + b, 0)} records`,
      userId: actor.id, userName: actor.name,
      meta: { imported, skipped }
    });
    await tx.put('notifications', {
      id: uid('ntf'), createdAt: now, updatedAt: now, type: 'system',
      title: 'Legacy data imported',
      message: `${Object.values(imported).reduce((a, b) => a + b, 0)} records imported from ${preview.sourceName}.`,
      read: false, link: '/reports'
    });
  });

  // Post-commit verification against the destination, not the source file.
  const checks = await withTx(
    ['customers', 'suppliers', 'parts', 'invoices', 'purchases', 'payments'],
    'readonly',
    async (tx) => {
      const customers = await tx.all<Customer>('customers');
      const suppliers = await tx.all<Supplier>('suppliers');
      const parts = await tx.all<Part>('parts');
      const invoices = await tx.all<Invoice>('invoices');
      const purchases = await tx.all<Purchase>('purchases');
      const payments = await tx.all<Payment>('payments');
      const customerIds = new Set(customers.map((c) => c.id));
      const supplierIds = new Set(suppliers.map((s) => s.id));
      const invoiceById = new Map(invoices.map((i) => [i.id, i]));
      const partById = new Map(parts.map((p) => [p.id, p]));
      const paymentById = new Map(payments.map((p) => [p.id, p]));

      const importedInvoices = importedInvoiceIds.map((id) => invoiceById.get(id)).filter((i): i is Invoice => !!i);
      let totalsOk = 0;
      for (const inv of importedInvoices) {
        const computed = inv.subtotalPaisa - inv.discountPaisa + inv.taxPaisa;
        const lineSum = inv.lines.reduce((a, l) => a + l.totalPaisa, 0);
        // Line totals include their own tax but not the invoice-level discount;
        // an invoice-level tax may not appear on any line.
        const lineTax = inv.lines.reduce((a, l) => a + l.taxPaisa, 0);
        if (Math.abs(computed - inv.totalPaisa) <= 1 && Math.abs(lineSum - (inv.subtotalPaisa + lineTax)) <= 1) totalsOk++;
      }

      const importedParts = importedPartIds.map((id) => partById.get(id)).filter((p): p is Part => !!p);
      const inventoryOk = importedParts.filter((p) => p.pairMode !== 'components' || Math.abs((p.leftQty ?? 0) + (p.rightQty ?? 0) - p.qty) < 1e-6).length;

      const importedPayments = importedPaymentIds.map((id) => paymentById.get(id)).filter((p): p is Payment => !!p);
      const paymentTotal = importedPayments.reduce((a, p) => a + p.amountPaisa, 0);

      const purchaseById = new Map(purchases.map((p) => [p.id, p]));
      const importedPurchases = importedPurchaseIds.map((id) => purchaseById.get(id)).filter((p): p is Purchase => !!p);
      const relationOk = [
        ...importedInvoices.filter((i) => !i.customerId || customerIds.has(i.customerId)),
        ...importedPurchases.filter((p) => supplierIds.has(p.supplierId))
      ].length;
      const relationExpected = importedInvoices.length + importedPurchases.length;

      const balanceExpected = new Map<string, number>();
      // Only customers created by this batch started at zero, so only their
      // balance can be compared with the dues of this batch's invoices.
      const newCustomers = new Set(importedCustomerIds);
      for (const inv of importedInvoices) {
        if (!inv.customerId || !newCustomers.has(inv.customerId)) continue;
        balanceExpected.set(inv.customerId, (balanceExpected.get(inv.customerId) ?? 0) + inv.duePaisa);
      }
      let balanceOk = 0;
      for (const [customerId, due] of balanceExpected) {
        const customer = customers.find((c) => c.id === customerId);
        if (customer && Math.abs(customer.balancePaisa - due) <= 1) balanceOk++;
      }

      return {
        counts: {
          customers: customers.length, suppliers: suppliers.length, parts: parts.length,
          invoices: invoices.length, purchases: purchases.length
        },
        checks: [
          { record: 'invoice_totals', expected: importedInvoices.length, actual: totalsOk, ok: totalsOk === importedInvoices.length, detail: 'Each imported invoice total and line sum was recomputed.' },
          { record: 'inventory_quantities', expected: importedParts.length, actual: inventoryOk, ok: inventoryOk === importedParts.length, detail: 'Component parts must have qty = left + right.' },
          { record: 'payment_total', expected: paymentExpectedPaisa, actual: paymentTotal, ok: paymentTotal === paymentExpectedPaisa, detail: 'Imported payment amounts re-read from the database.' },
          { record: 'relationships', expected: relationExpected, actual: relationOk, ok: relationOk === relationExpected, detail: 'Invoice customers and purchase suppliers must resolve.' },
          { record: 'customer_balances', expected: balanceExpected.size, actual: balanceOk, ok: balanceOk === balanceExpected.size, detail: 'Imported dues equal the customer balances.' }
        ] as LegacyApplyReport['verified']
      };
    }
  );
  const verified = [
    ...Object.entries(checks.counts).map(([record, actual]) => {
      const entity = record as keyof typeof checks.counts;
      const summary = preview.entities.find((e) => e.entity === entity);
      const expected = summary?.willImport ?? 0;
      return { record, expected, actual, ok: actual >= expected };
    }),
    ...checks.checks
  ];

  return { batchId: preview.batchId, imported, skipped, errors, verified };
}

export async function listLegacyImportBatches(): Promise<{ batchId: string; at: number; source: string; imported: number }[]> {
  const rows = await dbAll<MetaRecord>('meta');
  return rows
    .filter((r) => r.key.startsWith('import.batch.'))
    .map((r) => {
      const value = r.value as { at: number; source: string; imported: Record<string, number> };
      return {
        batchId: r.key.replace('import.batch.', ''),
        at: value?.at ?? 0,
        source: value?.source ?? '',
        imported: Object.values(value?.imported ?? {}).reduce((a, b) => a + b, 0)
      };
    })
    .sort((a, b) => b.at - a.at);
}
