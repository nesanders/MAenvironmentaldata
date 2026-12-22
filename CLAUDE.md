# CLAUDE.md — Working in the AMEND Repository

## Python environment

All Python scripts run in the `amend_python` conda environment:

```bash
conda activate amend_python
```

Scripts that are part of the CI pipeline use `requirements-ci.txt`. The only excluded dep is PySTAN (`stan`). Everything else needed by `dashboard_charts.py` and its transitive imports must be listed there. The full conda env is needed to run the analysis/visualization scripts locally.

**When adding a new import to any script in the `dashboard_charts.py` call chain**, check whether the package is in `requirements-ci.txt` and add it with a pinned version if not. The full import chain is: `dashboard_charts.py` → `MADEP_staff`, `MADEP_enforcements_viz`, `ECOS_budgets_viz`, `EPA_303d_viz`, `EEA_DP_CSO_map` → `NECIR_CSO_map` → `cso_maps`. To find the pinned version: `conda run -n amend_python python -c "import pkg_resources; print(pkg_resources.get_distribution('PKGNAME').version)"`.

## Repository layout

```
get_data/        Data-fetch and database-assembly scripts (run these first)
docs/data/       CSV output files and Jekyll data-source pages
docs/_includes/  Generated chart HTML (Chart.js for charts, Plotly/Folium for maps)
docs/assets/     Maps, figures, PDFs
analysis/        Visualization and statistical analysis scripts
```

**Data-source description pages** (the human-facing "what is this dataset" write-ups,
`layout: data_listing`) live in `docs/data/*.md` — one per dataset, e.g.
`docs/data/MA_lobbying.md`, `docs/data/EEADP_all.md`, `docs/data/MADEP_staff.md`.
Update the relevant `docs/data/<dataset>.md` whenever a dataset's schema, coverage,
or methodology changes so the published description stays accurate.

## Data pipeline (in order)

All fetch scripts are run from `get_data/`:

1. `get_EPARegion1_NPDES_permits.py` — EPA NPDES permit listings + PDF sync to GCS
2. `get_budget_CTHRU.py` — MA Comptroller CTHRU Socrata API (FY2005–present) + cached MassBudget (FY2001–2004); no auth required
3. `get_DEP_staff_SODA.py` — MA Comptroller payroll via SODA API (requires `SECRET_SODA_token`)
4. `get_EEA_data_portal.py` — EEA portal tables (permit, facility, inspection, enforcement, drinkingWater)
5. `get_eea_dp_cso.py` — EEA CSO discharge incidents (separate API endpoint; always a full fetch, ~20 requests)
5.5. `get_ATTAINS_303d.py` — EPA 303(d) impaired waters from MassGIS shapefiles (biennial data; exits early if all cycles already cached)
6. `validate_data.py` — schema + row-count checks; writes `docs/data/data_stats.yml`. Then `data_checks.py` — does the data make sense? (warnings only)
7. `assemble_db.py` — builds `AMEND.db` SQLite, uploads to `gs://openamend-data/amend.db`, regenerates `docs/assets/db_semantic_context.txt`, and exports every table to Parquet (`export_parquet.py`, see below)

Scripts that are **not** part of automated runs:
- `get_SSAWages.py` — Attempts to fetch SSA Average Wage Index (currently blocked by ssa.gov 403). Cached CSV is used as fallback.
- `get_DEP_staff.py`, `get_Census_*.py`, `transform_*.py` — run manually as needed

### Where to catch bad data

Source data goes wrong in different ways, and each layer can only see some of them:

| Layer | Responsible for | Why there |
|---|---|---|
| Fetch scripts | **Completeness**: compare rows received with the source's own total and raise if short | Nothing downstream can recover a record that was never fetched |
| `validate_data.py` | Structure: columns, empty columns, row-count drops. **Stops the run** | Publishing would replace good data with bad |
| `data_checks.py` | Plausibility over time and between records: frozen sources, too few recent records, all-zero years, subtotals, new CSO outliers. **Warns only**, in one self-updating GitHub issue labeled `data-integrity` | Last week's data usually has the same problem, so blocking only makes the site staler |
| `data_corrections.py` (called by `assemble_db.py`) | Documented fixes for values that can't be true (`dataCorrections` column keeps the original) | The DB is the one source for charts, Explorer, Ask AI and Parquet; CSVs stay as reported |
| `data_checks.py --facts` | No `nan`/`inf` in `facts_*.yml`. **Stops the run** before the commit | These go straight into page text |

Don't put a filter for bad source values in a chart script, and don't "fix" values in a fetch script. The weekly PR is merged as soon as it is opened, so the Tests workflow does **not** run on weekly data: a check only protects the site if it is a step in `update-weekly.yml`.

**Never fetch only "records newer than the newest one we have."** State records arrive weeks or months after their date. The EEA scripts did this from April to December 2026 and missed about 140,000 drinking-water results, 770 inspections and 730 verified CSO reports, which cut the 2026 CSO volume on the dashboard to about a third. Fetch in full where the table is small (everything but drinkingWater); otherwise refetch a long window and compare with the API's `TotalCount`.

## SODA credentials

