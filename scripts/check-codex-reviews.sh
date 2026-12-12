#!/usr/bin/env bash
# Quickly reports active cross-agent review requests assigned to a reviewer
# (defaults to codex). Used both for a single detection wait (Bash
# run_in_background, poll until the target file drops out of this script's
# output) and for a persistent watch for incoming requests (Monitor tool,
# `check-codex-reviews.sh claude` to see what's assigned to Claude) -- see
# "Cross-agent review detection" in AGENTS.md.
set -euo pipefail

reviewer_filter="${1:-codex}"

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "Not inside a git worktree" >&2
  exit 1
}

active_dir="$repo_root/.agent-reviews/active"
if [[ ! -d "$active_dir" ]]; then
  echo "No active review queue found."
  exit 0
fi

found=0
while IFS= read -r -d '' file; do
  reviewer="$(awk -F': ' '$1 == "reviewer" { print $2; exit }' "$file")"
  [[ "$reviewer" == "$reviewer_filter" ]] || continue

  # A request with a response and no open/accepted/needs-info findings has
  # already been handled; leave it quiet while it remains in the active
  # directory awaiting archival.
  if grep -q '^## Review Response' "$file" &&
    ! grep -Eq '\[(OPEN|NEEDS_INFO|ACCEPTED)\]' "$file" &&
    grep -q 'No actionable findings\|\[RESOLVED\]\|\[CLOSED\]' "$file"; then
    continue
  fi

  branch="$(awk -F': ' '$1 == "branch" { print $2; exit }' "$file")"
  created="$(awk -F': ' '$1 == "created" { print $2; exit }' "$file")"
  printf '%s | branch=%s | created=%s\n' "${file#"$repo_root"/}" "$branch" "$created"
  found=1
done < <(find "$active_dir" -maxdepth 1 -type f -name '*.md' -print0 | sort -z)

if (( found == 0 )); then
  echo "No active review requests assigned to $reviewer_filter."
fi
