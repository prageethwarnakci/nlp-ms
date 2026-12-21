#!/bin/bash

##############################################################################
# Deploy Complete nlp-ms Development Environment
#
# This script sets up a complete dev cluster with:
#   1. nlp-ms MCP server (via Helm)
#   2. Stub IC-MS and ID-MS services (for M3 write-flow testing)
#   3. Infrastructure validation
#
# Usage:
#   ./scripts/deploy-dev-complete.sh [--kubeconfig /path/to/kubeconfig] [--sync-ci-secrets]
#
#   --sync-ci-secrets pushes AI_PROVIDER/AI_MODEL/AI_PROVIDER_BASE_URL (repo
#   variables) and AI_PROVIDER_KEY/OPENAI_API_KEY (repo secrets) and
#   GITHUB_TOKEN (pushed as the repo secret SUBMODULE_TOKEN) from this shell
#   to the repo's CI secrets/variables
#   (see scripts/sync-ci-secrets.sh) after the dev cluster comes up.
#
# Required Environment Variables:
#   AI_PROVIDER        - LLM provider (deepseek, anthropic, openai, google, etc)
#   AI_MODEL           - Model name (deepseek-v4-flash, claude-3-5-haiku, etc)
#   AI_PROVIDER_KEY    - API key for the provider
#
# Optional Environment Variables:
#   ANTHROPIC_API_KEY  - If set and AI_PROVIDER is unset, anthropic, anthropic_opus or
#                        anthropic_haiku, AI_PROVIDER, AI_MODEL and AI_PROVIDER_KEY
#                        become optional here (AI_PROVIDER and AI_MODEL default to
#                        anthropic and claude-3-5-haiku); a set AI_PROVIDER is kept,
#                        not overridden. For any other AI_PROVIDER it is ignored
#                        (the server does not read it) and AI_PROVIDER_KEY is
#                        required; so is AI_MODEL (OPENAI_API_KEY stands in for
#                        AI_PROVIDER_KEY when AI_PROVIDER=openai). An openrouter.ai
#                        AI_PROVIDER_BASE_URL counts as another provider too: the
#                        server then uses openrouter, which reads only AI_PROVIDER_KEY.
#                        AI_PROVIDER_KEY is also required for host and amazon_bedrock,
#                        although the server ignores it for them (any dummy value passes)
#   OPENAI_API_KEY     - For embeddings (uses native OpenAI endpoint). Wins when set.
#   EMBEDDINGS_API_KEY - Embeddings key when OPENAI_API_KEY is not set; needs
#                        EMBEDDINGS_BASE_URL too (see select_embeddings_credentials)
#   EMBEDDINGS_BASE_URL - Embeddings endpoint for EMBEDDINGS_API_KEY
#                        (e.g. https://api.githubcopilot.com with a gho_ token)
#   KUBECONFIG         - Path to kubeconfig (can also use --kubeconfig flag)
#   AI_PROVIDER_BASE_URL - Custom LLM endpoint (optional)
#   NLP_MS_GIT_TOKEN   - GitHub token for resource-sync (optional)
#   NLP_MS_DISPATCH_TOKEN_SECRET - HMAC secret for dispatch confirmation tokens and
#                        verdicts. Unset: the secret already in the cluster is kept
#                        (so a redeploy invalidates nothing), and a new random one
#                        (openssl rand -hex 32) is made when there is none or it is
#                        one of the old constants (GitHub issue #426)
#   NLP_MS_DEV_PLUGIN_SERVER_TOKEN, NLP_MS_DEV_PLUGIN_WORKER_TOKEN - the two
#                        credentials of the agentic-tools plugin (GitHub #619): the server's
#                        and the KB sync worker's. Unset: the value already in the cluster's
#                        nlp-ms-secrets Secret is kept when the plugin accepts it, and a new
#                        random one (openssl rand -hex 32) is made when there is none, it
#                        fails the rule below, or it is one of the two fixed values this script
#                        used to write (GitHub #640, select_plugin_tokens). A set one is used
#                        as it is. Each must be 32 or more visible ASCII characters (no space,
#                        no control or non-ASCII character), and the two must differ, or the
#                        plugin refuses to start; validate_secret_entries checks that before the
#                        Secret is written and never prints a value. A token that changes in an
#                        existing cluster reaches the running plugin and server only when they
#                        restart: the script restarts nothing and prints the two commands
#
# Example:
#   export AI_PROVIDER=deepseek
#   export AI_MODEL=deepseek-v4-flash
#   export AI_PROVIDER_KEY=sk-...
#   export OPENAI_API_KEY=sk-proj-...
#   ./scripts/deploy-dev-complete.sh --kubeconfig ~/.kube/config
##############################################################################

set -euo pipefail

# Color output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Project root
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Logging functions
log_info() {
  echo -e "${BLUE}[INFO]${NC} $*"
}

log_ok() {
  echo -e "${GREEN}[OK]${NC} $*"
}

log_warn() {
  echo -e "${YELLOW}[WARN]${NC} $*"
}

log_error() {
  echo -e "${RED}[ERROR]${NC} $*"
}

# Which embeddings credential the dev cluster gets (GitHub issue #302). It
# mirrors EmbeddingService (src/core/embedding-service.ts): OPENAI_API_KEY wins
# when set; otherwise EMBEDDINGS_API_KEY is used at EMBEDDINGS_BASE_URL.
# Sets two arrays for the steps below:
#   EMBEDDINGS_SECRET_ENTRIES  - the embeddings entry of the nlp-ms-secrets
#                                Secret, as a key=value line for
#                                print_secret_entries
#   EMBEDDINGS_HELM_FLAGS      - the nlp-ms.ai.embeddings.baseURL setting for
#                                the Helm upgrade (none: the release keeps its own)
# The fallback key goes into the Secret as custom-embeddings-api-key, never
# through extraEnv: the chart always sets
# KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME, so KB ingest Jobs read the key
# from that Secret key by secretKeyRef and never from the server's own env
# (buildSecretOrValueEnv, src/core/knowledge-ingestion-job.ts). The base URL
# can be a plain chart value: the ingest Job copies EMBEDDINGS_BASE_URL from
# the server's env. Logs which path it took, never a key value. Returns 1,
# before anything touches the cluster, when OPENAI_API_KEY is not set and only
# one of EMBEDDINGS_API_KEY / EMBEDDINGS_BASE_URL is: a key without its URL
# would be sent to api.openai.com.
select_embeddings_credentials() {
  EMBEDDINGS_SECRET_ENTRIES=()
  EMBEDDINGS_HELM_FLAGS=()
  if [[ -n "${OPENAI_API_KEY:-}" ]]; then
    EMBEDDINGS_SECRET_ENTRIES=(openai-api-key="${OPENAI_API_KEY}")
    # Pinned empty so --reuse-values cannot carry over a URL from an earlier
    # fallback deploy. nlp-ms would ignore it (OPENAI_API_KEY wins), but the
    # release values should say what is used.
    EMBEDDINGS_HELM_FLAGS=(--set-string nlp-ms.ai.embeddings.baseURL=)
    log_ok "Embeddings: OPENAI_API_KEY, OpenAI's own endpoint (Secret key openai-api-key)"
    if [[ -n "${EMBEDDINGS_API_KEY:-}" || -n "${EMBEDDINGS_BASE_URL:-}" ]]; then
      log_warn "EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL are ignored: OPENAI_API_KEY is set and wins"
    fi
  elif [[ -n "${EMBEDDINGS_API_KEY:-}" && -n "${EMBEDDINGS_BASE_URL:-}" ]]; then
    EMBEDDINGS_SECRET_ENTRIES=(custom-embeddings-api-key="${EMBEDDINGS_API_KEY}")
    # A scalar --set-string, safe under --reuse-values (see CORPORATE_CA_FLAGS).
    EMBEDDINGS_HELM_FLAGS=(--set-string "nlp-ms.ai.embeddings.baseURL=${EMBEDDINGS_BASE_URL}")
    log_ok "Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)"
  elif [[ -n "${EMBEDDINGS_API_KEY:-}" ]]; then
    log_error "EMBEDDINGS_API_KEY is set but EMBEDDINGS_BASE_URL is not, and OPENAI_API_KEY is not set: without a base URL the key would be sent to api.openai.com. Set EMBEDDINGS_BASE_URL too, or set OPENAI_API_KEY"
    return 1
  elif [[ -n "${EMBEDDINGS_BASE_URL:-}" ]]; then
    log_error "EMBEDDINGS_BASE_URL is set but EMBEDDINGS_API_KEY is not, and OPENAI_API_KEY is not set: no key would reach that endpoint. Set EMBEDDINGS_API_KEY too, or unset EMBEDDINGS_BASE_URL"
    return 1
  else
    # Unchanged from before issue #302: an empty openai-api-key, and the
    # release keeps whatever nlp-ms.ai.embeddings values it already has.
    EMBEDDINGS_SECRET_ENTRIES=(openai-api-key=)
    log_warn "No embeddings key: set OPENAI_API_KEY, or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL. Embeddings will fail"
  fi
}

