#!/usr/bin/env bash
# Runs `run.ts` with the given flag on both runtimes, and on Workers with an external directory.
# A check also compares the processor time of the Worker and its size with their limits.
set -uo pipefail
cd "$(dirname "$0")/../../.."
status=0
for how in "--runtime node" "--runtime workers" "--runtime workers --directory"; do
  # shellcheck disable=SC2086
  npm run --silent perf:budgets -- $how "$1" || status=1
done
if [ "$1" = --check ]; then
  npm run --silent perf:cpu -- --runs 10 || status=1
  if built=$(npm run --silent build 2>&1); then
    npm run --silent perf:size || status=1
  else
    echo "$built" >&2
    status=1
  fi
fi
exit $status
