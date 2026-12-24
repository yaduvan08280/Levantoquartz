// ============================================================
//  Mono Sheets — charts that live on a sheet (Insert -> Chart,
//  and SpreadsheetApp's EmbeddedChart from scripts).
//  ------------------------------------------------------------
//  sheet.charts = [{ id, type, ranges:[{r1,c1,r2,c2,sid?}], anchor:{r,c,dx,dy},
//                    w, h, options:{ Google chart option keys }, numHeaders, transpose }]
//  The data and the Chart.js config are built here without the DOM, so they
//  are tested in Node; drawing uses the Chart.js the page already loads.
// ============================================================
export const CHART_TYPES = ['COLUMN', 'BAR', 'LINE', 'AREA', 'PIE', 'SCATTER', 'COMBO', 'HISTOGRAM', 'TABLE'];
export const DEFAULT_SIZE = { w: 480, h: 300 };
const PALETTE = ['#4285f4', '#ea4335', '#fbbc04', '#34a853', '#ff6d01', '#46bdc6', '#7baaf7', '#f07b72', '#fcd04f', '#71c287'];

/** The chart's data as a table: ranges side by side (Google's default merge),
 *  optionally transposed. getValue(sid, r, c) gives a cell's value. */
/* hidden(sid, 'row'|'col', index) says whether the grid hides it. Like
 * Sheets, hidden rows and columns are left out unless the chart's
 * hidden-dimension strategy says to show them (header row always kept). */
export function chartTable(chart, getValue, sid, hidden) {
  const cols = [];
  let rows = 0;
  const strat = chart.hidden || 'IGNORE_BOTH';
  const skipRow = (s, r, g) => hidden && r !== g.r1 && (strat === 'IGNORE_BOTH' || strat === 'IGNORE_ROWS') && hidden(s, 'row', r);
  const skipCol = (s, c) => hidden && (strat === 'IGNORE_BOTH' || strat === 'IGNORE_COLUMNS') && hidden(s, 'col', c);
  for (const g of chart.ranges || []) {
    const s = g.sid || sid;
    const rs = []; for (let r = g.r1; r <= g.r2; r++) if (!skipRow(s, r, g)) rs.push(r);
    rows = Math.max(rows, rs.length);
    for (let c = g.c1; c <= g.c2; c++) { if (skipCol(s, c)) continue; cols.push(rs.map((r) => getValue(s, r, c))); }
  }
  let table = Array.from({ length: rows }, (_, r) => cols.map((col) => (r < col.length ? col[r] : null)));
  if (chart.transpose) table = table.length ? table[0].map((_, c) => table.map((row) => row[c])) : [];
  return table;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isBlank = (v) => v == null || v === '';
const text = (v) => (v == null ? '' : v && v.__error ? String(v.code || '#ERROR!') : String(v));

/** Header rows: the setting, or - like Sheets - 1 when the first row is text
 *  over a column of numbers. */
export function headerRows(chart, table) {
  if (chart.numHeaders != null && chart.numHeaders >= 0) return Math.min(chart.numHeaders, table.length);
  if (table.length < 2) return 0;
  const first = table[0], second = table[1];
  const from = first.length > 1 ? 1 : 0;                  // the domain column may be text anyway
  return first.some((v, i) => i >= from && typeof v === 'string' && v !== '' && isNum(second[i])) ? 1 : 0;
}

/** { labels, series:[{ name, data }] }: first column is the domain, the rest are series. */
export function chartSeries(chart, table) {
  const h = headerRows(chart, table);
  const body = table.slice(h).filter((row) => row.some((v) => !isBlank(v)));
  const width = table.length ? table[0].length : 0;
  // A histogram has no domain axis in its data: every numeric column is a set
  // of values to count. A first column that is text names the items and is
  // left out; a first column of numbers is data like the rest.
  const histogram = chart.type === 'HISTOGRAM';
  const domainIsLabel = histogram ? width > 0 && !body.some((row) => isNum(row[0])) : width > 1;
  const labels = domainIsLabel ? body.map((row) => text(row[0])) : body.map((_, i) => String(i + 1));
  const series = [];
  for (let c = domainIsLabel ? 1 : 0; c < width; c++) {
    const name = h ? text(table[h - 1][c]) : 'Series ' + (series.length + 1);
    const data = body.map((row) => (isNum(row[c]) ? row[c] : null));
    if (data.every((v) => v == null)) continue;            // text-only columns are not series
    series.push({ name, data });
  }
  if (chart.type === 'SCATTER' && domainIsLabel) {
    const xs = body.map((row) => (isNum(row[0]) ? row[0] : null));
    return { labels, series: series.map((s) => ({ ...s, points: s.data.map((y, i) => (xs[i] == null || y == null ? null : { x: xs[i], y })).filter(Boolean) })) };
  }
  return { labels, series };
}

const opt = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);