# The dispatch signing secret the dev cluster gets (GitHub issue #426): sets
# DISPATCH_TOKEN_SECRET_VALUE. The server signs dispatch confirmation tokens and
# verdicts with it. The script used to write the constant my-secret-token, which
# is the dev auth token printed in the docs: anybody can guess it and it is easy
# to copy to a real deployment. Order:
#   1. NLP_MS_DISPATCH_TOKEN_SECRET set and not empty: used as it is;
#   2. the nlp-ms-secrets Secret already holds a dispatch-token-secret that is
#      not an old constant: kept. This script writes the Secret again on every
#      run, so a new random value each time would invalidate every confirmation
#      token and verdict issued before the redeploy;
#   3. otherwise a new `openssl rand -hex 32`. A cluster still holding an old
#      constant (my-secret-token from this script, dev-dispatch-secret from
#      scripts/nlp-ms.nu) gets a new value on its first redeploy, once.
# The value in the cluster is read with `kubectl get secret --ignore-not-found`,
# which gives exit 0 and no output for a Secret (or a key) that is not there. Any
# other failure (API server unreachable, forbidden, a value that is not base64)
# stops the script: treating it as "no Secret" would generate a new value over a
# good one, and the log would say "generated". A trailing newline of the value
# in the cluster is dropped by the command substitution.
# Sets DISPATCH_SECRET_ROTATED=1 when the cluster held a value and the one chosen
# differs from it, or when the cluster could not be read while
# NLP_MS_DISPATCH_TOKEN_SECRET chose one, or when the Secret held no value but the
# nlp-ms deployment already exists (a Secret that lost the key, or was deleted:
# its pod has some other value, read when it started): the server reads the value
# when its pod starts (an env var from a Secret is resolved at container start,
# and the chart has no checksum annotation that would roll the pod), so the
# script restarts the deployment after the Helm upgrade. Otherwise it is 0.
# Sets DISPATCH_RESTART_PENDING=1 when that restart is due: whenever
# DISPATCH_SECRET_ROTATED is 1, and also when an earlier run wrote the Secret and
# did not finish the restart (review CR-005 of PR #503). The Secret is written
# well before the restart, so a run that dies between them (helm upgrade fails,
# Ctrl-C, the restart fails) would leave the next run reading the new value as
# kept, with no restart, and the pod signing with the old guessable constant. The
# script therefore writes the annotation RESTART_PENDING_ANNOTATION=true with the
# Secret (mark_restart_pending) and removes it only after a successful restart
# (clear_restart_pending): the pending state lives in the cluster, not in this
# run. An annotation that cannot be read counts as pending (a restart does no
# harm).
# Never prints the value. Returns 1 when the cluster Secret cannot be read, or
# when openssl cannot make a value.
select_dispatch_token_secret() {
  DISPATCH_TOKEN_SECRET_VALUE=""
  DISPATCH_SECRET_ROTATED=0
  DISPATCH_RESTART_PENDING=0

  local raw="" existing="" read_ok=1
  if ! raw=$(kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o jsonpath='{.data.dispatch-token-secret}' 2>/dev/null); then
    read_ok=0
  elif [[ -n "$raw" ]] && ! existing=$(printf '%s' "$raw" | base64 -d 2>/dev/null); then
    read_ok=0
  fi

  if [[ -n "${NLP_MS_DISPATCH_TOKEN_SECRET:-}" ]]; then
    DISPATCH_TOKEN_SECRET_VALUE="${NLP_MS_DISPATCH_TOKEN_SECRET}"
    if [[ "$read_ok" == 0 ]] || { [[ -n "$existing" ]] && [[ "$existing" != "$DISPATCH_TOKEN_SECRET_VALUE" ]]; }; then
      DISPATCH_SECRET_ROTATED=1
    fi
    log_ok "Dispatch secret: NLP_MS_DISPATCH_TOKEN_SECRET"
  elif [[ "$read_ok" == 0 ]]; then
    log_error "Cannot read the dispatch secret from the nlp-ms-secrets Secret in the cluster (kubectl get secret failed, or the value is not base64): not generating a new one over a value that may be good. Check the cluster and retry, or set NLP_MS_DISPATCH_TOKEN_SECRET"
    return 1
  elif [[ -n "$existing" && "$existing" != "my-secret-token" && "$existing" != "dev-dispatch-secret" ]]; then
    DISPATCH_TOKEN_SECRET_VALUE="$existing"
    log_ok "Dispatch secret: kept the one in the cluster (set NLP_MS_DISPATCH_TOKEN_SECRET to change it)"
  else
    if [[ -n "$existing" ]]; then
      DISPATCH_SECRET_ROTATED=1
      log_warn "The dispatch secret in the cluster is an old constant anyone can guess: replacing it with a generated one (the deployment restarts after the upgrade, and tokens and verdicts issued so far stop validating)"
    fi
    local generated
    generated=$(openssl rand -hex 32 2>/dev/null || true)
    if [[ ! "$generated" =~ ^[0-9a-f]{64}$ ]]; then
      log_error "Cannot generate the dispatch secret: openssl rand -hex 32 failed. Install openssl, or set NLP_MS_DISPATCH_TOKEN_SECRET"
      return 1
    fi
    DISPATCH_TOKEN_SECRET_VALUE="$generated"
    log_ok "Dispatch secret: generated (openssl rand -hex 32), kept in the cluster Secret for later deploys"
  fi

  # The Secret held no value for the server: if its deployment exists, the pod has
  # another one. A failed read counts as "exists": a restart does no harm.
  if [[ "$DISPATCH_SECRET_ROTATED" == 0 && "$read_ok" == 1 && -z "$existing" ]]; then
    local deployment
    if ! deployment=$(kubectl --namespace nlp-ms get deployment nlp-ms --ignore-not-found -o name 2>/dev/null) || [[ -n "$deployment" ]]; then
      DISPATCH_SECRET_ROTATED=1
      log_warn "The nlp-ms deployment exists but the Secret held no dispatch secret: its pod has another value, so the deployment restarts after the upgrade"
    fi
  fi

  if [[ "$DISPATCH_SECRET_ROTATED" == 1 ]]; then
    DISPATCH_RESTART_PENDING=1
  else
    local pending
    if ! pending=$(kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o jsonpath='{.metadata.annotations.nlp-ms\.dev/restart-pending}' 2>/dev/null); then
      DISPATCH_RESTART_PENDING=1
    elif [[ "$pending" == "true" ]]; then
      DISPATCH_RESTART_PENDING=1
      log_warn "An earlier deploy changed the dispatch secret and did not finish restarting nlp-ms: restarting it after the upgrade"
    fi
  fi
  return 0
}

# The restart a changed dispatch secret needs is recorded in the cluster as this
# annotation on the nlp-ms-secrets Secret (select_dispatch_token_secret).
RESTART_PENDING_ANNOTATION="nlp-ms.dev/restart-pending"

