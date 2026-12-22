"""Tests for the integrity checks, the DB-build corrections and the EEA fetches.
All offline: the fetch tests run against a fake API."""
import os
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'get_data'))

import data_checks as dc  # noqa: E402
import data_corrections as fix  # noqa: E402
import get_EEA_data_portal as eea  # noqa: E402
import get_eea_dp_cso as cso  # noqa: E402

TODAY = pd.Timestamp('2026-12-21')


def _cso_rows(**cols):
    base = {'volumnOfEvent': 1000.0, 'rainfallData': 1.0, 'latitude': 42.3, 'longitude': -71.1}
    n = len(next(iter(cols.values())))
    return pd.DataFrame({**{k: [v] * n for k, v in base.items()}, **cols})


# ── Corrections ───────────────────────────────────────────────────────────────

def test_clean_cso_blanks_only_impossible_values():
    df = _cso_rows(volumnOfEvent=[999999999, 391220000, 99999, None],
                   rainfallData=[35.52, 0, 17.9, None],
                   latitude=[42.3, 42.6, 42.3, None], longitude=[-71.1, 70.6, -71.1, None])
    out = fix.clean_cso(df)
    assert out.volumnOfEvent.isna().tolist() == [True, False, False, True]
    assert out.rainfallData.isna().tolist() == [True, False, False, True]
    assert out.latitude.isna().tolist() == [False, True, False, True]
    assert '999999999' in out.dataCorrections[0] and '35.52' in out.dataCorrections[0]
    assert out.dataCorrections[2:].isna().all()
    assert df.volumnOfEvent[0] == 999999999, 'input must not change'


@pytest.mark.parametrize('raw,want', [
    ('2/15/05', '02/15/2005'), ('12-1-09', '12/01/2009'),
    ('02/15/2005', '02/15/2005'), ('', ''), (None, None)])
def test_four_digit_year(raw, want):
    assert fix.four_digit_year(raw) == want


# ── Checks ────────────────────────────────────────────────────────────────────

def test_frozen_source():
    dates = pd.Series(pd.to_datetime(['2026-04-08', '2031-01-01']))  # future typo ignored
    assert 'newest record is 2026-04-08' in dc.check_frozen('f', dates, TODAY, 120)[0]
    assert dc.check_frozen('f', dates, TODAY, 400) == []


def test_recent_volume_catches_missed_late_records():
    days = pd.Series(pd.date_range('2023-01-01', TODAY))
    assert dc.check_recent_volume('f', days, TODAY) == []
    recent = days > TODAY - pd.Timedelta(days=dc.RECENT_FROM)
    assert dc.check_recent_volume('f', days[~recent | (days.dt.day % 2 == 0)], TODAY)


def _cso_reports(n_public, n_verified, **extra):
    n = n_public + n_verified
    return pd.DataFrame({
        'incidentNumber': range(n), 'permiteeId': 'A', 'permiteeName': 'CITY',
        'incidentDate': '2026-08-01', 'submittedDate': '2026-08-20', 'volumnOfEvent': 1000.0,
        'reporterClass': ['Public Notification Report'] * n_public + ['Verified Data Report'] * n_verified,
        **extra})


def test_cso_missing_verified_reports():
    assert dc.check_cso(_cso_reports(100, 95), TODAY) == []
    assert '20 verified reports' in dc.check_cso(_cso_reports(100, 20), TODAY)[0]


def test_cso_new_outlier_is_reported_once_recent():
    df = _cso_reports(100, 100)
    df.loc[199, ['volumnOfEvent', 'submittedDate']] = [391e6, '2026-12-10']
    assert 'incident 199' in dc.check_cso(df, TODAY)[0]
    df.loc[199, 'submittedDate'] = '2026-09-01'  # old news: don't repeat it forever
    assert dc.check_cso(df, TODAY) == []


def test_zero_years_and_expense_subtotals():
    df = pd.DataFrame({'year': [2025] * 100 + [2026] * 100, 'salary': [5.0] * 100 + [0.0] * 100})
    assert dc.check_zero_years('f', df, 'salary') == ['f: all 100 rows for 2026 have a salary of zero']
    ex = pd.DataFrame({'date': ['1/1/2020', None, None, None], 'payee': ['X', None, None, None],
                       'description': ['Rent', 'Total amount', None, '10% of overhead']})
    assert '2 rows are subtotals' in dc.check_expense_totals('f', ex)[0]


def test_run_checks_on_committed_data():
    """The committed files still have every column the checks read."""
    assert isinstance(dc.run_checks(), list)


def test_bad_facts(tmp_path):
    (tmp_path / 'facts_a.yml').write_text('cor: nan\nok: 3\nname: nancy\ninfo: inflated\n')
    assert dc.bad_facts(tmp_path) == ['facts_a.yml: cor: nan']


# ── Fetches ───────────────────────────────────────────────────────────────────

class FakeAPI:
    """Session stand-in: `reply(url, params)` returns the JSON body."""
    def __init__(self, reply):
        self.reply = reply

    def get(self, url, params=None, **_):
        body = self.reply(url, params)
        return type('R', (), {'ok': True, 'status_code': 200, 'json': lambda s: body,
                              'raise_for_status': lambda s: None})()


def _cso_api(rows, claimed):
    def reply(_url, params):
        size, page = 2, params['pageNumber']
        return {'results': rows[(page - 1) * size:page * size],
                'pageCount': -(-len(rows) // size), 'rowCount': claimed}
    return FakeAPI(reply)


def test_cso_fetches_every_page_and_rejects_a_short_result():
    rows = [{'incidentId': str(i)} for i in range(5)]
    assert len(cso.run_query(_cso_api(rows, 5))) == 5
    with pytest.raises(RuntimeError, match='returned 5'):
        cso.run_query(_cso_api(rows, 6))


def _cached():
    return pd.DataFrame({'Id': [1, 2, 3, 4],
                         'CollectedDate': ['2020-01-01', None, '2026-05-01', '2026-06-01']})


def test_window_merge_picks_up_late_records():
    """Id 5 is dated before the newest cached row; the old fetch never saw it."""
    fresh = pd.DataFrame({'Id': [3, 4, 5], 'CollectedDate': ['2026-05-01', '2026-06-01', '2026-05-15']})
    out = eea.merge_window(_cached(), fresh, 'CollectedDate', pd.Timestamp('2025-01-01'))
    assert sorted(out.Id) == [1, 2, 3, 4, 5]  # 2 has no date and is kept
    with pytest.raises(RuntimeError, match='keeping the cached table'):
        eea.merge_window(_cached(), fresh.head(1), 'CollectedDate', pd.Timestamp('2025-01-01'))


def test_drinking_water_falls_back_to_full_fetch_when_short(tmp_path, monkeypatch):
    path = tmp_path / 'dw.csv'
    _cached().to_csv(path, index=False)
    window = pd.DataFrame({'Id': [3, 4], 'CollectedDate': ['2026-05-01', '2026-06-01']})
    everything = pd.DataFrame({'Id': range(10), 'CollectedDate': '2026-05-01'})
    monkeypatch.setattr(eea, 'query_iterate',
                        lambda t, filter_param=None, **k: window if filter_param else everything)
    monkeypatch.setattr(eea, '_total_count', lambda *a: 4)
    assert len(eea.fetch_drinking_water(str(path))) == 4
    monkeypatch.setattr(eea, '_total_count', lambda *a: 10)
    assert len(eea.fetch_drinking_water(str(path))) == 10
