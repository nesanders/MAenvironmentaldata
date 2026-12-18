// Unit tests for the pure helpers in explorer.js (the AMEND data Explorer).
// Run with: node --test docs/assets/explorer.test.js

const test = require('node:test');
const assert = require('node:assert');
const ex = require('./explorer.js');

const COLS = [
  { name: 'Year', type: 'int64' },
  { name: 'municipality', type: 'string' },
  { name: 'volumnOfEvent', type: 'double' },
  { name: 'Active', type: 'bool' },
  { name: 'odd "name"', type: 'string' },
];

test('quoteIdent and sqlLiteral escape quotes', () => {
  assert.strictEqual(ex.quoteIdent('odd "name"'), '"odd ""name"""');
  assert.strictEqual(ex.sqlLiteral("O'Brien"), "'O''Brien'");
  assert.strictEqual(ex.sqlLiteral(null), 'NULL');
  assert.strictEqual(ex.sqlLiteral(true), 'TRUE');
  assert.strictEqual(ex.sqlLiteral(12.5), '12.5');
});

test('filter values follow the column type', () => {
  assert.strictEqual(ex.filterClause({ col: 'Year', op: '>=', value: '2020' }, COLS), '"Year" >= 2020');
  assert.strictEqual(ex.filterClause({ col: 'Year', op: '=', value: 'abc' }, COLS), `"Year" = 'abc'`);
  assert.strictEqual(ex.filterClause({ col: 'municipality', op: '=', value: '2020' }, COLS), `"municipality" = '2020'`);
  assert.strictEqual(ex.filterClause({ col: 'Active', op: '=', value: 'true' }, COLS), '"Active" = TRUE');
  assert.strictEqual(ex.filterClause({ col: 'municipality', op: 'isnull', value: 'x' }, COLS), '"municipality" IS NULL');
});

test('contains is case-insensitive and treats % and _ literally', () => {
  assert.strictEqual(ex.filterClause({ col: 'municipality', op: 'contains', value: "50%_o'k" }, COLS),
    `CAST("municipality" AS VARCHAR) ILIKE '%50\\%\\_o''k%' ESCAPE '\\'`);
});

test('unknown operators are rejected', () => {
  assert.throws(() => ex.filterClause({ col: 'Year', op: '; DROP', value: '1' }, COLS));
});

test('browse, count and facet queries', () => {
  const view = {
    table: 'MAEEADP_CSO', page: 2, sort: { col: 'volumnOfEvent', desc: true },
    filters: [{ col: 'Year', op: '>=', value: '2020' }, { col: 'municipality', op: '=', value: 'BOSTON' }],
  };
  const where = ` WHERE "Year" >= 2020 AND "municipality" = 'BOSTON'`;
  assert.strictEqual(ex.buildBrowseQuery(view, COLS, 50),
    `SELECT * FROM "MAEEADP_CSO"${where} ORDER BY "volumnOfEvent" DESC NULLS LAST LIMIT 50 OFFSET 100`);
  assert.strictEqual(ex.buildCountQuery(view, COLS), `SELECT count(*) AS n FROM "MAEEADP_CSO"${where}`);
  assert.strictEqual(ex.buildFacetQuery(view, COLS, 'municipality', 10),
    `SELECT "municipality" AS value, count(*) AS n FROM "MAEEADP_CSO"${where} GROUP BY 1 ORDER BY 2 DESC, 1 NULLS LAST LIMIT 10`);
  assert.strictEqual(ex.buildBrowseQuery({ table: 'T' }, COLS, 10), 'SELECT * FROM "T" LIMIT 10 OFFSET 0');
  assert.strictEqual(ex.buildViewSql(view, COLS),
    `SELECT *\nFROM "MAEEADP_CSO"\nWHERE "Year" >= 2020\n  AND "municipality" = 'BOSTON'\nORDER BY "volumnOfEvent" DESC NULLS LAST`);
});

test('facet values become exact filters; empty values become IS NULL', () => {
  assert.deepStrictEqual(ex.facetFilter('Year', '2023'), { col: 'Year', op: '=', value: '2023' });
  assert.deepStrictEqual(ex.facetFilter('Year', null), { col: 'Year', op: 'isnull', value: '' });
});

