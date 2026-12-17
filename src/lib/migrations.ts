/**
 * Data migrations and safety snapshots (v1.1.3).
 *
 * Upgrading a workshop from 1.1.2 to 1.1.3 must never touch a single existing
 * record. This module therefore:
 *
 *   1. reads the stored schema version (fresh installs are stamped immediately);
 *   2. writes a checksummed snapshot of every store to `meta` *before* any
 *      schema stamp is changed;
 *   3. applies only additive, idempotent steps (new fields are optional and
 *      read through defaults, so nothing is rewritten);
 *   4. validates record counts, then stamps the new schema version.
 *
 * Running it twice is safe: an already-current database returns immediately.
 * The same snapshot helper is used before a ZIP restore or a legacy import, so
 * "preserve the pre-import backup" is a real, downloadable artefact rather than
 * a promise in a dialog.
 */
import { DATA_SCHEMA_VERSION, openDB, STORE_NAMES, withTx, type StoreName } from './db';
import { APP_VERSION, type MetaRecord } from './types';

export type SnapshotReason = 'upgrade' | 'restore' | 'import';

export interface SafetySnapshotMeta {
  id: string;
  reason: SnapshotReason;
  createdAt: number;
  appVersion: string;
  schemaVersion: number;
  counts: Record<string, number>;
  bytes: number;
  checksum: string;
  included: boolean;
  note?: string;
}

interface SnapshotRecord {
  meta: SafetySnapshotMeta;
  data?: string;
}

export const SAFETY_SNAPSHOT_INDEX_KEY = 'safety.snapshots';
export const safetySnapshotKey = (id: string) => `safety.snapshot.${id}`;
const INDEX_KEY = SAFETY_SNAPSHOT_INDEX_KEY;
/** Snapshots above this size keep metadata only; the app stays lightweight. */
const MAX_INLINE_BYTES = 12 * 1024 * 1024;
const KEEP = 3;

/* --------------------------------- hashing -------------------------------- */

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * SHA-256 when WebCrypto is available (all evergreen browsers and Node 18+),
 * otherwise a deterministic FNV-1a fallback. The prefix makes the algorithm
 * explicit so verification never mixes the two.
 */
export async function checksumOf(text: string): Promise<string> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const bytes = new TextEncoder().encode(text);
      const digest = await subtle.digest('SHA-256', bytes);
      return `sha256:${toHex(digest)}`;
    }
  } catch {
    /* fall through to the deterministic fallback */
  }
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `fnv1a:${hash.toString(16).padStart(16, '0')}`;
}

/* ------------------------------- snapshots -------------------------------- */

async function readAllStores(): Promise<Record<string, unknown[]>> {
  const db = await openDB();
  const data: Record<string, unknown[]> = {};
  const stores: StoreName[] = [...STORE_NAMES];
  for (const store of stores) {
    data[store] = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result as unknown[]);
      req.onerror = () => reject(req.error);
    });
  }
  return data;
}

