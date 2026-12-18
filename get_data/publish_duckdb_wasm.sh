#!/usr/bin/env bash
# Publish the DuckDB-WASM runtime and the extensions it loads to our bucket, so the
# site's Explorer page loads nothing from third-party hosts:
#
#   gs://openamend-data/duckdb-wasm/<DUCKDB_WASM_VERSION>/
#       duckdb-browser.mjs            ES module bundle (DuckDB-WASM + apache-arrow)
#       duckdb-{eh,mvp}.wasm          the engine (the page picks one per browser)
#       duckdb-browser-{eh,mvp}.worker.js
#   gs://openamend-data/duckdb-extensions/<DUCKDB_VERSION>/<platform>/<ext>.duckdb_extension.wasm
#
# DuckDB-WASM does not bundle the Parquet reader: it downloads it at runtime from
# extensions.duckdb.org. Pages point it at our byte-for-byte copy (signatures intact):
#   SET custom_extension_repository = 'https://storage.googleapis.com/openamend-data/duckdb-extensions';
#
# Everything is under versioned paths that never change, so it is cached for a year
# and gzip-encoded (the 34 MB engine is ~8 MB on the wire). Re-run after changing
# the versions below; the page's DUCKDB_WASM_VERSION must match.
#
# Needs node/npm and gsutil. Usage: bash publish_duckdb_wasm.sh
set -euo pipefail

DUCKDB_WASM_VERSION="${DUCKDB_WASM_VERSION:-1.32.0}"
DUCKDB_VERSION="${DUCKDB_VERSION:-v1.4.3}"   # DuckDB core inside DuckDB-WASM 1.32.0
PLATFORMS="wasm_eh wasm_mvp"
EXTENSIONS="parquet json httpfs"
BUCKET="gs://openamend-data"
CACHE="Cache-Control:public,max-age=31536000,immutable"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# --- Runtime --------------------------------------------------------------------
(
  cd "$tmp"
  npm init -y >/dev/null
  npm install --no-audit --no-fund --silent "@duckdb/duckdb-wasm@$DUCKDB_WASM_VERSION" esbuild@0.25
  echo "export * from '@duckdb/duckdb-wasm';" > entry.mjs
  mkdir -p out
  npx esbuild entry.mjs --bundle --format=esm --minify --log-level=warning --outfile=out/duckdb-browser.mjs
  dist=node_modules/@duckdb/duckdb-wasm/dist
  cp "$dist"/duckdb-eh.wasm "$dist"/duckdb-mvp.wasm \
     "$dist"/duckdb-browser-eh.worker.js "$dist"/duckdb-browser-mvp.worker.js out/
  ls -l out
)
rt="$BUCKET/duckdb-wasm/$DUCKDB_WASM_VERSION"
gsutil -m -h "$CACHE" -h "Content-Type:application/wasm" cp -Z "$tmp"/out/*.wasm "$rt/"
gsutil -m -h "$CACHE" -h "Content-Type:text/javascript" cp -Z "$tmp"/out/*.js "$tmp"/out/*.mjs "$rt/"
echo "Published DuckDB-WASM $DUCKDB_WASM_VERSION to $rt/"

# --- Extensions -----------------------------------------------------------------
for platform in $PLATFORMS; do
  for ext in $EXTENSIONS; do
    rel="$DUCKDB_VERSION/$platform/$ext.duckdb_extension.wasm"
    mkdir -p "$tmp/ext/$(dirname "$rel")"
    curl -sfL "https://extensions.duckdb.org/$rel" -o "$tmp/ext/$rel"
    echo "fetched $rel ($(stat -c %s "$tmp/ext/$rel") bytes)"
  done
done
gsutil -m -h "$CACHE" -h "Content-Type:application/wasm" \
       cp -r "$tmp/ext/$DUCKDB_VERSION" "$BUCKET/duckdb-extensions/"
echo "Mirrored extensions to $BUCKET/duckdb-extensions/$DUCKDB_VERSION/"
