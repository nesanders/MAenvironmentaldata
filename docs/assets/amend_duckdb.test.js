// Unit tests for the pure helpers in amend_duckdb.js (shared DuckDB engine).
// Run with: node --test docs/assets/amend_duckdb.test.js

const test = require('node:test');
const assert = require('node:assert');
const db = require('./amend_duckdb.js');

test('referencedTables matches whole names, case-insensitively', () => {
  const names = ['MAEEADP_CSO', 'MA_Lobbying_Bills', 'MA_Lobbying_Bills_Scored'];
  assert.deepStrictEqual(db.referencedTables('select * from ma_lobbying_bills_scored', names), ['MA_Lobbying_Bills_Scored']);
  assert.deepStrictEqual(db.referencedTables('FROM "MAEEADP_CSO" JOIN MA_Lobbying_Bills b', names), ['MAEEADP_CSO', 'MA_Lobbying_Bills']);
  assert.deepStrictEqual(db.referencedTables('', names), []);
});

test('decimals get their scale back', () => {
  // What DuckDB-WASM hands over: the unscaled integer as text.
  assert.strictEqual(db.decimalToPlain('23', 1), 2.3);            // round(2.345, 1)
  assert.strictEqual(db.decimalToPlain('-123425', 2), -1234.25);  // CAST(-1234.25 AS DECIMAL(10,2))
  assert.strictEqual(db.decimalToPlain('5', 3), 0.005);
  assert.strictEqual(db.decimalToPlain('-5', 3), -0.005);
  assert.strictEqual(db.decimalToPlain('1200', 2), 12);
  assert.strictEqual(db.decimalToPlain('0', 2), 0);
  assert.strictEqual(db.decimalToPlain('3', 0), 3);                // sum(BIGINT) is DECIMAL(38,0)
  // Too many digits for a Number: keep the exact text.
  assert.strictEqual(db.decimalToPlain('123456789012345675', 1), '12345678901234567.5');
  assert.strictEqual(db.decimalToPlain('170141183460469231731687303715884105727', 0), '170141183460469231731687303715884105727');
});

test('plainValue converts Arrow values to plain JavaScript', () => {
  const dec = { toString: () => '-123425' };  // stands in for Arrow's decimal object
  assert.strictEqual(db.plainValue(dec, 'Decimal[10e+2]', 2), -1234.25);
  assert.strictEqual(db.plainValue(42n, 'Int64'), 42);
  assert.strictEqual(db.plainValue(2n ** 60n, 'Int64'), '1152921504606846976');
  assert.strictEqual(db.plainValue(1704153600000, 'Date32<DAY>'), '2024-01-02');
  assert.strictEqual(db.plainValue(1704164645000, 'Timestamp<MICROSECOND>'), '2024-01-02 03:04:05');
  assert.strictEqual(db.plainValue(1704164645250, 'Timestamp<MICROSECOND>'), '2024-01-02 03:04:05.250');
  assert.strictEqual(db.plainValue(3723000000n, 'Time64<MICROSECOND>'), '01:02:03');
  assert.strictEqual(db.plainValue(1.5, 'Float64'), 1.5);
  assert.strictEqual(db.plainValue('x', 'Utf8'), 'x');
  assert.strictEqual(db.plainValue(true, 'Bool'), true);
  assert.strictEqual(db.plainValue(null, 'Int64'), null);
  assert.strictEqual(db.plainValue(new Uint8Array([170, 1]), 'Binary'), 'aa01');
  assert.strictEqual(db.plainValue({ toString: () => '[1,2]' }, 'List<Int32>'), '[1,2]');
});

test('arrowToRows reads columns by position', () => {
  const col = (vals) => ({ get: (i) => vals[i] });
  const table = {
    numRows: 2,
    schema: { fields: [{ name: 'n', type: { toString: () => 'Int64' } },
                       { name: 'd', type: { toString: () => 'Decimal[5e+1]', scale: 1 } }] },
    getChildAt: (i) => [col([1n, 2n]), col([{ toString: () => '15' }, null])][i],
  };
  assert.deepStrictEqual(db.arrowToRows(table), {
    fields: [{ name: 'n', type: 'Int64' }, { name: 'd', type: 'Decimal[5e+1]' }],
    rows: [[1, 1.5], [2, null]],
  });
});
