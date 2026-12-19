#!/usr/bin/env bash
#
# Audits integration test coverage: every tests/integration/**/*.test.ts file
# must be claimed by a local batch (run-integration-tests.sh), a CI matrix job
# (.github/workflows/ci.yml), or a documented exclusion below.
#
# Exit 0 with a summary when every file is covered; exit 1 and list the
# uncovered files otherwise (e.g. for a pre-commit hook or CI gate).
#
# See docs/integration-test-coverage.md for the reasoning behind the batch
# and CI groupings, and docs/analysis/integration-test-coverage.md for the
# fuller architectural writeup this script formalizes.

set -euo pipefail
cd "$(dirname "$0")/.."

# `comm` needs its input in the order it compares in. Byte order for `sort` and `comm` alike: under a UTF-8 locale the two
# disagree with some coreutils builds (plugin.test.ts and plugin-tls.test.ts), and an orphan is then not listed.
export LC_ALL=C

# Test files that intentionally never run in CI (self-skip locally, or write
# real external side effects) — kept in sync with the reasons documented in
# docs/integration-test-coverage.md.
EXCLUSIONS="tests/integration/tools/copilot-provider.test.ts
tests/integration/workflows/kb-gitknowledgesource-sync.test.ts"

RUN_SCRIPT=tests/integration/infrastructure/run-integration-tests.sh

all_tests=$(find tests/integration -name '*.test.ts' -type f | sort)

# Test file paths on the BATCH_* line(s) read from stdin. A BATCH_* line lists one
# or more file paths, space-separated, inside a single-quoted '%'-delimited field.
batch_line_files() {
  grep -oE "tests/integration/[^'%]+\.test\.ts" | tr ' ' '\n' | grep -v '^$' | sort -u || true
}

# Local batches: every BATCH_* line in run-integration-tests.sh.
batch_files=$(grep '^BATCH_' "$RUN_SCRIPT" | batch_line_files)

# Files of the one batch a `--batch <name>` matrix entry selects. The name becomes its
# BATCH_<NAME> variable the way run-integration-tests.sh's parse_batch_config() does it
# (upper-cased, dashes to underscores). Returns 1, printing nothing, when the name is
# empty or not a plausible batch name, or when no such line exists.
files_of_batch() {
  local name="$1" var line
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || return 1
  var="BATCH_$(echo "$name" | tr '[:lower:]-' '[:upper:]_')"
  line=$(grep "^${var}=" "$RUN_SCRIPT") || return 1
  echo "$line" | batch_line_files
}

# CI matrix: each `tests:` value is a space-separated list of either
#   - a filename stem (no .test.ts suffix, no directory), expanded to whichever
#     file(s) it matches by substring, since some CI jobs intentionally cover a
#     locally-split pair (e.g. "intent-edge-cases" -> ...-1.test.ts + ...-2.test.ts), or
#     a `<stem>.test` word, which is the file(s) whose name ends that way (e.g. "plugin.test"), or
#   - `--batch <name>`, a reference to the local batch of that name (for example a
#     shard: `--batch intent-a`). Its files are the BATCH_<NAME> line's files; the
#     name is NOT used as a filename filter, and a name with no BATCH_<NAME> line
#     fails the audit.
matrix_tests=$(yq '.jobs.integration-test.strategy.matrix.include[].tests' .github/workflows/ci.yml)
ci_stems=""
matrix_batch_files=""
unknown_batches=""
while IFS= read -r entry; do
  read -r -a tokens <<< "$entry"
  i=0
  while [ "$i" -lt "${#tokens[@]}" ]; do
    token="${tokens[$i]}"
    if [ "$token" = "--batch" ]; then
      i=$((i + 1))
      name="${tokens[$i]:-}"
      if files=$(files_of_batch "$name"); then
        matrix_batch_files=$(printf '%s\n%s' "$matrix_batch_files" "$files")
      else
        expected="BATCH_$(echo "$name" | tr '[:lower:]-' '[:upper:]_')="
        unknown_batches=$(printf '%s\n  --batch %s   (no %s line in %s)' "$unknown_batches" "${name:-<no name>}" "$expected" "$RUN_SCRIPT")
      fi
    else
      ci_stems=$(printf '%s\n%s' "$ci_stems" "$token")
    fi
    i=$((i + 1))
  done
done <<< "$matrix_tests"

ci_files=$(for pattern in $ci_stems; do
  # A word that ends in `.test` is the end of a file name: `plugin.test` is plugin.test.ts and not plugin-tls.test.ts,
  # as vitest's substring filter reads it.
  if [[ "$pattern" == *.test ]]; then
    find tests/integration -name "*${pattern}.ts"
  else
    find tests/integration -name "*${pattern}*.test.ts"
  fi
done | sort -u)

covered=$(printf '%s\n%s\n%s\n%s\n' "$batch_files" "$matrix_batch_files" "$ci_files" "$EXCLUSIONS" | sort -u)
orphans=$(comm -23 <(echo "$all_tests") <(echo "$covered"))

failed=0

if [ -n "$unknown_batches" ]; then
  echo "ERROR: CI matrix entries select a local batch that is not defined:"
  echo "$unknown_batches" | sed '/^$/d'
  echo ""
  echo "Fix the \`--batch\` name in the entry's \`tests:\` value in .github/workflows/ci.yml, or"
  echo "add the missing BATCH_* line to $RUN_SCRIPT."
  failed=1
fi

if [ -n "$orphans" ]; then
  [ "$failed" -eq 0 ] || echo ""
  echo "ERROR: Orphaned integration tests (not in any local batch, CI matrix job, or documented exclusion):"
  echo "$orphans"
  echo ""
  echo "Add the file to a BATCH_* entry in tests/integration/infrastructure/run-integration-tests.sh,"
  echo "a matrix job in .github/workflows/ci.yml, or the EXCLUSIONS list in this script (with a reason"
  echo "recorded in docs/integration-test-coverage.md)."
  failed=1
fi

if [ "$failed" -ne 0 ]; then
  exit 1
fi

echo "All integration tests are covered ($(echo "$all_tests" | wc -l | tr -d ' ') files)."
exit 0
