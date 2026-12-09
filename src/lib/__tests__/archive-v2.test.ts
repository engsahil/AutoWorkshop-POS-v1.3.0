import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace, owner } from '../../test/workspace';
import { dbAll, putOne } from '../db';
import {
  ARCHIVE_FORMAT, ARCHIVE_VERSION, buildDataArchive, buildZip, parseDataArchive,
  planRestore, applyRestore, readCurrentIndex, type ArchiveManifest
} from '../dataArchive';
import { checksumOf, listSafetySnapshots } from '../migrations';
import { APP_VERSION, SCHEMA_VERSION } from '../types';
import type { Part } from '../types';

const encoder = new TextEncoder();
const PART_HEADER = [
  'id', 'createdAt', 'updatedAt', 'sku', 'barcode', 'name', 'category', 'subcategory', 'brand',
  'compatibility', 'description', 'costPaisa', 'pricePaisa', 'minPricePaisa', 'qty', 'reorderLevel',
  'unit', 'supplierId', 'location', 'taxRate', 'warrantyMonths', 'archived'
];
const PART_ROW = [
  'prt_a', '0', '0', 'SKU-1', '', 'Mirror', 'Body', '', '', '', '', '0', '100000', '0', '4', '0',
  'pcs', '', '', '0', '0', 'false'
];

function manifest(extra: Partial<ArchiveManifest> = {}): ArchiveManifest {
  return {
    format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, app: 'servixa', appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION, exportStartedAt: 1, exportCompletedAt: 2, cutoffAt: 2, createdAt: 1,
    businessName: 'Test Workshop', exportedBy: 'Tester', counts: {}, files: [], checksums: {},
    relationships: [], assets: [], notes: '', ...extra
  };
}

async function makeArchive(m: ArchiveManifest, files: Record<string, string>): Promise<File> {
  const blobs = [
    { name: 'manifest.json', bytes: encoder.encode(JSON.stringify(m)) },
    ...Object.entries(files).map(([name, text]) => ({ name, bytes: encoder.encode(text) }))
  ];
  const blob = await buildZip(blobs);
  return new File([blob], 'archive.zip', { type: 'application/zip' });
}

const csv = (header: string[], rows: string[][]) =>
  [header.join(','), ...rows.map((r) => r.join(','))].join('\r\n');

