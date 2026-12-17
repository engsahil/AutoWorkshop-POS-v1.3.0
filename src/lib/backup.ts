/**
 * Single-file backup / restore.
 *
 * Format (v1): JSON document
 *  { format: 'servixa-backup', version: 1, appVersion, createdAt, checksum,
 *    manifest: { counts, businessName, lastInvoiceNumber },
 *    data: { settings, sequences, users(depersonalised), customers, ... },
 *    assets: { logo, loginArt, heroArt } }
 *
 * Credentials: password hashes and salts are deliberately NOT exported. After a
 * restore you must set a new password for the administrator account (the import
 * dialog collects it). Other staff accounts are restored disabled until an
 * administrator resets their password.
 *
 * Restores are full-replace inside one IndexedDB transaction; on failure nothing
 * is committed. Existing data should be exported first (the UI offers this).
 */
import { DB_NAME, DATA_SCHEMA_VERSION, getSettings, mergeAppSettings, safeImageData, STORE_NAMES, openDB, withTx, type Tx, type StoreName } from './db';
import { clearSession, hashPassword, passwordIssues, passwordPolicyForRestore, randomSalt, safeUserPreferences, PASSWORD_HASH_ITERATIONS } from './auth';
import { uid } from './ids';
import { BACKUP_FORMAT, BACKUP_VERSION, APP_VERSION, type AppSettings, type Sequence, type User } from './types';
import {
  createSafetySnapshot, listSafetySnapshots, readSafetySnapshot, safetySnapshotKey,
  SAFETY_SNAPSHOT_INDEX_KEY, verifySafetySnapshot, type SafetySnapshotMeta
} from './migrations';

export const MAX_BACKUP_BYTES = 30 * 1024 * 1024;

const DATA_STORES: StoreName[] = [
  'customers', 'vehicles', 'parts', 'services', 'labor', 'suppliers', 'purchases', 'invoices',
  'payments', 'jobcards', 'returns', 'warranty', 'expenses', 'cashShifts', 'cashMovements',
  'stockMoves', 'audit', 'notifications'
];

export interface BackupFile {
  format: typeof BACKUP_FORMAT;
  version: number;
  appVersion: string;
  createdAt: number;
  checksum: string;
  manifest: {
    counts: Record<string, number>;
    businessName: string;
    lastInvoiceNumber?: string;
    exportedBy?: string;
  };
  data: {
    settings: AppSettings;
    sequences: Sequence[];
    users: Partial<User>[];
    /** Every other business store, keyed by store name. */
    [store: string]: unknown;
  };
  assets?: Record<string, string | null>;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function sanitizeUser(u: User): Partial<User> {
  return {
    id: u.id, createdAt: u.createdAt, updatedAt: u.updatedAt, username: u.username, name: u.name,
    role: u.role, email: u.email, phone: u.phone, active: u.active, isOwner: u.isOwner,
    avatar: u.avatar ?? null, preferences: u.preferences, lastLogin: u.lastLogin
  };
}

export async function buildBackup(exportedBy: string): Promise<BackupFile> {
  await openDB();
  let settings = await getSettings();
  let sequences: Sequence[] = [];
  let users: Partial<User>[] = [];
  const counts: Record<string, number> = {};
  const stores: Record<string, unknown[]> = {};
  // A single readonly transaction gives the export a consistent view even if
  // another tab is recording a sale while the backup is being made.
  await withTx(['settings', 'sequences', 'users', ...DATA_STORES], 'readonly', async (tx) => {
    const settingsRec = await tx.get<{ key: string; value: AppSettings }>('settings', 'app');
    if (settingsRec?.value) settings = settingsRec.value;
    sequences = await tx.all<Sequence>('sequences');
    users = (await tx.all<User>('users')).map(sanitizeUser);
    for (const store of DATA_STORES) {
      const rows = await tx.all<unknown>(store);
      stores[store] = rows;
      counts[store] = rows.length;
    }
  });
  counts.users = users.length;
  const data = { settings, sequences, users, ...stores } as unknown as BackupFile['data'];
  const invoices = (stores.invoices as { number: string; date: number }[]) ?? [];
  const lastInvoice = [...invoices].sort((a, b) => b.date - a.date)[0];
  const manifest: BackupFile['manifest'] = {
    counts,
    businessName: settings?.profile?.name ?? 'Servixa',
    lastInvoiceNumber: lastInvoice?.number,
    exportedBy
  };
  const checksum = await sha256Hex(JSON.stringify(data));
  const file: BackupFile = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: APP_VERSION,
    createdAt: Date.now(),
    checksum,
    manifest,
    data
  };
  return file;
}

