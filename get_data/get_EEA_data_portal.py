"""Query the MA EEA Enterprise Data Portal for permit, facility, inspection, enforcement,
and drinking-water records.

Portal home: http://eeaonline.eea.state.ma.us/portal#!/home

Queries five tables via the DataLake REST API using paginated GET requests.  Results are
written to CSV files under docs/data/.  The large drinkingWater table (>200 MB) is also
uploaded to GCS; an annualized summary is kept locally.

HTTP requests use a session with automatic retries (5 attempts, exponential backoff) to
tolerate transient 5xx / 429 errors from the portal.  Note: 500 is excluded from the
retry list because the API returns 500 to signal "no records match filter" rather than
as a genuine server error — retrying would just waste time.

CSO data is handled separately in get_eea_dp_cso.py because it uses a different API.

Full and incremental fetches
----------------------------
permit, facility, inspection and enforcement are fetched in full every time (one or two
requests each). drinkingWater (~3.9 million rows) is fetched incrementally: rows dated in
the last DRINKING_WATER_WINDOW_DAYS are re-fetched with FromCollectedDate and replace the
cached rows for that stretch.

Records arrive late: a lab result or inspection is often published weeks after its date.
Between April and December 2026 this script fetched only records dated after the newest
one it already had, and so never saw late ones (about three quarters of that period's
drinking-water results, a third of its inspections). Never go back to a "newest date"
cutoff. As a backstop, the merged row count is compared with the API's own total, and a
shortfall triggers a full fetch (also available with --full).

The API returns HTTP 500 instead of an empty list when a date filter matches zero records.
For a filtered request that is treated as "no matching records"; for a full one it is an error.

drinkingWater GCS flow
----------------------
Because the full drinkingWater CSV lives only in GCS (too large to commit), the incremental
flow is: gsutil cp (download) → replace the recent window → gsutil cp (re-upload).  If the download
fails (first run or GCS unavailable), we fall back to a full API fetch.

Outputs (per table, e.g. 'permit'):
  ../docs/data/EEADP_permit.csv         — full table
  ../docs/data/EEADP_permit_sample.csv  — 10-row sample
  gs://openamend-data/EEADP_drinkingWater.csv — full drinking water table (GCS only)
  ../docs/data/EEADP_drinkingWater_annual.csv — annualized summary
  ../docs/data/ts_update_EEADP.yml      — timestamp of last run
"""

import argparse
import os
import datetime
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
import pandas as pd
import numpy as np

##########################
## API parameters
##########################

API_ROOT = 'https://eeaonline.eea.state.ma.us/EEA/DataLake/V1.0/DataLakeAPI/'
API_TABLES = ['permit', 'facility', 'inspection', 'enforcement', 'drinkingWater']

DRINKING_WATER_FILTER = 'FromCollectedDate'
DRINKING_WATER_DATE = 'CollectedDate'
DRINKING_WATER_WINDOW_DAYS = 730
# Refetched window may be this much smaller than the cached one before we refuse it
MAX_WINDOW_SHRINK = 0.05
# Merged table may be this much smaller than the API's total before a full refetch
MAX_SHORTFALL = 0.001

##########################
## Function definitions
##########################

REQ_HEADER = {
	'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/113.0.0.0 Safari/537.36',
	'Referer': 'https://eeaonline.eea.state.ma.us/Portal/',
}

def _make_session() -> requests.Session:
	"""Return a requests Session with automatic retries on transient errors.

	500 is intentionally excluded from status_forcelist: this API returns 500
	to mean "no records match filter", so retrying wastes time.
	"""
	session = requests.Session()
	retry = Retry(
		total=5,
		backoff_factor=2,
		status_forcelist=[429, 502, 503, 504],
	)
	session.mount('http://', HTTPAdapter(max_retries=retry))
	session.mount('https://', HTTPAdapter(max_retries=retry))
	return session


def _total_count(session: requests.Session, table_name: str, filter_qs: str = '') -> int | None:
	"""Number of rows the API holds for a table, or None if it gives no count."""
	r = session.get(API_ROOT + table_name + '?_end=1&_start=0' + filter_qs,
					headers=REQ_HEADER, timeout=120)
	if not r.ok or 'TotalCount' not in r.json():
		return None
	return r.json()['TotalCount']


def query_iterate(table_name: str, req_size: int = 100000, verbose: bool = True,
				  filter_param: str | None = None, filter_val: str | None = None) -> pd.DataFrame:
	"""Query the EEA DataLake API, returning the full (or date-filtered) table.

	Args:
		table_name:   DataLake table name (e.g. 'drinkingWater')
		req_size:     Rows per paginated request
		verbose:      Print progress
		filter_param: Optional date-filter query param name (e.g. 'FromCollectedDate')
		filter_val:   Optional date-filter value in YYYY-MM-DD format

	Returns:
		DataFrame of matching rows, or empty DataFrame when filter matches nothing.
	"""
	session = _make_session()

	filter_qs = f'&{filter_param}={filter_val}' if filter_param and filter_val else ''
	mode = f'filtered {filter_param}={filter_val}' if filter_qs else 'full'
	print(f'{table_name}: {mode} fetch')

	table_size = _total_count(session, table_name, filter_qs)
	if not table_size:
		if not filter_qs:
			raise RuntimeError(f'{table_name}: the API returned no row count for the full table')
		print(f'  {table_name}: no records match filter; returning empty')
		return pd.DataFrame()
	print(f'  {table_name}: {table_size:,} rows to fetch')

	if table_size < req_size:
		req_bins = [0, table_size]
	else:
		req_bins = list(np.arange(0, table_size + req_size, req_size))

	dfs = []
	for i in range(len(req_bins) - 1):
		if verbose:
			print(f'{table_name}: request {i + 1} of {len(req_bins) - 1}')
		url = (API_ROOT + table_name
			   + f'?_end={req_bins[i+1]}&_start={req_bins[i]}' + filter_qs)
		r = session.get(url, headers=REQ_HEADER, timeout=180)
		r.raise_for_status()
		dfs.append(pd.DataFrame(r.json()['Items']))

	result = pd.concat(dfs, ignore_index=True)
	if len(result) < table_size:
		raise RuntimeError(f'{table_name}: got {len(result):,} of {table_size:,} rows')
	return result


