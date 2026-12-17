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
