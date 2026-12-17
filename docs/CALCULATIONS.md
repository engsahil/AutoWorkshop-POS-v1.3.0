# Calculation rules

One engine (`src/lib/analytics.ts` + `src/lib/itemSales.ts`) feeds the Dashboard, Analytics, Reports
and the invoice list. The rules below are the contract those screens rely on.

All money is stored and computed in **integer paisa** (1 currency unit = 100 paisa). Timestamps are Unix
milliseconds. Periods follow the workshop timezone from Settings; weeks start on Monday.

## Sales

| Figure | Rule |
| --- | --- |
| Completed invoices | `invoice.status === 'completed'`. **Voided invoices are excluded everywhere**, including their lines and payments. |
| Gross sales | Σ `invoice.subtotalPaisa` — quantity × rate − line discounts, before invoice-level discounts and tax. |
| Invoice discounts | Σ `invoice.discountPaisa`. |
| Net sales | Gross sales − invoice discounts. **Tax is not included.** |
| Tax | Σ `invoice.taxPaisa`, reported separately. |
| Invoice total (incl. tax) | Σ `invoice.totalPaisa` = subtotal − discount + tax. Used for receivables, not for sales KPIs. |
| Invoice count | Number of completed invoices in the period. |

Returns and refunds are deliberately **not** subtracted from gross/net sales: a return belongs to the period it
was issued in, and subtracting it from a sale that happened earlier would misstate both periods.

| Figure | Rule |
| --- | --- |
| Returns | Σ `return.subtotalPaisa` for returns issued in the period (credit notes). |
| Net revenue | Net sales − returns. |
| COGS | Σ cost × quantity for part lines on completed invoices, **minus** the cost of part lines that were returned to stock. |
| Gross profit | Net revenue − COGS. |
| Collected | Σ non-void **sale payments** dated in the period. This is cash movement, not invoiced revenue; an old invoice paid today counts here and not in net sales. |
| Refunds | Σ non-void **refund payments** dated in the period. Reported separately; never netted into collected. |
| Outstanding / receivables | Σ `invoice.duePaisa` of completed invoices in the period. It is the unpaid part of those invoices, not the customer's whole ledger. |

Reports → Daily sales overview uses the label **Net revenue** for `netRevenuePaisa` (net sales less returns), matching the return-aware value without changing the shared **Net sales** definition above. Item-wise sales continues to reconcile to pre-return net sales; gross profit continues to use net revenue and return-adjusted COGS.

## Expenses and remaining balance

| Figure | Rule |
| --- | --- |
| Approved expenses | Σ expense amounts dated in the period with `status === 'approved'`. Pending entries are not deducted. |
| Recorded expense count | Unique pending and approved expense records dated in the period. |
| Remaining balance | Collected sale payments − actual non-void refund payments − approved expenses, all dated in the selected period. This combines cash, card, bank and online receipts; it is **not** physical drawer cash. |

Credit notes affect net revenue once through returns. The remaining-balance calculation subtracts only actual refund-payment records, so a credit note is not subtracted a second time and a credit-only return does not invent a cash outflow.

## Item-wise reporting

For each completed invoice line:

```
line gross      = qty × rate − line discount            (pre-tax)
invoice ratio   = (subtotal − invoice discount) / subtotal
line revenue    = line gross × invoice ratio            (rounded to paisa)
```

Invoice-level discounts are allocated proportionally, so the sum of item revenue equals **net sales** for the
same period. Each share is rounded to the paisa and the one-paisa-per-invoice rounding residual is given to the
lines with the largest remainder, so item totals reconcile with net sales **exactly**, not to within a paisa.

The same completed invoice is only ever counted once, even if a caller passes the same record twice, so
switching between Daily, Weekly and Monthly (or a merged view of them) cannot duplicate a sale.

Since v1.2.0 the item-wise tables cover **every** billed line — spare parts, workshop services and labour —
each with its type (Spare Part / Service / Labour), quantity, unit selling price (the quantity-weighted
average of the invoiced line rates) and the invoice numbers behind the row. Rows are grouped by
`(kind, refId, piece)`; a pair and a left piece of the same product are separate rows, and the same item sold
on several invoices is aggregated with every invoice reference kept. `distinctProducts` counts different
`(kind, refId or name)` values, while `totalQty` sums line quantities. Returns do not reduce item quantities
(they are reported by the returns register).

## Paired stock

| Mode | Stock | Selling a pair | Selling one piece |
| --- | --- | --- | --- |
| `none` (legacy) | `qty` | −1 | not offered |
| `fraction` | `qty` counts pairs, may be fractional | −1 | −0.5 |
| `components` | `leftQty` + `rightQty` pieces; `qty` is their sum | −1 left and −1 right | −1 on that side only |

`pricePaisa` is always the price of a complete pair; a piece costs `piecePricePaisa`, defaulting to half the pair
price. Purchases, sales, job-card invoicing, voids, returns and adjustments all call `src/lib/paired.ts`; no
screen performs its own stock arithmetic. Negative stock is refused unless **Settings → Documents → Allow
selling below available stock** is enabled.

## Sales summary periods

Dashboard → Sales summary, Reports → Item-wise sales and Analytics → Item-wise sales all read the same engine.
The three period tabs are windows over that engine, so the same item sold twice in a week appears once per day
(both days) and once in the week, with quantity, unit price and line total for the window being viewed:

| Tab | Window |
| --- | --- |
| Daily | the workshop day (Settings timezone), 00:00–23:59:59.999 |
| Weekly | Monday 00:00 to the end of the day containing today/selected end date |
| Monthly | the 1st of the month 00:00 to the end of the selected end date |

Line totals are pre-tax, as elsewhere in the sales figures; tax stays in the tax figure and is never folded into
item revenue.

## Dashboards and periods

Dashboard "Today", "This week" (Monday start) and "This month" use the same `summarise()` function as Reports.
They show gross sales, discounts, returns, collected and outstanding, with the invoice count. The comparison
against last month uses net revenue (net sales − returns) so returns cannot flatter a month.

## Migration and import

- Archive CSV money columns end in `Paisa` and are integer paisa.
- Legacy JSON/SQL values are currency units and are multiplied by 100, unless the column name contains `Paisa`.
- Imported invoice totals are preserved from the source. If an explicit total implies an invoice discount, that
  discount is derived (`line net + tax − total`) so the stored invoice still satisfies
  `subtotal − discount + tax = total`. Post-import verification re-reads every imported invoice and compares the
  recomputed total and line sum.
- Purchase documents imported from a legacy file do **not** add stock again: the source stock figure already
  includes them. This is stated in the import preview.
