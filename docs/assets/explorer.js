// AMEND data Explorer: browse and query the AMEND tables in the browser.
//
// The data are the weekly Parquet build on GCS (parquet/manifest.json, written by
// get_data/export_parquet.py). DuckDB-WASM, also served from our bucket (see
// get_data/publish_duckdb_wasm.sh), reads them directly; every table is a view
// over its Parquet file, so a table is only downloaded when a query touches it.
//
// The SQL builders, URL-state and CSV helpers at the top are pure and exported
// for `node --test docs/assets/` (explorer.test.js). Everything that touches the
// DOM or DuckDB runs only in the browser.

var EXPLORER_CONFIG = {
  duckdbBase: 'https://storage.googleapis.com/openamend-data/duckdb-wasm/1.32.0/',
  extensionRepo: 'https://storage.googleapis.com/openamend-data/duckdb-extensions',
  manifestUrl: 'https://storage.googleapis.com/openamend-data/parquet/manifest.json',
  pageSize: 50,
  facetSize: 10,
  sqlDisplayRows: 1000,
  histogramBins: 20,
  mapPoints: 5000,
  historySize: 25,
  // Same Plotly build as the Ask AI page; loaded only when a chart is drawn.
  plotlyUrl: 'https://cdn.plot.ly/plotly-2.35.2.min.js',
};

var FILTER_OPS = [
  { op: '=', label: '=' },
  { op: '!=', label: '≠' },
  { op: 'contains', label: 'contains' },
  { op: '>', label: '>' },
  { op: '>=', label: '≥' },
  { op: '<', label: '<' },
  { op: '<=', label: '≤' },
  { op: 'isnull', label: 'is empty' },
  { op: 'notnull', label: 'is not empty' },
];
var NO_VALUE_OPS = { isnull: true, notnull: true };

// --- Pure helpers -------------------------------------------------------------

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number' && isFinite(v)) return String(v);
  if (typeof v === 'bigint') return v.toString();
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function isNumericType(type) {
  return /^(u?int\d*|double|float\d*|halffloat|decimal)/i.test(String(type || ''));
}

function isBoolType(type) {
  return /^bool/i.test(String(type || ''));
}

function columnType(columns, name) {
  var c = (columns || []).find(function(c) { return c.name === name; });
  return c ? c.type : '';
}

// Turn a filter value typed by the user into a literal of the column's type.
function typedLiteral(value, type) {
  var s = String(value).trim();
  if (isNumericType(type) && s !== '' && !isNaN(Number(s))) return sqlLiteral(Number(s));
  if (isBoolType(type) && /^(true|false)$/i.test(s)) return sqlLiteral(/^true$/i.test(s));
  return sqlLiteral(String(value));
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, function(c) { return '\\' + c; });
}

function filterClause(f, columns) {
  var id = quoteIdent(f.col);
  var type = columnType(columns, f.col);
  switch (f.op) {
    case 'isnull': return id + ' IS NULL';
    case 'notnull': return id + ' IS NOT NULL';
    case 'contains':
      return 'CAST(' + id + ' AS VARCHAR) ILIKE ' + sqlLiteral('%' + escapeLike(f.value) + '%') + " ESCAPE '\\'";
    case '=': case '!=': case '>': case '>=': case '<': case '<=':
      return id + ' ' + f.op + ' ' + typedLiteral(f.value, type);
    default:
      throw new Error('Unknown filter operator: ' + f.op);
  }
}

// extra: further SQL conditions to AND with the filters.
function buildWhere(filters, columns, extra) {
  var parts = (filters || []).map(function(f) { return filterClause(f, columns); }).concat(extra || []);
  return parts.length ? ' WHERE ' + parts.join(' AND ') : '';
}

// The columns a browse view shows (all of them if every column is hidden).
function visibleColumns(view, columns) {
  var hide = view.hide || [];
  var shown = (columns || []).filter(function(c) { return hide.indexOf(c.name) < 0; });
  return shown.length ? shown : columns;
}

function selectList(view, columns) {
  if (!(view.hide || []).length) return '*';
  return visibleColumns(view, columns).map(function(c) { return quoteIdent(c.name); }).join(', ');
}

function buildOrderBy(sort) {
  if (!sort || !sort.col) return '';
  return ' ORDER BY ' + quoteIdent(sort.col) + (sort.desc ? ' DESC' : ' ASC') + ' NULLS LAST';
}

// view = {table, filters, sort, page}
function buildBrowseQuery(view, columns, pageSize) {
  pageSize = pageSize || EXPLORER_CONFIG.pageSize;
  var page = Math.max(0, view.page || 0);
  return 'SELECT ' + selectList(view, columns) + ' FROM ' + quoteIdent(view.table) + buildWhere(view.filters, columns) +
    buildOrderBy(view.sort) + ' LIMIT ' + pageSize + ' OFFSET ' + page * pageSize;
}

function buildCountQuery(view, columns) {
  return 'SELECT count(*) AS n FROM ' + quoteIdent(view.table) + buildWhere(view.filters, columns);
}

function buildFacetQuery(view, columns, col, limit) {
  return 'SELECT ' + quoteIdent(col) + ' AS value, count(*) AS n FROM ' + quoteIdent(view.table) +
    buildWhere(view.filters, columns) + ' GROUP BY 1 ORDER BY 2 DESC, 1 NULLS LAST LIMIT ' +
    (limit || EXPLORER_CONFIG.facetSize);
}

// The browse view as a standalone query, for "Edit as SQL" and CSV export.
function buildViewSql(view, columns) {
  return 'SELECT ' + selectList(view, columns) + '\nFROM ' + quoteIdent(view.table) +
    buildWhere(view.filters, columns).replace(' WHERE ', '\nWHERE ').replace(/ AND /g, '\n  AND ') +
    buildOrderBy(view.sort).replace(' ORDER BY ', '\nORDER BY ');
}

// Statistics for one column of the (filtered) browse view.
function buildSummaryQuery(view, columns, col) {
  var id = quoteIdent(col);
  var numeric = isNumericType(columnType(columns, col));
  return 'SELECT count(*) AS total, count(' + id + ') AS non_null, approx_count_distinct(' + id + ') AS distinct_values' +
    (numeric ? ', min(' + id + ') AS min, max(' + id + ') AS max, avg(' + id + ') AS mean, median(' + id + ') AS median' : '') +
    ' FROM ' + quoteIdent(view.table) + buildWhere(view.filters, columns);
}

// How to bin a numeric column for its histogram: one bar per value for whole
// numbers with a small range (years, counts), otherwise equal-width bins.
function histogramPlan(type, min, max, bins) {
  min = Number(min); max = Number(max); bins = bins || EXPLORER_CONFIG.histogramBins;
  if (!isFinite(min) || !isFinite(max) || max <= min) return null;
  if (/int/i.test(String(type)) && max - min < 60) return { mode: 'value', min: min, max: max };
  return { mode: 'width', min: min, max: max, bins: bins, width: (max - min) / bins };
}

function buildHistogramQuery(view, columns, col, plan) {
  var id = quoteIdent(col);
  var bin = plan.mode === 'value' ? id
    : 'least(CAST(floor((CAST(' + id + ' AS DOUBLE) - ' + plan.min + ') / ' + plan.width + ') AS INTEGER), ' + (plan.bins - 1) + ')';
  return 'SELECT ' + bin + ' AS bin, count(*) AS n FROM ' + quoteIdent(view.table) +
    buildWhere(view.filters, columns, [id + ' IS NOT NULL']) + ' GROUP BY 1 ORDER BY 1';
}

// Latitude/longitude columns, if a table or result has them.
function findLatLon(names) {
  var lat = (names || []).find(function(n) { return /^lat(itude)?$/i.test(n); });
  var lon = (names || []).find(function(n) { return /^(lon|lng|long|longitude)$/i.test(n); });
  return lat && lon ? { lat: lat, lon: lon } : null;
}

// Text columns to show when hovering a map point.
function mapLabelColumns(columns, max) {
  var text = (columns || []).filter(function(c) { return !isNumericType(c.type) && !isBoolType(c.type); });
  var named = text.filter(function(c) { return /name|municipality|town|city|water|body|location|address/i.test(c.name); });
  return (named.length ? named : text).slice(0, max || 3).map(function(c) { return c.name; });
}

