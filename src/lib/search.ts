/**
 * Shared search primitives (v1.1.3).
 *
 * One matcher is used by the purchase product picker, inventory, parts,
 * customers, suppliers, invoices and the item-wise analytics table so the
 * behaviour (token order, accent-free comparison, prefix ranking) is identical
 * everywhere. Matching happens in memory against a catalogue that is loaded
 * once — no per-keystroke database scan.
 */
import type { Part } from './types';

/** Lowercase, strip diacritics and collapse punctuation into spaces. */
export function normalise(value: string | number | null | undefined): string {
  if (value == null) return '';
  return String(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim();
}

export function tokensOf(term: string): string[] {
  return normalise(term).split(/\s+/).filter(Boolean);
}

export interface SearchCandidate<T> {
  item: T;
  /** Highest-priority fields first: SKU/barcode before name, name before notes. */
  keys: (string | number | null | undefined)[];
}

/**
 * Every term token must match some field; extra tokens never widen the result.
 * Returns -1 when the candidate does not match, otherwise a relevance score.
 */
export function scoreCandidate<T>(candidate: SearchCandidate<T>, tokens: string[]): number {
  if (!tokens.length) return 0;
  const fields = candidate.keys.map((k) => normalise(k)).filter(Boolean);
  if (!fields.length) return -1;
  let total = 0;
  for (const token of tokens) {
    let best = -1;
    fields.forEach((field, index) => {
      const weight = Math.max(1, 6 - index);
      if (field === token) best = Math.max(best, 1200 * weight);
      else if (field.startsWith(token)) best = Math.max(best, 400 * weight);
      else if (field.split(' ').some((word) => word.startsWith(token))) best = Math.max(best, 160 * weight);
      else if (field.includes(token)) best = Math.max(best, 45 * weight);
    });
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

export function rank<T>(candidates: SearchCandidate<T>[], term: string, limit?: number): T[] {
  const tokens = tokensOf(term);
  if (!tokens.length) return candidates.slice(0, limit).map((c) => c.item);
  const scored: { item: T; score: number; order: number }[] = [];
  candidates.forEach((candidate, order) => {
    const score = scoreCandidate(candidate, tokens);
    if (score >= 0) scored.push({ item: candidate.item, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return (limit ? scored.slice(0, limit) : scored).map((s) => s.item);
}

/** True when every token appears somewhere in the supplied fields. */
export function matches(term: string, ...fields: (string | number | null | undefined)[]): boolean {
  const tokens = tokensOf(term);
  if (!tokens.length) return true;
  const hay = fields.map((f) => normalise(f)).join(' ');
  return tokens.every((t) => hay.includes(t));
}

/** Fields considered when searching the parts catalogue. */
export function partSearchKeys(part: Part): (string | number | null | undefined)[] {
  return [part.sku, part.barcode, part.name, part.brand, part.category, part.subcategory, part.compatibility, part.location];
}

export function rankParts(parts: Part[], term: string, limit?: number): Part[] {
  const candidates = parts.map((part) => ({ item: part, keys: partSearchKeys(part) }));
  return rank(candidates, term, limit);
}
