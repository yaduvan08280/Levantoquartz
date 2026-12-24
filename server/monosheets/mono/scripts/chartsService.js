// ============================================================
//  Mono Scripts — Charts service (standalone charts)
//  ------------------------------------------------------------
//  Charts.newLineChart() ... build() -> Chart, and chart.getAs('image/png')
//  for emails and HtmlService pages. Built on the same data/config code as
//  charts on a sheet (features/sheetCharts.js), drawn with the Chart.js the
//  page already loads: host.renderChart(config, w, h) -> PNG bytes. On the
//  server there is no canvas, so the image needs a run from the editor.
// ============================================================
import { chartSeries, chartJsConfig } from '../features/sheetCharts.js';

const TYPES = { newAreaChart: 'AREA', newBarChart: 'BAR', newColumnChart: 'COLUMN', newLineChart: 'LINE', newPieChart: 'PIE', newScatterChart: 'SCATTER', newTableChart: 'TABLE' };
const setPath = (o, path, v) => { const ks = String(path).split('.'); let x = o; for (let i = 0; i < ks.length - 1; i++) { if (typeof x[ks[i]] !== 'object' || x[ks[i]] == null) x[ks[i]] = {}; x = x[ks[i]]; } x[ks[ks.length - 1]] = v; };
const getPath = (o, path) => String(path).split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const plain = (c) => (c && c.asRgbColor ? c.asRgbColor().asHexString() : c && c.asHexString ? c.asHexString() : String(c));
const toBytes = (b64) => { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };

