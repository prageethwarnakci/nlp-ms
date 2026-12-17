#!/usr/bin/env bash
#
# Builds (and optionally pushes) a filtered export of this repo into the
# corporate GitLab mirror. See docs/dev/gitlab-export.md for the full
# rationale and the three-way path mapping this script implements.
#
# Default: build only, into ./tmp/gitlab-export/. Never touches the
# `gitlab` remote unless --push is given.
#
# Usage: export-to-gitlab.sh [--push] [--help]

set -euo pipefail

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

usage() {
  cat <<'EOF'
Usage: export-to-gitlab.sh [--push] [--help]

Builds a filtered export of this repo (see docs/dev/gitlab-export.md) into
./tmp/gitlab-export/ and prints a summary of what would ship, what was
excluded, any top-level path not covered by the allowlist, and a diff
against the gitlab remote's main branch (when a local gitlab/main ref
already exists -- this script never fetches on its own).

  --push       After a successful build, commit the export and push it to
               the 'gitlab' remote's main branch as one squashed commit
               (message: "Export from nlp-ms @ <short-sha>"). Without this
               flag, the script NEVER writes to or contacts the gitlab
               remote.
  --help, -h   Show this help and exit.

Mapping (destination <- source):
  codebases/nlp-ms/ <- this repo's root, allowlisted subset (see script)
  nlp-kb/           <- examples/knowledgebase/im/baseline/nlp-kb (submodule)
  nlp-ms/           <- examples/knowledgebase/im/baseline/intent/nlp-ms (submodule)
  .gitlab-ci.yml    <- gitlab/gitlab-ci.yml, committed content of HEAD (the
                       GitLab pipeline; owned by this repo, always replaced)

With --push the gitlab remote's main is mirrored exactly: everything at its
root is replaced by the export (so a root file that is not part of it, such as a
hand-made README, is removed), and .gitlab-ci.yml is replaced by ours.
EOF
}

PUSH=false
for arg in "$@"; do
  case "$arg" in
    --push) PUSH=true ;;
    --help|-h) usage; exit 0 ;;
    *)
      log_error "Unknown argument: $arg"
      usage
      exit 1
      ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  log_error "Not inside a git repository."
  exit 1
}
cd "$REPO_ROOT"

fail() {
  log_error "$1"
  exit 1
}

CLEANUP_DIRS=()
cleanup() {
  # ${a[@]+"${a[@]}"}: bash 3.2 (macOS /bin/bash) with set -u treats "${a[@]}" of an empty array
  # as unbound, and `fail` runs this trap before any directory has been recorded (issue #530).
  for d in ${CLEANUP_DIRS[@]+"${CLEANUP_DIRS[@]}"}; do
    rm -rf "$d"
  done
}
trap cleanup EXIT

# --- codebases/nlp-ms/ allowlist -------------------------------------------
# Fails closed: anything at the repo root not listed here is never exported,
# and gets called out in the summary instead of silently shipping.
ALLOWLIST=(
  src packages charts scripts prompts shared-prompts schema assets
  catalogue migrations
  package.json package-lock.json server.json
  Dockerfile Dockerfile-qdrant docker-compose-nlp-ms.yaml
  tsconfig.json eslint.config.js .eslintrc.json .prettierrc.json
  .dockerignore .gitignore .npmrc .nsprc README.md
)

# Root files of the GitLab repo that this repo owns: "<source path in this
# repo>:<destination at the GitLab root>". They are read from HEAD (never the
# working directory) and are NOT on ALLOWLIST. Their source sits in the
# top-level directories named by ROOT_FILE_DIRS: those directories are not
# reported as a whole, but any other file under them is reported individually.
ROOT_FILES=(
  "gitlab/gitlab-ci.yml:.gitlab-ci.yml"
)
ROOT_FILE_DIRS=(gitlab)

# Excluded even though they live inside an allowlisted path above. Pinned
# explicitly (not just "absent from ALLOWLIST") so a future allowlist edit
# can't silently start shipping them again.
EXCLUDE_PATHS=(
  assets/project-setup
  assets/images/logo.jpeg
  assets/images/logo-orig.jpeg
  scripts/check-codex-reviews.sh
  scripts/link-agent-reviews.sh
  # GitLab deliberately removed this file (commit 74c66bf4 "Remove chart
  # LICENSE file"), same as the root LICENSE (87a0caa5 "Remove LICENSE
  # file", not on ALLOWLIST at all). Excluded here so a --push never
  # silently re-adds it and reverts that corporate-side decision.
  charts/nlp-ms-stack/LICENSE
  tests
  eval
)

SUBMODULE_DIR="examples/knowledgebase/im"
KB_SRC="$SUBMODULE_DIR/baseline/nlp-kb"
NLPMS_SRC="$SUBMODULE_DIR/baseline/intent/nlp-ms"

STAGING="$REPO_ROOT/tmp/gitlab-export"

