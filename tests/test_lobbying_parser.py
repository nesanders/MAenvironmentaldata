"""Tests for the MA lobbying portal parsers (get_data/get_MA_lobbying.py) and
the archive reparse (get_data/reparse_lobbying_archive.py).

The portal's HTML has four format eras (legacy A 2005-2008, legacy B 2009-2013,
hybrid 2014-2018, modern 2019+), and the parsers are what silently breaks when
the portal changes. These tests parse saved pages in tests/fixtures/lobbying/
(see the README there for where each came from).

Expected compensation totals and bill counts for the six era pages match
MAPLE's independent parser (codeforboston/maple, lobbying-scraper), which was
checked against the portal by hand.
"""
import gzip
import os
import shutil
import sys
import tarfile
from pathlib import Path

import pytest

pd = pytest.importorskip("pandas")
bs4 = pytest.importorskip("bs4")

GET_DATA = Path(__file__).resolve().parent.parent / "get_data"
sys.path.insert(0, str(GET_DATA))
import get_MA_lobbying as g  # noqa: E402
import reparse_lobbying_archive as rp  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures" / "lobbying"


def _html(name: str) -> str:
    with gzip.open(FIXTURES / f"{name}.html.gz", "rt", encoding="utf-8") as fh:
        return fh.read()


def _soup(name: str):
    return bs4.BeautifulSoup(_html(name), "html.parser")


def _comp_total(detail) -> float:
    return sum(c["amount"] or 0 for c in detail["compensation"])


# ── Disclosure pages, one per era ────────────────────────────────────────────

# (fixture, year, registrant, period_end, comp total, n bills)
DISCLOSURES = [
    # Legacy A: no per-client breakdown; one row carries the entity's total.
    ("2007e", 2007, "Ventry Associates, LLP", "2007-06-30", 112_500.00, 2),
    ("2011e", 2011, "ML Strategies, LLC", "2011-06-30", 641_242.59, 4),
    ("2011i", 2011, "Aaron Judd Agulnek", "2011-06-30", 18_518.00, 0),
    ("2016e", 2016, "Murphy Donoghue Partners", "2016-06-30", 990_473.57, 1357),
    ("2024e", 2024, "21c, LLC", "2024-06-30", 57_500.00, 22),
    ("2024i", 2024, "Ventry Associates, LLP", "2024-12-31", 547_600.15, 135),
]


@pytest.mark.parametrize("fix,year,registrant,period_end,comp,n_bills", DISCLOSURES)
def test_disclosure_per_era(fix, year, registrant, period_end, comp, n_bills):
    d = g.parse_disclosure_detail(_soup(f"{fix}_disc"), year)
    assert d["registrant_name"] == registrant
    assert d["period_end"] == period_end
    assert _comp_total(d) == pytest.approx(comp, abs=0.01)
    assert len(d["bills"]) == n_bills


@pytest.mark.parametrize("fix,year", [(c[0], c[1]) for c in DISCLOSURES])
def test_no_total_rows_as_clients(fix, year):
    d = g.parse_disclosure_detail(_soup(f"{fix}_disc"), year)
    names = [c["client_name"].strip().lower() for c in d["compensation"]]
    assert not [n for n in names if n == "total" or n.startswith("total ")]


@pytest.mark.parametrize("fix,year", [(c[0], c[1]) for c in DISCLOSURES])
def test_bill_rows_have_chamber_and_court(fix, year):
    d = g.parse_disclosure_detail(_soup(f"{fix}_disc"), year)
    for b in d["bills"]:
        assert b["general_court"] == g._year_to_general_court(year)
        if b["bill_number"] is not None:
            assert b["chamber"], b


# ── Summary pages and amendments ─────────────────────────────────────────────

# (fixture, registrant, year, reg_type, current filings, superseded versions)
SUMMARIES = [
    ("2007e", "Ventry Associates, LLP", 2007, "Lobbyist Entity", 2, 0),
    ("2011e", "ML Strategies, LLC", 2011, "Lobbyist Entity", 2, 5),
    ("2011i", "Aaron Judd Agulnek", 2011, "Lobbyist", 2, 2),
    ("2016e", "Murphy Donoghue Partners", 2016, "Lobbyist Entity", 2, 0),
    ("2024e", "21c, LLC", 2024, "Lobbyist Entity", 2, 0),
    ("2024i", "Anthony Arthur Abdelahad", 2024, "Lobbyist", 2, 0),
    ("2020e_amended", "Burke Strategies", 2020, "Lobbyist Entity", 2, 1),
]