export function buildCharts(host, fill, makeBlob, enums) {
  /* --- DataTable --- */
  function dataTable(cols, rows) {
    const t = fill({
      getNumberOfColumns: () => cols.length, getNumberOfRows: () => rows.length,
      getColumnLabel: (c) => cols[c].label, getColumnType: (c) => enums.ColumnType[cols[c].type], getValue: (r, c) => rows[r][c],
      toJSON: () => JSON.stringify({ cols, rows }), _table: () => [cols.map((c) => c.label), ...rows],
    }, 'DataTable', 'charts');
    return t;
  }
  function newDataTable() {
    const cols = [], rows = [];
    const b = fill({
      addColumn: (type, label) => { const t = String(type); if (!['DATE', 'NUMBER', 'STRING'].includes(t)) throw new Error('Invalid argument: type'); cols.push({ type: t, label: String(label ?? '') }); return b; },
      addRow: (values) => { if (!Array.isArray(values) || values.length !== cols.length) throw new Error('The row has ' + (values && values.length) + ' values but the table has ' + cols.length + ' columns.'); rows.push(values.map((v, i) => (cols[i].type === 'NUMBER' && v !== null && v !== '' ? Number(v) : v))); return b; },
      setValue: (r, c, v) => { if (!rows[r]) throw new Error('Invalid argument: row'); rows[r][c] = v; return b; },
      build: () => dataTable(cols.slice(), rows.map((r) => r.slice())),
    }, 'DataTableBuilder', 'charts');
    return b;
  }
  const asTable = (src) => {
    if (src && src._table) return src._table();
    if (src && src.build && !src.getValues) return src.build()._table();
    if (src && src.getValues) return src.getValues();           // a Range: first row is the header
    throw new Error('Invalid argument: dataTable');
  };
  /* --- the builders --- */
  function builder(type) {
    const spec = { type, options: {}, w: 600, h: 400, table: null };
    const set = (path, v) => { setPath(spec.options, path, v); return b; };
    const b = fill({
      setDataTable: (src) => { spec.table = asTable(src); return b; },
      setDimensions: (w, h) => { spec.w = Math.max(16, Math.min(2000, Number(w) || 600)); spec.h = Math.max(16, Math.min(2000, Number(h) || 400)); return b; },
      setTitle: (t) => set('title', String(t)), setOption: (k, v) => set(k, v && v.asHexString ? plain(v) : v),
      setColors: (cs) => set('colors', cs.map(plain)), setBackgroundColor: (c) => set('backgroundColor', plain(c)),
      setLegendPosition: (p) => set('legend.position', String(p).toLowerCase()), setStacked: () => set('isStacked', true),
      setXAxisTitle: (t) => set('hAxis.title', String(t)), setYAxisTitle: (t) => set('vAxis.title', String(t)),
      setRange: (lo, hi) => { set('vAxis.viewWindow.min', lo); return set('vAxis.viewWindow.max', hi); },
      setXAxisRange: (lo, hi) => { set('hAxis.viewWindow.min', lo); return set('hAxis.viewWindow.max', hi); },
      setYAxisRange: (lo, hi) => { set('vAxis.viewWindow.min', lo); return set('vAxis.viewWindow.max', hi); },
      useLogScale: () => set('vAxis.logScale', true), setXAxisLogScale: () => set('hAxis.logScale', true), setYAxisLogScale: () => set('vAxis.logScale', true),
      reverseCategories: () => set('hAxis.direction', -1), set3D: () => set('is3D', true),
      setCurveStyle: (st) => set('curveType', String(st) === 'SMOOTH' ? 'function' : 'none'),
      setPointStyle: (st) => set('pointSize', { NONE: 0, TINY: 1, MEDIUM: 3, LARGE: 5, HUGE: 8 }[String(st)] ?? 3),
      build: () => { if (!spec.table) throw new Error('A chart needs data: call setDataTable() first.'); return chart(JSON.parse(JSON.stringify(spec))); },
    }, type === 'TABLE' ? 'TableChartBuilder' : type.charAt(0) + type.slice(1).toLowerCase() + 'ChartBuilder', 'charts');
    return b;
  }
  function chart(spec) {
    const render = () => {
      if (spec.type === 'TABLE') throw new Error('Table charts can not be turned into images in Mono yet.');
      if (!host.renderChart) throw new Error('Chart images are drawn in the browser: run this script from the Script Studio (Run), not on the server.');
      const cfg = chartJsConfig({ type: spec.type, options: spec.options }, chartSeries({ type: spec.type, numHeaders: 1 }, spec.table));
      if (spec.options.backgroundColor) cfg.backgroundColor = spec.options.backgroundColor;
      return toBytes(host.renderChart(cfg, spec.w, spec.h));
    };
    return fill({
      getAs: (type) => { if (!/^image\/png$/i.test(String(type))) throw new Error('Charts can be turned into image/png in Mono.'); return makeBlob(render(), 'image/png', (spec.options.title || 'chart') + '.png'); },
      getBlob: () => makeBlob(render(), 'image/png', (spec.options.title || 'chart') + '.png'),
      getOptions: () => fill({ get: (k) => { const v = getPath(spec.options, k); return v === undefined ? null : v; }, getOrDefault: (k) => { const v = getPath(spec.options, k); return v === undefined ? null : v; } }, 'ChartOptions', 'charts'),
    }, 'Chart', 'charts');
  }
  const out = { newDataTable };
  for (const [fn, type] of Object.entries(TYPES)) out[fn] = () => builder(type);
  return out;
}

/** Browser side of host.renderChart: draw with Chart.js on an off-page canvas, return PNG base64. */
export function renderChartPng(config, w, h) {
  const ChartJs = globalThis.Chart; if (!ChartJs || typeof document === 'undefined') throw new Error('Charts need Chart.js, which did not load.');
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const bg = config.backgroundColor || '#ffffff';
  const cfg = { ...config, options: { ...(config.options || {}), responsive: false, animation: false, devicePixelRatio: 1 }, plugins: [{ id: 'monoBg', beforeDraw: (c) => { const x = c.ctx; x.save(); x.fillStyle = bg; x.fillRect(0, 0, c.width, c.height); x.restore(); } }] };
  const ch = new ChartJs(canvas, cfg);
  try { return canvas.toDataURL('image/png').split(',')[1]; } finally { ch.destroy(); }
}
