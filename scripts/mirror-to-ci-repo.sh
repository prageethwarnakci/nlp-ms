#!/usr/bin/env bash
#
# Publishes what CI needs of this repository to the CI mirror repository (GitHub issue #570).
# .github/workflows/mirror.yml runs it on every push to main or an agent branch, so the mirror can run
# CI for a branch within seconds of the push; the daily schedule there repairs any drift.
#
# The mirror is PUBLIC (a public repository gets free runner minutes), so it is not a copy of this
# repository. For each branch `main` and `agent/*` the script publishes ONE snapshot commit with:
#   - no history: the commit has no parent, and no other commit is pushed;
#   - the tree of the branch's tip minus the paths in scripts/mirror-rules/exclude.txt;
#   - text files masked by the rules in scripts/mirror-rules/redactions.txt;
#   - the submodule pointer, file modes and binary files unchanged;
#   - a fixed author and committer, the source commit's date, and the message
#     "Source-Commit: <sha>": the same input gives the same commit SHA, so a repeated run pushes
#     nothing, and scripts/post-mirror-ci-status.sh finds the source commit in the message.
# Nothing else is published: no tag, no other branch, no refs/pull/*, and none of the source commit
# text. The mirror's own branches and tags that are not in that set are deleted, so it follows the
# source (a deleted branch goes). Pull request refs in the mirror are left alone.
#
# Fail closed: after masking and before any push, the new tree is searched for the words in
# scripts/mirror-rules/denylist.txt (file contents, binary files too, symlink targets, and file names),
# and so is every branch name. A branch whose tree has a hit is not pushed (its previous snapshot in
# the mirror stays), the other branches are, and the run fails, naming the file and line and never the
# text. A branch whose NAME has a hit is not published at all, and a ref of that name in the mirror is
# deleted (the name itself is never printed). A search that fails, as opposed to one that finds
# nothing, stops the whole run before anything is pushed. A source with no `main` or `agent/*` branch
# is refused: an empty or failed clone must not wipe the mirror.
#
# Environment:
#   SOURCE_URL        repository to read (required)
#   MIRROR_URL        repository to publish to (required)
#   SOURCE_TOKEN      token that can read SOURCE_URL (optional; omit for a local path)
#   MIRROR_TOKEN      token that can write to MIRROR_URL (optional; omit for a local path)
#   MIRROR_RULES_DIR  directory holding exclude.txt, redactions.txt and denylist.txt (default: the
#                     mirror-rules directory next to this script; the tests point it at fixtures)
#
# A token is passed to git as an `http.extraheader` through the environment, never in a URL or on
# the command line, so it is not in .git/config, the process list or an error message. The encoded
# form git sends is registered with the Actions runner (::add-mask::) because the runner redacts a
# secret it knows but not the base64 of it. The raw token is never printed.
#
# Needs git and perl. Tested by tests/unit/ci/mirror-to-ci-repo-script.test.ts (real git, local
# repositories) and, over the real rules and tree, tests/unit/ci/mirror-rules-real-tree.test.ts.

set -euo pipefail

: "${SOURCE_URL:?SOURCE_URL is not set (the repository to read)}"
: "${MIRROR_URL:?MIRROR_URL is not set (the repository to publish to)}"
SOURCE_TOKEN="${SOURCE_TOKEN:-}"
MIRROR_TOKEN="${MIRROR_TOKEN:-}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rules_dir="${MIRROR_RULES_DIR:-$script_dir/mirror-rules}"

# The author and committer of every snapshot: neutral, and the same every time.
snapshot_name="CI mirror"
snapshot_email="ci-mirror@users.noreply.github.com"

export GIT_TERMINAL_PROMPT=0

encode_token() {
  printf 'x-access-token:%s' "$1" | base64 | tr -d '\n'
}

mask_token() {
  if [ -n "$1" ]; then
    echo "::add-mask::$(encode_token "$1")"
  fi
  return 0
}

