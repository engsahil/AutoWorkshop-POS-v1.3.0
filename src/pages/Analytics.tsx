import { useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Boxes, Download, Gauge, PackageSearch, Percent, Receipt, TrendingUp, Users } from 'lucide-react';
import {
  PageHeader, Card, CardHeader, Loading, ErrorState, EmptyState, DateRangeBar, defaultRange, type DateRangeValue, Badge,
  Button, SearchInput
} from '../components/ui';
import { LineChart, BarChart, DonutChart, CHART_COLORS } from '../components/charts';
import { useAsync } from '../hooks/useAsync';
import {
  rangeSummary, salesSeries, distribution, invoicesBetween, paymentsBetween, listJobs, lowStockParts, customersWithBalances
} from '../lib/queries';
import { dbAll } from '../lib/db';
import { useApp } from '../state/AppContext';
import { mechanicPerformance, trend, percent } from '../lib/analytics';
import { formatMoney, formatMoneyCompact, formatQty, fmtDate } from '../lib/money';
import { zonedDayRange } from '../lib/time';
import { itemSales, filterItemSales, sortItemSales, type ItemSort } from '../lib/itemSales';
import { downloadCsv } from '../lib/csv';
import type { Invoice, User } from '../lib/types';

export default function Analytics() {
  const { settings } = useApp();
  const [range, setRange] = useState<DateRangeValue>(defaultRange('30d'));
  const [itemSearch, setItemSearch] = useState('');
  const [itemSort, setItemSort] = useState<ItemSort>('revenue');
  const [itemDir, setItemDir] = useState<'asc' | 'desc'>('desc');
  // Date presets follow the workshop's business timezone, not the device clock.
  const bounds = zonedDayRange(range.from, range.to, settings.profile.timezone);
  const from = bounds.from;
  const to = bounds.to;
  const spanDays = Math.max(1, Math.round((to - from) / 86400000));
  const gran = spanDays > 62 ? 'month' : 'day';

  const summary = useAsync(() => rangeSummary(from, to), [range.from, range.to]);
  const previous = useAsync(() => {
    const len = to - from;
    return rangeSummary(from - len, from);
  }, [range.from, range.to]);
  const series = useAsync(() => salesSeries(from, to, gran), [range.from, range.to, gran]);
  const mix = useAsync(() => distribution(from, to, 'revenue'), [range.from, range.to]);
  const invoices = useAsync(() => invoicesBetween(from, to), [range.from, range.to]);
  const payments = useAsync(() => paymentsBetween(from, to), [range.from, range.to]);
  const jobs = useAsync(() => listJobs({ page: 1, size: 500 }), []);
  const users = useAsync(() => dbAll<User>('users'), []);
  const lowStock = useAsync(() => lowStockParts(), []);
  const customers = useAsync(() => customersWithBalances(), []);
  const allInvoices = useAsync(() => dbAll<Invoice>('invoices'), []);

  const s = summary.data;
  const prev = previous.data;
  const mechanics = useMemo(() => {
    const jobRows = (jobs.data?.items ?? []) as unknown as import('../lib/types').JobCard[];
    return mechanicPerformance(jobRows, allInvoices.data ?? [], (users.data ?? []).map((u) => ({ id: u.id, name: u.name })));
  }, [jobs.data, allInvoices.data, users.data]);

  // Complete item-wise sales: every billed spare part and service/labour line.
  const itemTotals = useMemo(() => itemSales(invoices.data ?? [], 'all'), [invoices.data]);
  const visibleItems = useMemo(
    () => sortItemSales(filterItemSales(itemTotals.rows, itemSearch), itemSort, itemDir),
    [itemTotals, itemSearch, itemSort, itemDir]
  );
  const topSellers = useMemo(
    () => [...itemTotals.rows].filter((r) => r.qty > 0).sort((a, b) => b.qty - a.qty || b.revenuePaisa - a.revenuePaisa).slice(0, 5),
    [itemTotals]
  );
  const lowestSellers = useMemo(
    () => [...itemTotals.rows].filter((r) => r.qty > 0).sort((a, b) => a.qty - b.qty || a.revenuePaisa - b.revenuePaisa).slice(0, 5),
    [itemTotals]
  );

  const toggleItemSort = (next: ItemSort) => {
    if (next === itemSort) setItemDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else { setItemSort(next); setItemDir(next === 'name' ? 'asc' : 'desc'); }
  };

  const exportItems = () => {
    downloadCsv(
      `servixa-item-sales-${range.from}-to-${range.to}`,
      ['Item', 'Type', 'Qty', 'Unit price', 'Line total', 'Invoices'],
      visibleItems.map((r) => [r.name, r.typeLabel, r.qty, r.unitPaisa / 100, r.revenuePaisa / 100, r.invoiceNumbers.join(' ')])
    );
  };
  const returnRate = s && s.netSalesPaisa > 0 ? Math.round((s.returnsNetPaisa / s.netSalesPaisa) * 1000) / 10 : 0;
  const aov = s && s.invoiceCount ? Math.round(s.invoiceTotalPaisa / s.invoiceCount) : 0;
  const receivables = (customers.data ?? []).reduce((a, c) => a + Math.max(0, c.balancePaisa), 0);
  const cashShare = s ? percent(s.byMethod.cash, s.collectedPaisa) : 0;
  const revenueTrend = s && prev ? trend(s.netRevenuePaisa, prev.netRevenuePaisa) : null;

  const methodSlices = s ? (['cash', 'card', 'bank', 'online'] as const).filter((m) => s.byMethod[m] > 0).map((m, i) => {
    const total = s.byMethod.cash + s.byMethod.card + s.byMethod.bank + s.byMethod.online;
    return { name: m === 'bank' ? 'Bank transfer' : m.charAt(0).toUpperCase() + m.slice(1), value: s.byMethod[m], percent: percent(s.byMethod[m], total), color: CHART_COLORS[i % CHART_COLORS.length] };
  }) : [];

  if (summary.loading && !s) return <div className="page"><PageHeader title="Analytics" /><Loading label="Crunching workshop numbers…" /></div>;
  if (summary.error) return <div className="page"><PageHeader title="Analytics" /><ErrorState message={summary.error} onRetry={summary.reload} /></div>;

  return (
    <div className="page">
      <PageHeader title="Analytics" subtitle="Revenue, margin and workshop throughput based on recorded transactions.">
        <DateRangeBar value={range} onChange={setRange} compact />
      </PageHeader>

      <div className="metrics" style={{ marginBottom: 14 }}>
        <div className="metric">
          <div className="m-top"><span className="m-label">Net revenue</span><span className="m-icon"><TrendingUp size={14} /></span></div>
          <div className="m-value"><span className="cur">{settings.profile.currency}</span>{formatMoneyCompact(s?.netRevenuePaisa ?? 0, '').replace(/^ /, '')}</div>
          <div className="m-sub">
            {revenueTrend != null && (
              <span className={`delta ${revenueTrend >= 0 ? 'up' : 'down'}`}>
                {revenueTrend >= 0 ? <ArrowUpRight size={11} /> : <ArrowDownRight size={11} />}{Math.abs(revenueTrend)}%
              </span>
            )}
            <span>vs previous period · net of returns</span>
          </div>
        </div>
        <div className="metric">
          <div className="m-top"><span className="m-label">Gross profit</span><span className="m-icon"><Percent size={14} /></span></div>
          <div className="m-value"><span className="cur">{settings.profile.currency}</span>{formatMoneyCompact(s?.grossProfitPaisa ?? 0, '').replace(/^ /, '')}</div>
          <div className="m-sub"><span>net revenue − parts cost</span></div>
        </div>
        <div className="metric">
          <div className="m-top"><span className="m-label">Average invoice</span><span className="m-icon"><Receipt size={14} /></span></div>
          <div className="m-value"><span className="cur">{settings.profile.currency}</span>{formatMoneyCompact(aov, '').replace(/^ /, '')}</div>
          <div className="m-sub"><span>{s?.invoiceCount ?? 0} completed invoices</span></div>
        </div>
        <div className="metric">
          <div className="m-top"><span className="m-label">Return rate</span><span className="m-icon"><Gauge size={14} /></span></div>
          <div className="m-value">{returnRate}%</div>
          <div className="m-sub"><span>{formatMoney(s?.returnsNetPaisa ?? 0, { currency: settings.profile.currency, decimals: false })} credited</span></div>
        </div>
      </div>

      <div className="dash-row two">
        <Card>
          <div className="chart-head">
            <div><h3>Revenue trend</h3><div className="sub">{gran === 'day' ? 'Daily' : 'Monthly'} net revenue after returns</div></div>
            <Badge tone="neutral">{range.preset === 'custom' ? `${range.from} → ${range.to}` : range.preset}</Badge>
          </div>
          <div className="chart-card-body">
            <LineChart
              data={(series.data ?? []).map((b) => ({ label: b.label, value: b.netPaisa, meta: `${b.count} invoice${b.count === 1 ? '' : 's'}` }))}
              height={210}
              format={(v) => formatMoney(v, { currency: settings.profile.currency })}
              axisFormat={(v) => formatMoneyCompact(v, settings.profile.currency).replace(`${settings.profile.currency} `, '')}
            />
          </div>
        </Card>
        <Card>
          <div className="chart-head"><div><h3>Payment mix</h3><div className="sub">Collected in this period</div></div></div>
          <div className="donut-body">
            <DonutChart slices={methodSlices} size={156} thickness={21} centerLabel={`${cashShare}%`} centerSub="cash share" />
            <div className="donut-legend">
              {methodSlices.map((m) => (
                <div className="legend-item" key={m.name}>
                  <span className="swatch" style={{ background: m.color }} />
                  <span>{m.name}</span>
                  <span className="val">{m.percent}%</span>
                </div>
              ))}
              {methodSlices.length === 0 && <span className="small muted">No payments recorded in this period.</span>}
            </div>
          </div>
        </Card>
      </div>

      <div className="dash-row tables" style={{ marginTop: 14 }}>
        <Card>
          <div className="chart-head"><div><h3>Monthly sales</h3><div className="sub">Completed invoice value by month</div></div></div>
          <div className="chart-card-body">
            <BarChart
              data={(series.data ?? []).map((b) => ({ label: b.label, value: b.salesPaisa }))}
              height={190}
              format={(v) => formatMoney(v, { currency: settings.profile.currency })}
              axisFormat={(v) => formatMoneyCompact(v, settings.profile.currency).replace(`${settings.profile.currency} `, '')}
            />
          </div>
        </Card>
        <Card>
          <CardHeader title="Service mix" sub="Revenue share by service category" />
          <div className="donut-body">
            <DonutChart
              slices={(mix.data ?? []).slice(0, 5).map((m, i) => ({ ...m, color: CHART_COLORS[i % CHART_COLORS.length] }))}
              size={148}
              thickness={20}
            />
            <div className="donut-legend">
              {(mix.data ?? []).slice(0, 5).map((m, i) => (
                <div className="legend-item" key={m.name}>
                  <span className="swatch" style={{ background: CHART_COLORS[i % CHART_COLORS.length] }} />
                  <span className="truncate" style={{ maxWidth: 110 }}>{m.name}</span>
                  <span className="val">{m.percent}%</span>
                </div>
              ))}
              {(mix.data ?? []).length === 0 && <span className="small muted">No services billed yet.</span>}
            </div>
          </div>
        </Card>
      </div>

      <Card style={{ marginTop: 14 }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3>Item-wise sales</h3>
            <div className="sub">
              {range.preset === 'custom'
                ? `${fmtDate(from)} → ${fmtDate(to)}`
                : range.preset === 'today' ? 'Today' : range.preset === 'yesterday' ? 'Yesterday'
                  : range.preset === 'week' ? 'This week' : range.preset === 'month' ? 'This month'
                    : `${fmtDate(from)} → ${fmtDate(to)}`} · every part and service sold, not just the top five
            </div>
          </div>
          <div className="flex items-center gap-8 wrap" style={{ marginLeft: 'auto' }}>
            <div className="analytics-search"><SearchInput value={itemSearch} onChange={setItemSearch} placeholder="Search item name or SKU…" /></div>
            <Button size="sm" variant="secondary" icon={<Download size={13} />} onClick={exportItems} disabled={!visibleItems.length}>CSV</Button>
          </div>
        </div>
        <div className="report-kpis" style={{ borderTop: '1px solid var(--border)' }}>
          <div className="report-kpi"><div className="lbl">Total items sold</div><div className="val">{formatQty(itemTotals.totals.qty)}</div><div className="hint">all lines in range</div></div>
          <div className="report-kpi"><div className="lbl">Distinct items</div><div className="val">{itemTotals.totals.distinctProducts}</div><div className="hint">{itemTotals.rows.length} item rows</div></div>
          <div className="report-kpi"><div className="lbl">Gross sales</div><div className="val">{formatMoney(s?.grossSalesPaisa ?? 0, { currency: settings.profile.currency, decimals: false })}</div><div className="hint">before discounts</div></div>
          <div className="report-kpi"><div className="lbl">Net sales</div><div className="val">{formatMoney(s?.netSalesPaisa ?? 0, { currency: settings.profile.currency, decimals: false })}</div><div className="hint">after discounts</div></div>
        </div>
        {itemTotals.rows.length === 0 ? (
          <EmptyState icon={<PackageSearch size={20} />} title="No sales in this period" message="Choose another date range or record a sale in POS." />
        ) : visibleItems.length === 0 ? (
          <EmptyState icon={<PackageSearch size={20} />} title="No item matches this search" message="Clear the search to see every product sold in the period." />
        ) : (
          <div className="table-wrap" style={{ maxHeight: 460, overflowY: 'auto' }}>
            <table className="table compact">
              <thead>
                <tr>
                  <th className="sortable" onClick={() => toggleItemSort('name')} scope="col">
                    Item{itemSort === 'name' && <span className="sort-caret">{itemDir === 'asc' ? '▲' : '▼'}</span>}
                  </th>
                  <th scope="col">Type</th>
                  <th className="num sortable" onClick={() => toggleItemSort('qty')} scope="col">
                    Qty{itemSort === 'qty' && <span className="sort-caret">{itemDir === 'asc' ? '▲' : '▼'}</span>}
                  </th>
                  <th className="num" scope="col">Unit price</th>
                  <th className="num sortable" onClick={() => toggleItemSort('revenue')} scope="col">
                    Line total{itemSort === 'revenue' && <span className="sort-caret">{itemDir === 'asc' ? '▲' : '▼'}</span>}
                  </th>
                  <th scope="col">Invoices</th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.map((row) => (
                  <tr key={row.key}>
                    <td className="truncate" style={{ maxWidth: 220 }}>{row.name}</td>
                    <td className="tiny nowrap">{row.typeLabel}</td>
                    <td className="num">{formatQty(row.qty)}</td>
                    <td className="num">{formatMoney(row.unitPaisa, { currency: settings.profile.currency })}</td>
                    <td className="num">{formatMoney(row.revenuePaisa, { currency: settings.profile.currency })}</td>
                    <td className="mono tiny truncate" style={{ maxWidth: 170 }} title={row.invoiceNumbers.join(', ') || undefined}>{row.invoiceNumbers.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {visibleItems.length > 0 && (
          <div className="table-footer">
            <span className="tiny muted">{visibleItems.length} of {itemTotals.rows.length} items{range.preset === 'custom' ? '' : ' in period'}</span>
            <span className="tiny strong">Showing revenue {formatMoney(visibleItems.reduce((a, r) => a + r.revenuePaisa, 0), { currency: settings.profile.currency, decimals: false })}</span>
          </div>
        )}
      </Card>

      <div className="dash-row bottom" style={{ marginTop: 14 }}>
        <Card>
          <CardHeader title="Product movers" sub="Top and lowest quantities sold in the selected range" />
          {itemTotals.rows.length === 0 ? <EmptyState title="No sales in range" /> : (
            <div className="grid-2 seller-lists">
              <div>
                <div className="seller-list-title">Top-selling</div>
                <div className="table-wrap">
                  <table className="table compact">
                    <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Revenue</th></tr></thead>
                    <tbody>
                      {topSellers.map((p) => (
                        <tr key={p.key}><td className="truncate" style={{ maxWidth: 190 }}>{p.name}</td><td className="num">{formatQty(p.qty)}</td><td className="num">{formatMoney(p.revenuePaisa, { currency: settings.profile.currency, decimals: false })}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div>
                <div className="seller-list-title">Lowest-selling</div>
                <div className="table-wrap">
                  <table className="table compact">
                    <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Revenue</th></tr></thead>
                    <tbody>
                      {lowestSellers.map((p) => (
                        <tr key={p.key}><td className="truncate" style={{ maxWidth: 190 }}>{p.name}</td><td className="num">{formatQty(p.qty)}</td><td className="num">{formatMoney(p.revenuePaisa, { currency: settings.profile.currency, decimals: false })}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </Card>
        <Card>
          <CardHeader title="Alerts" sub="Operational signals from live data" />
          <div className="section-pad flex-col gap-10">
            <div className="mini-row"><span className="t flex items-center gap-6"><Boxes size={13} /> Low stock SKUs</span><span className="v">{lowStock.data?.length ?? 0}</span></div>
            <div className="mini-row"><span className="t flex items-center gap-6"><Users size={13} /> Outstanding receivables</span><span className="v mono">{formatMoney(receivables, { currency: settings.profile.currency, decimals: false })}</span></div>
            <div className="mini-row"><span className="t">Parts cost (COGS)</span><span className="v mono">{formatMoney(s?.cogsPaisa ?? 0, { currency: settings.profile.currency, decimals: false })}</span></div>
            <div className="mini-row"><span className="t">Refunds issued</span><span className="v mono">{formatMoney(s?.refundsPaisa ?? 0, { currency: settings.profile.currency, decimals: false })}</span></div>
            <div className="mini-row"><span className="t">Receipts issued</span><span className="v">{payments.data?.filter((p) => p.kind === 'sale' && !p.voided).length ?? 0}</span></div>
          </div>
        </Card>
      </div>

      <Card style={{ marginTop: 14 }}>
        <CardHeader title="Mechanic performance" sub="Completed jobs, billed value and turnaround" />
        {mechanics.length === 0 ? <EmptyState title="No mechanic assignments yet" message="Assign mechanics to job cards to build performance history." /> : (
          <div className="table-wrap">
            <table className="table compact">
              <thead><tr><th>Mechanic</th><th className="num">Completed</th><th className="num">Billed</th><th className="num">Avg turnaround</th></tr></thead>
              <tbody>
                {mechanics.map((m) => (
                  <tr key={m.id}><td>{m.name}</td><td className="num">{m.completed}</td><td className="num">{formatMoney(m.billedPaisa, { currency: settings.profile.currency, decimals: false })}</td><td className="num">{m.avgTurnaroundHours ? `${m.avgTurnaroundHours} h` : '—'}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
