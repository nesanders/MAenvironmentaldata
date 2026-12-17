#!/usr/bin/env bash
# Mirror the DuckDB-WASM extensions the site needs to gs://openamend-data/duckdb-extensions/
#
# DuckDB-WASM (since ~1.29) does not bundle the Parquet reader: it downloads it at
# runtime from extensions.duckdb.org. Serving a byte-for-byte copy from our bucket
# removes that third-party runtime dependency. The page points DuckDB at the copy:
#
#   SET custom_extension_repository = 'https://storage.googleapis.com/openamend-data/duckdb-extensions';
#
# The files keep DuckDB's signatures, so signature checking stays on. Re-run when
# the site's pinned DuckDB-WASM version (and with it DUCKDB_VERSION) changes.
#
# Usage: DUCKDB_VERSION=v1.4.3 bash mirror_duckdb_extensions.sh
set -euo pipefail

DUCKDB_VERSION="${DUCKDB_VERSION:-v1.4.3}"   # DuckDB core version in @duckdb/duckdb-wasm 1.32.0
PLATFORMS="wasm_eh wasm_mvp"                  # the builds DuckDB-WASM picks between
EXTENSIONS="parquet json"
DEST="gs://openamend-data/duckdb-extensions"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for platform in $PLATFORMS; do
  for ext in $EXTENSIONS; do
    rel="$DUCKDB_VERSION/$platform/$ext.duckdb_extension.wasm"
    mkdir -p "$tmp/$(dirname "$rel")"
    curl -sfL "https://extensions.duckdb.org/$rel" -o "$tmp/$rel"
    echo "fetched $rel ($(stat -c %s "$tmp/$rel") bytes)"
  done
done
# Versioned paths never change content, so they can be cached for a year.
gsutil -m -h "Cache-Control:public,max-age=31536000,immutable" \
       -h "Content-Type:application/wasm" \
       cp -r "$tmp/$DUCKDB_VERSION" "$DEST/"
echo "Mirrored to $DEST/$DUCKDB_VERSION/"