@pytest.mark.parametrize("fix,name,year,reg_type,n_current,n_superseded", SUMMARIES)
def test_summary(fix, name, year, reg_type, n_current, n_superseded):
    m = g.parse_summary(_soup(f"{fix}_summ"))
    assert (m["entity_name"], m["year"], m["reg_type"]) == (name, year, reg_type)
    assert len(m["disclosure_urls"]) == n_current
    assert len(m["superseded"]) == n_superseded
    assert all("CompleteDisclosure" in u for u in m["disclosure_urls"])
    # Every superseded version points at a current one, never at itself.
    assert set(m["superseded"].values()) <= set(m["disclosure_urls"])
    assert not set(m["superseded"]) & set(m["disclosure_urls"])


def test_summary_keeps_newest_amendment():
    """2011e lists, per period: amendments newest first, then the original."""
    soup = _soup("2011e_summ")
    links = [(a.get_text(" ", strip=True), a["href"]) for a in soup.find_all("a", href=True)
             if "CompleteDisclosure" in a["href"]]
    labels = [t.split(" 1/")[0].split(" 7/")[0] for t, _ in links]
    assert labels[0].startswith("Report amendment") and labels[2].startswith("View disclosure")
    m = g.parse_summary(soup)
    full = [g.BASE_URL + h if not h.startswith("http") else h for _, h in links]
    # H1 2011: amendment of 1/12/2012 replaces the 7/15/2011 one and the original.
    assert m["disclosure_urls"] == [full[0], full[3]]
    assert m["superseded"] == {full[1]: full[0], full[2]: full[0],
                               full[4]: full[3], full[5]: full[3], full[6]: full[3]}


def _summary_html(links):
    rows = "".join(f'<a href="CompleteDisclosure.aspx?sysvalue={v}">{t}</a>' for t, v in links)
    return bs4.BeautifulSoup(f"<html><body>{rows}</body></html>", "html.parser")


def test_current_disclosures_edge_cases():
    orig = "View disclosure reporting details filed for the period 1/1/2020-6/30/2020"
    soup = _summary_html([
        ("Report amendment 8/1/2020", "a2"),
        ("Report amendment 8/1/2020", "a2"),  # same link twice
        ("Report amendment 7/20/2020", "a1"),
        (orig, "o1"),
        (orig.replace("1/1/2020-6/30/2020", "7/1/2020-12/31/2020"), "o2"),
        ("Report amendment 2/1/2021", "stray"),  # no original after it: kept
    ])
    urls, sup = g._current_disclosures(soup)
    u = lambda v: g.BASE_URL + f"CompleteDisclosure.aspx?sysvalue={v}"  # noqa: E731
    assert urls == [u("a2"), u("o2"), u("stray")]
    assert sup == {u("a1"): u("a2"), u("o1"): u("a2")}


def test_amendment_pages_restate_the_whole_filing():
    """The 2020 amendment changes one client's amount; both pages cover the same
    registrant and period, so the amendment must replace the original."""
    old = g.parse_disclosure_detail(_soup("2020e_amended_disc_original"), 2020)
    new = g.parse_disclosure_detail(_soup("2020e_amended_disc_amendment"), 2020)
    assert (old["registrant_name"], old["period_end"]) == (new["registrant_name"], new["period_end"])
    assert _comp_total(old) == pytest.approx(99_500)
    assert _comp_total(new) == pytest.approx(102_000)
    amounts = {c["client_name"]: c["amount"] for c in new["compensation"]}
    assert amounts["Penn National Gaming, Inc."] == 15_000


def test_replace_superseded_rows():
    df = pd.DataFrame([
        {"entity_name": "A", "period_end": "2020-06-30", "client_name": "x"},
        {"entity_name": "A", "period_end": "2020-12-31", "client_name": "x"},
        {"entity_name": "B", "period_end": "2020-06-30", "client_name": "x"},
    ])
    out = g.replace_superseded_rows(df, "A", "2020-06-30")
    assert list(zip(out.entity_name, out.period_end)) == [("A", "2020-12-31"), ("B", "2020-06-30")]
    # No parsed period: leave everything to the dedup key.
    assert len(g.replace_superseded_rows(df, "A", None)) == 3