def merge_window(cached: pd.DataFrame, fresh: pd.DataFrame, date_col: str,
				 start: pd.Timestamp) -> pd.DataFrame:
	"""Replace cached rows dated on or after start with the freshly fetched ones.

	Cached rows with no usable date are kept: a date filter never returns them.
	"""
	cached, fresh = cached.copy(), fresh.copy()
	# One dtype for both, or the CSV gets mixed date formats that fail to parse later
	cached[date_col] = pd.to_datetime(cached[date_col], format='mixed', errors='coerce')
	if not fresh.empty:
		fresh[date_col] = pd.to_datetime(fresh[date_col], format='ISO8601', errors='coerce')
	in_window = cached[date_col] >= start
	if len(fresh) < (1 - MAX_WINDOW_SHRINK) * in_window.sum():
		raise RuntimeError(f'Refetch since {start.date()} returned {len(fresh):,} rows, but '
						   f'{in_window.sum():,} are cached; keeping the cached table')
	return pd.concat([cached[~in_window], fresh], ignore_index=True)


def fetch_drinking_water(cache_path: str | None, full: bool = False) -> pd.DataFrame:
	"""Return the drinkingWater table: cache plus a refetched recent window, or a
	full fetch if there is no cache, full is set, or the merged table is short."""
	table = 'drinkingWater'
	if full or cache_path is None:
		return query_iterate(table)
	start = pd.Timestamp(datetime.date.today() - datetime.timedelta(days=DRINKING_WATER_WINDOW_DAYS))
	cached = pd.read_csv(cache_path, low_memory=False)
	fresh = query_iterate(table, filter_param=DRINKING_WATER_FILTER,
						  filter_val=start.strftime('%Y-%m-%d'))
	merged = merge_window(cached, fresh, DRINKING_WATER_DATE, start)
	print(f'  {table}: {len(cached):,} cached rows -> {len(merged):,} after refetching since {start.date()}')
	total = _total_count(_make_session(), table)
	if total and len(merged) < (1 - MAX_SHORTFALL) * total:
		print(f'::warning::{table}: {len(merged):,} rows, but the API has {total:,}; fetching in full')
		return query_iterate(table)
	return merged


def main():
	"""Query for data, persist it, and report the update."""

	parser = argparse.ArgumentParser()
	parser.add_argument('--full', action='store_true',
						help='Fetch drinkingWater in full instead of the recent window')
	args = parser.parse_args()

	table_data = {tab: query_iterate(tab) for tab in API_TABLES if tab != 'drinkingWater'}

	# --- drinkingWater: GCS cache + refetched window ---
	dw_local = 'EEADP_drinkingWater.csv'
	gcs_path = f'gs://openamend-data/{dw_local}'
	cache_path = None
	if not args.full:
		print('drinkingWater: downloading existing data from GCS...')
		if os.system(f'gsutil cp {gcs_path} {dw_local}') == 0 and os.path.exists(dw_local):
			cache_path = dw_local
		else:
			print('  drinkingWater: GCS download failed; running full fetch')
	table_data['drinkingWater'] = fetch_drinking_water(cache_path, args.full)

	# --- Write outputs ---
	for tab in API_TABLES:
		df = table_data[tab]
		df.sample(n=min(10, len(df))).to_csv(f'../docs/data/EEADP_{tab}_sample.csv', index=False)

		if tab != 'drinkingWater':
			df.to_csv(f'../docs/data/EEADP_{tab}.csv', index=False)
		else:
			df.to_csv(dw_local, encoding='utf-8', index=False)
			os.system(f'gsutil cp {dw_local} {gcs_path}')

			# Annualized summary
			df['CollectedDate'] = pd.to_datetime(df['CollectedDate'], errors='coerce')
			df['Year'] = df['CollectedDate'].dt.year
			df_annual = df.groupby(['Year', 'PWSName', 'ContaminantGroup', 'RaworFinished']).agg(
				{'Result': pd.Series.count})
			df_annual.to_csv('../docs/data/EEADP_drinkingWater_annual.csv', index=True)
			df_annual.sample(n=min(10, len(df_annual))).to_csv(
				'../docs/data/EEADP_drinkingWater_annual_sample.csv', index=True)

	# Archive PDF help files
	os.system('wget http://eeaonline.eea.state.ma.us/Portal/documents/General%20Query%20Search%20FAQs.pdf')
	os.system('mv "General Query Search FAQs.pdf" ../docs/assets/PDFs/EEADP_FAQ.pdf')
	os.system('wget http://eeaonline.eea.state.ma.us/Portal/documents/Terms%20and%20Definitions%20for%20EEA.pdf')
	os.system('mv "Terms and Definitions for EEA.pdf" ../docs/assets/PDFs/EEADP_Definitions.pdf')

	with open('../docs/data/ts_update_EEADP.yml', 'w') as f:
		f.write('updated: ' + str(datetime.datetime.now()).split('.')[0] + '\n')


if __name__ == '__main__':
	main()