# A filter for the Secret manifest on its way to `kubectl apply`: adds the
# restart-pending annotation to it when DISPATCH_RESTART_PENDING is 1, so the
# annotation is written by the same apply as the new value, with no window between
# them (`kubectl annotate --local` works on the manifest, without the cluster).
# Passes the manifest through as it is otherwise. The manifest holds the Secret
# values, so they travel in the pipe, never in an argument.
mark_restart_pending() {
  if [[ "${DISPATCH_RESTART_PENDING:-0}" == 1 ]]; then
    kubectl annotate --local -f - "${RESTART_PENDING_ANNOTATION}=true" --overwrite -o yaml
  else
    cat
  fi
}

# Removes the annotation once nlp-ms has restarted. When that fails the next
# deploy restarts it once more, which does no harm.
clear_restart_pending() {
  kubectl --namespace nlp-ms annotate secret nlp-ms-secrets "${RESTART_PENDING_ANNOTATION}-" >/dev/null || {
    log_warn "Could not remove the ${RESTART_PENDING_ANNOTATION} annotation from the nlp-ms-secrets Secret: the next deploy restarts nlp-ms once more, which does no harm. Remove it with: kubectl --namespace nlp-ms annotate secret nlp-ms-secrets ${RESTART_PENDING_ANNOTATION}-"
  }
}

# Runs when the script exits. A restart that is still due (the Secret carries the
# annotation and nlp-ms was not restarted yet) is said out loud, with the command
# to do it by hand, whatever stopped the run: the failed Helm upgrade, Ctrl-C, or
# the restart itself. It does not look at the exit status: macOS's bash 3.2 runs
# the EXIT trap with status 0 after SIGTERM and SIGHUP (a closed terminal), which
# would hide the message. RESTART_STILL_DUE is reset right after a good restart,
# so a run that finished its restart prints nothing (GitHub issue #511).
report_unfinished_restart() {
  if [[ "${RESTART_STILL_DUE:-0}" == 1 ]]; then
    log_warn "nlp-ms has not been restarted since the dispatch secret changed: the running server still signs with the old one. The next npm run dev:deploy restarts it (the Secret carries ${RESTART_PENDING_ANNOTATION}). To restart now: kubectl --namespace nlp-ms rollout restart deployment/nlp-ms"
  fi
}

# True (0) when $1 is a token the agentic-tools plugin accepts and the Secret can hold as it is: one line of 32 or
# more visible ASCII characters (0x21 to 0x7E: no space, control or non-ASCII character). That is the rule of
# packages/agentic-tools/src/auth.ts (MIN_TOKEN_LENGTH and VISIBLE_ASCII), with one difference: the plugin trims a
# value first and this refuses a space at either end, as validate_secret_entries always has. A line break is refused
# before grep sees the value, because grep reads line by line and one valid line among others would pass.
# LC_ALL=C makes the range ASCII on every platform. Never prints the value.
plugin_token_acceptable() {
  case "$1" in
    *$'\n'* | *$'\r'*) return 1 ;;
  esac
  LC_ALL=C grep -Eq '^[!-~]{32,}$' <<<"$1"
}

# True (0) for the two fixed values this script and scripts/nlp-ms.nu used to write as the plugin tokens when none was
# set (GitHub #619). They are public in the repository, so a cluster that still holds one gets a generated value on its
# first redeploy (GitHub #640), whichever key it sits in. This list is the only place they are written, and nothing
# uses them as a default.
is_old_plugin_token() {
  case "$1" in
    dev-only-plugin-server-token-0123456789abcdef | dev-only-plugin-worker-token-0123456789abcdef) return 0 ;;
  esac
  return 1
}

# Prints the value of key $1 of the nlp-ms-secrets Secret in the cluster, decoded. Prints nothing, and returns 0, when the
# Secret or the key is not there (`kubectl get secret --ignore-not-found` gives exit 0 and no output for either, as for
# the dispatch secret). Returns 1 when kubectl fails (API server unreachable, forbidden) or the value is not base64: the
# caller must not take that for "no value", because generating one over a value that may be good would rotate a live
# credential. Bytes that decode from base64 but are not text are not a failed read: they are a value the plugin refuses, which
# plugin_token_acceptable fails and the caller replaces (scripts/nlp-ms.nu does the same). A NUL byte is the one such byte that a
# bash variable cannot hold: a command substitution drops it, and the rest could pass for a token and be written back in place of
# what the cluster holds. So the decoded bytes are counted with and without NULs first, and a value that has one comes back as
# the marker "not-a-token", which fails plugin_token_acceptable like any value the plugin refuses (review CR-003). A trailing
# newline of the value is dropped by the caller's command substitution: the plugin (auth.ts) and its caller (plugin-client.ts)
# trim a token, so `token` and `token` plus a newline are one credential, and nothing needs a restart. Never logs the value.
read_cluster_secret_key() {
  local raw bytes bytes_without_nul
  raw=$(kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o "jsonpath={.data.$1}" 2>/dev/null) || return 1
  if [[ -n "$raw" ]]; then
    bytes=$(printf '%s' "$raw" | base64 -d 2>/dev/null | wc -c) || return 1
    bytes_without_nul=$(printf '%s' "$raw" | base64 -d 2>/dev/null | LC_ALL=C tr -d '\000' | wc -c) || return 1
    if (( bytes != bytes_without_nul )); then
      printf '%s' "not-a-token"
      return 0
    fi
    printf '%s' "$raw" | base64 -d 2>/dev/null
  fi
}

# Prints a new plugin token: `openssl rand -hex 32`, 64 characters of 0-9a-f, different from $1 (the other token, which
# may be empty). A value equal to $1 is made again, three tries in all, so two generated tokens can never be equal: with
# openssl that does not happen in practice (2^-256), which is why a test with an openssl that repeats itself is the only
# way to reach it. Returns 1 when openssl exits non-zero (whatever it printed: a failed run is not randomness), makes a value of
# another shape, or keeps repeating $1 (review CR-004). Never logs the value.
generate_plugin_token() {
  local other="${1:-}" attempt generated
  for attempt in 1 2 3; do
    generated=$(openssl rand -hex 32 2>/dev/null) || return 1
    if [[ ! "$generated" =~ ^[0-9a-f]{64}$ ]]; then
      return 1
    fi
    if [[ "$generated" != "$other" ]]; then
      printf '%s' "$generated"
      return 0
    fi
  done
  return 1
}

# Chooses one plugin token and puts it in CHOSEN_PLUGIN_TOKEN. $1 names it in the log ("server" or "worker"), $2 is the
# variable that overrides it, $3 the value of that variable (may be empty), $4 the value the cluster holds for it (may be
# empty) and $5 the other token as far as it is known (may be empty). In order: the override as it is; the cluster's
# value when plugin_token_acceptable passes it, it is not an old public string and it differs from $5 (the two tokens must
# differ, and a value is not reused for one token when it is the other's); otherwise a generated one that differs from $5.
# One rare exception, found in review (CR-005): the server token is made before the worker's cluster value is looked at, so if
# openssl made it equal to that value (a one in 2^256 chance), the value is no longer reusable for the worker and the worker
# token is generated too: the pair stays two different valid tokens, and the only cost is a worker rotation that was not needed
# (PLUGIN_TOKENS_CHANGED is 1). The other order would change which token of an equal pair in the cluster is kept.
# Logs which way it went, never a value. Returns 1 when no value can be made.
choose_plugin_token() {
  local kind="$1" variable="$2" override="$3" existing="$4" other="$5"
  CHOSEN_PLUGIN_TOKEN=""
  if [[ -n "$override" ]]; then
    CHOSEN_PLUGIN_TOKEN="$override"
    log_ok "Plugin ${kind} token: ${variable}"
    return 0
  fi
  if [[ -n "$existing" ]]; then
    if plugin_token_acceptable "$existing" && ! is_old_plugin_token "$existing" && [[ "$existing" != "$other" ]]; then
      CHOSEN_PLUGIN_TOKEN="$existing"
      log_ok "Plugin ${kind} token: kept the one in the cluster (set ${variable} to change it)"
      return 0
    fi
    if is_old_plugin_token "$existing"; then
      log_warn "The plugin ${kind} token in the cluster is one of the fixed values that used to be written in this repository, which anyone can read: replacing it with a generated one"
    elif [[ "$existing" == "$other" ]]; then
      log_warn "The plugin ${kind} token in the cluster equals the other plugin token, which the plugin refuses: replacing it with a generated one"
    else
      log_warn "The plugin ${kind} token in the cluster is not 32 or more visible ASCII characters on one line, which the plugin refuses: replacing it with a generated one"
    fi
  fi
  if ! CHOSEN_PLUGIN_TOKEN=$(generate_plugin_token "$other"); then
    CHOSEN_PLUGIN_TOKEN=""
    log_error "Cannot generate the plugin ${kind} token: openssl rand -hex 32 failed, or made a value equal to the other token. Install openssl, or set NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN"
    return 1
  fi
  log_ok "Plugin ${kind} token: generated (openssl rand -hex 32), kept in the cluster Secret for later deploys"
  return 0
}

