"""Tests for get_data/export_parquet.py (SQLite -> Parquet for DuckDB-WASM)."""
import json
import os
import sqlite3
import sys

import pytest

pa = pytest.importorskip("pyarrow")
pq = pytest.importorskip("pyarrow.parquet")

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "get_data"))
import export_parquet  # noqa: E402


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "t.db"
    con = sqlite3.connect(path)
    con.executescript("""
        CREATE TABLE "Typed" ("index" BIGINT, n BIGINT, x FLOAT, flag BOOLEAN, s TEXT, "Unnamed: 0" BIGINT);
        INSERT INTO "Typed" VALUES (0, 1, 1.5, 1, 'a', 0), (1, NULL, 2, 0, NULL, 1), (2, 3, NULL, NULL, '7', 2);
        CREATE TABLE "Loose" (v FLOAT, t TEXT);
        INSERT INTO "Loose" VALUES (1.0, 5), ('n/a', 'b');
        CREATE TABLE "Empty" (a BIGINT, b TEXT);
    """)
    con.commit()
    con.close()
    return str(path)


def test_export_all(db, tmp_path):
    out = tmp_path / "pq"
    m = export_parquet.export_all(db, str(out), version="v1")
    d = out / "v1"
    assert json.loads((d / "manifest.json").read_text()) == m
    assert set(m["tables"]) == {"Typed", "Loose", "Empty"}
    assert m["base_url"].endswith("/parquet/v1/")
    assert m["total_bytes"] == sum(t["bytes"] for t in m["tables"].values())

    typed = pq.read_table(d / "Typed.parquet")
    # pandas index columns are dropped
    assert typed.column_names == ["n", "x", "flag", "s"]
    assert typed.schema.field("n").type == pa.int64()
    assert typed.schema.field("x").type == pa.float64()
    assert typed.schema.field("flag").type == pa.bool_()
    assert typed.column("n").to_pylist() == [1, None, 3]
    assert typed.column("x").to_pylist() == [1.5, 2.0, None]
    assert typed.column("flag").to_pylist() == [True, False, None]
    assert typed.column("s").to_pylist() == ["a", None, "7"]
    assert m["tables"]["Typed"]["rows"] == 3


def test_loose_values_fall_back_to_text(db, tmp_path):
    """SQLite lets a FLOAT column hold text; the column becomes text, nothing is lost."""
    export_parquet.export_all(db, str(tmp_path), version="v1")
    loose = pq.read_table(tmp_path / "v1" / "Loose.parquet")
    assert loose.schema.field("v").type == pa.string()
    assert loose.column("v").to_pylist() == ["1.0", "n/a"]
    assert loose.column("t").to_pylist() == ["5", "b"]


def test_empty_table(db, tmp_path):
    m = export_parquet.export_all(db, str(tmp_path), version="v1")
    empty = pq.read_table(tmp_path / "v1" / "Empty.parquet")
    assert empty.num_rows == 0 and empty.column_names == ["a", "b"]
    assert m["tables"]["Empty"]["rows"] == 0


def test_row_groups_are_bounded(tmp_path, monkeypatch):
    monkeypatch.setattr(export_parquet, "ROW_GROUP_SIZE", 10)
    monkeypatch.setattr(export_parquet, "FETCH_SIZE", 25)
    path = tmp_path / "big.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE big (i BIGINT)")
    con.executemany("INSERT INTO big VALUES (?)", [(i,) for i in range(55)])
    con.commit()
    con.close()
    export_parquet.export_all(str(path), str(tmp_path), version="v1")
    f = pq.ParquetFile(tmp_path / "v1" / "big.parquet")
    assert f.metadata.num_rows == 55
    assert max(f.metadata.row_group(i).num_rows for i in range(f.metadata.num_row_groups)) <= 10


def test_retention_keeps_newest_and_one_per_two_months():
    # Weekly builds, Jan 2027 through mid-May 2027
    import datetime
    start = datetime.datetime(2027, 1, 4, 6, 0, 0)
    names = [(start + datetime.timedelta(weeks=i)).strftime("%Y%m%dT%H%M%SZ") for i in range(19)]
    deleted = set(export_parquet.versions_to_delete(names + ["manifest.json", "junk"], keep=4))
    kept = sorted(set(names) - deleted)
    # newest 4 always kept
    assert set(names[-4:]) <= set(kept)
    # first build of Jan-Feb and of Mar-Apr kept; May-Jun's first is among the newest 4
    assert "20270104T060000Z" in kept
    assert "20270301T060000Z" in kept
    assert len(kept) == 6
    # anything that is not a version timestamp is never touched
    assert "manifest.json" not in deleted and "junk" not in deleted


def test_retention_five_years_of_weekly_builds():
    import datetime
    start = datetime.datetime(2027, 1, 4, 6, 0, 0)
    names = [(start + datetime.timedelta(weeks=i)).strftime("%Y%m%dT%H%M%SZ") for i in range(5 * 52)]
    kept = len(names) - len(export_parquet.versions_to_delete(names, keep=4))
    assert kept == 30 + 4  # 30 two-month archives (5 years x 6) + the 4 newest
