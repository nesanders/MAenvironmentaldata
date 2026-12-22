"""Integrity checks on the meaning of the data, not just its shape.

validate_data.py answers "did the fetch work?" (columns, row counts) and stops the
weekly run if not. These checks answer "does the data make sense?": records that
stopped arriving, a source that froze, amounts that are all zero, totals counted as
items. Each compares the new CSVs with earlier periods or with a related record, so
they catch errors that no single record shows and that the fetch scripts can't see.

They warn rather than fail. Last week's published data has the same problem in
almost every case, so refusing this week's update would only make the site staler.
Warnings go to the Actions log and to one GitHub issue that is kept up to date
(see update-weekly.yml). An empty required column is the exception: publishing it
would replace good data, so validate_data.py fails on it.

    python data_checks.py [--report FILE]   print the warnings; write them as markdown
    python data_checks.py --facts           exit 1 if a facts_*.yml figure is nan/inf
"""
import argparse
import datetime
import re
import sys
from pathlib import Path

import pandas as pd

from data_corrections import is_placeholder_volume

DATA_DIR = Path(__file__).resolve().parent.parent / 'docs' / 'data'

# Newest record allowed to be this many days old before the source counts as frozen.
MAX_AGE_DAYS = {
    ('EEADP_permit.csv', 'FinalDecisionDate'): 120,
    ('EEADP_inspection.csv', 'InspectionDate'): 45,
    ('EEADP_enforcement.csv', 'EnforcementDate'): 60,
    ('EEADP_CSO.csv', 'incidentDate'): 60,
    ('MA_precipitation_daily.csv', 'date'): 21,
}
# Tables with a steady flow of records: compare a recent stretch with earlier years.
STEADY_FLOW = {
    'EEADP_inspection.csv': 'InspectionDate',
    'EEADP_enforcement.csv': 'EnforcementDate',
}
# Skip the last 60 days (reports still arriving), look at the 180 before that.
RECENT_FROM, RECENT_TO = 240, 60
MIN_SHARE_OF_USUAL = 0.7
# Dollar columns that must not be zero for a whole year of filings.
AMOUNTS = {
    'MA_lobbying_employers.csv': 'compensation',
    'MA_lobbying_lobbyists.csv': 'salary',
    'MA_lobbying_client_purposes.csv': 'amount',
    'MA_lobbying_campaign_contributions.csv': 'amount',
    'MA_lobbying_expenses.csv': 'amount',
}
SUSPICIOUS_CSO_GALLONS = 50e6
SUSPICIOUS_CSO_RATIO = 10


def _dates(series: pd.Series) -> pd.Series:
    return pd.to_datetime(series, format='mixed', errors='coerce')


def check_frozen(name, dates, today, max_age):
    newest = dates[dates <= today].max()
    if pd.isna(newest):
        return [f'{name}: no usable dates']
    age = (today - newest).days
    if age > max_age:
        return [f'{name}: newest record is {newest.date()}, {age} days old '
                f'(expected at most {max_age}); the source may have stopped updating']
    return []


def check_recent_volume(name, dates, today):
    """Fewer recent records than the same stretch of the last three years usually
    means late-filed records are being missed."""
    def count(years_back):
        shift = pd.DateOffset(years=years_back)
        return int(dates.between(today - pd.Timedelta(days=RECENT_FROM) - shift,
                                 today - pd.Timedelta(days=RECENT_TO) - shift).sum())
    now, usual = count(0), sorted(count(y) for y in (1, 2, 3))[1]
    if now < MIN_SHARE_OF_USUAL * usual:
        start = (today - pd.Timedelta(days=RECENT_FROM)).date()
        end = (today - pd.Timedelta(days=RECENT_TO)).date()
        return [f'{name}: {now:,} records dated {start} to {end}, against {usual:,} in a '
                f'usual year; late-filed records may be missing']
    return []