# The two agentic-tools plugin tokens the dev cluster gets (GitHub #640): sets PLUGIN_SERVER_TOKEN_VALUE and
# PLUGIN_WORKER_TOKEN_VALUE, and PLUGIN_TOKENS_CHANGED. The script used to write two fixed strings, public in the
# repository, whenever the variables were unset, and the server token lets its holder run any plugin tool as the plugin's
# ServiceAccount. Each token is chosen by choose_plugin_token, the server's first, then the worker's, which cannot equal
# it: the override, else the value already in the cluster (kept, so a redeploy changes nothing), else a new
# `openssl rand -hex 32`, as select_dispatch_token_secret does for the dispatch secret (GitHub #426). A cluster still
# holding an old public string, or a value the plugin refuses, gets a new value on its first redeploy, once. Both
# tokens pass the plugin's rule and differ, so the plugin accepts the pair (an override is checked by
# validate_secret_entries, which stays as a net).
# The cluster is read with `kubectl get secret --ignore-not-found`, one key at a time (read_cluster_secret_key). Any other
# failure stops the script (returns 1), unless both variables are set: nothing then needs the cluster, and the read only
# tells whether a token changed, so a failed one counts as changed.
# PLUGIN_TOKENS_CHANGED is 1 when the cluster held a value for a key and the one chosen differs from it, and when the Secret
# held no value for a key while the plugin's Deployment exists (its pod has another one). The running plugin
# and server read their tokens when their pods started (an env var from a Secret is resolved at container start, and
# the Secret is operator-owned, so the chart rolls no pod when it changes), so they keep the old ones until they restart.
# The script restarts nothing (GitHub #639 is closed as not planned: rotating an operator-owned Secret is an explicit
# restart): report_plugin_tokens_changed prints the two commands. A first deploy, and a deploy that keeps what the
# cluster holds, change nothing and print nothing about a restart.
# Never prints a token.
select_plugin_tokens() {
  PLUGIN_SERVER_TOKEN_VALUE=""
  PLUGIN_WORKER_TOKEN_VALUE=""
  PLUGIN_TOKENS_CHANGED=0

  local server_override="${NLP_MS_DEV_PLUGIN_SERVER_TOKEN:-}" worker_override="${NLP_MS_DEV_PLUGIN_WORKER_TOKEN:-}"
  local server_existing="" worker_existing="" read_ok=1 server worker deployment
  server_existing=$(read_cluster_secret_key plugin-server-token) || read_ok=0
  worker_existing=$(read_cluster_secret_key plugin-worker-token) || read_ok=0

  if [[ "$read_ok" == 0 ]]; then
    server_existing=""
    worker_existing=""
    if [[ -z "$server_override" || -z "$worker_override" ]]; then
      log_error "Cannot read the plugin tokens from the nlp-ms-secrets Secret in the cluster (kubectl get secret failed, or a value is not base64): not generating new ones over values that may be good. Check the cluster and retry, or set both NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN"
      return 1
    fi
    PLUGIN_TOKENS_CHANGED=1
    log_warn "Cannot read the plugin tokens from the nlp-ms-secrets Secret in the cluster: the two variables are used, and it is not known whether the tokens changed"
  fi

  choose_plugin_token server NLP_MS_DEV_PLUGIN_SERVER_TOKEN "$server_override" "$server_existing" "$worker_override" || return 1
  server="$CHOSEN_PLUGIN_TOKEN"
  choose_plugin_token worker NLP_MS_DEV_PLUGIN_WORKER_TOKEN "$worker_override" "$worker_existing" "$server" || return 1
  worker="$CHOSEN_PLUGIN_TOKEN"

  PLUGIN_SERVER_TOKEN_VALUE="$server"
  PLUGIN_WORKER_TOKEN_VALUE="$worker"
  if [[ -n "$server_existing" && "$server_existing" != "$server" ]] || [[ -n "$worker_existing" && "$worker_existing" != "$worker" ]]; then
    PLUGIN_TOKENS_CHANGED=1
  fi

  # The Secret held no value for a token: if the plugin's Deployment exists, its pod has some other one (it read it when it
  # started: the Secret was deleted, or lost the keys in a helm rollback), and the value chosen now is another again, which the
  # two constants of before never were (they were written back as they were). A failed read counts as "exists": a notice does
  # no harm. The same case as the dispatch secret's (select_dispatch_token_secret).
  if [[ "$PLUGIN_TOKENS_CHANGED" == 0 && "$read_ok" == 1 ]] && [[ -z "$server_existing" || -z "$worker_existing" ]]; then
    if ! deployment=$(kubectl --namespace nlp-ms get deployment nlp-ms-stack-agentic-tools --ignore-not-found -o name 2>/dev/null) || [[ -n "$deployment" ]]; then
      PLUGIN_TOKENS_CHANGED=1
      log_warn "The nlp-ms-stack-agentic-tools deployment exists but the nlp-ms-secrets Secret held no value for a plugin token: the running plugin has other values, which it read when it started"
    fi
  fi
  return 0
}

# Says what to restart when a plugin token changed (select_plugin_tokens): the plugin first, then the server, which holds the
# other end of the server token. Printed once right after the Secret is written and once more at the end of the run. It names
# the failure that waits until then and prints no token. The script restarts nothing itself.
report_plugin_tokens_changed() {
  log_warn "The plugin tokens in the nlp-ms-secrets Secret changed. A pod reads its token when it starts, so the running plugin and server keep the old ones until they restart. If the worker token changed, the KB reconcile CronJob and new ingest Jobs, which read it when their pod starts, get 401 from the plugin until it restarts; if the server token changed, the server's calls get 401 while only one of the plugin and the server has restarted; and a replaced token that was public stays valid in the running plugin. This script restarts nothing. Restart the plugin first, then the server:"
  log_warn "  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-stack-agentic-tools"
  log_warn "  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms"
}