The `get_DEP_staff_SODA.py` script reads credentials from `get_data/SECRET_SODA_token` (two lines: app token, secret token).  In CI this file is written from GitHub secrets `SODA_APP_TOKEN` and `SODA_SECRET_TOKEN`.  Do not commit this file.

## GCS infrastructure

- Project: `openamend` (GCP)
- Bucket: `gs://openamend-data` — public read, stores the SQLite DB and large CSVs
- Service account key stored in GitHub secret `GCP_SA_KEY`

**Parquet export** (for in-browser querying with DuckDB-WASM): `assemble_db.py` calls `export_parquet.py`, which writes one zstd Parquet file per table (~41 MB in total; pandas `index` / `Unnamed: 0` columns dropped; a column whose SQLite values don't fit its declared type is exported as text). Each build is uploaded to a new immutable folder `gs://openamend-data/parquet/<UTC timestamp>/` (cached for a year), then `parquet/manifest.json` (no-cache) is replaced to point at it; it lists each table's file, row count, columns and size. The newest 4 versions are kept, plus the first version of each 2-month period as a permanent archive (`versions_to_delete()`; ~30 snapshots after 5 years). Readers should always start from `parquet/manifest.json` and use its `base_url`. A Parquet upload failure only emits a `::warning::`, since the DB is already uploaded. Run standalone: `python export_parquet.py AMEND.db parquet`. To publish a build without re-running the pipeline, dispatch the **Export Parquet (manual)** workflow (`export-parquet.yml`): it exports the current `gs://openamend-data/amend.db` and uploads it.

**DuckDB-WASM runtime and extensions:** `get_data/publish_duckdb_wasm.sh` (run by the Export Parquet workflow) publishes the pinned DuckDB-WASM runtime (an esbuild ESM bundle `duckdb-browser.mjs`, the `eh`/`mvp` `.wasm` files and workers) to `gs://openamend-data/duckdb-wasm/<wasm version>/`, and mirrors the `parquet`, `json` and `httpfs` extensions (`wasm_eh`, `wasm_mvp`) to `gs://openamend-data/duckdb-extensions/<duckdb version>/`. DuckDB-WASM does not bundle the Parquet reader, so pages set `custom_extension_repository` to `https://storage.googleapis.com/openamend-data/duckdb-extensions` instead of relying on `extensions.duckdb.org`; the copies keep DuckDB's signatures. To upgrade, set `DUCKDB_WASM_VERSION` and `DUCKDB_VERSION` in the script (1.32.0 = DuckDB v1.4.3; npm's `latest` tag is a dev build, avoid it), update `duckdbBase` in `docs/assets/amend_duckdb.js`, and re-run the workflow.

## Data Explorer (Query page)

`docs/data/sql_demo.html` (nav "Query") is a Datasette-style explorer on DuckDB-WASM over the Parquet export. State lives in the URL hash (`#table=T&f=col~op~value&sort=-col&page=N&facet=col&hide=col` or `#sql=<query>`), so every view is linkable.

- **Sidebar:** tables grouped by topic with plain-language names. `TABLE_CATALOG` in `explorer.js` maps each table to `[topic index, label, docs/data page]`; a unit test fails if a table in `db_semantic_context.txt` has no entry or its page doesn't exist, so **add new tables to `TABLE_CATALOG`**.
- **Browse:** filters (chips), facets with bar lengths and a Plotly chart, paging, CSV download, "Edit as SQL", a "Map" button for tables with latitude/longitude columns (first 5,000 filtered rows), links to the dataset's page and to Ask AI (`ai_analysis.html?q=`). Clicking a column heading opens a menu: sort, most common values, summarize (count, empty %, distinct, min/median/mean/max, histogram), filter, hide. Clicking a row shows all its values in a dialog.
- **SQL:** CodeMirror 6 editor with table/column autocomplete (falls back to the plain textarea if it fails to load), example queries, recent-query history (localStorage), a "Tables and columns" list that inserts names, and a "Chart" button (line/bar/scatter/map, picked from the column types; two y axes when two series differ in scale by more than 20×).
- **Display vs. download:** the grid formats numbers with separators except label-like columns (`LABEL_NUMBER_RE`: year, id, number, code, …); CSV downloads keep raw values.
- **Theme:** the Dinky theme styles every `table`/`th`/`td`/`dd`, `section` and `header`, so `explorer.css` resets those inside `.explorer` and the page uses `div`s.

Files: `docs/assets/explorer.js` (pure SQL/state/chart helpers + `explorerApp`; unit tests in `explorer.test.js`), `docs/assets/explorer.css`, `docs/assets/codemirror-sql.min.js` (committed bundle, ~150 KB gzipped, loaded on the first visit to the SQL tab; rebuild with `bash get_data/build_codemirror_bundle.sh`). Plotly 2.35.2 (same as Ask AI) is loaded from cdn.plot.ly only when a chart or map is drawn; maps use the carto-positron basemap and fall back to a plain background if its tiles can't load. Table descriptions come from the first paragraph of each table's section in `db_semantic_context.txt`.

Views (`CREATE VIEW T AS SELECT * FROM read_parquet(url)`) are created lazily for the tables a query references, so only those files are downloaded; DuckDB-WASM fetches each Parquet file whole (we chose this over httpfs range reads, which cut bytes but were slower for queries touching many columns). On localhost only, `?duckdb=<base>`, `?manifest=<url>` and `?plotly=<url>` override where the runtime, data and Plotly come from, and `?httpfs=1` loads httpfs. Ask AI uses the same engine; each answer has an "Open in Explorer" link (`explorerLink()`) to its SQL.