export async function exportBackup(exportedBy: string): Promise<{ blob: Blob; filename: string; manifest: BackupFile['manifest'] }> {
  const file = await buildBackup(exportedBy);
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return { blob, filename: `servixa-backup-${stamp}.json`, manifest: file.manifest };
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ------------------------------ validation -------------------------------- */

export interface ValidationIssue {
  level: 'error' | 'warning';
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  file?: BackupFile;
}

export async function validateBackup(input: unknown): Promise<ValidationResult> {
  const issues: ValidationIssue[] = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, issues: [{ level: 'error', message: 'The file is not a Servixa backup (invalid JSON structure).' }] };
  }
  // Never mutate the caller's checksummed source when filling legacy defaults.
  const source = input as BackupFile;
  const file = { ...source, data: source.data && typeof source.data === 'object' && !Array.isArray(source.data)
    ? { ...source.data } : source.data } as BackupFile;
  if (file.format !== BACKUP_FORMAT) issues.push({ level: 'error', message: 'This file is not a Servixa backup (unrecognised format marker).' });
  if (!Number.isInteger(file.version) || file.version < 1) issues.push({ level: 'error', message: 'Missing or invalid backup version.' });
  else if (file.version > BACKUP_VERSION) issues.push({ level: 'error', message: `Backup version ${file.version} is newer than this app supports (${BACKUP_VERSION}). Update Servixa first.` });
  if (!file.manifest || typeof file.manifest !== 'object' || Array.isArray(file.manifest)) {
    issues.push({ level: 'error', message: 'Backup contains no valid manifest.' });
  } else if (file.manifest.counts != null && (
    typeof file.manifest.counts !== 'object' || Array.isArray(file.manifest.counts) ||
    Object.values(file.manifest.counts).some((count) => !Number.isSafeInteger(count) || count < 0)
  )) {
    issues.push({ level: 'error', message: 'Backup manifest has invalid record counts.' });
  }
  if (!file.data || typeof file.data !== 'object' || Array.isArray(file.data)) issues.push({ level: 'error', message: 'Backup contains no data section.' });

  if (issues.length) return { ok: false, issues };

  const stores = file.data as unknown as Record<string, unknown[]>;
  // Core collections must exist; business stores added in later versions
  // (warranty, labor, cash movements, notifications…) are optional so backups
  // from older software restore cleanly. The checksum is verified on the data
  // exactly as exported, so empty defaults are filled in after that check.
  for (const key of ['users', 'sequences']) {
    if (!Array.isArray(stores[key])) issues.push({ level: 'error', message: `Backup is missing the "${key}" collection.` });
  }
  const missingOptional: string[] = [];
  for (const key of DATA_STORES) {
    if (stores[key] == null) missingOptional.push(key);
    else if (!Array.isArray(stores[key])) issues.push({ level: 'error', message: `Backup collection "${key}" is not a list.` });
  }
  if (!file.data.settings || typeof file.data.settings !== 'object' || Array.isArray(file.data.settings)) {
    issues.push({ level: 'error', message: 'Backup is missing application settings.' });
  }
  if (issues.length) return { ok: false, issues };

  // checksum
  try {
    const checksum = await sha256Hex(JSON.stringify(file.data));
    if (file.checksum && checksum !== file.checksum) {
      issues.push({ level: 'error', message: 'Checksum mismatch — the backup file is corrupted or was modified after export.' });
    }
    if (!file.checksum) issues.push({ level: 'warning', message: 'Backup has no checksum; integrity could not be verified.' });
  } catch {
    issues.push({ level: 'warning', message: 'Checksum verification was not possible in this browser.' });
  }

  if (missingOptional.length) {
    for (const key of missingOptional) stores[key] = [];
    issues.push({ level: 'warning', message: `Older backup: no ${missingOptional.join(', ')} data — treated as empty.` });
  }
  // Every persisted record must have a stable, unique primary key. IndexedDB
  // would overwrite same-store duplicate IDs, so reject rather than silently lose rows.
  for (const store of [...DATA_STORES, 'users']) {
    const rows = stores[store];
    if (!Array.isArray(rows)) continue;
    const seen = new Set<string>();
    let missingId = 0;
    let duplicateId = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) { missingId++; continue; }
      const id = (row as { id?: unknown }).id;
      if (typeof id !== 'string' || !id.trim()) { missingId++; continue; }
      if (seen.has(id)) duplicateId++;
      seen.add(id);
    }
    if (missingId || duplicateId) {
      issues.push({ level: 'error', message: `Backup collection "${store}" has ${missingId} record(s) without an ID and ${duplicateId} duplicate ID(s).` });
    }
  }
  {
    const sequenceKeys = new Set<string>();
    const duplicates = (stores.sequences as { key?: unknown }[]).filter((row) => {
      const key = String(row?.key ?? '');
      if (!key) return true;
      if (sequenceKeys.has(key)) return true;
      sequenceKeys.add(key);
      return false;
    }).length;
    if (duplicates) issues.push({ level: 'error', message: `Backup has ${duplicates} missing or duplicate numbering sequence key(s).` });
  }

  // Inventory identity: one SKU, one item. A file that breaks this cannot be restored safely.
  {
    const seenSku = new Set<string>();
    const seenId = new Set<string>();
    let dupSku = 0;
    let dupId = 0;
    for (const part of stores.parts as { id?: string; sku?: string }[]) {
      const sku = String(part?.sku ?? '').trim().toUpperCase();
      if (sku) { if (seenSku.has(sku)) dupSku++; seenSku.add(sku); }
      const id = String(part?.id ?? '');
      if (id) { if (seenId.has(id)) dupId++; seenId.add(id); }
    }
    if (dupSku || dupId) issues.push({ level: 'error', message: `Backup inventory has ${dupSku} duplicate SKU(s) and ${dupId} duplicate ID(s); restoring it would create duplicate items.` });
    const bad = (stores.parts as { qty?: unknown }[]).filter((x) => !Number.isFinite(Number(x?.qty ?? 0))).length;
    if (bad) issues.push({ level: 'error', message: `${bad} inventory item(s) have an invalid stock quantity.` });
  }

  // Unique business keys mirror the IndexedDB constraints used by the live app.
  for (const [store, field, label] of [
    ['customers', 'code', 'customer code'], ['parts', 'sku', 'part SKU'],
    ['services', 'code', 'service code'], ['labor', 'code', 'labour code'],
    ['purchases', 'number', 'purchase number'], ['invoices', 'number', 'invoice number'],
    ['jobcards', 'number', 'job-card number'],
    ['returns', 'number', 'return number'], ['warranty', 'number', 'warranty number'],
    ['users', 'username', 'username']
  ] as const) {
    const seen = new Set<string>();
    let duplicate = 0;
    let missing = 0;
    for (const row of stores[store] as Record<string, unknown>[]) {
      const value = String(row?.[field] ?? '').trim().toLowerCase();
      if (!value) { missing++; continue; }
      if (seen.has(value)) duplicate++;
      seen.add(value);
    }
    if (duplicate || missing) issues.push({ level: 'error', message: `Backup has ${missing} missing and ${duplicate} duplicate ${label}${duplicate === 1 ? '' : 's'}.` });
  }
  // A payment number is a reference, not an IndexedDB unique key. Retain all
  // records and flag repeated references for human reconciliation; matching
  // references alone cannot establish that two financial transactions are the same.
  {
    const groups = new Map<string, string[]>();
    for (const payment of stores.payments as Record<string, unknown>[]) {
      const number = String(payment?.number ?? '').trim().toLowerCase();
      if (!number) continue;
      const ids = groups.get(number) ?? [];
      ids.push(String(payment?.id ?? '(missing ID)'));
      groups.set(number, ids);
    }
    const repeated = [...groups.values()].filter((ids) => ids.length > 1);
    if (repeated.length) issues.push({ level: 'warning', message:
      `${repeated.length} repeated payment number group(s) (${repeated.reduce((n, ids) => n + ids.length, 0)} records). All records are retained; review them for possible duplicates before relying on totals.` });
  }
  {
    const validRoles = new Set(['Administrator', 'Manager', 'Cashier', 'Mechanic', 'Inventory Manager']);
    let invalid = 0;
    for (const row of stores.users as Record<string, unknown>[]) {
      if (!row || typeof row !== 'object') continue;
      const username = String(row.username ?? '').trim().toLowerCase();
      const role = String(row.role ?? 'Cashier');
      if (!/^[a-z0-9._-]{3,32}$/.test(username) || !validRoles.has(role)) invalid++;
    }
    if (invalid) issues.push({ level: 'error', message: `Backup has ${invalid} user account(s) with an invalid username or role.` });
  }

  // Referential integrity
  const ids = (rows: { id?: string }[]) => new Set(rows.filter((r) => !!r && typeof r === 'object').map((r) => r.id).filter(Boolean) as string[]);
  const customerIds = ids(stores.customers as { id: string }[]);
  const vehicleIds = ids(stores.vehicles as { id: string }[]);
  const invoiceIds = ids(stores.invoices as { id: string }[]);
  const supplierIds = ids(stores.suppliers as { id: string }[]);
  const partIds = ids(stores.parts as { id: string }[]);
  const serviceIds = ids(stores.services as { id: string }[]);
  const laborIds = ids(stores.labor as { id: string }[]);
  const userIds = ids(stores.users as { id: string }[]);
  const purchaseIds = ids(stores.purchases as { id: string }[]);
  const jobcardIds = ids(stores.jobcards as { id: string }[]);
  const returnIds = ids(stores.returns as { id: string }[]);
  const warrantyIds = ids(stores.warranty as { id: string }[]);
  const cashShiftIds = ids(stores.cashShifts as { id: string }[]);

  const check = (rows: unknown[], fn: (r: Record<string, unknown>) => string | null, label: string) => {
    let bad = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) { bad++; continue; }
      const problem = fn(row as Record<string, unknown>);
      if (problem) bad++;
    }
    if (bad) issues.push({ level: 'error', message: `${bad} invalid ${label} record/reference(s); check that every related record exists in the backup.` });
  };

  check(stores.vehicles, (v) => (customerIds.has(v.customerId as string) ? null : 'customer'), 'vehicle');
  check(stores.parts, (p) => (p.supplierId && !supplierIds.has(p.supplierId as string) ? 'supplier' : null), 'part supplier');
  check(stores.invoices, (i) => (i.customerId && !customerIds.has(i.customerId as string) ? 'customer' : null), 'invoice customer');
  check(stores.invoices, (i) => (i.vehicleId && !vehicleIds.has(i.vehicleId as string) ? 'vehicle' : null), 'invoice vehicle');
  check(stores.invoices, (i) => (i.jobCardId && !jobcardIds.has(i.jobCardId as string) ? 'job card' : null), 'invoice job card');
  check(stores.invoices, (i) => {
    const lines = Array.isArray(i.lines) ? i.lines as Record<string, unknown>[] : [];
    const lineIds = new Set(lines.map((line) => String(line?.id ?? '')).filter(Boolean));
    if (lineIds.size !== lines.length) return 'duplicate invoice-line ID';
    return lines.some((line) => line?.refId && (
      line.kind === 'part' ? !partIds.has(String(line.refId)) :
        line.kind === 'service' ? !serviceIds.has(String(line.refId)) :
          line.kind === 'labor' ? !laborIds.has(String(line.refId)) : false
    )) ? 'catalogue item' : null;
  }, 'invoice line');
  check(stores.jobcards, (j) => (!customerIds.has(j.customerId as string) || !vehicleIds.has(j.vehicleId as string) ? 'customer/vehicle' : null), 'job card');
  check(stores.jobcards, (j) => (j.invoiceId && !invoiceIds.has(j.invoiceId as string) ? 'invoice' : null), 'job-card invoice');
  check(stores.jobcards, (j) => (j.mechanicId && !userIds.has(j.mechanicId as string) ? 'user' : null), 'job mechanic');
  check(stores.jobcards, (j) => {
    const lines = Array.isArray(j.lines) ? j.lines as Record<string, unknown>[] : [];
    const lineIds = new Set(lines.map((line) => String(line?.id ?? '')).filter(Boolean));
    if (lineIds.size !== lines.length) return 'duplicate job-line ID';
    return lines.some((line) => line?.refId && (
      line.kind === 'part' ? !partIds.has(String(line.refId)) :
        line.kind === 'service' ? !serviceIds.has(String(line.refId)) :
          line.kind === 'labor' ? !laborIds.has(String(line.refId)) : false
    )) ? 'catalogue item' : null;
  }, 'job line');
  check(stores.payments, (p) => (p.invoiceId && !invoiceIds.has(p.invoiceId as string) ? 'invoice' : null), 'payment invoice');
  check(stores.payments, (p) => (p.purchaseId && !purchaseIds.has(p.purchaseId as string) ? 'purchase' : null), 'payment purchase');
  check(stores.payments, (p) => (p.customerId && !customerIds.has(p.customerId as string) ? 'customer' : null), 'payment customer');
  check(stores.payments, (p) => (p.supplierId && !supplierIds.has(p.supplierId as string) ? 'supplier' : null), 'payment supplier');
  check(stores.purchases, (p) => (!supplierIds.has(p.supplierId as string) ? 'supplier' : null), 'purchase supplier');
  check(stores.purchases, (p) => {
    const lines = Array.isArray(p.lines) ? p.lines as Record<string, unknown>[] : [];
    const lineIds = new Set(lines.map((line) => String(line?.id ?? '')).filter(Boolean));
    if (lineIds.size !== lines.length) return 'duplicate purchase-line ID';
    return lines.some((line) => line?.partId && !partIds.has(String(line.partId))) ? 'part' : null;
  }, 'purchase line');
  check(stores.returns, (r) => (r.invoiceId && !invoiceIds.has(r.invoiceId as string) ? 'invoice' : null), 'return invoice');
  check(stores.returns, (r) => (r.customerId && !customerIds.has(r.customerId as string) ? 'customer' : null), 'return customer');
  check(stores.returns, (r) => {
    const lines = Array.isArray(r.lines) ? r.lines as Record<string, unknown>[] : [];
    const invoice = (stores.invoices as Record<string, unknown>[]).find((candidate) => candidate?.id === r.invoiceId);
    const invoiceLineIds = new Set((Array.isArray(invoice?.lines) ? invoice!.lines as Record<string, unknown>[] : []).map((line) => String(line?.id ?? '')));
    const lineIds = new Set(lines.map((line) => String(line?.id ?? '')).filter(Boolean));
    if (lineIds.size !== lines.length) return 'duplicate return-line ID';
    return lines.some((line) => line?.lineId && !invoiceLineIds.has(String(line.lineId))) ? 'original invoice line' : null;
  }, 'return line');
  check(stores.stockMoves, (m) => (!partIds.has(m.partId as string) ? 'part' : null), 'stock movement');
  check(stores.warranty, (w) => (!customerIds.has(w.customerId as string) ? 'customer' : null), 'warranty customer');
  check(stores.warranty, (w) => (w.vehicleId && !vehicleIds.has(w.vehicleId as string) ? 'vehicle' : null), 'warranty vehicle');
  check(stores.warranty, (w) => (w.invoiceId && !invoiceIds.has(w.invoiceId as string) ? 'invoice' : null), 'warranty invoice');
  check(stores.warranty, (w) => (w.partId && !partIds.has(w.partId as string) ? 'part' : null), 'warranty part');
  check(stores.warranty, (w) => (w.serviceId && !serviceIds.has(w.serviceId as string) ? 'service' : null), 'warranty service');
  check(stores.cashShifts, (s) => !userIds.has(s.userId as string) ? 'user' : null, 'cash shift user');
  check(stores.cashMovements, (m) => !cashShiftIds.has(m.shiftId as string) ? 'cash shift' : null, 'cash movement');
  check(stores.expenses, (e) => (!userIds.has(e.createdBy as unknown as string) && typeof e.createdBy === 'string' && e.createdBy.startsWith('usr_') ? 'user' : null), 'expense user');

  const userRows = (stores.users as unknown[]).filter((row): row is Record<string, unknown> =>
    !!row && typeof row === 'object' && !Array.isArray(row));
  if (!userRows.length) issues.push({ level: 'error', message: 'Backup contains no user accounts.' });
  const admins = userRows.filter((user) => user.role === 'Administrator');
  if (!admins.length) issues.push({ level: 'warning', message: 'Backup has no administrator account; you will become the administrator after restore.' });

  // Basic value sanity for the return-aware period calculations and payment/expense reports.
  const items = (stores.invoices as unknown[]).filter((row): row is Record<string, unknown> =>
    !!row && typeof row === 'object' && !Array.isArray(row));
  const invoiceMoneyFields = ['subtotalPaisa', 'discountPaisa', 'taxPaisa', 'totalPaisa', 'paidPaisa', 'duePaisa'];
  const badInvoices = items.filter((invoice) => invoiceMoneyFields.some((field) =>
    !Number.isSafeInteger(invoice[field]) || Number(invoice[field]) < 0
  )).length;
  if (badInvoices) issues.push({ level: 'error', message: `${badInvoices} invoice record(s) have invalid monetary values.` });
  const returnRows = (stores.returns as unknown[]).filter((row): row is Record<string, unknown> =>
    !!row && typeof row === 'object' && !Array.isArray(row));
  const returnMoneyFields = ['subtotalPaisa', 'taxPaisa', 'totalPaisa', 'refundPaisa'];
  const badReturns = returnRows.filter((ret) => returnMoneyFields.some((field) =>
    !Number.isSafeInteger(ret[field]) || Number(ret[field]) < 0
  )).length;
  if (badReturns) issues.push({ level: 'error', message: `${badReturns} return record(s) have invalid monetary values.` });
  const allowedMethods = new Set(['cash', 'card', 'bank', 'online']);
  const badExpenses = (stores.expenses as Record<string, unknown>[]).filter((expense) =>
    !Number.isSafeInteger(expense?.amountPaisa) || Number(expense?.amountPaisa) < 0 ||
    !allowedMethods.has(String(expense?.method ?? '')) || !['pending', 'approved'].includes(String(expense?.status ?? ''))
  ).length;
  if (badExpenses) issues.push({ level: 'error', message: `${badExpenses} expense record(s) have an invalid amount, method or approval status.` });
  const badPayments = (stores.payments as Record<string, unknown>[]).filter((payment) =>
    !Number.isSafeInteger(payment?.amountPaisa) || Number(payment?.amountPaisa) < 0 ||
    !allowedMethods.has(String(payment?.method ?? '')) || !['sale', 'purchase', 'refund', 'credit'].includes(String(payment?.kind ?? ''))
  ).length;
  if (badPayments) issues.push({ level: 'error', message: `${badPayments} payment record(s) have an invalid amount, method or kind.` });
  if (items.some((invoice) => Number(invoice.paidPaisa ?? 0) > Number(invoice.totalPaisa ?? 0) + 1)) {
    issues.push({ level: 'warning', message: 'Some invoices are paid above their total — check the source data.' });
  }
  if (issues.some((i) => i.level === 'error')) return { ok: false, issues, file };
  return { ok: true, issues, file };
}