# Sets SECRET_ENTRIES: the entries of the nlp-ms-secrets Secret, one key=value
# string each. Uses DISPATCH_TOKEN_SECRET_VALUE (select_dispatch_token_secret),
# PLUGIN_SERVER_TOKEN_VALUE and PLUGIN_WORKER_TOKEN_VALUE (select_plugin_tokens)
# and EMBEDDINGS_SECRET_ENTRIES (select_embeddings_credentials).
#
# plugin-server-token and plugin-worker-token are the two credentials of the
# agentic-tools plugin (GitHub #619). They are Secret entries, never chart values:
# the chart would then render the Secret itself, and every nlp-ms.secrets.* value
# stays blank below so that it never does (the plugin pod reads them from this
# Secret). They are never a constant: select_plugin_tokens takes the override
# from NLP_MS_DEV_PLUGIN_SERVER_TOKEN or NLP_MS_DEV_PLUGIN_WORKER_TOKEN, else
# the value the cluster holds, else a generated one (GitHub #640).
secret_entries() {
  SECRET_ENTRIES=(
    "git-token=${NLP_MS_GIT_TOKEN:-${GITHUB_TOKEN:-}}"
    "auth-token=${NLP_MS_DEV_AUTH_TOKEN:-my-secret-token}"
    "anthropic-api-key=${ANTHROPIC_API_KEY:-}"
    "${EMBEDDINGS_SECRET_ENTRIES[@]}"
    "ai-provider-key=${AI_PROVIDER_KEY:-}"
    "dispatch-token-secret=${DISPATCH_TOKEN_SECRET_VALUE}"
    "ic-ms-bearer-token=${NLP_MS_IC_MS_BEARER_TOKEN:-my-secret-token}"
    "id-ms-bearer-token=${NLP_MS_ID_MS_BEARER_TOKEN:-my-secret-token}"
    "plugin-server-token=${PLUGIN_SERVER_TOKEN_VALUE}"
    "plugin-worker-token=${PLUGIN_WORKER_TOKEN_VALUE}"
  )
}

# Stops (returns 1) when an entry of the Secret holds something that
# `kubectl create secret generic --from-env-file` does not store as it is, where
# `--from-literal` did (review CR-001 of PR #503). kubectl reads the file line by
# line, so: a newline in a value starts another entry (a blank line or a # line
# is dropped, so the value is cut; a line with a key and no value gets an empty
# value; a bare word takes its value from kubectl's own environment); a carriage
# return is stripped; a line of 64 KiB or more makes kubectl write a Secret with
# no data at all; invalid UTF-8 is refused with an error that prints the line.
# None of the values this script writes holds any of these in practice (the
# generated secret is hex, tokens and API keys are one line), so a value that
# does is a mistake to fix at its source, not to store in a changed form. The
# error names the key, never the value.
validate_secret_entries() {
  secret_entries
  local entry key value bytes env_name plugin_server_token="" plugin_worker_token=""
  for entry in "${SECRET_ENTRIES[@]}"; do
    key="${entry%%=*}"
    value="${entry#*=}"
    if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
      log_error "The value for ${key} holds a line break: kubectl --from-env-file would not store it as it is. Remove the line break (a token or key is one line), or fix the Secret in the cluster"
      return 1
    fi
    bytes=$(printf '%s' "$entry" | wc -c)
    if (( bytes >= 65000 )); then
      log_error "The value for ${key} is ${bytes} bytes: kubectl --from-env-file reads lines of up to 64 KiB, and a longer one empties the whole Secret"
      return 1
    fi
    if command -v iconv >/dev/null 2>&1 && ! printf '%s' "$value" | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1; then
      log_error "The value for ${key} is not valid UTF-8: kubectl --from-env-file refuses it"
      return 1
    fi
    case "$key" in
      plugin-server-token|plugin-worker-token)
        # The plugin refuses to start with a token of fewer than 32 characters or one
        # that is not all visible ASCII (0x21 to 0x7E: no space, control or non-ASCII
        # character), and a pod that crashes at start is a worse place to learn it
        # than here (plugin_token_acceptable is the rule). select_plugin_tokens only
        # gives a value that passes, so a failure here is an override. The error names
        # the key and the variable that sets it, never the value.
        if [[ "$key" == plugin-server-token ]]; then
          env_name=NLP_MS_DEV_PLUGIN_SERVER_TOKEN
          plugin_server_token="$value"
        else
          env_name=NLP_MS_DEV_PLUGIN_WORKER_TOKEN
          plugin_worker_token="$value"
        fi
        if ! plugin_token_acceptable "$value"; then
          log_error "The value for ${key} (set by ${env_name}) must be 32 or more visible ASCII characters (no space, control or non-ASCII character): the agentic-tools plugin refuses to start with anything else. Use for example the output of openssl rand -hex 32"
          return 1
        fi
        ;;
    esac
  done
  if [[ "$plugin_server_token" == "$plugin_worker_token" ]]; then
    log_error "plugin-server-token and plugin-worker-token hold the same value: the agentic-tools plugin refuses to start with two equal tokens (a worker credential equal to the server's would carry the server's reach). Set NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN to two different values"
    return 1
  fi
}

# The entries of the nlp-ms-secrets Secret (secret_entries), one key=value line
# each, for `kubectl create secret generic --from-env-file=<(print_secret_entries)`.
# The values go to kubectl through a pipe: `--from-literal=key=value` would put
# them in kubectl's argv, readable with `ps` or /proc/<pid>/cmdline by other
# users on the machine while it runs (GitHub issue #426). printf is a shell
# builtin, so no process ever has the values as arguments. A value must not hold
# a line break, nor be longer than 64 KiB: validate_secret_entries checks that
# first.
print_secret_entries() {
  secret_entries
  printf '%s\n' "${SECRET_ENTRIES[@]}"
}

is_anthropic_provider() {
  [[ "$1" == "anthropic" || "$1" == "anthropic_opus" || "$1" == "anthropic_haiku" ]]
}

# The provider the server uses for the settings this script passes it. An
# openrouter.ai base URL (AI_PROVIDER_BASE_URL, which the chart gives the server)
# selects `openrouter` over AI_PROVIDER, as AIProviderFactory.createFromEnv does
# (src/core/ai-provider-factory.ts); empty means AI_PROVIDER is unset, which the
# server reads as anthropic. The server also reads CUSTOM_LLM_BASE_URL, but this
# script never passes it on.
effective_ai_provider() {
  case "${AI_PROVIDER_BASE_URL:-}" in
    *openrouter.ai*) echo "openrouter" ;;
    *) echo "${AI_PROVIDER:-}" ;;
  esac
}

# Checks the AI provider settings, and fills in AI_PROVIDER and AI_MODEL when
# only ANTHROPIC_API_KEY is set. Returns 1 when a setting is missing (GitHub
# issue #419). It accepts a key only if the server reads it for the effective
# provider: AIProviderFactory.createFromEnv (src/core/ai-provider-factory.ts)
# reads ANTHROPIC_API_KEY only for the three Anthropic provider names (and when
# AI_PROVIDER is unset, which means anthropic); openrouter and custom read only
# AI_PROVIDER_KEY; every other provider reads AI_PROVIDER_KEY, then its legacy
# key (firstLegacyKey). The chart gives the server just AI_PROVIDER_KEY,
# ANTHROPIC_API_KEY and OPENAI_API_KEY (the embeddings key), so OPENAI_API_KEY is
# the one legacy key accepted here, for openai: DEEPSEEK_API_KEY and the others
# would not reach the server. A key the server ignores would deploy a server
# without AI (NoOpAIProvider). host and amazon_bedrock never read
# AI_PROVIDER_KEY on the server, but this script now requires it for them
# (before #419, ANTHROPIC_API_KEY alone let them through); any dummy value passes. With AI_PROVIDER unset and no
# ANTHROPIC_API_KEY this script stops even when AI_PROVIDER_KEY is set, which the
# server would accept: the deploy passes AI_PROVIDER to the chart explicitly.
validate_ai_provider_config() {
  local provider
  provider=$(effective_ai_provider)

  if [[ -n "${ANTHROPIC_API_KEY:-}" ]] && { [[ -z "$provider" ]] || is_anthropic_provider "$provider"; }; then
    log_ok "Using ANTHROPIC_API_KEY for AI_PROVIDER=${provider:-anthropic}"
    AI_PROVIDER=${AI_PROVIDER:-anthropic}
    AI_MODEL=${AI_MODEL:-claude-3-5-haiku}
    return 0
  fi

  # Require explicit configuration
  if [[ -z "${AI_PROVIDER:-}" ]]; then
    log_error "AI_PROVIDER env var not set. Required unless ANTHROPIC_API_KEY is set and AI_PROVIDER_BASE_URL is not on openrouter.ai"
    echo "  Examples: deepseek, openai, google"
    return 1
  fi

  if [[ -z "${AI_MODEL:-}" ]]; then
    log_error "AI_MODEL env var not set. Required unless ANTHROPIC_API_KEY is set and AI_PROVIDER is unset, anthropic, anthropic_opus or anthropic_haiku (and AI_PROVIDER_BASE_URL is not on openrouter.ai)"
    echo "  Examples: deepseek-v4-flash, gpt-4o, claude-3-5-sonnet"
    return 1
  fi

  if [[ -z "${AI_PROVIDER_KEY:-}" ]]; then
    if [[ "$provider" == "openrouter" && "$AI_PROVIDER" != "openrouter" ]]; then
      log_error "AI_PROVIDER_KEY env var not set (AI_PROVIDER_BASE_URL is on openrouter.ai, so the server uses provider openrouter, which reads only AI_PROVIDER_KEY, whatever AI_PROVIDER=${AI_PROVIDER} says)"
      return 1
    elif [[ "$provider" == "host" || "$provider" == "amazon_bedrock" ]]; then
      log_error "AI_PROVIDER_KEY env var not set (the server ignores it for AI_PROVIDER=${provider}, but this script requires it: any dummy value passes)"
      return 1
    elif is_anthropic_provider "$provider"; then
      log_error "AI_PROVIDER_KEY env var not set. AI_PROVIDER=${provider} needs it or ANTHROPIC_API_KEY"
      return 1
    elif [[ "$provider" != "openai" || -z "${OPENAI_API_KEY:-}" ]]; then
      log_error "AI_PROVIDER_KEY env var not set (AI_PROVIDER=${provider} needs it: ANTHROPIC_API_KEY is read only for anthropic, anthropic_opus and anthropic_haiku)"
      return 1
    fi
  fi
}

