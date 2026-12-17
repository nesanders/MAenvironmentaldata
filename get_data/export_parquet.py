"""Export every table of AMEND.db to Parquet, for in-browser querying with DuckDB-WASM.

Usage (from get_data/):
    python export_parquet.py [AMEND.db] [out_dir]        # write files only
    python assemble_db.py                                # also calls upload_parquet()

Output layout (local and on GCS):
    parquet/<version>/<Table>.parquet   one zstd-compressed file per table
    parquet/<version>/manifest.json     table list, row counts, columns, sizes
    parquet/manifest.json               copy of the newest manifest (the entry point)

Each build goes into a new <version> folder, and its files never change after
upload, so browsers and CDNs can cache them for a long time. The top-level
manifest.json is uploaded last, with a short cache lifetime: a reader that
fetches it always gets a complete, consistent set of files.

Row groups are kept small (ROW_GROUP_SIZE) so that DuckDB-WASM, which reads
Parquet through HTTP range requests, can skip the parts of a table a query
does not need. The pandas index column ("index") and "Unnamed: 0" are dropped:
they are artifacts of to_sql/read_csv, not data.
"""
import datetime
import json
import os
import sqlite3
import subprocess
import sys

import pyarrow as pa
import pyarrow.parquet as pq

GCS_BUCKET = 'gs://openamend-data'
PUBLIC_BASE = 'https://storage.googleapis.com/openamend-data'
HIDDEN_COLS = {'index', 'Unnamed: 0'}
ROW_GROUP_SIZE = 50_000
FETCH_SIZE = 50_000
COMPRESSION = 'zstd'
KEEP_VERSIONS = 4  # newest versions always kept on GCS
ARCHIVE_MONTHS = 2  # plus the first version of every 2-month period, forever

# SQLite declared type (upper-cased) -> Arrow type. Anything else is text.
_TYPE_MAP = {
    'BIGINT': pa.int64(),
    'INTEGER': pa.int64(),
    'INT': pa.int64(),
    'FLOAT': pa.float64(),
    'REAL': pa.float64(),
    'DOUBLE': pa.float64(),
    'BOOLEAN': pa.bool_(),
}


def _arrow_type(declared):
    return _TYPE_MAP.get((declared or '').upper(), pa.string())


def _to_array(values, arrow_type):
    """Build an Arrow array, falling back to strings if SQLite's loose typing
    put a value of another type in the column (e.g. text in a FLOAT column)."""
    if arrow_type == pa.string():
        return pa.array([None if v is None else str(v) for v in values], type=pa.string())
    try:
        return pa.array(values, type=arrow_type)
    except (pa.ArrowInvalid, pa.ArrowTypeError, OverflowError):
        return None


def _table_columns(con, table):
    cols = []
    for _cid, name, declared, *_ in con.execute(f'PRAGMA table_info("{table}")'):
        if name in HIDDEN_COLS:
            continue
        cols.append((name, declared))
    return cols


def _resolve_schema(con, table, cols):
    """Arrow schema for the table. A column whose declared type does not fit all
    of its values (SQLite allows that) is exported as text, so no value is lost."""
    fields = []
    for name, declared in cols:
        t = _arrow_type(declared)
        if t != pa.string():
            bad = con.execute(
                f'SELECT COUNT(*) FROM "{table}" WHERE "{name}" IS NOT NULL '
                f'AND typeof("{name}") NOT IN ({_ok_sqlite_types(t)})').fetchone()[0]
            if bad:
                print(f'  {table}.{name}: {bad} value(s) do not fit {declared}; exporting as text')
                t = pa.string()
        fields.append(pa.field(name, t))
    return pa.schema(fields)


def _ok_sqlite_types(arrow_type):
    if arrow_type == pa.float64():
        return "'real','integer'"
    return "'integer'"  # int64 and bool (stored as 0/1)


