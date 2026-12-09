import { describe, it, expect } from 'vitest';
import { matches, normalise, partSearchKeys, rank, rankParts, scoreCandidate, tokensOf } from '../search';
import type { Part } from '../types';

const part = (patch: Partial<Part> & { name: string; sku: string }): Part => ({
  id: patch.sku, createdAt: 0, updatedAt: 0, category: 'General', costPaisa: 0,
  pricePaisa: 0, qty: 0, reorderLevel: 0, unit: 'pcs', taxRate: 0, archived: false, ...patch
});

const pads = part({ name: 'Brake Pad Set — Front (Ceramic)', sku: 'BRK-1001', brand: 'Bosch', category: 'Brakes', location: 'A1' });
const mirror = part({ name: 'Side Mirror', sku: 'MIR-2002', category: 'Body', compatibility: 'Corolla 2014-2019' });
const bulb = part({ name: 'Headlight Bulb H4', sku: 'LGT-3003', barcode: '8901234567890' });

describe('search primitives', () => {
  it('normalises case, accents and punctuation', () => {
    expect(normalise('  Brake-Pad  ')).toBe('brake pad');
    expect(normalise('Citroën C3')).toBe('citroen c3');
    expect(normalise(undefined)).toBe('');
    expect(tokensOf('Pad, Brake')).toEqual(['pad', 'brake']);
  });

  it('requires every token but accepts any word order', () => {
    expect(matches('brake pad', pads.name)).toBe(true);
    expect(matches('pad brake', pads.name)).toBe(true);
    expect(matches('brake clutch', pads.name)).toBe(false);
    expect(matches('', pads.name)).toBe(true);
    expect(matches('8901', bulb.barcode)).toBe(true);
  });

  it('scores exact SKU matches above name fragments', () => {
    const exact = scoreCandidate({ item: pads, keys: partSearchKeys(pads) }, tokensOf('BRK-1001'));
    const fragment = scoreCandidate({ item: pads, keys: partSearchKeys(pads) }, tokensOf('ceramic'));
    expect(exact).toBeGreaterThan(fragment);
    expect(scoreCandidate({ item: pads, keys: partSearchKeys(pads) }, ['zzz'])).toBe(-1);
  });

  it('ranks by relevance and keeps insertion order for ties', () => {
    const catalogue = [mirror, pads, bulb];
    expect(rankParts(catalogue, 'brk 1001')[0]).toBe(pads);
    expect(rankParts(catalogue, 'mirror')[0]).toBe(mirror);
    expect(rankParts(catalogue, 'corolla')[0]).toBe(mirror);
    expect(rankParts(catalogue, '')).toEqual(catalogue);
    expect(rankParts(catalogue, 'o', 2)).toHaveLength(2);
  });

  it('supports a custom candidate list and limit', () => {
    const items = [{ label: 'Oil filter' }, { label: 'Air filter' }, { label: 'Spark plug' }];
    const candidates = items.map((item) => ({ item, keys: [item.label] }));
    expect(rank(candidates, 'filter')).toHaveLength(2);
    expect(rank(candidates, 'filter', 1)).toEqual([items[0]]);
    expect(rank(candidates, 'plug')).toEqual([items[2]]);
  });
});
