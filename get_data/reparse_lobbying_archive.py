"""Reparse the archived MA lobbying raw HTML into the full set of output CSVs.

The scraper (get_MA_lobbying.py --archive-raw) saves every Summary and
CompleteDisclosure page to GCS as batched tarballs (raw_html/*.tar.gz). This
driver downloads those batches one at a time (to keep local disk bounded),
extracts every field with the pure parsers in get_MA_lobbying, and writes the
authoritative CSVs. It exists so new fields can be derived from the corpus
without ever re-scraping the portal, and to (re)build the full history after a
scrape that only extracted some fields inline.

The links CSV (MA_lobbying_summary_links.csv) is the manifest: every summary_url
and disc_url maps to a sha1(url).html file in the archive, plus the entity_name
and year for that page.

Outputs (../docs/data/):
  MA_lobbying_employers.csv             comp per (entity, client, year)
  MA_lobbying_bills.csv                 bills lobbied
  MA_lobbying_campaign_contributions.csv lobbyist -> recipient contributions
  MA_lobbying_lobbyists.csv             lobbyist <-> entity employment + salary
  MA_lobbying_expenses.csv              itemized operating/MET/additional expenses
  MA_lobbying_client_purposes.csv       per-client annual amount + purpose text

Run from get_data/:
    python reparse_lobbying_archive.py [--limit-batches N] [--no-upload]
"""

import argparse
import csv
import hashlib
import os
import subprocess
import tarfile
import tempfile
from pathlib import Path

import pandas as pd
from bs4 import BeautifulSoup

import get_MA_lobbying as g

DATA_DIR = Path('../docs/data')
GCS_BUCKET = 'gs://openamend-data'
LINKS_PATH = DATA_DIR / 'MA_lobbying_summary_links.csv'


def _sha1(url: str) -> str:
    return hashlib.sha1(url.encode('utf-8')).hexdigest()


def _build_manifest(links: pd.DataFrame) -> dict:
    """sha1(url).html filename -> (entity_name, year, page_type)."""
    manifest = {}
    for _, row in links.iterrows():
        entity, year = row.get('entity_name'), row.get('year')
        su = row.get('summary_url')
        du = row.get('disc_url')
        if isinstance(su, str) and su:
            manifest[_sha1(su) + '.html'] = (entity, year, 'summary')
        if isinstance(du, str) and du:
            manifest[_sha1(du) + '.html'] = (entity, year, 'disclosure')
    return manifest


def _list_batches() -> list[str]:
    out = subprocess.run(
        ['gsutil', 'ls', f'{GCS_BUCKET}/raw_html/'],
        capture_output=True, text=True,
    ).stdout
    return sorted(line.strip() for line in out.splitlines() if line.strip().endswith('.tar.gz'))


MARKER_URI = f'{GCS_BUCKET}/raw_html/processed_batches.txt'


def _load_processed() -> set:
    """Set of batch basenames already folded into the CSVs (incremental marker)."""
    out = subprocess.run(['gsutil', 'cat', MARKER_URI], capture_output=True, text=True)
    if out.returncode != 0:
        return set()
    return {ln.strip() for ln in out.stdout.splitlines() if ln.strip()}


def _save_processed(names: set) -> None:
    with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as fh:
        fh.write('\n'.join(sorted(names)) + '\n')
        tmp = fh.name
    os.system(f'gsutil -q cp {tmp} {MARKER_URI}')
    os.unlink(tmp)


