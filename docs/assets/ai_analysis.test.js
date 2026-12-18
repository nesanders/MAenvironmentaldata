// Unit tests for the pure, DOM-free helpers in ai_analysis.js.
// Run with: node --test docs/assets/   (Node >= 18, no dependencies)
//
// These lock in the fixes for:
//   - LLM SQL that used unsupported window functions (prompt rule)
//   - JSON responses with prose/commentary after the object (parseJSON)
//   - the reserved-word `index` quoting (normalizeGeneratedSql)

const test = require('node:test');
const assert = require('node:assert');
const ai = require('./ai_analysis.js');

test('parseJSON: plain object', () => {
  assert.deepStrictEqual(ai.parseJSON('{"sql": null, "reasoning": "ok"}'),
    { sql: null, reasoning: 'ok' });
});

test('parseJSON: strips ```json code fences', () => {
  assert.deepStrictEqual(ai.parseJSON('```json\n{"sql":"SELECT 1"}\n```'),
    { sql: 'SELECT 1' });
});

test('parseJSON: tolerates trailing prose after the JSON object', () => {
  // The exact failure the user hit: "Unexpected non-whitespace character
  // after JSON at position 563".
  const r = ai.parseJSON('{"sql":"SELECT 1","reasoning":"x"}\n\nHere is why: trailing prose.');
  assert.strictEqual(r.sql, 'SELECT 1');
});

test('parseJSON: leading prose + braces inside string literals', () => {
  const r = ai.parseJSON('Sure!\n{"sql":null,"answer":"because {nested} braces"}\n\nHope that helps.');
  assert.strictEqual(r.answer, 'because {nested} braces');
});

test('parseJSON: still throws when there is no JSON at all', () => {
  assert.throws(() => ai.parseJSON('not json, no braces here'));
});

test('extractFirstJSONObject: returns null when no object present', () => {
  assert.strictEqual(ai.extractFirstJSONObject('nothing to see'), null);
});

test('extractFirstJSONObject: ignores braces inside strings', () => {
  assert.strictEqual(
    ai.extractFirstJSONObject('{"a":"}{"}trailing'),
    '{"a":"}{"}'
  );
});

test('normalizeGeneratedSql: quotes a bare `index` keyword', () => {
  assert.match(ai.normalizeGeneratedSql('SELECT index FROM t'), /"index"/);
});

test('normalizeGeneratedSql: leaves an already-quoted string literal alone', () => {
  const out = ai.normalizeGeneratedSql('SELECT a FROM t WHERE b = "index"');
  assert.strictEqual((out.match(/"index"/g) || []).length, 1);
});

