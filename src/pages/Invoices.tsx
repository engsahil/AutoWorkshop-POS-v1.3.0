import { Fragment, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronRight, Download, FileText, Receipt } from 'lucide-react';
import { PageHeader, Card, SearchInput, Select, Pager, EmptyState, ErrorState, Loading, StatusPill, Button, DateRangeBar, defaultRange, type DateRangeValue } from '../components/ui';
import { InvoiceDetailModal } from '../components/InvoiceDetail';
import { useAsync } from '../hooks/useAsync';
import { listInvoices } from '../lib/queries';
import { useApp } from '../state/AppContext';
import { downloadCsv } from '../lib/csv';
import { fmtDateTime, formatMoney, formatQty } from '../lib/money';
import { zonedDayRange } from '../lib/time';
import { lineUnit } from '../lib/itemSales';
import { useDebounced } from '../components/ui';

export default function Invoices() {
  const { settings, can } = useApp();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search, 220);
  const [status, setStatus] = useState('all');
  const [payment, setPayment] = useState('all');
  const [range, setRange] = useState<DateRangeValue>(defaultRange('30d'));
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(params.get('open'));
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const open = params.get('open');
    if (open) setOpenId(open);
  }, [params]);

  const close = () => {
    setOpenId(null);
    if (params.get('open')) {
      params.delete('open');
      setParams(params, { replace: true });
    }
  };

  const bounds = zonedDayRange(range.from, range.to, settings.profile.timezone);
  const from = bounds.from;
  const to = bounds.to;

  const data = useAsync(
    () => listInvoices({ search: debounced, status, payment, from, to, page, size: 15 }),
    [debounced, status, payment, range.from, range.to, page],
    { live: true }
  );

  useEffect(() => setPage(1), [debounced, status, payment, range.from, range.to]);

  const rows = data.data?.items ?? [];
  const total = data.data?.total ?? 0;

  const exportCsv = async () => {
    // Exports every invoice matching the filters, not just the visible page.
    const all = await listInvoices({ search: debounced, status, payment, from, to, page: 1, size: 100_000 });
    downloadCsv(
      `servixa-invoices-${range.from}-to-${range.to}`,
      ['Invoice', 'Date', 'Customer', 'Products', 'Total qty', 'Total', 'Paid', 'Due', 'Payment status', 'Status', 'Created by'],
      all.items.map((i) => [
        i.number, fmtDateTime(i.date), i.customerName ?? 'Walk-in',
        i.stats.distinctProducts, i.stats.totalQty,
        formatMoney(i.totalPaisa, { currency: settings.profile.currency }),
        formatMoney(i.paidPaisa, { currency: settings.profile.currency }),
        formatMoney(i.duePaisa, { currency: settings.profile.currency }),
        i.paymentStatus, i.status, i.createdBy
      ])
    );
  };

  return (
    <div className="page">
      <PageHeader title="Invoices" subtitle="Every completed sale, its payments, returns and outstanding balance.">
        {can('reports.view') && <Button variant="secondary" icon={<Download size={14} />} onClick={() => { void exportCsv(); }} disabled={!rows.length}>Export CSV</Button>}
      </PageHeader>

      <Card>
        <div className="table-toolbar">
          <SearchInput value={search} onChange={setSearch} placeholder="Search invoice number, customer or plate…" />
          <Select value={payment} onChange={(e) => setPayment(e.target.value)} aria-label="Payment status" style={{ width: 150 }}>
            <option value="all">All payments</option>
            <option value="paid">Paid</option>
            <option value="partial">Partial</option>
            <option value="unpaid">Unpaid</option>
          </Select>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Invoice status" style={{ width: 140 }}>
            <option value="all">All invoices</option>
            <option value="completed">Completed</option>
            <option value="void">Void</option>
          </Select>
          <div className="grow" />
          <DateRangeBar value={range} onChange={setRange} compact />
        </div>

        {data.loading && !data.data && <Loading label="Loading invoices…" />}
        {data.error && <ErrorState message={data.error} onRetry={data.reload} />}
        {data.data && rows.length === 0 && (
          <EmptyState
            icon={<Receipt size={20} />}
            title="No invoices match these filters"
            message="Adjust the date range or clear the search. Completed POS sales appear here immediately."
          />
        )}
        {rows.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Date</th>
                  <th>Customer</th>
                  <th>Vehicle</th>
                  <th className="num">Products</th>
                  <th className="num">Total qty</th>
                  <th className="num">Total</th>
                  <th className="num">Balance</th>
                  <th>Payment</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((inv) => {
                  const isOpen = expanded === inv.id;
                  return (
                    <Fragment key={inv.id}>
                      <tr className="clickable" onClick={() => setOpenId(inv.id)}>
                        <td>
                          <div className="flex items-center gap-6">
                            <button
                              className="invoice-expand-btn"
                              aria-label={`${isOpen ? 'Hide' : 'Show'} line items for ${inv.number}`}
                              aria-expanded={isOpen}
                              onClick={(e) => { e.stopPropagation(); setExpanded(isOpen ? null : inv.id); }}
                            >
                              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </button>
                            <span className="mono">{inv.number}</span>
                          </div>
                        </td>
                        <td className="nowrap">{fmtDateTime(inv.date)}</td>
                        <td className="truncate" style={{ maxWidth: 155 }}>{inv.customerName}</td>
                        <td><span className="mono tiny">{inv.vehicleLabel}</span></td>
                        <td className="num">{inv.stats.distinctProducts}</td>
                        <td className="num">{formatQty(inv.stats.totalQty)}</td>
                        <td className="num">{formatMoney(inv.totalPaisa, { currency: settings.profile.currency, decimals: false })}</td>
                        <td className="num" style={{ color: inv.duePaisa > 0 ? 'var(--danger)' : undefined }}>
                          {inv.duePaisa > 0 ? formatMoney(inv.duePaisa, { currency: settings.profile.currency, decimals: false }) : '—'}
                        </td>
                        <td><StatusPill status={inv.paymentStatus} /></td>
                        <td><StatusPill status={inv.status === 'void' ? 'void' : 'completed'} /></td>
                      </tr>
                      {isOpen && (
                        <tr className="invoice-lines-row">
                          <td colSpan={10}>
                            <div className="invoice-lines-inner">
                              <table className="table compact">
                                <thead><tr><th>Product / service</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Discount</th><th className="num">Line total</th></tr></thead>
                                <tbody>
                                  {inv.lines.map((l) => (
                                    <tr key={l.id}>
                                      <td>
                                        {l.name}
                                        {l.piece && l.piece !== 'pair' && <span className="line-piece"> · {l.piece}</span>}
                                        {l.sku && <div className="tiny muted mono">{l.sku}</div>}
                                      </td>
                                      <td className="num">{formatQty(l.qty)}{lineUnit(l) ? ` ${lineUnit(l)}` : ''}</td>
                                      <td className="num"><span className="mono">{formatMoney(l.ratePaisa, { currency: settings.profile.currency })}</span></td>
                                      <td className="num">{l.discountPaisa ? formatMoney(-l.discountPaisa, { currency: settings.profile.currency }) : '—'}</td>
                                      <td className="num"><span className="mono">{formatMoney(l.totalPaisa, { currency: settings.profile.currency })}</span></td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              <div className="flex justify-between items-center tiny muted" style={{ paddingTop: 6 }}>
                                <span>
                                  {inv.lines.length} line{inv.lines.length === 1 ? '' : 's'} · gross {formatMoney(inv.subtotalPaisa, { currency: settings.profile.currency })}
                                  {inv.discountPaisa > 0 && <> · discount {formatMoney(-inv.discountPaisa, { currency: settings.profile.currency })}</>}
                                  {' '}· net {formatMoney(inv.subtotalPaisa - inv.discountPaisa, { currency: settings.profile.currency })} · tax {formatMoney(inv.taxPaisa, { currency: settings.profile.currency })}
                                </span>
                                <span className="strong" style={{ color: 'var(--text)' }}>Invoice total {formatMoney(inv.totalPaisa, { currency: settings.profile.currency })}</span>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="table-footer">
          <span>{total} invoice{total === 1 ? '' : 's'} in range · page {page} of {Math.max(1, Math.ceil(total / 15))}</span>
          <Pager page={page} total={total} size={15} onPage={setPage} />
        </div>
      </Card>

      <div className="flex items-center gap-8 tiny muted" style={{ marginTop: 10 }}>
        <FileText size={12} /> Click any invoice to review, print, record a payment, return items or void.
      </div>

      <InvoiceDetailModal
        invoiceId={openId}
        onClose={close}
        onChanged={() => data.reload()}
      />
    </div>
  );
}
