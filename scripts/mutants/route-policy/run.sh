#!/usr/bin/env bash
# Applies each patch here to a copy of the repository. Each "kills:" line names
# a test file, a test name pattern, and after " -- " the assertion message the
# mutant must fail with; a mutant that passes, or fails any other way, survives.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
root=$(pwd)
dir=scripts/mutants/route-policy
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run_test() {
  (cd "$1" && NO_COLOR=1 FORCE_COLOR=0 npm run --silent test -- "$2" -t "$3" 2>&1)
}

kills() {
  sed -n 's/^kills: //p' "$@"
}

while IFS= read -r line; do
  spec=${line%% -- *}
  output=$(run_test "$root" "${spec%% *}" "${spec#* }") ||
    { echo "baseline: ${spec#* } fails without a mutant" >&2; exit 1; }
  grep -qE 'Tests +[0-9]+ passed' <<<"$output" ||
    { echo "baseline: ${spec#* } matches no test" >&2; exit 1; }
done < <(kills "$dir"/*.patch | sort -u)

status=0
for patch in "$dir"/*.patch; do
  name=$(basename "$patch" .patch)
  work="$tmp/$name"
  mkdir -p "$work"
  git ls-files -z | rsync -a --from0 --files-from=- "$root/" "$work/"
  ln -s "$root/node_modules" "$work/node_modules"
  (cd "$work" && git apply "$root/$patch")
  while IFS= read -r line; do
    spec=${line%% -- *}
    message=${line#* -- }
    if output=$(run_test "$work" "${spec%% *}" "${spec#* }"); then
      echo "SURVIVED $name: ${spec#* } passed"
      status=1
    elif grep -qF -- "$message" <<<"$output"; then
      echo "killed   $name: $message"
    else
      echo "SURVIVED $name: failed without \"$message\""
      status=1
    fi
  done < <(kills "$patch")
done
exit $status