# Parse arguments
KUBECONFIG_PATH="${KUBECONFIG:-}"
SYNC_CI_SECRETS=false
while [[ $# -gt 0 ]]; do
  case $1 in
    --kubeconfig)
      KUBECONFIG_PATH="$2"
      shift 2
      ;;
    --sync-ci-secrets)
      SYNC_CI_SECRETS=true
      shift
      ;;
    *)
      log_error "Unknown option: $1"
      echo "Usage: $0 [--kubeconfig /path/to/kubeconfig] [--sync-ci-secrets]"
      exit 1
      ;;
  esac
done

# ══════════════════════════════════════════════════════════════════════════
# Step 1: Validate Configuration
# ══════════════════════════════════════════════════════════════════════════

log_info "Validating configuration..."

# Check kubeconfig
if [[ -z "$KUBECONFIG_PATH" ]]; then
  log_error "KUBECONFIG not set. Use --kubeconfig flag or set KUBECONFIG env var"
  exit 1
fi

if [[ ! -f "$KUBECONFIG_PATH" ]]; then
  log_error "Kubeconfig not found: ${KUBECONFIG_PATH}"
  exit 1
fi

export KUBECONFIG="$KUBECONFIG_PATH"
log_ok "Kubeconfig: ${KUBECONFIG}"

# Verify kubectl connectivity
log_info "Verifying cluster connectivity..."
if ! kubectl cluster-info &>/dev/null; then
  log_error "Cannot connect to cluster with kubeconfig: ${KUBECONFIG}"
  exit 1
fi
log_ok "Connected to cluster"

# Check AI provider configuration
log_info "Validating AI provider configuration..."
validate_ai_provider_config || exit 1

log_ok "AI Provider: ${AI_PROVIDER}"
log_ok "AI Model: ${AI_MODEL}"

select_embeddings_credentials || exit 1

# ══════════════════════════════════════════════════════════════════════════
# Step 1b: Install CloudNativePG operator (CRDs)
# ══════════════════════════════════════════════════════════════════════════
#
# charts/templates/postgres-cluster.yaml renders a `Cluster` CRD
# (postgresql.cnpg.io/v1) for the audit-trail Postgres whenever
# postgres.enabled=true (chart default since PRD #40, ce5fc5eb). The Helm
# install fails with "no matches for kind Cluster in version
# postgresql.cnpg.io/v1: ensure CRDs are installed first" unless the CNPG
# operator is already running. nlp.nu's `main apply cnpg` covers this for
# the full cluster-bootstrap flow, but defaults to --cnpg-enabled=false and
# isn't part of this script's path — so it has to be installed here too.
#
# MUST use the same Helm release (name "cnpg", namespace "cnpg-system",
# `--repo https://cloudnative-pg.github.io/charts`) that scripts/cnpg.nu's
# `main apply cnpg` uses — not a pinned raw manifest. A raw `kubectl apply`
# of a versioned manifest creates a *second*, differently-named Deployment
# (cnpg-controller-manager) alongside cnpg.nu's Helm-managed one
# (cnpg-cloudnative-pg-...), and the two operators then fight over the same
# Cluster CRD's mutating/validating webhooks forever ("Mutating webhook
# seems not installed, applying changes" looping in the operator logs).
# Confirmed 2026-07-18: this exact conflict got the raw manifest's stale
# 2023-era CNPG 1.20.0 (whose default postgresImageName predates Postgres
# 18) fighting a modern Helm-installed CNPG over a Postgres 18.4 cluster,
# permanently stuck in "Primary instance is being restarted without a
# switchover" with the pod never actually recreated. `helm upgrade
# --install` is idempotent against cnpg.nu's own install — re-running
# either just upgrades the same release, never creates a competing one.
# Pinning a chart version of that same release (--version below) is not what
# this rule forbids: it creates no second operator.
log_info ""
log_info "═══════════════════════════════════════════════════════════"
log_info "Installing CloudNativePG operator (audit-trail Postgres CRDs)..."
log_info "═══════════════════════════════════════════════════════════"

# --version 0.30.0 is chart cloudnative-pg 0.30.0 (appVersion 1.31.0), the
# newest in the repository and the one the dev cluster already ran on
# 2026-12-13 (`helm show chart` and `helm search repo --versions`) -- not an
# upgrade, just freezing the version. Unpinned, every run takes whichever chart
# CNPG released last, and the operator's default Postgres image (the audit
# Postgres uses it while postgres.imageName is empty) changes with it. Keep
# the three installs (scripts/cnpg.nu, this script and
# tests/integration/infrastructure/run-integration-tests.sh) on one version;
# bump them together as docs/dev/dev-environment.md says.
helm upgrade --install cnpg cloudnative-pg \
  --repo https://cloudnative-pg.github.io/charts \
  --version 0.30.0 \
  --namespace cnpg-system --create-namespace --wait --timeout=300s || {
  log_error "CloudNativePG operator failed to become ready"
  exit 1
}
log_ok "CloudNativePG operator ready"

# ══════════════════════════════════════════════════════════════════════════
# Step 2: Deploy nlp-ms via Helm
# ══════════════════════════════════════════════════════════════════════════

log_info ""
log_info "═══════════════════════════════════════════════════════════"
log_info "Deploying nlp-ms MCP server via Helm..."
log_info "═══════════════════════════════════════════════════════════"

# Create nlp-ms namespace
log_info "Creating nlp-ms namespace..."
kubectl create namespace nlp-ms --dry-run=client -o yaml | kubectl apply -f -
log_ok "Namespace nlp-ms ready"

# Create secrets. The values reach kubectl through a pipe (print_secret_entries),
# never as arguments: see that function.
log_info "Creating nlp-ms-secrets..."
select_dispatch_token_secret || exit 1
select_plugin_tokens || exit 1
validate_secret_entries || exit 1
# The restart-pending annotation (when due) goes into the same apply, so a run that
# dies before the restart leaves the restart recorded in the cluster
# (select_dispatch_token_secret, review CR-005 of PR #503).
kubectl --namespace nlp-ms create secret generic nlp-ms-secrets \
  --from-env-file=<(print_secret_entries) \
  --dry-run=client -o yaml | mark_restart_pending | kubectl apply -f -
