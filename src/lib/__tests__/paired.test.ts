import { describe, it, expect } from 'vitest';
import {
  availablePieces, checkStock, components, deductStock, formatStock, isPaired, lineName,
  movementNote, movementQty, pairNoun, rateFor, receiveMovementQty, receiveStock,
  restock, roundStock, saleUnits, sellableUnits, setCounted
} from '../paired';
import type { Part } from '../types';

const base = (patch: Partial<Part> = {}): Part => ({
  id: 'prt_1', createdAt: 0, updatedAt: 0, sku: 'MIR-1', name: 'Side mirror',
  category: 'Body', costPaisa: 100_000, pricePaisa: 200_000, qty: 10,
  reorderLevel: 2, unit: 'pcs', taxRate: 0, archived: false, ...patch
});

const fraction = (patch: Partial<Part> = {}) => base({ pairMode: 'fraction', pairLabel: 'mirror', qty: 10, ...patch });
const component = (patch: Partial<Part> = {}) => base({ pairMode: 'components', leftQty: 5, rightQty: 3, qty: 8, ...patch });

describe('paired inventory', () => {
  it('leaves legacy single-unit products untouched', () => {
    const part = base();
    expect(isPaired(part)).toBe(false);
    expect(rateFor(part, 'pair')).toBe(200_000);
    expect(saleUnits(part, 2)).toBe(2);
    expect(checkStock(part, 10).ok).toBe(true);
    expect(deductStock(part, 3, 'pair', 5).qty).toBe(7);
    expect(lineName(part, 'left')).toBe('Side mirror');
    expect(formatStock(part)).toBe('10 pcs');
  });

  describe('fraction mode (qty counts pairs)', () => {
    it('prices pieces at half the pair unless a piece price is set', () => {
      expect(rateFor(fraction(), 'pair')).toBe(200_000);
      expect(rateFor(fraction(), 'left')).toBe(100_000);
      expect(rateFor(fraction({ piecePricePaisa: 120_000 }), 'right')).toBe(120_000);
    });

    it('converts a piece sale into half a pair and never drifts', () => {
      const part = deductStock(fraction(), 1, 'left');
      expect(part.qty).toBe(9.5);
      expect(deductStock(part, 1, 'right').qty).toBe(9);
      expect(roundStock(0.1 + 0.2)).toBe(0.3);
      expect(saleUnits(fraction(), 3, 'right')).toBe(1.5);
    });

    it('accepts the last half pair but rejects one piece beyond it', () => {
      expect(checkStock(fraction({ qty: 0.5 }), 1, 'right').ok).toBe(true);
      const denied = checkStock(fraction({ qty: 0.25 }), 1, 'pair');
      expect(denied.ok).toBe(false);
      expect(denied.message).toMatch(/0.25 pairs available, 1 required/);
    });

    it('labels pair and side lines distinctly', () => {
      expect(lineName(fraction(), 'pair')).toBe('Side mirror (pair)');
      expect(lineName(fraction(), 'left')).toBe('Side mirror (left)');
      expect(pairNoun({ name: 'Fallback', pairLabel: 'mirror' })).toBe('mirror');
    });

    it('adds pieces back on return without floating-point noise', () => {
      expect(restock(fraction({ qty: 8 }), 1, 'left').qty).toBe(8.5);
      expect(receiveStock(fraction({ qty: 8 }), 3, 'right', 150_000).qty).toBe(9.5);
      expect(receiveMovementQty(fraction(), 3, 'left')).toBe(1.5);
      expect(movementQty(fraction(), 1, 'pair')).toBe(-1);
      expect(movementQty(fraction(), 1, 'right', 'in')).toBe(0.5);
    });
  });

  describe('components mode (left and right counted separately)', () => {
    it('keeps qty as the sum of both sides', () => {
      expect(components(component())).toEqual({ left: 5, right: 3 });
      expect(sellableUnits(component())).toBe(3);
      expect(availablePieces(component())).toBe(3);
      expect(availablePieces(component(), 'left')).toBe(5);
      expect(formatStock(component())).toBe('5 L · 3 R (8 pcs)');
    });

    it('deducts only the side that was sold', () => {
      const soldLeft = deductStock(component(), 2, 'left', 9);
      expect(components(soldLeft)).toEqual({ left: 3, right: 3 });
      expect(soldLeft.qty).toBe(6);

      const soldPair = deductStock(component(), 1, 'pair', 9);
      expect(components(soldPair)).toEqual({ left: 4, right: 2 });
      expect(soldPair.qty).toBe(6);
    });

    it('refuses a pair when one side is short and names both counts', () => {
      const denied = checkStock(component(), 4, 'pair');
      expect(denied.ok).toBe(false);
      expect(denied.message).toMatch(/left 5, right 3, 4 pairs requested/);
      expect(checkStock(component(), 3, 'left').ok).toBe(true);
      expect(checkStock(component(), 6, 'left').ok).toBe(false);
    });

    it('counts a pair as two pieces when receiving stock', () => {
      const received = receiveStock(component({ leftQty: 1, rightQty: 1, qty: 2 }), 2, 'pair', 90_000);
      expect(components(received)).toEqual({ left: 3, right: 3 });
      expect(received.costPaisa).toBe(90_000);
      expect(receiveMovementQty(component(), 2, 'pair')).toBe(4);
    });

    it('sets absolute counts and falls back to qty for inconsistent legacy rows', () => {
      const counted = setCounted(component(), { left: 7 });
      expect(components(counted)).toEqual({ left: 7, right: 3 });

      const legacy = base({ pairMode: 'components', qty: 4 });
      expect(components(legacy)).toEqual({ left: 4, right: 4 });
      expect(formatStock(legacy)).toBe('4 pcs · side counts need review');
    });
  });

  it('describes stock movements so the ledger reads naturally', () => {
    expect(movementNote(base(), 2, 'pair', 'Sale INV-1')).toBe('Sale INV-1');
    expect(movementNote(fraction(), 1, 'left', 'Sale INV-1')).toContain('left piece');
  });
});
