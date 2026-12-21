#!/bin/bash

##############################################################################
# Sync CI Secrets/Variables from Local Environment
#
# Pushes the current shell's credentials to the nlp-ms GitHub repo as
# Actions secrets/variables, so CI stays in sync with whatever you're
# using locally. Run this whenever you rotate a token, or just as part
# of your normal dev-environment setup (see deploy-dev-complete.sh's
# --sync-ci-secrets flag).
#
# Reads from the environment (does not prompt):
#   AI_PROVIDER          -> repo variable AI_PROVIDER (not sensitive)
#   AI_MODEL             -> repo variable AI_MODEL (not sensitive)
#   AI_PROVIDER_BASE_URL -> repo variable AI_PROVIDER_BASE_URL (not sensitive;
#                           needed for AI_PROVIDER=custom, which throws without
#                           a base URL; deepseek falls back to
#                           https://api.deepseek.com/v1 without it, so there it
#                           is only for another endpoint; ignored by providers
#                           with a hardcoded default like copilot)
#   AI_PROVIDER_KEY      -> repo secret AI_PROVIDER_KEY
#   OPENAI_API_KEY       -> repo secret OPENAI_API_KEY
#   GITHUB_TOKEN     -> repo secret SUBMODULE_TOKEN
#                       (used for examples/knowledgebase/im submodule auth;
#                       also reused directly in ci.yml as GHCR_TOKEN for the
#                       private qdrant test-fixture image, and as
#                       NLP_MS_GIT_TOKEN for infrastructure.test.ts's
#                       nlp-ms-secrets git-token check -- same token, three
#                       env vars, nothing else in the CI matrix writes with it)
#
# Any variable that isn't set locally is skipped with a warning, not a
# hard failure -- run this with whichever subset of credentials you
# have current values for.
#
# Usage:
#   ./scripts/sync-ci-secrets.sh
##############################################################################

set -uo pipefail

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }

REPO="prageethwarnak/nlp-ms"

if ! command -v gh &> /dev/null; then
  log_error "gh CLI not found. Install from https://cli.github.com/"
  exit 1
fi

if ! gh auth status &> /dev/null; then
  log_error "gh CLI not authenticated. Run: gh auth login"
  exit 1
fi

log_info "Syncing CI secrets/variables to $REPO..."
synced=0
skipped=0

sync_variable() {
  local name="$1"
  local value="$2"
  if [[ -z "$value" ]]; then
    log_warn "$name not set locally, skipping"
    ((skipped++))
    return
  fi
  if gh variable set "$name" --repo "$REPO" --body "$value" &> /dev/null; then
    log_ok "$name (variable) synced"
    ((synced++))
  else
    log_error "$name (variable) failed to sync"
  fi
}

sync_secret() {
  local name="$1"
  local value="$2"
  if [[ -z "$value" ]]; then
    log_warn "$name not set locally, skipping"
    ((skipped++))
    return
  fi
  # Pipe the value via stdin rather than --body "$value" -- a CLI argument is
  # briefly visible to other local users via `ps aux` / /proc/PID/cmdline
  # (cross-agent review CR-007, 2026-07-28).
  if printf '%s' "$value" | gh secret set "$name" --repo "$REPO" &> /dev/null; then
    log_ok "$name (secret) synced"
    ((synced++))
  else
    log_error "$name (secret) failed to sync"
  fi
}

sync_variable "AI_PROVIDER" "${AI_PROVIDER:-}"
sync_variable "AI_MODEL" "${AI_MODEL:-}"
sync_variable "AI_PROVIDER_BASE_URL" "${AI_PROVIDER_BASE_URL:-}"
sync_secret "AI_PROVIDER_KEY" "${AI_PROVIDER_KEY:-}"
sync_secret "OPENAI_API_KEY" "${OPENAI_API_KEY:-}"
sync_secret "SUBMODULE_TOKEN" "${GITHUB_TOKEN:-}"

echo ""
log_info "Done: $synced synced, $skipped skipped"
if [[ "$skipped" -gt 0 ]]; then
  log_info "Skipped credentials were left as-is on the repo (not cleared)."
fi

exit 0
