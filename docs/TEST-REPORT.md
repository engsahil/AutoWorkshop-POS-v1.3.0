# Servixa v1.1.3 — verification report

Only checks that actually ran in this environment are marked as passing. Browser-based end-to-end suites were
**not** executed for this build because no browser binary is available here; that limitation is stated in §7 and
not hidden behind older results.

Environment: Debian, Node 20.20.2. Commands run from the repository root.

---

## 0. Summary

| Check | Command / method | Result |
| --- | --- | --- |
| TypeScript | `npx tsc -b --noEmit` | clean, no errors |
| Unit / integration | `npx vitest run` | **20 files, 189 tests passed** |
| Production build | `npm run build` | success — 82 precache entries, 1,746.52 KiB (PDF engine excluded) |
| API health | `api/health.ts` bundled with esbuild and invoked | HTTP 200, `ok:true`, version `1.1.3`, `no-store` |
| Static app served | `vite preview` + HTTP requests | `/`, `/reports`, PWA manifest and service worker all 200 |
| Browser E2E (desktop/mobile) | — | **not executed** — no browser binary in this environment (§7) |

The 189 tests include 64 added in this release across nine new suites. The 125-test baseline still passes
unchanged.

## 1. Unit and integration suites

| File | Tests | What it proves |
| --- | --- | --- |
| `paired.test.ts` | 12 | Fractional and component arithmetic, piece pricing, labelling, stock checks, rounding, receiving and absolute counts. Legacy single-unit records are unchanged. |
| `paired-workflows.test.ts` | 8 | Real transactions: a pair and a left piece on one invoice, exact restock on void, piece return, rejection beyond available stock, left-piece purchase receiving, job-card invoicing of a right piece, component sale/void, symmetric restock helper. |
| `itemSales.test.ts` | 7 | Grouping by product and piece, void exclusion, proportional discount allocation reconciling to net sales, search, sort, invoice statistics. |
| `search.test.ts` | 5 | Normalisation, token-order-free matching, SKU weighting, stable ranking, limits. |
| `time.test.ts` | 8 | Karachi/UTC day, Monday week, month, previous month, ISO ranges, DST midnight, invalid-zone fallback. |
| `migrations.test.ts` | 5 | Fresh workspace is a no-op, upgrade snapshot, component repair, schema stamping, idempotence, readable snapshot payload, stable checksums. |
| `archive-v2.test.ts` | 7 | Manifest v2, checksums, cut-off, optional paired columns, tamper/missing-file refusal, required-column error, v1 compatibility, pre-restore safety copy. |
| `legacy-import.test.ts` | 8 | JSON aliases and rupee/paisa conversion, invoice discount/tax reconciliation, unmapped-field reporting, one-transaction apply, post-commit checks, duplicates, SQL INSERT parsing, date formats, shape detection. |
| `settings-persistence.test.ts` | 4 | Winter toggle persists with other settings, defaults merge into older records, unknown forward fields survive a save. |
| Existing suites | 125 | Financial engine, sales/voids, jobs, returns/shifts, purchases, barcode, money, numbering, permissions, JSON backup, archive v1, import parse/validate/apply, PDF extraction. |

## 2. Archive v2

Verified: checksum per file (`sha256:` or documented `fnv1a:` fallback), export start/completion/cut-off,
schema and app version, row counts; restore refuses checksum mismatches and manifest files missing from the ZIP;
archives without paired columns restore with a warning; a genuinely missing required column is an error;
`applyRestore` takes a checksummed safety snapshot before writing in merge and clean modes.

## 3. Legacy import

Verified: JSON object/array shapes and `{data}` wrappers; SQL `INSERT INTO … VALUES` statements with quoted
commas, doubled quotes and comments; alias mapping for customers, suppliers, parts, invoices, purchases and
payments; rupee→paisa conversion with `…Paisa` exception; invoice-level discount/tax derived from the document
total; duplicate protection by business key, payment signature and file fingerprint; unmapped columns and
unknown sections reported; post-commit verification of counts, invoice totals and line sums, component
quantities, payment totals, relationships and customer balances; unsupported tables and SQLite binaries named
with an explanation.