test('URL state round-trips, including awkward values', () => {
  const st = {
    mode: 'browse', table: 'MA_Lobbying_Bills', page: 3, facet: 'year',
    sort: { col: 'amount', desc: true },
    filters: [{ col: 'bill_title', op: 'contains', value: 'a~b & c=d #e' }, { col: 'x', op: 'isnull', value: '' }],
    hide: ['notes'],
  };
  assert.deepStrictEqual(ex.decodeState('#' + ex.encodeState(st)), st);
  const q = { mode: 'sql', sql: "SELECT 'a#b' AS x\nFROM t -- 100%" };
  assert.deepStrictEqual(ex.decodeState('#' + ex.encodeState(q)), q);
  assert.deepStrictEqual(ex.decodeState(''), { mode: 'home' });
});

test('decodeState drops filters with unknown operators', () => {
  const st = ex.decodeState('#table=T&f=a~evil~1&f=b~%3D~2');
  assert.deepStrictEqual(st.filters, [{ col: 'b', op: '=', value: '2' }]);
});

test('formatCell', () => {
  assert.strictEqual(ex.formatCell(null), null);
  assert.strictEqual(ex.formatCell(9007199254740993n), '9007199254740993');
  assert.strictEqual(ex.formatCell(Date.UTC(2024, 0, 2), 'Date32<DAY>'), '2024-01-02');
  assert.strictEqual(ex.formatCell(Date.UTC(2024, 0, 2, 3, 4, 5), 'Timestamp<MICROSECOND>'), '2024-01-02T03:04:05Z');
  assert.strictEqual(ex.formatCell(1.5, 'Float64'), '1.5');
  assert.strictEqual(ex.formatCell({ a: 1n }), '{"a":"1"}');
});

test('toCSV quotes only when needed', () => {
  assert.strictEqual(ex.toCSV(['a', 'b'], [['x,y', 'say "hi"'], [null, 'line\nbreak'], ['plain', '1']]),
    'a,b\r\n"x,y","say ""hi"""\r\n,"line\nbreak"\r\nplain,1\r\n');
});

test('parseDescriptions reads the real semantic context', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const text = fs.readFileSync(path.join(__dirname, 'db_semantic_context.txt'), 'utf8');
  const d = ex.parseDescriptions(text);
  assert.ok(Object.keys(d).length >= 30, 'expected descriptions for most tables');
  assert.match(d.MAEEADP_CSO, /CSO|overflow/i);
  assert.doesNotMatch(d.MAEEADP_CSO, /IMPORTANT/);
});

test('example queries name real tables', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const text = fs.readFileSync(path.join(__dirname, 'db_semantic_context.txt'), 'utf8');
  const tables = Object.keys(ex.parseDescriptions(text));
  ex.EXAMPLE_QUERIES.forEach(q => {
    const used = [...q.sql.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1])
      .filter(n => n !== 'by_operator');
    assert.ok(used.length, q.label);
    used.forEach(n => assert.ok(tables.includes(n), `${q.label}: unknown table ${n}`));
  });
});

test('referencedTables matches whole names only', () => {
  const names = ['MA_Lobbying_Bills', 'MA_Lobbying_Bills_Scored', 'MAEEADP_CSO', 'SSAWages'];
  assert.deepStrictEqual(ex.referencedTables('SELECT * FROM MA_Lobbying_Bills_Scored', names), ['MA_Lobbying_Bills_Scored']);
  assert.deepStrictEqual(ex.referencedTables('select * from "maeeadp_cso" c join MA_Lobbying_Bills b on 1=1', names),
    ['MA_Lobbying_Bills', 'MAEEADP_CSO']);
  assert.deepStrictEqual(ex.referencedTables('SELECT 1', names), []);
});

test('formatBytes', () => {
  assert.strictEqual(ex.formatBytes(929093), '929 KB');
  assert.strictEqual(ex.formatBytes(10299216), '10 MB');
  assert.strictEqual(ex.formatBytes(3045039), '3.0 MB');
});

const fs = require('node:fs');
const path = require('node:path');
const contextTables = Object.keys(ex.parseDescriptions(
  fs.readFileSync(path.join(__dirname, 'db_semantic_context.txt'), 'utf8')));

