#!/usr/bin/env bash
# Applies each patch here to a copy of the archive extractor and requires every
# test named on its "kills:" lines to fail. A surviving mutant, or a patch with
# no "kills:" lines, fails the run.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
root=$(pwd)
module=container/archive-extractor
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

while read -r pattern; do
  (cd "$module" && go test -count=1 -run "$pattern" . >/dev/null) ||
    { echo "baseline: $pattern fails without a mutant" >&2; exit 1; }
done < <(sed -n 's/^kills: //p' scripts/mutants/*.patch | sort -u)

status=0
for patch in scripts/mutants/*.patch; do
  name=$(basename "$patch" .patch)
  grep -q '^kills: ' "$patch" || { echo "NO KILLS $name: declares no kills: lines"; status=1; continue; }
  work="$tmp/$name"
  mkdir -p "$work/$(dirname "$module")"
  cp -R "$module" "$work/$module"
  # Without them a test that reads fixtures fails for any mutant.
  mkdir -p "$work/scripts"
  cp -R scripts/fixtures "$work/scripts/"
  (cd "$work" && git apply "$root/$patch")
  # A mutant that does not compile would fail every test and prove nothing.
  (cd "$work/$module" && go test -count=1 -run '^$' . >/dev/null)
  while read -r pattern; do
    if (cd "$work/$module" && go test -count=1 -run "$pattern" . >/dev/null 2>&1); then
      echo "SURVIVED $name: $pattern passed"
      status=1
    else
      echo "killed   $name: $pattern"
    fi
  done < <(sed -n 's/^kills: //p' "$patch")
done
exit $status