## 4. Calculation consistency

Dashboard today/week/month, Analytics, Reports and invoices all use `summarise()` and `itemSales()`. The rules
are written down in `docs/CALCULATIONS.md`. Tests prove item revenue equals net sales after proportional
discount allocation, voided invoices are excluded, returns are counted once, and collected payments are not
treated as invoiced revenue.

## 5. HTTP smoke (executed)

| Request | Result |
| --- | --- |
| `GET /` from `vite preview` | 200, HTML document with PWA meta tags |
| `GET /reports` | 200, SPA fallback (deep link) |
| `GET /manifest.webmanifest` | 200, valid manifest JSON |
| `GET /sw.js` | 200, generated service worker |
| API health handler | 200 JSON: `{ok:true, service:"servixa", version:"1.1.3", mode:"local-only", syncConfigured:false}` |

## 6. Build

```
✓ built in 6.13s
PWA v0.21.1 — generateSW
precache 82 entries (1746.52 KiB)
```

Largest route chunks: Settings 108 kB, Reports 27 kB, Job Cards 27 kB, Analytics 14 kB; the 460 kB PDF engine is
lazy and excluded from precache.

### Delivered archive verification

`Auto-Workshop-Management-POS-v1.1.3.zip` was extracted into an empty directory and checked from scratch:

| Step | Result |
| --- | --- |
| `unzip -t` | no errors; 158 entries (140 files) |
| Structure | single root folder with `src/`, `api/`, `public/`, `docs/`, config files and deployment config |
| Excluded | `node_modules`, `dist`, `.git`, `*.tsbuildinfo`, real `.env` files |
| `npm ci` | 395 packages, no errors |
| `npx tsc -b --noEmit` | clean |
| `npx vitest run` | 20 files, 189 tests passed |
| `npm run build` | success, 82 precache entries / 1,746.52 KiB |
| `vite preview` | `/`, `/reports`, `/invoices`, `/settings`, `/manifest.webmanifest`, `/sw.js` all 200 |
| API health from the extracted tree | 200, `ok:true`, `1.1.3` |

## 7. Browser E2E — not executed

No Chromium/Chrome/WebKit binary is installed in this sandbox, and browser downloads are outside the network
allowlist. Therefore desktop and mobile browser journeys were **not** run for v1.1.3, and no claim is made that
they passed. What did run is listed above: unit/integration tests against `fake-indexeddb`, TypeScript, a
production build, the API handler, and HTTP checks against the built app.

The last browser run belongs to v1.1.2 (archive 22/22, module audit 16/16, bulk import 27/27, regression 24/24,
2,000-part scale). Those numbers are historical and are not evidence for this build. Because 1.1.3 changes stock
arithmetic, invoice rendering, search and the Settings data tab, a browser pass is still required before a
production release.

## 8. What was not tested

| Area | Status |
| --- | --- |
| Browser UI, desktop and mobile | Not run — no browser available (§7). |
| Scanned / image-only PDFs | Unsupported; refused. |
| `.xls`, `.doc`, SQLite binaries, SQL `COPY` streams | Unsupported; refused with an explanation. |
| Camera barcode scanning | Not implemented; keyboard-wedge scanners work. |
| Physical thermal printer output | Not tested. |
| Firefox / Safari | Not tested. |
| Vercel deployment | Config present; not deployed. |
| Power-loss during a restore | Not simulated at OS level; IndexedDB abort paths are unit-tested. |
| Incremental migration | Not applicable: no source system exposes a change feed; imports are full-file snapshots. |

## 9. Reproducing

```bash
npm ci
npx tsc -b --noEmit
npx vitest run
npm run build
npm run preview
```