def export_table(con, table, path):
    """Write one table to Parquet; return (rows, columns)."""
    cols = _table_columns(con, table)
    schema = _resolve_schema(con, table, cols)
    select = ', '.join(f'"{n}"' for n, _ in cols)
    cur = con.execute(f'SELECT {select} FROM "{table}"')
    rows = 0
    with pq.ParquetWriter(path, schema, compression=COMPRESSION) as writer:
        while True:
            chunk = cur.fetchmany(FETCH_SIZE)
            if not chunk:
                break
            arrays = []
            for i, field in enumerate(schema):
                values = [r[i] for r in chunk]
                if field.type == pa.bool_():
                    values = [None if v is None else bool(v) for v in values]
                arr = _to_array(values, field.type)
                if arr is None:  # checked in _resolve_schema; should not happen
                    raise ValueError(f'{table}.{field.name}: values do not fit {field.type}')
                arrays.append(arr)
            writer.write_table(pa.Table.from_arrays(arrays, schema=schema),
                               row_group_size=ROW_GROUP_SIZE)
            rows += len(chunk)
        if rows == 0:
            writer.write_table(schema.empty_table())
    return rows, [{'name': f.name, 'type': str(f.type)} for f in schema]


def export_all(db_path, out_root, version=None):
    """Export every table to out_root/<version>/; return the manifest dict."""
    version = version or datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    out_dir = os.path.join(out_root, version)
    os.makedirs(out_dir, exist_ok=True)
    con = sqlite3.connect(db_path)
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    manifest = {
        'version': version,
        'generated': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'base_url': f'{PUBLIC_BASE}/parquet/{version}/',
        'tables': {},
    }
    for table in tables:
        fname = f'{table}.parquet'
        path = os.path.join(out_dir, fname)
        rows, columns = export_table(con, table, path)
        size = os.path.getsize(path)
        manifest['tables'][table] = {'file': fname, 'rows': rows, 'bytes': size, 'columns': columns}
        print(f'  {table}: {rows:,} rows, {size / 1e6:.2f} MB')
    con.close()
    total = sum(t['bytes'] for t in manifest['tables'].values())
    manifest['total_bytes'] = total
    with open(os.path.join(out_dir, 'manifest.json'), 'w') as f:
        json.dump(manifest, f, indent=1)
    print(f'Exported {len(tables)} tables to {out_dir} ({total / 1e6:.1f} MB)')
    return manifest


def _gsutil(*args):
    subprocess.run(['gsutil', *args], check=True)


def upload_parquet(out_root, manifest):
    """Upload one export to GCS: the versioned files first, the top-level manifest last."""
    version = manifest['version']
    src = os.path.join(out_root, version)
    _gsutil('-m', '-h', 'Cache-Control:public,max-age=31536000,immutable',
            'cp', '-r', src, f'{GCS_BUCKET}/parquet/')
    _gsutil('-h', 'Cache-Control:no-cache', '-h', 'Content-Type:application/json',
            'cp', os.path.join(src, 'manifest.json'), f'{GCS_BUCKET}/parquet/manifest.json')
    print(f'Parquet export {version} uploaded; {GCS_BUCKET}/parquet/manifest.json points to it')
    prune_old_versions()


def versions_to_delete(names, keep=KEEP_VERSIONS, archive_months=ARCHIVE_MONTHS):
    """Retention policy, given version folder names ("20261217T151555Z").

    Keeps the newest `keep` versions (so a page that loaded an older manifest
    can finish its queries) and, as a permanent archive, the earliest version
    in each `archive_months`-month period (Jan-Feb, Mar-Apr, ... for 2).
    Names that are not version timestamps are never deleted."""
    parsed = []
    for name in names:
        try:
            parsed.append((datetime.datetime.strptime(name, '%Y%m%dT%H%M%SZ'), name))
        except ValueError:
            continue
    parsed.sort()
    keep_names = {name for _, name in parsed[-keep:]} if keep else set()
    seen_periods = set()
    for ts, name in parsed:
        period = (ts.year, (ts.month - 1) // archive_months)
        if period not in seen_periods:
            seen_periods.add(period)
            keep_names.add(name)
    return [name for _, name in parsed if name not in keep_names]


def prune_old_versions(keep=KEEP_VERSIONS):
    """Apply versions_to_delete() to the version folders on GCS."""
    listing = subprocess.run(['gsutil', 'ls', f'{GCS_BUCKET}/parquet/'],
                             check=True, capture_output=True, text=True).stdout.split()
    folders = {u.rstrip('/').rsplit('/', 1)[-1]: u for u in listing if u.endswith('/')}
    for name in versions_to_delete(list(folders), keep=keep):
        print(f'Deleting old Parquet export {folders[name]}')
        _gsutil('-m', '-q', 'rm', '-r', folders[name])


if __name__ == '__main__':
    db = sys.argv[1] if len(sys.argv) > 1 else 'AMEND.db'
    out = sys.argv[2] if len(sys.argv) > 2 else 'parquet'
    export_all(db, out)