# --- preflight checks --------------------------------------------------------

if [[ -n "$(git status --porcelain)" ]]; then
  fail "Working tree is not clean. Commit or stash changes before exporting -- the export is built from HEAD (git archive), so uncommitted changes would be silently excluded and the export would not match what you see in your working tree."
fi

SOURCE_SHA="$(git rev-parse --short HEAD)"

if ! git remote get-url gitlab &>/dev/null; then
  fail "No 'gitlab' remote configured. Add it before exporting: git remote add gitlab <url>"
fi

for entry in "${ROOT_FILES[@]}"; do
  src="${entry%%:*}"
  git cat-file -e "HEAD:$src" 2>/dev/null \
    || fail "Root file '$src' is not committed at HEAD -- it becomes '${entry#*:}' at the GitLab root, so the export refuses to run without it. Commit it first."
  # A symlink would ship its link text, a directory its listing, as the pipeline.
  src_mode_type="$(git ls-tree HEAD -- "$src" | awk '{print $1 " " $2}')"
  case "$src_mode_type" in
    "100644 blob"|"100755 blob") ;;
    *) fail "Root file '$src' is committed at HEAD as '$src_mode_type', not as a regular file (mode 100644 or 100755, type blob) -- it would ship as a broken '${entry#*:}'. Commit a regular file." ;;
  esac
done

sm_status="$(git submodule status "$SUBMODULE_DIR" 2>/dev/null || true)"
if [[ -z "$sm_status" ]]; then
  fail "Submodule '$SUBMODULE_DIR' is not registered in .gitmodules."
fi
if [[ "$sm_status" == -* ]]; then
  fail "Submodule '$SUBMODULE_DIR' is not initialized. Run: git submodule update --init $SUBMODULE_DIR"
fi
if [[ ! -d "$KB_SRC" || -z "$(ls -A "$KB_SRC" 2>/dev/null)" ]]; then
  fail "Submodule source '$KB_SRC' is missing or empty -- refusing to export an empty nlp-kb/. Check the submodule is checked out at the expected ref."
fi
if [[ ! -d "$NLPMS_SRC" || -z "$(ls -A "$NLPMS_SRC" 2>/dev/null)" ]]; then
  fail "Submodule source '$NLPMS_SRC' is missing or empty -- refusing to export an empty nlp-ms/. Check the submodule is checked out at the expected ref."
fi

for path in "${ALLOWLIST[@]}"; do
  [[ -e "$path" ]] || fail "Allowlisted path '$path' no longer exists in the repo. Update ALLOWLIST in this script."
done

# Recorded commit for the submodule, per the superproject's tree at HEAD --
# read, never hardcoded, so the submodule sources below are archived from
# the exact commit the superproject pins, not whatever happens to be
# checked out in the working tree.
sm_commit="$(git ls-tree HEAD -- "$SUBMODULE_DIR" | awk '{print $3}')"
[[ -n "$sm_commit" ]] || fail "Could not determine the commit recorded for submodule '$SUBMODULE_DIR' at HEAD."

KB_REL="${KB_SRC#"$SUBMODULE_DIR"/}"
NLPMS_REL="${NLPMS_SRC#"$SUBMODULE_DIR"/}"

# --- build staging ------------------------------------------------------------
# Every source below is archived from a committed Git tree (this repo's HEAD,
# or the submodule's recorded commit) -- never the live working directory --
# so an ignored file (node_modules/, build output, ...) sitting under an
# allowlisted path can never reach the export. See docs/dev/gitlab-export.md.

log_info "Building export into $STAGING (source: $SOURCE_SHA)"
rm -rf "$STAGING"
mkdir -p "$STAGING/codebases/nlp-ms" "$STAGING/nlp-kb" "$STAGING/nlp-ms"

for path in "${ALLOWLIST[@]}"; do
  git archive HEAD -- "$path" | tar -x -C "$STAGING/codebases/nlp-ms"
done

for excl in "${EXCLUDE_PATHS[@]}"; do
  rm -rf "$STAGING/codebases/nlp-ms/$excl"
done

for entry in "${ROOT_FILES[@]}"; do
  git show "HEAD:${entry%%:*}" > "$STAGING/${entry#*:}"
done

kb_snapshot="$(mktemp -d)"
CLEANUP_DIRS+=("$kb_snapshot")
git -C "$SUBMODULE_DIR" archive "$sm_commit" -- "$KB_REL" | tar -x -C "$kb_snapshot"
cp -R "$kb_snapshot/$KB_REL/." "$STAGING/nlp-kb/"

nlpms_snapshot="$(mktemp -d)"
CLEANUP_DIRS+=("$nlpms_snapshot")
git -C "$SUBMODULE_DIR" archive "$sm_commit" -- "$NLPMS_REL" | tar -x -C "$nlpms_snapshot"
cp -R "$nlpms_snapshot/$NLPMS_REL/." "$STAGING/nlp-ms/"