function buildMapQuery(view, columns, ll, labels, limit) {
  var cols = [ll.lat, ll.lon].concat(labels || []).map(quoteIdent).join(', ');
  return 'SELECT ' + cols + ' FROM ' + quoteIdent(view.table) +
    buildWhere(view.filters, columns, [quoteIdent(ll.lat) + ' IS NOT NULL', quoteIdent(ll.lon) + ' IS NOT NULL']) +
    ' LIMIT ' + (limit || EXPLORER_CONFIG.mapPoints);
}

// A filter that selects exactly one facet value.
function facetFilter(col, value) {
  if (value === null || value === undefined) return { col: col, op: 'isnull', value: '' };
  return { col: col, op: '=', value: String(value) };
}

// URL fragment <-> state. Browse: #table=T&f=col~op~value&sort=-col&page=2
// SQL: #sql=<query>
function encodeState(state) {
  var p = new URLSearchParams();
  if (state.mode === 'sql') {
    p.set('sql', state.sql || '');
    return p.toString();
  }
  if (!state.table) return '';
  p.set('table', state.table);
  (state.filters || []).forEach(function(f) {
    p.append('f', [f.col, f.op, f.value || ''].join('~'));
  });
  if (state.sort && state.sort.col) p.set('sort', (state.sort.desc ? '-' : '') + state.sort.col);
  if (state.page) p.set('page', String(state.page));
  if (state.facet) p.set('facet', state.facet);
  (state.hide || []).forEach(function(c) { p.append('hide', c); });
  return p.toString();
}

function decodeState(hash) {
  var p = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  if (p.has('sql')) return { mode: 'sql', sql: p.get('sql') };
  var table = p.get('table');
  if (!table) return { mode: 'home' };
  var filters = p.getAll('f').map(function(s) {
    var i = s.indexOf('~'), j = s.indexOf('~', i + 1);
    if (i < 0 || j < 0) return null;
    return { col: s.slice(0, i), op: s.slice(i + 1, j), value: s.slice(j + 1) };
  }).filter(function(f) {
    return f && FILTER_OPS.some(function(o) { return o.op === f.op; });
  });
  var sort = null, s = p.get('sort');
  if (s) sort = s.charAt(0) === '-' ? { col: s.slice(1), desc: true } : { col: s, desc: false };
  var page = parseInt(p.get('page') || '0', 10);
  return {
    mode: 'browse', table: table, filters: filters, sort: sort,
    page: isFinite(page) && page > 0 ? page : 0, facet: p.get('facet') || null, hide: p.getAll('hide'),
  };
}

// Display text for one cell value from a DuckDB/Arrow result.
function formatCell(v, type) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (/^(Date|Timestamp)/.test(String(type || '')) && (typeof v === 'number' || v instanceof Date)) {
    var iso = new Date(v).toISOString();
    return /T00:00:00\.000Z$/.test(iso) ? iso.slice(0, 10) : iso.replace('.000Z', 'Z');
  }
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v, function(k, x) { return typeof x === 'bigint' ? x.toString() : x; });
    } catch (e) { return String(v); }
  }
  return String(v);
}

// Columns whose numbers are labels (years, ids, codes): shown without separators.
var LABEL_NUMBER_RE = /(year|^yr$|^fy|fiscal|id$|^id|number|code|zip|fips|geoid|cycle|court|phone)/i;

// Display text for a numeric cell: thousands separators and sensible decimals,
// except for label-like columns. CSV downloads keep the raw values (formatCell).
function formatNumber(v, name) {
  if (v === null || v === undefined) return null;
  var n = Number(v);
  if (typeof v === 'bigint' && !Number.isSafeInteger(n)) return v.toString();
  if (!isFinite(n)) return String(v);
  if (/^(lat|lon|lng|long)/i.test(name || '')) return String(Math.round(n * 1e6) / 1e6);
  if (LABEL_NUMBER_RE.test(name || '')) return Number.isInteger(n) ? String(n) : String(v);
  var a = Math.abs(n);
  var digits = Number.isInteger(n) ? 0 : a < 1 ? 6 : a < 1000 ? 4 : 2;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function isNumericArrowType(type) {
  return isNumericType(type) || /^(Int|Uint|Float|Decimal)/.test(String(type || ''));
}

// What the grid shows for a cell.
function displayCell(v, type, name) {
  if (isNumericArrowType(type) && (typeof v === 'number' || typeof v === 'bigint')) return formatNumber(v, name);
  return formatCell(v, type);
}

function csvField(s) {
  if (s === null || s === undefined) return '';
  s = String(s);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCSV(columns, rows) {
  var lines = [columns.map(csvField).join(',')];
  rows.forEach(function(r) { lines.push(r.map(csvField).join(',')); });
  return lines.join('\r\n') + '\r\n';
}

// Table descriptions from db_semantic_context.txt: the first paragraph under
// each "### <Table> (N rows)" heading.
function parseDescriptions(text) {
  var out = {};
  String(text || '').split(/\n(?=### )/).forEach(function(chunk) {
    var m = chunk.match(/^### (\S+)[^\n]*\n([^\n]+)/);
    // The context is written for the AI; drop the instructions aimed at it.
    if (m) out[m[1]] = m[2].split(/\s+(?=IMPORTANT:)/)[0].trim();
  });
  return out;
}

// Which known tables a query mentions (whole-word, case-insensitive). Views are
// created only for these, because creating a view reads its Parquet file.
function referencedTables(sql, names) {
  var text = String(sql || '');
  return (names || []).filter(function(n) {
    var esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^A-Za-z0-9_])' + esc + '($|[^A-Za-z0-9_])', 'i').test(text);
  });
}

// Most recent first, no duplicates, at most max entries.
function pushHistory(list, sql, max) {
  sql = String(sql || '').trim();
  if (!sql) return (list || []).slice();
  return [sql].concat((list || []).filter(function(q) { return q !== sql; })).slice(0, max || EXPLORER_CONFIG.historySize);
}

function formatBytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1e3) return n + ' B';
  if (n < 1e6) return (n / 1e3).toFixed(0) + ' KB';
  return (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + ' MB';
}

var EXAMPLE_QUERIES = [
  { label: 'MassDEP staff by year',
    sql: 'SELECT year, count(*) AS staff\nFROM MADEP_staff_Comptroller\nGROUP BY 1\nORDER BY 1' },
  { label: 'CSO discharge volume by year',
    sql: 'SELECT CAST(Year AS INTEGER) AS year,\n       round(sum(volumnOfEvent) / 1e6, 1) AS million_gallons,\n       count(*) AS events\nFROM MAEEADP_CSO\nGROUP BY 1\nORDER BY 1' },
  { label: 'Largest CSO discharger each year (window function)',
    sql: 'WITH by_operator AS (\n  SELECT CAST(Year AS INTEGER) AS yr, permiteeName,\n         round(sum(volumnOfEvent) / 1e6, 1) AS million_gallons\n  FROM MAEEADP_CSO\n  WHERE Year IS NOT NULL\n  GROUP BY 1, 2\n)\nSELECT yr AS year, permiteeName, million_gallons\nFROM by_operator\nQUALIFY row_number() OVER (PARTITION BY yr ORDER BY million_gallons DESC) = 1\nORDER BY yr' },
  { label: 'DEP enforcement actions vs. budget',
    sql: 'SELECT e.year, e.actions, round(b.DEPAdministration_inf) AS dep_budget_inflation_adj\nFROM (SELECT CAST(substr(EnforcementDate, 1, 4) AS INTEGER) AS year, count(*) AS actions\n      FROM MAEEADP_Enforcement\n      GROUP BY 1) e\nJOIN MassBudget_summary b ON b.Year = e.year\nORDER BY e.year' },
  { label: 'Most-lobbied bills in the current session',
    sql: 'SELECT bill_number, any_value(bill_title) AS title,\n       count(DISTINCT client_name) AS clients\nFROM MA_Lobbying_Bills\nWHERE general_court = (SELECT max(general_court) FROM MA_Lobbying_Bills)\n  AND bill_number IS NOT NULL\nGROUP BY bill_number\nORDER BY clients DESC\nLIMIT 20' },
];

// --- Table catalog: topic, plain-language name and data page for each table ---

var TOPICS = [
  'Sewage overflows (CSO)',
  'Water quality and stormwater',
  'Permits, inspections and enforcement',
  'Staffing and budgets',
  'Lobbying and legislation',
  'Demographics and environmental justice',
  'About the database',
];

