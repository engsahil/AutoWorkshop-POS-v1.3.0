/**
 * Paired inventory (v1.1.3).
 *
 * Some workshop parts are stocked as pairs (footrests, mirrors, shock
 * absorbers). Two tracking methods are supported per product:
 *
 *   fraction    `part.qty` counts PAIRS and may be fractional.
 *               10 pairs → sell a pair → 9 → sell one piece → 8.5 → 8.
 *
 *   components  `part.leftQty` and `part.rightQty` count PIECES
 *               independently; `part.qty` is kept equal to their sum so the
 *               rest of the app (valuation, low-stock, exports) keeps working.
 *               Sell one left → 9/10. Sell a pair → 8/9.
 *
 * `part.pairMode` absent or 'none' means the original single-unit behaviour,
 * so every pre-1.1.3 record keeps working untouched.
 *
 * All conversions live here; sales, job invoicing, voids, returns, purchases
 * and adjustments call these helpers instead of doing their own arithmetic.
 */
import type { PairMode, Part, Piece } from './types';

export const PIECES: Piece[] = ['pair', 'left', 'right'];

export function modeOf(part: Pick<Part, 'pairMode'>): PairMode {
  return part.pairMode ?? 'none';
}

export function isPaired(part: Pick<Part, 'pairMode'>): boolean {
  const mode = modeOf(part);
  return mode === 'fraction' || mode === 'components';
}