/** A "nice" bucket width for a span: 1, 2 or 5 times a power of ten. */
function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw))); const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
/** Count each series' values into shared buckets.
 *  Google's option histogram.bucketSize fixes the width; otherwise the number
 *  of buckets follows Sturges' rule (1 + log2 n) and the width is rounded to
 *  a nice step. Buckets are [lo, hi), except the last, which includes its top
 *  edge so the largest value is counted. -> { labels, series:[{name, data}] } */
export function histogramBuckets(series, options = {}) {
  const all = []; for (const s of series) for (const v of s.data) if (isNum(v)) all.push(v);
  if (!all.length) return { labels: [], series: series.map((s) => ({ name: s.name, data: [] })) };
  let min = Infinity, max = -Infinity; for (const v of all) { if (v < min) min = v; if (v > max) max = v; }
  const asked = Number(opt(options, 'histogram.bucketSize'));
  const size = asked > 0 ? asked : niceStep((max - min) / Math.ceil(1 + Math.log2(all.length)) || 1);
  const start = Math.floor(min / size) * size;
  const count = Math.min(200, Math.max(1, Math.ceil((max - start) / size) || 1));
  const round = (x) => +x.toFixed(10);
  const at = (v) => Math.min(count - 1, Math.max(0, Math.floor(round((v - start) / size))));
  const labels = Array.from({ length: count }, (_, i) => round(start + i * size) + ' – ' + round(start + (i + 1) * size));
  return { labels, series: series.map((s) => { const data = new Array(count).fill(0); for (const v of s.data) if (isNum(v)) data[at(v)] += 1; return { name: s.name, data }; }) };
}

/** Which series of a combo chart are lines. Google's options: seriesType sets
 *  the default ('bars', 'line', 'area'), series.N.type overrides one series.
 *  With neither set, Sheets draws columns and makes the LAST series a line. */
export function comboKinds(count, options = {}) {
  const def = String(opt(options, 'seriesType') || '');
  const any = def || Array.from({ length: count }, (_, i) => opt(options, 'series.' + i + '.type')).some(Boolean);
  return Array.from({ length: count }, (_, i) => {
    const t = String(opt(options, 'series.' + i + '.type') || def || (!any && count > 1 && i === count - 1 ? 'line' : 'bars'));
    return t === 'line' ? 'line' : t === 'area' ? 'area' : 'bar';
  });
}

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A table chart is the data itself, drawn as a table: there is nothing for
 *  Chart.js to plot. Google's options, as the builder sets them:
 *  showRowNumber, firstRowNumber, alternatingRowStyle (default true),
 *  sortColumn + sortAscending, page ('enable') + pageSize, rtlTable. */