test('hidden columns are left out of browse, view and CSV queries', () => {
  const view = { table: 'T', filters: [], sort: null, page: 0, hide: ['Active', 'odd "name"'] };
  assert.deepStrictEqual(ex.visibleColumns(view, COLS).map(c => c.name), ['Year', 'municipality', 'volumnOfEvent']);
  assert.strictEqual(ex.buildBrowseQuery(view, COLS, 10),
    'SELECT "Year", "municipality", "volumnOfEvent" FROM "T" LIMIT 10 OFFSET 0');
  assert.ok(ex.buildViewSql(view, COLS).startsWith('SELECT "Year", "municipality", "volumnOfEvent"\nFROM "T"'));
  // Hiding everything shows everything rather than an empty select.
  const all = { table: 'T', hide: COLS.map(c => c.name) };
  assert.strictEqual(ex.visibleColumns(all, COLS).length, COLS.length);
  const round = ex.decodeState('#' + ex.encodeState({ table: 'T', hide: ['a,b', 'c'] }));
  assert.deepStrictEqual(round.hide, ['a,b', 'c']);
  assert.deepStrictEqual(ex.decodeState('#table=T').hide, []);
});

test('column summary and histogram queries', () => {
  const view = { table: 'T', filters: [{ col: 'Year', op: '>=', value: '2020' }] };
  const num = ex.buildSummaryQuery(view, COLS, 'volumnOfEvent');
  assert.match(num, /approx_count_distinct\("volumnOfEvent"\).*median\("volumnOfEvent"\) AS median FROM "T" WHERE "Year" >= 2020$/);
  assert.doesNotMatch(ex.buildSummaryQuery(view, COLS, 'municipality'), /avg|median/);

  assert.deepStrictEqual(ex.histogramPlan('int64', 2015, 2024), { mode: 'value', min: 2015, max: 2024 });
  assert.strictEqual(ex.histogramPlan('double', 5, 5), null);
  const plan = ex.histogramPlan('double', 0, 100, 20);
  assert.deepStrictEqual(plan, { mode: 'width', min: 0, max: 100, bins: 20, width: 5 });
  assert.strictEqual(ex.buildHistogramQuery(view, COLS, 'volumnOfEvent', plan),
    'SELECT least(CAST(floor((CAST("volumnOfEvent" AS DOUBLE) - 0) / 5) AS INTEGER), 19) AS bin, count(*) AS n ' +
    'FROM "T" WHERE "Year" >= 2020 AND "volumnOfEvent" IS NOT NULL GROUP BY 1 ORDER BY 1');
  assert.match(ex.buildHistogramQuery(view, COLS, 'Year', ex.histogramPlan('int64', 2015, 2024)), /^SELECT "Year" AS bin/);
});

test('map helpers find coordinates and label columns', () => {
  assert.deepStrictEqual(ex.findLatLon(['a', 'Latitude', 'Longitude']), { lat: 'Latitude', lon: 'Longitude' });
  assert.deepStrictEqual(ex.findLatLon(['lat', 'lng']), { lat: 'lat', lon: 'lng' });
  assert.strictEqual(ex.findLatLon(['latitude', 'platform']), null);
  const cols = [{ name: 'id', type: 'string' }, { name: 'municipality', type: 'string' },
    { name: 'latitude', type: 'double' }, { name: 'longitude', type: 'double' }, { name: 'waterBody', type: 'string' }];
  assert.deepStrictEqual(ex.mapLabelColumns(cols), ['municipality', 'waterBody']);
  assert.strictEqual(ex.buildMapQuery({ table: 'T', filters: [] }, cols, ex.findLatLon(cols.map(c => c.name)), ['municipality'], 100),
    'SELECT "latitude", "longitude", "municipality" FROM "T" WHERE "latitude" IS NOT NULL AND "longitude" IS NOT NULL LIMIT 100');
});

test('numbers are formatted for reading, label-like numbers are not', () => {
  assert.strictEqual(ex.formatNumber(67615073, 'dep_budget'), '67,615,073');
  assert.strictEqual(ex.formatNumber(1234.56789, 'volume'), '1,234.57');
  assert.strictEqual(ex.formatNumber(3.14159265, 'ratio'), '3.1416');
  assert.strictEqual(ex.formatNumber(0.000123456, 'share'), '0.000123');
  assert.strictEqual(ex.formatNumber(2023, 'Year'), '2023');
  assert.strictEqual(ex.formatNumber(2023, 'report_year'), '2023');
  assert.strictEqual(ex.formatNumber(22000420, 'incidentNumber'), '22000420');
  assert.strictEqual(ex.formatNumber(42.36012345, 'latitude'), '42.360123');
  assert.strictEqual(ex.formatNumber(12345678901234567890n, 'n'), '12345678901234567890');
  assert.strictEqual(ex.formatNumber(1500n, 'n'), '1,500');
  assert.strictEqual(ex.displayCell(1500, 'Float64', 'gallons'), '1,500');
  assert.strictEqual(ex.displayCell('1500', 'Utf8', 'gallons'), '1500');
  assert.strictEqual(ex.displayCell(null, 'Float64', 'gallons'), null);
});

