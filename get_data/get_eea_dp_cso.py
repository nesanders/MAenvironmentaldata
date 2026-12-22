"""Query the Combined Sewer Overflow (CSO) data from the EEA data portal.

Returns data on CSO discharge events and stores it as a CSV table.

We do this separately from `get_EEA_data_portal.py` because, while the CSO data is also
from the EEA Data Portal, it uses a distinct API endpoint (CSOAPI) with different
pagination and auth requirements.

Key implementation notes:
  - The CSOAPI requires a Referer header matching the portal page; bare requests
    return HTTP 500.  The REQ_HEADER below must be kept in sync with the portal URL.
  - The API is 1-indexed (pageNumber starts at 1, not 0).
  - Timestamps are ISO 8601 but may or may not include milliseconds; use format='ISO8601'.
  - The API returns a lowercase 'year' column; we drop it to avoid a case-insensitive
    name collision with our added 'Year' column when writing to SQLite.

Every run fetches the whole table (about 20 requests) and checks it against the API's own
rowCount. "Verified Data Reports" are filed about 25 days after the incident, some more
than a year later, so fetching only what is newer than the newest incident misses most of
them: that is what this script did from April to December 2026.

Example API URL:
  https://eeaonline.eea.state.ma.us/dep/CSOAPI/api/Incident/GetIncidentsBySearchFields/
    ?pageNumber=1&pageSize=1000

Outputs:
  ../docs/data/EEADP_CSO.csv         — full CSO incident table
  ../docs/data/EEADP_CSO_sample.csv  — 10-row random sample
  ../docs/data/ts_update_EEADP_CSO.yml — timestamp of last run
"""

import datetime

import pandas as pd
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

PAGE_SIZE = 1000

PORTAL_URL = 'https://eeaonline.eea.state.ma.us/portal/dep/cso-data-portal/'
API_BASE_URL = 'https://eeaonline.eea.state.ma.us/dep/CSOAPI/api/Incident/GetIncidentsBySearchFields/'

REQ_HEADER = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': PORTAL_URL,
    'Origin': 'https://eeaonline.eea.state.ma.us',
    'Accept': 'application/json, text/plain, */*',
}


def _make_session() -> requests.Session:
    session = requests.Session()
    retry = Retry(total=5, backoff_factor=2, status_forcelist=[429, 500, 502, 503, 504])
    session.mount('https://', HTTPAdapter(max_retries=retry))
    return session


def update_query_time():
    """Update the yml file that indicates the time of last query."""
    with open('../docs/data/ts_update_EEADP_CSO.yml', 'w') as f:
        f.write('updated: ' + str(datetime.datetime.now()).split('.')[0] + '\n')


def run_query(session: requests.Session) -> pd.DataFrame:
    """Fetch every report. Raises if any page fails or the result is incomplete, so a
    partial download never replaces the published table."""
    rows: list[dict] = []
    page = 1  # CSOAPI is 1-indexed
    while True:
        r = session.get(API_BASE_URL, headers=REQ_HEADER, timeout=120,
                        params={'pageSize': PAGE_SIZE, 'pageNumber': page})
        r.raise_for_status()
        body = r.json()
        rows.extend(body['results'])
        print(f"Page {page} of {body['pageCount']}: {len(rows):,} of {body['rowCount']:,} reports")
        if page >= body['pageCount']:
            break
        page += 1
    df = pd.DataFrame(rows)
    if df.empty:
        raise RuntimeError('CSO API returned no reports')
    df = df.drop_duplicates(subset='incidentId', keep='last').reset_index(drop=True)
    if len(df) < body['rowCount']:
        raise RuntimeError(f"CSO API reports {body['rowCount']:,} rows but returned {len(df):,}")
    return df


def _parse_dates(df: pd.DataFrame) -> pd.DataFrame:
    df['incidentDate'] = pd.to_datetime(df['incidentDate'], format='ISO8601')
    df['submittedDate'] = pd.to_datetime(df['submittedDate'], format='ISO8601')
    # API already returns a lowercase 'year' column; drop it before adding 'Year'
    # to avoid duplicate column names (case-insensitive collision in SQLite).
    df.drop(columns=[c for c in df.columns if c.lower() == 'year'], inplace=True)
    df['Year'] = df['incidentDate'].apply(lambda x: x.year)
    return df


def write_data(df: pd.DataFrame):
    """Write data to a local table for integration with AMEND."""
    print('Writing out queried data')
    # incidentDate is always midnight in the API (time-of-day lives in the
    # separate incidentTime field); when an incremental batch of new rows is
    # ALL exactly midnight, pandas' to_csv formats that batch as bare
    # "YYYY-MM-DD" (no time) while older rows in the same file keep
    # "YYYY-MM-DD HH:MM:SS" — a genuinely mixed-format column that later
    # breaks a plain pd.to_datetime() re-parse (ValueError: time data
    # "YYYY-MM-DD" doesn't match format "%Y-%m-%d %H:%M:%S"). Format both
    # date columns to an explicit, uniform string before writing so every
    # row is unambiguous regardless of pandas' internal formatting.
    out = df.copy()
    for col in ('incidentDate', 'submittedDate'):
        # format='mixed': the incoming column may itself be a mix of raw CSV
        # strings and real Timestamp objects (e.g. if a caller skipped parsing
        # on load) — infer per-element rather than assuming one format.
        out[col] = pd.to_datetime(out[col], format='mixed').dt.strftime('%Y-%m-%d %H:%M:%S')
    out.to_csv('../docs/data/EEADP_CSO.csv', index=True)
    out.sample(n=10).to_csv('../docs/data/EEADP_CSO_sample.csv', index=False)


def main():
    all_data = _parse_dates(run_query(_make_session()))
    write_data(all_data)
    update_query_time()


if __name__ == '__main__':
    main()
