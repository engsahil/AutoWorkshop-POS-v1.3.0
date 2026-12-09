import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { PackageSearch, Search, X } from 'lucide-react';
import { rankParts } from '../lib/search';
import { useDebounced } from './ui';
import { formatMoney } from '../lib/money';
import { formatStock, rateFor } from '../lib/paired';
import type { Part } from '../lib/types';
import { useApp } from '../state/AppContext';

/**
 * Accessible product autocomplete used by New Purchase and any other place a
 * catologue part must be chosen quickly.
 *
 * - The catalogue is passed in (loaded once by the caller), so typing never
 *   touches IndexedDB; only ranking runs, debounced by 120 ms.
 * - Full keyboard support: ↑/↓ to move, Enter to choose, Escape to close,
 *   Home/End to jump. `aria-activedescendant` is set for screen readers.
 * - Clicking or tapping a result works on touch devices; the list is capped at
 *   8 rows so it never covers the form.
 */
export function ProductSearch({ parts, onPick, placeholder = 'Search product by name, SKU, barcode or brand…', autoFocus, excludeIds = [] }: {
  parts: Part[];
  onPick: (part: Part) => void;
  placeholder?: string;
  autoFocus?: boolean;
  excludeIds?: string[];
}) {
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query, 120);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  /** Browse window: the catalogue is ranked in memory, rendered 8 rows at a time. */
  const [limit, setLimit] = useState(8);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { settings } = useApp();
  const listId = useId();

  const catalogue = useMemo(() => parts.filter((p) => !p.archived && !excludeIds.includes(p.id)), [parts, excludeIds]);
  const matches = useMemo(() => {
    const term = debounced.trim();
    return term ? rankParts(catalogue, term) : catalogue;
  }, [catalogue, debounced]);
  const results = useMemo(() => matches.slice(0, limit), [matches, limit]);

  useEffect(() => { setActive(0); setLimit(8); }, [debounced]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const choose = (part: Part) => {
    onPick(part);
    setQuery('');
    setOpen(false);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Home') {
      setActive(0);
    } else if (e.key === 'End') {
      setActive(Math.max(0, results.length - 1));
    } else if (e.key === 'Enter') {
      if (open && results[active]) {
        e.preventDefault();
        choose(results[active]);
      }
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const showEmpty = open && results.length === 0;

  return (
    <div className="product-search" ref={wrapperRef}>
      <div className="input-icon">
        <Search size={14} />
        <input
          ref={inputRef}
          className="input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-label={placeholder}
          aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
          placeholder={placeholder}
          autoFocus={autoFocus}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          autoComplete="off"
        />
        {query && (
          <button type="button" className="icon-btn sm clear-btn" aria-label="Clear product search" onClick={() => { setQuery(''); inputRef.current?.focus(); }}>
            <X size={13} />
          </button>
        )}
      </div>

      {open && (
        <div className="product-search-pop" id={listId} role="listbox" aria-label="Matching products">
          {showEmpty && (
            <div className="product-search-empty">
              <PackageSearch size={16} />
              <span>No product matches “{debounced.trim()}”. Check the spelling or add the part in Inventory.</span>
            </div>
          )}
          {results.map((part, index) => (
            <button
              key={part.id}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={index === active}
              className={`product-search-row ${index === active ? 'active' : ''}`}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(part)}
            >
              <span className="grow">
                <span className="ps-name">{part.name}</span>
                <span className="ps-meta mono">{part.sku}{part.brand ? ` · ${part.brand}` : ''}</span>
              </span>
              <span className="ps-side">
                <span className="ps-price mono">{formatMoney(rateFor(part, 'pair'), { currency: settings.profile.currency })}</span>
                <span className="ps-stock">{formatStock(part)}</span>
              </span>
            </button>
          ))}
          {!showEmpty && matches.length > results.length && (
            <button
              type="button"
              className="product-search-more"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setLimit((n) => n + 8)}
            >
              Show {Math.min(8, matches.length - results.length)} more · {matches.length - results.length} remaining
            </button>
          )}
          {!showEmpty && (
            <div className="product-search-foot">
              <span>↑ ↓ navigate</span><span>Enter add</span><span>Esc close</span>
              <span className="grow" />
              <span>{results.length} of {matches.length}{debounced.trim() ? ' matches' : ' products'}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
