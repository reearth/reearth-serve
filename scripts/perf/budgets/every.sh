#!/usr/bin/env bash
# Runs `run.ts` with the given flag on both runtimes, and on Workers with an external directory.
set -uo pipefail
cd "$(dirname "$0")/../../.."
status=0
for how in "--runtime node" "--runtime workers" "--runtime workers --directory"; do
  # shellcheck disable=SC2086
  npm run --silent perf:budgets -- $how "$1" || status=1
done
exit $status