test('query history: newest first, no duplicates, capped', () => {
  assert.deepStrictEqual(ex.pushHistory(['b', 'a'], 'a', 5), ['a', 'b']);
  assert.deepStrictEqual(ex.pushHistory(['c', 'b', 'a'], 'd', 3), ['d', 'c', 'b']);
  assert.deepStrictEqual(ex.pushHistory(['a'], '   ', 3), ['a']);
});

test('every database table has a catalog entry with an existing data page', () => {
  const missing = contextTables.filter(t => !ex.TABLE_CATALOG[t]);
  assert.deepStrictEqual(missing, [], 'add these tables to TABLE_CATALOG in explorer.js');
  Object.keys(ex.TABLE_CATALOG).forEach(t => {
    const info = ex.tableInfo(t);
    assert.ok(ex.TOPICS.includes(info.topic), t);
    if (info.doc) assert.ok(fs.existsSync(path.join(__dirname, '..', 'data', info.doc + '.md')), t + ' → ' + info.doc);
  });
  const groups = ex.groupTables(['Zzz_new', 'MAEEADP_CSO', 'AMEND_metadata', 'NECIR_CSO_2011']);
  assert.deepStrictEqual(groups.map(g => g.topic), [ex.TOPICS[0], ex.TOPICS[6], 'Other tables']);
  assert.deepStrictEqual(groups[0].tables, ['MAEEADP_CSO', 'NECIR_CSO_2011']);
});

test('chart guesses: line over years, bar over categories, two axes for different scales', () => {
  const F = (name, type) => ({ name, type });
  const years = ex.inferChart([F('year', 'Int64'), F('actions', 'Int64'), F('budget', 'Float64')],
    [[2001n, 1484n, 67615073], [2002n, 1324n, 64031178]]);
  assert.deepStrictEqual(years, { kind: 'line', x: 'year', ys: ['actions', 'budget'], y2: 'budget', map: null });
  const cats = ex.inferChart([F('town', 'Utf8'), F('n', 'Int64')], [['A', 3n], ['B', 5n]]);
  assert.strictEqual(cats.kind, 'bar');
  assert.strictEqual(cats.x, 'town');
  const sc = ex.inferChart([F('a', 'Float64'), F('b', 'Float64')], [[1, 2]]);
  assert.deepStrictEqual([sc.kind, sc.x, sc.ys], ['scatter', 'a', ['b']]);
  assert.ok(ex.inferChart([F('town', 'Utf8')], [['A']]).error);
  assert.strictEqual(ex.inferChart([F('town', 'Utf8'), F('n', 'Int64')], [], { kind: 'map' }).error !== undefined, true);
  const forced = ex.inferChart([F('year', 'Int64'), F('n', 'Int64')], [[2001n, 3n]], { kind: 'bar' });
  assert.strictEqual(forced.kind, 'bar');

  const fig = ex.plotlyFigure(years, [F('year', 'Int64'), F('actions', 'Int64'), F('budget', 'Float64')],
    [[2001n, 1484n, 67615073]]);
  assert.strictEqual(fig.data.length, 2);
  assert.deepStrictEqual(fig.data[0].x, [2001]);  // BigInt converted for Plotly
  assert.strictEqual(fig.data[1].yaxis, 'y2');
  assert.strictEqual(fig.layout.yaxis2.side, 'right');

  const ll = ex.inferChart([F('latitude', 'Float64'), F('longitude', 'Float64'), F('town', 'Utf8')], [[42.1, -71.2, 'A']], { kind: 'map' });
  const mapFig = ex.plotlyFigure(ll, [F('latitude', 'Float64'), F('longitude', 'Float64'), F('town', 'Utf8')], [[42.1, -71.2, 'A']]);
  assert.strictEqual(mapFig.data[0].type, 'scattermap');
  assert.deepStrictEqual(mapFig.data[0].text, ['town: A']);
});
