"""Column types of the Parquet export, worked out from AMEND.db (SQLite).

Shared by export_parquet.py, which writes the Parquet files, and
generate_semantic_context.py, which tells the Ask AI model the column types it
will see in DuckDB. Needs only sqlite3, so the context generator does not
depend on pyarrow.
"""

HIDDEN_COLS = {'index', 'Unnamed: 0'}

# SQLite declared type (upper-cased) -> DuckDB/Parquet type. Anything else is text.
DECLARED_TO_DUCKDB = {
    'BIGINT': 'BIGINT',
    'INTEGER': 'BIGINT',
    'INT': 'BIGINT',
    'FLOAT': 'DOUBLE',
    'REAL': 'DOUBLE',
    'DOUBLE': 'DOUBLE',
    'BOOLEAN': 'BOOLEAN',
}

# SQLite typeof() values that fit each non-text type.
_FITTING_SQLITE_TYPES = {
    'DOUBLE': "'real','integer'",
    'BIGINT': "'integer'",
    'BOOLEAN': "'integer'",  # stored as 0/1
}


def column_types(con, table, verbose=False):
    """[(column, DuckDB type)] for a table, without the pandas index columns.

    A column whose declared type does not fit all of its values (SQLite allows
    that, e.g. text in a FLOAT column) is VARCHAR, so no value is lost.
    """
    out = []
    for _cid, name, declared, *_ in con.execute(f'PRAGMA table_info("{table}")'):
        if name in HIDDEN_COLS:
            continue
        t = DECLARED_TO_DUCKDB.get((declared or '').upper(), 'VARCHAR')
        if t != 'VARCHAR':
            bad = con.execute(
                f'SELECT COUNT(*) FROM "{table}" WHERE "{name}" IS NOT NULL '
                f'AND typeof("{name}") NOT IN ({_FITTING_SQLITE_TYPES[t]})').fetchone()[0]
            if bad:
                if verbose:
                    print(f'  {table}.{name}: {bad} value(s) do not fit {declared}; exporting as text')
                t = 'VARCHAR'
        out.append((name, t))
    return out