def _restore_existing(name: str) -> pd.DataFrame:
    """Download an existing output CSV from GCS (empty df if absent)."""
    dest = DATA_DIR / name
    if os.system(f'gsutil -q cp {GCS_BUCKET}/{name} {dest} 2>/dev/null') == 0:
        try:
            return pd.read_csv(dest, index_col=0, low_memory=False)
        except Exception:
            return pd.DataFrame()
    return pd.DataFrame()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--limit-batches', type=int, default=None,
                    help='Process only the first N batches (for testing)')
    ap.add_argument('--no-upload', action='store_true', help='Skip GCS upload of CSVs')
    ap.add_argument('--batches-dir', default=None,
                    help='Read raw_html_batch_*.tar.gz from this local folder instead of '
                         'GCS (full mode; implies --no-upload)')
    ap.add_argument('--incremental', action='store_true',
                    help='Process only batches not in the GCS marker and merge into '
                         'existing CSVs (for weekly CI). Full mode rebuilds from scratch.')
    args = ap.parse_args()

    links = pd.read_csv(LINKS_PATH)
    manifest = _build_manifest(links)
    print(f'Manifest: {len(manifest):,} archived pages expected '
          f'(from {len(links):,} links rows)')

    if args.batches_dir:
        args.no_upload = True
        all_batches = sorted(str(p) for p in Path(args.batches_dir).glob('*.tar.gz'))
    else:
        all_batches = _list_batches()
    processed = _load_processed() if args.incremental else set()
    batches = [b for b in all_batches if b.rsplit('/', 1)[-1] not in processed]
    if args.limit_batches:
        batches = batches[:args.limit_batches]
    mode = 'incremental' if args.incremental else 'full'
    print(f'Mode: {mode} | {len(all_batches)} total batches, '
          f'{len(processed)} already processed, {len(batches)} to process')
    if args.incremental and not batches:
        # These CSVs are gitignored, so a fresh CI runner only has them if they
        # are pulled from GCS. _write() normally does that, but it never runs on
        # this path -- and assemble_db.py silently skips any table whose CSV is
        # absent, so on weeks with no new batches the DB shipped without them.
        for name in ('MA_lobbying_employers.csv', 'MA_lobbying_bills.csv',
                     'MA_lobbying_campaign_contributions.csv', 'MA_lobbying_lobbyists.csv',
                     'MA_lobbying_expenses.csv', 'MA_lobbying_client_purposes.csv'):
            if not (DATA_DIR / name).exists():
                if os.system(f'gsutil -q cp {GCS_BUCKET}/{name} {DATA_DIR / name}') != 0:
                    print(f'  WARNING: failed to restore {name} from GCS')
        print('No new batches — nothing to do (existing CSVs restored from GCS).')
        return

    employers, bills, campaigns, edges, expenses, purposes = [], [], [], [], [], []
    reg_by = {}  # (entity_name, year) -> reg_type, from summary pages
    seen_disc, seen_summ = set(), set()  # avoid double-processing duplicate pages
    # Amendments: an earlier version of a filing is superseded by the newest one
    # (see g.parse_summary). Known from the links CSV (get_MA_lobbying.py stamps
    # superseded_by) and from every archived copy of every summary page — a later
    # copy lists amendments an earlier one predates, so take the union.
    superseded = set()  # page filenames of stale versions
    replacing = set()   # page filenames of current versions that amend earlier ones
    if 'superseded_by' in links.columns:
        for old, new in links[['disc_url', 'superseded_by']].dropna().itertuples(index=False):
            superseded.add(_sha1(old) + '.html')
            replacing.add(_sha1(new) + '.html')
    disc_period = {}  # page filename -> (registrant, period_end)
    n_pages = n_unmatched = 0

    for i, batch_uri in enumerate(batches, 1):
        with tempfile.TemporaryDirectory(dir='.') as tmp:
            tmp = Path(tmp)
            local_tar = tmp / 'batch.tar.gz'
            if args.batches_dir:
                local_tar = Path(batch_uri)
            elif os.system(f'gsutil -q cp {batch_uri} {local_tar}') != 0:
                print(f'  WARNING: failed to download {batch_uri}; skipping')
                continue
            with tarfile.open(local_tar) as tf:
                tf.extractall(tmp)
            if not args.batches_dir:
                local_tar.unlink()
            html_files = list(tmp.rglob('*.html'))
            for hf in html_files:
                meta = manifest.get(hf.name)
                if meta is None:
                    n_unmatched += 1
                    continue
                entity, year, ptype = meta
                year = int(year) if pd.notna(year) else None
                soup = BeautifulSoup(hf.read_text(encoding='utf-8'), 'html.parser')
                n_pages += 1

                if ptype == 'summary':
                    # Before the duplicate check: every copy can add amendments.
                    for old, new in g.parse_summary(soup)['superseded'].items():
                        superseded.add(_sha1(old) + '.html')
                        replacing.add(_sha1(new) + '.html')

                if ptype == 'disclosure':
                    if hf.name in seen_disc:
                        continue
                    seen_disc.add(hf.name)
                    detail = g.parse_disclosure_detail(soup, year)
                    # The disclosure page's own registrant block is authoritative —
                    # `entity` here is just whichever Summary page's link first
                    # surfaced this disc_url in the manifest, which can be a
                    # different (but affiliated) lobbyist/entity than the one that
                    # actually filed it (see parse_disclosure_registrant()).
                    true_entity = detail.get('registrant_name') or entity
                    period_end = detail.get('period_end')
                    page = hf.name  # source page, to drop superseded versions later
                    disc_period[page] = (true_entity, period_end)
                    for c in detail['compensation']:
                        employers.append({'entity_name': true_entity, 'client_name': c['client_name'],
                                          'year': year, 'period_end': period_end,
                                          'compensation': c['amount'],
                                          '_disc_reg_type': detail.get('registrant_type'),
                                          '_page': page})
                    for b in detail['bills']:
                        bills.append({'entity_name': true_entity, 'year': year,
                                      'period_end': period_end, **b, '_page': page})
                    for cc in g.parse_campaign_contributions(soup):
                        campaigns.append({'entity_name': true_entity, 'year': year, **cc,
                                          '_page': page})
                    for ex in g.parse_expenses(soup):
                        expenses.append({'entity_name': true_entity, 'year': year, **ex,
                                         '_page': page})

                elif ptype == 'summary':
                    if hf.name in seen_summ:
                        continue
                    seen_summ.add(hf.name)
                    meta_s = g.parse_summary(soup)
                    reg_type = meta_s.get('reg_type')
                    if reg_type:
                        reg_by[(entity, year)] = reg_type
                    for e in g.parse_employment_edges(soup):
                        # Fill the registrant side: entity pages list lobbyists,
                        # individual pages list employing entities.
                        if reg_type == 'Lobbyist Entity':
                            e['entity_name'] = entity
                        else:
                            e['lobbyist_name'] = entity
                        edges.append({'year': year, **e})
                    for cp in g.parse_client_purposes(soup):
                        purposes.append({'entity_name': entity, 'year': year, **cp})

        print(f'  [{i}/{len(batches)}] {n_pages:,} pages parsed '
              f'({len(employers):,} comp, {len(bills):,} bills, {len(campaigns):,} contrib, '
              f'{len(edges):,} edges, {len(expenses):,} exp)')

    if n_unmatched:
        print(f'NOTE: {n_unmatched:,} archived pages had no manifest match '
              '(stale links or search pages) — skipped')

    # ── Amendments: keep only the newest version of each filing ─────────────────
    n_before = (len(employers), len(bills), len(campaigns), len(expenses))
    employers, bills, campaigns, expenses = (
        [r for r in rows if r['_page'] not in superseded]
        for rows in (employers, bills, campaigns, expenses))
    n_sup = len(superseded & set(disc_period))
    print(f'Amendments: {len(superseded):,} superseded filing versions known, '
          f'{n_sup:,} of them in the processed pages; rows dropped: '
          f'{n_before[0] - len(employers):,} comp, {n_before[1] - len(bills):,} bills, '
          f'{n_before[2] - len(campaigns):,} contrib, {n_before[3] - len(expenses):,} exp')
    # In incremental mode the earlier versions' rows are already in the CSVs:
    # an amendment in this batch replaces everything its registrant reported for
    # that period. Only employers and bills carry period_end.
    replaced_periods = {disc_period[p] for p in replacing & set(disc_period)
                        if p not in superseded and disc_period[p][1]}
    for rows in (employers, bills, campaigns, expenses):
        for r in rows:
            r.pop('_page', None)

    # reg_type is normally read off the entity's own summary page. Prefer that
    # when available, but fall back to the type derived directly from the
    # disclosure page's own registrant block (_disc_reg_type) — the corrected
    # true_entity's own summary page may never have been separately visited if
    # this disclosure was only discovered via an affiliated lobbyist's page.
    for row in employers:
        disc_reg_type = row.pop('_disc_reg_type', None)
        row['reg_type'] = reg_by.get((row['entity_name'], row['year'])) or disc_reg_type

    # ── Write CSVs (dedup where a natural key exists) ───────────────────────────
    # In incremental mode, merge new rows into the existing CSV restored from GCS;
    # dedup keeps the LAST occurrence so a reparse of an amended page wins.
    def _write(rows, name, dedup=None, quote_all=False, by_period=False):
        df = pd.DataFrame(rows)
        if args.incremental:
            existing = _restore_existing(name)
            if not existing.empty:
                if by_period and replaced_periods and 'period_end' in existing.columns:
                    n0 = len(existing)
                    for entity, period_end in replaced_periods:
                        existing = g.replace_superseded_rows(existing, entity, period_end)
                    if len(existing) < n0:
                        print(f'  {name}: {n0 - len(existing):,} rows replaced by amendments')
                df = pd.concat([existing, df], ignore_index=True)
        if dedup and not df.empty:
            df = df.drop_duplicates(subset=dedup, keep='last')
        df = df.reset_index(drop=True)
        path = DATA_DIR / name
        quoting = csv.QUOTE_NONNUMERIC if quote_all else csv.QUOTE_MINIMAL
        df.to_csv(path, quoting=quoting)
        print(f'  wrote {name}: {len(df):,} rows')
        return path

    print('\nWriting CSVs...')
    paths = [
        # period_end distinguishes H1 vs H2 filings for the same client/bill
        # (year alone previously collided them — #126); year stays in the key
        # too as a defensive fallback for the rare page where period couldn't
        # be parsed. bills previously had no year in its key at all, which
        # could also collide same-bill/same-client rows across the two
        # calendar years of a single General Court session.
        # chamber is in the bills key: bill_number is a bare integer, so H2826
        # and S2826 for the same client and period would otherwise collide.
        _write(employers, 'MA_lobbying_employers.csv', dedup=g.EMPLOYERS_KEY,
               by_period=True),
        _write(bills, 'MA_lobbying_bills.csv', dedup=g.BILLS_KEY, quote_all=True,
               by_period=True),
        _write(campaigns, 'MA_lobbying_campaign_contributions.csv',
               dedup=['entity_name', 'year', 'lobbyist_name', 'recipient_name', 'date', 'amount']),
        _write(edges, 'MA_lobbying_lobbyists.csv', dedup=['lobbyist_name', 'entity_name', 'year']),
        _write(expenses, 'MA_lobbying_expenses.csv',
               dedup=['entity_name', 'year', 'expense_type', 'date', 'payee', 'amount']),
        _write(purposes, 'MA_lobbying_client_purposes.csv',
               dedup=['entity_name', 'client_name', 'year'], quote_all=True),
    ]

    if not args.no_upload:
        print('\nUploading CSVs to GCS...')
        for p in paths:
            if os.system(f'gsutil -q cp {p} {GCS_BUCKET}/{p.name}') == 0:
                print(f'  uploaded {p.name}')
            else:
                print(f'  WARNING: failed to upload {p.name}')
        # Record processed batches so the next incremental run skips them.
        # Full mode (re)writes the marker with every batch; incremental appends.
        names = {b.rsplit('/', 1)[-1] for b in batches}
        marker = (processed | names) if args.incremental else \
                 {b.rsplit('/', 1)[-1] for b in all_batches}
        _save_processed(marker)
        print(f'  updated processed-batches marker ({len(marker)} batches)')


if __name__ == '__main__':
    main()