export async function parseBackupFile(file: File): Promise<ValidationResult> {
  if (file.size > MAX_BACKUP_BYTES) {
    return { ok: false, issues: [{ level: 'error', message: `File is larger than ${Math.round(MAX_BACKUP_BYTES / 1024 / 1024)} MB.` }] };
  }
  if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
    return { ok: false, issues: [{ level: 'error', message: 'Only .json Servixa backup files can be imported.' }] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return { ok: false, issues: [{ level: 'error', message: 'The file is not valid JSON.' }] };
  }
  return validateBackup(parsed);
}

export interface RestoreOptions {
  adminUserId: string;
  newPassword: string;
  actorName?: string;
  safetySnapshot?: SafetySnapshotMeta;
}

export interface BackupImportResult {
  safetySnapshot: SafetySnapshotMeta;
  verified: true;
  counts: Record<string, number>;
  checks: string[];
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((key) => [key, stableValue((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(stableValue(a)) === JSON.stringify(stableValue(b));
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Unable to verify imported records.'));
  });
}

export async function importBackup(result: ValidationResult, options: RestoreOptions): Promise<BackupImportResult> {
  if (!result.ok || !result.file) throw new Error('Backup did not pass validation.');
  const file = result.file;
  const settings = mergeAppSettings(file.data.settings);
  const currentSettings = await getSettings();
  const restoredSecurity = passwordPolicyForRestore(settings.security, currentSettings.security);
  const issues = passwordIssues(options.newPassword, restoredSecurity);
  if (issues.length) throw new Error(`Administrator password: ${issues.join(' · ')}`);

  const safetySnapshot = options.safetySnapshot ?? await createSafetySnapshot('restore',
    `Before replacing this device with ${file.manifest?.businessName || 'a JSON backup'}`);
  if (!safetySnapshot.included) {
    throw new Error('A complete safety backup could not fit in the browser snapshot limit. No data was changed; sign in and create a full ZIP backup before replacing this workspace.');
  }
  const safetyCheck = await verifySafetySnapshot(safetySnapshot.id);
  if (!safetyCheck?.ok) throw new Error('The pre-import safety backup could not be verified. No data was changed.');
  const snapshotEntries: NonNullable<Awaited<ReturnType<typeof readSafetySnapshot>>>[] = [];
  for (const meta of await listSafetySnapshots()) {
    const entry = await readSafetySnapshot(meta.id);
    if (entry) snapshotEntries.push(entry);
  }
  if (!snapshotEntries.some((entry) => entry.meta.id === safetySnapshot.id && !!entry.data)) {
    throw new Error('The pre-import safety backup is missing. No data was changed.');
  }

  const salt = randomSalt();
  const passwordHash = await hashPassword(options.newPassword, salt);

  const users: User[] = (file.data.users as Partial<User>[]).map((u) => {
    const isChosen = u.id === options.adminUserId;
    return {
      id: u.id ?? uid('usr'),
      createdAt: u.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      username: String(u.username ?? 'user').trim().toLowerCase(),
      name: u.name ?? 'Staff',
      role: isChosen ? 'Administrator' : u.role ?? 'Cashier',
      email: u.email,
      phone: u.phone,
      active: isChosen ? true : false,
      isOwner: isChosen,
      passwordHash: isChosen ? passwordHash : '',
      salt: isChosen ? salt : '',
      iterations: PASSWORD_HASH_ITERATIONS,
      avatar: safeImageData(u.avatar),
      preferences: safeUserPreferences(u.preferences),
      lastLogin: u.lastLogin
    };
  });
  if (!users.length) throw new Error('Backup contained no users.');
  if (!users.some((u) => u.id === options.adminUserId)) {
    throw new Error('Choose an administrator account that exists in this backup.');
  }

  const restoredSettings: AppSettings = { ...settings, security: restoredSecurity, setupComplete: true };

  const sourceStores = file.data as unknown as Record<string, { id?: string }[]>;
  const expectedRows: Partial<Record<StoreName, unknown[]>> = {};
  for (const store of DATA_STORES) expectedRows[store] = [...(sourceStores[store] ?? [])];
  const now = Date.now();
  const notification = {
    id: uid('ntf'), createdAt: now, updatedAt: now, type: 'backup' as const,
    title: 'Backup restored',
    message: `Restored ${file.manifest?.counts?.invoices ?? 0} invoices and ${file.manifest?.counts?.customers ?? 0} customers from ${new Date(file.createdAt).toLocaleString()}.`,
    read: false, link: '/settings'
  };
  const audit = {
    id: uid('aud'), createdAt: now, updatedAt: now, action: 'backup.import',
    entity: 'application', entityId: 'all',
    summary: `Full restore from backup created ${new Date(file.createdAt).toLocaleString()}`,
    userId: options.adminUserId, userName: options.actorName ?? 'Administrator'
  };
  expectedRows.notifications = [...(expectedRows.notifications ?? []), notification];
  expectedRows.audit = [...(expectedRows.audit ?? []), audit];
  const expectedUsers = users;
  const expectedSequences = file.data.sequences;
  const expectedCounts: Record<string, number> = {
    ...Object.fromEntries(DATA_STORES.map((store) => [store, expectedRows[store]?.length ?? 0])),
    settings: 1, sequences: expectedSequences.length, users: expectedUsers.length
  };

  const db = await openDB();
  const allStores: StoreName[] = [...STORE_NAMES];
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(allStores, 'readwrite', { durability: 'strict' });
    let failed: unknown = null;
    tx.oncomplete = () => (failed ? reject(failed) : resolve());
    tx.onerror = () => reject(tx.error ?? new Error('Restore failed'));
    tx.onabort = () => reject(failed ?? tx.error ?? new Error('Restore aborted'));
    (async () => {
      try {
        for (const store of DATA_STORES) {
          const obj = tx.objectStore(store);
          obj.clear();
          for (const row of expectedRows[store] ?? []) {
            if (!row || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') {
              throw new Error(`Backup collection "${store}" contains a record without a valid ID.`);
            }
            obj.put(row);
          }
        }
        tx.objectStore('settings').clear();
        tx.objectStore('settings').put({ key: 'app', value: restoredSettings });
        tx.objectStore('sequences').clear();
        for (const seq of expectedSequences) tx.objectStore('sequences').put(seq);
        tx.objectStore('users').clear();
        for (const u of expectedUsers) tx.objectStore('users').put(u);
        tx.objectStore('meta').clear();
        tx.objectStore('meta').put({ key: 'restore.at', value: Date.now() });
        tx.objectStore('meta').put({ key: 'restore.source', value: file.manifest?.businessName ?? 'unknown' });
        tx.objectStore('meta').put({ key: 'schema.version', value: DATA_SCHEMA_VERSION });
        for (const entry of snapshotEntries) {
          tx.objectStore('meta').put({ key: safetySnapshotKey(entry.meta.id), value: entry });
        }
        tx.objectStore('meta').put({
          key: SAFETY_SNAPSHOT_INDEX_KEY, value: snapshotEntries.map((entry) => entry.meta)
        });
        tx.objectStore('notifications').put(notification);
        tx.objectStore('audit').put(audit);

        const verifyRows = async (store: StoreName, expected: unknown[], key: 'id' | 'key' = 'id') => {
          const actual = await requestValue(tx.objectStore(store).getAll()) as Record<string, unknown>[];
          if (actual.length !== expected.length) throw new Error(`Import verification failed for ${store}: expected ${expected.length} records, found ${actual.length}.`);
          const actualByKey = new Map(actual.map((row) => [String(row[key] ?? ''), row]));
          if (actualByKey.size !== actual.length) throw new Error(`Import verification found duplicate ${store} keys.`);
          for (const row of expected as Record<string, unknown>[]) {
            const id = String(row?.[key] ?? '');
            const saved = actualByKey.get(id);
            if (!id || !saved || !sameValue(saved, row)) throw new Error(`Import verification failed for a ${store} record (${id || 'missing key'}).`);
          }
        };
        for (const store of DATA_STORES) await verifyRows(store, expectedRows[store] ?? []);
        await verifyRows('users', expectedUsers, 'id');
        await verifyRows('sequences', expectedSequences, 'key');
        const settingsRows = await requestValue(tx.objectStore('settings').getAll()) as { key: string; value: AppSettings }[];
        if (settingsRows.length !== 1 || settingsRows[0].key !== 'app' || !sameValue(settingsRows[0].value, restoredSettings)) {
          throw new Error('Import verification failed for business settings.');
        }
        const savedSnapshot = await requestValue(tx.objectStore('meta').get(safetySnapshotKey(safetySnapshot.id))) as { value?: { data?: string } } | undefined;
        if (savedSnapshot?.value?.data !== snapshotEntries.find((entry) => entry.meta.id === safetySnapshot.id)?.data) {
          throw new Error('Import verification failed for the safety backup.');
        }
        const snapshotIndex = await requestValue(tx.objectStore('meta').get(SAFETY_SNAPSHOT_INDEX_KEY)) as { value?: SafetySnapshotMeta[] } | undefined;
        if (!snapshotIndex?.value?.some((meta) => meta.id === safetySnapshot.id)) {
          throw new Error('Import verification failed for the safety backup index.');
        }
        const schemaVersion = await requestValue(tx.objectStore('meta').get('schema.version')) as { value?: number } | undefined;
        if (schemaVersion?.value !== DATA_SCHEMA_VERSION) {
          throw new Error('Import verification failed for the restored database schema marker.');
        }
      } catch (err) {
        failed = err;
        try {
          tx.abort();
        } catch {
          /* noop */
        }
      }
    })();
  });