# git_with_token <token> <git args...>: runs git, authenticated with the token when there is one.
git_with_token() {
  local token="$1"
  shift
  if [ -z "$token" ]; then
    git "$@"
    return
  fi
  GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0=http.extraheader \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(encode_token "$token")" \
    git "$@"
}

mask_token "$SOURCE_TOKEN"
mask_token "$MIRROR_TOKEN"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# ---- the rules, read and checked before anything is cloned or pushed -------------------------------

for rules_file in exclude.txt redactions.txt denylist.txt; do
  if [ ! -f "$rules_dir/$rules_file" ]; then
    echo "Rules file $rules_file is missing from $rules_dir, so nothing is published." >&2
    exit 1
  fi
done

# Each file without its comments and blank lines (and without a carriage return from a Windows editor).
strip_rules() {
  sed -e 's/\r$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$1"
}

strip_rules "$rules_dir/exclude.txt" > "$work/exclude"
strip_rules "$rules_dir/redactions.txt" > "$work/redactions"
strip_rules "$rules_dir/denylist.txt" > "$work/denylist"

if [ ! -s "$work/denylist" ]; then
  echo "denylist.txt has no entries: an empty deny list would let anything through, so nothing is published." >&2
  exit 1
fi

# Every redaction rule is LEFT=>RIGHT with a LEFT; the LEFT sides go to a file for the search.
: > "$work/redaction-lefts"
line_number=0
while IFS= read -r rule || [ -n "$rule" ]; do
  line_number=$((line_number + 1))
  case "$rule" in
    ?*"=>"*) printf '%s\n' "${rule%%=>*}" >> "$work/redaction-lefts" ;;
    *)
      echo "redactions.txt: rule $line_number is not LEFT=>RIGHT with a LEFT, so nothing is published." >&2
      exit 1
      ;;
  esac
done < "$work/redactions"

# ---- read the source ------------------------------------------------------------------------------

# Only the tip of each branch is needed, so the history is not fetched (a local path ignores --depth).
git_with_token "$SOURCE_TOKEN" clone --bare --quiet --no-tags --depth 1 --no-single-branch \
  "$SOURCE_URL" "$work/source.git" 2> "$work/clone-stderr" || {
  cat "$work/clone-stderr" >&2
  exit 1
}
source_git=(git -C "$work/source.git")

# The branches that are published: main and agent/*.
in_scope="$work/in-scope"
"${source_git[@]}" for-each-ref --format='%(refname:strip=2) %(objectname)' refs/heads \
  | awk '$1 == "main" || $1 ~ /^agent\//' > "$in_scope"

if [ ! -s "$in_scope" ]; then
  echo "Refusing to prune the mirror: the source has no main or agent/* branch (an empty or failed clone must not wipe it)." >&2
  exit 1
fi

# search_failed <status>: a search that exits 0 found a match and one that exits 1 found none; any other
# status means the search itself failed, so nothing can be said about the text. The whole run then stops
# before anything is pushed, which is the point of failing closed.
search_failed() {
  echo "A deny-list search failed (exit status $1), so nothing can be said about what would be published. Nothing was pushed." >&2
  exit 1
}

# A branch name is published as a ref name and shows in the mirror's run list, so it is held to the deny
# list as well. Its name is never printed.
awk '{ print $1 }' "$in_scope" > "$work/branch-names"
denied_name_lines="$work/denied-name-lines"
name_status=0
grep -n -i -F -f "$work/denylist" "$work/branch-names" | cut -d: -f1 > "$denied_name_lines" || name_status=$?
# With pipefail the status is that of the last failing stage: grep exits 1 for no match and 2 or more on error.
if [ "$name_status" -gt 1 ]; then search_failed "$name_status"; fi
denied_names="$(wc -l < "$denied_name_lines" | tr -d ' ')"
if [ "$denied_names" != "0" ]; then
  awk 'NR == FNR { skip[$1] = 1; next } !(FNR in skip)' "$denied_name_lines" "$in_scope" > "$in_scope.kept"
  mv "$in_scope.kept" "$in_scope"
  echo "::error::${denied_names} branch name(s) hold deny-listed text and are not published (names not shown)" >&2
  if [ ! -s "$in_scope" ]; then
    echo "Refusing to prune the mirror: no branch is left to publish." >&2
    exit 1
  fi