export function tableChartHtml(chart, table, fmt = (v) => (v == null ? '' : String(v))) {
  const o = chart.options || {};
  const h = chart.numHeaders != null && chart.numHeaders >= 0 ? Math.min(chart.numHeaders, table.length) : (table.length > 1 ? 1 : 0);
  const head = h ? table[h - 1] : null;
  let rows = table.slice(h).filter((row) => row.some((v) => !isBlank(v)));
  const sc = o.sortColumn;
  if (sc != null && Number.isInteger(Number(sc)) && Number(sc) >= 0) {
    const c = Number(sc), dir = o.sortAscending === false ? -1 : 1;
    rows = rows.slice().sort((a, b) => { const x = a[c], y = b[c]; if (isBlank(x) || isBlank(y)) return isBlank(x) ? (isBlank(y) ? 0 : 1) : -1; return (isNum(x) && isNum(y) ? x - y : String(x).localeCompare(String(y))) * dir; });
  }
  const total = rows.length;
  if (o.page === 'enable' && Number(o.pageSize) > 0) rows = rows.slice(0, Number(o.pageSize));
  const first = Number.isFinite(Number(o.firstRowNumber)) ? Number(o.firstRowNumber) : 1;
  const num = o.showRowNumber === true;
  const cell = (v) => '<td' + (isNum(v) ? ' class="num"' : '') + '>' + esc(fmt(v)) + '</td>';
  return '<div class="ms-chart-table' + (o.alternatingRowStyle === false ? '' : ' striped') + '"' + (o.rtlTable ? ' dir="rtl"' : '') + '>'
    + (o.title ? '<div class="ms-chart-table-title">' + esc(o.title) + '</div>' : '')
    + '<table>' + (head ? '<thead><tr>' + (num ? '<th></th>' : '') + head.map((v) => '<th>' + esc(fmt(v)) + '</th>').join('') + '</tr></thead>' : '')
    + '<tbody>' + rows.map((row, i) => '<tr>' + (num ? '<td class="n">' + (first + i) + '</td>' : '') + row.map(cell).join('') + '</tr>').join('') + '</tbody></table>'
    + (rows.length < total ? '<div class="ms-chart-table-more">' + rows.length + ' of ' + total + ' rows</div>' : '') + '</div>';
}

