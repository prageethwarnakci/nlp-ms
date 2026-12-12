#!/usr/bin/env bash
# Links this worktree's .agent-reviews to the primary worktree's
# .agent-exchange/reviews directory, so Claude Code and Codex can read/edit
# the same cross-agent review files immediately even when each runs in a
# separate worktree (see "Cross-Agent Review Protocol" in AGENTS.md).
set -euo pipefail

if ! command -v git >/dev/null 2>&1; then
  echo "git is required" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required (used to compute the relative symlink target)" >&2
  exit 1
fi

current_worktree_root="$(git rev-parse --show-toplevel)"

# The primary worktree is the first entry `git worktree list` reports.
# Use substr (not $2) so a path containing spaces isn't truncated.
primary_worktree_root="$(
  git worktree list --porcelain |
    awk 'index($0, "worktree ") == 1 { print substr($0, 10); exit }'
)"

if [[ -z "$primary_worktree_root" ]]; then
  echo "Could not determine the primary worktree via 'git worktree list'" >&2
  exit 1
fi

target_dir="$primary_worktree_root/.agent-exchange/reviews"
mkdir -p "$target_dir/active" "$target_dir/archive"

link_path="$current_worktree_root/.agent-reviews"

# Every worktree (including the primary one) gets the same .agent-reviews
# entry point, so the documented workflow ("write to .agent-reviews/active/")
# works uniformly regardless of which worktree an agent is running in.
if [[ -L "$link_path" ]]; then
  # Already a symlink -- refresh it in case the worktree moved.
  rm "$link_path"
elif [[ -e "$link_path" ]]; then
  echo "Refusing to overwrite $link_path -- it exists and is not a symlink this script manages." >&2
  exit 1
fi

relative_target="$(python3 -c "import os,sys; print(os.path.relpath(sys.argv[1], sys.argv[2]))" "$target_dir" "$current_worktree_root")"

ln -s "$relative_target" "$link_path"
echo "Linked $link_path -> $relative_target"