def test_bills_key_separates_chambers():
    rows = pd.DataFrame([
        {"entity_name": "A", "client_name": "c", "chamber": c, "bill_number": 2826,
         "general_court": 191, "year": 2020, "period_end": "2020-06-30"}
        for c in ("House Bill", "Senate Bill")
    ])
    assert len(rows.drop_duplicates(subset=g.BILLS_KEY)) == 2


# ── Expense tables: the portal's total row is a checksum, not an expense ──────

@pytest.mark.parametrize("fix,total", [("2011e_disc", 207_375.00), ("2016e_disc", 213_378.00),
                                       ("2020e_amended_disc_amendment", 11_241.25)])
def test_expenses_leave_out_the_total_row(fix, total):
    soup = _soup(fix)
    items = g.parse_expenses(soup)
    assert items and all(i["date"] or i["payee"] for i in items)
    assert sum(i["amount"] for i in items) == pytest.approx(total)
    assert g.expense_total_mismatches(soup) == []


def _expense_table(rows):
    body = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return bs4.BeautifulSoup(f'<table id="x_grdvMETExpenses_0">{body}</table>', "html.parser")


def test_unlabelled_total_row_and_mismatch():
    """2005-2009 pages leave the total's label blank; a missed row shows up as a
    difference from the portal's total."""
    ok = _expense_table([["2/16/05", "Travel", "R. Rio", "$271.25"], ["", "", "", "$271.25"]])
    assert [i["amount"] for i in g.parse_expenses(ok)] == [271.25]
    assert g.expense_total_mismatches(ok) == []
    short = _expense_table([["2/16/05", "Travel", "R. Rio", "$271.25"], ["", "", "", "$300.00"]])
    assert g.expense_total_mismatches(short) == [("meals_entertainment_travel", 271.25, 300.0)]


# ── Archive reparse: supersession end to end ─────────────────────────────────

SUMM_URL = "https://www.sec.state.ma.us/LobbyistPublicSearch/Summary.aspx?test=burke2020"


@pytest.fixture()
def archive(tmp_path, monkeypatch):
    """A one-batch archive holding the 2020 summary page and both versions of
    its amended H1 filing, plus a links CSV that maps them."""
    m = g.parse_summary(_soup("2020e_amended_summ"))
    (old_url, new_url), = m["superseded"].items()
    pages = {SUMM_URL: "2020e_amended_summ",
             old_url: "2020e_amended_disc_original",
             new_url: "2020e_amended_disc_amendment"}

    def make_batch(urls, name):
        src = tmp_path / f"src_{name}" / "MA_lobbying_raw_html"
        src.mkdir(parents=True)
        for url in urls:
            (src / f"{rp._sha1(url)}.html").write_text(_html(pages[url]), encoding="utf-8")
        batches = tmp_path / "batches"
        batches.mkdir(exist_ok=True)
        with tarfile.open(batches / f"raw_html_batch_{name}.tar.gz", "w:gz") as tf:
            tf.add(src, arcname="MA_lobbying_raw_html")
        return batches

    data = tmp_path / "docs" / "data"
    data.mkdir(parents=True)
    work = tmp_path / "get_data"
    work.mkdir()
    pd.DataFrame([
        {"entity_name": "Burke Strategies", "year": 2020, "summary_url": SUMM_URL,
         "disc_url": u, "last_checked": "2020-08-01"} for u in (old_url, new_url)
    ]).to_csv(data / "MA_lobbying_summary_links.csv", index=False)
    monkeypatch.setattr(rp, "DATA_DIR", data)
    monkeypatch.setattr(rp, "LINKS_PATH", data / "MA_lobbying_summary_links.csv")
    monkeypatch.chdir(work)
    return {"make_batch": make_batch, "data": data, "old": old_url, "new": new_url,
            "summ": SUMM_URL}


def _penn(data):
    emp = pd.read_csv(data / "MA_lobbying_employers.csv", index_col=0)
    return sorted(emp.loc[emp.client_name.eq("Penn National Gaming, Inc."), "compensation"])