log_ok "Secrets created"
if [[ "$DISPATCH_RESTART_PENDING" == 1 ]]; then
  RESTART_STILL_DUE=1
  trap report_unfinished_restart EXIT
fi
# A plugin token that changed reaches the running plugin and server only when they restart, which this
# script leaves to the person (select_plugin_tokens, GitHub #640): said here, and again at the end.
if [[ "${PLUGIN_TOKENS_CHANGED:-0}" == 1 ]]; then
  report_plugin_tokens_changed
fi

# Corporate TLS-intercepting proxy CA (optional): if ./corporate-ca.pem
# exists (gitignored, machine-specific — e.g. exported from a Netskope/
# Zscaler MITM proxy per CLAUDE.md's troubleshooting note), publish it as a
# ConfigMap so the chart's corporateCa.* values can mount it into nlp-ms and
# set NODE_EXTRA_CA_CERTS. Without this, outbound calls to AI/embedding
# providers fail with "self-signed certificate in certificate chain" on
# networks that intercept TLS.
if [[ -f "${PROJECT_ROOT}/corporate-ca.pem" ]]; then
  log_info "Publishing corporate-ca.pem as ConfigMap (corporate proxy CA detected)..."
  kubectl --namespace nlp-ms create configmap nlp-ms-corporate-ca \
    --from-file=corporate-ca.pem="${PROJECT_ROOT}/corporate-ca.pem" \
    --dry-run=client -o yaml | kubectl apply -f -
  log_ok "Corporate CA ConfigMap ready"
fi