def check_cso(df, today):
    out = []
    dates = _dates(df['incidentDate'])
    window = dates.between(today - pd.Timedelta(days=RECENT_FROM),
                           today - pd.Timedelta(days=RECENT_TO))
    kinds = df.loc[window, 'reporterClass'].value_counts()
    public = int(kinds.get('Public Notification Report', 0))
    verified = int(kinds.get('Verified Data Report', 0))
    if public >= 50 and verified < MIN_SHARE_OF_USUAL * public:
        out.append(f'EEADP_CSO.csv: {verified} verified reports for {public} public notifications '
                   f'{RECENT_TO}-{RECENT_FROM} days ago (normally about one each); verified reports '
                   f'are filed weeks later and may be missing')
    # New very large volumes that are out of line with the operator's own history
    vol = pd.to_numeric(df['volumnOfEvent'], errors='coerce')
    vol = vol.mask(is_placeholder_volume(vol))
    fresh = _dates(df['submittedDate']) >= today - pd.Timedelta(days=RECENT_TO)
    for idx in df.index[fresh & (vol > SUSPICIOUS_CSO_GALLONS)]:
        row = df.loc[idx]
        earlier = vol[(df['permiteeId'] == row['permiteeId']) & ~fresh].max()
        if pd.isna(earlier) or vol[idx] > SUSPICIOUS_CSO_RATIO * earlier:
            out.append(f"EEADP_CSO.csv: incident {row['incidentNumber']} ({row['permiteeName']}) "
                       f'reports {vol[idx]:,.0f} gallons, far above that operator\'s earlier maximum')
    return out


def check_zero_years(name, df, col):
    """A year with many rows whose amounts sum to zero was read before the filings
    were in, or its column was not parsed."""
    amounts = pd.to_numeric(df[col], errors='coerce').fillna(0)
    by_year = amounts.groupby(df['year']).agg(['size', 'sum'])
    bad = by_year[(by_year['size'] >= 100) & (by_year['sum'] == 0)]
    return [f'{name}: all {int(r["size"]):,} rows for {int(y)} have a {col} of zero'
            for y, r in bad.iterrows()]


def check_expense_totals(name, df):
    """Rows with neither a date nor a payee, labeled "Total ..." or not at all, are the
    portal's subtotals. (Filers also type "N/A" for both on real expenses.)"""
    unlabeled = df['description'].isna() | df['description'].astype(str).str.startswith('Total ')
    n = int((df['date'].isna() & df['payee'].isna() & unlabeled).sum())
    return [f'{name}: {n:,} rows are subtotals, which double-counts expenses; '
            f'run the "Rebuild lobbying CSVs" workflow'] if n else []


def run_checks(data_dir=DATA_DIR, today=None) -> list[str]:
    today = pd.Timestamp(today or datetime.date.today())
    frames = {}

    def load(name):
        if name not in frames:
            path = Path(data_dir) / name
            frames[name] = pd.read_csv(path, low_memory=False) if path.exists() else None
        return frames[name]

    out = []
    for (name, col), max_age in MAX_AGE_DAYS.items():
        if load(name) is not None:
            out += check_frozen(name, _dates(load(name)[col]), today, max_age)
    for name, col in STEADY_FLOW.items():
        if load(name) is not None:
            out += check_recent_volume(name, _dates(load(name)[col]), today)
    if load('EEADP_CSO.csv') is not None:
        out += check_cso(load('EEADP_CSO.csv'), today)
    for name, col in AMOUNTS.items():
        if load(name) is not None:
            out += check_zero_years(name, load(name), col)
    if load('MA_lobbying_expenses.csv') is not None:
        out += check_expense_totals('MA_lobbying_expenses.csv', load('MA_lobbying_expenses.csv'))
    return out


def bad_facts(data_dir=DATA_DIR) -> list[str]:
    """Figures quoted in page text (facts_*.yml) that are nan or infinite."""
    return [f'{path.name}: {line.strip()}'
            for path in sorted(Path(data_dir).glob('facts_*.yml'))
            for line in path.read_text().splitlines()
            if re.search(r':\s*[-+.]*(nan|inf)\b', line, re.IGNORECASE)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--report', help='write the warnings to this markdown file')
    parser.add_argument('--facts', action='store_true', help='only check facts_*.yml')
    args = parser.parse_args()

    if args.facts:
        bad = bad_facts()
        for b in bad:
            print(f'::error::Not a number in published text: {b}')
        sys.exit(1 if bad else 0)

    warnings = run_checks()
    for w in warnings:
        print(f'::warning title=Data integrity::{w}')
    print(f'{len(warnings)} data integrity warnings')
    if args.report:
        Path(args.report).write_text(''.join(f'- {w}\n' for w in warnings))


if __name__ == '__main__':
    main()
