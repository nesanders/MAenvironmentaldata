# Apply cors-json-amend.json to the public data bucket.
# See https://cloud.google.com/storage/docs/cross-origin
#
# "responseHeader" lets browsers send Range requests (DuckDB-WASM reads Parquet
# files on GCS a few row groups at a time) and read Content-Range / Accept-Ranges
# from the response. Without it, the CORS preflight for a Range request fails.
#
# Run from the repo root with an account that can update the bucket:
#   bash set_cors_gsutil.sh

set -e
cd "$(dirname "$0")"
gsutil cors set cors-json-amend.json gs://openamend-data
gsutil cors get gs://openamend-data