**Shared engine `docs/assets/amend_duckdb.js`** (loaded before `explorer.js` and `ai_analysis.js`; tests in `amend_duckdb.test.js`): `AMEND_DUCKDB_CONFIG` (`duckdbBase`, `extensionRepo`, `manifestUrl`), `AMENDDuckDB.open({onStatus, onActivity, httpfs})` → `{manifest, tables, names, query}`, and `arrowToRows()`/`plainValue()`, which turn Arrow values into plain JS: DuckDB decimals arrive as unscaled integers (`round(2.345, 1)` reads "23" unless the type's scale is applied), BIGINT as BigInt, dates and timestamps as epoch ms.

**Column types:** `get_data/parquet_types.py` (`column_types()`) decides each table's DuckDB/Parquet column types from SQLite (BIGINT, DOUBLE, BOOLEAN, VARCHAR; a column whose values don't fit becomes VARCHAR). `export_parquet.py` and `generate_semantic_context.py` both use it, so the `CREATE TABLE` text the LLM sees matches what DuckDB reads.

To update CORS on the bucket (the config allows `Range` requests and exposes `Content-Range`, which DuckDB-WASM needs):
```bash
bash set_cors_gsutil.sh
```

## CI / GitHub Actions

`.github/workflows/update-data.yml` — runs every Monday at 06:00 UTC, or on manual dispatch.  Steps: fetch → validate → assemble DB → commit CSVs → push.  Opens a GitHub issue labeled `data-update-failure` if any step fails.

`.github/workflows/update-charts.yml` — triggers after a successful data update run.  Runs `analysis/dashboard_charts.py`, which generates all dashboard charts with `dash_` prefix. Uses `end_date=date.today()` for rolling CSO data window. See **Live Dashboard** section below for details.

## Known issues and workarounds

