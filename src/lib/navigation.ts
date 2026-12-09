/**
 * Accept only same-origin absolute application paths for post-login redirects.
 * A leading slash alone is not enough: `//host` and backslash variants can be
 * interpreted as authority separators by URL consumers.
 */
export function safeInternalPath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;

  try {
    const target = new URL(value, window.location.origin);
    if (target.origin !== window.location.origin || !target.pathname.startsWith('/') || target.pathname.startsWith('//')) {
      return null;
    }
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}