/** A Chart.js config from the chart and its series. Option keys are Google's. */
/** palette: the theme's accent colours (the default when the chart sets none). */
export function chartJsConfig(chart, data, palette) {
  const o = chart.options || {};
  const type = chart.type || 'COLUMN';
  const colors = Array.isArray(o.colors) && o.colors.length ? o.colors : Array.isArray(palette) && palette.length ? palette : PALETTE;
  const legendPos = String(opt(o, 'legend.position') || (type === 'PIE' ? 'right' : 'bottom')).toLowerCase();
  const stacked = o.isStacked === true || o.isStacked === 'true' || o.isStacked === 'absolute';
  const logY = opt(o, 'vAxis.logScale') === true || opt(o, 'vAxis.scaleType') === 'log';
  const logX = opt(o, 'hAxis.logScale') === true || opt(o, 'hAxis.scaleType') === 'log';
  const smooth = o.curveType === 'function';
  const pointSize = o.pointSize != null ? Number(o.pointSize) : undefined;
  const base = { responsive: true, maintainAspectRatio: false, animation: false,
    plugins: { title: { display: !!o.title, text: o.title || '' }, legend: { display: legendPos !== 'none', position: legendPos === 'none' ? 'bottom' : legendPos } } };
  const axisTitle = (t) => (t ? { display: true, text: String(t) } : undefined);
  const view = (a) => { const w = opt(o, a + '.viewWindow') || {}; return { min: w.min, max: w.max }; };
  if (type === 'PIE') {
    const s = data.series[0] || { name: '', data: [] };
    return { type: o.pieHole ? 'doughnut' : 'pie', data: { labels: data.labels, datasets: [{ label: s.name, data: s.data, backgroundColor: data.labels.map((_, i) => colors[i % colors.length]) }] }, options: base };
  }
  if (type === 'SCATTER') {
    return { type: 'scatter', data: { datasets: data.series.map((s, i) => ({ label: s.name, data: s.points || [], backgroundColor: colors[i % colors.length], pointRadius: pointSize ?? 3 })) },
      options: { ...base, scales: { x: { type: logX ? 'logarithmic' : 'linear', title: axisTitle(opt(o, 'hAxis.title')), ...view('hAxis') }, y: { type: logY ? 'logarithmic' : 'linear', title: axisTitle(opt(o, 'vAxis.title')), ...view('vAxis') } } } };
  }
  if (type === 'HISTOGRAM') {
    const b = histogramBuckets(data.series, o);
    return { type: 'bar', data: { labels: b.labels, datasets: b.series.map((s, i) => ({ label: s.name, data: s.data, backgroundColor: colors[i % colors.length], borderColor: colors[i % colors.length], categoryPercentage: 1, barPercentage: 0.96 })) },
      options: { ...base, scales: { x: { stacked, title: axisTitle(opt(o, 'hAxis.title')), reverse: opt(o, 'hAxis.direction') === -1 }, y: { stacked, beginAtZero: true, type: logY ? 'logarithmic' : 'linear', title: axisTitle(opt(o, 'vAxis.title')), ticks: { precision: 0 }, ...view('vAxis') } } } };
  }
  if (type === 'COMBO') {
    const kinds = comboKinds(data.series.length, o);
    const datasets = data.series.map((s, i) => {
      const col = colors[i % colors.length], k = kinds[i];
      return k === 'bar' ? { type: 'bar', label: s.name, data: s.data, backgroundColor: col, borderColor: col, order: 2 }
        : { type: 'line', label: s.name, data: s.data, borderColor: col, backgroundColor: k === 'area' ? col + '55' : col, fill: k === 'area' ? 'origin' : false, tension: smooth ? 0.4 : 0, pointRadius: pointSize ?? 2, spanGaps: true, order: 1 };   // lines drawn over the bars
    });
    return { type: 'bar', data: { labels: data.labels, datasets },
      options: { ...base, scales: { x: { stacked, title: axisTitle(opt(o, 'hAxis.title')), reverse: opt(o, 'hAxis.direction') === -1 }, y: { stacked, type: logY ? 'logarithmic' : 'linear', title: axisTitle(opt(o, 'vAxis.title')), ...view('vAxis') } } } };
  }
  const horizontal = type === 'BAR';
  const cjsType = type === 'LINE' || type === 'AREA' ? 'line' : 'bar';
  const datasets = data.series.map((s, i) => ({ label: s.name, data: s.data, borderColor: colors[i % colors.length], backgroundColor: type === 'AREA' ? colors[i % colors.length] + '55' : colors[i % colors.length],
    fill: type === 'AREA' ? (stacked ? (i ? '-1' : 'origin') : 'origin') : false, tension: smooth ? 0.4 : 0, pointRadius: pointSize ?? (cjsType === 'line' ? 2 : undefined), spanGaps: true }));
  const cat = { stacked, title: axisTitle(opt(o, 'hAxis.title')), reverse: opt(o, 'hAxis.direction') === -1 };
  // reverseDirection() on a bar chart: the bars grow the other way along the value axis.
  const val = { stacked, type: logY ? 'logarithmic' : 'linear', title: axisTitle(opt(o, 'vAxis.title')), ...view('vAxis'), ...(horizontal && o.reverseDirection ? { reverse: true } : {}) };
  return { type: cjsType, data: { labels: data.labels, datasets },
    options: { ...base, indexAxis: horizontal ? 'y' : 'x', scales: horizontal ? { y: cat, x: val } : { x: cat, y: val } } };
}

/** Fingerprint of what a chart draws, so unchanged charts are not redrawn. */
export function chartKey(chart, data) { return JSON.stringify([chart.type, chart.options, chart.w, chart.h, data]); }