- **Budget data (CTHRU)**: MA Comptroller CTHRU Socrata API replaces MassBudget (which returned 403 Cloudflare blocks as of early 2026). CTHRU provides DEP, DCR, EEA, and Fish&Game admin budgets FY2005–present. FY2001–2004 are from cached MassBudget CSVs and do not auto-update.
- **CTHRU dataset IDs can be silently retired**: The Comptroller's Socrata datasets (`cthru.data.socrata.com`) are identified by opaque 4x4 slugs (e.g. `rr3a-7twk`) that are not stable long-term — the payroll dataset used by `get_DEP_staff_SODA.py` was retired ~Sept 2026 and replaced by a same-schema successor (`9ttk-7vz6`, "Commonwealth Of Massachusetts Payroll v4"), breaking the weekly workflow with 404s for 4 consecutive runs before being caught. If a CTHRU-based fetch script starts 404ing, search the catalog for a replacement: `curl -s "https://cthru.data.socrata.com/api/catalog/v1?domains=cthru.data.socrata.com&q=<keyword>"` and verify column names match via `curl -s "https://cthru.data.socrata.com/api/views/<slug>.json"` before swapping in the new slug.
- **SSAWages (403)**: The SSA website (`ssa.gov`) blocks automated access despite User-Agent headers. `get_SSAWages.py` script is created but not yet run in CI. Falls back to cached 2023-02-03 version. `assemble_db.py` auto-extends with zero-growth placeholder rows for any year gap.
- **EPA NPDES page changes**: EPA changed JSON format and column names around 2025; both handled with `isinstance` checks and fallback column detection.
- **EEA CSOAPI**: Requires `Referer` and `Origin` headers matching the portal URL; plain requests return HTTP 500.  Pagination is 1-indexed.
- **303(d) data (biennial)**: `get_ATTAINS_303d.py` fetches from MassGIS S3-hosted shapefiles (not the ATTAINS REST API, which times out on `/assessments`). Data updates only biennially (even years); the script exits early if all known cycles are already in the cached CSV. The 2020 cycle was never published by MassGIS. The 2024/2026 cycle was released as a draft in Dec 2025 and is pending EPA approval. **New cycles are not ingested automatically**: `CYCLES` and `IMPAIRMENT_DBF` are hand-maintained (DBF names and columns differ per cycle). Each run lists the MassGIS bucket (`shapefiles/state/il*`) and emits a `::warning::` annotation on the Actions run for any zip not in `CYCLES`. When that warning appears, add the cycle, check `_normalize()` against its columns, and re-run. The dashboard's "data after 2022 not yet available" note in `docs/dashboard.md` hides itself once `ts_update_ATTAINS_303d.yml` `latest_cycle` reaches 2024. `CSO_303d_Mapping` in `assemble_db.py` is a manually curated dict (35 verified matches of 56 CSO waterbodies); update it when a new cycle is added by reviewing new assessment unit names against CSO waterBody values.
- **303(d) TMDL status**: `hasTmdl` is 1 for Category 4A only. 4C means the impairment is not caused by a pollutant and needs no TMDL, so rates are out of 4A + 5. (Until Dec 2026 `hasTmdl` also counted 4C.) MassDEP renamed many causes in the 2016 cycle; `EPA_303d_viz.py` joins old and new names (`CAUSE_RENAMES`). Matching CSOs to 303(d) units by waterbody name pools unrelated rivers for names such as "Little River"; `CSO_ASSESSMENT_UNITS` lists the right units.
- **MS4 report years and names**: `get_data/ms4_clean.py` (used by `assemble_db.py`) corrects the extracted `report_year` and `municipality`; `MS4_extracted.csv` stays as extracted. Never add up `cumulative_since_permit_start` illicit discharge counts across years.
- **EJ regressions**: keep watersheds with no discharge in the model as zeros. Dropping them selects on the outcome, and the sampler then diverges and gives very wide intervals.
- **MA lobbying portal (Incapsula WAF)**: The SoS portal (`sec.state.ma.us/LobbyistPublicSearch/`) is protected by Incapsula WAF. A Chrome User-Agent gets a 302 redirect to a JS challenge page. An **iPad User-Agent** bypasses it entirely with plain `requests` — no Selenium needed. The working UA is `Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148`.
- **MA lobbying portal (search form)**: ASP.NET with ViewState. POST to `Default.aspx` with `drpType=L` (Lobbyist or Lobbying Entity — do NOT use `Z` which returns Client pages with different structure), `drpPageSize=20000`, `ddlYear=<year>`. POST timeout must be 120s (response is ~2MB for ~1700 results). Data goes back to 2005 (22 years).
- **MA lobbying incremental fetch**: Disclosures are filed semi-annually (H1 due ~Jul 15 of the year; H2 due ~Jan 15 of the following year), and amendments cluster within ~60 days of those deadlines. The incremental state lives in `MA_lobbying_summary_links.csv` (gitignored, synced to/from GCS by the script itself): each visited summary page is stamped with `last_checked`, pages with no disclosures get a marker row with null `disc_url`. Pages are re-checked only inside a filing window (`deadline − 14d` to `deadline + 60d`) plus one closing sweep after it; a year is skipped wholesale before Jul 1 (H1 period not yet closed). Steady-state weekly runs take ~1–2 min; runs during the Jul and Jan filing windows scan all ~1,700 pages (~40 min). State uploads to GCS happen every 200 pages (data files first, links index last) so a timed-out CI run still makes durable progress.
- **MA lobbying full historical fetch**: `REQUEST_DELAY` is 0.3s; actual page time is ~1.3s (server latency dominates). A full single-year scan (~1,700 registrants) takes ~40 min when most pages are skipped-after-visit, ~hours when every disclosure must also be fetched. The full 22-year history was completed in May 2026; it only ever needs re-running if the GCS state files are lost.
- **Running lobbying scripts**: Do NOT use `conda run` with stdout redirect (`> file`) — `conda run` buffers all output through a pipe and the log file stays empty until the process exits. Run Python directly: `/home/nes/miniconda/envs/amend_python/bin/python -u get_MA_lobbying.py` (the `-u` flag ensures unbuffered output).
- **MA lobbying Gemini SDK**: Uses `google-genai` (new SDK, `google.genai`), NOT the old `google-generativeai` package. API: `client = genai.Client(api_key=...)`, then `client.models.embed_content(model='gemini-embedding-2', contents=text, config=types.EmbedContentConfig(output_dimensionality=768))`.
- **MA lobbying Gemini API cost — do not underestimate**: Actual observed cost for `summarize_lobbying_bills.py` is **$0.627/1k bills** (verified June 2026). Output tokens ($2.50/1M) dominate at ~60% of total cost even though output is only ~151 tokens/bill. Prior estimates were off by 6× because they applied the input price ($0.30/1M) to output tokens. Rule of thumb: a one-time backfill of 7k bills ≈ $4.50; 26k bills ≈ $16. Weekly incremental runs (20–50 new bills) ≈ $0.02. Embedding via `gemini-embedding-2` is negligible ($0.20/1M tokens ≈ $0.00015/bill). Always verify estimate against GCP billing console before running a large batch — the API pricing page may show non-GA or pre-discount rates.
- **MA lobbying amendments**: a Summary page lists each amended filing as its own CompleteDisclosure link ("Report amendment M/D/YYYY"), newest first, directly before the original it amends. An amendment restates the whole filing (same registrant and period), so only the newest version counts. `parse_summary()` returns `disclosure_urls` (current versions) and `superseded` ({old url: newest url}; logic adapted from MAPLE's scraper, MIT). `get_MA_lobbying.py` never fetches a superseded version, stamps `superseded_by` in the links CSV, and when it fetches an amendment drops that registrant's rows for the period first (`replace_superseded_rows()`). `reparse_lobbying_archive.py` drops rows from superseded pages (full mode), and in `--incremental` mode replaces the amended registrant-period in the employers and bills CSVs (campaign contributions and expenses have no period, so they are only corrected by a full rebuild). In the full archive (Dec 2026), 23 of ~48,000 current filings share a registrant and period with another current filing; for those, an incoming amendment's replacement could also drop the other filing's rows until the next full rebuild. Run a full rebuild with the **Rebuild lobbying CSVs (manual)** workflow (`rebuild-lobbying.yml`) after any parser change that should apply to past filings; locally, `python reparse_lobbying_archive.py --batches-dir <folder of raw_html_batch_*.tar.gz>` (implies `--no-upload`).
- **MA lobbying expense totals and re-archived pages**: the last row of every expense table is the portal's own total (label varies by era, blank in 2005–2009). `parse_expenses()` leaves it out, and `expense_total_mismatches()` uses it as a checksum; the reparse prints a `::warning::` if any table doesn't add up. Summary pages are archived again on every visit during a filing window, and early copies show $0 for salaries and client amounts, so the reparse must keep the **newest** copy of each page. A full rebuild takes ~20 min on 4 cores. After a rebuild that removes rows, `validate_data.py --rebaseline MA_lobbying_` records the new counts (the rebuild workflow does this).
- **MA lobbying keys**: `EMPLOYERS_KEY` and `BILLS_KEY` in `get_MA_lobbying.py` are shared by both pipelines. `bill_number` is a bare integer, so `chamber` is part of the bills key (and of `assemble_db.py`'s dedup key); without it H2826 and S2826 for the same client and period collapsed into one row. Parser tests on saved pages from every portal era are in `tests/test_lobbying_parser.py` (fixtures in `tests/fixtures/lobbying/`).
- **MA lobbying General Court mapping**: `get_MA_lobbying.py` maps filing year to General Court with `FIRST_GENERAL_COURT = 183` and `FIRST_GC_START_YEAR = 2003` (GC183 = 2003–2004, GC184 = 2005–2006, GC194 = 2025–2026). An earlier version used 2005, which put every bill one session too low; that was fixed (title match rate rose from ~2% to ~65%). The remaining ~35% of mismatches are string-normalisation differences, cross-session lobbying, and a few wrong bill numbers in the SoS portal. See `get_data/NOTES_bill_embeddings.md`.

## Running scripts

**Critical: All scripts use relative paths and MUST be run from their parent directory.** The session starts in the repo root (`/home/nes/Documents/MAenvironmentaldata`).

**Data fetch and assembly (from repo root, cd into get_data/):**
```bash
cd get_data
conda run -n amend_python python get_EPARegion1_NPDES_permits.py
conda run -n amend_python python get_budget_CTHRU.py
conda run -n amend_python python get_DEP_staff_SODA.py
conda run -n amend_python python get_EEA_data_portal.py
conda run -n amend_python python get_eea_dp_cso.py
conda run -n amend_python python validate_data.py
conda run -n amend_python python assemble_db.py
```

**Analysis and visualization (from repo root, cd into analysis/):**
```bash
cd ../analysis
conda run -n amend_python python MADEP_staff.py
conda run -n amend_python python MADEP_enforcements_viz.py
conda run -n amend_python python dashboard_charts.py
```

**Why this matters:**
- `get_data/*.py` scripts read from `../docs/data/` and write outputs there
- `analysis/*.py` scripts read from `../docs/data/` and `../get_data/` and write to `../_includes/charts/`
- Using wrong working directory causes "file not found" or "cannot save to non-existent directory" errors
- Always use `conda run -n amend_python` (not `conda activate`); this ensures clean environment isolation between runs

## Local Jekyll preview

Run from the `docs/` directory in the `amend_jekyll` conda env.  Use `--host localhost` (not `0.0.0.0`) so that `site.url` resolves to `http://localhost:4000` and sidebar links work correctly in the browser:

```bash
cd docs
conda run -n amend_jekyll bundle exec jekyll serve --host localhost --port 4000 --baseurl ""
```

## Analysis scripts

PySTAN models are excluded from CI.  Run locally with the full conda env.

## Live Dashboard

The live dashboard at `/dashboard.html` auto-updates weekly via `update-charts.yml`. All dashboard chart files use a `dash_` filename prefix to prevent overwriting historical blog post charts.

### How it works

**`analysis/dashboard_charts.py`** — Master script that generates all dashboard charts:
- Wraps calls to `MADEP_staff.generate_charts()`, `MADEP_enforcements_viz.generate_charts()`, and `ECOS_budgets_viz.generate_charts()` with `prefix='dash_'`
- Instantiates `CSOAnalysisEEADP` with `end_date=date.today()` for rolling CSO data window, `make_regression=False` (Stan excluded from CI), `make_maps=False` (too heavy for weekly CI)
- Calls dashboard-specific plot methods: `plot_monthly_volume_and_rainfall()`, `plot_monthly_modeled_vs_metered_fraction()`, `plot_monthly_volume_by_watershed()`, `plot_annual_volume_by_operator()`

**Four refactored analysis scripts** — Each now has a `generate_charts(engine, prefix='')` function:
- `MADEP_staff.py` — Generates 6 staffing charts
- `MADEP_enforcements_viz.py` — Generates 6 enforcement charts (overall, vs budget, by type, penalties overall, penalties stacked, topic breakdown); uses `MAEEADP_Enforcement` for counts/fines 1996–2026, `MADEP_enforcement` for topic breakdown through 2017; enforces routine notice filtering to restore enforcement-staffing correlation
- `ECOS_budgets_viz.py` — Generates 3 budget comparison charts
- `EPA_303d_viz.py` — Generates 4 dashboard charts (impaired trend, causes, CSO-to-impaired, TMDL progress) + writes `docs/data/facts_EPA303d.yml`; `generate_post_charts()` also generates 2 analysis-post charts (watershed bar chart, folium TMDL map) — requires folium, excluded from CI

**`docs/dashboard.md`** — Jekyll post at `/dashboard.html` that includes the `dash_*.html` chart files. See file for data sources and methodology notes.

### Key implementation details

**Numpy serialization:** `chartjs.py` automatically converts numpy scalars and NaN to JSON-safe values via `_NumpyEncoder`. You do not need to manually convert arrays before passing to `add_dataset()`.

**Chart.js version:** The current version is defined in `analysis/chartjs.py` as `JS_URL` (currently `chart.js@4.4.4`). To upgrade:
1. Update the version string in `JS_URL` in `chartjs.py`
2. Check the [Chart.js migration guide](https://www.chartjs.org/docs/latest/migration/) for breaking API changes
3. Update `make_chart_canvas()` in `chartjs.py` if the scale/plugin config API changed
4. Search for any hardcoded CDN URLs in `analysis/` scripts (e.g. `_CHARTJS_CDN` in `EPA_303d_viz.py`) and update those too
5. Re-run `dashboard_charts.py` and visually verify charts render correctly

**Date handling:** Use `pd.to_datetime()` when comparing Python `date` objects with pandas datetime64 values. Avoids `TypeError: ufunc 'isnan' not supported` errors.

**File protection mechanism:** Blog post charts (e.g., `MADEP_staffing_overall.html`) are never regenerated by CI — only dashboard charts with `dash_` prefix are. The `if __name__ == '__main__':` block in each refactored script calls `generate_charts(engine, prefix='')` (empty prefix), preserving original filenames for local testing. CI always uses `prefix='dash_'`.

### Data currency

| Chart | Data source | Auto-updates? | Notes |
|-------|------------|---------------|-------|
| Staffing levels | MA Comptroller SODA API | Yes | Updated Monday via data pipeline |
| Staffing vs funding | SODA + CTHRU Socrata | Yes | Both update Monday; FY2001–2004 from cached MassBudget (static) |
| Seniority | SODA payroll | Yes | Data only available through 2016 from VisibleGovernment; Comptroller data doesn't include seniority calculations |
| Enforcement overall | EEA Data Portal | Yes | 1996–2026 (substantive actions only, routine notices filtered) |
| Enforcement vs funding | EEA DP + CTHRU Socrata | Yes | Both update Monday |
| Enforcement by type | EEA Data Portal MAEEADP_Enforcement | Yes | Shows substantive enforcement action types through 2026; filtered from 54k+ routine notices |
| ECOS per-capita spending | ECOS budget survey | Static | Fetched manually; data covers FY2009–2023 (last updated from FY2016–2019 and FY2020–2023 reports, April 2026). Next report expected ~2028. Run `get_ECOS_data.py` when new report is published. |
| CSO annual volume + rainfall | EEA DP CSO + NOAA ACIS | Yes | Uses `end_date=date.today()` for rolling window |
| CSO monthly counts + rainfall | EEA DP CSO + NOAA ACIS | Yes | Same as above; rainfall overlaid as line |
| CSO by operator (annual trends) | EEA DP CSO | Yes | Top 10 operators shown; updated Monday |
| CSO modeled vs metered | EEA DP CSO | Yes | Monthly CSO-Untreated (detailed), SSO aggregated annually |
| CSO by watershed | EEA DP CSO + geography lookup | Yes | Top 8 waterbodies; uses Waterbody fallback if Watershed not available |
| 303(d) impaired trend | MassGIS shapefiles (biennial) | Manual (weekly check warns) | Script exits early if cycles unchanged; new data expected ~2027 for 2024/2026 cycle |
| 303(d) causes breakdown | MassGIS shapefiles (biennial) | Manual (weekly check warns) | Top 15 causes in most recent approved cycle |
| 303(d) CSO to impaired | MassGIS + EEA DP CSO + CSO_303d_Mapping | Auto (CSO); biennial (303d) | CSO_303d_Mapping must be manually reviewed when a new 303d cycle is added |
| 303(d) TMDL progress | MassGIS shapefiles (biennial) | Manual (weekly check warns) | hasTmdl derived from category column in each cycle's DBF |

Dashboard includes italicized notes where data is static (budget, ECOS, seniority cutoff).

### Maintenance tasks

**When data sources change:**
- If SSA website unblocks automated access, uncomment the `get_SSAWages.py` call in CI and it will auto-fetch real AWI data (currently using cached 2023-02-03 version)
- If ECOS releases new data: download the PDF to `get_data/ECOS/`, run `get_ECOS_data.py` (from `get_data/`), then `assemble_db.py`, then `dashboard_charts.py`. ECOS publishes roughly every 3–5 years; current data covers FY2009–2023.
- If EEA DP schema changes, test locally first, then update CI script
- CTHRU budget data (DEP, DCR, EEA, Fish&Game) auto-updates Monday; FY2001–2004 from cached MassBudget do not update

**When adding new dashboard charts:**
1. Add chart generation method to the appropriate analysis script (or `EEA_DP_CSO_map.py`)
2. Update `dashboard_charts.py` to call the new method with output slug `f'{PREFIX}MAEEADP_dashboard_...'`
3. Add chart include line to `docs/dashboard.md` with methodology notes
4. Test locally: `python dashboard_charts.py && cd docs && bundle exec jekyll serve --host localhost --port 4000 --baseurl ""`

## AI Analysis

The AI Analysis page (`docs/ai_analysis.html`) lets users ask natural-language questions. The LLM generates DuckDB SQL, runs it in the browser through the shared DuckDB-WASM engine (`amend_duckdb.js`, the same as the Data Explorer; only the tables a query names are downloaded), and renders results with Plotly. It moved from sql.js (an 84 MB SQLite download) in Dec 2026.

**SQL dialect:** the context and prompts say DuckDB, not SQLite. Differences that trip models: `LIKE` is case-sensitive (use `ILIKE`); dates are VARCHAR, so `strftime(col)` fails (use `substr(col, 1, 4)` or `CAST(substr(col, 1, 10) AS DATE)`); `/` returns a decimal; `julianday()`, `datetime()`, `date('now')` and `total()` don't exist. Window functions and `QUALIFY` work. The global note is `GLOBAL_NOTES` in `generate_semantic_context.py`; worked examples in the context must run in DuckDB.

**Supported providers:** Groq (default, free; default model `openai/gpt-oss-120b` — Groq removed the Llama 3.x models by Dec 2026, and `RETIRED_MODELS` in `ai_analysis.js` resets saved settings that name a removed model), OpenAI, Google Gemini. Anthropic Claude is excluded — no browser CORS support.

### Semantic context

The LLM receives `docs/assets/db_semantic_context.txt` instead of bare `CREATE TABLE` statements. This file includes table descriptions, 5 sample rows per table (showing actual value formats like ALL-CAPS town names), per-column notes (typos, date formats, join keys), and cross-table join relationships.

**The semantic context must be regenerated whenever data sources change** (new tables, renamed columns, new data loaded). It is auto-regenerated by `assemble_db.py` after each DB build, and the weekly workflow (`update-weekly.yml`, also `update-data.yml`) commits it with the data CSVs. Before Dec 2026 it was regenerated but never committed, so the live page served a stale copy.

**Semantic evals** (`tests/test_semantic_evals.py`, job "Semantic evals" in `tests.yml`) run only on pull requests touching the semantic context, eval fixtures, `generate_semantic_context.py`, or `docs/assets/ai_analysis.js`. Each run posts a PR comment and uploads `summary.json` as a workflow artifact (`eval-summary-pr<N>-run<id>`, 90-day retention). Generated SQL runs in DuckDB (pinned `duckdb==1.4.3`, the version the page runs) over the published Parquet files, downloaded at session start; set `AMEND_PARQUET_DIR` to a folder with `manifest.json` and the files to use a local copy.

Groq's free tier allows ~200k tokens a day per model, and a full run uses most of that, so the runner (`tests/semantic_evals_lib.py` holds the shared logic) is built to survive quota:
- A rate-limited case is skipped as **not tested** (a `::warning::` annotation and a ⚠️ PR comment list them), not failed; thresholds count tested cases only.
- **Passing results are cached** in `tests/eval_results/cache.json`, kept between runs by `actions/cache`, and keyed on the case, its context, the prompts, both models and the DuckDB version. A re-run of the job only sends the cases that failed or weren't tested. `EVAL_NO_CACHE=1` ignores the cache; bump `CACHE_VERSION` when the prompts or checks change meaning.
- The **judge** runs on `JUDGE_MODEL` (default `openai/gpt-oss-20b` on Groq, which has its own quota; falls back to the main model if unavailable) and sees only the case's table sections, not the preamble.
- `EVAL_BASE_URL` points the runner at another OpenAI-compatible endpoint (used to test it against a fake server).

**Running the evals locally with Claude subagents** (no API key needed; `tests/eval_harness.py`):
1. `python tests/eval_harness.py prepare [--cases a,b]` writes `tests/eval_work/<case>/generate.md` (gitignored) and prints one subagent prompt per case.
2. Spawn one subagent per case (Agent tool, e.g. `model: haiku`) with the printed prompt: "Read the file …/generate.md and do exactly what it says. Do not read any other file, search the repository, or run commands." Each writes `answer.md`. Separate subagents keep cases independent.
3. `python tests/eval_harness.py check` runs the SQL in DuckDB (set `AMEND_PARQUET_DIR`, or it downloads ~41 MB), applies the hard checks and writes `judge.md` per case.
4. One subagent (e.g. `model: sonnet`) answers every `judge.md`, writing `judge.json`.
5. `python tests/eval_harness.py report --model "claude haiku subagents" --judge-model "claude sonnet subagent"` prints the same markdown as the PR comment and exits 1 on a threshold failure.

This tests the context with Claude rather than the page's default model, so it's evidence that the context is clear, not proof that gpt-oss-120b will get every case right. Use it when Groq's quota blocks CI, or before pushing context changes.

To regenerate manually:
```bash
cd get_data
conda run -n amend_python python generate_semantic_context.py
```

**Keep it lean** — the context is sent to the LLM with every question. `generate_semantic_context.py` renders a compact `CREATE TABLE` from `PRAGMA table_info` (pandas `index` / `Unnamed: 0` columns hidden), 3 sample rows of at most 12 columns with cells truncated to 40 chars, and auto value lists (≤12 values) only for genuinely categorical columns. It skips columns whose values are numbers stored as text, and near-unique columns. Knobs: `SAMPLE_ROWS`, `SAMPLE_MAX_COLS`, `CELL_MAX_CHARS`, `AUTO_NOTE_MAX_VALUES`, `HIDDEN_COLS`. Put worked query examples that concern one dataset in `TABLE_QUERY_PATTERNS[<table>]`, which renders inside that table's section, rather than in `JOIN_RELATIONSHIPS`, which goes in the global preamble sent with every question. Lobbying examples live there.

**When adding or changing a data source:**
1. Update `TABLE_DESCRIPTIONS` and `COLUMN_NOTES` in `get_data/generate_semantic_context.py`
2. Run `generate_semantic_context.py` to update `docs/assets/db_semantic_context.txt`
3. Commit both files along with any CSV/DB changes

**Key implementation files:**
- `get_data/generate_semantic_context.py` — generates semantic context from `AMEND.db`
- `docs/assets/db_semantic_context.txt` — the generated context (committed, auto-updated)
- `docs/ai_analysis.html` — page layout (disclaimer, settings, two-panel chat + artifact tray); also contains starter question buttons
- `docs/assets/ai_analysis.js` — all client-side logic (~1,900 lines vanilla JS); unit tests in `docs/assets/ai_analysis.test.js` (`node --test docs/assets/ai_analysis.test.js`)
- `docs/assets/ai_analysis.css` — styles

### Table selection (prompt size)

The full semantic context is ~125 KB (~35k tokens), which is more than Groq's free tier accepts in one request. Each question therefore makes a cheap first call: the model sees a one-line-per-table catalog (~1.4k tokens) and picks up to 6 tables. The SQL-generation prompt then holds the global notes and join patterns, only the selected tables' sections, and the catalog of the rest (~6–10k tokens). If the model needs an unshown table it returns `{"sql": null, "need_tables": [...]}` and the call is retried once. A `no such table` SQL error also adds that table. If selection fails, the code falls back to the full context. `parseSemanticContext()` splits the file on `## Table Schemas and Sample Data` and `### <Table>` headings, so keep those headings stable in `generate_semantic_context.py`. The fixed preamble (~3k tokens) is now the largest part of most prompts, so keep it lean.

**SQL errors:** `execSql()` resolves to `{results: [{columns, values}]}` or `{error}` and never rejects, so the auto-repair loop sees DuckDB's message. `missingTableFromError()` reads both DuckDB's `Table with name X does not exist` and SQLite's `no such table: X`.

### Starter questions

Starter question buttons live in `docs/ai_analysis.html` as `.ai-starter-btn` elements inside `#ai-starters`. When updating them, follow these principles:
- **Prefer trend/historical questions** over point-in-time status questions; current-status questions are only appropriate for datasets with high recency (CSO, enforcement, permits — not 303d which only goes to 2022)
- **Prioritise cross-dataset joins** — the best questions exercise joins between 2–3 tables (e.g. CSO + precipitation, enforcement + budget, CSO + 303d mapping + impairments)
- **Cover a range of plot types** — aim for scatter, dual-axis line, bar, choropleth, and stacked bar across the full set
- **Be broadly representative** — one or two questions per major data asset (CSO, staffing/budget, enforcement, 303d, drinking water, ECOS, NPDES/permits, EJ)

### Semantic context pitfalls

Common LLM SQL errors and how the semantic context addresses them:
- **ALL-CAPS fields**: `waterBody`, `municipality`, `Town` are stored in ALL CAPS — document this with `UPPER()` examples
- **Misspelled column**: `volumnOfEvent` (not "volume") — document explicitly in `COLUMN_NOTES`
- **Year as FLOAT**: `MAEEADP_CSO.Year` is stored as FLOAT (e.g. 2023.0) — note `CAST(Year AS INTEGER)` if needed
- **Table alias confusion**: lookup/mapping tables (e.g. `CSO_303d_Mapping`, `CSO_WatershedMapping`) have very few columns — add explicit `IMPORTANT: this table has NO [other columns]` warnings in `TABLE_DESCRIPTIONS` and `COLUMN_NOTES` to prevent the LLM from applying filters (e.g. `reportingCycle`) to the wrong alias
- **Join pattern examples**: add concrete SQL examples to `JOIN_RELATIONSHIPS` for non-obvious multi-table joins; the LLM reliably follows patterns it has seen

### API key security

**Browser storage:** The Ask AI page stores API keys in **browser localStorage** (plain text, client-side). This is not cryptographically secured but keeps keys off your servers. On shared machines, any JavaScript on the page or other browser extensions could access the key. 

**Recommendations for users:**
- Use **restricted/temporary API keys** if your provider supports them (e.g., API keys with rate limits, expiration dates, or scope limitations)
- On shared machines, clear browser storage after use (`localStorage.clear()` in browser console), or use private/incognito browsing
- Providers like Groq, OpenAI, and Gemini all support creating limited-scope keys

**For the demo recording script:** The `record_ai_demo.py` script accepts API keys via environment variables only (`GROQ_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`). Keys are held in memory during recording and never persisted to disk.