/** Rounds stock to 3 decimals so fractional pair arithmetic cannot drift. */
export function roundStock(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function pairNoun(part: Pick<Part, 'pairLabel' | 'name'>): string {
  const label = (part.pairLabel ?? '').trim();
  return label || part.name;
}

export function pieceLabel(part: Pick<Part, 'pairLabel' | 'name'>, piece: Piece): string {
  if (piece === 'left') return 'Left';
  if (piece === 'right') return 'Right';
  return 'Pair';
}

/** Name stored on the invoice line, so a left piece is never mistaken for a pair. */
export function lineName(part: Pick<Part, 'name' | 'pairMode' | 'pairLabel'>, piece: Piece): string {
  if (!isPaired(part)) return part.name;
  if (piece === 'pair') return `${part.name} (pair)`;
  return `${part.name} (${piece})`;
}

/**
 * Price of one piece. `pricePaisa` is always the price of a complete pair for
 * paired products; `piecePricePaisa` overrides the default half-pair price.
 */
export function rateFor(part: Pick<Part, 'pricePaisa' | 'piecePricePaisa' | 'pairMode'>, piece: Piece): number {
  if (!isPaired(part) || piece === 'pair') return part.pricePaisa;
  const configured = part.piecePricePaisa;
  if (configured != null && configured >= 0) return Math.round(configured);
  return Math.round(part.pricePaisa / 2);
}

/** Never infer an ambiguous historical balance during a stock-changing operation. */
export function assertComponentStockConsistent(part: Part): void {
  if (modeOf(part) !== 'components') return;
  const { leftQty, rightQty, qty } = part;
  if (leftQty == null || rightQty == null || !Number.isFinite(leftQty) || !Number.isFinite(rightQty) ||
      !Number.isFinite(qty) || Math.abs(roundStock(leftQty + rightQty) - qty) > 1e-9) {
    throw new Error(`Component stock for ${part.name} (${part.sku}) is inconsistent. Review both side counts and make an explicit stock adjustment before continuing.`);
  }
}

export function components(part: Pick<Part, 'pairMode' | 'leftQty' | 'rightQty' | 'qty'>): { left: number; right: number } {
  if (modeOf(part) !== 'components') return { left: 0, right: 0 };
  if (part.leftQty == null && part.rightQty == null) return { left: part.qty, right: part.qty };
  return { left: roundStock(part.leftQty ?? 0), right: roundStock(part.rightQty ?? 0) };
}

/** Pieces physically in stock for a side/pair. */
export function availablePieces(part: Part, piece: Piece = 'pair'): number {
  const mode = modeOf(part);
  if (mode === 'components') {
    const { left, right } = components(part);
    if (piece === 'left') return left;
    if (piece === 'right') return right;
    return Math.min(left, right);
  }
  if (mode === 'fraction') return piece === 'pair' ? roundStock(part.qty) : roundStock(part.qty * 2);
  return roundStock(part.qty);
}

/** How many primary stock units a line consumes (pairs for fraction, pieces for components). */
export function saleUnits(part: Pick<Part, 'pairMode'>, qty: number, piece: Piece = 'pair'): number {
  const mode = modeOf(part);
  if (mode === 'fraction') return roundStock(piece === 'pair' ? qty : qty / 2);
  if (mode === 'components') return roundStock(piece === 'pair' ? qty * 2 : qty);
  return roundStock(qty);
}

export interface StockCheck {
  ok: boolean;
  /** Units of the chosen side available (pairs for fraction, pieces for components). */
  available: number;
  message?: string;
}

export function checkStock(part: Part, qty: number, piece: Piece = 'pair'): StockCheck {
  const mode = modeOf(part);
  if (mode === 'none') {
    return part.qty >= qty
      ? { ok: true, available: part.qty }
      : { ok: false, available: part.qty, message: `Insufficient stock for ${part.name} (${part.sku}): ${formatStock(part)} available.` };
  }
  if (mode === 'fraction') {
    const available = roundStock(part.qty);
    const needed = saleUnits(part, qty, piece);
    if (available + 1e-9 >= needed) return { ok: true, available };
    return {
      ok: false,
      available,
      message: `Insufficient stock for ${part.name} (${part.sku}): ${available} pair${available === 1 ? '' : 's'} available, ${needed} required.`
    };
  }
  const { left, right } = components(part);
  if (piece === 'left' && left < qty) {
    return { ok: false, available: left, message: `Only ${left} left piece${left === 1 ? '' : 's'} of ${part.name} in stock.` };
  }
  if (piece === 'right' && right < qty) {
    return { ok: false, available: right, message: `Only ${right} right piece${right === 1 ? '' : 's'} of ${part.name} in stock.` };
  }
  if (piece === 'pair' && (left < qty || right < qty)) {
    return {
      ok: false,
      available: Math.min(left, right),
      message: `Not enough matched pairs of ${part.name}: left ${left}, right ${right}, ${qty} pair${qty === 1 ? '' : 's'} requested.`
    };
  }
  return { ok: true, available: piece === 'left' ? left : piece === 'right' ? right : Math.min(left, right) };
}

/** Deducts a sale/job line from stock. Never called without a prior check. */
export function deductStock(part: Part, qty: number, piece: Piece = 'pair', now = Date.now()): Part {
  assertComponentStockConsistent(part);
  const mode = modeOf(part);
  if (mode === 'components') {
    const { left, right } = components(part);
    const nextLeft = roundStock(piece === 'right' ? left : left - qty);
    const nextRight = roundStock(piece === 'left' ? right : right - qty);
    return { ...part, leftQty: nextLeft, rightQty: nextRight, qty: roundStock(nextLeft + nextRight), updatedAt: now };
  }
  const units = saleUnits(part, qty, piece);
  return { ...part, qty: roundStock(part.qty - units), updatedAt: now };
}

/** Reverses a sale/job line (void or restocked return). */
export function restock(part: Part, qty: number, piece: Piece = 'pair', now = Date.now()): Part {
  assertComponentStockConsistent(part);
  const mode = modeOf(part);
  if (mode === 'components') {
    const { left, right } = components(part);
    const nextLeft = roundStock(piece === 'right' ? left : left + qty);
    const nextRight = roundStock(piece === 'left' ? right : right + qty);
    return { ...part, leftQty: nextLeft, rightQty: nextRight, qty: roundStock(nextLeft + nextRight), updatedAt: now };
  }
  const units = saleUnits(part, qty, piece);
  return { ...part, qty: roundStock(part.qty + units), updatedAt: now };
}

/** Adds received purchase quantities (and the new unit cost) to stock. */
export function receiveStock(part: Part, qty: number, piece: Piece = 'pair', costPaisa?: number, now = Date.now()): Part {
  assertComponentStockConsistent(part);
  const mode = modeOf(part);
  const nextCost = costPaisa != null && costPaisa > 0 ? Math.round(costPaisa) : part.costPaisa;
  if (mode === 'components') {
    const { left, right } = components(part);
    const nextLeft = roundStock(piece === 'right' ? left : left + qty);
    const nextRight = roundStock(piece === 'left' ? right : right + qty);
    return { ...part, leftQty: nextLeft, rightQty: nextRight, qty: roundStock(nextLeft + nextRight), costPaisa: nextCost, updatedAt: now };
  }
  const units = mode === 'fraction' && piece !== 'pair' ? qty / 2 : qty;
  return { ...part, qty: roundStock(part.qty + units), costPaisa: nextCost, updatedAt: now };
}

/** Absolute stock set from a counted adjustment (used by Inventory → Adjust). */
export function setCounted(part: Part, counted: { qty?: number; left?: number; right?: number }, now = Date.now()): Part {
  const mode = modeOf(part);
  if (mode === 'components') {
    const { left, right } = components(part);
    const nextLeft = roundStock(counted.left ?? left);
    const nextRight = roundStock(counted.right ?? right);
    return { ...part, leftQty: nextLeft, rightQty: nextRight, qty: roundStock(nextLeft + nextRight), updatedAt: now };
  }
  const qty = roundStock(counted.qty ?? part.qty);
  if (mode === 'fraction') return { ...part, qty, updatedAt: now };
  return { ...part, qty, updatedAt: now };
}

/** Stock-ledger quantity added by a received purchase. */
export function receiveMovementQty(part: Part, qty: number, piece: Piece = 'pair'): number {
  return saleUnits(part, qty, piece);
}

/** Signed movement recorded in the stock ledger, in the product's primary unit. */
export function movementQty(part: Part, qty: number, piece: Piece = 'pair', direction: 'in' | 'out' = 'out'): number {
  const units = saleUnits(part, qty, piece);
  return direction === 'in' ? units : -units;
}

/** Human-readable stock, used in inventory tables and messages. */
export function formatStock(part: Part): string {
  const mode = modeOf(part);
  if (mode === 'components') {
    try {
      assertComponentStockConsistent(part);
    } catch {
      return `${formatNumber(part.qty)} pcs · side counts need review`;
    }
    const { left, right } = components(part);
    return `${left} L · ${right} R (${roundStock(left + right)} pcs)`;
  }
  if (mode === 'fraction') return `${formatNumber(part.qty)} pairs`;
  return `${formatNumber(part.qty)} ${part.unit || 'pcs'}`;
}

export function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/** Units available to sell, expressed the way the product is stocked. */
export function sellableUnits(part: Part): number {
  const mode = modeOf(part);
  if (mode === 'components') return Math.min(...Object.values(components(part)));
  return roundStock(part.qty);
}

/** Short description for stock-movement notes. */
export function movementNote(part: Part, qty: number, piece: Piece, cause: string): string {
  if (!isPaired(part)) return cause;
  return `${cause} · ${piece === 'pair' ? '1 pair' : `${piece} piece`} × ${formatNumber(qty)}`.replace(
    /× 1$/, piece === 'pair' ? '× 1' : '× 1'
  );
}