fi

# ---- build one masked snapshot per branch ---------------------------------------------------------

# Prints "<mode> <sha>TAB<path>" NUL-terminated, for every entry of the tree on stdin (from `ls-tree
# -r -z`) except the excluded paths.
filter_excluded() {
  perl -e '
    my @prefixes; my %exact;
    open(my $fh, "<", $ARGV[0]) or die "cannot read the exclude list: $!";
    while (my $rule = <$fh>) {
      chomp $rule; $rule =~ s/^\s+|\s+$//g;
      next if $rule eq "";
      if (substr($rule, -1) eq "/") { push @prefixes, $rule } else { $exact{$rule} = 1 }
    }
    close $fh;
    shift @ARGV;
    $/ = "\0";
    ENTRY: while (my $entry = <STDIN>) {
      chomp $entry;
      my ($meta, $path) = split /\t/, $entry, 2;
      next if exists $exact{$path};
      for my $prefix (@prefixes) { next ENTRY if index($path, $prefix) == 0 }
      my ($mode, $type, $sha) = split / /, $meta;
      print "$mode $sha\t$path\0";
    }
  ' "$work/exclude"
}

# Applies the redaction rules, in order, to the text on stdin.
apply_redactions() {
  perl -e '
    my @rules;
    open(my $fh, "<:raw", $ARGV[0]) or die "cannot read the redaction rules: $!";
    while (my $rule = <$fh>) {
      chomp $rule;
      my $at = index($rule, "=>");
      push @rules, [substr($rule, 0, $at), substr($rule, $at + 2)];
    }
    close $fh;
    shift @ARGV;
    binmode STDIN; binmode STDOUT;
    local $/;
    my $text = <STDIN>;
    $text = "" unless defined $text;
    for my $rule (@rules) { my ($left, $right) = @$rule; $text =~ s/\Q$left\E/$right/g; }
    print $text;
  ' "$work/redactions"
}

# A path is shown in an error message only when it holds no deny-listed text itself (and when that cannot be
# established, it is not shown either).
safe_path() {
  local status=0
  printf '%s' "$1" | grep -q -a -i -F -f "$work/denylist" || status=$?
  if [ "$status" -eq 1 ]; then
    printf '%s' "$1"
  else
    printf '(path hidden: its name holds deny-listed text)'
  fi
}

# list_symlinks <tree> <output file>: the mode-120000 entries of the tree, NUL-terminated, written to a file by two
# checked steps. The result is read from the file, never from a process substitution: bash does not pass on the exit
# status of `< <(...)`, so a failed listing would look like a tree with no symlinks (Cross-Agent Review CR-008).
list_symlinks() {
  "${source_git[@]}" ls-tree -r -z "$1" > "$2.all"
  perl -0 -ne 'print if /^120000 /' "$2.all" > "$2"
}

declare -A built_commit=()
declare -a blocked_branches=()
snapshot_count=0

for_each_branch() { while read -r branch tip; do "$@" "$branch" "$tip"; done < "$in_scope"; }