# --- unlisted top-level paths -------------------------------------------------

unlisted=()
while IFS= read -r entry; do
  [[ "$entry" == ".git" ]] && continue
  listed=false
  for path in "${ALLOWLIST[@]}"; do
    if [[ "$entry" == "$path" ]]; then
      listed=true
      break
    fi
  done
  for dir in "${ROOT_FILE_DIRS[@]}"; do
    [[ "$entry" == "$dir" ]] && listed=true
  done
  [[ "$listed" == false ]] && unlisted+=("$entry")
done < <(git ls-tree --name-only HEAD)

# A ROOT_FILE_DIRS directory is exported only for the files named in ROOT_FILES:
# report every other committed file under it, so it is not silently dropped.
for dir in "${ROOT_FILE_DIRS[@]}"; do
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    published=false
    for root_file in "${ROOT_FILES[@]}"; do
      [[ "$entry" == "${root_file%%:*}" ]] && published=true
    done
    [[ "$published" == false ]] && unlisted+=("$entry")
  done < <(git ls-tree -r --name-only HEAD -- "$dir")
done

if [[ ${#unlisted[@]} -gt 0 ]]; then
  log_warn "Top-level paths NOT exported (not on the allowlist) -- review deliberately if any of these should ship:"
  for entry in "${unlisted[@]}"; do
    echo "    $entry"
  done
else
  log_ok "No unlisted top-level paths found."
fi

# --- summary -------------------------------------------------------------------

log_info "Export summary:"
echo "  codebases/nlp-ms/: $(find "$STAGING/codebases/nlp-ms" -type f | wc -l | tr -d ' ') files"
echo "  nlp-kb/:           $(find "$STAGING/nlp-kb" -type f | wc -l | tr -d ' ') files"
echo "  nlp-ms/:           $(find "$STAGING/nlp-ms" -type f | wc -l | tr -d ' ') files"
for entry in "${ROOT_FILES[@]}"; do
  echo "  ${entry#*:}: from ${entry%%:*} (committed content, GitLab root)"
done
log_info "Excluded (pinned, always removed from the allowlisted subset):"
for excl in "${EXCLUDE_PATHS[@]}"; do
  echo "    $excl"
done

if git rev-parse --verify -q refs/remotes/gitlab/main >/dev/null; then
  log_info "Diff against gitlab/main (local ref -- run 'git fetch gitlab main' to refresh; this script never fetches on its own):"
  gitlab_snapshot="$(mktemp -d)"
  CLEANUP_DIRS+=("$gitlab_snapshot")
  git archive refs/remotes/gitlab/main | tar -x -C "$gitlab_snapshot"
  diff -rq "$gitlab_snapshot" "$STAGING" || true
else
  log_warn "No local gitlab/main ref found -- skipping diff. Run 'git fetch gitlab main' first if you want one (this script never fetches on its own)."
fi

if [[ "$PUSH" == false ]]; then
  log_ok "Build complete. Nothing was pushed (pass --push to publish to the gitlab remote)."
  exit 0
fi

# --- push ------------------------------------------------------------------------

log_info "Pushing export to gitlab remote..."
GITLAB_URL="$(git remote get-url gitlab)"
push_workdir="$(mktemp -d)"
CLEANUP_DIRS+=("$push_workdir")

if git ls-remote --exit-code --heads "$GITLAB_URL" main &>/dev/null; then
  git clone --quiet --branch main --single-branch "$GITLAB_URL" "$push_workdir"
else
  git clone --quiet "$GITLAB_URL" "$push_workdir"
  git -C "$push_workdir" checkout -q -B main
fi

# Mirror exactly: clear everything at the GitLab root (so a file deleted here,
# or a root file that is not part of the export, disappears there, and an
# existing .gitlab-ci.yml is replaced rather than copied over, which would keep
# its old file mode), then lay the export down.
find "$push_workdir" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +
cp -R "$STAGING/." "$push_workdir/"

git -C "$push_workdir" add -A
if git -C "$push_workdir" diff --cached --quiet; then
  log_ok "No changes vs current gitlab/main -- nothing to push."
  exit 0
fi

AUTHOR_NAME="$(git config user.name 2>/dev/null || true)"
AUTHOR_EMAIL="$(git config user.email 2>/dev/null || true)"
AUTHOR_NAME="${AUTHOR_NAME:-nlp-ms export script}"
AUTHOR_EMAIL="${AUTHOR_EMAIL:-noreply@example.invalid}"

git -C "$push_workdir" -c user.name="$AUTHOR_NAME" -c user.email="$AUTHOR_EMAIL" \
  commit -q -m "Export from nlp-ms @ $SOURCE_SHA"
git -C "$push_workdir" push --quiet "$GITLAB_URL" HEAD:main
log_ok "Pushed export to gitlab (Export from nlp-ms @ $SOURCE_SHA)"