# KB git-sync (PRD #1): replaces the external dot-ai-controller's
# GitKnowledgeSource sync (silently ingests zero content for every doc
# despite reporting success) with an in-repo CronJob worker. Only enabled
# when a git token is available; the secret above already has it set.
#
# This deploys through the nlp-ms-stack umbrella release, not a standalone
# "nlp-ms" release — values for the nlp-ms subchart must be prefixed
# "nlp-ms." Installing a bare "dot-ai" release here previously collided
# with nlp-ms-stack's release-owned resources (e.g. ServiceAccount
# ownership annotation mismatch) since that's the release actually
# running.
KNOWLEDGE_SYNC_FLAGS=()
if [[ -n "${NLP_MS_GIT_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  KNOWLEDGE_SYNC_FLAGS=(
    --set "nlp-ms.knowledgeSync.enabled=true"
    --set-string "nlp-ms.knowledgeSync.sources[0].name=company-operations"
    --set-string "nlp-ms.knowledgeSync.sources[0].repository.url=https://github.com/prageethwarnak/im"
    --set-string "nlp-ms.knowledgeSync.sources[0].repository.branch=main"
    --set-string "nlp-ms.knowledgeSync.sources[0].repository.secretRef.name=nlp-ms-secrets"
    --set-string "nlp-ms.knowledgeSync.sources[0].repository.secretRef.key=git-token"
    --set-string "nlp-ms.knowledgeSync.sources[0].basePath=baseline/nlp-kb"
    --set-string "nlp-ms.knowledgeSync.sources[0].schedule=0 */6 * * *"
  )
fi

# Corporate CA (see the ConfigMap-publish step above). Scalar values, so
# --set here is safe under --reuse-values — unlike extraEnv/array values,
# this doesn't wipe out anything set outside this script.
CORPORATE_CA_FLAGS=()
if [[ -f "${PROJECT_ROOT}/corporate-ca.pem" ]]; then
  CORPORATE_CA_FLAGS=(
    --set "nlp-ms.corporateCa.configMapName=nlp-ms-corporate-ca"
  )
fi

# Deploy via Helm
# --reuse-values preserves anything set outside this script (ingress TLS/
# annotations, OTEL tracing extraEnv, qdrant persistence, knowledge dedup
# threshold, etc.) across re-runs. extraEnv is intentionally NOT set here:
# Helm --set replaces whole arrays rather than merging, so setting it would
# wipe out existing entries (e.g. OTEL_* tracing vars) rather than add to
# them. QDRANT_URL is auto-derived by the chart from the release name
# (see charts/templates/plugin-deployment.yaml) and needs no override;
# KNOWLEDGE_DEDUPLICATION_ENABLED/KNOWLEDGE_SIMILARITY_THRESHOLD now have
# first-class values (nlp-ms.knowledge.deduplication.*) instead.
#
# nlp-ms.secrets.* are forced empty on purpose: this release's recorded
# values already have them populated from a past install, and the chart's
# secret.yaml template only renders (and Helm only tries to own/create the
# Secret) when at least one is non-empty. The nlp-ms-secrets Secret is
# managed exclusively by the kubectl apply step above, not by Helm — if
# Helm ever renders it here, `--reuse-values` will keep carrying forward
# whatever secrets.* was previously set, so it must be pinned empty on
# every upgrade, not just this one, or the object clashes with the
# kubectl-managed one (ownership annotation mismatch, same as the
# ServiceAccount conflict this rewrite fixes for the release name).
# charts/nlp-ms-stack/Chart.yaml declares nlp-ms as a local file://..
# dependency (so dev deploys always use this repo's current source, not
# a stale published version), but the packaged .tgz file is gitignored —
# regenerate it from local source on every apply, or `helm upgrade`
# silently uses whatever was last packaged. This is exactly the bug hit
# 2026-07-15: a stale vendored dot-ai-1.23.0.tgz (from
# before this session's package rename) made every chart template change
# invisible on the dev cluster until manually fixed. Mirrors the same
# protective habit scripts/nlp-ms.nu already has.
log_info "Updating Helm dependencies..."
helm dependency update "${PROJECT_ROOT}/charts/nlp-ms-stack"

log_info "Deploying nlp-ms-stack via Helm chart..."
# nlp-ms.plugins.agentic-tools.image.* overrides below: without them the
# chart defaults to the private GHCR image
# (ghcr.io/prageethwarnak/nlp-ms-agentic-tools) with no imagePullSecret, so
# the pod sits in ImagePullBackOff and the KB-sync job's
# PluginDiscoveryError never resolves. Mirrors nlp.nu's `main setup`
# handling of the same image (see its own comment there). Requires
# `docker build --tag nlp-ms-agentic-dev-tools-local:latest packages/agentic-tools`
# + `kind load docker-image nlp-ms-agentic-dev-tools-local:latest --name nlp-ms-dev`
# (or `--name nlp-ms` if you're still on a pre-2026-07-24 cluster — see
# docs/dev/dev-environment.md's "Cluster rename" note) beforehand, same as nlp-ms-dev-local.
# KNOWLEDGE_SYNC_FLAGS (no git token), CORPORATE_CA_FLAGS (no corporate-ca.pem)
# and EMBEDDINGS_HELM_FLAGS (select_embeddings_credentials; no embeddings key)
# can be empty. The ${a[@]+"${a[@]}"} form expands an empty array under
# `set -u` in every bash, macOS's bash 3.2 (the #!/bin/bash of `npm run
# dev:deploy`) included, where a plain "${a[@]}" stops the script (GitHub
# issue #510). Use it for any array that can be empty.
helm upgrade --install nlp-ms-stack "${PROJECT_ROOT}/charts/nlp-ms-stack" \
  --namespace nlp-ms \
  --reuse-values \
  --set nlp-ms.ai.provider="${AI_PROVIDER}" \
  --set nlp-ms.ai.model="${AI_MODEL}" \
  --set nlp-ms.ai.baseURL="${AI_PROVIDER_BASE_URL:-}" \
  --set nlp-ms.image.repository=nlp-ms-dev-local \
  --set nlp-ms.image.tag=latest \
  --set nlp-ms.image.pullPolicy=Never \
  --set nlp-ms.ingress.enabled=true \
  --set nlp-ms.qdrant.enabled=true \
  --set nlp-ms.plugins.agentic-tools.enabled=true \
  --set nlp-ms.plugins.agentic-tools.image.repository=nlp-ms-agentic-dev-tools-local \
  --set nlp-ms.plugins.agentic-tools.image.tag=latest \
  --set nlp-ms.plugins.agentic-tools.image.pullPolicy=Never \
  --set nlp-ms.secrets.auth.token= \
  --set nlp-ms.secrets.anthropic.apiKey= \
  --set nlp-ms.secrets.openai.apiKey= \
  --set nlp-ms.secrets.aiProviderKey= \
  --set nlp-ms.secrets.customEmbeddings.apiKey= \
  --set nlp-ms.secrets.dispatchToken.token= \
  --set nlp-ms.secrets.icMsBearerToken.token= \
  --set nlp-ms.secrets.idMsBearerToken.token= \
  --set nlp-ms.secrets.pluginServerToken.token= \
  --set nlp-ms.secrets.pluginWorkerToken.token= \
  --set nlp-ms.intent.dispatch.icMsBaseUrl=http://stub-ic-ms.stub-services.svc.cluster.local:3000 \
  --set nlp-ms.intent.dispatch.idMsBaseUrl=http://stub-id-ms.stub-services.svc.cluster.local:3001 \
  ${KNOWLEDGE_SYNC_FLAGS[@]+"${KNOWLEDGE_SYNC_FLAGS[@]}"} \
  ${CORPORATE_CA_FLAGS[@]+"${CORPORATE_CA_FLAGS[@]}"} \
  ${EMBEDDINGS_HELM_FLAGS[@]+"${EMBEDDINGS_HELM_FLAGS[@]}"} \
  --timeout 8m

log_ok "Helm deployment initiated"

# The server reads the dispatch secret from the nlp-ms-secrets Secret as an env
# var, resolved when its pod starts, and the chart rolls no pod when only that
# Secret changes: restart it, or it keeps signing with the old (guessable) value
# (select_dispatch_token_secret, reviews CR-003 and CR-005 of PR #503). The Secret
# carries the restart-pending annotation until this succeeds, so a run that never
# gets here leaves the restart to the next one.
if [[ "${DISPATCH_RESTART_PENDING:-0}" == 1 ]]; then
  log_info "Restarting nlp-ms so the server signs with the new dispatch secret..."
  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms || {
    log_error "Could not restart nlp-ms: the running server still has the old dispatch secret until its pod restarts. Restart it with: kubectl --namespace nlp-ms rollout restart deployment/nlp-ms (the next npm run dev:deploy also restarts it: the Secret keeps ${RESTART_PENDING_ANNOTATION})"
    exit 1
  }
  RESTART_STILL_DUE=0
  clear_restart_pending
fi

# Wait for nlp-ms deployment
log_info "Waiting for nlp-ms deployment to be ready..."
kubectl --namespace nlp-ms rollout status deployment/nlp-ms --timeout=5m || {
  log_error "nlp-ms deployment failed to become ready"
  kubectl --namespace nlp-ms logs -l app.kubernetes.io/name=nlp-ms --tail=50
  exit 1
}
log_ok "nlp-ms deployment ready"

# ══════════════════════════════════════════════════════════════════════════
# Step 3: Deploy Stubs for M3 Testing
# ══════════════════════════════════════════════════════════════════════════

log_info ""
log_info "═══════════════════════════════════════════════════════════"
log_info "Deploying stub IC-MS and ID-MS for M3 write-flow testing..."
log_info "═══════════════════════════════════════════════════════════"

"${PROJECT_ROOT}/scripts/deploy-stubs-to-dev.sh" --kubeconfig "${KUBECONFIG}" || {
  log_error "Failed to deploy stubs"
  exit 1
}

log_ok "Stubs deployed successfully"

# ══════════════════════════════════════════════════════════════════════════
# Step 4: Verify Complete Setup
# ══════════════════════════════════════════════════════════════════════════

log_info ""
log_info "═══════════════════════════════════════════════════════════"
log_info "Verifying complete setup..."
log_info "═══════════════════════════════════════════════════════════"

echo ""
log_info "nlp-ms namespace:"
kubectl --namespace nlp-ms get pods -o wide

echo ""
log_info "stub-services namespace:"
kubectl --namespace stub-services get pods -o wide

echo ""
log_info "Checking connectivity..."

# Check nlp-ms pod logs for startup errors. Select the server pod by its
# component: app.kubernetes.io/name=nlp-ms alone also matches the chart's
# CronJob and Job pods (kb-reconcile pods are kept 24 hours), and .items[0]
# could be one of those (GitHub issues #404, #416).
NLP_MS_POD=$(kubectl --namespace nlp-ms get pods -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [[ -n "$NLP_MS_POD" ]]; then
  # Previously piped through `head -5` before the `if`, so bash's default
  # (no pipefail) tested `head`'s exit status -- which is 0 regardless of
  # whether grep matched anything -- making the warn branch fire
  # unconditionally, and truncating output to 5 lines masked any error past
  # that (cross-agent review CR-008, 2026-07-28). Check grep's own exit code
  # directly, then show more matched lines.
  if kubectl --namespace nlp-ms logs "$NLP_MS_POD" 2>/dev/null | grep -qi "error\|failed"; then
    log_warn "Potential errors in nlp-ms logs (may be non-critical startup warnings):"
    kubectl --namespace nlp-ms logs "$NLP_MS_POD" 2>/dev/null | grep -i "error\|failed" | head -20
  else
    log_ok "nlp-ms logs look good"
  fi
fi

# ══════════════════════════════════════════════════════════════════════════
# Step 5: Summary
# ══════════════════════════════════════════════════════════════════════════

echo ""
echo -e "${GREEN}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║${NC} Development Environment Deployment Complete!             ${GREEN}║${NC}"
echo -e "${GREEN}╠════════════════════════════════════════════════════════════╣${NC}"
echo -e "${GREEN}║${NC} nlp-ms MCP Server:                                       ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   Namespace: nlp-ms                                      ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   Provider: ${AI_PROVIDER}${NC}$(printf '%*s' $((31 - ${#AI_PROVIDER})) '')${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   Model: ${AI_MODEL}${NC}$(printf '%*s' $((39 - ${#AI_MODEL})) '')${GREEN}║${NC}"
echo -e "${GREEN}║${NC}                                                         ${GREEN}║${NC}"
echo -e "${GREEN}║${NC} Stub Services (M3 Write Flows):                         ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   Namespace: stub-services                              ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   • stub-ic-ms (Intent Management)                      ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   • stub-id-ms (Intent Definition)                      ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}                                                         ${GREEN}║${NC}"
echo -e "${GREEN}║${NC} Next Steps:                                              ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   1. Test with: npm run test:integration:batch:intent   ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   2. Monitor logs: the command below this box              ${GREEN}║${NC}"
echo -e "${GREEN}║${NC}   3. Cleanup: ./scripts/teardown-dev-stubs.sh            ${GREEN}║${NC}"
echo -e "${GREEN}╚════════════════════════════════════════════════════════════╝${NC}"
echo ""
# Printed below the box because the command is wider than the box (GitHub
# issue #416, cross-agent review CR-001). The selector names the server pod:
# app.kubernetes.io/name=nlp-ms alone also matches CronJob and Job pods (#404).
echo "Monitor the server's logs:"
echo "  kubectl logs -f -n nlp-ms -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server"
echo ""
if [[ "${PLUGIN_TOKENS_CHANGED:-0}" == 1 ]]; then
  report_plugin_tokens_changed
  echo ""
fi

# ══════════════════════════════════════════════════════════════════════════
# Step 6: Sync CI Secrets (opt-in)
# ══════════════════════════════════════════════════════════════════════════

if [[ "$SYNC_CI_SECRETS" == "true" ]]; then
  echo ""
  log_info "Syncing current credentials to CI (--sync-ci-secrets)..."
  "$PROJECT_ROOT/scripts/sync-ci-secrets.sh"
else
  log_info "Skipping CI secret sync. Run with --sync-ci-secrets, or"
  log_info "  ./scripts/sync-ci-secrets.sh directly, to keep CI's credentials current."
fi