# Builds the snapshot of one branch into built_commit, or adds the branch to blocked_branches.
snapshot_branch() {
  local branch="$1" tip="$2"
  snapshot_count=$((snapshot_count + 1))
  local index="$work/index-$snapshot_count"
  local tree

  # The tip's tree without the excluded paths.
  "${source_git[@]}" ls-tree -r -z "$tip" | filter_excluded > "$work/entries-$snapshot_count"
  GIT_INDEX_FILE="$index" "${source_git[@]}" update-index -z --index-info < "$work/entries-$snapshot_count"
  tree="$(GIT_INDEX_FILE="$index" "${source_git[@]}" write-tree)"

  # The text files that hold text a rule masks: rewritten, with the same mode.
  local candidates="$work/candidates-$snapshot_count" status=0
  local entry path meta mode sha new_sha
  : > "$candidates"
  if [ -s "$work/redaction-lefts" ]; then
    "${source_git[@]}" grep -I -l -z -i -F -f "$work/redaction-lefts" "$tree" -- > "$candidates" || status=$?
    if [ "$status" -gt 1 ]; then search_failed "$status"; fi
  fi
  while IFS= read -r -d '' entry; do
    path="${entry#"$tree":}"
    meta="$("${source_git[@]}" ls-tree -z "$tree" -- "$path" | tr -d '\0')"
    if [ "${meta#*$'\t'}" != "$path" ]; then
      echo "Could not look up $path in the snapshot of $branch." >&2
      exit 1
    fi
    mode="${meta%% *}"
    sha="$(printf '%s' "${meta#* blob }" | cut -c1-40)"
    new_sha="$("${source_git[@]}" cat-file blob "$sha" | apply_redactions | "${source_git[@]}" hash-object -w --no-filters --stdin)"
    if [ "$new_sha" != "$sha" ]; then
      GIT_INDEX_FILE="$index" "${source_git[@]}" update-index --cacheinfo "$mode,$new_sha,$path"
    fi
  done < "$candidates"
  tree="$(GIT_INDEX_FILE="$index" "${source_git[@]}" write-tree)"

  # A symlink's target is a blob of mode 120000, which git grep does not search: mask it here, like any text.
  list_symlinks "$tree" "$work/symlinks-mask-$snapshot_count"
  while IFS= read -r -d '' entry; do
    path="${entry#*$'\t'}"
    sha="$(printf '%s' "${entry%%$'\t'*}" | cut -d' ' -f3)"
    new_sha="$("${source_git[@]}" cat-file blob "$sha" | apply_redactions | "${source_git[@]}" hash-object -w --no-filters --stdin)"
    if [ "$new_sha" != "$sha" ]; then
      GIT_INDEX_FILE="$index" "${source_git[@]}" update-index --cacheinfo "120000,$new_sha,$path"
    fi
  done < "$work/symlinks-mask-$snapshot_count"
  tree="$(GIT_INDEX_FILE="$index" "${source_git[@]}" write-tree)"

  # Fail closed: nothing on the deny list may be left, in a file's contents, a symlink target or a file name.
  local hits="$work/hits-$snapshot_count" blocked=false
  status=0
  "${source_git[@]}" grep -a -l -z -i -F -f "$work/denylist" "$tree" -- > "$hits" || status=$?
  if [ "$status" -gt 1 ]; then search_failed "$status"; fi
  while IFS= read -r -d '' entry; do
    blocked=true
    path="${entry#"$tree":}"
    local lines
    lines="$("${source_git[@]}" cat-file blob "$tree:$path" | grep -a -i -n -F -f "$work/denylist" | cut -d: -f1 | paste -sd, -)"
    echo "::error::Not published: $branch holds deny-listed text in $(safe_path "$path"):${lines}" >&2
  done < "$hits"
  list_symlinks "$tree" "$work/symlinks-deny-$snapshot_count"
  while IFS= read -r -d '' entry; do
    path="${entry#*$'\t'}"
    local target
    target="$("${source_git[@]}" cat-file blob "$(printf '%s' "${entry%%$'\t'*}" | cut -d' ' -f3)")"
    status=0
    printf '%s\n' "$target" | grep -q -a -i -F -f "$work/denylist" || status=$?
    if [ "$status" -gt 1 ]; then search_failed "$status"; fi
    if [ "$status" -eq 0 ]; then
      blocked=true
      echo "::error::Not published: $branch holds deny-listed text in the symlink $(safe_path "$path"):1" >&2
    fi
  done < "$work/symlinks-deny-$snapshot_count"
  local names="$work/names-$snapshot_count" name_hits
  "${source_git[@]}" ls-tree -r --name-only -z "$tree" > "$names"
  status=0
  name_hits="$(grep -a -z -c -i -F -f "$work/denylist" "$names")" || status=$?
  if [ "$status" -gt 1 ]; then search_failed "$status"; fi
  if [ "${name_hits:-0}" != "0" ]; then
    blocked=true
    echo "::error::Not published: $branch has ${name_hits} file name(s) that contain deny-listed text (names not shown)" >&2
  fi
  if [ "$blocked" = true ]; then
    blocked_branches+=("$branch")
    return 0
  fi

  # One parentless commit; the same input gives the same SHA.
  local committed
  committed="$("${source_git[@]}" log -1 --format=%cI "$tip")"
  printf 'Snapshot for CI\n\nSource-Commit: %s\n' "$tip" > "$work/message-$snapshot_count"
  built_commit["$branch"]="$(
    GIT_AUTHOR_NAME="$snapshot_name" GIT_AUTHOR_EMAIL="$snapshot_email" GIT_AUTHOR_DATE="$committed" \
      GIT_COMMITTER_NAME="$snapshot_name" GIT_COMMITTER_EMAIL="$snapshot_email" GIT_COMMITTER_DATE="$committed" \
      "${source_git[@]}" commit-tree "$tree" -F "$work/message-$snapshot_count"
  )"
}

