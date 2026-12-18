#!/usr/bin/env bash
# Build docs/assets/codemirror-sql.min.js, the SQL editor used by the
# Data Explorer (docs/data/sql_demo.html). It bundles CodeMirror 6 with the SQL
# language (highlighting + table/column autocomplete) into one script that sets
# window.AMENDCodeMirror. The output is committed; re-run this only to upgrade.
#
#   bash get_data/build_codemirror_bundle.sh      (from the repo root; needs node + npm)
set -euo pipefail

CODEMIRROR_VERSION=6.0.2
LANG_SQL_VERSION=6.10.0
ESBUILD_VERSION=0.25

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/docs/assets/codemirror-sql.min.js"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cd "$WORK"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund \
  "codemirror@$CODEMIRROR_VERSION" "@codemirror/lang-sql@$LANG_SQL_VERSION" "esbuild@$ESBUILD_VERSION"

cat > entry.js <<'EOF'
import { EditorView, basicSetup } from 'codemirror';
import { keymap } from '@codemirror/view';
import { Compartment, Prec } from '@codemirror/state';
import { sql, PostgreSQL } from '@codemirror/lang-sql';
window.AMENDCodeMirror = { EditorView, basicSetup, keymap, Compartment, Prec, sql, PostgreSQL };
EOF

mkdir -p "$(dirname "$OUT")"
{
  echo "/* CodeMirror $CODEMIRROR_VERSION + @codemirror/lang-sql $LANG_SQL_VERSION (MIT). Built by get_data/build_codemirror_bundle.sh. */"
  npx esbuild entry.js --bundle --minify --format=iife --legal-comments=none
} > "$OUT"
echo "Wrote $OUT ($(wc -c < "$OUT") bytes)"
