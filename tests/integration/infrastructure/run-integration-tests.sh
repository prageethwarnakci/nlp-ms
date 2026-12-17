#!/usr/bin/env bash

# Integration Test Runner — Batched Mode
# ========================================
# Manages the complete integration test lifecycle with batched execution:
# 1. Build the project
# 2. Create Kind cluster with operators
# 3. Deploy nlp-ms via Helm
# 4. Run integration tests in batches (sequential, to avoid server overload)
#
# Usage:
#   ./run-integration-tests.sh                                            # Run ALL batches
#   ./run-integration-tests.sh --batch intent                             # Run one batch
#   ./run-integration-tests.sh --file intent-resolution-1.test.ts         # Run single test file
#   ./run-integration-tests.sh auth-rejection                             # Bare names: filename filters (CI matrix uses this)
#   ./run-integration-tests.sh --test "Edge Cases"                        # Run tests matching pattern (vitest -t regex)
#   ./run-integration-tests.sh --changed --skip-build --skip-cluster        # Run only NEW tests vs HEAD (uncommitted)
#   ./run-integration-tests.sh --changed main --skip-build --skip-cluster    # Run only NEW tests added since 'main'
#   ./run-integration-tests.sh --skip-cluster --batch intent                # Reuse cluster
#   ./run-integration-tests.sh --skip-build --skip-cluster --batch intent   # Fastest: skip both
#   ./run-integration-tests.sh --skip-batch 'heavy-*'                     # Skip batches (glob)
#   ./run-integration-tests.sh --watch --test "surgical"                  # Watch mode (rerun on changes)
#   ./run-integration-tests.sh --parallel                                 # Run compatible batches in parallel
#   ./run-integration-tests.sh --rerun-failed                             # Re-run only failed tests
#   ./run-integration-tests.sh --dry-run                                  # Show what would run, don't execute
#   ./run-integration-tests.sh --validate-env                             # Check required env vars
#   ./run-integration-tests.sh --check-cluster                            # Verify cluster is healthy
#   ./run-integration-tests.sh --print-cluster-identity                   # Show the test cluster's name, kubeconfig, ports, URL and images (changes nothing)
#   ./run-integration-tests.sh --force-delete-cluster                     # Replace the cluster even while another run uses it
#   ./run-integration-tests.sh --summary                                  # Show quick pass/fail summary
#   ./run-integration-tests.sh --list-batches                             # List batches
#
# Environment variable overrides (set before running):
#   SKIP_PROMETHEUS=true    Skip Prometheus + MCP server (saves ~1Gi; not needed for intent/KB tests)
#   SKIP_KYVERNO=true       Skip Kyverno policy engine (saves ~512Mi)
#   SKIP_CNPG=true          Skip CloudNativePG operator (saves ~256Mi)
#   SKIP_JAEGER=true        Skip Jaeger tracing sink (no test asserts on it; also disables
#                           OTEL_TRACING_ENABLED on the nlp-ms deploy so it isn't exporting
#                           into a void)
#
# Which test cluster (GitHub #615; unset, it is the one the project has always used, so CI is unchanged):
#   NLP_MS_TEST_CLUSTER=<name>   Work on the Kind cluster <name> (default nlp-ms-test), beside other clusters on this machine.
#                           Its kubeconfig (./tmp/<name>/kubeconfig-test.yaml), its two images and its Kind config follow the name.
#   NLP_MS_TEST_INGRESS_PORT, NLP_MS_TEST_HTTPS_PORT, NLP_MS_TEST_API_PORT, NLP_MS_TEST_JAEGER_PORT, NLP_MS_TEST_OTLP_PORT
#                           The five host ports of the cluster (defaults 8180, 8443, 3100, 16686, 4318); the ingress URL
#                           follows the first. NLP_MS_TEST_KUBECONFIG names the kubeconfig: kubeconfig-test.yaml, the derived one or
#                           one inside ./tmp/<name>/ (any other file may be another cluster's, and is refused). Defaults, rules and
#                           derived values: cluster-identity.sh, the only file that holds them; --print-cluster-identity shows them.
#   A fresh run deletes the cluster of that name before it creates it, so give each run (each worktree, each agent) its own name.
#   It refuses while another run on this machine is using that cluster (GitHub #656, cluster-users.sh), unless
#   --force-delete-cluster is given. A --skip-cluster run is refused while another run is deleting it.
#
# AI key (checked by validate_environment, --validate-env):
#   AI_PROVIDER_KEY    The key for any AI_PROVIDER.
#   ANTHROPIC_API_KEY  Accepted instead only when AI_PROVIDER is unset or anthropic,
#                      anthropic_opus or anthropic_haiku: the server reads it for no
#                      other provider. OPENAI_API_KEY is accepted instead for openai.
#                      An openrouter.ai AI_PROVIDER_BASE_URL makes the server use
#                      openrouter, which reads only AI_PROVIDER_KEY, so it is then
#                      required whatever AI_PROVIDER says. It is also required for host
#                      and amazon_bedrock, although the server ignores it for them (any
#                      dummy value passes).
#
# Example: lightweight intent-only run
#   SKIP_PROMETHEUS=true ./run-integration-tests.sh --batch intent
#
# Batches (run in this order):
#   infra               — openapi, version, plugin, plugin-auth, dispatch-rest-envelope, dispatch-class-trust,
#                          dispatch-target-id-path, malformed-request-target,
#                          request-url-userinfo-logs
#   kb                  — manage-knowledge, knowledge-rest-api, kb-deduplication,
#                          kb-concurrent-ingest, kb-reingest, kb-reingest-fixture-ensure,
#                          kb-gitknowledgesource-sync, plugin-job-admission
#   intent              — the 14 intent-resolution-*.test.ts files (AI + KB),
#                          local only: CI runs them as the six shards intent-a to intent-f below
#   intent-edge         — intent-edge-cases-1, intent-edge-cases-2, intent-edge-cases-3,
#                          domain-ambiguity-override-gate,
#                          dispatch-intent-no-bearer-in-response,
#                          dispatch-verdict-tokens
#                          (edge/security/validation, the first three split from one file)
#   spec                — spec-authoring-end-to-end (NLP-driven spec creation)
#   authentication      — auth-rejection, mcp-client-auth, copilot-provider
#                          (copilot-provider self-skips unless AI_PROVIDER=copilot
#                          + GITHUB_COPILOT_TOKEN are set)
#
# Not in the run order above: intent-a to intent-f, the six intent-resolution
# shards CI runs (jobs intent-resolution-a to intent-resolution-f), one worker
# each, together the same 14 files as `intent`. Run one with --batch intent-a.

set -e

# Run from the repo root, whatever directory the script was started in (GitHub issue #458). Everything below
# uses repo-relative paths (./kubeconfig-test.yaml, ./tmp, ./charts, tests/integration/..., the vitest config),
# so from any other directory `--check-cluster` reported "Cluster exists but kubectl cannot access it" and a
# real run failed in odd places. The script lives three levels below the root: tests/integration/infrastructure.
# A caller that already runs it from the root (the npm scripts, CI) is unaffected: the cd is then a no-op.
# CDPATH= : a relative cd target is looked up in an exported $CDPATH first (and the directory is printed), which
# could land in another checkout. `--` keeps a script path that starts with a dash from being read as an option.
# The runner dir goes into a variable, because a failing `dirname` inside `cd "$(...)"` does not trip `set -e`.
# The marker check stops the run when ../../.. is not the repo root (a symlinked or copied script); the vitest
# config is a file the runner needs at the root anyway (`--config=vitest.integration.config.ts`).
RUNNER_DIR=$(dirname -- "${BASH_SOURCE[0]}") || exit 1
CDPATH= cd -- "$RUNNER_DIR/../../.." || exit 1
if [[ ! -f vitest.integration.config.ts ]]; then
  echo "run-integration-tests.sh: cannot find the repo root: expected vitest.integration.config.ts in $PWD, three levels above the script (tests/integration/infrastructure). Run the script from its place in the checkout, not from a copy or a symlink." >&2
  exit 1
fi
unset RUNNER_DIR

# ── Configuration ──────────────────────────────────────────────────────────

# The identity of the test cluster (name, kubeconfig, host ports, ingress URL, image names, rendered Kind config) comes from
# NLP_MS_TEST_* settings whose defaults are today's values, in cluster-identity.sh (GitHub #615), which alone holds those
# literals. An unusable setting stops the run here, for every mode, before anything is created or deleted. The path is
# relative to the repo root, which the runner has entered above.
# shellcheck source-path=SCRIPTDIR source=cluster-identity.sh
source ./tests/integration/infrastructure/cluster-identity.sh || exit 1
# Which runs use that cluster, so that none deletes it under another (GitHub #656).
# shellcheck source-path=SCRIPTDIR source=cluster-users.sh
source ./tests/integration/infrastructure/cluster-users.sh || exit 1

TEST_AUTH_TOKEN="test-auth-token-integration"
# Assigned, never read from the caller's environment: a stray MCP_URL must not point the run at another cluster.
MCP_URL="${NLP_MS_TEST_MCP_URL}"
TEST_ARGS=()

# Batch definitions: files%maxForks%testTimeout%description[%test_name_pattern]
# (the second field is the worker count: run_one_batch() passes it to vitest as
# --maxWorkers; the field keeps its historical name, maxForks)
# The optional 5th field is a regex passed to vitest --test-name-pattern to
# run only matching describe/test names within the file.
# resource-check.test.ts is unit-only (checkHeadroom/parseCpuMillis/
# parseMemoryMi -- no kubectl, no cluster needed): the actual resource
# pressure fail-fast gate is check_resource_headroom() + check_node_pressure_
# conditions() below, run in bash right after cluster creation and before
# any pod deploys, since a Vitest file physically cannot run early enough to
# preflight anything (Step 2 below already fully deploys or already exits
# before Step 3 starts Vitest). Kept first here only because it's the
# fastest, dependency-free file in the batch -- ordering has no fail-fast
# significance anymore. resource-check-bash.test.ts is the companion that
# actually exercises those two bash functions (extracted from this script at
# test-run time, kubectl stubbed via PATH) rather than a TS-mirrored copy of
# their math -- see PR #81 cross-agent review CR-002.
BATCH_INFRA='tests/integration/infrastructure/resource-check.test.ts tests/integration/infrastructure/resource-check-bash.test.ts tests/integration/infrastructure/vitest-invocation-race-guard.test.ts tests/integration/infrastructure/local-server-dispatch.test.ts tests/integration/infrastructure/infrastructure.test.ts tests/integration/infrastructure/secret-credential-removal.test.ts tests/integration/infrastructure/chart-pod-credentials.test.ts tests/integration/infrastructure/chart-server-env.test.ts tests/integration/infrastructure/qdrant-network-policy.test.ts tests/integration/tools/openapi.test.ts tests/integration/tools/version.test.ts tests/integration/tools/plugin.test.ts tests/integration/tools/plugin-auth.test.ts tests/integration/tools/plugin-body-limit.test.ts tests/integration/tools/plugin-reply-timeout.test.ts tests/integration/tools/dispatch-rest-envelope.test.ts tests/integration/tools/dispatch-class-trust.test.ts tests/integration/tools/dispatch-target-id-path.test.ts tests/integration/interfaces/malformed-request-target.test.ts tests/integration/interfaces/request-url-userinfo-logs.test.ts%3%300000%Platform infrastructure (cluster, OpenAPI, version, plugin, HTTP envelope)'
# forks=1: both files mutate the shared KB collection (deleteAll), so they must
# run sequentially within the batch to avoid racing on shared KB state.
BATCH_KB='tests/integration/tools/manage-knowledge.test.ts tests/integration/tools/manage-knowledge-failed-ingest-job.test.ts tests/integration/interfaces/knowledge-rest-api.test.ts tests/integration/tools/kb-deduplication.test.ts tests/integration/tools/kb-concurrent-ingest.test.ts tests/integration/tools/kb-reingest.test.ts tests/integration/tools/kb-reingest-fixture-ensure.test.ts tests/integration/workflows/kb-gitknowledgesource-sync.test.ts tests/integration/tools/plugin-job-admission.test.ts%1%480000%KB ingestion, deduplication, reingest, sync, ingest Job admission'
BATCH_INTENT='tests/integration/tools/intent-resolution-1.test.ts tests/integration/tools/intent-resolution-2.test.ts tests/integration/tools/intent-resolution-3.test.ts tests/integration/tools/intent-resolution-4.test.ts tests/integration/tools/intent-resolution-5.test.ts tests/integration/tools/intent-resolution-6.test.ts tests/integration/tools/intent-resolution-7.test.ts tests/integration/tools/intent-resolution-8.test.ts tests/integration/tools/intent-resolution-9.test.ts tests/integration/tools/intent-resolution-10.test.ts tests/integration/tools/intent-resolution-location-type.test.ts tests/integration/tools/intent-resolution-location-gate-messages.test.ts tests/integration/tools/intent-resolution-gating-warning-messages.test.ts tests/integration/tools/intent-resolution-reasoning-summary.test.ts%1%480000%Intent resolution — core flows (AI + KB)'
# CI splits the intent-resolution job into six shards on six clusters
# (OpenSpec change speed-up-ai-integration-jobs, design D5, first three shards;
# cut-ci-wall-clock-without-skipping-tests, design D4, six): the matrix entries
# intent-resolution-a to intent-resolution-f run `--batch intent-a` to
# `--batch intent-f`. Together the shards list exactly the files of
# BATCH_INTENT above, which stays the local batch and still lists all of them.
# The shards are deliberately NOT in BATCH_ORDER, so a full local run does not
# run any file twice. forks=1 in each, like BATCH_INTENT:
# setupIntentResolutionKb wipes and re-ingests the shared KB in every file,
# which is safe only when the files run one at a time on one cluster; separate
# shards use separate clusters, so one shard's wipe cannot reach another.
# The files are split by their measured durations, the largest shard at about
# 5.4 minutes of tests and the smallest at 5.0 (spans and method:
# baseline-evidence.md E5/E6 of the change cut-ci-wall-clock-without-skipping-tests;
# the partition itself was redone by rebalance-ai-integration-shards, GitHub
# issue #775, from 17 mirror runs: design.md D1); redo the split from them
# when a shard grows past about 6 minutes. Rule D6:
# intent-resolution-location-type.test.ts polls for a sibling to ingest the
# documents it needs and vitest starts a shard's larger files first, so it must
# share its shard with a larger file (here intent-resolution-2, shard E).
# tests/unit/ci/ai-integration-shards.test.ts fails if the shards stop being an
# exact partition of BATCH_INTENT and of the intent-resolution-*.test.ts files,
# or if location-type loses its larger sibling.
BATCH_INTENT_A='tests/integration/tools/intent-resolution-gating-warning-messages.test.ts tests/integration/tools/intent-resolution-7.test.ts tests/integration/tools/intent-resolution-10.test.ts%1%480000%Intent resolution — shard A (AI + KB; CI job intent-resolution-a)'
BATCH_INTENT_B='tests/integration/tools/intent-resolution-reasoning-summary.test.ts tests/integration/tools/intent-resolution-location-gate-messages.test.ts tests/integration/tools/intent-resolution-9.test.ts%1%480000%Intent resolution — shard B (AI + KB; CI job intent-resolution-b)'
BATCH_INTENT_C='tests/integration/tools/intent-resolution-6.test.ts tests/integration/tools/intent-resolution-8.test.ts%1%480000%Intent resolution — shard C (AI + KB; CI job intent-resolution-c)'
BATCH_INTENT_D='tests/integration/tools/intent-resolution-1.test.ts tests/integration/tools/intent-resolution-5.test.ts%1%480000%Intent resolution — shard D (AI + KB; CI job intent-resolution-d)'
BATCH_INTENT_E='tests/integration/tools/intent-resolution-2.test.ts tests/integration/tools/intent-resolution-location-type.test.ts%1%480000%Intent resolution — shard E (AI + KB; CI job intent-resolution-e)'
BATCH_INTENT_F='tests/integration/tools/intent-resolution-4.test.ts tests/integration/tools/intent-resolution-3.test.ts%1%480000%Intent resolution — shard F (AI + KB; CI job intent-resolution-f)'
# forks=1: a local `--batch intent-edge` runs the six files one at a time. CI
# does not use this batch: its intent-edge-cases job passes bare file names, so
# vitest runs those files as concurrent forks (the config default maxWorkers: 30). That
# is a property of how each job is invoked, not of the files. Each file ingests
# its fixture unconditionally in beforeAll and, before each test, only checks that
# its documents are still present and re-ingests what is missing; it does not
# re-ingest the whole fixture before every test (OpenSpec change
# speed-up-ai-integration-jobs, design D1/D4). intent-edge-cases-{1,2,3}.test.ts
# were split from one 43-test file, the third part (13 tests moved unchanged out
# of the first) because that first file alone set the length of the CI job
# (rebalance-ai-integration-shards, GitHub issue #775; see the comment in each
# file). CI's bare stem `intent-edge-cases` reaches all three by substring.
# domain-ambiguity-override-gate.test.ts (PRD #68) stays in this batch
# (forks=1) purely to avoid the overhead of a whole new batch/CI-matrix job for
# one file. dispatch-intent-no-bearer-in-response.test.ts (#238) joined it for
# the same reason: its write cases call resolveIntent, so it needs an AI-capable
# job (not the base-only `infra` batch), and this job runs bare file names as
# concurrent forks, so one more file adds little wall-clock time, unlike the
# sequential intent-a to intent-f shards. dispatch-verdict-tokens.test.ts (#237 Phase 2)
# joined it for the same reason: its honest flow calls resolveIntent.
BATCH_INTENT_EDGE='tests/integration/tools/intent-edge-cases-1.test.ts tests/integration/tools/intent-edge-cases-2.test.ts tests/integration/tools/intent-edge-cases-3.test.ts tests/integration/tools/domain-ambiguity-override-gate.test.ts tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts tests/integration/tools/dispatch-verdict-tokens.test.ts%1%300000%Intent resolution — edge cases (validation, security, constraints, domain-ambiguity override gate)'
BATCH_SPEC='tests/integration/tools/spec-authoring-end-to-end.test.ts%1%300000%Spec authoring — positive workflow%Positive workflow'
BATCH_SPEC_EDGE='tests/integration/tools/spec-authoring-end-to-end.test.ts%1%300000%Spec authoring — edge cases (template-not-found, dispatch token validation)%Negative cases'
# forks=1: auth/session/token state can collide across concurrent workers
# (mirrors CI's base-group-1, which already runs auth-rejection sequentially).
BATCH_AUTHENTICATION='tests/integration/tools/auth-rejection.test.ts tests/integration/tools/mcp-client-auth.test.ts tests/integration/tools/copilot-provider.test.ts%3%300000%Bearer token authentication rejection + outbound MCP client auth'
# Requires CNPG Postgres + Redis (postgres.enabled/cache.enabled — both
# default true in charts/values.yaml, but CI's other matrix jobs pass
# SKIP_CNPG=true to save cluster resources, so this needs its own job
# without that flag).
BATCH_AUDIT='tests/integration/workflows/audit-trail-e2e.test.ts%1%300000%Audit trail — resolve/dispatch persistence, query API, cache (PRD #40)'
# Restarts the nlp-ms Deployment mid-test, so it runs alone (1 worker) and needs CNPG Postgres (the shared
# spent-nonce store, GitHub issue #350). CI job dispatch-spent-nonce-restart.
BATCH_SPENT_NONCE='tests/integration/tools/dispatch-spent-nonce-restart.test.ts%1%600000%Dispatch spent-nonce store survives a server restart (needs CNPG)'
# Raises the nlp-ms Deployment to two replicas with `helm upgrade --reuse-values --set replicaCount=2` and rolls it back to
# one, so it runs alone (1 worker, its tests in order) and needs CNPG Postgres (the shared spent-nonce store and the audit
# trail it writes from both pods; OpenSpec change lift-single-replica-guard, GitHub issue #406). CI job
# multi-replica-mcp-and-nonce. Its resolve step uses the cluster's own AI provider, like the audit batch, and asserts no answer.
# rollout-cpu-preflight.test.ts is the test of that file's capacity preflight (the arithmetic and the parsing of `kubectl describe nodes`
# as pure functions, review finding CR-003). It needs no cluster, like the resource-check tests in BATCH_INFRA, and runs here with the
# file whose preflight it tests. mcp-session-hardening.test.ts (GitHub #436, #438) is here because it lowers mcp.maxSessions with a
# helm upgrade (a rollout, and a cap that would refuse any other file's MCP session), so it too must run alone on its cluster.
BATCH_MULTI_REPLICA='tests/integration/tools/multi-replica-mcp-and-nonce.test.ts tests/integration/tools/rollout-cpu-preflight.test.ts tests/integration/tools/mcp-session-hardening.test.ts%1%900000%Two server replicas: one MCP session, one spent-nonce store, two audit writers; MCP session cap and duplicate ids (needs CNPG)'
# Deterministic AI provider stub (OpenSpec change add-ai-provider-stub-for-integration-tests,
# GitHub issue #241). This batch needs AI_STUB=true: the runner then points the service at the
# stub and deploys it (see the AI_STUB override and deploy blocks below). It is deliberately NOT
# in BATCH_ORDER, like the intent shards above: a full local run uses the caller's live AI
# provider, where the example test's scripted answers would not exist and the test would fail.
# CI runs it as its own job (ai-stub); locally use `npm run test:integration:batch:ai-stub`.
# forks=1: the example test registers its scripts on one shared stub and resets the shared KB.
BATCH_AI_STUB='tests/integration/tools/ai-stub-resolve-intent.test.ts%1%300000%AI provider stub (deterministic AI answers; needs AI_STUB=true, CI job ai-stub)'