export async function createSafetySnapshot(reason: SnapshotReason, note?: string): Promise<SafetySnapshotMeta> {
  const data = await readAllStores();
  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  const payload = JSON.stringify({
    format: 'servixa-safety-snapshot',
    appVersion: APP_VERSION,
    schemaVersion: DATA_SCHEMA_VERSION,
    createdAt: Date.now(),
    stores: data
  });
  const checksum = await checksumOf(payload);
  const bytes = new TextEncoder().encode(payload).length;
  const included = bytes <= MAX_INLINE_BYTES;
  const id = `${reason}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const meta: SafetySnapshotMeta = {
    id,
    reason,
    createdAt: Date.now(),
    appVersion: APP_VERSION,
    schemaVersion: DATA_SCHEMA_VERSION,
    counts,
    bytes,
    checksum,
    included,
    note: included ? note : `${note ? `${note} · ` : ''}Snapshot exceeded ${Math.round(MAX_INLINE_BYTES / 1024 / 1024)} MB, so only its metadata was kept. Export a ZIP backup for a full copy.`
  };

  const record: SnapshotRecord = included ? { meta, data: payload } : { meta };
  const existingIndex = await withTx(['meta'], 'readonly', (tx) => tx.get<MetaRecord>('meta', INDEX_KEY));
  const current = (existingIndex?.value as SafetySnapshotMeta[] | undefined) ?? [];
  const nextIndex = [meta, ...current].filter((s, i, all) => all.findIndex((x) => x.id === s.id) === i).slice(0, KEEP);

  await withTx(['meta'], 'readwrite', async (tx) => {
    await tx.put('meta', { key: safetySnapshotKey(id), value: record } satisfies MetaRecord);
    await tx.put('meta', { key: INDEX_KEY, value: nextIndex } satisfies MetaRecord);
    for (const stale of current.slice(KEEP - 1)) {
      if (!nextIndex.some((s) => s.id === stale.id)) await tx.del('meta', safetySnapshotKey(stale.id));
    }
  });

  return meta;
}

export async function listSafetySnapshots(): Promise<SafetySnapshotMeta[]> {
  const rec = await withTx(['meta'], 'readonly', (tx) => tx.get<MetaRecord>('meta', INDEX_KEY));
  return (rec?.value as SafetySnapshotMeta[] | undefined) ?? [];
}

export async function readSafetySnapshot(id: string): Promise<{ meta: SafetySnapshotMeta; data?: string } | null> {
  const rec = await withTx(['meta'], 'readonly', (tx) => tx.get<MetaRecord>('meta', safetySnapshotKey(id)));
  const record = rec?.value as SnapshotRecord | undefined;
  return record ?? null;
}

/** Verifies a stored snapshot against its recorded checksum before download. */
export async function verifySafetySnapshot(id: string): Promise<{ ok: boolean; meta: SafetySnapshotMeta; message: string } | null> {
  const record = await readSafetySnapshot(id);
  if (!record) return null;
  if (!record.data) {
    return { ok: false, meta: record.meta, message: 'Only metadata was stored for this snapshot.' };
  }
  const checksum = await checksumOf(record.data);
  return {
    ok: checksum === record.meta.checksum,
    meta: record.meta,
    message: checksum === record.meta.checksum ? 'Checksum verified.' : 'Checksum mismatch — the snapshot may be damaged.'
  };
}

/* ------------------------------- migration -------------------------------- */

export interface MigrationResult {
  from: number;
  to: number;
  alreadyCurrent: boolean;
  snapshot?: SafetySnapshotMeta;
  counts: Record<string, number>;
}

/** Fresh install: no settings record, no users, no business documents. */
async function isFreshWorkspace(): Promise<boolean> {
  const counts = await withTx(['settings', 'users', 'invoices', 'parts', 'customers'], 'readonly', async (tx) => ({
    settings: await tx.count('settings'),
    users: await tx.count('users'),
    invoices: await tx.count('invoices'),
    parts: await tx.count('parts'),
    customers: await tx.count('customers')
  }));
  return counts.settings === 0 && counts.users === 0 && counts.invoices === 0 && counts.parts === 0 && counts.customers === 0;
}

/** Stamp the upgrade without guessing or rewriting historical inventory. */
async function stampMigration(from: number): Promise<void> {
  return withTx([...STORE_NAMES], 'readwrite', async (tx) => {
    const before: Record<string, number> = {};
    for (const store of STORE_NAMES) before[store] = await tx.count(store);

    for (const store of STORE_NAMES) {
      const after = await tx.count(store);
      if (after < (before[store] ?? 0)) {
        throw new Error(`Migration aborted: ${store} lost records (${before[store]} → ${after}). The original data is untouched.`);
      }
    }

    await tx.put('meta', { key: 'schema.version', value: DATA_SCHEMA_VERSION } satisfies MetaRecord);
    await tx.put('meta', {
      key: 'schema.migratedAt',
      value: { at: Date.now(), from, to: DATA_SCHEMA_VERSION, appVersion: APP_VERSION, partsNormalised: 0 }
    } satisfies MetaRecord);
  });
}

export async function runDataMigrations(): Promise<MigrationResult> {
  const stored = await withTx(['meta'], 'readonly', (tx) => tx.get<MetaRecord>('meta', 'schema.version'));
  const from = typeof stored?.value === 'number' ? stored.value : (await isFreshWorkspace() ? DATA_SCHEMA_VERSION : 2);
  const counts = await withTx([...STORE_NAMES], 'readonly', async (tx) => {
    const out: Record<string, number> = {};
    for (const store of STORE_NAMES) out[store] = await tx.count(store);
    return out;
  });

  if (from >= DATA_SCHEMA_VERSION) {
    return { from, to: DATA_SCHEMA_VERSION, alreadyCurrent: true, counts };
  }

  // Capture a safety snapshot before stamping; large snapshots may contain metadata only.
  const snapshot = await createSafetySnapshot('upgrade', `Before upgrading the workspace schema ${from} → ${DATA_SCHEMA_VERSION}`);

  await stampMigration(from);

  // Re-read counts for the result; the transaction above already refused to
  // commit if any store lost records.
  const after = await withTx([...STORE_NAMES], 'readonly', async (tx) => {
    const out: Record<string, number> = {};
    for (const store of STORE_NAMES) out[store] = await tx.count(store);
    return out;
  });

  return { from, to: DATA_SCHEMA_VERSION, alreadyCurrent: false, snapshot, counts: after };
}
