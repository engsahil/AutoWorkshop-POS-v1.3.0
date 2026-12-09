import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace } from '../../test/workspace';
import { DATA_SCHEMA_VERSION, dbGet, putOne, resetDatabase, withTx } from '../db';
import { checksumOf, listSafetySnapshots, runDataMigrations, verifySafetySnapshot } from '../migrations';
import type { Customer, MetaRecord, Part } from '../types';

const now = 1_760_000_000_000;

async function seedLegacyPart(): Promise<Part> {
  const part: Part = {
    id: 'prt_legacy', createdAt: now, updatedAt: now, sku: 'MIR-OLD', name: 'Legacy mirror',
    category: 'Body', costPaisa: 100_000, pricePaisa: 200_000, qty: 7,
    reorderLevel: 1, unit: 'pcs', taxRate: 0, archived: false,
    pairMode: 'components', leftQty: 4, rightQty: 2
  };
  await putOne('parts', part);
  const customer: Customer = {
    id: 'cus_legacy', createdAt: now, updatedAt: now, code: 'CUS-900', name: 'Legacy customer',
    phone: '0300-0000000', balancePaisa: 0, archived: false
  };
  await putOne('customers', customer);
  await withTx(['meta'], 'readwrite', (tx) => tx.put('meta', { key: 'schema.version', value: 2 } satisfies MetaRecord));
  return part;
}

describe('data migrations', () => {
  beforeEach(async () => {
    await resetWorkspace();
  });

  it('reports a fresh workspace as current without writing a snapshot', async () => {
    // No settings and no users yet: a brand-new device has nothing to migrate.
    await resetDatabase();
    const result = await runDataMigrations();
    expect(result.alreadyCurrent).toBe(true);
    expect(result.to).toBe(DATA_SCHEMA_VERSION);
    expect(result.snapshot).toBeUndefined();
    expect(await listSafetySnapshots()).toHaveLength(0);
  });

  it('snapshots existing data, preserves paired counts and stamps the schema', async () => {
    await seedLegacyPart();
    const result = await runDataMigrations();

    expect(result.alreadyCurrent).toBe(false);
    expect(result.from).toBe(2);
    expect(result.to).toBe(DATA_SCHEMA_VERSION);
    expect(result.snapshot?.reason).toBe('upgrade');
    expect(result.snapshot?.checksum).toMatch(/^(sha256|fnv1a):/);
    expect(result.counts.parts).toBe(1);

    const part = await dbGet<Part>('parts', 'prt_legacy');
    expect(part).toMatchObject({ leftQty: 4, rightQty: 2, qty: 7 });

    const stamp = await dbGet<MetaRecord>('meta', 'schema.version');
    expect(stamp?.value).toBe(DATA_SCHEMA_VERSION);
    const moved = await dbGet<{ value: { from: number; to: number; partsNormalised: number } }>('meta', 'schema.migratedAt');
    expect(moved?.value).toMatchObject({ from: 2, to: DATA_SCHEMA_VERSION, partsNormalised: 0 });

    const snapshots = await listSafetySnapshots();
    expect(snapshots).toHaveLength(1);
    const verified = await verifySafetySnapshot(snapshots[0].id);
    expect(verified?.ok).toBe(true);
    expect(verified?.message).toMatch(/verified/i);
  });

  it('is idempotent and does not take a second snapshot', async () => {
    await seedLegacyPart();
    await runDataMigrations();
    const second = await runDataMigrations();
    expect(second.alreadyCurrent).toBe(true);
    expect(await listSafetySnapshots()).toHaveLength(1);
  });

  it('produces a stable checksum for the same content', async () => {
    const a = await checksumOf('servixa');
    expect(a).toBe(await checksumOf('servixa'));
    expect(a).not.toBe(await checksumOf('servixa '));
  });

  it('keeps a snapshot payload that can be read back in full', async () => {
    await seedLegacyPart();
    const result = await runDataMigrations();
    const stored = await withTx(['meta'], 'readonly', (tx) =>
      tx.get<{ key: string; value: { meta: { id: string }; data?: string } }>('meta', `safety.snapshot.${result.snapshot!.id}`));
    const record = stored?.value;
    expect(record?.meta.id).toBe(result.snapshot!.id);
    expect(record?.data?.length ?? 0).toBeGreaterThan(0);
    const payload = JSON.parse(record!.data!) as { stores: Record<string, unknown[]> };
    expect(payload.stores.parts).toHaveLength(1);
    expect(payload.stores.customers).toHaveLength(1);
  });
});

describe('legacy component quantities', () => {
  beforeEach(async () => { await resetWorkspace(); });

  it('preserves ambiguous, inconsistent and already-correct stock through repeated upgrades', async () => {
    const template = await seedLegacyPart();
    const rows: Part[] = [
      { ...template, id: 'missing-both', sku: 'LEG-A', qty: 154, leftQty: undefined, rightQty: undefined },
      { ...template, id: 'missing-one', sku: 'LEG-B', qty: 154, leftQty: 50, rightQty: undefined },
      { ...template, id: 'inconsistent', sku: 'LEG-C', qty: 154, leftQty: 77, rightQty: 76 },
      { ...template, id: 'consistent', sku: 'LEG-D', qty: 154, leftQty: 77, rightQty: 77 }
    ];
    for (const part of rows) await putOne('parts', part);
    await runDataMigrations();
    for (const part of rows) expect(await dbGet<Part>('parts', part.id)).toEqual(part);
    await runDataMigrations();
    for (const part of rows) expect(await dbGet<Part>('parts', part.id)).toEqual(part);
  });
});

describe('ambiguous component stock after upgrade', () => {
  beforeEach(async () => { await resetWorkspace(); });
  it('blocks stock mutations until both sides are explicitly counted', async () => {
    const original = await seedLegacyPart();
    await runDataMigrations();
    const { sell } = await import('../transactions');
    const { adjustStock } = await import('../repo');
    const input = { customerId: null, vehicleId: null, actor: { id: 'u', name: 'Owner' }, opId: 'legacy-sale',
      lines: [{ kind: 'part' as const, refId: original.id, qty: 1, ratePaisa: 1, piece: 'left' as const }], payments: [] };
    await expect(sell(input)).rejects.toThrow(/inconsistent/i);
    await expect(adjustStock({ partId: original.id, leftQty: 4, reason: 'Count' }, input.actor)).rejects.toThrow(/inconsistent/i);
    expect(await dbGet<Part>('parts', original.id)).toEqual(original);
    await adjustStock({ partId: original.id, leftQty: 4, rightQty: 3, reason: 'Physical count' }, input.actor);
    await sell(input);
    expect(await dbGet<Part>('parts', original.id)).toMatchObject({ leftQty: 3, rightQty: 3, qty: 6 });
  });
});