BATCH_ORDER=(infra kb intent intent-edge spec spec-edge authentication audit spent-nonce multi-replica)

# ── Colors ─────────────────────────────────────────────────────────────────

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
log_info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR]${NC} $1"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_batch() { echo -e "\n${CYAN}══════════════════════════════════════════════════${NC}"; echo -e "${CYAN} BATCH: $1${NC}"; echo -e "${CYAN}══════════════════════════════════════════════════${NC}"; }

# `kubectl get pods` alone can't tell an "Evicted"/"Error" pod's actual cause
# apart (memory vs. disk pressure vs. something else) -- this repeatedly left
# CI failures ambiguous (e.g. the "version" job's Qdrant evictions on
# 2026-07-21, root cause never confirmed because only `get pods` was
# captured). Call this from any deploy-failure handler alongside `kubectl get
# pods -n <ns>` so the next occurrence has the real reason instead of a guess.
diagnose_pod_pressure() {
  local ns="$1"
  log_warn "── Node conditions (MemoryPressure/DiskPressure/PIDPressure) ──"
  kubectl describe nodes | grep -A6 "^Conditions:" || true
  log_warn "── Node allocated resources ──"
  kubectl describe nodes | grep -A10 "^Allocated resources:" || true
  log_warn "── Non-Running pod reasons in $ns ──"
  for pod in $(kubectl get pods -n "$ns" --no-headers 2>/dev/null | awk '$3 != "Running" && $3 != "Completed" {print $1}'); do
    kubectl get pod "$pod" -n "$ns" -o jsonpath="  ${pod}: reason={.status.reason} message={.status.message}{'\n'}" 2>/dev/null || true
  done
}

# Percent of node allocatable reserved for kubelet/system daemons (coredns,
# kube-proxy, kindnet, etc.) that aren't part of this run's own stack but
# still consume real allocatable capacity.
RESOURCE_RESERVE_PERCENT=10

