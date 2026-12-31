#!/usr/bin/env bash
# Print what docs/openapi.json breaks for clients since the given commit, one finding per line.
# Needs jq and oasdiff 1.46.0. OASDIFF can name the program.
set -euo pipefail

base="${1:?Usage: scripts/openapi-findings.sh <base commit>}"
if [[ $(git ls-tree HEAD docs/openapi.json) != 100* ]]; then
  echo 'docs/openapi.json must be a regular file in the last commit.' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git show "$base:docs/openapi.json" > "$work/base.json"

# Exit 1 means findings only when oasdiff produced a nonempty report.
rc=0
"${OASDIFF:-oasdiff}" breaking --config .oasdiff.yaml --allow-external-refs=false --format json \
  "$work/base.json" docs/openapi.json > "$work/report.json" || rc=$?
jq -se --argjson rc "$rc" '
  length == 1 and (.[0] | type == "array" and ($rc == 0 or ($rc == 1 and length > 0)))
' "$work/report.json" > /dev/null

# Markdown ends a line at a carriage return, so a name with one could leave the code block of the summary.
{
  jq -r '.[] | "[\(.id)] \(.operation // "") \(.path // "") \(.text)"' "$work/report.json"
  node --experimental-strip-types scripts/openapi-changes.ts "$work/base.json" docs/openapi.json
} | tr '\r' ' '
