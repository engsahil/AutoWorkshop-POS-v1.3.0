import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeInternalPath } from '../navigation';

afterEach(() => vi.unstubAllGlobals());

describe('safeInternalPath', () => {
  it('preserves valid local routes, query strings and fragments', () => {
    vi.stubGlobal('window', { location: { origin: 'https://workshop.example' } });
    expect(safeInternalPath('/invoices?open=inv-1#payments')).toBe('/invoices?open=inv-1#payments');
    expect(safeInternalPath('/')).toBe('/');
  });

  it('rejects protocol-relative and backslash authority paths', () => {
    vi.stubGlobal('window', { location: { origin: 'https://workshop.example' } });
    expect(safeInternalPath('//attacker.example/path')).toBeNull();
    expect(safeInternalPath('/\\attacker.example/path')).toBeNull();
    expect(safeInternalPath('https://attacker.example/path')).toBeNull();
  });

  it('rejects control characters and absent redirects', () => {
    vi.stubGlobal('window', { location: { origin: 'https://workshop.example' } });
    expect(safeInternalPath('/invoices\n//attacker.example')).toBeNull();
    expect(safeInternalPath(null)).toBeNull();
    expect(safeInternalPath('')).toBeNull();
  });
});