# Resource pressure preflight: fails fast, with a clear message, if the
# freshly-created node already lacks capacity for what THIS invocation is
# about to deploy -- called right after `kind export kubeconfig`, before
# Kyverno/CNPG/ingress-nginx/Prometheus/Qdrant/stub-services/the app's own
# rollout claim any of the node. A Vitest test file cannot fulfill this
# purpose: by the time Step 3 (Vitest) starts, Step 2 below has already
# either fully deployed everything or already exited on a stuck
# rollout/wait timeout (see git history / Engram topic
# review/resource-pressure-preflight-test for the prior, Vitest-based
# attempt this replaced and why it couldn't actually preflight anything).
#
# Requirements are conditional on the same SKIP_PROMETHEUS/SKIP_KYVERNO/
# SKIP_CNPG/SKIP_JAEGER flags this script already reads, so whichever job
# invokes this script (version, infrastructure, or any other), the check
# reflects what THAT invocation will actually deploy -- not one hardcoded
# full-stack number.
#
# Figures verified fresh 2026-08-02 against this repo's own chart/manifest
# values plus `helm show values` for the third-party charts at the exact
# versions this script now pins them to (do NOT reuse older/stale figures
# without re-verifying): kyverno/kyverno --version 3.8.2, ingress-nginx's
# controller-v1.15.1 release tag (was the unpinned 'main' branch URL until
# CR-001), prometheus-community/prometheus --version 29.20.1, and
# prometheus-mcp-server --version 1.0.0 (already pinned). Pinning these
# means an upstream chart/manifest release can no longer change what gets
# deployed -- and silently invalidate the figures below -- without this
# script being updated to match; before the pin, the gate could pass against
# stale assumptions while a newer chart deployed different resource
# requests underneath it (see CR-001 in the PR #81 cross-agent review).
# prometheus-server + its configmap-reload sidecar + prometheus-mcp-server +
# the CNPG operator + the CNPG-managed Postgres instance all default to
# `resources: {}` (confirmed via `helm show values`) -- zero declared
# request despite real memory usage, so SKIP_PROMETHEUS=false /
# SKIP_CNPG=false contribute 0 to this sum by design, not by omission.
check_resource_headroom() {
  # Always deployed by Step 2 below, regardless of SKIP_* flags:
  #   stub-ic-ms 100m/128Mi, stub-id-ms 100m/128Mi, ingress-nginx-controller
  #   100m/90Mi, qdrant 100m/256Mi, redis-audit-cache 50m/128Mi (cache.enabled
  #   has no SKIP flag), nlp-ms 200m/512Mi, agentic-tools-plugin 100m/128Mi.
  # Deployed only on an opt-in (the blocks below add them): stub-ai-provider
  #   100m/128Mi when AI_STUB=true.
  local total_cpu_m=750
  local total_mem_mi=1370

  if [[ "${SKIP_KYVERNO:-}" != "true" ]]; then
    total_cpu_m=$((total_cpu_m + 100))   # kyverno-admission-controller
    total_mem_mi=$((total_mem_mi + 128))
  fi
  if [[ "${SKIP_JAEGER:-}" != "true" ]]; then
    total_cpu_m=$((total_cpu_m + 50))    # jaeger
    total_mem_mi=$((total_mem_mi + 128))
  fi
  if [[ "${AI_STUB:-}" == "true" ]]; then
    total_cpu_m=$((total_cpu_m + 100))   # stub-ai-provider
    total_mem_mi=$((total_mem_mi + 128))
  fi
  # SKIP_PROMETHEUS / SKIP_CNPG intentionally add nothing -- see comment above.

  local allocatable_cpu_raw allocatable_mem_raw
  allocatable_cpu_raw=$(kubectl get nodes -o jsonpath='{.items[*].status.allocatable.cpu}') || {
    log_error "check_resource_headroom: kubectl get nodes (cpu) failed -- cannot verify node headroom"
    return 1
  }
  allocatable_mem_raw=$(kubectl get nodes -o jsonpath='{.items[*].status.allocatable.memory}') || {
    log_error "check_resource_headroom: kubectl get nodes (memory) failed -- cannot verify node headroom"
    return 1
  }

  # Sum across all nodes (single control-plane node today, but generalizes).
  # CPU is "<n>" (whole cores) or "<n>m" (millicores). Memory is the canonical
  # form Kubernetes prints for a quantity (GitHub #770): "<n>Ki" usually, but
  # "Mi"/"Gi"/"Ti" when the byte count is an exact multiple of that unit, a
  # plain number of bytes, or the decimal "k"/"M"/"G"/"T". Each node is turned
  # into whole MiB, rounded down (what "<n>Ki" always was), then summed. Any
  # other form (an exponent, a fraction, text) stops the run with a message.
  local allocatable_cpu_m=0 allocatable_mem_mi=0 v
  local mem_re='^([0-9]+)(Ki|Mi|Gi|Ti|k|M|G|T)?$' mem_unit_bytes
  for v in $allocatable_cpu_raw; do
    if [[ "$v" == *m ]]; then
      allocatable_cpu_m=$((allocatable_cpu_m + ${v%m}))
    else
      allocatable_cpu_m=$((allocatable_cpu_m + v * 1000))
    fi
  done
  if [[ -z "${allocatable_mem_raw//[[:space:]]/}" ]]; then
    log_error "check_resource_headroom: kubectl returned no node memory quantity -- cannot verify node headroom"
    return 1
  fi
  for v in $allocatable_mem_raw; do
    if [[ ! "$v" =~ $mem_re ]]; then
      log_error "check_resource_headroom: cannot parse node memory quantity '${v}' (expected a number of bytes, or a number with the suffix Ki, Mi, Gi, Ti, k, M, G or T) -- cannot verify node headroom"
      return 1
    fi
    case "${BASH_REMATCH[2]}" in
      Ki) mem_unit_bytes=1024 ;;
      Mi) mem_unit_bytes=1048576 ;;
      Gi) mem_unit_bytes=1073741824 ;;
      Ti) mem_unit_bytes=1099511627776 ;;
      k)  mem_unit_bytes=1000 ;;
      M)  mem_unit_bytes=1000000 ;;
      G)  mem_unit_bytes=1000000000 ;;
      T)  mem_unit_bytes=1000000000000 ;;
      *)  mem_unit_bytes=1 ;;
    esac
    # 10# keeps a leading zero from being read as octal.
    allocatable_mem_mi=$((allocatable_mem_mi + 10#${BASH_REMATCH[1]} * mem_unit_bytes / 1048576))
  done

  # Integer-only reserve math (bash has no floats).
  local usable_cpu_m=$((allocatable_cpu_m * (100 - RESOURCE_RESERVE_PERCENT) / 100))
  local usable_mem_mi=$((allocatable_mem_mi * (100 - RESOURCE_RESERVE_PERCENT) / 100))

  log_info "Resource preflight: node allocatable ${allocatable_cpu_m}m CPU / ${allocatable_mem_mi}Mi memory. Usable after ${RESOURCE_RESERVE_PERCENT}% system reserve: ${usable_cpu_m}m CPU / ${usable_mem_mi}Mi memory. This run's stack requires: ${total_cpu_m}m CPU / ${total_mem_mi}Mi memory."

  if (( usable_cpu_m < total_cpu_m || usable_mem_mi < total_mem_mi )); then
    log_error "Insufficient node headroom for this run's pod stack (see numbers above) -- failing fast instead of waiting through Helm/kubectl deploy timeouts."
    return 1
  fi
}

# Companion check to check_resource_headroom(): a node can have sufficient
# allocatable *totals* on paper and still be unschedulable in practice if
# it's already tainted with MemoryPressure/DiskPressure/PIDPressure (e.g. a
# runner reused across jobs, or disk fill-up from a prior run's images) --
# the exact original failure mode (pods stuck Pending / evicted) this whole
# preflight exists to catch. Checked separately from headroom so either one
# failing gets its own clear message rather than one conflated cause.
check_node_pressure_conditions() {
  local node conds cond_type raw
  local -a pressured=()

  # Plain command substitution (not process substitution) so kubectl's own
  # exit status is checked explicitly: process substitution (`< <(cmd)`)
  # discards a failing cmd's exit status, which would otherwise leave
  # `pressured` empty and this function silently returning 0 (success) on a
  # broken kubectl call -- indistinguishable from "confirmed no pressure".
  raw=$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{range .status.conditions[*]}{.type}{"="}{.status}{" "}{end}{"\n"}{end}') || {
    log_error "check_node_pressure_conditions: kubectl get nodes failed -- cannot verify node pressure state"
    return 1
  }

  while IFS=$'\t' read -r node conds; do
    [[ -z "$node" ]] && continue
    for cond_type in MemoryPressure DiskPressure PIDPressure; do
      if [[ "$conds" == *"${cond_type}=True"* ]]; then
        pressured+=("${node}: ${cond_type}")
      fi
    done
  done <<< "$raw"

  if [[ ${#pressured[@]} -gt 0 ]]; then
    log_error "Node(s) reporting resource pressure: ${pressured[*]}"
    return 1
  fi
}

# Capture the nlp-ms pod log the cluster still retains, for CI to upload as an
# artifact when a test run failed (OpenSpec change capture-failing-request-server-log,
# design D2/D5). Called once from Step 3b; takes no arguments and always returns 0.
#
# The whole output of this script is mirrored into ./tmp/integration-full.log,
# which CI's rerun step greps for AI-provider-transient signatures, and the
# script runs under `set -e`. So everything the capture does is drawn inside one
# private boundary: a staging directory, and a subshell with `set +e` whose
# stdout and stderr go to a file in it. Only one fixed status line ever reaches
# the caller's output (through the spare descriptor 8), never pod-log text, never
# kubectl or helper output. The one command that runs before a private file
# exists (mktemp) has its stderr discarded.
#
# Layout: kubectl output and diagnostics are written in the staging directory
# (./tmp/pod-log-staging.XXXXXX); each artifact file is screened for the CI
# credentials; only the files that passed are moved into
# ./tmp/nlp-ms-pod-artifact/<staging name>/, which is all CI uploads from.
# When NLP_MS_REPLACED_POD_LOG_DIR is set, the logs of the nlp-ms pods a test
# replaced during the run (saved there by tests/integration/tools/helpers/
# outgoing-pod-log.ts, GitHub issue #305) are copied into one more artifact file,
# nlp-ms-replaced-pods.log, screened like the others.
# Self-contained on purpose: it uses no helper of this script.
capture_nlp_ms_pod_log() {
  local staging name selector
  selector="app.kubernetes.io/name=nlp-ms"

  staging=$(mktemp -d ./tmp/pod-log-staging.XXXXXX 2>/dev/null) || staging=""
  if [[ -z "$staging" || ! -d "$staging" ]]; then
    printf '%s\n' "nlp-ms pod log not captured: no staging directory" || true
    return 0
  fi
  name="${staging##*/}"

  (
    set +e
    # The shell reports a failed redirection on stderr, so drop stderr first:
    # with no private file yet, that report is the other bootstrap exception.
    exec 2>/dev/null
    exec >"$staging/capture-stderr" 2>&1 || {
      printf '%s\n' "nlp-ms pod log not captured: no staging directory" >&8
      rm -rf "$staging" 2>/dev/null
      exit 0
    }

    # 1. The log. --tail=-1 is explicit: with a selector kubectl logs defaults
    #    to 10 lines. The file is renamed to its final name only once the call
    #    succeeded, or failed after writing at least one line (then it is
    #    flagged incomplete in the metadata); a half-written log never has the
    #    final name.
    kubectl logs -n nlp-ms -l "$selector" --tail=-1 --prefix=true --request-timeout=60s >"$staging/nlp-ms-pod.log.partial"
    logs_rc=$?
    have_log=0
    lines=""
    if [[ $logs_rc -eq 0 || -s "$staging/nlp-ms-pod.log.partial" ]]; then
      if mv "$staging/nlp-ms-pod.log.partial" "$staging/nlp-ms-pod.log"; then
        have_log=1
        lines=$(wc -l <"$staging/nlp-ms-pod.log")
        lines=${lines//[[:space:]]/}
        case "$lines" in '' | *[!0-9]*) lines="" ;; esac
      fi
    fi
    rm -f "$staging/nlp-ms-pod.log.partial"

    # 1b. The logs of the pods a test replaced during the run (design D3 of OpenSpec
    #     change keep-kb-failure-evidence-across-ttl-and-redeploy). Copied, not moved,
    #     in name order (the helper names each file <ISO time>-<pod>.log, so that is
    #     the order they were saved): what is screened below is exactly what was
    #     copied, and the saved files stay as they are. The final name is given only
    #     once the copy succeeded. Unset: a capture outside the runner, nothing added.
    replaced_state=""
    replaced_files=0
    replaced_lines=""
    if [[ -n "${NLP_MS_REPLACED_POD_LOG_DIR+set}" ]]; then
      replaced_state="not kept"
      if [[ -n "$NLP_MS_REPLACED_POD_LOG_DIR" && -d "$NLP_MS_REPLACED_POD_LOG_DIR" ]]; then
        saved_logs=()
        for saved_log in "$NLP_MS_REPLACED_POD_LOG_DIR"/*.log; do
          if [[ -f "$saved_log" ]]; then saved_logs+=("$saved_log"); fi
        done
        replaced_files=${#saved_logs[@]}
        if [[ $replaced_files -eq 0 ]]; then
          replaced_state="none"
        elif cat "${saved_logs[@]}" >"$staging/nlp-ms-replaced-pods.log.partial" &&
          mv "$staging/nlp-ms-replaced-pods.log.partial" "$staging/nlp-ms-replaced-pods.log"; then
          replaced_state="saved"
          replaced_lines=$(wc -l <"$staging/nlp-ms-replaced-pods.log")
          replaced_lines=${replaced_lines//[[:space:]]/}
          case "$replaced_lines" in '' | *[!0-9]*) replaced_lines="" ;; esac
        else
          replaced_state="not copied"
        fi
        rm -f "$staging/nlp-ms-replaced-pods.log.partial"
      fi
    fi

    # 2. The pods: one line per pod, name, a tab, then each container's restart
    #    count followed by a space.
    kubectl get pods -n nlp-ms -l "$selector" -o 'jsonpath={range .items[*]}{.metadata.name}{"\t"}{range .status.containerStatuses[*]}{.restartCount}{" "}{end}{"\n"}{end}' --request-timeout=60s >"$staging/pods.raw"
    pods_rc=$?
    pod_count=0
    restarted=0
    pod_lines=""
    if [[ $pods_rc -eq 0 ]]; then
      while IFS=$'\t' read -r pod_name pod_counts || [[ -n "$pod_name" ]]; do
        [[ -z "$pod_name" ]] && continue
        pod_count=$((pod_count + 1))
        restart_total=0
        restart_seen=0
        for restart_count in $pod_counts; do
          case "$restart_count" in '' | *[!0-9]*) continue ;; esac
          restart_total=$((restart_total + restart_count))
          restart_seen=1
        done
        if [[ $restart_seen -eq 1 ]]; then
          pod_lines="${pod_lines}pod ${pod_name} restartCount ${restart_total}"$'\n'
          if [[ $restart_total -gt 0 ]]; then restarted=1; fi
        else
          pod_lines="${pod_lines}pod ${pod_name} restartCount unknown (no container status)"$'\n'
        fi
      done <"$staging/pods.raw"
    fi

    # 3. The metadata record: what the log covers and what it does not. The
    #    timestamp tells the initial run's capture from the rerun's.
    {
      echo "nlp-ms pod log capture"
      echo "captured at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
      if [[ $have_log -eq 1 ]]; then
        echo "captured lines: ${lines:-unknown}"
      else
        echo "captured lines: 0"
      fi
      if [[ $pods_rc -ne 0 ]]; then
        echo "pod listing failed (kubectl exit ${pods_rc}): pods and restart counts are unknown"
      elif [[ $pod_count -eq 0 ]]; then
        echo "no pod found matching ${selector} in namespace nlp-ms"
      else
        printf '%s' "$pod_lines"
      fi
      if [[ $restarted -eq 1 ]]; then
        echo "earlier containers' output is not included (a container restarted)"
      fi
      if [[ $have_log -eq 1 && $logs_rc -ne 0 ]]; then
        echo "log is incomplete: kubectl logs exited ${logs_rc} after returning ${lines:-some} lines"
      elif [[ $have_log -eq 0 && $logs_rc -ne 0 ]]; then
        echo "no log file: kubectl logs exited ${logs_rc} before returning any line"
      elif [[ $have_log -eq 0 ]]; then
        echo "no log file: the log could not be saved"
      fi
      case "$replaced_state" in
        saved) echo "logs of pods replaced during the run: ${replaced_files} file(s), ${replaced_lines:-unknown} lines, in nlp-ms-replaced-pods.log" ;;
        none) echo "logs of pods replaced during the run: none saved (no test replaced the nlp-ms pod)" ;;
        "not copied") echo "logs of pods replaced during the run: ${replaced_files} file(s) saved but not copied" ;;
        "not kept") echo "logs of pods replaced during the run: not kept (NLP_MS_REPLACED_POD_LOG_DIR is not a directory)" ;;
      esac
    } >"$staging/nlp-ms-pod.meta"

    # 4. The one fixed status line (suffixes are added below).
    if [[ $pods_rc -eq 0 && $pod_count -eq 0 ]]; then
      status="nlp-ms pod log not captured: no pod found"
    elif [[ $have_log -eq 1 && $logs_rc -eq 0 ]]; then
      if [[ $pods_rc -eq 0 ]]; then
        status="nlp-ms pod log captured: ${lines:-unknown} lines, ${pod_count} pod(s)"
      else
        status="nlp-ms pod log captured: ${lines:-unknown} lines, pod listing failed (kubectl exit ${pods_rc})"
      fi
    elif [[ $have_log -eq 1 ]]; then
      status="nlp-ms pod log captured, incomplete (kubectl exit ${logs_rc}): ${lines:-unknown} lines"
    elif [[ $logs_rc -ne 0 ]]; then
      status="nlp-ms pod log not captured (kubectl exit ${logs_rc})"
    else
      status="nlp-ms pod log not captured: the log could not be saved"
    fi
    if [[ "$replaced_state" == saved ]]; then
      status="$status ; ${replaced_files} replaced-pod log file(s)"
    fi

    # From here capture-stderr is final: the screen and the publish step write
    # their own diagnostics to a file that is never published, so nothing can
    # be appended to an already-screened artifact file.
    exec >"$staging/post-capture.out" 2>&1

    # 5. The credential screen (design D5) over every artifact file. The values
    #    are those of the four credential variables the CI job exports: unset,
    #    empty and shorter than 8 characters are skipped, and identical values
    #    (the two token aliases) are compared once. A value reaches awk through
    #    its environment, never as an argument: it is then not visible in a
    #    process listing and a value starting with "-" is not read as an option.
    #    Fail closed: a file is approved only when every awk run on it exited 0.
    #    Exit 3 means a value was found; any other non-zero status (awk failed,
    #    was killed or could not start) means the file was not checked. Either
    #    way the file is withheld. The run is byte-wise (LC_ALL=C).
    #    awk reads one record (line) at a time and strips the newline after it,
    #    so a value that contains a newline would never be found inside `$0`.
    #    The program therefore matches against the previous records' last
    #    length(v)-1 bytes, a "\n", then the current record: every match that
    #    spans record boundaries is found (the "\n" is exactly the newline that
    #    separated the records). The start of the file is exact: the first
    #    record has no "\n" in front of it, so a value that starts with a
    #    newline is not matched against a file that does not start with one.
    #    The end is not: awk cannot tell "text\n" from "text" after the last
    #    record, so END assumes a final newline and matches the last
    #    length(v)-1 bytes plus "\n". A value that ends with a newline is then
    #    found at the end of a file that ends with it, and it is also reported
    #    for a file that ends with just the value's text and no final newline;
    #    that file is withheld although it holds no newline: deliberately
    #    conservative (fails closed). The work per record is bounded by the
    #    record's length and the value's, so the run stays linear in the file
    #    size.
    vals=()
    for candidate in "${AI_PROVIDER_KEY-}" "${OPENAI_API_KEY-}" "${NLP_MS_GIT_TOKEN-}" "${GHCR_TOKEN-}"; do
      [[ ${#candidate} -lt 8 ]] && continue
      duplicate=0
      for ((i = 0; i < ${#vals[@]}; i++)); do
        if [[ "${vals[i]}" == "$candidate" ]]; then duplicate=1; fi
      done
      if [[ $duplicate -eq 0 ]]; then vals+=("$candidate"); fi
    done

    approved=()
    found=0
    unchecked=0
    for artifact_file in nlp-ms-pod.log nlp-ms-replaced-pods.log nlp-ms-pod.meta capture-stderr; do
      [[ -e "$staging/$artifact_file" ]] || continue
      verdict=0
      for ((i = 0; i < ${#vals[@]}; i++)); do
        V="${vals[i]}" LC_ALL=C awk '
          BEGIN { v = ENVIRON["V"]; n = length(v); prev = "" }
          { s = (NR > 1 ? prev "\n" : "") $0; if (index(s, v)) hit = 1; k = length(s) - n + 2; prev = substr(s, (k < 1 ? 1 : k)) }
          END { if (index(prev "\n", v)) hit = 1; exit (hit ? 3 : 0) }
        ' "$staging/$artifact_file"
        screen_rc=$?
        if [[ $screen_rc -ne 0 ]]; then
          verdict=$screen_rc
          break
        fi
      done
      if [[ $verdict -eq 0 ]]; then
        approved+=("$artifact_file")
      else
        rm -f "$staging/$artifact_file"
        if [[ $verdict -eq 3 ]]; then found=$((found + 1)); else unchecked=$((unchecked + 1)); fi
      fi
    done

    # 6. Publish only the approved files, into this capture's own directory,
    #    so a second capture (the rerun's) never touches the first one's files.
    published=0
    if [[ ${#approved[@]} -gt 0 ]]; then
      mkdir -p "./tmp/nlp-ms-pod-artifact/$name"
      for ((i = 0; i < ${#approved[@]}; i++)); do
        if mv "$staging/${approved[i]}" "./tmp/nlp-ms-pod-artifact/$name/${approved[i]}"; then
          published=$((published + 1))
        fi
      done
    fi
    rm -rf "$staging"

    if [[ $found -gt 0 ]]; then
      status="$status ; $found file(s) withheld: credential value found"
    fi
    if [[ $unchecked -gt 0 ]]; then
      status="$status ; $unchecked file(s) withheld: credential check not completed"
    fi
    if [[ ${#approved[@]} -gt 0 && $published -eq 0 ]]; then
      status="$status ; nothing published"
    elif [[ $published -lt ${#approved[@]} ]]; then
      status="$status ; $published of ${#approved[@]} file(s) published"
    fi
    printf '%s\n' "$status" >&8
    exit 0
  ) 8>&1 || true
  return 0
}


# Capture the logs of the knowledge-ingest Job pods the cluster still retains, for
# CI to upload as an artifact when a test run failed (GitHub issue #283, OpenSpec
# change close-concurrent-cutover-two-active). Every ingest runs as a Job
# (KNOWLEDGE_INGESTION_MODE=job) whose pod logs the version it claimed and its
# cutover decisions; nothing else keeps them. Called once from Step 3b, right after
# capture_nlp_ms_pod_log; takes no arguments and always returns 0.
#
# The same boundary as capture_nlp_ms_pod_log, for the same reasons: a private
# staging directory and a `set +e` subshell whose output goes to a file in it, one
# fixed status line through descriptor 8 and never log text, the same credential
# screen over every artifact file (a unit test pins the two awk programs equal),
# and only screened files published, under ./tmp/kb-ingest-job-artifact/<staging
# name>/. The pods are found by the label src/core/knowledge-ingestion-job.ts gives
# them, in the chart's release namespace. A Job and its pod are deleted
# ttlSecondsAfterFinished after the Job finishes: 300 s by default, 10800 s in a
# cluster this runner deployed (its helm extraEnv sets
# KNOWLEDGE_INGESTION_JOB_TTL_SECONDS, GitHub issue #305), so ingests that finished
# earlier than that are already gone; the metadata says so and lists the pods found.
# Self-contained on purpose: it uses no helper of this script.
capture_kb_ingest_job_logs() {
  local staging name selector
  selector="component=knowledge-ingestion"

  staging=$(mktemp -d ./tmp/kb-ingest-log-staging.XXXXXX 2>/dev/null) || staging=""
  if [[ -z "$staging" || ! -d "$staging" ]]; then
    printf '%s\n' "knowledge-ingest Job logs not captured: no staging directory" || true
    return 0
  fi
  name="${staging##*/}"

  (
    set +e
    exec 2>/dev/null
    exec >"$staging/capture-stderr" 2>&1 || {
      printf '%s\n' "knowledge-ingest Job logs not captured: no staging directory" >&8
      rm -rf "$staging" 2>/dev/null
      exit 0
    }

    # 1. The pods: one line per pod, its name, its Job and its phase.
    kubectl get pods -n nlp-ms -l "$selector" -o 'jsonpath={range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.jobName}{"\t"}{.status.phase}{"\n"}{end}' --request-timeout=60s >"$staging/pods.raw"
    pods_rc=$?
    pod_count=0
    pod_lines=""
    if [[ $pods_rc -eq 0 ]]; then
      while IFS=$'\t' read -r pod_name pod_job pod_phase || [[ -n "$pod_name" ]]; do
        [[ -z "$pod_name" ]] && continue
        pod_count=$((pod_count + 1))
        pod_lines="${pod_lines}pod ${pod_name} job ${pod_job:-unknown} phase ${pod_phase:-unknown}"$'\n'
      done <"$staging/pods.raw"
    fi

    # 2. The logs, each line with its pod and its time (the order of two ingests'
    #    decisions is the point). Renamed to the final name only once the call
    #    succeeded, or failed after writing a line (then marked incomplete).
    kubectl logs -n nlp-ms -l "$selector" --tail=-1 --prefix=true --timestamps=true --request-timeout=60s >"$staging/kb-ingest-jobs.log.partial"
    logs_rc=$?
    have_log=0
    lines=""
    if [[ $logs_rc -eq 0 || -s "$staging/kb-ingest-jobs.log.partial" ]]; then
      if [[ -s "$staging/kb-ingest-jobs.log.partial" ]] && mv "$staging/kb-ingest-jobs.log.partial" "$staging/kb-ingest-jobs.log"; then
        have_log=1
        lines=$(wc -l <"$staging/kb-ingest-jobs.log")
        lines=${lines//[[:space:]]/}
        case "$lines" in '' | *[!0-9]*) lines="" ;; esac
      fi
    fi
    rm -f "$staging/kb-ingest-jobs.log.partial"

    # 3. The metadata record.
    {
      echo "knowledge-ingest Job log capture"
      echo "captured at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
      if [[ $have_log -eq 1 ]]; then
        echo "captured lines: ${lines:-unknown}"
      else
        echo "captured lines: 0"
      fi
      if [[ $pods_rc -ne 0 ]]; then
        echo "pod listing failed (kubectl exit ${pods_rc}): the pods are unknown"
      elif [[ $pod_count -eq 0 ]]; then
        echo "no pod found matching ${selector} in namespace nlp-ms"
      else
        printf '%s' "$pod_lines"
      fi
      echo "a Job and its pod are deleted ttlSecondsAfterFinished after the Job finishes (300 s by default; 10800 s in a cluster this runner deployed, KNOWLEDGE_INGESTION_JOB_TTL_SECONDS): ingests that finished earlier are not included"
      if [[ $have_log -eq 1 && $logs_rc -ne 0 ]]; then
        echo "log is incomplete: kubectl logs exited ${logs_rc} after returning ${lines:-some} lines"
      elif [[ $have_log -eq 0 && $logs_rc -ne 0 ]]; then
        echo "no log file: kubectl logs exited ${logs_rc} before returning any line"
      fi
    } >"$staging/kb-ingest-jobs.meta"

    # 4. The one fixed status line (suffixes are added below).
    if [[ $pods_rc -eq 0 && $pod_count -eq 0 ]]; then
      status="knowledge-ingest Job logs not captured: no pod found"
    elif [[ $have_log -eq 1 && $logs_rc -eq 0 ]]; then
      if [[ $pods_rc -eq 0 ]]; then
        status="knowledge-ingest Job logs captured: ${lines:-unknown} lines, ${pod_count} pod(s)"
      else
        status="knowledge-ingest Job logs captured: ${lines:-unknown} lines, pod listing failed (kubectl exit ${pods_rc})"
      fi
    elif [[ $have_log -eq 1 ]]; then
      status="knowledge-ingest Job logs captured, incomplete (kubectl exit ${logs_rc}): ${lines:-unknown} lines"
    elif [[ $logs_rc -ne 0 ]]; then
      status="knowledge-ingest Job logs not captured (kubectl exit ${logs_rc})"
    else
      status="knowledge-ingest Job logs not captured: the log was empty"
    fi

    exec >"$staging/post-capture.out" 2>&1

    # 5. The credential screen of capture_nlp_ms_pod_log (see the comment there),
    #    over every artifact file. Fail closed: a file is approved only when every
    #    awk run on it exited 0.
    vals=()
    for candidate in "${AI_PROVIDER_KEY-}" "${OPENAI_API_KEY-}" "${NLP_MS_GIT_TOKEN-}" "${GHCR_TOKEN-}"; do
      [[ ${#candidate} -lt 8 ]] && continue
      duplicate=0
      for ((i = 0; i < ${#vals[@]}; i++)); do
        if [[ "${vals[i]}" == "$candidate" ]]; then duplicate=1; fi
      done
      if [[ $duplicate -eq 0 ]]; then vals+=("$candidate"); fi
    done

    approved=()
    found=0
    unchecked=0
    for artifact_file in kb-ingest-jobs.log kb-ingest-jobs.meta capture-stderr; do
      [[ -e "$staging/$artifact_file" ]] || continue
      verdict=0
      for ((i = 0; i < ${#vals[@]}; i++)); do
        V="${vals[i]}" LC_ALL=C awk '
          BEGIN { v = ENVIRON["V"]; n = length(v); prev = "" }
          { s = (NR > 1 ? prev "\n" : "") $0; if (index(s, v)) hit = 1; k = length(s) - n + 2; prev = substr(s, (k < 1 ? 1 : k)) }
          END { if (index(prev "\n", v)) hit = 1; exit (hit ? 3 : 0) }
        ' "$staging/$artifact_file"
        screen_rc=$?
        if [[ $screen_rc -ne 0 ]]; then
          verdict=$screen_rc
          break
        fi
      done
      if [[ $verdict -eq 0 ]]; then
        approved+=("$artifact_file")
      else
        rm -f "$staging/$artifact_file"
        if [[ $verdict -eq 3 ]]; then found=$((found + 1)); else unchecked=$((unchecked + 1)); fi
      fi
    done

    # 6. Publish only the approved files, into this capture's own directory.
    published=0
    if [[ ${#approved[@]} -gt 0 ]]; then
      mkdir -p "./tmp/kb-ingest-job-artifact/$name"
      for ((i = 0; i < ${#approved[@]}; i++)); do
        if mv "$staging/${approved[i]}" "./tmp/kb-ingest-job-artifact/$name/${approved[i]}"; then
          published=$((published + 1))
        fi
      done
    fi
    rm -rf "$staging"

    if [[ $found -gt 0 ]]; then
      status="$status ; $found file(s) withheld: credential value found"
    fi
    if [[ $unchecked -gt 0 ]]; then
      status="$status ; $unchecked file(s) withheld: credential check not completed"
    fi
    if [[ ${#approved[@]} -gt 0 && $published -eq 0 ]]; then
      status="$status ; nothing published"
    elif [[ $published -lt ${#approved[@]} ]]; then
      status="$status ; $published of ${#approved[@]} file(s) published"
    fi
    printf '%s\n' "$status" >&8
    exit 0
  ) 8>&1 || true
  return 0
}

# ── Helpers ────────────────────────────────────────────────────────────────

parse_batch_config() {
  local name="$1"
  local var="BATCH_$(echo "$name" | tr '[:lower:]-' '[:upper:]_')"
  echo "${!var}"
}

list_batches() {
  echo "Available batches (run order):"
  for b in "${BATCH_ORDER[@]}"; do
    local cfg
    cfg=$(parse_batch_config "$b")
    local desc
    desc=$(echo "$cfg" | cut -d'%' -f4)
    printf "  ${CYAN}%-14s${NC} — %s\n" "$b" "$desc"
  done
  echo ""
  echo "Use: ./run-integration-tests.sh --batch <name>"
}

run_one_batch() {
  local name="$1"
  local cfg
  cfg=$(parse_batch_config "$name")
  if [[ -z "$cfg" ]]; then
    log_error "Unknown batch: $name"
    list_batches
    exit 1
  fi

  IFS=' ' read -r -a filter_args <<< "$(echo "$cfg" | cut -d'%' -f1)"
  max_forks=$(echo "$cfg" | cut -d'%' -f2)
  test_timeout=$(echo "$cfg" | cut -d'%' -f3)
  desc=$(echo "$cfg" | cut -d'%' -f4)
  local test_pattern
  test_pattern=$(echo "$cfg" | cut -d'%' -f5)

  log_batch "$name — $desc"
  log_info "Files: ${filter_args[*]} | Workers: $max_forks | Timeout: ${test_timeout}ms${test_pattern:+ | Pattern: $test_pattern}"

  local vitest_cmd="npx vitest $([ "$WATCH_MODE" = "true" ] && echo "watch" || echo "run")"
  local pattern_args=()
  if [[ -n "$test_pattern" ]]; then
    pattern_args=(--test-name-pattern "$test_pattern")
  fi
  local start_time
  start_time=$(date +%s%N)

  if ! $vitest_cmd \
    --config=vitest.integration.config.ts \
    --reporter=verbose \
    --maxWorkers="$max_forks" \
    --test-timeout="$test_timeout" \
    "${filter_args[@]}" \
    "${pattern_args[@]}" \
    "${TEST_ARGS[@]}"; then
    log_error "Batch '$name' FAILED"
    return 1
  fi

  local end_time
  end_time=$(date +%s%N)
  local elapsed_ms=$(( (end_time - start_time) / 1000000 ))
  local elapsed_sec=$(( elapsed_ms / 1000 ))

  log_info "Batch '$name' PASSED (${elapsed_sec}s)"
  return 0
}

# ── Argument parsing ───────────────────────────────────────────────────────

SKIP_BUILD=false
SKIP_CLUSTER=false
WATCH_MODE=false
PARALLEL_MODE=false
DRY_RUN=false
VALIDATE_ENV_ONLY=false
CHECK_CLUSTER_ONLY=false
PRINT_IDENTITY_ONLY=false
FORCE_DELETE_CLUSTER=false
SHOW_SUMMARY=false
RERUN_FAILED=false
PERSIST_KB=false
CHANGED_MODE=false
CHANGED_BASE="HEAD"
RUN_BATCH=""
RUN_FILE=""
RUN_TEST=""
declare -a SKIP_BATCHES=()
declare -a CHANGED_FILES=()
NEW_TEST_FILTER=""
# Populated only by handle_rerun_failed() (2026-09-14, codex review CR-001,
# CI PR #134) -- distinct from the RUN_FILE scalar used by --file, since a
# multi-file matrix job (e.g. intent-edge-cases: 3 files) can have more than
# one file actually fail. See handle_rerun_failed() for why this must be an
# array, not a second scalar.
declare -a RERUN_TARGET_FILES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --batch)
      RUN_BATCH="$2"; shift 2 ;;
    --file)
      RUN_FILE="$2"; shift 2 ;;
    --test)
      RUN_TEST="$2"; shift 2 ;;
    --skip-batch)
      shift
      while [[ $# -gt 0 ]] && [[ ! "$1" =~ ^-- ]]; do
        SKIP_BATCHES+=("$1")
        shift
      done
      ;;
    --skip-build)
      SKIP_BUILD=true; shift ;;
    --skip-cluster)
      SKIP_CLUSTER=true; shift ;;
    --watch)
      WATCH_MODE=true; shift ;;
    --parallel)
      PARALLEL_MODE=true; shift ;;
    --dry-run)
      DRY_RUN=true; shift ;;
    --validate-env)
      VALIDATE_ENV_ONLY=true; shift ;;
    --check-cluster)
      CHECK_CLUSTER_ONLY=true; shift ;;
    --print-cluster-identity)
      PRINT_IDENTITY_ONLY=true; shift ;;
    --summary)
      SHOW_SUMMARY=true; shift ;;
    --rerun-failed)
      RERUN_FAILED=true; shift ;;
    --changed)
      CHANGED_MODE=true; shift
      # Optional diff base ref (e.g. main, HEAD~1, a SHA). Default: HEAD.
      if [[ $# -gt 0 && ! "$1" =~ ^- ]]; then CHANGED_BASE="$1"; shift; fi
      ;;
    --persist-kb)
      PERSIST_KB=true; shift ;;
    --force-delete-cluster)
      FORCE_DELETE_CLUSTER=true; shift ;;
    --list-batches)
      list_batches; exit 0 ;;
    -*)
      TEST_ARGS+=("$1"); shift ;;
    *)
      TEST_ARGS+=("$1"); shift ;;
  esac
done

# --print-cluster-identity (GitHub #615): show which cluster a run would use, and stop. It needs no AI key and starts no
# tool, writes no file and prints nothing but the identity, so it comes before everything below that could do or print
# more: the AI_STUB override, --validate-env, the other early exits and the environment gate.
if [[ "$PRINT_IDENTITY_ONLY" == "true" ]]; then
  cluster_identity_print
  exit 0
fi

# ── New Helpers ─────────────────────────────────────────────────────────────

is_anthropic_provider() {
  [[ "$1" == "anthropic" || "$1" == "anthropic_opus" || "$1" == "anthropic_haiku" ]]
}

# The provider the server uses for the settings this runner passes it. An
# openrouter.ai base URL (AI_PROVIDER_BASE_URL, which the chart gives the server)
# selects `openrouter` over AI_PROVIDER, as AIProviderFactory.createFromEnv does
# (src/core/ai-provider-factory.ts); empty means AI_PROVIDER is unset, which the
# server reads as anthropic. The server also reads CUSTOM_LLM_BASE_URL, but this
# runner never passes it on.
effective_ai_provider() {
  case "${AI_PROVIDER_BASE_URL:-}" in
    *openrouter.ai*) echo "openrouter" ;;
    *) echo "${AI_PROVIDER:-}" ;;
  esac
}

validate_environment() {
  log_info "Validating environment..."
  local missing=()

  # AI provider key (GitHub issue #419): accept only a key the server reads for
  # the effective provider. AIProviderFactory.createFromEnv
  # (src/core/ai-provider-factory.ts) reads ANTHROPIC_API_KEY only for the three
  # Anthropic provider names (and when AI_PROVIDER is unset, which means
  # anthropic); openrouter and custom read only AI_PROVIDER_KEY; every other
  # provider reads AI_PROVIDER_KEY, then its legacy key (firstLegacyKey). The
  # chart gives the server just AI_PROVIDER_KEY, ANTHROPIC_API_KEY and
  # OPENAI_API_KEY (the embeddings key), so OPENAI_API_KEY is the one legacy key
  # accepted here, for openai: DEEPSEEK_API_KEY and the others would not reach the
  # server. A key the server ignores would leave it without AI (NoOpAIProvider)
  # far from the cause. host and amazon_bedrock never read AI_PROVIDER_KEY on the
  # server, but this check now requires it for them (before #419, ANTHROPIC_API_KEY
  # alone let them through); any dummy value passes. AI_PROVIDER unset with AI_PROVIDER_KEY passes here, as on
  # the server; the deploy step below then needs AI_PROVIDER and AI_MODEL itself.
  if [[ -z "${AI_PROVIDER_KEY:-}" ]]; then
    local ai_provider
    ai_provider=$(effective_ai_provider)
    if [[ "$ai_provider" == "openrouter" && "${AI_PROVIDER:-}" != "openrouter" ]]; then
      missing+=("AI_PROVIDER_KEY (AI_PROVIDER_BASE_URL is on openrouter.ai, so the server uses provider openrouter, which reads only AI_PROVIDER_KEY, whatever AI_PROVIDER says)")
    elif [[ "$ai_provider" == "host" || "$ai_provider" == "amazon_bedrock" ]]; then
      missing+=("AI_PROVIDER_KEY (the server ignores it for AI_PROVIDER=${ai_provider}, but this check requires it: any dummy value passes)")
    elif [[ -z "$ai_provider" ]] || is_anthropic_provider "$ai_provider"; then
      if [[ -z "${ANTHROPIC_API_KEY:-}" ]]; then
        missing+=("AI_PROVIDER_KEY (or ANTHROPIC_API_KEY for the Anthropic provider)")
      fi
    elif [[ "$ai_provider" != "openai" || -z "${OPENAI_API_KEY:-}" ]]; then
      missing+=("AI_PROVIDER_KEY (AI_PROVIDER=${ai_provider} needs it: ANTHROPIC_API_KEY is read only for anthropic, anthropic_opus and anthropic_haiku)")
    fi
  fi
  # Embeddings: OPENAI_API_KEY, or (OPENAI_API_KEY empty) EMBEDDINGS_API_KEY
  # with EMBEDDINGS_BASE_URL; see select_test_embeddings_credentials. A key
  # without its URL is refused: it would be sent to api.openai.com.
  if [[ -z "$OPENAI_API_KEY" && ( -z "${EMBEDDINGS_API_KEY:-}" || -z "${EMBEDDINGS_BASE_URL:-}" ) ]]; then
    missing+=("OPENAI_API_KEY (or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL)")
  fi

  if [[ ${#missing[@]} -gt 0 ]]; then
    log_error "Missing required environment variables:"
    for var in "${missing[@]}"; do
      echo "  - $var"
    done
    return 1
  fi

  log_info "✅ Environment variables OK"
  return 0
}

# Which embeddings credential the test cluster gets (GitHub issue #329). It
# mirrors EmbeddingService (src/core/embedding-service.ts) and the dev deploy
# (select_embeddings_credentials, scripts/deploy-dev-complete.sh): OPENAI_API_KEY
# wins. CI sets OPENAI_API_KEY on every integration step, so CI always gets
# exactly what it got before #329: the openai-api-key literal, no Helm flag and
# no log line (tests/unit/ci/runner-embeddings-credentials.test.ts pins this).
# Only when OPENAI_API_KEY is empty and both EMBEDDINGS_API_KEY and
# EMBEDDINGS_BASE_URL are set (a local run on a network that blocks
# api.openai.com, for example) does the run use the fallback: the key goes into
# nlp-ms-secrets as custom-embeddings-api-key, never through extraEnv (the chart
# always sets KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME, so KB ingest Jobs
# read it from that Secret key only), and the URL into the chart value
# ai.embeddings.baseURL. validate_environment refuses every other case without
# OPENAI_API_KEY. Sets two arrays for the deploy:
#   EMBEDDINGS_SECRET_ENTRIES  - the embeddings entry of nlp-ms-secrets, as key=value
#   EMBEDDINGS_HELM_FLAGS      - the embeddings settings of the nlp-ms release
select_test_embeddings_credentials() {
  EMBEDDINGS_SECRET_ENTRIES=("openai-api-key=${OPENAI_API_KEY}")
  EMBEDDINGS_HELM_FLAGS=()
  if [[ -z "${OPENAI_API_KEY:-}" && -n "${EMBEDDINGS_API_KEY:-}" && -n "${EMBEDDINGS_BASE_URL:-}" ]]; then
    EMBEDDINGS_SECRET_ENTRIES=("custom-embeddings-api-key=${EMBEDDINGS_API_KEY}")
    EMBEDDINGS_HELM_FLAGS=(--set-string "ai.embeddings.baseURL=${EMBEDDINGS_BASE_URL}")
    log_info "Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value ai.embeddings.baseURL)"
  fi
}

# The entries of the nlp-ms-secrets Secret of the test cluster, as key=value
# strings in TEST_SECRET_ENTRIES. The git-token entry falls back to GITHUB_TOKEN
# (see the comment at the call of apply_test_secret). The embeddings entry comes
# from select_test_embeddings_credentials (#329), which must have run first.
#
# The plugin-server-token and plugin-worker-token entries are the two credentials of the agentic-tools plugin (GitHub
# #619, OpenSpec change authenticate-plugin-execute-calls): 64 hex characters each (32 random bytes, the shape of
# `openssl rand -hex 32`), two different values per run, so no run's Secret equals another's and no value is a
# constant in this repository. They are generated once, in the main shell, by the first call (validate_test_secret_entries
# makes it, in apply_test_secret); the process substitution of apply_test_secret that prints the entries inherits them,
# so the Secret holds the pair that was validated. The generation is inline, from od and /dev/urandom, so that this
# function stays self-contained (the unit tests run it alone) and needs no openssl. The values are never printed and
# never an argument of any command: they reach kubectl only through the --from-env-file pipe, and the tests read them
# from the plugin pod's own environment.
test_secret_entries() {
  if [[ -z "${RUNNER_PLUGIN_SERVER_TOKEN:-}" || -z "${RUNNER_PLUGIN_WORKER_TOKEN:-}" ]]; then
    RUNNER_PLUGIN_SERVER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    RUNNER_PLUGIN_WORKER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  fi
  TEST_SECRET_ENTRIES=(
    "ai-provider-key=${AI_PROVIDER_KEY}"
    "anthropic-api-key=${NLP_MS_ANTHROPIC_API_KEY:-$ANTHROPIC_API_KEY}"
    "${EMBEDDINGS_SECRET_ENTRIES[@]}"
    "auth-token=${TEST_AUTH_TOKEN}"
    "git-token=${NLP_MS_GIT_TOKEN:-${GITHUB_TOKEN:-}}"
    "dispatch-token-secret=integration-test-dispatch-secret"
    "ic-ms-bearer-token=integration-test-bearer"
    "id-ms-bearer-token=integration-test-bearer"
    "plugin-server-token=${RUNNER_PLUGIN_SERVER_TOKEN}"
    "plugin-worker-token=${RUNNER_PLUGIN_WORKER_TOKEN}"
  )
}

# Stops (returns 1) when an entry of the Secret holds something that
# `kubectl create secret generic --from-env-file` does not store as it is, where
# the `--from-literal` arguments it replaced did (the same checks as
# validate_secret_entries in scripts/deploy-dev-complete.sh, #426). kubectl reads
# the file line by line, so: a newline in a value starts another entry (a blank
# or # line is dropped, so the value is cut); a carriage return is stripped; a
# line of 64 KiB or more makes kubectl write a Secret with no data at all;
# invalid UTF-8 is refused with an error that prints the line. A leading # or
# spaces in a value are kept (the line starts with the key). The error names the
# key, never the value.
validate_test_secret_entries() {
  test_secret_entries
  local entry key value bytes
  for entry in "${TEST_SECRET_ENTRIES[@]}"; do
    key="${entry%%=*}"
    value="${entry#*=}"
    if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
      log_error "The value for ${key} holds a line break: kubectl --from-env-file would not store it as it is. Remove the line break (a token or key is one line)"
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
  done
  # The plugin refuses to start with a token that is not 32 or more visible ASCII characters, or with two equal ones
  # (GitHub #619), and a pod that crashes at start is a worse place to learn it than here. The generated pair is
  # always 64 hex characters, so that is what is required; the error names the keys, never a value.
  if [[ ! "$RUNNER_PLUGIN_SERVER_TOKEN" =~ ^[0-9a-f]{64}$ || ! "$RUNNER_PLUGIN_WORKER_TOKEN" =~ ^[0-9a-f]{64}$ ]]; then
    log_error "plugin-server-token and plugin-worker-token must each be 64 hex characters (generated from /dev/urandom with od): the plugin refuses to start with anything else"
    return 1
  fi
  if [[ "$RUNNER_PLUGIN_SERVER_TOKEN" == "$RUNNER_PLUGIN_WORKER_TOKEN" ]]; then
    log_error "plugin-server-token and plugin-worker-token hold the same value: the plugin refuses to start with two equal tokens"
    return 1
  fi
}

# The entries of the Secret, one key=value line each, for
# `kubectl create secret generic --from-env-file=<(print_test_secret_entries)`.
# The values go to kubectl through a pipe: `--from-literal=key=value` put them in
# kubectl's argv, readable with `ps` or /proc/<pid>/cmdline by other users on the
# machine while it ran (GitHub issue #499). printf is a shell builtin, so no
# process ever has the values as arguments.
print_test_secret_entries() {
  test_secret_entries
  printf '%s\n' "${TEST_SECRET_ENTRIES[@]}"
}

# Creates (or updates) the nlp-ms-secrets Secret in the nlp-ms namespace of the
# test cluster, with no value in any kubectl argument. Needs
# select_test_embeddings_credentials to have run. Returns 1, before kubectl is
# called, for a value validate_test_secret_entries refuses.
apply_test_secret() {
  validate_test_secret_entries || return 1
  kubectl create secret generic nlp-ms-secrets \
    --namespace nlp-ms \
    --from-env-file=<(print_test_secret_entries) \
    --dry-run=client -o yaml | kubectl apply -f -
}

# $1 as the inside of a JSON string: a backslash, a double quote and every control character (U+0001-U+001F)
# are escaped (\b \f \n \r \t, else \u00XX), so the output holds no raw newline and `$(json_escape ...)` strips
# nothing: a value with a tab or a trailing newline comes back unchanged when the JSON is parsed. A bash
# variable cannot hold NUL, so there is no U+0000 to escape. printf and the expansions are bash builtins.
json_escape() {
  local value="$1" code hex char escape
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  for ((code = 1; code < 32; code++)); do
    printf -v hex '%02x' "$code"
    printf -v char "\\x${hex}"
    case "$code" in
      8) escape='\b' ;;
      9) escape='\t' ;;
      10) escape='\n' ;;
      12) escape='\f' ;;
      13) escape='\r' ;;
      *) escape="\\u00${hex}" ;;
    esac
    value="${value//"$char"/$escape}"
  done
  printf '%s' "$value"
}

# The docker config of the ghcr-pull-secret Secret: the JSON `kubectl create secret docker-registry` stores
# under .dockerconfigjson for ghcr.io, username prageethw and the password GHCR_TOKEN (username, password
# and auth = base64 of username:password). printf is a builtin and base64 reads the pair from a pipe, so
# no process has the token as an argument.
print_ghcr_dockerconfigjson() {
  local username=prageethw auth
  auth=$(printf '%s:%s' "$username" "$GHCR_TOKEN" | base64 | tr -d '\n')
  printf '{"auths":{"ghcr.io":{"username":"%s","password":"%s","auth":"%s"}}}' \
    "$username" "$(json_escape "$GHCR_TOKEN")" "$auth"
}

# Creates (or updates) the ghcr-pull-secret Secret in the nlp-ms namespace: the private qdrant image is
# pulled with it. `--docker-password=<token>` put the token in kubectl's argv, readable with `ps` or
# /proc/<pid>/cmdline by other users on the machine while it ran (GitHub issue #521), so the docker config
# goes to kubectl as a --from-file process substitution of a Secret of the same type and content.
apply_ghcr_pull_secret() {
  kubectl create secret generic ghcr-pull-secret \
    --namespace nlp-ms \
    --type=kubernetes.io/dockerconfigjson \
    --from-file=.dockerconfigjson=<(print_ghcr_dockerconfigjson) \
    --dry-run=client -o yaml | kubectl apply -f -
}

# The chart's extraEnv value as helm values (JSON is YAML): the environment of the nlp-ms pod in the test
# cluster, with NLP_MS_GIT_TOKEN, NLP_MS_USER_PROMPTS_REPO, NLP_MS_TELEMETRY and otel_tracing_enabled_flag
# read from the shell.
print_nlp_ms_extra_env_values() {
  printf '{"extraEnv":[{"name":"QDRANT_CAPABILITIES_COLLECTION","value":"capabilities-policies"},{"name":"DEBUG_NLP_MS","value":"true"},{"name":"NLP_MS_TELEMETRY","value":"%s"},{"name":"CI","value":"true"},{"name":"NLP_MS_USER_PROMPTS_REPO","value":"%s"},{"name":"NLP_MS_USER_PROMPTS_PATH","value":"user-prompts"},{"name":"NLP_MS_USER_PROMPTS_CACHE_TTL","value":"0"},{"name":"NLP_MS_GIT_TOKEN","value":"%s"},{"name":"OTEL_TRACING_ENABLED","value":"%s"},{"name":"OTEL_EXPORTER_TYPE","value":"otlp"},{"name":"OTEL_EXPORTER_OTLP_ENDPOINT","value":"http://jaeger.nlp-ms.svc.cluster.local:4318/v1/traces"},{"name":"OTEL_SERVICE_NAME","value":"nlp-ms-mcp"},{"name":"IC_MS_BASE_URL","value":"http://stub-ic-ms.stub-services.svc.cluster.local:3000"},{"name":"ID_MS_BASE_URL","value":"http://stub-id-ms.stub-services.svc.cluster.local:3001"},{"name":"KNOWLEDGE_INGESTION_JOB_TTL_SECONDS","value":"10800"}]}\n' \
    "$(json_escape "${NLP_MS_TELEMETRY:-false}")" \
    "$(json_escape "${NLP_MS_USER_PROMPTS_REPO}")" \
    "$(json_escape "${NLP_MS_GIT_TOKEN:-}")" \
    "$(json_escape "${otel_tracing_enabled_flag}")"
}

# Writes print_nlp_ms_extra_env_values to a new file under ./tmp that only its owner can read, and names it
# in NLP_MS_HELM_VALUES_FILE. An EXIT trap removes the file if the run stops before helm_install_nlp_ms
# does. Returns 1 when the file cannot be written.
write_nlp_ms_helm_values() {
  mkdir -p ./tmp
  NLP_MS_HELM_VALUES_FILE=$(umask 077 && mktemp ./tmp/nlp-ms-helm-values.XXXXXX) || return 1
  trap 'rm -f "${NLP_MS_HELM_VALUES_FILE}"' EXIT
  print_nlp_ms_extra_env_values > "${NLP_MS_HELM_VALUES_FILE}"
}

# Installs the nlp-ms chart into the test cluster. The extraEnv value (it holds NLP_MS_GIT_TOKEN) goes
# in a values file at mode 0600, not in a `--set-json` argument: helm's argv is readable with `ps` or
# /proc/<pid>/cmdline by other users on the machine while it runs (GitHub issue #521, as #499 did for
# the Secret). The file is removed when helm returns, and by an EXIT trap if the run stops first.
# Returns helm's exit status.
helm_install_nlp_ms() {
  write_nlp_ms_helm_values || return 1
  local helm_status=0
  helm upgrade --install nlp-ms ./charts \
    --namespace nlp-ms \
    --set image.repository="${NLP_MS_TEST_IMAGE%:*}" \
    --set image.tag=test \
    --set image.pullPolicy=Never \
    --set ai.provider="${AI_PROVIDER}" \
    --set ai.model="${DEPLOY_AI_MODEL}" \
    --set ai.baseURL="${AI_PROVIDER_BASE_URL:-}" \
    --set postgres.enabled="${postgres_enabled_flag}" \
    --set controller.enabled=true \
    --set ingress.enabled=true \
    --set ingress.className=nginx \
    --set ingress.host=nlp-ms.127.0.0.1.nip.io \
    --set qdrant.enabled=false \
    --set qdrant.external.url=http://qdrant.nlp-ms.svc.cluster.local:6333 \
    --set webUI.baseUrl="https://dot-ai-ui.test.local" \
    --set plugins.agentic-tools.image.repository="${NLP_MS_TEST_AGENTIC_IMAGE%:*}" \
    --set plugins.agentic-tools.image.tag=test \
    --set plugins.agentic-tools.image.pullPolicy=Never \
    --set-json "mcpServers=${MCP_SERVERS_JSON}" \
    -f "${NLP_MS_HELM_VALUES_FILE}" \
    "${CORPORATE_CA_FLAGS[@]}" \
    "${EMBEDDINGS_HELM_FLAGS[@]}" \
    --wait --timeout=420s || helm_status=$?
  rm -f "${NLP_MS_HELM_VALUES_FILE}"
  return "$helm_status"
}

# Asks the API server to create one Ingress as a dry run (nothing is stored). The dry run goes through ingress-nginx's validating webhook
# the way the chart's Ingress does: API server -> Service ingress-nginx-controller-admission -> the webhook listener of the controller pod.
# Returns kubectl's status; its output is the caller's to read. --request-timeout cuts a request that gets no answer from the API server
# (kubectl's own default is no timeout); the webhook's own timeout is 10 s, and it ends the call to the webhook inside the API server.
ingress_admission_probe() {
  kubectl create --dry-run=server --request-timeout=30s -n nlp-ms -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ingress-admission-probe
spec:
  ingressClassName: nginx
  rules:
  - host: ingress-admission-probe.test.local
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: ingress-admission-probe
            port:
              number: 80
EOF
}

# Waits until the chart's Ingress can be created (GitHub issue #627). A Ready controller pod is not enough: the API server calls the webhook
# through the Service ingress-nginx-controller-admission, and `helm upgrade --install` was refused with "connect: connection refused" ten
# seconds after the pod was Ready (the fixed sleep that stood here). Two things are waited for, in order, within one bound of
# INGRESS_WEBHOOK_WAIT_ATTEMPTS polls (default 40) INGRESS_WEBHOOK_POLL_SECONDS apart (default 3 s, so about two minutes of sleeping; a poll
# whose webhook call hangs adds the webhook's own 10 s timeout, and kubectl's own requests are cut at 30 s):
#   1. the Service has a ready endpoint (kubectl get endpoints; a read that fails stops the wait at once), and
#   2. the webhook answers: ingress_admission_probe succeeds. An API server error of the form `failed calling webhook
#      "validate.nginx.ingress.kubernetes.io"` is waited out: the webhook is not ready in more than one way at start-up (the connection
#      refused of #627; no CA bundle yet, an x509 error, until the ingress-nginx-admission-patch Job of the pinned manifest has written it, a
#      Job that nothing else waits for), and those clear by themselves. Two answers of that form are permanent and stop the wait at once: a
#      webhook configuration that names a Service port (`no service port N found`) or a Service (`service "x" not found`) that does not
#      exist. An answer of that form that is neither is waited out too, within the bound, because the cost of waiting is minutes and the
#      cost of a wrong stop is a job. Each distinct answer is logged when it is first seen, so one that does not clear shows at poll 1. Any
#      error that is not of that form (the webhook denying the probe, a missing namespace, a request that kubectl cut) stops the wait at
#      once, like a genuine chart error.
# The log says which of the two it waits for and when each was met, so a later failure shows which of them the race was. Returns 1 when the
# bound is over or on another error.
wait_for_ingress_admission_webhook() {
  local attempts=${INGRESS_WEBHOOK_WAIT_ATTEMPTS:-40} interval=${INGRESS_WEBHOOK_POLL_SECONDS:-3}
  local service=ingress-nginx-controller-admission started=$SECONDS attempt endpoint="" answer="" shown=""
  log_info "Waiting for the ingress-nginx admission webhook: a ready endpoint on Service ${service}, then an answer to a dry-run Ingress (up to ${attempts} polls, ${interval} s apart)..."
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if [[ -z "$endpoint" ]]; then
      # The Endpoints API prints a deprecation warning on stderr on every read: it is not part of the answer.
      if ! endpoint=$(kubectl get endpoints "$service" -n ingress-nginx --request-timeout=30s -o 'jsonpath={.subsets[*].addresses[*].ip}' 2>&1); then
        log_error "Could not read the Endpoints of Service ${service}, so waiting longer will not help:"
        log_error "$endpoint"
        return 1
      fi
      endpoint=$(grep -v '^Warning:' <<<"$endpoint" || true)
      if [[ -n "$endpoint" ]]; then
        log_info "Service ${service} has a ready endpoint (${endpoint}) at poll ${attempt}, after $((SECONDS - started)) s"
      fi
    fi
    if [[ -n "$endpoint" ]]; then
      if answer=$(ingress_admission_probe 2>&1); then
        log_info "✅ The ingress-nginx admission webhook answered at poll ${attempt}, after $((SECONDS - started)) s"
        return 0
      fi
      if ! grep -qF -- 'failed calling webhook "validate.nginx.ingress.kubernetes.io"' <<<"$answer"; then
        log_error "The dry-run Ingress was refused for a reason other than the webhook being down, so waiting longer will not help:"
        log_error "$answer"
        return 1
      fi
      if grep -qE 'no service port [0-9]+ found|service "[^"]*" not found' <<<"$answer"; then
        log_error "The webhook configuration names a Service or a Service port that does not exist, so waiting longer will not help:"
        log_error "$answer"
        return 1
      fi
      if [[ "$answer" != "$shown" ]]; then
        log_info "Poll ${attempt}: the webhook does not answer yet: ${answer}"
        shown=$answer
      fi
    fi
    if ((attempt < attempts)); then sleep "$interval"; fi
  done
  if [[ -z "$endpoint" ]]; then
    log_error "Service ${service} still has no ready endpoint after ${attempts} polls ($((SECONDS - started)) s): the ingress controller is not serving its admission webhook. Controller pods:"
    kubectl get pods -n ingress-nginx -l app.kubernetes.io/component=controller --request-timeout=30s || true
  else
    log_error "The ingress-nginx admission webhook did not answer after ${attempts} polls ($((SECONDS - started)) s); the last answer was:"
    log_error "$answer"
  fi
  return 1
}

# Returns 0 (true) if batch name matches any --skip-batch pattern.
# Uses bash [[ == ]] glob matching, so patterns like 'heavy-*' work directly.
is_skipped() {
  local batch="$1"
  local pattern
  for pattern in "${SKIP_BATCHES[@]}"; do
    # shellcheck disable=SC2053
    if [[ "$batch" == $pattern ]]; then
      return 0
    fi
  done
  return 1
}

check_cluster_health() {
  log_info "Checking cluster health..."

  if ! kind get clusters | grep -qxF -- "$NLP_MS_TEST_CLUSTER"; then
    log_warn "No cluster named '${NLP_MS_TEST_CLUSTER}' found"
    return 1
  fi

  if ! kubectl get nodes --kubeconfig "$NLP_MS_TEST_KUBECONFIG" &>/dev/null; then
    log_warn "Cluster exists but kubectl cannot access it"
    return 1
  fi

  # `kubectl get` exits 0 when the selector matches nothing ("No resources found" goes to stderr), so the
  # exit status alone never reports a missing pod (GitHub issue #420). Print each server pod's Ready
  # condition status and pass only when one is exactly True. The component=server label (#404) keeps the
  # chart's CronJob and Job pods, which share app.kubernetes.io/name=nlp-ms, out of the match.
  local pod_ready
  pod_ready=$(kubectl get pod -n nlp-ms --kubeconfig "$NLP_MS_TEST_KUBECONFIG" \
    -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server \
    -o 'jsonpath={range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' 2>/dev/null) || pod_ready=""
  if ! grep -qx "True" <<<"$pod_ready"; then
    log_warn "nlp-ms pod not found or not healthy"
    return 1
  fi

  log_info "✅ Cluster is healthy"
  return 0
}

show_test_summary() {
  local log_file="$1"
  if [[ ! -f "$log_file" ]]; then
    log_warn "Log file not found: $log_file"
    return
  fi

  echo ""
  echo -e "${CYAN}━━━━ TEST SUMMARY ━━━━${NC}"

  # Extract test counts
  grep "Test Files.*passed" "$log_file" | tail -1 || echo "No test results found"

  # Show any failures
  local failures
  failures=$(grep -c "✓" "$log_file" || true)
  local passed=$(grep "✓" "$log_file" | wc -l || true)
  echo -e "Tests passed: ${GREEN}$passed${NC}"

  if grep -q "✗\|×\|FAILED" "$log_file"; then
    echo -e "Tests failed: ${RED}See details above${NC}"
  fi
  echo ""
}

parse_failed_tests() {
  local log_file="$1"
  if [[ ! -f "$log_file" ]]; then
    log_error "No previous log found. Run tests first."
    return 1
  fi

  # Extract test patterns from failures (simplified)
  grep "✗\|×" "$log_file" | sed 's/.*[✗×] //' | sed 's/ [0-9]*ms.*//' | head -5
}

handle_rerun_failed() {
  local log_file="./tmp/integration-full.log"

  if [[ ! -f "$log_file" ]]; then
    log_error "No test log found. Run tests first, then use --rerun-failed"
    return 1
  fi

  log_info "Analyzing previous test run for failures..."

  # Find if there were any failures
  if ! grep -q "✗\|×\|FAILED" "$log_file"; then
    log_info "✅ No failures found in previous run!"
    return 0
  fi

  log_warn "Found failures. Re-running with focus..."

  # Extract every uniquely-failed file from vitest's own "FAIL" summary
  # lines only (2026-09-14, codex review CR-001, CI PR #134) -- the
  # previous version grepped for ANY "tests/integration/**/*.test.ts"
  # path occurring anywhere in the whole log and took the LAST match
  # (`tail -1`). In a multi-file matrix job (e.g. intent-edge-cases: 3
  # files), that path could belong to a file that actually PASSED (if it
  # happened to be mentioned later in the log than the real failure, e.g.
  # in a passing test's own output, a stack trace, or a log line
  # unrelated to any assertion), silently rerunning and "verifying" the
  # wrong file while the real regression goes unaddressed and the job
  # reports green. Anchoring on vitest's "FAIL  |Integration Tests| ..."
  # summary lines (both the per-test and per-suite forms) ensures every
  # path extracted actually names a file vitest itself reported as
  # failed. `sort -u` collects ALL of them, not just one, since a
  # multi-file job can have more than one genuinely fail.
  local -a failed_files=()
  while IFS= read -r line; do
    [[ -n "$line" ]] && failed_files+=("$line")
  done < <(grep "FAIL" "$log_file" | grep -o "tests/integration[^ ]*\.test\.ts" | sort -u)

  if [[ ${#failed_files[@]} -gt 0 ]]; then
    log_info "Re-running failed file(s): ${failed_files[*]}"
    RERUN_TARGET_FILES=("${failed_files[@]}")
    RUN_FILE=""
    RUN_TEST=""
  else
    log_warn "Could not determine which file failed. Re-running all tests..."
  fi
}

# Discover integration test changes for --changed mode, relative to a git diff
# base (CHANGED_BASE; default HEAD = uncommitted only, or e.g. main / HEAD~1 to
# include tests committed on the branch). Populates CHANGED_FILES (the changed
# *.test.ts files) and NEW_TEST_FILTER (a vitest -t regex of only the
# newly-added test titles: diff-added titles for changed-vs-base files, and all
# titles for untracked files).
compute_new_tests() {
  local base="${CHANGED_BASE:-HEAD}" f file_titles
  local -a files_all=() files_hit=() titles=()

  if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null 2>&1; then
    log_error "--changed base ref not found: ${base}"
    exit 1
  fi

  # Tracked files differing between base and the working tree (incl. uncommitted).
  while IFS= read -r f; do
    [[ "$f" == tests/integration/*.test.ts ]] || continue
    [[ -f "$f" ]] || continue
    files_all+=("$f")
    file_titles=$(git diff "$base" -- "$f" 2>/dev/null | grep -E "^\+" \
      | sed -nE "s/.*(test|it)\((['\"])([^'\"]+)(['\"]).*/\3/p")
    if [[ -n "$file_titles" ]]; then
      files_hit+=("$f")
      while IFS= read -r t; do [[ -n "$t" ]] && titles+=("$t"); done <<< "$file_titles"
    fi
  done < <(git diff --name-only "$base" -- tests/integration 2>/dev/null | grep -E '\.test\.ts$')

  # Untracked test files — every test in them is new.
  while IFS= read -r f; do
    [[ "$f" == *.test.ts ]] || continue
    [[ -f "$f" ]] || continue
    files_all+=("$f")
    file_titles=$(sed -nE "s/.*(test|it)\((['\"])([^'\"]+)(['\"]).*/\3/p" "$f")
    if [[ -n "$file_titles" ]]; then
      files_hit+=("$f")
      while IFS= read -r t; do [[ -n "$t" ]] && titles+=("$t"); done <<< "$file_titles"
    fi
  done < <(git ls-files --others --exclude-standard -- tests/integration 2>/dev/null | grep -E '\.test\.ts$')

  # Prefer only files that actually contributed a new title (avoids loading—and
  # then fully skipping—files whose only change was, say, a timeout tweak). Fall
  # back to all changed files when no new test declarations were found at all.
  local -a src=()
  if [[ ${#titles[@]} -gt 0 ]]; then
    src=("${files_hit[@]}")
    NEW_TEST_FILTER=$(printf '%s\n' "${titles[@]}" | awk '!seen[$0]++' \
      | sed -E 's/[][(){}.*+?^$|\\/]/\\&/g' | paste -sd '|' -)
  else
    src=("${files_all[@]}")
  fi
  if [[ ${#src[@]} -gt 0 ]]; then
    while IFS= read -r f; do CHANGED_FILES+=("$f"); done \
      < <(printf '%s\n' "${src[@]}" | awk '!seen[$0]++')
  fi
}

# ── AI provider stub opt-in (AI_STUB=true) ──────────────────────────────────
# OpenSpec change add-ai-provider-stub-for-integration-tests (GitHub issue #241).
# With AI_STUB=true the service's chat model is the deterministic stub deployed
# below (tests/integration/infrastructure/stub-ai-provider-server.js), so these
# four settings are forced for the run, over whatever the caller exported. This
# block must stay AFTER argument parsing and BEFORE the --validate-env branch and
# the mandatory environment gate, which read them: a non-empty AI_PROVIDER_KEY
# is what lets validate_environment pass without a live provider key (an empty
# key would make the service build a no-op provider). An embeddings key is
# still required (OPENAI_API_KEY, or the fallback select_test_embeddings_credentials
# accepts): embeddings never use the stub. "ai-stub" is 7 characters, under the
# 8-character floor of the pod-log credential redaction scan.
# tests/unit/ci/ai-stub-runner-wiring.test.ts pins the placement and the values.
if [[ "${AI_STUB:-}" == "true" ]]; then
  export AI_PROVIDER=custom
  export AI_MODEL=ai-stub
  export AI_PROVIDER_KEY=ai-stub
  export AI_PROVIDER_BASE_URL=http://stub-ai-provider.stub-services.svc.cluster.local:3002/v1
  log_info "AI_STUB=true: the deterministic AI provider stub replaces the chat model (provider custom, model ai-stub); an embeddings key is still required (OPENAI_API_KEY, or EMBEDDINGS_API_KEY with EMBEDDINGS_BASE_URL)"
fi

# ── Step 0: Early validation and exits ──────────────────────────────────────
# These modes do not need API keys or a running test flow, so handle them
# before the mandatory environment gate.

# Explicit env-only validation
if [[ "$VALIDATE_ENV_ONLY" == "true" ]]; then
  validate_environment
  exit $?
fi

# Cluster health check (no API keys required)
if [[ "$CHECK_CLUSTER_ONLY" == "true" ]]; then
  check_cluster_health
  exit $?
fi

# --rerun-failed reads the PREVIOUS log; must run before we truncate it below.
if [[ "$RERUN_FAILED" == "true" ]]; then
  handle_rerun_failed || exit 1
fi

# --changed: discover uncommitted test changes (no API keys needed to detect).
if [[ "$CHANGED_MODE" == "true" ]]; then
  compute_new_tests
  if [[ ${#CHANGED_FILES[@]} -eq 0 ]]; then
    log_info "No integration test files changed vs ${CHANGED_BASE} — nothing to run."
    exit 0
  fi
  log_info "Changed test files (vs ${CHANGED_BASE}): ${CHANGED_FILES[*]}"
  if [[ -n "$NEW_TEST_FILTER" ]]; then
    log_info "Running only newly-added tests (filter: $NEW_TEST_FILTER)"
  else
    log_warn "No new test() declarations detected — running the changed files in full."
  fi
fi

# Dry-run plan (no API keys required)
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "DRY-RUN MODE: Showing what would run..."
  if [[ "$CHANGED_MODE" == "true" ]]; then
    log_info "  Would run changed files: ${CHANGED_FILES[*]:-<none>}"
    log_info "  New-test filter: ${NEW_TEST_FILTER:-<whole files>}"
  elif [[ ${#RERUN_TARGET_FILES[@]} -gt 0 ]]; then
    log_info "  Would re-run failed file(s): ${RERUN_TARGET_FILES[*]}"
  elif [[ -n "$RUN_FILE" ]]; then
    log_info "  Would run test file: $RUN_FILE"
  elif [[ -n "$RUN_TEST" ]]; then
    log_info "  Would run tests matching: $RUN_TEST"
  elif [[ ${#TEST_ARGS[@]} -gt 0 ]]; then
    log_info "  Would run tests matching: ${TEST_ARGS[*]}"
  elif [[ -n "$RUN_BATCH" ]]; then
    log_info "  Would run batch: $RUN_BATCH"
  else
    log_info "  Would run all batches$([ "$PARALLEL_MODE" = "true" ] && echo " (parallel)"):"
    for b in "${BATCH_ORDER[@]}"; do
      if is_skipped "$b"; then log_info "    ⊘ $b"; else log_info "    → $b"; fi
    done
  fi
  log_info "Build: [$([ "$SKIP_BUILD" = "true" ] && echo "skip" || echo "yes")]"
  log_info "Setup: [$([ "$SKIP_CLUSTER" = "true" ] && echo "skip" || echo "yes")]"
  exit 0
fi

# ── Mandatory environment gate (only when we will actually run tests) ────────
if ! validate_environment; then
  log_error "Environment validation failed"
  exit 1
fi

# Set KB persistence flag (consumed by the test suite via env var)
if [[ "$PERSIST_KB" == "true" ]]; then
  log_info "KB persistence enabled — skipping KB re-ingest between tests"
  export PERSIST_KB=true
fi

# ── Claim the cluster (GitHub #656) ─────────────────────────────────────────
# Before the run log is truncated and before anything is built or deleted (cluster-users.sh). A fresh run is about to
# delete the cluster, so no other run may be on it. --skip-cluster only uses it, so no other run may be deleting it, and
# from here none will.
if [[ "$SKIP_CLUSTER" == "true" ]]; then
  cluster_users_claim_use '--skip-cluster run' || exit 1
else
  cluster_users_claim_delete 'fresh run' "$FORCE_DELETE_CLUSTER" || exit 1
fi

# Mirror all subsequent output to the run log so --summary / --rerun-failed work.
# Skip in watch mode — tee detaches the TTY and breaks vitest's interactive UI.
if [[ "$WATCH_MODE" != "true" ]]; then
  mkdir -p ./tmp
  exec > >(tee ./tmp/integration-full.log) 2>&1
fi

# One line naming the cluster this run deletes, creates and tests, before anything is changed (GitHub #615): a NLP_MS_TEST_*
# setting in the caller's environment, or in .env, changes it without notice. After the tee above, so the run log holds it.
log_info "Integration test cluster: $(cluster_identity_summary)"

# ── Reusable: build + load app images ──────────────────────────────────────
# Builds the nlp-ms and agentic-tools images and loads them into the Kind
# cluster. Requires the cluster to already exist. Called on both the fresh
# setup path and the --skip-cluster reuse path so code changes are always
# picked up. Gated by --skip-build at the call site.
#
# SKIP_DOCKER_BUILD=true skips just the two `docker build` calls (e.g. CI's
# build job already built + uploaded both images as artifacts, and an
# earlier step in this job already `docker load`-ed them into the runner's
# daemon) -- the `kind load docker-image` calls below always run regardless,
# since that's what actually gets the already-built images into the cluster
# this function is called to set up.
build_and_load_app_images() {
  if [[ "${SKIP_DOCKER_BUILD:-false}" == "true" ]]; then
    log_info "⊘ Skipping docker build (SKIP_DOCKER_BUILD=true) — using already-loaded ${NLP_MS_TEST_IMAGE} / ${NLP_MS_TEST_AGENTIC_IMAGE} images"
  else
    log_info "Creating npm package tarball..."
    npm pack || { log_error "Failed to create npm package"; exit 1; }

    log_info "Building local nlp-ms Docker image..."
    docker build -t "${NLP_MS_TEST_IMAGE}" . || { log_error "Failed to build nlp-ms image"; exit 1; }
    rm -f prageethw-nlp-ms-*.tgz

    log_info "Building agentic-tools plugin Docker image..."
    docker build -t "${NLP_MS_TEST_AGENTIC_IMAGE}" ./packages/agentic-tools || {
      log_error "Failed to build agentic-tools image"; exit 1
    }
  fi

  log_info "Loading nlp-ms image into Kind cluster..."
  kind load docker-image "${NLP_MS_TEST_IMAGE}" --name "${NLP_MS_TEST_CLUSTER}" || {
    log_error "Failed to load nlp-ms image into Kind"; exit 1
  }

  log_info "Loading agentic-tools plugin image into Kind cluster..."
  kind load docker-image "${NLP_MS_TEST_AGENTIC_IMAGE}" --name "${NLP_MS_TEST_CLUSTER}" || {
    log_error "Failed to load agentic-tools image into Kind"; exit 1
  }
}

# ── Step 1: Build ──────────────────────────────────────────────────────────

if [[ "$SKIP_BUILD" != "true" ]]; then
  log_info "Building project..."
  npm run build || { log_error "Build failed"; exit 1; }
else
  log_info "⊘ Skipping build (--skip-build)"
fi

# ── Step 2: Setup infrastructure ──────────────────────────────────────────
# Always recreate the cluster for a fresh run, unless --skip-cluster is used.

if [[ "$SKIP_CLUSTER" != "true" ]]; then
  # The Kind configuration of this cluster (the committed kind-test.yaml with this run's name and host ports) is rendered
  # under ./tmp/<name>/ before anything is deleted: if it cannot be rendered, the run stops with the existing cluster in
  # place. With no setting its bytes are the committed file's. The kubeconfig's directory is made too, for a path given by
  # NLP_MS_TEST_KUBECONFIG.
  log_info "Rendering the Kind configuration for ${NLP_MS_TEST_CLUSTER}..."
  cluster_identity_render_kind_config || { log_error "Failed to render the Kind configuration"; exit 1; }
  mkdir -p -- "$(dirname -- "$NLP_MS_TEST_KUBECONFIG")" || { log_error "Failed to create the kubeconfig directory"; exit 1; }

  log_info "Deleting existing Kind cluster (if any)..."
  # --kubeconfig: kind edits this cluster's own file and not the one that the caller's KUBECONFIG (or ~/.kube/config) names (GitHub #672).
  kind delete cluster --name "${NLP_MS_TEST_CLUSTER}" --kubeconfig "${NLP_MS_TEST_KUBECONFIG}" 2>/dev/null || true

  log_info "Creating fresh Kind cluster..."
  kind create cluster --name "${NLP_MS_TEST_CLUSTER}" --config="${NLP_MS_TEST_KIND_CONFIG}" --kubeconfig "${NLP_MS_TEST_KUBECONFIG}" || {
    log_error "Failed to create Kind cluster"
    exit 1
  }

  # The old cluster is gone and the new one is this run's: from here a --skip-cluster run may join it, as before. If the
  # record cannot be rewritten it still says this run deletes, which only keeps others out (GitHub #656).
  cluster_users_register 'fresh run' no || true

  log_info "Exporting kubeconfig for test cluster..."
  kind export kubeconfig --name "${NLP_MS_TEST_CLUSTER}" --kubeconfig "${NLP_MS_TEST_KUBECONFIG}" || {
    log_error "Failed to export kubeconfig"
    exit 1
  }

  # Optional corporate proxy CA (see .gitignore): present only on machines
  # behind a TLS-intercepting proxy (e.g. Netskope). The kind node's own
  # containerd has no knowledge of the corporate CA, so any image pull from
  # a public registry (ghcr.io, docker.io, quay.io — e.g. ingress-nginx,
  # Kyverno, CNPG images used by the batches below) fails with "x509:
  # certificate signed by unknown authority" even though the same pull
  # works fine on the host. Installing the CA into each node's trust store
  # and restarting containerd (required — it caches the trust store at
  # startup) fixes this. No-op when the file is absent.
  if [[ -f "./corporate-ca.pem" ]]; then
    log_info "Trusting corporate proxy CA inside kind nodes..."
    for node in $(kind get nodes --name "${NLP_MS_TEST_CLUSTER}"); do
      docker cp ./corporate-ca.pem "${node}:/usr/local/share/ca-certificates/corporate-ca.crt"
      docker exec "$node" update-ca-certificates
      docker exec "$node" systemctl restart containerd
    done
  fi

  export KUBECONFIG="${NLP_MS_TEST_KUBECONFIG}"

  log_info "Running resource pressure preflight check..."
  # Each check runs in a subshell on purpose (GitHub #770). A shell error inside a function (an arithmetic expansion
  # error, say) does not make it return 1: bash drops the whole top-level command it is running, which here is this
  # entire if-block, and carries on with the tests against a cluster with nothing deployed, so the `||` never runs.
  # In a subshell the same error only ends the subshell with a non-zero status, and the `||` stops the run. Both checks
  # only read the cluster and print, so nothing they do is needed in this shell.
  ( check_resource_headroom ) || {
    log_error "Aborting before deploying Kyverno/CNPG/ingress-nginx/Prometheus/Qdrant/stub-services/nlp-ms"
    exit 1
  }
  ( check_node_pressure_conditions ) || {
    log_error "Aborting before deploying Kyverno/CNPG/ingress-nginx/Prometheus/Qdrant/stub-services/nlp-ms"
    exit 1
  }

  # ── Deploy stub IC-MS / ID-MS servers for M3 write-flow tests ─────────
  # Deployed here, before Kyverno/Prometheus/ingress/Qdrant/Jaeger claim the
  # node's resources, rather than after: on the "version" job (which keeps
  # the full stack running) the node was hitting kubelet memory/disk-pressure
  # taints by the time these tiny (128Mi/100m) pods were created later in the
  # script, leaving them permanently unschedulable ("FailedScheduling ...
  # untolerated taint(s)") even with a generous kubectl wait timeout. Claiming
  # their spot on the node early, while there's still plenty of headroom,
  # avoids the race entirely.
  log_info "Deploying stub IC-MS server for M3 dispatch tests..."
  kubectl create namespace stub-services --dry-run=client -o yaml | kubectl apply -f - || true

  # Create configmap from the stub server file (plain JS — runs with `node`)
  kubectl create configmap stub-ic-ms-code \
    --from-file=stub-ic-ms-server.js=tests/integration/infrastructure/stub-ic-ms-server.js \
    --namespace=stub-services \
    --dry-run=client -o yaml | kubectl apply -f - || {
    log_error "Failed to create stub IC-MS configmap"
    exit 1
  }

  # Deploy the stub IC-MS pod
  kubectl apply -f tests/integration/infrastructure/helm/stub-ic-ms.yaml || {
    log_error "Failed to deploy stub IC-MS"
    kubectl get pods -n stub-services
    exit 1
  }

  # Wait for stub IC-MS to be ready. Waits on the Deployment's Available
  # condition (not `pod --selector=...`): this early in the script the
  # Deployment controller hasn't necessarily created the Pod object yet, and
  # `kubectl wait` on a pod selector errors immediately with "no matching
  # resources found" rather than waiting for one to appear. The Deployment
  # object itself always exists right after `kubectl apply`, so waiting on
  # it is race-free.
  kubectl wait --namespace stub-services \
    --for=condition=available deployment/stub-ic-ms \
    --timeout=120s || {
    log_error "Stub IC-MS failed to become ready"
    kubectl get pods -n stub-services
    kubectl describe pods -n stub-services -l app=stub-ic-ms
    kubectl logs -n stub-services -l app=stub-ic-ms --tail=50
    exit 1
  }

  # Deploy stub ID-MS server for M3 write-flow integration tests
  log_info "Deploying stub ID-MS server for M3 dispatch tests..."

  # Create configmap from the stub server file (plain JS — runs with `node`)
  kubectl create configmap stub-id-ms-code \
    --from-file=stub-id-ms-server.js=tests/integration/infrastructure/stub-id-ms-server.js \
    --namespace=stub-services \
    --dry-run=client -o yaml | kubectl apply -f - || {
    log_error "Failed to create stub ID-MS configmap"
    exit 1
  }

  # Deploy the stub ID-MS pod
  kubectl apply -f tests/integration/infrastructure/helm/stub-id-ms.yaml || {
    log_error "Failed to deploy stub ID-MS"
    kubectl get pods -n stub-services
    exit 1
  }

  # Wait for stub ID-MS to be ready (see stub IC-MS wait above for why this
  # waits on the Deployment condition rather than a pod selector).
  kubectl wait --namespace stub-services \
    --for=condition=available deployment/stub-id-ms \
    --timeout=120s || {
    log_error "Stub ID-MS failed to become ready"
    kubectl get pods -n stub-services
    kubectl describe pods -n stub-services -l app=stub-id-ms
    kubectl logs -n stub-services -l app=stub-id-ms --tail=50
    exit 1
  }

  # Deploy the deterministic AI provider stub (opt-in: AI_STUB=true; the service
  # was pointed at it by the override above). Deployed here, before the operators
  # claim the node, like the other stubs.
  if [[ "${AI_STUB:-}" == "true" ]]; then
    log_info "Deploying the deterministic AI provider stub (AI_STUB=true)..."

    # Create configmap from the stub server file (plain JS — runs with `node`)
    kubectl create configmap stub-ai-provider-code \
      --from-file=stub-ai-provider-server.js=tests/integration/infrastructure/stub-ai-provider-server.js \
      --namespace=stub-services \
      --dry-run=client -o yaml | kubectl apply -f - || {
      log_error "Failed to create stub AI provider configmap"
      exit 1
    }

    # Deploy the stub AI provider pod
    kubectl apply -f tests/integration/infrastructure/helm/stub-ai-provider.yaml || {
      log_error "Failed to deploy stub AI provider"
      kubectl get pods -n stub-services
      exit 1
    }

    # Wait for the stub AI provider (Deployment condition, as for the other stubs)
    kubectl wait --namespace stub-services \
      --for=condition=available deployment/stub-ai-provider \
      --timeout=120s || {
      log_error "Stub AI provider failed to become ready"
      kubectl get pods -n stub-services
      kubectl describe pods -n stub-services -l app=stub-ai-provider
      kubectl logs -n stub-services -l app=stub-ai-provider --tail=50
      exit 1
    }
  fi

  # ── Start all operator installations in parallel ──────────────────────
  log_info "Starting all operator installations in parallel..."

  if [[ "${SKIP_CNPG}" != "true" ]]; then
    log_info "Starting CloudNativePG installation..."
    # Same Helm release (name "cnpg", namespace "cnpg-system", chart repo
    # https://cloudnative-pg.github.io/charts) that scripts/cnpg.nu and
    # scripts/deploy-dev-complete.sh use for dev — not a pinned raw
    # manifest. A raw manifest pins a stale CNPG version (predates current
    # Postgres majors) and, if ever combined with a Helm-managed install in
    # the same cluster, creates a second, differently-named operator that
    # fights the first over the Cluster CRD's webhooks (see
    # changelog.d/fix-dev-cluster-setup-failures.bugfix.md). No --wait here
    # to keep this install running in parallel with the others below; the
    # explicit kubectl wait later blocks until it's ready.
    #
    # --version 0.30.0 is chart cloudnative-pg 0.30.0 (appVersion 1.31.0), the
    # newest in the repository and the one the dev cluster already ran on
    # 2026-12-13 (`helm show chart` and `helm search repo --versions`) -- not an
    # upgrade, just freezing the version. Unpinned, every run takes whichever
    # chart CNPG released last, and the operator's default Postgres image (the
    # audit Postgres uses it while postgres.imageName is empty) changes with it.
    # Keep the three installs (scripts/cnpg.nu, scripts/deploy-dev-complete.sh
    # and this script) on one version; bump them together as
    # docs/dev/dev-environment.md says.
    helm repo add cnpg https://cloudnative-pg.github.io/charts 2>/dev/null || true
    helm repo update cnpg
    helm upgrade --install cnpg cloudnative-pg \
      --repo https://cloudnative-pg.github.io/charts \
      --version 0.30.0 \
      --namespace cnpg-system --create-namespace
  else
    log_warn "Skipping CloudNativePG operator installation (SKIP_CNPG=true)"
  fi

  if [[ "${SKIP_KYVERNO}" != "true" ]]; then
    log_info "Starting Kyverno installation..."
    helm repo add kyverno https://kyverno.github.io/kyverno 2>/dev/null || true
    helm repo update
    # Only the admission controller is installed. getKyvernoStatusViaPlugin()
    # (src/tools/version.ts) -- the only consumer of Kyverno state -- checks
    # just the clusterpolicies.kyverno.io CRD (installed by the chart
    # regardless of which controllers are enabled), the
    # kyverno-admission-controller Deployment, and the admission
    # ValidatingWebhookConfiguration; it never looks at the background/
    # cleanup/reports controllers. Disabling those three removes 3 of
    # Kyverno's 4 pods entirely (not just their CPU requests), which matters
    # because the CI "version" job (the one job that can't
    # SKIP_KYVERNO/SKIP_PROMETHEUS, since version.test.ts asserts on both) was
    # still seeing real node memory/disk pressure -- pod evictions, not just
    # scheduling delay -- on GitHub Actions' 2-core/7GB runners even after an
    # earlier fix that only trimmed each controller's CPU *request* from
    # 100m to 20m (that fix addressed scheduler admission, not actual
    # resource usage). CPU request trimmed 100m->20m on the one controller
    # that remains; CPU limit left untouched.
    #
    # --version 3.8.2 pins to what `kyverno/kyverno` currently resolves to
    # (confirmed via `helm show chart kyverno/kyverno` after `helm repo
    # update` on 2026-08-02, appVersion v1.18.2) -- not an upgrade, just
    # freezing the version this script's live verification already ran
    # against. Unpinned, a future chart release could change
    # admissionController's resource requests without check_resource_
    # headroom()'s hardcoded constants (below) ever reflecting it, letting
    # the preflight gate pass when it shouldn't (CR-001).
    helm upgrade --install kyverno kyverno/kyverno \
      --version 3.8.2 \
      --namespace kyverno --create-namespace \
      --set admissionController.initContainer.resources.requests.cpu=20m \
      --set backgroundController.enabled=false \
      --set cleanupController.enabled=false \
      --set reportsController.enabled=false \
      --timeout=300s || { log_error "Failed to install Kyverno"; exit 1; }
  else
    log_warn "Skipping Kyverno Policy Engine installation (SKIP_KYVERNO=true)"
  fi

  log_info "Starting nginx ingress installation..."
  # Pinned to the controller-v1.15.1 release tag (confirmed byte-for-byte
  # identical to what the 'main' branch currently serves, diffed 2026-08-02)
  # instead of 'main' -- 'main' is a moving target that can change this
  # manifest's (and its resource requests') content under us at any time,
  # without check_resource_headroom()'s hardcoded constants (below) ever
  # reflecting it (CR-001).
  kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/kind/deploy.yaml || {
    log_error "Failed to install nginx ingress controller"; exit 1
  }

  kubectl create namespace nlp-ms --dry-run=client -o yaml | kubectl apply -f -

  # ── GHCR pull secret ─────────────────────────────────────────────────
  # nlp-ms/qdrant lives under the prageethwarnak GHCR namespace as a
  # private package, so containerd needs credentials to pull it. Falls back to
  # `gh auth token` locally so no manual setup is needed; CI should set
  # GHCR_TOKEN explicitly (same PAT used to publish the image, needs at
  # least read:packages).
  GHCR_TOKEN=${GHCR_TOKEN:-$(gh auth token 2>/dev/null || true)}
  if [[ -z "${GHCR_TOKEN}" ]]; then
    log_error "GHCR_TOKEN not set and 'gh auth token' failed - cannot create ghcr-pull-secret for private qdrant image"; exit 1
  fi
  apply_ghcr_pull_secret

  # ── Deploy Qdrant ────────────────────────────────────────────────────
  log_info "Starting Qdrant deployment with pre-populated data..."
  cat <<EOF | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qdrant
  namespace: nlp-ms
  labels:
    app: qdrant
spec:
  replicas: 1
  selector:
    matchLabels:
      app: qdrant
  template:
    metadata:
      labels:
        app: qdrant
    spec:
      imagePullSecrets:
      - name: ghcr-pull-secret
      containers:
      - name: qdrant
        image: ghcr.io/prageethwarnak/nlp-ms/qdrant:v1.15.5-test-01
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: 6333
          name: http
        - containerPort: 6334
          name: grpc
        resources:
          requests:
            memory: "256Mi"
            cpu: "100m"
          limits:
            memory: "1Gi"
            cpu: "500m"
---
apiVersion: v1
kind: Service
metadata:
  name: qdrant
  namespace: nlp-ms
spec:
  selector:
    app: qdrant
  ports:
  - name: http
    port: 6333
    targetPort: 6333
  - name: grpc
    port: 6334
    targetPort: 6334
EOF

  # ── Deploy Jaeger for distributed tracing ───────────────────────────
  # No test file asserts on Jaeger/OTEL tracing, and unlike every other
  # component here it previously had no resources: block at all -- a
  # BestEffort pod with no CPU ceiling that can burst and steal cycles from
  # everything else during the exact window other pods are starting up.
  # Skipped by default in CI (see SKIP_JAEGER below); still deployed for
  # local runs where tracing is actually useful to look at.
  if [[ "${SKIP_JAEGER}" != "true" ]]; then
	  log_info "Starting Jaeger all-in-one deployment for distributed tracing..."
	  cat <<EOF | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: jaeger
  namespace: nlp-ms
  labels:
    app: jaeger
spec:
  replicas: 1
  selector:
    matchLabels:
      app: jaeger
  template:
    metadata:
      labels:
        app: jaeger
    spec:
      containers:
      - name: jaeger
        image: jaegertracing/all-in-one:latest
        ports:
        - containerPort: 16686
          name: ui
        - containerPort: 4318
          name: otlp-http
        - containerPort: 4317
          name: otlp-grpc
        env:
        - name: COLLECTOR_OTLP_ENABLED
          value: "true"
        resources:
          requests:
            memory: "128Mi"
            cpu: "50m"
          limits:
            memory: "256Mi"
            cpu: "200m"
---
apiVersion: v1
kind: Service
metadata:
  name: jaeger
  namespace: nlp-ms
  labels:
    app: jaeger
spec:
  selector:
    app: jaeger
  ports:
  - name: ui
    port: 16686
    targetPort: 16686
  - name: otlp-http
    port: 4318
    targetPort: 4318
  - name: otlp-grpc
    port: 4317
    targetPort: 4317
EOF
  else
    log_warn "Skipping Jaeger tracing sink (SKIP_JAEGER=true)"
  fi

  # ── Build + load app images ──────────────────────────────────────────
  # A fresh cluster has no image, so always build+load here (matching the
  # original behavior where docker build ran regardless of --skip-build;
  # --skip-build only skips the TypeScript compile in Step 1 above).
  build_and_load_app_images

  log_info "Qdrant image will be pulled by Kubernetes from GHCR (private, via ghcr-pull-secret) when needed"

  # ── Wait for all operators ───────────────────────────────────────────
  log_info "Waiting for all operators to be ready..."

  if [[ "${SKIP_CNPG}" != "true" ]]; then
    log_info "Waiting for CloudNativePG operator..."
    kubectl wait --for=condition=Available deployment/cnpg-cloudnative-pg \
      --namespace=cnpg-system --timeout=480s || {
      log_error "CloudNativePG operator failed to become ready"; exit 1
    }
  fi

  if [[ "${SKIP_KYVERNO}" != "true" ]]; then
    # Only the admission controller is installed (background/cleanup/reports
    # controllers are disabled -- see the Helm install step above).
    log_info "Waiting for kyverno-admission-controller..."
    kubectl wait --for=condition=Available deployment/kyverno-admission-controller \
      --namespace=kyverno --timeout=480s || {
      log_error "kyverno-admission-controller failed to become ready"; exit 1
    }
  fi

  log_info "Waiting for nginx ingress controller..."
  kubectl wait --namespace ingress-nginx \
    --for=condition=ready pod \
    --selector=app.kubernetes.io/component=controller \
    --timeout=300s || {
    log_error "Ingress controller failed to become ready"; exit 1
  }
  # The pod being Ready does not mean the admission webhook answers (GitHub issue #627): wait for that, not for a fixed time.
  wait_for_ingress_admission_webhook || exit 1

  log_info "Waiting for Qdrant..."
  kubectl wait --namespace nlp-ms \
    --for=condition=available deployment/qdrant \
    --timeout=120s || {
    log_error "Qdrant deployment failed to become ready"; exit 1
  }

  if [[ "${SKIP_JAEGER}" != "true" ]]; then
    log_info "Waiting for Jaeger..."
    kubectl wait --namespace nlp-ms \
      --for=condition=available deployment/jaeger \
      --timeout=120s || {
      log_error "Jaeger deployment failed to become ready"; exit 1
    }
  fi

  # ── Prepare temp directories ─────────────────────────────────────────
  log_info "Cleaning up old session files and debug prompts/outputs..."
  rm -rf ./tmp/sessions/*
  find ./tmp/debug-ai -type f ! -name '*.jsonl' -delete 2>/dev/null || true
  mkdir -p ./tmp/sessions ./tmp/debug-ai

  # Only use an explicitly provided NLP_MS_GIT_TOKEN. Some shells expose a
  # read-only GITHUB_TOKEN, which is enough to break the prompts suite's
  # write-path tests without actually satisfying them.
  NLP_MS_GIT_TOKEN=${NLP_MS_GIT_TOKEN:-}
  export NLP_MS_GIT_TOKEN

  # ── Deploy Prometheus + Prometheus MCP server ────────────────────────
  if [[ "${SKIP_PROMETHEUS}" != "true" ]]; then
    log_info "Installing Prometheus stack for MCP-backed diagnostics..."
    helm repo add prometheus-community https://prometheus-community.github.io/helm-charts >/dev/null 2>&1 || true
    helm repo update >/dev/null 2>&1 || true
    # --version 29.20.1 pins to what `prometheus-community/prometheus`
    # currently resolves to (confirmed via `helm show chart
    # prometheus-community/prometheus` after `helm repo update` on
    # 2026-08-02, appVersion v3.13.2) -- not an upgrade, just freezing the
    # version this script's live verification already ran against. Unpinned,
    # a future chart release could change server/configmap-reload's
    # resource requests without check_resource_headroom()'s comment (below)
    # documenting them as `resources: {}` ever being re-verified (CR-001).
    helm upgrade --install nlp-ms-prometheus prometheus-community/prometheus \
      --version 29.20.1 \
      --namespace nlp-ms \
      --create-namespace \
      --set server.persistentVolume.enabled=false \
      --set alertmanager.enabled=false \
      --set prometheus-pushgateway.enabled=false \
      --set kube-state-metrics.enabled=false \
      --set prometheus-node-exporter.enabled=false \
      --wait --timeout 300s || {
      log_error "Failed to deploy Prometheus"
      kubectl get pods -n nlp-ms
      diagnose_pod_pressure nlp-ms
      exit 1
    }

    log_info "Installing Prometheus MCP server..."
    helm upgrade --install prometheus-mcp-server oci://ghcr.io/pab1it0/charts/prometheus-mcp-server \
      --version 1.0.0 \
      --namespace nlp-ms \
      --create-namespace \
      --set prometheus.url="http://nlp-ms-prometheus-server.nlp-ms.svc.cluster.local:80" \
      --wait --timeout 180s || {
      log_error "Failed to deploy Prometheus MCP server"
      kubectl get pods -n nlp-ms
      diagnose_pod_pressure nlp-ms
      exit 1
    }
  else
    log_warn "Skipping Prometheus stack installation (SKIP_PROMETHEUS=true)"
  fi

  # ── Deploy nlp-ms via Helm ───────────────────────────────────────────
  # Both test and dev MUST use explicit environment variables
  # No hardcoded defaults - user must choose AI provider and model
  if [[ -z "$AI_PROVIDER" ]]; then
    log_error "AI_PROVIDER env var not set. Examples: deepseek, anthropic, anthropic_haiku"
    exit 1
  fi
  if [[ -z "$AI_MODEL" ]]; then
    log_error "AI_MODEL env var not set. Examples: deepseek-v4-flash, claude-3-5-haiku"
    exit 1
  fi
  DEPLOY_AI_MODEL=$AI_MODEL

  log_info "Using AI provider: $AI_PROVIDER, model: $DEPLOY_AI_MODEL"

  # Always point the env cache at the test-prompts repo so the read-only list
  # and render checks see the expected 11 built-in + 4 repo-backed prompts.
  # Write tests stay gated on NLP_MS_GIT_TOKEN.
  NLP_MS_USER_PROMPTS_REPO=${NLP_MS_USER_PROMPTS_REPO:-https://github.com/vfarcic/dot-ai-test-prompts.git}

  log_info "Deploying nlp-ms via Helm chart (provider: ${AI_PROVIDER})..."
  kubectl create namespace nlp-ms 2>/dev/null || true

  # The secret's git-token key falls back to GITHUB_TOKEN (matching the
  # established pattern in scripts/deploy-dev-complete.sh and
  # scripts/nlp-ms.nu) — this feeds infrastructure.test.ts's presence check
  # and the KB-sync CronJob's real git write (kb-gitknowledgesource-sync
  # .test.ts), where a working credential is exactly what's wanted. This is
  # deliberately NOT applied to the NLP_MS_GIT_TOKEN pod env var set via
  # extraEnv below, which gates the separate prompts-suite write-path tests
  # (see the comment above NLP_MS_USER_PROMPTS_REPO) — that one stays
  # strict/unset unless explicitly provided, since a shell's ambient
  # GITHUB_TOKEN can be read-only there and would let those tests proceed
  # past a presence check only to fail later with a real permission error.
  # The embeddings entry comes from select_test_embeddings_credentials (#329).
  select_test_embeddings_credentials
  # The values go to kubectl as a --from-env-file pipe, never as arguments
  # (apply_test_secret, #499).
  apply_test_secret || exit 1

  # Corporate TLS-intercepting proxy CA (optional, mirrors
  # scripts/deploy-dev-complete.sh and scripts/nlp-ms.nu): if
  # ./corporate-ca.pem exists (gitignored, machine-specific — e.g. exported
  # from a Netskope/Zscaler MITM proxy), publish it as a ConfigMap so the
  # chart's corporateCa.* values can mount it into nlp-ms and set
  # NODE_EXTRA_CA_CERTS. Without this, any test that ingests knowledge
  # (embedding calls) or otherwise hits an AI provider fails with "self-signed
  # certificate in certificate chain" on networks that intercept TLS — the
  # docker-cp-to-kind-node step above only covers node-level image pulls, not
  # this pod's own outbound HTTPS calls.
  CORPORATE_CA_FLAGS=()
  if [[ -f "./corporate-ca.pem" ]]; then
    log_info "Publishing corporate-ca.pem as ConfigMap (corporate proxy CA detected)..."
    kubectl --namespace nlp-ms create configmap nlp-ms-corporate-ca \
      --from-file=corporate-ca.pem="./corporate-ca.pem" \
      --dry-run=client -o yaml | kubectl apply -f -
    CORPORATE_CA_FLAGS=(--set corporateCa.configMapName=nlp-ms-corporate-ca)
  fi

  # Build prometheus MCP server config conditionally
  if [[ "${SKIP_PROMETHEUS}" != "true" ]]; then
    MCP_SERVERS_JSON='{"prometheus":{"enabled":true,"endpoint":"http://prometheus-mcp-server.nlp-ms.svc.cluster.local:8080/mcp","attachTo":["remediate","query"]}}'
  else
    MCP_SERVERS_JSON='{}'
  fi

  # postgres.enabled defaults true in charts/values.yaml (PRD #40's audit
  # trail), which renders a CNPG Cluster CRD. When SKIP_CNPG=true the
  # operator/CRDs were never installed above, so that CRD would fail to
  # apply ("no matches for kind Cluster in version postgresql.cnpg.io/v1")
  # unless explicitly disabled here to match.
  if [[ "${SKIP_CNPG}" == "true" ]]; then
    postgres_enabled_flag=false
  else
    postgres_enabled_flag=true
  fi

  # No point exporting traces to a Jaeger that was never deployed
  # (SKIP_JAEGER=true) -- not harmful (OTEL exporters fail silently/retry),
  # just pointless work on an already resource-constrained runner.
  if [[ "${SKIP_JAEGER}" == "true" ]]; then
    otel_tracing_enabled_flag=false
  else
    otel_tracing_enabled_flag=true
  fi

  # --wait --timeout=420s (300s->420s, 2026-07-18): the "version" job (full
  # stack: Kyverno + Prometheus + nlp-ms, the heaviest matrix combination)
  # was observed hitting "context deadline exceeded" at 300s with
  # nlp-ms/agentic-tools/audit-cache all still 0/1 Running (not Pending --
  # genuinely CPU-starved, not unschedulable) and a Qdrant pod crashing
  # outright. SKIP_JAEGER above trims one more BestEffort pod's worth of
  # contention; this buys extra runway for what's left.
  #
  # KNOWLEDGE_INGESTION_JOB_TTL_SECONDS=10800 in extraEnv (GitHub issue #305,
  # OpenSpec change keep-kb-failure-evidence-across-ttl-and-redeploy, design D1):
  # a finished ingest Job and its pod are deleted ttlSecondsAfterFinished after
  # they finish (300 s by default, unchanged in production and in the chart),
  # and capture_kb_ingest_job_logs runs only after the whole test run. Three
  # hours outlasts the longest CI step whose capture runs (the initial run,
  # 150 minutes at most), so a failed run still finds every ingest Job of the
  # run. tests/unit/ci/kb-ingest-job-log-capture.test.ts pins both facts.
  helm_install_nlp_ms || {
    log_error "Failed to deploy nlp-ms via Helm"
    kubectl get pods -n nlp-ms
    diagnose_pod_pressure nlp-ms
    kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=50
    exit 1
  }

  log_info "Waiting for nlp-ms deployment to be ready..."
  kubectl wait --namespace nlp-ms \
    --for=condition=available deployment \
    --selector=app.kubernetes.io/name=nlp-ms \
    --timeout=120s || {
    log_error "nlp-ms deployment failed to become ready"
    kubectl get pods -n nlp-ms
    diagnose_pod_pressure nlp-ms
    kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=50
    exit 1
  }

  log_info "Waiting for agentic-tools plugin deployment..."
  kubectl wait --namespace nlp-ms \
    --for=condition=available deployment/nlp-ms-agentic-tools \
    --timeout=120s || {
    log_error "agentic-tools plugin deployment failed to become ready"
    kubectl get pods -n nlp-ms
    diagnose_pod_pressure nlp-ms
    kubectl logs -n nlp-ms -l app.kubernetes.io/name=agentic-tools --tail=50
    exit 1
  }

  # ── Wait for ingress accessibility ───────────────────────────────────
  log_info "Waiting for ingress to be accessible..."
  MAX_WAIT=60; WAITED=0
  while [ $WAITED -lt $MAX_WAIT ]; do
    if curl -sf "${MCP_URL}/api/v1/version" \
      -H "Authorization: Bearer ${TEST_AUTH_TOKEN}" > /dev/null 2>&1; then
      log_info "nlp-ms MCP server is accessible at ${MCP_URL}"
      break
    fi
    sleep 2; WAITED=$((WAITED + 2))
  done

  if [ $WAITED -ge $MAX_WAIT ]; then
    log_error "Ingress failed to become accessible within ${MAX_WAIT}s"
    kubectl get ingress -n nlp-ms
    kubectl describe ingress -n nlp-ms
    kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=50
    exit 1
  fi

  # ── Wait for the server's OWN agentic-tools plugin registration ──────
  # A k8s Deployment being "ready" (rollout status condition met, checked
  # above) only means the agentic-tools pod passed its readiness probe —
  # it does NOT mean the nlp-ms server has actually discovered/registered
  # it yet. PluginManager.discoverPlugins() does a fast initial attempt (2
  # retries, 1s apart) at nlp-ms server startup, then falls back to a
  # background retry every 30s. If nlp-ms's own pod starts before
  # agentic-tools becomes reachable through its Service (common right
  # after a fresh Helm install, since Service/endpoint propagation lags
  # pod readiness slightly), that initial window is missed, and any test
  # that fires within the ~30s background-retry gap gets "Plugin
  # 'agentic-tools' is not available" even though both Deployments report
  # ready — confirmed live 2026-07-25 (every test in the knowledge-rest-api
  # batch failed identically within seconds of "Waiting for agentic-tools
  # plugin deployment..." completing). /api/v1/version reports the
  # server's actual discovery state (system.plugins.pluginCount), so poll
  # that instead of just trusting Deployment readiness.
  log_info "Waiting for nlp-ms to register the agentic-tools plugin..."
  MAX_WAIT=60; WAITED=0
  while [ $WAITED -lt $MAX_WAIT ]; do
    PLUGIN_COUNT=$(curl -sf "${MCP_URL}/api/v1/version" \
      -H "Authorization: Bearer ${TEST_AUTH_TOKEN}" 2>/dev/null \
      | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const j=JSON.parse(d);console.log(j.data?.result?.system?.plugins?.pluginCount ?? 0)}catch{console.log(0)}})" \
      2>/dev/null || echo 0)
    if [ "${PLUGIN_COUNT:-0}" -ge 1 ] 2>/dev/null; then
      log_info "agentic-tools plugin registered (pluginCount=${PLUGIN_COUNT})"
      break
    fi
    sleep 2; WAITED=$((WAITED + 2))
  done

  if [ $WAITED -ge $MAX_WAIT ]; then
    log_error "nlp-ms never registered the agentic-tools plugin within ${MAX_WAIT}s"
    curl -s "${MCP_URL}/api/v1/version" -H "Authorization: Bearer ${TEST_AUTH_TOKEN}" || true
    kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=100
    exit 1
  fi
else
  # ── Reuse existing cluster: rebuild + redeploy app code ────────────────
  # --skip-cluster keeps the running cluster (operators, qdrant, stubs, etc.)
  # but still ships code changes: rebuild the image, load it into Kind, and
  # roll the deployments so the new image is picked up (tag stays "test",
  # pullPolicy Never). Skip the rebuild only when --skip-build is also set.
  log_info "Reusing existing Kind cluster (--skip-cluster)"
  export KUBECONFIG="${NLP_MS_TEST_KUBECONFIG}"

  # Fail fast: verify cluster is actually reachable before wasting build time
  log_info "Verifying cluster is reachable..."
  if ! kubectl cluster-info --kubeconfig "${NLP_MS_TEST_KUBECONFIG}" &>/dev/null; then
    log_error "--skip-cluster was set but no active cluster found."
    log_error "Start a cluster first (omit --skip-cluster), then retry."
    exit 1
  fi
  log_info "✅ Cluster reachable"

  if [[ "$SKIP_BUILD" != "true" ]]; then
    build_and_load_app_images

    log_info "Rolling out updated image to existing deployments..."
    kubectl rollout restart deployment/nlp-ms -n nlp-ms
    kubectl rollout restart deployment/nlp-ms-agentic-tools -n nlp-ms

    kubectl rollout status deployment/nlp-ms -n nlp-ms --timeout=180s || {
      log_error "nlp-ms rollout failed"; kubectl get pods -n nlp-ms; diagnose_pod_pressure nlp-ms; exit 1
    }
    kubectl rollout status deployment/nlp-ms-agentic-tools -n nlp-ms --timeout=180s || {
      log_error "agentic-tools rollout failed"; kubectl get pods -n nlp-ms; diagnose_pod_pressure nlp-ms; exit 1
    }
  else
    log_info "⊘ Skipping image rebuild (--skip-build) — testing currently deployed code"
  fi
fi # end --skip-cluster

# ── Export common test env vars ────────────────────────────────────────────

export KUBECONFIG="${NLP_MS_TEST_KUBECONFIG}"
export MCP_BASE_URL="${MCP_URL}"
# The test processes follow the runner (GitHub #615): the same cluster name, kubeconfig and ingress port. vitest.integration.config.ts
# and tests/integration/setup.ts read NLP_MS_TEST_KUBECONFIG, and MCP_BASE_URL above already carries the ingress URL.
export NLP_MS_TEST_CLUSTER NLP_MS_TEST_KUBECONFIG NLP_MS_TEST_INGRESS_PORT
export NLP_MS_AUTH_TOKEN="${TEST_AUTH_TOKEN}"
AI_PROVIDER=${AI_PROVIDER:-anthropic_haiku}
export AI_PROVIDER

# Where a test that replaces the nlp-ms pod mid-run saves the outgoing pod's log
# (tests/integration/tools/helpers/outgoing-pod-log.ts, GitHub issue #305, OpenSpec
# change keep-kb-failure-evidence-across-ttl-and-redeploy, design D2). Step 3b's
# capture_nlp_ms_pod_log screens and publishes those logs; the directory itself is
# never uploaded and is removed after Step 3b. Empty when mktemp fails: the helper
# then saves nothing and the capture's metadata says the logs were not kept.
NLP_MS_REPLACED_POD_LOG_DIR=$(mktemp -d "$PWD/tmp/nlp-ms-replaced-pod-logs.XXXXXX" 2>/dev/null) || NLP_MS_REPLACED_POD_LOG_DIR=""
export NLP_MS_REPLACED_POD_LOG_DIR

# ── Step 3: Run tests ──────────────────────────────────────────────────────

EXIT_CODE=0

if [[ "$CHANGED_MODE" == "true" ]]; then
  # Run only the changed test files, narrowed to newly-added test titles when
  # we could detect them (whole files otherwise).
  #
  # --maxWorkers=1: same rationale as the --rerun-failed
  # branch below -- this mode has no batch context either, so multiple
  # changed files sharing setup state against the live cluster (e.g. two
  # intent-resolution-N.test.ts files) would otherwise race under the
  # config's default maxWorkers: 30.
  vitest_mode=$([ "$WATCH_MODE" = "true" ] && echo "watch" || echo "run")
  vitest_args=(--config=vitest.integration.config.ts --reporter=verbose --maxWorkers=1 "${CHANGED_FILES[@]}")
  [[ -n "$NEW_TEST_FILTER" ]] && vitest_args+=(-t "$NEW_TEST_FILTER")
  vitest_args+=("${TEST_ARGS[@]}")

  npx vitest "$vitest_mode" "${vitest_args[@]}" || EXIT_CODE=1

elif [[ ${#RERUN_TARGET_FILES[@]} -gt 0 ]]; then
  # --rerun-failed with one or more properly-identified failed files
  # (2026-09-14, codex review CR-001, CI PR #134) -- see
  # handle_rerun_failed()'s comment for why this is a dedicated array
  # branch rather than reusing RUN_FILE. Vitest accepts multiple file
  # paths as separate positional args, so all of them are passed in one
  # invocation rather than looping.
  #
  # --maxWorkers=1: this rerun has no batch context, so
  # without an explicit override it falls back to
  # vitest.integration.config.ts's default (maxWorkers: 30) regardless of
  # which batch the rerun target files came from. This is exactly the race
  # Cross-Agent Review CR-001 (PR #135) already fixed for the *initial*
  # intent-resolution CI run -- .github/workflows/ci.yml's intent-resolution
  # matrix jobs (then one job on `--batch intent`, now the six shards
  # intent-resolution-a to -f on `--batch intent-a` to `--batch intent-f`) deliberately use
  # run_one_batch() (workers pinned to 1 for each batch) instead of a bare
  # positional filter,
  # specifically because intent-resolution-N.test.ts's shared
  # setupIntentResolutionKb() does an unsynchronized delete-all-then-reingest
  # against the SAME Qdrant collection every split file uses, so running
  # them concurrently is a real TOCTOU race. That fix only covered the
  # initial run, not this rerun path -- confirmed live 2026-09-16: a
  # DUPLICATE_URI failure when intent-resolution-1 and intent-resolution-2
  # were rerun together here after both failed on an unrelated transient
  # AI-provider hiccup in the same batch. Forcing sequential execution here
  # trades a little rerun speed (rare path, only the previously-failed
  # files) for eliminating this whole class of race, without needing to
  # know which specific files are unsafe together.
  #
  # Verified live (2026-09-19): running intent-resolution-1.test.ts and
  # intent-resolution-2.test.ts together without this flag produced two
  # concurrent deleteAll calls 1ms apart, then two separate Kubernetes
  # ingestion Jobs submitted for the exact same URI
  # (nlp-kb/location-registry.md) at the same instant. With the flag, the
  # same two files produced exactly one deleteAll and strictly sequential
  # per-URI ingestion (each job's completion log line precedes the next
  # job's submission line).
  vitest_mode=$([[ "$WATCH_MODE" == "true" ]] && echo "watch" || echo "run")
  vitest_args=(--config=vitest.integration.config.ts --reporter=verbose --maxWorkers=1 "${RERUN_TARGET_FILES[@]}")

  npx vitest "$vitest_mode" "${vitest_args[@]}" || EXIT_CODE=1

elif [[ -n "$RUN_FILE" ]] || [[ -n "$RUN_TEST" ]] || [[ ${#TEST_ARGS[@]} -gt 0 ]]; then
  # Direct file/test execution — reuses the build/setup already done above.
  # Bare positional args (no --batch/--file/--test) land here too: each word is
  # passed straight to vitest as a filename filter (substring match against the
  # tests/integration/**/*.test.ts glob), e.g. `run-integration-tests.sh auth-rejection`
  # runs only auth-rejection.test.ts. This is how CI's matrix.tests values
  # are meant to scope each job — without this branch they were silently falling
  # through to "run all batches" instead.
  vitest_mode=$([ "$WATCH_MODE" = "true" ] && echo "watch" || echo "run")
  vitest_args=(--config=vitest.integration.config.ts --reporter=verbose)
  [[ -n "$RUN_FILE" ]] && { log_info "Running test file: $RUN_FILE"; vitest_args+=("$RUN_FILE"); }
  [[ -n "$RUN_TEST" ]] && { log_info "Running tests matching: $RUN_TEST"; vitest_args+=(-t "$RUN_TEST"); }
  [[ -z "$RUN_FILE" ]] && [[ -z "$RUN_TEST" ]] && [[ ${#TEST_ARGS[@]} -gt 0 ]] && log_info "Running tests matching: ${TEST_ARGS[*]}"
  vitest_args+=("${TEST_ARGS[@]}")

  npx vitest "$vitest_mode" "${vitest_args[@]}" || EXIT_CODE=1

elif [[ -n "$RUN_BATCH" ]]; then
  # Single batch mode — capture exit code without tripping set -e.
  run_one_batch "$RUN_BATCH" && EXIT_CODE=0 || EXIT_CODE=$?

else
  # All batches mode
  if [[ ${#SKIP_BATCHES[@]} -gt 0 ]]; then
    log_info "Skipping batches: ${SKIP_BATCHES[*]}"
  fi

  if [[ "$PARALLEL_MODE" == "true" ]]; then
    log_warn "Parallel mode shares one MCP server — watch for resource pressure."
    # kb mutates shared KB (deleteAll), so it must NOT race other batches.
    run_kb_first=(kb)
    parallel_batches=(infra)
    sequential_batches=(intent intent-edge spec spec-edge authentication audit spent-nonce multi-replica)

    # Guard: these three groups must classify every batch in BATCH_ORDER, or a
    # batch added later would be silently dropped from --parallel runs.
    parallel_classified=$(printf '%s\n' "${run_kb_first[@]}" "${parallel_batches[@]}" "${sequential_batches[@]}" | sort)
    parallel_expected=$(printf '%s\n' "${BATCH_ORDER[@]}" | sort)
    if [[ "$parallel_classified" != "$parallel_expected" ]]; then
      log_error "Parallel-mode batch classification is out of sync with BATCH_ORDER."
      log_error "Update run_kb_first/parallel_batches/sequential_batches to cover every batch."
      log_error "Missing from parallel groups: $(comm -23 <(echo "$parallel_expected") <(echo "$parallel_classified") | tr '\n' ' ')"
      log_error "Unknown in parallel groups: $(comm -13 <(echo "$parallel_expected") <(echo "$parallel_classified") | tr '\n' ' ')"
      exit 1
    fi

    # kb first, on its own
    for batch in "${run_kb_first[@]}"; do
      is_skipped "$batch" && { log_info "⊘ Skipping batch: $batch"; continue; }
      run_one_batch "$batch" || EXIT_CODE=1
    done

    # independent batches concurrently (max 2 at a time)
    log_info "Phase 1: Running independent batches in parallel (max 2 concurrent)..."
    bg_pids=()
    for batch in "${parallel_batches[@]}"; do
      is_skipped "$batch" && continue
      while [[ ${#bg_pids[@]} -ge 2 ]]; do
        wait -n 2>/dev/null || true
        bg_pids=($(jobs -p))
      done
      (run_one_batch "$batch") &
      bg_pids+=($!)
    done
    for pid in "${bg_pids[@]}"; do
      wait "$pid" || EXIT_CODE=1
    done

    # AI-heavy / KB-dependent batches sequentially
    log_info "Phase 2: Running AI-heavy and dependent batches sequentially..."
    for batch in "${sequential_batches[@]}"; do
      is_skipped "$batch" && { log_info "⊘ Skipping batch: $batch"; continue; }
      run_one_batch "$batch" || { EXIT_CODE=1; log_warn "Continuing despite failure..."; }
    done
  else
    log_info "Running all test batches sequentially..."
    for batch in "${BATCH_ORDER[@]}"; do
      is_skipped "$batch" && { log_info "⊘ Skipping batch: $batch"; continue; }
      run_one_batch "$batch" || { EXIT_CODE=1; log_warn "Continuing despite failure..."; }
    done
  fi
fi

# ── Step 3b: Capture pod logs into integration-full.log on any test failure ─
#
# CI's "Re-run failed test file on known AI-provider-transient failure" step
# greps this script's own captured output (./tmp/integration-full.log, via
# the `exec > >(tee ...)` redirect near the top of this script) for a
# known-transient signature ("Error during investigation" / "API error:").
# That text is produced by nlp-ms's own AI-provider catch/throw sites
# (vercel-provider.ts, host-provider.ts) and is written to the pod's own
# stdout -- only visible via `kubectl logs`, never in vitest's client-side
# output. The existing kubectl logs calls elsewhere in this script only fire
# on a Helm deployment/readiness failure; a plain test-assertion failure
# (e.g. rerankCandidates() failing open on a transient AI-provider error)
# never had the pod's own log lines make it into integration-full.log at
# all, so the CI rerun grep had nothing to match even after being widened to
# "API error:" (confirmed live 2026-09-16: grepping a real captured
# rerank-flake log for the widened pattern came back NOT MATCHED, because
# the "copilot API error: Forbidden" line only ever appeared via `kubectl
# logs`, never in this script's own output). Capture the pod's log here,
# unconditionally on any test failure, so the grep has something to match
# regardless of which AI-provider call path produced the error.
if [[ $EXIT_CODE -ne 0 ]]; then
  log_error "Tests failed -- capturing nlp-ms pod logs for CI's transient-failure detection"
  kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=500 --prefix=true 2>&1 || true
  # Also keep the whole retained pod log as files for CI to upload as an artifact
  # (the 500-line window above can start after the failing test's requests).
  # Prints one fixed status line only, never pod-log text, so it cannot change
  # what the rerun step greps for in integration-full.log; always returns 0.
  capture_nlp_ms_pod_log
  # And the logs of the knowledge-ingest Job pods still in the cluster (their claims and
  # cutover decisions, GitHub issue #283), the same way: one fixed status line, returns 0.
  capture_kb_ingest_job_logs
fi

# The replaced pods' saved logs are unscreened: remove them whatever the result. On a
# failure the capture above has already copied what it publishes.
if [[ -n "$NLP_MS_REPLACED_POD_LOG_DIR" ]]; then rm -rf "$NLP_MS_REPLACED_POD_LOG_DIR" 2>/dev/null || true; fi

# ── Step 4: Cleanup or report ────────────────────────────────────────────

# Don't tear down the cluster when the user is iterating on a subset or
# explicitly reusing the cluster — only a full clean run cleans up.
KEEP_CLUSTER=false
if [[ "$SKIP_CLUSTER" == "true" || "$CHANGED_MODE" == "true" || -n "$RUN_FILE" || -n "$RUN_TEST" || -n "$RUN_BATCH" || ${#RERUN_TARGET_FILES[@]} -gt 0 ]]; then
  KEEP_CLUSTER=true
fi

if [[ "$SHOW_SUMMARY" == "true" ]] && [[ -f "./tmp/integration-full.log" ]]; then
  show_test_summary "./tmp/integration-full.log"
fi

if [ $EXIT_CODE -eq 0 ] && [[ "$KEEP_CLUSTER" == "true" ]]; then
  log_info "🎉 Tests passed! Cluster kept (iterative mode)."
  # The hints below carry the NLP_MS_TEST_* settings that differ from the defaults (none by default, so the default text is
  # unchanged): a command pasted without them would act on the default cluster, which another run may hold (GitHub #615).
  log_info "Re-run fast:  $(cluster_identity_env_prefix)./run-integration-tests.sh --skip-build --skip-cluster --batch <name>"
elif [ $EXIT_CODE -eq 0 ] && ! cluster_users_claim_delete 'cleanup after a passing run' false; then
  # Another run joined the cluster while the tests ran (--skip-cluster from another terminal, say), or this one cannot
  # record that it is about to delete it: keep the cluster and what goes with it, whatever was given at the start (GitHub #656).
  log_info "🎉 All integration tests passed!"
  log_warn "Cluster kept: ${NLP_MS_TEST_CLUSTER} was not deleted, for the reason above."
  log_warn "Remove it later with '$(cluster_identity_env_prefix)./tests/integration/infrastructure/teardown-cluster.sh'."
elif [ $EXIT_CODE -eq 0 ]; then
  log_info "🎉 All integration tests passed!"
  log_info "Cleaning up test cluster and resources..."

  # A cluster or an image that cannot be removed is reported, as teardown-cluster.sh does (GitHub #681), and is not a failure of this
  # run: the tests passed, so the exit status below stays 0.
  CLEANUP_FAILED=false

  # Only this run's cluster, kubeconfig, rendered Kind config and images: never the default ones, unless this run is the default.
  # A listing that failed does not show that the cluster is gone: that is reported too, and not as a clean cleanup (GitHub #681).
  if ! KIND_CLUSTERS=$(kind get clusters); then
    log_warn "⚠️  Could not list the Kind clusters: ${NLP_MS_TEST_CLUSTER} was not checked and may still exist"
    CLEANUP_FAILED=true
  elif grep -qxF -- "${NLP_MS_TEST_CLUSTER}" <<< "${KIND_CLUSTERS}"; then
    log_info "Deleting Kind cluster..."
    # The second attempt repeats the delete when the first failed, and names the same kubeconfig: without --kubeconfig it would
    # edit the file that the caller's KUBECONFIG (or ~/.kube/config) names (GitHub #672).
    if kind delete cluster --name="${NLP_MS_TEST_CLUSTER}" --kubeconfig="${NLP_MS_TEST_KUBECONFIG}" 2>/dev/null || \
       kind delete cluster --name="${NLP_MS_TEST_CLUSTER}" --kubeconfig="${NLP_MS_TEST_KUBECONFIG}" 2>/dev/null; then
      log_info "✅ Kind cluster deleted"
    else
      log_warn "⚠️  Could not delete Kind cluster ${NLP_MS_TEST_CLUSTER}"
      CLEANUP_FAILED=true
    fi
  fi

  # -L as well as -f: -f follows a link, so it is false for one that leads nowhere, which would then stay (GitHub #681). A directory
  # is left alone, as before: rm cannot remove it and would stop the runner (set -e) after a passing run.
  if [[ -f "${NLP_MS_TEST_KUBECONFIG}" || -L "${NLP_MS_TEST_KUBECONFIG}" ]]; then
    log_info "Removing test kubeconfig..."
    rm "${NLP_MS_TEST_KUBECONFIG}"
    log_info "✅ Test kubeconfig removed"
  fi
  # After the kubeconfig: ./tmp/<name>/ goes too when nothing else is left in it.
  cluster_identity_remove_rendered_config

  log_info "Cleaning up Docker test images..."
  IMAGES_LEFT=false
  for image in "${NLP_MS_TEST_IMAGE}" "${NLP_MS_TEST_AGENTIC_IMAGE}"; do
    docker rmi -f "${image}" 2>/dev/null || { log_warn "⚠️  Failed to remove Docker test image ${image}"; IMAGES_LEFT=true; CLEANUP_FAILED=true; }
  done
  [[ "$IMAGES_LEFT" == "true" ]] || log_info "✅ Docker test images removed"

  if [[ "$CLEANUP_FAILED" == "true" ]]; then
    log_warn "All tests passed, but not everything was removed (see the warnings above)."
    log_warn "Remove what is left with '$(cluster_identity_env_prefix)./tests/integration/infrastructure/teardown-cluster.sh'."
  else
    log_info "🎉 All tests passed and resources cleaned up!"
  fi
else
  log_error "❌ Some batches failed. Resources kept for debugging."
  log_error "Run '$(cluster_identity_env_prefix)./tests/integration/infrastructure/teardown-cluster.sh' to clean up."
  log_error ""
  log_error "Quick re-run of specific batch after fixing:"
  log_error "  $(cluster_identity_env_prefix)./run-integration-tests.sh --batch <name> --skip-cluster"
fi

exit $EXIT_CODE
