#!/usr/bin/env bash
# Applies each patch here to a copy of the repository and requires the test on
# its "kills:" line (a file, then a test name pattern) to fail. A surviving
# mutant fails the run.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
root=$(pwd)
dir=scripts/mutants/route-policy
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run_test() {
  (cd "$1" && npm run --silent test -- "$2" -t "$3" >/dev/null 2>&1)
}

while read -r file pattern; do
  run_test "$root" "$file" "$pattern" ||
    { echo "baseline: $pattern fails without a mutant" >&2; exit 1; }
done < <(sed -n 's/^kills: //p' "$dir"/*.patch | sort -u)

status=0
for patch in "$dir"/*.patch; do
  name=$(basename "$patch" .patch)
  work="$tmp/$name"
  mkdir -p "$work"
  git ls-files -z | rsync -a --from0 --files-from=- "$root/" "$work/"
  ln -s "$root/node_modules" "$work/node_modules"
  (cd "$work" && git apply "$root/$patch")
  # A mutant that breaks loading the app would fail every probe and prove nothing.
  run_test "$work" core/route-policy.test.ts "route policy snapshot" ||
    { echo "$name: the app no longer loads with this mutant" >&2; exit 1; }
  while read -r file pattern; do
    if run_test "$work" "$file" "$pattern"; then
      echo "SURVIVED $name: $pattern passed"
      status=1
    else
      echo "killed   $name: $pattern"
    fi
  done < <(sed -n 's/^kills: //p' "$patch")
done
exit $status