// name: [topic index, label, data page under docs/data/ (without .md)]
var TABLE_CATALOG = {
  MAEEADP_CSO: [0, 'Sewage overflow reports, 2022 onward', 'EEADP_all'],
  NECIR_CSO_2011: [0, 'Sewage overflow outfalls, 2011 (NECIR)', 'NECIR_CSO'],
  CSO_303d_Mapping: [0, 'Overflow water bodies → impaired waters', 'EPA_303d_ImpairedWaters'],
  CSO_WatershedMapping: [0, 'Overflow water bodies → watersheds', 'EEADP_all'],
  MA_precipitation_daily: [0, 'Daily precipitation', 'MA_precipitation_daily'],
  EPA_303d_Impairments: [1, 'Impaired waters (303(d) list)', 'EPA_303d_ImpairedWaters'],
  MAEEADP_DrinkingWater: [1, 'Drinking water quality samples', 'EEADP_all'],
  MS4_AnnualReports: [1, 'Municipal stormwater (MS4) annual reports', 'MS4_annual_reports'],
  MS4_TMDL: [1, 'Municipal stormwater pollution limits (TMDLs)', 'MS4_annual_reports'],
  MAEEADP_Enforcement: [2, 'Enforcement actions (EEA Data Portal)', 'EEADP_all'],
  MAEEADP_Inspection: [2, 'Inspections', 'EEADP_all'],
  MAEEADP_Permit: [2, 'Permits', 'EEADP_all'],
  MAEEADP_Facility: [2, 'Regulated facilities', 'EEADP_all'],
  MADEP_enforcement: [2, 'MassDEP enforcement actions, to 2017', 'MADEP_enforcement_actions'],
  EPARegion1_permits: [2, 'EPA water discharge (NPDES) permits', 'EPARegion1_NPDES_permit_data'],
  MADEP_staff_Comptroller: [3, 'MassDEP payroll (Comptroller)', 'MADEP_staff'],
  MADEP_staff: [3, 'MassDEP payroll, to 2016', 'MADEP_staff'],
  MassBudget_summary: [3, 'Environmental agency budgets, summary', 'MassBudget_environmental'],
  MassBudget_infadjusted: [3, 'Budgets by line item, inflation-adjusted', 'MassBudget_environmental'],
  MassBudget_noinfadjusted: [3, 'Budgets by line item, nominal dollars', 'MassBudget_environmental'],
  ECOS_budgets: [3, 'State environmental budgets (ECOS)', 'ECOS_budget_history'],
  SSAWages: [3, 'National average wage index', 'SSA_wages'],
  MA_Lobbying_Bills: [4, 'Bills named in lobbying disclosures', 'MA_lobbying'],
  MA_Lobbying_Bills_Scored: [4, 'Lobbied bills, environmental relevance', 'MA_lobbying'],
  MA_Lobbying_ClientPurposes: [4, 'Lobbying clients and purposes', 'MA_lobbying'],
  MA_Lobbying_Employers: [4, 'Lobbying employers and compensation', 'MA_lobbying'],
  MA_Lobbying_Expenses: [4, 'Lobbying expenses', 'MA_lobbying'],
  MA_Lobbying_CampaignContributions: [4, 'Lobbyist campaign contributions', 'MA_lobbying'],
  MA_Lobbying_Lobbyists: [4, 'Registered lobbyists', 'MA_lobbying'],
  MA_Legislature_Bills: [4, 'Bills filed in the Legislature', 'MA_lobbying'],
  MA_Bill_Cluster_Labels: [4, 'Bill topic clusters', 'MA_lobbying'],
  Census_ACS: [5, 'Census ACS data by town', 'Census_ACS'],
  Census_statepop: [5, 'State populations', 'Census_statepop'],
  EPA_EJSCREEN_2023: [5, 'EPA EJSCREEN, 2023', 'EPA_EJSCREEN'],
  EPA_EJSCREEN_2017: [5, 'EPA EJSCREEN, 2017', 'EPA_EJSCREEN'],
  AMEND_metadata: [6, 'Database build information', null],
};

function tableInfo(name) {
  var c = TABLE_CATALOG[name];
  return c ? { topic: TOPICS[c[0]], label: c[1], doc: c[2] } : { topic: 'Other tables', label: name, doc: null };
}

// [{topic, tables: [name...]}] in TOPICS order; tables keep catalog order.
function groupTables(names) {
  var order = Object.keys(TABLE_CATALOG);
  var groups = {};
  names.slice().sort(function(a, b) {
    var ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) || a.localeCompare(b);
  }).forEach(function(n) {
    var t = tableInfo(n).topic;
    (groups[t] = groups[t] || []).push(n);
  });
  return TOPICS.concat(['Other tables']).filter(function(t) { return groups[t]; })
    .map(function(t) { return { topic: t, tables: groups[t] }; });
}

// --- Charts -------------------------------------------------------------------

function isYearName(name) { return /(^|_)(year|yr|fy)$|^year|year$/i.test(String(name || '')); }
function isTemporalType(type) { return /^(date|timestamp|time)/i.test(String(type || '')); }

// Choose a chart for a query result. opts: {kind, x} to override the guesses.
// Returns {kind, x, ys, y2, map} or {error}.
function inferChart(fields, rows, opts) {
  opts = opts || {};
  var names = fields.map(function(f) { return f.name; });
  var numeric = fields.filter(function(f) { return isNumericArrowType(f.type); }).map(function(f) { return f.name; });
  var map = findLatLon(names);
  if (opts.kind === 'map') {
    return map ? { kind: 'map', map: map, x: null, ys: [], y2: null } : { error: 'A map needs latitude and longitude columns.' };
  }
  var x = opts.x && names.indexOf(opts.x) >= 0 ? opts.x : null;
  if (!x) {
    var timeLike = fields.find(function(f) { return isTemporalType(f.type) || isYearName(f.name); });
    var text = fields.find(function(f) { return numeric.indexOf(f.name) < 0; });
    x = (timeLike || text || fields[0] || {}).name;
  }
  var ys = numeric.filter(function(n) { return n !== x && !isYearName(n) && !(map && (n === map.lat || n === map.lon)); }).slice(0, 6);
  if (!x || !ys.length) return { error: 'A chart needs at least one numeric column besides the x axis.' };
  var xField = fields[names.indexOf(x)];
  var xOrdered = isTemporalType(xField.type) || isYearName(x);
  var kind = opts.kind && opts.kind !== 'auto' ? opts.kind
    : xOrdered ? 'line' : isNumericArrowType(xField.type) ? 'scatter' : 'bar';
  // Two series on very different scales (e.g. counts vs. dollars) get two y axes.
  var y2 = null;
  if (ys.length === 2 && kind !== 'bar') {
    var maxAbs = function(col) {
      var i = names.indexOf(col), m = 0;
      rows.forEach(function(r) { var v = Math.abs(Number(r[i])); if (isFinite(v) && v > m) m = v; });
      return m;
    };
    var a = maxAbs(ys[0]), b = maxAbs(ys[1]);
    if (a > 0 && b > 0 && (a / b > 20 || b / a > 20)) y2 = ys[1];
  }
  return { kind: kind, x: x, ys: ys, y2: y2, map: map };
}

function plainValue(v) {
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString();
  return v;
}

// Plotly {data, layout} for a spec from inferChart.
function plotlyFigure(spec, fields, rows) {
  var names = fields.map(function(f) { return f.name; });
  var col = function(n) { var i = names.indexOf(n); return rows.map(function(r) { return plainValue(r[i]); }); };
  var layout = { margin: { l: 60, r: 30, t: 20, b: 60 }, legend: { orientation: 'h', y: -0.2 }, hovermode: 'closest' };
  if (spec.kind === 'map') {
    var others = names.filter(function(n) { return n !== spec.map.lat && n !== spec.map.lon; }).slice(0, 4);
    var text = rows.map(function(r) {
      return others.map(function(n) { var v = r[names.indexOf(n)]; return n + ': ' + (v === null ? '' : String(plainValue(v))); }).join('<br>');
    });
    var lat = col(spec.map.lat), lon = col(spec.map.lon);
    var mean = function(a) { var s = 0, k = 0; a.forEach(function(v) { if (isFinite(v) && v !== null) { s += v; k++; } }); return k ? s / k : 0; };
    return {
      data: [{ type: 'scattermap', mode: 'markers', lat: lat, lon: lon, text: text, hoverinfo: 'text',
               marker: { size: 7, color: '#2a6f4a', opacity: 0.7 } }],
      layout: Object.assign(layout, { margin: { l: 0, r: 0, t: 0, b: 0 },
        map: { style: 'carto-positron', center: { lat: mean(lat) || 42.3, lon: mean(lon) || -71.8 }, zoom: 7 } }),
    };
  }
  var x = col(spec.x);
  var data = spec.ys.map(function(y) {
    var t = { name: y, x: x, y: col(y) };
    if (spec.kind === 'bar') t.type = 'bar';
    else { t.type = 'scatter'; t.mode = spec.kind === 'scatter' ? 'markers' : 'lines+markers'; }
    if (y === spec.y2) t.yaxis = 'y2';
    return t;
  });
  layout.xaxis = { title: { text: spec.x }, automargin: true };
  layout.yaxis = { title: { text: spec.y2 ? spec.ys[0] : (spec.ys.length === 1 ? spec.ys[0] : '') }, automargin: true };
  if (spec.y2) layout.yaxis2 = { title: { text: spec.y2 }, overlaying: 'y', side: 'right', automargin: true };
  if (spec.kind === 'bar' && spec.ys.length > 1) layout.barmode = 'group';
  layout.showlegend = spec.ys.length > 1;
  return { data: data, layout: layout };
}