for_each_branch snapshot_branch

# ---- publish: update what changed, delete what the source no longer has ---------------------------

# The mirror's branches and tags now: "<sha> <ref>".
git_with_token "$MIRROR_TOKEN" -C "$work/source.git" ls-remote --heads --tags "$MIRROR_URL" 2> "$work/ls-remote-stderr" \
  | awk '{ print $1 " " $2 }' > "$work/mirror-refs" || {
  cat "$work/ls-remote-stderr" >&2
  echo "Could not list the mirror's branches and tags." >&2
  exit 1
}

declare -A mirror_sha=()
while read -r sha ref; do
  mirror_sha["$ref"]="$sha"
done < "$work/mirror-refs"

declare -a refspecs=()
updated=0
deleted=0
for branch in "${!built_commit[@]}"; do
  if [ "${mirror_sha["refs/heads/$branch"]:-}" != "${built_commit[$branch]}" ]; then
    refspecs+=("+${built_commit[$branch]}:refs/heads/$branch")
    updated=$((updated + 1))
  fi
done

# Every branch of the source's published set stays, built or blocked (a blocked branch keeps its
# previous snapshot). Any other branch and every tag in the mirror goes.
declare -A keep=()
while read -r branch _tip; do
  keep["refs/heads/$branch"]=1
done < "$in_scope"
for ref in "${!mirror_sha[@]}"; do
  case "$ref" in
    refs/heads/*)
      if [ -z "${keep[$ref]:-}" ]; then
        refspecs+=(":$ref")
        deleted=$((deleted + 1))
      fi
      ;;
    refs/tags/*)
      case "$ref" in *'^{}') continue ;; esac
      refspecs+=(":$ref")
      deleted=$((deleted + 1))
      ;;
  esac
done

if [ "${#refspecs[@]}" -gt 0 ]; then
  # A failed push can print a ref name (a branch deleted from the mirror because its name holds deny-listed
  # text). Public logs must not show it, so the output is filtered before it is shown.
  if ! git_with_token "$MIRROR_TOKEN" -C "$work/source.git" push --quiet "$MIRROR_URL" "${refspecs[@]}" 2> "$work/push-stderr"; then
    grep -a -i -v -F -f "$work/denylist" "$work/push-stderr" >&2 || true
    echo "The push to the mirror failed (output lines that hold deny-listed text are not shown)." >&2
    exit 1
  fi
fi

echo "Mirror is up to date: ${#built_commit[@]} snapshot(s) built, ${updated} pushed, ${deleted} ref(s) deleted, ${#blocked_branches[@]} blocked."

if [ "${#blocked_branches[@]}" -gt 0 ]; then
  echo "Blocked by the deny list (not pushed, previous snapshot kept): ${blocked_branches[*]}" >&2
  exit 1
fi
if [ "$denied_names" != "0" ]; then
  exit 1
fi