describe('archive v2', () => {
  beforeEach(async () => {
    await resetWorkspace();
  });

  it('round-trips a paired product with checksums and a cut-off', async () => {
    const now = Date.now();
    const part: Part = {
      id: 'prt_pair', createdAt: now, updatedAt: now, sku: 'MIR-PAIR', name: 'Side Mirror Set',
      category: 'Body', costPaisa: 100_000, pricePaisa: 250_000, piecePricePaisa: 130_000,
      qty: 7, reorderLevel: 1, unit: 'pair', taxRate: 0, archived: false,
      pairMode: 'components', pairLabel: 'mirror', leftQty: 4, rightQty: 3
    };
    await putOne('parts', part);

    const built = await buildDataArchive('Tester');
    expect(built.manifest.version).toBe(2);
    expect(built.manifest.app).toBe('servixa');
    expect(built.manifest.cutoffAt).toBe(built.manifest.exportCompletedAt);
    expect(built.manifest.cutoffAt).toBeGreaterThanOrEqual(built.manifest.exportStartedAt);
    expect(Object.keys(built.manifest.checksums)).toContain('parts.csv');
    expect(built.manifest.files.find((f) => f.file === 'parts.csv')?.checksum).toMatch(/^(sha256|fnv1a):/);
    expect(built.filename).toMatch(/^servixa-workshop-backup-/);

    const parsed = await parseDataArchive(new File([built.blob], built.filename));
    expect(parsed.issues.filter((i) => i.level === 'error')).toHaveLength(0);
    expect(parsed.issues.some((i) => i.level === 'warning' && /checksums verified/.test(i.message))).toBe(true);
    expect(parsed.tables.parts.find((p) => p.id === 'prt_pair')).toMatchObject({
      pairMode: 'components', leftQty: 4, rightQty: 3, piecePricePaisa: 130_000
    });
  });

  it('accepts a file from before paired columns existed', async () => {
    const text = csv(PART_HEADER, [PART_ROW]);
    const m = manifest({ version: 2, checksums: { 'parts.csv': await checksumOf(text) } });
    const parsed = await parseDataArchive(await makeArchive(m, { 'parts.csv': text }));

    expect(parsed.issues.filter((i) => i.level === 'error')).toHaveLength(0);
    expect(parsed.tables.parts).toHaveLength(1);
    expect(parsed.tables.parts[0].name).toBe('Mirror');
    expect(parsed.issues.some((i) => i.level === 'warning' && /predates 5 new column/.test(i.message))).toBe(true);
    expect(parsed.issues.some((i) => i.level === 'error')).toBe(false);
  });

  it('blocks a restore when a checksum does not match', async () => {
    const text = csv(PART_HEADER, [PART_ROW]);
    const m = manifest({ checksums: { 'parts.csv': 'sha256:deadbeef' } });
    const parsed = await parseDataArchive(await makeArchive(m, { 'parts.csv': text }));
    expect(parsed.issues.some((i) => i.level === 'error' && /integrity check/.test(i.message))).toBe(true);

    const plan = planRestore(parsed, 'merge', await readCurrentIndex());
    expect(plan.errors.length).toBeGreaterThan(0);
  });

  it('flags a manifest file that is missing from the ZIP', async () => {
    const m = manifest({ checksums: { 'parts.csv': 'sha256:abc', 'invoices.csv': 'sha256:def' } });
    const parsed = await parseDataArchive(await makeArchive(m, {}));
    expect(parsed.issues.some((i) => i.level === 'error' && /missing from the archive/.test(i.message))).toBe(true);
  });

  it('still reports a required column when an old file lacks it', async () => {
    const badHeader = PART_HEADER.filter((h) => h !== 'name');
    const text = csv(badHeader, [PART_ROW.filter((_, i) => PART_HEADER[i] !== 'name')]);
    const m = manifest({ checksums: { 'parts.csv': await checksumOf(text) } });
    const parsed = await parseDataArchive(await makeArchive(m, { 'parts.csv': text }));
    expect(parsed.issues.some((i) => i.level === 'error')).toBe(true);
    expect(parsed.issues.some((i) => i.level === 'error' && /missing column\(s\): name/.test(i.message))).toBe(true);
  });

  it('warns when an archive predates checksums instead of failing', async () => {
    const text = csv(PART_HEADER, [PART_ROW]);
    const parsed = await parseDataArchive(await makeArchive(manifest({ version: 1 }), { 'parts.csv': text }));
    expect(parsed.issues.filter((i) => i.level === 'error')).toHaveLength(0);
    expect(parsed.issues.some((i) => i.level === 'warning' && /no file checksums/.test(i.message))).toBe(true);
  });

  it('keeps a safety snapshot before an archive merge', async () => {
    const now = Date.now();
    const part: Part = {
      id: 'prt_old', createdAt: now, updatedAt: now, sku: 'OLD-1', name: 'Existing part',
      category: 'General', costPaisa: 0, pricePaisa: 1000, qty: 1, reorderLevel: 0,
      unit: 'pcs', taxRate: 0, archived: false
    };
    await putOne('parts', part);
    const built = await buildDataArchive('Tester');
    const parsed = await parseDataArchive(new File([built.blob], built.filename));
    const plan = planRestore(parsed, 'merge', await readCurrentIndex());
    const result = await applyRestore(parsed, plan, { mode: 'merge', actorName: owner.name, actorId: owner.id });

    expect(result.safetySnapshot?.reason).toBe('import');
    expect(result.safetySnapshot?.checksum).toMatch(/^(sha256|fnv1a):/);
    expect(await listSafetySnapshots()).toHaveLength(1);
    expect((await dbAll<Part>('parts')).length).toBeGreaterThanOrEqual(1);
  });
});