// --- Browser ------------------------------------------------------------------

function explorerApp(root) {
  var CFG = Object.assign({}, EXPLORER_CONFIG);
  // Test hooks, honoured only on a local server so a link can't swap the code we load.
  var qs = new URLSearchParams(location.search);
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    if (qs.get('duckdb')) CFG.duckdbBase = qs.get('duckdb');
    if (qs.get('manifest')) CFG.manifestUrl = qs.get('manifest');
    if (qs.get('plotly')) CFG.plotlyUrl = qs.get('plotly');
  }
  var useHttpfs = qs.get('httpfs') === '1';
  var HISTORY_KEY = 'amend-explorer-history';

  var $ = function(sel) { return root.querySelector(sel); };
  var el = function(tag, attrs, text) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function(k) {
      if (k === 'class') e.className = attrs[k]; else e.setAttribute(k, attrs[k]);
    });
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };

  var S = {
    conn: null, manifest: null, tables: {}, views: {}, loaded: {}, descriptions: {},
    state: { mode: 'home' }, lastBrowse: null, renderToken: 0, lastResult: null, readyText: '',
    summaryCol: null, panel: null,
  };

  function status(msg, isError) {
    var s = $('#ex-status');
    s.textContent = msg || '';
    s.className = 'ex-status' + (isError ? ' ex-error' : '');
  }

  function showError(where, err) {
    var box = $(where);
    box.textContent = String(err && err.message || err).replace(/^Error: /, '');
    box.hidden = false;
  }

  function loadScript(src) {
    return new Promise(function(resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve;
      s.onerror = function() { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  var plotlyPromise = null;
  function plotly() {
    if (window.Plotly) return Promise.resolve(window.Plotly);
    plotlyPromise = plotlyPromise || loadScript(CFG.plotlyUrl).then(function() { return window.Plotly; });
    return plotlyPromise;
  }

  // Create (once) the view for each table the query names. Parallel queries share
  // the pending promise, so none runs before its view exists.
  async function ensureViews(sql) {
    var names = referencedTables(sql, Object.keys(S.tables));
    var fresh = names.filter(function(n) { return !S.loaded[n]; });
    if (fresh.length) {
      status('Downloading ' + fresh.map(function(n) { return n + ' (' + formatBytes(S.tables[n].bytes) + ')'; }).join(', ') + '…');
    }
    try {
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        if (!S.views[n]) {
          S.views[n] = S.conn.query('CREATE OR REPLACE VIEW ' + quoteIdent(n) +
            ' AS SELECT * FROM read_parquet(' + sqlLiteral(S.manifest.base_url + S.tables[n].file) + ')')
            .catch(function(e) { delete S.views[n]; throw e; });
        }
        await S.views[n];
      }
    } finally {
      if (fresh.length) status(S.readyText);
    }
    return fresh;
  }

  async function query(sql) {
    var fresh = await ensureViews(sql);
    if (fresh.length) status('Reading ' + fresh.join(', ') + '…');
    try {
      var res = await S.conn.query(sql);
    } finally {
      if (fresh.length) status(S.readyText);
    }
    fresh.forEach(function(n) { S.loaded[n] = true; });
    var fields = res.schema.fields.map(function(f) { return { name: f.name, type: String(f.type) }; });
    var rows = res.toArray().map(function(r) {
      return fields.map(function(f) { return r[f.name]; });
    });
    return { fields: fields, rows: rows };
  }

  // --- Engine and data ---
  async function init() {
    status('Loading the query engine (about 8 MB, only on your first visit)…');
    var duckdb = await import(CFG.duckdbBase + 'duckdb-browser.mjs');
    var bundle = await duckdb.selectBundle({
      mvp: { mainModule: CFG.duckdbBase + 'duckdb-mvp.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-mvp.worker.js' },
      eh: { mainModule: CFG.duckdbBase + 'duckdb-eh.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-eh.worker.js' },
    });
    // Workers must be same-origin; a blob worker that imports the script is the documented workaround.
    var workerUrl = URL.createObjectURL(new Blob(['importScripts(' + JSON.stringify(bundle.mainWorker) + ');'],
      { type: 'text/javascript' }));
    var db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker, function(p) {
      if (!p || !p.bytesLoaded) return;
      var mb = (p.bytesLoaded / 1e6).toFixed(1) + ' MB';
      status('Loading the query engine… ' + (p.bytesTotal >= p.bytesLoaded
        ? Math.round(100 * p.bytesLoaded / p.bytesTotal) + '% (' + mb + ')' : mb));
    });
    URL.revokeObjectURL(workerUrl);
    S.conn = await db.connect();
    await S.conn.query('SET custom_extension_repository = ' + sqlLiteral(CFG.extensionRepo));
    if (useHttpfs) {
      try { await S.conn.query('INSTALL httpfs; LOAD httpfs'); console.info('Explorer: httpfs loaded'); }
      catch (e) { console.warn('Explorer: could not load httpfs', e); }
    }

    status('Loading the table list…');
    var ctxUrl = root.getAttribute('data-context-url');
    var results = await Promise.all([
      fetch(CFG.manifestUrl, { cache: 'no-cache' }).then(function(r) {
        if (!r.ok) throw new Error('Could not load the data manifest (HTTP ' + r.status + ')');
        return r.json();
      }),
      ctxUrl ? fetch(ctxUrl).then(function(r) { return r.ok ? r.text() : ''; }).catch(function() { return ''; })
             : Promise.resolve(''),
    ]);
    S.manifest = results[0];
    S.descriptions = parseDescriptions(results[1]);
    S.tables = S.manifest.tables;
    var names = Object.keys(S.tables);
    S.readyText = 'Ready: ' + names.length + ' tables, data updated ' + (S.manifest.generated || '').slice(0, 10) + '.';
    status(S.readyText);
    renderTableList();
    renderExamples();
    renderHistory();
    renderSchema();
    window.addEventListener('hashchange', function() { route(); });
    route();
  }

  // --- Routing ---
  function setState(next, replace) {
    var hash = encodeState(next);
    var url = location.pathname + location.search + (hash ? '#' + hash : '');
    if (replace) history.replaceState(null, '', url); else history.pushState(null, '', url);
    route();
  }

  function update(changes, replace) {
    setState(Object.assign({}, S.state, changes), replace);
  }

  function route() {
    var st = decodeState(location.hash);
    if (st.mode === 'browse' && !S.tables[st.table]) st = { mode: 'home' };
    var tableChanged = !S.state || S.state.table !== st.table;
    S.state = st;
    if (st.mode !== 'sql') S.lastBrowse = st;
    if (tableChanged) { S.summaryCol = null; S.panel = null; }
    closeMenu();
    root.querySelectorAll('.ex-table-link').forEach(function(a) {
      a.classList.toggle('active', st.mode === 'browse' && a.getAttribute('data-table') === st.table);
    });
    $('#ex-home').hidden = st.mode !== 'home';
    $('#ex-browse').hidden = st.mode !== 'browse';
    $('#ex-sql').hidden = st.mode !== 'sql';
    root.querySelectorAll('.ex-tab').forEach(function(t) {
      var on = t.getAttribute('data-mode') === (st.mode === 'sql' ? 'sql' : 'browse');
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (st.mode === 'browse') renderBrowse();
    if (st.mode === 'sql') renderSqlMode();
  }

  // --- Sidebar ---
  function renderTableList() {
    var list = $('#ex-table-list');
    list.textContent = '';
    groupTables(Object.keys(S.tables)).forEach(function(g) {
      var group = el('li', { class: 'ex-group' });
      group.appendChild(el('div', { class: 'ex-group-title' }, g.topic));
      var ul = el('ul');
      g.tables.forEach(function(name) {
        var t = S.tables[name], info = tableInfo(name);
        var li = el('li', { 'data-search': (name + ' ' + info.label + ' ' + g.topic).toLowerCase() });
        li.appendChild(el('a', { href: '#' + encodeState({ table: name }), class: 'ex-table-link', 'data-table': name }, info.label));
        li.appendChild(el('span', { class: 'ex-meta' }, name + ' · ' + t.rows.toLocaleString() + ' rows · ' + formatBytes(t.bytes)));
        if (S.descriptions[name]) li.title = S.descriptions[name];
        ul.appendChild(li);
      });
      group.appendChild(ul);
      list.appendChild(group);
    });
    $('#ex-table-filter').addEventListener('input', function(e) {
      var q = e.target.value.toLowerCase().trim();
      list.querySelectorAll('.ex-group').forEach(function(g) {
        var any = false;
        g.querySelectorAll('li[data-search]').forEach(function(li) {
          li.hidden = !!q && li.getAttribute('data-search').indexOf(q) < 0;
          any = any || !li.hidden;
        });
        g.hidden = !any;
      });
    });
  }

  // --- Browse mode ---
  function columnsOf(table) { return S.tables[table].columns; }

  async function renderBrowse() {
    var st = S.state, token = ++S.renderToken;
    var t = S.tables[st.table], cols = t.columns, info = tableInfo(st.table);
    $('#ex-browse-error').hidden = true;
    $('#ex-browse-title').textContent = info.label;
    $('#ex-browse-name').textContent = st.table;
    $('#ex-browse-desc').textContent = S.descriptions[st.table] || '';
    var links = $('#ex-browse-links');
    links.textContent = '';
    if (info.doc) links.appendChild(el('a', { href: info.doc + '.html' }, 'About this dataset'));
    var ask = el('a', { href: '../ai_analysis.html?q=' + encodeURIComponent('Using the ' + st.table + ' table, ') }, 'Ask AI about this table');
    links.appendChild(ask);
    links.appendChild(el('span', { class: 'ex-meta' }, t.rows.toLocaleString() + ' rows · ' + cols.length + ' columns · ' +
      formatBytes(t.bytes) + ' download'));
    renderFilterBar(cols);
    renderChips(cols);
    $('#ex-map-btn').hidden = !findLatLon(cols.map(function(c) { return c.name; }));
    var grid = $('#ex-grid');
    grid.classList.add('ex-loading');
    $('#ex-pager-info').textContent = 'Loading…';
    try {
      var pageQ = query(buildBrowseQuery(st, cols));
      var countQ = query(buildCountQuery(st, cols));
      var facetQ = st.facet && cols.some(function(c) { return c.name === st.facet; })
        ? query(buildFacetQuery(st, cols, st.facet)) : Promise.resolve(null);
      var res = await Promise.all([pageQ, countQ, facetQ]);
      if (token !== S.renderToken) return;
      var page = res[0], total = Number(res[1].rows[0][0]);
      renderGrid(grid, page, { browse: true, types: cols });
      renderPager(total, page.rows.length, page.fields.length);
      renderFacet(res[2]);
      renderPanel(token);
    } catch (e) {
      if (token !== S.renderToken) return;
      showError('#ex-browse-error', e);
      $('#ex-pager-info').textContent = '';
    } finally {
      if (token === S.renderToken) grid.classList.remove('ex-loading');
    }
  }

  function renderFilterBar(cols) {
    var sel = $('#ex-filter-col');
    var current = sel.value;
    sel.textContent = '';
    cols.forEach(function(c) { sel.appendChild(el('option', { value: c.name }, c.name)); });
    if (cols.some(function(c) { return c.name === current; })) sel.value = current;
    var facetSel = $('#ex-facet-col');
    facetSel.textContent = '';
    facetSel.appendChild(el('option', { value: '' }, 'Most common values of…'));
    cols.forEach(function(c) { facetSel.appendChild(el('option', { value: c.name }, c.name)); });
    facetSel.value = S.state.facet || '';
  }

  function chip(text, title, onRemove) {
    var c = el('span', { class: 'ex-chip' }, text);
    var x = el('button', { type: 'button', 'aria-label': title, title: title }, '×');
    x.addEventListener('click', onRemove);
    c.appendChild(x);
    return c;
  }

  function renderChips(cols) {
    var box = $('#ex-chips');
    box.textContent = '';
    (S.state.filters || []).forEach(function(f, i) {
      var label = FILTER_OPS.find(function(o) { return o.op === f.op; }).label;
      box.appendChild(chip(f.col + ' ' + label + (NO_VALUE_OPS[f.op] ? '' : ' ' + f.value), 'Remove filter', function() {
        var filters = S.state.filters.slice(); filters.splice(i, 1);
        update({ filters: filters, page: 0 });
      }));
    });
    var hidden = (S.state.hide || []).filter(function(h) { return cols.some(function(c) { return c.name === h; }); });
    if (hidden.length) {
      var h = chip(hidden.length + ' hidden column' + (hidden.length > 1 ? 's' : ''), 'Show all columns', function() {
        update({ hide: [] });
      });
      h.classList.add('ex-chip-hidden');
      h.title = 'Hidden: ' + hidden.join(', ');
      box.appendChild(h);
    }
    box.hidden = !box.childNodes.length;
  }

  function renderPager(total, shown, ncols) {
    var st = S.state, size = CFG.pageSize, start = st.page * size;
    $('#ex-pager-info').textContent = total === 0 ? 'No matching rows.' :
      'Rows ' + (start + 1).toLocaleString() + '–' + (start + shown).toLocaleString() +
      ' of ' + total.toLocaleString() + (ncols > 6 ? ' · ' + ncols + ' columns' : '');
    $('#ex-prev').disabled = st.page <= 0;
    $('#ex-next').disabled = start + shown >= total;
  }

  function renderFacet(res) {
    var box = $('#ex-facet');
    box.textContent = '';
    if (!res) { box.hidden = true; return; }
    box.hidden = false;
    var head = el('div', { class: 'ex-panel-head' });
    head.appendChild(el('span', { class: 'ex-facet-title' }, 'Most common values of ' + S.state.facet + ' (click one to filter)'));
    var chartBtn = el('button', { type: 'button', class: 'button ex-small' }, 'Chart');
    var close = el('button', { type: 'button', class: 'ex-close', 'aria-label': 'Close', title: 'Close' }, '×');
    close.addEventListener('click', function() { update({ facet: null }, true); });
    head.appendChild(chartBtn); head.appendChild(close);
    box.appendChild(head);
    var max = res.rows.reduce(function(m, r) { return Math.max(m, Number(r[1])); }, 0) || 1;
    var ul = el('ul', { class: 'ex-bars' });
    res.rows.forEach(function(r) {
      var shownValue = formatCell(r[0], res.fields[0].type);
      var li = el('li');
      var b = el('button', { type: 'button', class: 'ex-facet-value' }, shownValue === null ? '(empty)' : shownValue);
      b.addEventListener('click', function() {
        update({ filters: (S.state.filters || []).concat([facetFilter(S.state.facet, shownValue)]), page: 0 });
      });
      var bar = el('span', { class: 'ex-bar' });
      bar.style.width = (100 * Number(r[1]) / max).toFixed(1) + '%';
      li.appendChild(b);
      li.appendChild(el('span', { class: 'ex-bar-track' })).appendChild(bar);
      li.appendChild(el('span', { class: 'ex-meta ex-count' }, Number(r[1]).toLocaleString()));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    var chartDiv = el('div', { class: 'ex-chart', hidden: '' });
    box.appendChild(chartDiv);
    chartBtn.addEventListener('click', function() {
      chartDiv.hidden = !chartDiv.hidden;
      if (!chartDiv.hidden) {
        var rows = res.rows.map(function(r) { var v = formatCell(r[0], res.fields[0].type); return [v === null ? '(empty)' : v, r[1]]; });
        drawChart(chartDiv, { kind: 'bar', x: 'value', ys: ['n'], y2: null },
          [{ name: 'value', type: 'Utf8' }, { name: 'n', type: 'Int64' }], rows);
      }
    });
  }

  // The panel under the toolbar: a column summary or the map.
  function renderPanel(token) {
    var box = $('#ex-panel');
    if (!S.panel) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    if (S.panel === 'map') renderMap(box, token);
    else renderSummary(box, S.summaryCol, token);
  }

  function panelHead(box, title) {
    box.textContent = '';
    var head = el('div', { class: 'ex-panel-head' });
    head.appendChild(el('span', { class: 'ex-facet-title' }, title));
    var close = el('button', { type: 'button', class: 'ex-close', 'aria-label': 'Close', title: 'Close' }, '×');
    close.addEventListener('click', function() { S.panel = null; S.summaryCol = null; renderPanel(); });
    head.appendChild(close);
    box.appendChild(head);
  }

  async function renderSummary(box, col, token) {
    var st = S.state, cols = columnsOf(st.table);
    var type = columnType(cols, col), numeric = isNumericType(type);
    panelHead(box, 'Summary of ' + col + ' (' + type + ')' + ((st.filters || []).length ? ', filtered rows' : ''));
    var body = el('div', { class: 'ex-summary' }, 'Calculating…');
    box.appendChild(body);
    try {
      var s = await query(buildSummaryQuery(st, cols, col));
      if (token !== undefined && token !== S.renderToken) return;
      var r = s.rows[0], v = function(name) { return r[s.fields.findIndex(function(f) { return f.name === name; })]; };
      var total = Number(v('total')), nonNull = Number(v('non_null'));
      var stats = [
        ['Rows', total.toLocaleString()],
        ['Empty', (total - nonNull).toLocaleString() + (total ? ' (' + (100 * (total - nonNull) / total).toFixed(1) + '%)' : '')],
        ['Distinct values', '≈ ' + Number(v('distinct_values')).toLocaleString()],
      ];
      if (numeric) {
        ['min', 'median', 'mean', 'max'].forEach(function(k) {
          stats.push([k.charAt(0).toUpperCase() + k.slice(1), v(k) === null ? '–' : formatNumber(v(k), col)]);
        });
      }
      body.textContent = '';
      var dl = el('dl', { class: 'ex-stats' });
      stats.forEach(function(p) {
        var item = el('div');
        item.appendChild(el('dt', null, p[0])); item.appendChild(el('dd', null, p[1]));
        dl.appendChild(item);
      });
      body.appendChild(dl);
      if (numeric) {
        var plan = histogramPlan(type, v('min'), v('max'));
        if (plan) {
          var h = await query(buildHistogramQuery(st, cols, col, plan));
          if (token !== undefined && token !== S.renderToken) return;
          body.appendChild(histogram(h.rows, plan, col));
        }
      } else {
        var top = await query(buildFacetQuery(st, cols, col));
        if (token !== undefined && token !== S.renderToken) return;
        var p = el('p', { class: 'ex-meta' }, 'Most common: ' + top.rows.slice(0, 5).map(function(t) {
          var x = formatCell(t[0], top.fields[0].type);
          return (x === null ? '(empty)' : x) + ' (' + Number(t[1]).toLocaleString() + ')';
        }).join(', '));
        body.appendChild(p);
        var more = el('button', { type: 'button', class: 'button ex-small' }, 'Show the top ' + CFG.facetSize + ' values');
        more.addEventListener('click', function() { update({ facet: col }, true); });
        body.appendChild(more);
      }
    } catch (e) {
      body.textContent = '';
      body.appendChild(el('div', { class: 'ex-error-box' }, String(e && e.message || e)));
    }
  }

  function histogram(rows, plan, col) {
    var wrap = el('div', { class: 'ex-hist-wrap' });
    var hist = el('div', { class: 'ex-hist', role: 'img', 'aria-label': 'Histogram of ' + col });
    var counts = {}, max = 0;
    rows.forEach(function(r) { counts[String(Number(r[0]))] = Number(r[1]); max = Math.max(max, Number(r[1])); });
    var keys = [];
    if (plan.mode === 'value') for (var k = plan.min; k <= plan.max; k++) keys.push(k);
    else for (var b = 0; b < plan.bins; b++) keys.push(b);
    keys.forEach(function(k) {
      var n = counts[String(k)] || 0;
      var label = plan.mode === 'value' ? formatNumber(k, col)
        : formatNumber(plan.min + k * plan.width, col) + ' to ' + formatNumber(plan.min + (k + 1) * plan.width, col);
      var bar = el('span', { class: 'ex-hist-bar', title: label + ': ' + n.toLocaleString() + ' rows' });
      bar.style.height = (max ? Math.max(n ? 2 : 0, 100 * n / max) : 0).toFixed(1) + '%';
      hist.appendChild(bar);
    });
    wrap.appendChild(hist);
    var axis = el('div', { class: 'ex-hist-axis ex-meta' });
    axis.appendChild(el('span', null, formatNumber(plan.min, col)));
    axis.appendChild(el('span', null, formatNumber(plan.max, col)));
    wrap.appendChild(axis);
    return wrap;
  }

  async function renderMap(box, token) {
    var st = S.state, cols = columnsOf(st.table);
    var ll = findLatLon(cols.map(function(c) { return c.name; }));
    panelHead(box, 'Map of ' + ((st.filters || []).length ? 'the filtered rows' : 'all rows'));
    var note = el('p', { class: 'ex-meta' }, 'Loading…');
    var div = el('div', { class: 'ex-chart ex-map' });
    box.appendChild(note); box.appendChild(div);
    try {
      var res = await query(buildMapQuery(st, cols, ll, mapLabelColumns(cols)));
      if (token !== undefined && token !== S.renderToken) return;
      note.textContent = res.rows.length >= CFG.mapPoints
        ? 'Showing the first ' + CFG.mapPoints.toLocaleString() + ' rows with coordinates; add filters to narrow it down.'
        : res.rows.length.toLocaleString() + ' rows with coordinates.';
      await drawChart(div, { kind: 'map', map: ll }, res.fields, res.rows);
    } catch (e) {
      note.textContent = '';
      div.replaceWith(el('div', { class: 'ex-error-box' }, String(e && e.message || e)));
    }
  }

  async function drawChart(div, spec, fields, rows) {
    div.textContent = 'Loading the chart library…';
    try {
      var P = await plotly();
      div.textContent = '';
      var fig = plotlyFigure(spec, fields, rows);
      var config = { responsive: true, displaylogo: false };
      try {
        await P.newPlot(div, fig.data, fig.layout, config);
      } catch (e) {
        if (spec.kind !== 'map') throw e;
        // The background map tiles could not be loaded: plot the points on a plain background.
        P.purge(div);
        fig.layout.map.style = 'white-bg';
        await P.newPlot(div, fig.data, fig.layout, config);
        div.insertAdjacentElement('beforebegin', el('p', { class: 'ex-meta ex-map-note' }, 'The background map could not be loaded.'));
      }
    } catch (e) {
      div.textContent = 'Could not draw the chart: ' + (e && e.message || e);
    }
  }

  // --- Column menu (browse grid headers) ---
  var menu = null;
  function closeMenu() {
    if (menu) { menu.remove(); menu = null; }
  }

  function openMenu(button, col) {
    closeMenu();
    var st = S.state, sorted = st.sort && st.sort.col === col;
    menu = el('div', { class: 'ex-menu', role: 'menu' });
    var item = function(label, fn, disabled) {
      var b = el('button', { type: 'button', role: 'menuitem' }, label);
      if (disabled) b.disabled = true;
      b.addEventListener('click', function() { closeMenu(); fn(); });
      menu.appendChild(b);
    };
    item('Sort ascending', function() { update({ sort: { col: col, desc: false }, page: 0 }); }, sorted && !st.sort.desc);
    item('Sort descending', function() { update({ sort: { col: col, desc: true }, page: 0 }); }, sorted && st.sort.desc);
    if (sorted) item('Remove sort', function() { update({ sort: null, page: 0 }); });
    item('Most common values', function() { update({ facet: col }, true); });
    item('Summarize column', function() {
      S.panel = 'summary'; S.summaryCol = col; renderPanel();
      $('#ex-panel').scrollIntoView({ block: 'nearest' });
    });
    item('Filter…', function() {
      $('#ex-filter-col').value = col;
      $('#ex-filter-value').focus();
    });
    item('Hide column', function() { update({ hide: (st.hide || []).concat([col]) }); });
    document.body.appendChild(menu);
    var r = button.getBoundingClientRect();
    menu.style.top = (window.scrollY + r.bottom + 2) + 'px';
    menu.style.left = Math.max(4, Math.min(window.scrollX + r.left, window.scrollX + document.documentElement.clientWidth - menu.offsetWidth - 8)) + 'px';
    menu.querySelector('button:not([disabled])').focus();
    menu.addEventListener('keydown', function(e) {
      var items = Array.prototype.slice.call(menu.querySelectorAll('button:not([disabled])'));
      var i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') { closeMenu(); button.focus(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    });
  }

  document.addEventListener('mousedown', function(e) {
    if (menu && !menu.contains(e.target) && !e.target.closest('.ex-col-btn')) closeMenu();
  });

  // --- Grid (shared) ---
  function renderGrid(container, result, opts) {
    opts = opts || {};
    container.textContent = '';
    var table = el('table', { class: 'ex-table' });
    var thead = el('thead'), tr = el('tr');
    result.fields.forEach(function(f) {
      var type = columnType(opts.types, f.name) || f.type;
      var th = el('th', { title: f.name + ' (' + type + ')', scope: 'col' });
      if (isNumericArrowType(type)) th.className = 'ex-num';
      if (opts.browse) {
        var sort = S.state.sort, mark = '';
        if (sort && sort.col === f.name) mark = sort.desc ? ' ▼' : ' ▲';
        var b = el('button', { type: 'button', class: 'ex-col-btn', 'aria-haspopup': 'menu' }, f.name + mark);
        b.appendChild(el('span', { class: 'ex-caret', 'aria-hidden': 'true' }, '▾'));
        b.addEventListener('click', function() {
          if (menu && menu.getAttribute('data-col') === f.name) { closeMenu(); return; }
          openMenu(b, f.name);
          menu.setAttribute('data-col', f.name);
        });
        th.appendChild(b);
      } else {
        th.textContent = f.name;
      }
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = el('tbody');
    var limit = opts.maxRows || result.rows.length;
    result.rows.slice(0, limit).forEach(function(r) {
      var row = el('tr', { tabindex: '0', title: 'Click to see the whole row' });
      r.forEach(function(v, i) {
        var f = result.fields[i];
        var text = displayCell(v, f.type, f.name);
        var td = el('td', null, text === null ? '' : text);
        if (text === null) td.className = 'ex-null';
        else if (isNumericArrowType(f.type)) td.className = 'ex-num';
        row.appendChild(td);
      });
      var open = function() { showRow(result, r); };
      row.addEventListener('click', function() { if (!window.getSelection().toString()) open(); });
      row.addEventListener('keydown', function(e) { if (e.key === 'Enter') open(); });
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
    container.appendChild(table);
    updateScrollShadows(container);
  }

  function updateScrollShadows(grid) {
    var wrap = grid.parentElement;
    if (!wrap || !wrap.classList.contains('ex-grid-wrap')) return;
    wrap.classList.toggle('ex-more-left', grid.scrollLeft > 2);
    wrap.classList.toggle('ex-more-right', grid.scrollLeft + grid.clientWidth < grid.scrollWidth - 2);
  }

  function showRow(result, r) {
    var dlg = $('#ex-row-dialog'), dl = $('#ex-row-fields');
    dl.textContent = '';
    result.fields.forEach(function(f, i) {
      var raw = formatCell(r[i], f.type);
      dl.appendChild(el('dt', null, f.name));
      var dd = el('dd', null, raw === null ? '' : raw);
      if (raw === null) dd.className = 'ex-null';
      dl.appendChild(dd);
    });
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  }

  // --- SQL editor: a textarea, upgraded to CodeMirror when it has loaded ---
  var editor = {
    view: null,
    get: function() { return this.view ? this.view.state.doc.toString() : $('#ex-sql-input').value; },
    set: function(text) {
      $('#ex-sql-input').value = text;
      if (this.view) this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text } });
    },
    insert: function(text) {
      if (this.view) {
        this.view.dispatch(this.view.state.replaceSelection(text));
        this.view.focus();
        return;
      }
      var ta = $('#ex-sql-input'), a = ta.selectionStart, b = ta.selectionEnd;
      ta.value = ta.value.slice(0, a) + text + ta.value.slice(b);
      ta.selectionStart = ta.selectionEnd = a + text.length;
      ta.focus();
    },
  };
  root.explorerEditor = editor;  // for tests

  var editorPromise = null;
  function loadEditor() {
    var src = root.getAttribute('data-editor-url');
    if (!src || editorPromise) return editorPromise;
    editorPromise = loadScript(src).then(function() {
      var CM = window.AMENDCodeMirror, ta = $('#ex-sql-input');
      var schema = {};
      Object.keys(S.tables).forEach(function(n) { schema[n] = S.tables[n].columns.map(function(c) { return c.name; }); });
      var run = function() { $('#ex-sql-form').requestSubmit(); return true; };
      var view = new CM.EditorView({
        doc: ta.value,
        extensions: [
          CM.Prec.highest(CM.keymap.of([{ key: 'Mod-Enter', run: run }])),
          CM.basicSetup,
          CM.sql({ dialect: CM.PostgreSQL, schema: schema, upperCaseKeywords: true }),
          CM.EditorView.lineWrapping,
          CM.EditorView.updateListener.of(function(u) { if (u.docChanged) ta.value = u.state.doc.toString(); }),
          CM.EditorView.contentAttributes.of({ 'aria-label': 'SQL query' }),
        ],
      });
      ta.parentNode.insertBefore(view.dom, ta);
      ta.hidden = true;
      view.dom.classList.add('ex-editor');
      editor.view = view;
    }).catch(function(e) { console.warn('Explorer: SQL editor unavailable, using a plain text box', e); });
    return editorPromise;
  }

  // --- SQL mode ---
  function renderExamples() {
    var sel = $('#ex-examples');
    EXAMPLE_QUERIES.forEach(function(q, i) { sel.appendChild(el('option', { value: String(i) }, q.label)); });
    sel.addEventListener('change', function() {
      if (sel.value === '') return;
      editor.set(EXAMPLE_QUERIES[+sel.value].sql);
      sel.value = '';
    });
  }

  function readHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch (e) { return []; }
  }

  function renderHistory() {
    var sel = $('#ex-history'), list = readHistory();
    sel.textContent = '';
    sel.appendChild(el('option', { value: '' }, 'Recent queries…'));
    list.forEach(function(q, i) {
      sel.appendChild(el('option', { value: String(i), title: q }, q.replace(/\s+/g, ' ').slice(0, 70)));
    });
    sel.hidden = !list.length;
  }

  function rememberQuery(sql) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(pushHistory(readHistory(), sql, CFG.historySize))); }
    catch (e) { /* storage unavailable */ }
    renderHistory();
  }

  function renderSchema() {
    var box = $('#ex-schema-list');
    groupTables(Object.keys(S.tables)).forEach(function(g) {
      g.tables.forEach(function(name) {
        var d = el('details');
        var sum = el('summary');
        var insertName = el('button', { type: 'button', class: 'ex-insert', title: 'Insert ' + name }, name);
        insertName.addEventListener('click', function(e) { e.preventDefault(); editor.insert(name); });
        sum.appendChild(insertName);
        sum.appendChild(el('span', { class: 'ex-meta' }, ' ' + tableInfo(name).label));
        d.appendChild(sum);
        var ul = el('ul');
        S.tables[name].columns.forEach(function(c) {
          var li = el('li');
          var b = el('button', { type: 'button', class: 'ex-insert', title: 'Insert ' + c.name }, c.name);
          b.addEventListener('click', function() { editor.insert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.name) ? c.name : quoteIdent(c.name)); });
          li.appendChild(b);
          li.appendChild(el('span', { class: 'ex-meta' }, ' ' + c.type));
          ul.appendChild(li);
        });
        d.appendChild(ul);
        box.appendChild(d);
      });
    });
  }

  async function renderSqlMode() {
    loadEditor();
    if (S.state.sql !== undefined && editor.get() !== S.state.sql) editor.set(S.state.sql);
    if (S.state.sql) await runSql(S.state.sql);
  }

  async function runSql(sql) {
    var token = ++S.renderToken;
    var out = $('#ex-sql-result');
    $('#ex-sql-error').hidden = true;
    $('#ex-sql-info').textContent = 'Running…';
    out.classList.add('ex-loading');
    var t0 = performance.now();
    try {
      var res = await query(sql);
      if (token !== S.renderToken) return;
      S.lastResult = { result: res, name: 'query' };
      rememberQuery(sql);
      var ms = Math.round(performance.now() - t0);
      renderGrid(out, res, { maxRows: CFG.sqlDisplayRows });
      $('#ex-sql-info').textContent = res.rows.length.toLocaleString() + ' row' + (res.rows.length === 1 ? '' : 's') +
        ' in ' + (ms / 1000).toFixed(2) + ' s' +
        (res.rows.length > CFG.sqlDisplayRows ? ' (showing the first ' + CFG.sqlDisplayRows.toLocaleString() + '; the CSV has all of them)' : '');
      $('#ex-sql-csv').disabled = false;
      $('#ex-chart-btn').disabled = !res.rows.length;
      setupChartControls(res);
      if (!$('#ex-sql-chart-panel').hidden) drawSqlChart();
    } catch (e) {
      if (token !== S.renderToken) return;
      out.textContent = '';
      $('#ex-sql-info').textContent = '';
      $('#ex-sql-csv').disabled = true;
      $('#ex-chart-btn').disabled = true;
      $('#ex-sql-chart-panel').hidden = true;
      showError('#ex-sql-error', e);
    } finally {
      if (token === S.renderToken) out.classList.remove('ex-loading');
    }
  }

  function setupChartControls(res) {
    var kind = $('#ex-chart-kind'), x = $('#ex-chart-x');
    var hasMap = !!findLatLon(res.fields.map(function(f) { return f.name; }));
    kind.querySelector('option[value="map"]').hidden = !hasMap;
    if (kind.value === 'map' && !hasMap) kind.value = 'auto';
    var prevX = x.value;
    x.textContent = '';
    x.appendChild(el('option', { value: '' }, 'automatic'));
    res.fields.forEach(function(f) { x.appendChild(el('option', { value: f.name }, f.name)); });
    if (res.fields.some(function(f) { return f.name === prevX; })) x.value = prevX;
  }

  function drawSqlChart() {
    var res = S.lastResult && S.lastResult.result, div = $('#ex-sql-chart');
    if (!res) return;
    var spec = inferChart(res.fields, res.rows, { kind: $('#ex-chart-kind').value, x: $('#ex-chart-x').value || null });
    $('#ex-chart-x').disabled = spec.kind === 'map';
    if (spec.error) { div.textContent = spec.error; return; }
    drawChart(div, spec, res.fields, res.rows);
  }

  function download(filename, text) {
    var a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: filename });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function() { URL.revokeObjectURL(a.href); }, 1000);
  }

  function csvOf(res) {
    return toCSV(res.fields.map(function(f) { return f.name; }), res.rows.map(function(r) {
      return r.map(function(v, i) { return formatCell(v, res.fields[i].type); });
    }));
  }

  // --- Events ---
  function bind() {
    root.querySelectorAll('.ex-tab').forEach(function(tab) {
      tab.addEventListener('click', function() {
        if (tab.getAttribute('data-mode') === 'sql') {
          setState({ mode: 'sql', sql: editor.get() });
        } else if (S.state.mode === 'sql') {
          setState(S.lastBrowse || { mode: 'home' });
        }
      });
    });
    $('#ex-filter-op').textContent = '';
    FILTER_OPS.forEach(function(o) { $('#ex-filter-op').appendChild(el('option', { value: o.op }, o.label)); });
    $('#ex-filter-op').addEventListener('change', function(e) {
      $('#ex-filter-value').disabled = !!NO_VALUE_OPS[e.target.value];
    });
    $('#ex-filter-form').addEventListener('submit', function(e) {
      e.preventDefault();
      var f = { col: $('#ex-filter-col').value, op: $('#ex-filter-op').value, value: $('#ex-filter-value').value };
      if (!f.col || (!NO_VALUE_OPS[f.op] && f.value === '')) return;
      $('#ex-filter-value').value = '';
      update({ filters: (S.state.filters || []).concat([f]), page: 0 });
    });
    $('#ex-facet-col').addEventListener('change', function(e) {
      update({ facet: e.target.value || null }, true);
    });
    $('#ex-prev').addEventListener('click', function() { update({ page: Math.max(0, S.state.page - 1) }); });
    $('#ex-next').addEventListener('click', function() { update({ page: S.state.page + 1 }); });
    $('#ex-map-btn').addEventListener('click', function() {
      S.panel = S.panel === 'map' ? null : 'map';
      renderPanel();
    });
    $('#ex-browse-sql').addEventListener('click', function() {
      var sql = buildViewSql(S.state, columnsOf(S.state.table)) + '\nLIMIT 1000';
      editor.set(sql);
      setState({ mode: 'sql', sql: sql });
    });
    $('#ex-browse-csv').addEventListener('click', async function() {
      var b = this; b.disabled = true; var old = b.textContent; b.textContent = 'Preparing…';
      try {
        var res = await query(buildViewSql(S.state, columnsOf(S.state.table)));
        download(S.state.table + '.csv', csvOf(res));
      } catch (e) { showError('#ex-browse-error', e); }
      finally { b.disabled = false; b.textContent = old; }
    });
    $('#ex-sql-form').addEventListener('submit', function(e) {
      e.preventDefault();
      var sql = editor.get().trim();
      if (!sql) return;
      if (S.state.mode === 'sql' && S.state.sql === sql) runSql(sql);  // same query: re-run
      else setState({ mode: 'sql', sql: sql });
    });
    $('#ex-sql-input').addEventListener('keydown', function(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('#ex-sql-form').requestSubmit(); }
    });
    $('#ex-history').addEventListener('change', function(e) {
      var list = readHistory(), i = e.target.value;
      if (i !== '' && list[+i]) editor.set(list[+i]);
      e.target.value = '';
    });
    $('#ex-sql-csv').addEventListener('click', function() {
      if (S.lastResult) download('amend_query.csv', csvOf(S.lastResult.result));
    });
    $('#ex-chart-btn').addEventListener('click', function() {
      var panel = $('#ex-sql-chart-panel');
      panel.hidden = !panel.hidden;
      if (!panel.hidden) drawSqlChart();
    });
    $('#ex-chart-kind').addEventListener('change', drawSqlChart);
    $('#ex-chart-x').addEventListener('change', drawSqlChart);
    $('#ex-copy-link').addEventListener('click', function() {
      var b = this;
      navigator.clipboard.writeText(location.href).then(function() {
        b.textContent = 'Link copied'; setTimeout(function() { b.textContent = 'Copy link'; }, 1500);
      });
    });
    root.querySelectorAll('.ex-grid').forEach(function(g) {
      g.addEventListener('scroll', function() { updateScrollShadows(g); }, { passive: true });
    });
    window.addEventListener('resize', function() { root.querySelectorAll('.ex-grid').forEach(updateScrollShadows); });
    $('#ex-row-close').addEventListener('click', function() { $('#ex-row-dialog').close(); });
    $('#ex-row-dialog').addEventListener('click', function(e) { if (e.target === this) this.close(); });
  }

  bind();
  init().catch(function(e) {
    console.error(e);
    status('The Explorer could not start: ' + (e && e.message || e), true);
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', function() {
    var root = document.getElementById('explorer');
    if (root) explorerApp(root);
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    quoteIdent: quoteIdent, sqlLiteral: sqlLiteral, isNumericType: isNumericType,
    typedLiteral: typedLiteral, filterClause: filterClause, buildWhere: buildWhere,
    buildBrowseQuery: buildBrowseQuery, buildCountQuery: buildCountQuery,
    buildFacetQuery: buildFacetQuery, buildViewSql: buildViewSql, facetFilter: facetFilter,
    encodeState: encodeState, decodeState: decodeState, formatCell: formatCell,
    toCSV: toCSV, parseDescriptions: parseDescriptions, formatBytes: formatBytes,
    referencedTables: referencedTables, EXAMPLE_QUERIES: EXAMPLE_QUERIES, FILTER_OPS: FILTER_OPS,
    visibleColumns: visibleColumns, buildSummaryQuery: buildSummaryQuery, histogramPlan: histogramPlan,
    buildHistogramQuery: buildHistogramQuery, findLatLon: findLatLon, mapLabelColumns: mapLabelColumns,
    buildMapQuery: buildMapQuery, formatNumber: formatNumber, displayCell: displayCell,
    pushHistory: pushHistory, TABLE_CATALOG: TABLE_CATALOG, TOPICS: TOPICS, tableInfo: tableInfo,
    groupTables: groupTables, inferChart: inferChart, plotlyFigure: plotlyFigure,
  };
}
