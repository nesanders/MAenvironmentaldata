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

function buildWhere(filters, columns) {
  var parts = (filters || []).map(function(f) { return filterClause(f, columns); });
  return parts.length ? ' WHERE ' + parts.join(' AND ') : '';
}

function buildOrderBy(sort) {
  if (!sort || !sort.col) return '';
  return ' ORDER BY ' + quoteIdent(sort.col) + (sort.desc ? ' DESC' : ' ASC') + ' NULLS LAST';
}

// view = {table, filters, sort, page}
function buildBrowseQuery(view, columns, pageSize) {
  pageSize = pageSize || EXPLORER_CONFIG.pageSize;
  var page = Math.max(0, view.page || 0);
  return 'SELECT * FROM ' + quoteIdent(view.table) + buildWhere(view.filters, columns) +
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
  return 'SELECT *\nFROM ' + quoteIdent(view.table) +
    buildWhere(view.filters, columns).replace(' WHERE ', '\nWHERE ').replace(/ AND /g, '\n  AND ') +
    buildOrderBy(view.sort).replace(' ORDER BY ', '\nORDER BY ');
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
    page: isFinite(page) && page > 0 ? page : 0, facet: p.get('facet') || null,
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

// --- Browser ------------------------------------------------------------------

function explorerApp(root) {
  var CFG = Object.assign({}, EXPLORER_CONFIG);
  // Test hooks, honoured only on a local server so a link can't swap the code we load.
  var qs = new URLSearchParams(location.search);
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    if (qs.get('duckdb')) CFG.duckdbBase = qs.get('duckdb');
    if (qs.get('manifest')) CFG.manifestUrl = qs.get('manifest');
  }
  var useHttpfs = qs.get('httpfs') === '1';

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
    conn: null, manifest: null, tables: {}, views: {}, descriptions: {},
    state: { mode: 'home' }, lastBrowse: null, renderToken: 0, lastResult: null,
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

  // Create (once) the view for each table the query names. Parallel queries share
  // the pending promise, so none runs before its view exists.
  async function ensureViews(sql) {
    var names = referencedTables(sql, Object.keys(S.tables));
    for (var i = 0; i < names.length; i++) {
      var n = names[i];
      if (!S.views[n]) {
        S.views[n] = S.conn.query('CREATE OR REPLACE VIEW ' + quoteIdent(n) +
          ' AS SELECT * FROM read_parquet(' + sqlLiteral(S.manifest.base_url + S.tables[n].file) + ')')
          .catch(function(e) { delete S.views[n]; throw e; });
      }
      await S.views[n];
    }
  }

  async function query(sql) {
    await ensureViews(sql);
    var res = await S.conn.query(sql);
    var fields = res.schema.fields.map(function(f) { return { name: f.name, type: String(f.type) }; });
    var rows = res.toArray().map(function(r) {
      return fields.map(function(f) { return r[f.name]; });
    });
    return { fields: fields, rows: rows };
  }

  // --- Engine and data ---
  async function init() {
    status('Loading the DuckDB engine (about 8 MB, cached after your first visit)…');
    var duckdb = await import(CFG.duckdbBase + 'duckdb-browser.mjs');
    var bundle = await duckdb.selectBundle({
      mvp: { mainModule: CFG.duckdbBase + 'duckdb-mvp.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-mvp.worker.js' },
      eh: { mainModule: CFG.duckdbBase + 'duckdb-eh.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-eh.worker.js' },
    });
    // Workers must be same-origin; a blob worker that imports the script is the documented workaround.
    var workerUrl = URL.createObjectURL(new Blob(['importScripts(' + JSON.stringify(bundle.mainWorker) + ');'],
      { type: 'text/javascript' }));
    var db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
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
    var built = (S.manifest.generated || '').slice(0, 10);
    status('Ready: ' + names.length + ' tables, data build of ' + built + '.');
    renderTableList();
    renderExamples();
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

  function route() {
    var st = decodeState(location.hash);
    if (st.mode === 'browse' && !S.tables[st.table]) st = { mode: 'home' };
    S.state = st;
    if (st.mode !== 'sql') S.lastBrowse = st;
    root.querySelectorAll('.ex-table-link').forEach(function(a) {
      a.classList.toggle('active', st.mode === 'browse' && a.getAttribute('data-table') === st.table);
    });
    $('#ex-home').hidden = st.mode !== 'home';
    $('#ex-browse').hidden = st.mode !== 'browse';
    $('#ex-sql').hidden = st.mode !== 'sql';
    root.querySelectorAll('.ex-tab').forEach(function(t) {
      t.classList.toggle('active', t.getAttribute('data-mode') === (st.mode === 'sql' ? 'sql' : 'browse'));
    });
    if (st.mode === 'browse') renderBrowse();
    if (st.mode === 'sql') renderSqlMode();
  }

  // --- Sidebar ---
  function renderTableList() {
    var list = $('#ex-table-list');
    list.textContent = '';
    Object.keys(S.tables).sort().forEach(function(name) {
      var t = S.tables[name];
      var li = el('li');
      var a = el('a', { href: '#' + encodeState({ table: name }), class: 'ex-table-link', 'data-table': name }, name);
      li.appendChild(a);
      li.appendChild(el('span', { class: 'ex-meta' }, t.rows.toLocaleString() + ' rows · ' + formatBytes(t.bytes)));
      if (S.descriptions[name]) li.title = S.descriptions[name];
      list.appendChild(li);
    });
    $('#ex-table-filter').addEventListener('input', function(e) {
      var q = e.target.value.toLowerCase();
      list.querySelectorAll('li').forEach(function(li) {
        li.hidden = q && li.textContent.toLowerCase().indexOf(q) < 0;
      });
    });
  }

  // --- Browse mode ---
  function columnsOf(table) { return S.tables[table].columns; }

  async function renderBrowse() {
    var st = S.state, token = ++S.renderToken;
    var t = S.tables[st.table], cols = t.columns;
    $('#ex-browse-error').hidden = true;
    $('#ex-browse-title').textContent = st.table;
    $('#ex-browse-desc').textContent = S.descriptions[st.table] || '';
    $('#ex-browse-file').textContent = 'Parquet file: ' + formatBytes(t.bytes) +
      ' (downloaded the first time you query this table).';
    renderFilterBar(cols);
    renderChips(cols);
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
      renderGrid(grid, page, { sortable: true, types: cols });
      renderPager(total, page.rows.length);
      renderFacet(res[2]);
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
    facetSel.appendChild(el('option', { value: '' }, 'Show the most common values of…'));
    cols.forEach(function(c) { facetSel.appendChild(el('option', { value: c.name }, c.name)); });
    facetSel.value = S.state.facet || '';
  }

  function renderChips(cols) {
    var box = $('#ex-chips');
    box.textContent = '';
    (S.state.filters || []).forEach(function(f, i) {
      var label = FILTER_OPS.find(function(o) { return o.op === f.op; }).label;
      var chip = el('span', { class: 'ex-chip' }, f.col + ' ' + label + (NO_VALUE_OPS[f.op] ? '' : ' ' + f.value));
      var x = el('button', { type: 'button', 'aria-label': 'Remove filter', title: 'Remove filter' }, '×');
      x.addEventListener('click', function() {
        var filters = S.state.filters.slice(); filters.splice(i, 1);
        setState(Object.assign({}, S.state, { filters: filters, page: 0 }));
      });
      chip.appendChild(x);
      box.appendChild(chip);
    });
    box.hidden = !(S.state.filters || []).length;
  }

  function renderPager(total, shown) {
    var st = S.state, size = CFG.pageSize, start = st.page * size;
    $('#ex-pager-info').textContent = total === 0 ? 'No matching rows.' :
      'Rows ' + (start + 1).toLocaleString() + '–' + (start + shown).toLocaleString() +
      ' of ' + total.toLocaleString();
    $('#ex-prev').disabled = st.page <= 0;
    $('#ex-next').disabled = start + shown >= total;
  }

  function renderFacet(res) {
    var box = $('#ex-facet');
    box.textContent = '';
    if (!res) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(el('div', { class: 'ex-facet-title' }, 'Most common values of ' + S.state.facet + ' (click to filter):'));
    var ul = el('ul');
    res.rows.forEach(function(r) {
      var shownValue = formatCell(r[0], res.fields[0].type);
      var li = el('li');
      var b = el('button', { type: 'button', class: 'ex-facet-value' }, shownValue === null ? '(empty)' : shownValue);
      b.addEventListener('click', function() {
        var filters = (S.state.filters || []).concat([facetFilter(S.state.facet, shownValue)]);
        setState(Object.assign({}, S.state, { filters: filters, page: 0 }));
      });
      li.appendChild(b);
      li.appendChild(el('span', { class: 'ex-meta' }, ' ' + Number(r[1]).toLocaleString()));
      ul.appendChild(li);
    });
    box.appendChild(ul);
  }

  // --- Grid (shared) ---
  function renderGrid(container, result, opts) {
    opts = opts || {};
    container.textContent = '';
    var table = el('table', { class: 'ex-table' });
    var thead = el('thead'), tr = el('tr');
    result.fields.forEach(function(f) {
      var th = el('th', { title: f.name + ' (' + (columnType(opts.types, f.name) || f.type) + ')' });
      if (opts.sortable) {
        var sort = S.state.sort, mark = '';
        if (sort && sort.col === f.name) mark = sort.desc ? ' ▼' : ' ▲';
        var b = el('button', { type: 'button', class: 'ex-sort' }, f.name + mark);
        b.addEventListener('click', function() {
          var s = S.state.sort, next;
          if (!s || s.col !== f.name) next = { col: f.name, desc: false };
          else if (!s.desc) next = { col: f.name, desc: true };
          else next = null;
          setState(Object.assign({}, S.state, { sort: next, page: 0 }));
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
      var row = el('tr');
      r.forEach(function(v, i) {
        var text = formatCell(v, result.fields[i].type);
        var td = el('td', null, text === null ? '' : text);
        if (text === null) td.className = 'ex-null';
        else if (isNumericType(result.fields[i].type) || /^(Int|Float|Decimal)/.test(result.fields[i].type)) td.className = 'ex-num';
        row.appendChild(td);
      });
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
    container.appendChild(table);
  }

  // --- SQL mode ---
  function renderExamples() {
    var sel = $('#ex-examples');
    EXAMPLE_QUERIES.forEach(function(q, i) { sel.appendChild(el('option', { value: String(i) }, q.label)); });
    sel.addEventListener('change', function() {
      if (sel.value === '') return;
      $('#ex-sql-input').value = EXAMPLE_QUERIES[+sel.value].sql;
      sel.value = '';
    });
  }

  async function renderSqlMode() {
    var input = $('#ex-sql-input');
    if (S.state.sql !== undefined && input.value !== S.state.sql) input.value = S.state.sql;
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
      var ms = Math.round(performance.now() - t0);
      renderGrid(out, res, { maxRows: CFG.sqlDisplayRows });
      $('#ex-sql-info').textContent = res.rows.length.toLocaleString() + ' row' + (res.rows.length === 1 ? '' : 's') +
        ' in ' + (ms / 1000).toFixed(2) + ' s' +
        (res.rows.length > CFG.sqlDisplayRows ? ' (showing the first ' + CFG.sqlDisplayRows.toLocaleString() + '; the CSV has all of them)' : '');
      $('#ex-sql-csv').disabled = false;
    } catch (e) {
      if (token !== S.renderToken) return;
      out.textContent = '';
      $('#ex-sql-info').textContent = '';
      $('#ex-sql-csv').disabled = true;
      showError('#ex-sql-error', e);
    } finally {
      if (token === S.renderToken) out.classList.remove('ex-loading');
    }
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
          setState({ mode: 'sql', sql: $('#ex-sql-input').value });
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
      setState(Object.assign({}, S.state, { filters: (S.state.filters || []).concat([f]), page: 0 }));
    });
    $('#ex-facet-col').addEventListener('change', function(e) {
      setState(Object.assign({}, S.state, { facet: e.target.value || null }), true);
    });
    $('#ex-prev').addEventListener('click', function() {
      setState(Object.assign({}, S.state, { page: Math.max(0, S.state.page - 1) }));
    });
    $('#ex-next').addEventListener('click', function() {
      setState(Object.assign({}, S.state, { page: S.state.page + 1 }));
    });
    $('#ex-browse-sql').addEventListener('click', function() {
      var sql = buildViewSql(S.state, columnsOf(S.state.table)) + '\nLIMIT 1000';
      $('#ex-sql-input').value = sql;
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
      var sql = $('#ex-sql-input').value.trim();
      if (!sql) return;
      if (S.state.mode === 'sql' && S.state.sql === sql) runSql(sql);  // same query: re-run
      else setState({ mode: 'sql', sql: sql });
    });
    $('#ex-sql-input').addEventListener('keydown', function(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('#ex-sql-form').requestSubmit(); }
    });
    $('#ex-sql-csv').addEventListener('click', function() {
      if (S.lastResult) download('amend_query.csv', csvOf(S.lastResult.result));
    });
    $('#ex-copy-link').addEventListener('click', function() {
      var b = this;
      navigator.clipboard.writeText(location.href).then(function() {
        b.textContent = 'Link copied'; setTimeout(function() { b.textContent = 'Copy link'; }, 1500);
      });
    });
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
  };
}
