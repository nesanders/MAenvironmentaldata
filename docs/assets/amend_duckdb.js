// AMEND DuckDB engine, shared by the Data Explorer (data/sql_demo.html) and the
// Ask AI page (ai_analysis.html).
//
// DuckDB-WASM and its extensions are served from our bucket (published by
// get_data/publish_duckdb_wasm.sh). The data are the weekly Parquet build
// (parquet/manifest.json, written by get_data/export_parquet.py). Every table is
// a view over its Parquet file, created the first time a query names it, so a
// table is downloaded only when it is used.
//
// Browser: window.AMENDDuckDB.open(opts) → Promise<db>. Node: require() gives the
// pure helpers, which are tested in amend_duckdb.test.js.

var AMEND_DUCKDB_CONFIG = {
  duckdbBase: 'https://storage.googleapis.com/openamend-data/duckdb-wasm/1.32.0/',
  extensionRepo: 'https://storage.googleapis.com/openamend-data/duckdb-extensions',
  manifestUrl: 'https://storage.googleapis.com/openamend-data/parquet/manifest.json',
};

function amendQuoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function amendSqlString(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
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

// A DECIMAL from Arrow arrives as its unscaled integer (String(v) of 12.34 with
// scale 2 is "1234"). Returns a Number, or the exact decimal string when a
// Number would lose digits.
function decimalToPlain(digits, scale) {
  var s = String(digits), neg = s.charAt(0) === '-';
  if (neg) s = s.slice(1);
  scale = scale || 0;
  if (scale > 0) {
    while (s.length <= scale) s = '0' + s;
    s = s.slice(0, s.length - scale) + '.' + s.slice(s.length - scale);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  s = s.replace(/^0+(?=\d)/, '');
  var text = (neg && s !== '0' ? '-' : '') + s;
  var n = Number(text);
  return s.replace(/[.-]/g, '').replace(/^0+/, '').length <= 15 ? n : text;
}

function pad2(n) { return (n < 10 ? '0' : '') + n; }

// ms since the epoch -> "YYYY-MM-DD" (dates) or "YYYY-MM-DD HH:MM:SS" (timestamps, UTC).
function epochMsToText(ms, withTime) {
  var iso = new Date(ms).toISOString();
  if (!withTime) return iso.slice(0, 10);
  var t = iso.slice(0, 19).replace('T', ' ');
  return /\.000Z$/.test(iso) ? t : iso.slice(0, 23).replace('T', ' ');
}

// A plain JavaScript value (number, string, boolean or null) for one Arrow
// value. type is String(field.type), e.g. "Decimal[10e+2]", "Int64",
// "Date32<DAY>", "Timestamp<MICROSECOND>"; scale is field.type.scale.
function plainValue(v, type, scale) {
  if (v === null || v === undefined) return null;
  type = String(type || '');
  if (/^Decimal/.test(type)) return decimalToPlain(String(v), scale);
  if (typeof v === 'bigint') {
    if (/^Time/.test(type) && !/^Timestamp/.test(type)) {  // Time64: microseconds since midnight
      var sec = Number(v / 1000000n);
      return pad2(Math.floor(sec / 3600)) + ':' + pad2(Math.floor(sec / 60) % 60) + ':' + pad2(sec % 60);
    }
    var n = Number(v);
    return Number.isSafeInteger(n) ? n : v.toString();
  }
  if (typeof v === 'number') {
    if (/^Date/.test(type)) return epochMsToText(v, false);
    if (/^Timestamp/.test(type)) return epochMsToText(v, true);
    return v;
  }
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  if (typeof Uint8Array !== 'undefined' && v instanceof Uint8Array) {
    return Array.prototype.map.call(v, function(b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
  }
  return String(v);  // lists, structs, maps: Arrow prints them as JSON-like text
}

// An Arrow result table -> {fields: [{name, type}], rows: [[plain values]]}.
function arrowToRows(table) {
  var fields = table.schema.fields;
  var out = { fields: fields.map(function(f) { return { name: f.name, type: String(f.type) }; }), rows: [] };
  var cols = fields.map(function(f, i) { return table.getChildAt(i); });
  for (var r = 0; r < table.numRows; r++) {
    var row = new Array(fields.length);
    for (var c = 0; c < fields.length; c++) {
      row[c] = plainValue(cols[c].get(r), out.fields[c].type, fields[c].type.scale);
    }
    out.rows.push(row);
  }
  return out;
}

function amendFormatBytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1e3) return n + ' B';
  if (n < 1e6) return (n / 1e3).toFixed(0) + ' KB';
  return (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + ' MB';
}

// --- Browser ------------------------------------------------------------------

// opts:
//   onStatus(text)      progress while starting ("Loading the query engine… 40%")
//   onActivity(text)    a table download starting (text) or finished (null)
//   httpfs              load the httpfs extension (HTTP range reads; experimental)
// On localhost only, ?duckdb=<base> and ?manifest=<url> in the page URL override
// where the runtime and data come from (for testing).
async function openAmendDuckDB(opts) {
  opts = opts || {};
  var CFG = Object.assign({}, AMEND_DUCKDB_CONFIG);
  var qs = new URLSearchParams(location.search);
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    if (qs.get('duckdb')) CFG.duckdbBase = qs.get('duckdb');
    if (qs.get('manifest')) CFG.manifestUrl = qs.get('manifest');
  }
  var status = opts.onStatus || function() {};
  var activity = opts.onActivity || function() {};

  status('Loading the query engine (about 8 MB, only on your first visit)…');
  var manifestP = fetch(CFG.manifestUrl, { cache: 'no-cache' }).then(function(r) {
    if (!r.ok) throw new Error('Could not load the data manifest (HTTP ' + r.status + ')');
    return r.json();
  });
  manifestP.catch(function() {});  // reported below
  var duckdb = await import(CFG.duckdbBase + 'duckdb-browser.mjs');
  var bundle = await duckdb.selectBundle({
    mvp: { mainModule: CFG.duckdbBase + 'duckdb-mvp.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-mvp.worker.js' },
    eh: { mainModule: CFG.duckdbBase + 'duckdb-eh.wasm', mainWorker: CFG.duckdbBase + 'duckdb-browser-eh.worker.js' },
  });
  // Workers must be same-origin; a blob worker that imports the script is the documented workaround.
  var workerUrl = URL.createObjectURL(new Blob(['importScripts(' + JSON.stringify(bundle.mainWorker) + ');'],
    { type: 'text/javascript' }));
  var engine = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
  await engine.instantiate(bundle.mainModule, bundle.pthreadWorker, function(p) {
    if (!p || !p.bytesLoaded) return;
    var mb = (p.bytesLoaded / 1e6).toFixed(1) + ' MB';
    status('Loading the query engine… ' + (p.bytesTotal >= p.bytesLoaded
      ? Math.round(100 * p.bytesLoaded / p.bytesTotal) + '% (' + mb + ')' : mb));
  });
  URL.revokeObjectURL(workerUrl);
  var conn = await engine.connect();
  await conn.query('SET custom_extension_repository = ' + amendSqlString(CFG.extensionRepo));
  if (opts.httpfs) {
    try { await conn.query('INSTALL httpfs; LOAD httpfs'); console.info('AMEND DuckDB: httpfs loaded'); }
    catch (e) { console.warn('AMEND DuckDB: could not load httpfs', e); }
  }
  status('Loading the table list…');
  var manifest = await manifestP;
  var tables = manifest.tables, names = Object.keys(tables);
  var views = {}, loaded = {};

  // Create (once) the view for each table the query names. Parallel queries share
  // the pending promise, so none runs before its view exists.
  async function ensureViews(sql) {
    var used = referencedTables(sql, names);
    var fresh = used.filter(function(n) { return !loaded[n]; });
    if (fresh.length) {
      activity('Downloading ' + fresh.map(function(n) {
        return n + ' (' + amendFormatBytes(tables[n].bytes) + ')';
      }).join(', ') + '…');
    }
    try {
      for (var i = 0; i < used.length; i++) {
        var n = used[i];
        if (!views[n]) {
          views[n] = conn.query('CREATE OR REPLACE VIEW ' + amendQuoteIdent(n) +
            ' AS SELECT * FROM read_parquet(' + amendSqlString(manifest.base_url + tables[n].file) + ')')
            .catch(function(e) { delete views[n]; throw e; });
        }
        await views[n];
      }
    } catch (e) {
      if (fresh.length) activity(null);
      throw e;
    }
    return fresh;
  }

  // Run one query; resolves to {fields, rows} with plain JavaScript values.
  async function query(sql) {
    var fresh = await ensureViews(sql);
    try {
      var res = await conn.query(sql);
    } finally {
      if (fresh.length) activity(null);
    }
    fresh.forEach(function(n) { loaded[n] = true; });
    return arrowToRows(res);
  }

  return { manifest: manifest, tables: tables, names: names, query: query, connection: conn, config: CFG };
}

if (typeof window !== 'undefined') {
  window.AMENDDuckDB = {
    open: openAmendDuckDB, referencedTables: referencedTables, plainValue: plainValue,
    formatBytes: amendFormatBytes, config: AMEND_DUCKDB_CONFIG,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    referencedTables: referencedTables, decimalToPlain: decimalToPlain, plainValue: plainValue,
    arrowToRows: arrowToRows, epochMsToText: epochMsToText, formatBytes: amendFormatBytes,
    AMEND_DUCKDB_CONFIG: AMEND_DUCKDB_CONFIG,
  };
}