  clearSession();
  return {
    safetySnapshot,
    verified: true,
    counts: expectedCounts,
    checks: ['collection counts and IDs', 'business relationships and document lines', 'inventory, expenses, payments and returns', 'settings and the new administrator credential hash', 'pre-import safety backup checksum']
  };
}

/** Deliberate factory reset. Requires typing a confirmation phrase in the UI. */
export async function factoryReset(): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([...STORE_NAMES], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    for (const s of STORE_NAMES) tx.objectStore(s).clear();
  });
  localStorage.removeItem('servixa.session.v1');
  localStorage.removeItem('servixa.notif.sound');
}

export function estimateStorage(): { usage?: number; quota?: number } {
  // navigator.storage.estimate is optional and not available everywhere
  return {};
}

export async function storageInfo(): Promise<{ usage: number; quota: number } | null> {
  try {
    if (!navigator.storage?.estimate) return null;
    const est = await navigator.storage.estimate();
    return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
  } catch {
    return null;
  }
}

export const BACKUP_DB_NAME = DB_NAME;

export async function integrityReport(): Promise<{ level: 'ok' | 'warning' | 'error'; message: string }[]> {
  const out: { level: 'ok' | 'warning' | 'error'; message: string }[] = [];
  const [invoices, payments, customers, parts, jobs] = await Promise.all([
    withTx(['invoices'], 'readonly', (t) => t.all<{ id: string; totalPaisa: number; paidPaisa: number; duePaisa: number; customerId: string | null }>('invoices')),
    withTx(['payments'], 'readonly', (t) => t.all<{ id: string; invoiceId: string | null; amountPaisa: number; voided?: boolean; kind: string }>('payments')),
    withTx(['customers'], 'readonly', (t) => t.all<{ id: string; balancePaisa: number }>('customers')),
    withTx(['parts'], 'readonly', (t) => t.all<{ id: string; qty: number }>('parts')),
    withTx(['jobcards'], 'readonly', (t) => t.all<{ id: string; invoiceId?: string }>('jobcards'))
  ]);
  const badTotals = invoices.filter((i) => Math.abs(i.totalPaisa - (i.paidPaisa + i.duePaisa)) > 1);
  out.push(badTotals.length
    ? { level: 'error', message: `${badTotals.length} invoice(s) where paid + due ≠ total.` }
    : { level: 'ok', message: 'Invoice totals reconcile with paid and due amounts.' });

  const moves = await withTx(['stockMoves'], 'readonly', (t) => t.all<{ partId: string; qty: number }>('stockMoves'));
  const ledger = new Map<string, number>();
  for (const m of moves) ledger.set(m.partId, (ledger.get(m.partId) ?? 0) + Number(m.qty));
  const drift = (parts as { id: string; qty: number; pairMode?: string }[])
    .filter((p) => ledger.has(p.id) && Math.abs((ledger.get(p.id) ?? 0) - p.qty) > 1e-6).length;
  out.push(drift
    ? { level: 'warning', message: `${drift} item(s) have stock that differs from their movement history (previous + purchases − sales).` }
    : { level: 'ok', message: 'Stock matches movement history (previous + purchases − sales).' });

  const negative = parts.filter((p) => p.qty < 0);
  out.push(negative.length
    ? { level: 'warning', message: `${negative.length} part(s) have negative stock.` }
    : { level: 'ok', message: 'No negative stock quantities.' });

  const invoiceIds = new Set(invoices.map((i) => i.id));
  const orphanPayments = payments.filter((p) => p.invoiceId && !invoiceIds.has(p.invoiceId));
  out.push(orphanPayments.length
    ? { level: 'error', message: `${orphanPayments.length} payment(s) reference missing invoices.` }
    : { level: 'ok', message: 'All payments reference existing invoices.' });

  const unlinkedJobs = jobs.filter((j) => j.invoiceId && !invoiceIds.has(j.invoiceId));
  out.push(unlinkedJobs.length
    ? { level: 'error', message: `${unlinkedJobs.length} job card(s) reference missing invoices.` }
    : { level: 'ok', message: 'Job card invoice links are intact.' });

  const balanceDrift = customers.filter((c) => !Number.isFinite(c.balancePaisa));
  out.push(balanceDrift.length
    ? { level: 'error', message: 'Customer balances contain invalid values.' }
    : { level: 'ok', message: 'Customer balances are numeric and consistent.' });
  return out;
}

export type { Tx };