test('buildStage1SystemPrompt: targets DuckDB and suggests QUALIFY for top-N per group', () => {
  const p = ai.buildStage1SystemPrompt('CREATE TABLE t (a INTEGER);');
  assert.match(p, /DuckDB/);
  assert.doesNotMatch(p, /does not support window functions/i);
  assert.match(p, /QUALIFY row_number\(\) OVER \(PARTITION BY/);
  assert.match(p, /ILIKE/);
});

test('schemaFromManifest: CREATE TABLE text with DuckDB types', () => {
  const s = ai.schemaFromManifest({
    B: { columns: [{ name: 'x', type: 'int64' }, { name: 'we"ird', type: 'string' }] },
    A: { columns: [{ name: 'v', type: 'double' }, { name: 'f', type: 'bool' }, { name: 'o', type: 'other' }] },
  });
  assert.strictEqual(s,
    'CREATE TABLE "A" (\n  "v" DOUBLE,\n  "f" BOOLEAN,\n  "o" other\n);\n\n' +
    'CREATE TABLE "B" (\n  "x" BIGINT,\n  "we""ird" VARCHAR\n);');
});

// ─── Table selection (prompt-size reduction) ─────────────────────────────────
const fs = require('node:fs');
const path = require('node:path');
const CONTEXT = fs.readFileSync(path.join(__dirname, 'db_semantic_context.txt'), 'utf8');

test('parseSemanticContext: splits the real context into preamble + one section per table', () => {
  const p = ai.parseSemanticContext(CONTEXT);
  assert.ok(p.preamble.includes('## Global Data Notes'));
  assert.ok(!p.preamble.includes('CREATE TABLE'));
  assert.ok(p.catalog.length >= 30, 'expected ~35 tables, got ' + p.catalog.length);
  assert.strictEqual(p.catalog.length, Object.keys(p.sections).length);
  const cso = p.sections.MAEEADP_CSO;
  assert.ok(cso.startsWith('### MAEEADP_CSO'));
  assert.ok(cso.includes('volumnOfEvent'));
  assert.ok(!cso.includes('### MAEEADP_DrinkingWater'), 'section must stop at the next table');
  assert.ok(!/---\s*$/.test(cso), 'trailing divider stripped');
  assert.match(p.catalog.find(t => t.name === 'MAEEADP_CSO').rows, /^[\d,]+$/);
});

test('parseSemanticContext: text without table sections becomes all preamble', () => {
  const p = ai.parseSemanticContext('just notes');
  assert.strictEqual(p.preamble, 'just notes');
  assert.deepStrictEqual(p.catalog, []);
});

test('catalog is small: under 10% of the full context', () => {
  const p = ai.parseSemanticContext(CONTEXT);
  const cat = ai.formatCatalog(p.catalog);
  assert.ok(cat.length < CONTEXT.length * 0.1, 'catalog ' + cat.length + ' chars');
  assert.ok(!ai.formatCatalog(p.catalog, ['MAEEADP_CSO']).includes('MAEEADP_CSO ('));
});

test('validateTableSelection: case-insensitive, dedupes, drops unknowns, caps length', () => {
  const p = ai.parseSemanticContext(CONTEXT);
  assert.deepStrictEqual(
    ai.validateTableSelection(['maeeadp_cso', 'MAEEADP_CSO', 'NoSuchTable', '"CSO_WatershedMapping"'], p),
    ['MAEEADP_CSO', 'CSO_WatershedMapping']);
  assert.deepStrictEqual(ai.validateTableSelection('MAEEADP_CSO', p), []);
  const all = p.catalog.map(t => t.name);
  assert.ok(ai.validateTableSelection(all, p).length <= 6);
});

test('missingTableFromError: extracts the table from a DuckDB or SQLite error', () => {
  assert.strictEqual(ai.missingTableFromError(
    'Catalog Error: Table with name MADEP_Staff does not exist!\nDid you mean "MADEP_staff"?'), 'MADEP_Staff');
  assert.strictEqual(ai.missingTableFromError('Catalog Error: Table with name "Foo" does not exist!'), 'Foo');
  assert.strictEqual(ai.missingTableFromError('no such table: MADEP_Staff_Comptroller'), 'MADEP_Staff_Comptroller');
  assert.strictEqual(ai.missingTableFromError('no such table: main.Foo'), 'Foo');
  assert.strictEqual(ai.missingTableFromError('no such column: x'), null);
});

test('buildStage1SystemPrompt with selected tables is far smaller than the full context', () => {
  ai._state.semanticContext = CONTEXT;
  ai._state.parsedContext = null;
  try {
    const full = ai.buildStage1SystemPrompt('', undefined);
    const small = ai.buildStage1SystemPrompt('', ['MAEEADP_CSO', 'MA_precipitation_daily']);
    assert.ok(full.includes('### EPA_EJSCREEN_2023'));
    assert.ok(small.includes('### MAEEADP_CSO'));
    assert.ok(small.includes('### MA_precipitation_daily'));
    assert.ok(!small.includes('### EPA_EJSCREEN_2023'), 'unselected schemas omitted');
    assert.ok(small.includes('- EPA_EJSCREEN_2023'), 'unselected tables still listed in the catalog');
    assert.ok(small.includes('need_tables'));
    assert.ok(small.includes('QUALIFY row_number()'), 'SQL rules still present');
    assert.ok(small.length < full.length * 0.3, `small ${small.length} vs full ${full.length}`);
    // Meta questions: no tables selected → preamble + catalog only.
    const meta = ai.buildStage1SystemPrompt('', []);
    assert.ok(!meta.includes('CREATE TABLE'));
    assert.ok(meta.includes('- MAEEADP_CSO'));
  } finally {
    ai._state.semanticContext = null;
    ai._state.parsedContext = null;
  }
});

// ─── Settings: retired model migration ───────────────────────────────────────
function withStorage(init, fn) {
  const store = Object.assign({}, init);
  global.localStorage = {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
  };
  try { return fn(store); } finally { delete global.localStorage; }
}

test('loadSettings: a saved retired Groq model falls back to the current default', () => {
  withStorage({ ai_provider: 'groq', ai_model: 'llama-3.3-70b-versatile', ai_model_custom: 'llama-3.3-70b-versatile' }, store => {
    const s = ai.loadSettings();
    assert.strictEqual(s.model, 'openai/gpt-oss-120b');
    assert.ok(!('ai_model' in store) && !('ai_model_custom' in store), 'retired IDs cleared');
  });
});

test('loadSettings: keeps a valid saved model; default follows the provider', () => {
  withStorage({ ai_provider: 'groq', ai_model: 'openai/gpt-oss-20b' }, () => {
    assert.strictEqual(ai.loadSettings().model, 'openai/gpt-oss-20b');
  });
  withStorage({ ai_provider: 'openai' }, () => {
    assert.strictEqual(ai.loadSettings().model, 'gpt-4o-mini');
  });
});

test('explorerLink opens the query in the Data Explorer', () => {
  const ai = require('./ai_analysis.js');
  const link = ai.explorerLink("SELECT * FROM t WHERE a = 'x & y'");
  assert.ok(link.startsWith('data/sql_demo.html#sql='));
  assert.strictEqual(new URLSearchParams(link.split('#')[1]).get('sql'), "SELECT * FROM t WHERE a = 'x & y'");
  assert.ok(!/["<>]/.test(link));
});