def test_reparse_full_drops_superseded_versions(archive, monkeypatch):
    batches = archive["make_batch"]([archive["summ"], archive["old"], archive["new"]], "a")
    monkeypatch.setattr(sys, "argv", ["rp", "--batches-dir", str(batches)])
    rp.main()
    assert _penn(archive["data"]) == [15_000]
    emp = pd.read_csv(archive["data"] / "MA_lobbying_employers.csv", index_col=0)
    assert emp.compensation.sum() == pytest.approx(102_000)


def test_reparse_incremental_replaces_amended_period(archive, monkeypatch):
    """The original is already in the CSVs; a new batch brings the amendment."""
    data = archive["data"]
    old = g.parse_disclosure_detail(_soup("2020e_amended_disc_original"), 2020)
    existing = pd.DataFrame([
        {"entity_name": old["registrant_name"], "client_name": c["client_name"], "year": 2020,
         "period_end": old["period_end"], "compensation": c["amount"], "reg_type": "Lobbyist Entity"}
        for c in old["compensation"]
    ] + [{"entity_name": "Someone Else", "client_name": "Penn National Gaming, Inc.", "year": 2020,
          "period_end": old["period_end"], "compensation": 1.0, "reg_type": "Lobbyist"}])
    stash = data.parent / "stash"
    stash.mkdir()
    existing.to_csv(stash / "MA_lobbying_employers.csv")

    def restore(name):
        src = stash / name
        if not src.exists():
            return pd.DataFrame()
        shutil.copy(src, data / name)
        return pd.read_csv(src, index_col=0)

    monkeypatch.setattr(rp, "_restore_existing", restore)
    monkeypatch.setattr(rp, "_load_processed", lambda: set())
    batches = archive["make_batch"]([archive["summ"], archive["new"]], "b")
    monkeypatch.setattr(sys, "argv", ["rp", "--incremental", "--batches-dir", str(batches)])
    rp.main()
    # Burke's own H1 rows are replaced; another registrant's row is untouched.
    assert _penn(data) == [1.0, 15_000]


def test_reparse_uses_the_newest_copy_of_a_page(archive, monkeypatch):
    """Summary pages are re-archived all through a filing window. The first copy
    predates the filings and shows $0 salaries; the newest one must win."""
    import re
    page = _html("2020e_amended_summ")
    edges = g.parse_employment_edges(_soup("2020e_amended_summ"))
    assert sum(e["salary"] or 0 for e in edges) > 0
    before_filing = re.sub(r"\$[\d,]+\.\d\d", "$0.00", page)
    batches = archive["data"].parent / "copies"
    batches.mkdir()
    name = f"{rp._sha1(archive['summ'])}.html"
    for stamp, html in (("20200706", before_filing), ("20200920", page)):
        src = batches / stamp
        src.mkdir()
        (src / name).write_text(html, encoding="utf-8")
        with tarfile.open(batches / f"raw_html_batch_{stamp}.tar.gz", "w:gz") as tf:
            tf.add(src, arcname="MA_lobbying_raw_html")
    monkeypatch.setattr(sys, "argv", ["rp", "--batches-dir", str(batches)])
    rp.main()
    out = pd.read_csv(archive["data"] / "MA_lobbying_lobbyists.csv", index_col=0)
    assert out.salary.sum() == pytest.approx(sum(e["salary"] or 0 for e in edges))


def test_rebaseline_records_lower_counts_but_not_empty_files(tmp_path, monkeypatch):
    """After a deliberate rebuild, fewer rows is correct; a nearly empty file is not."""
    import validate_data as vd
    stats = tmp_path / "data_stats.yml"
    stats.write_text("x.csv: 50\nMA_lobbying_expenses.csv: 81991\n")
    monkeypatch.setattr(vd, "DATA_DIR", tmp_path)
    monkeypatch.setattr(vd, "STATS_FILE", stats)
    monkeypatch.setattr(vd, "DATASETS", {"MA_lobbying_expenses.csv": []})
    csv_file = tmp_path / "MA_lobbying_expenses.csv"
    csv_file.write_text("a\n" + "1\n" * 1500)
    vd.rebaseline("MA_lobbying_")
    assert vd.load_stats() == {"x.csv": {"rows": 50}, "MA_lobbying_expenses.csv": {"rows": 1500}}
    csv_file.write_text("a\n1\n")
    with pytest.raises(SystemExit):
        vd.rebaseline("MA_lobbying_")
