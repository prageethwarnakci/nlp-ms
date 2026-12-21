# Integration Tests

Comprehensive integration tests for nlp-ms that validate real system behavior against actual Kubernetes clusters and AI services.

## Philosophy: Real-System Integration Testing

This suite validates real system behavior using:

- **Real Kubernetes clusters** (Kind test clusters)
- **Real AI models** by default (provider/model selectable via `AI_PROVIDER`, e.g. `npm run test:integration:haiku` / `:sonnet` / `:gpt`, etc.). One opt-in exception: a test that must control the exact AI answer can run against a scripted stand-in for the chat model instead — see [Deterministic AI provider stub](#deterministic-ai-provider-stub). Embeddings always use the real provider
- **Real HTTP REST API calls**
- **Real, shared cluster/KB state** — tests isolate via unique identifiers and their own `beforeAll` fixture setup rather than per-test namespaces (see [State Isolation](#state-isolation))

**This is not the only testing layer.** The project also has an extensive unit test suite (`tests/unit/`, run via `npm run test:unit`) covering business logic, validation, and edge cases without a live cluster — see the root `CLAUDE.md` for the mandatory TDD workflow (write unit + integration tests before implementing). Integration tests exist specifically because nlp-ms's value lies in integrating Kubernetes, AI, and databases — testing that integration with mocks alone provides false confidence. The default therefore stays real AI; the opt-in AI provider stub is a deliberate exception for the few tests whose subject is how the service handles a *specific* AI answer, which a live, nondeterministic model cannot be made to give.

## Quick Start

### 1. Start the Test Cluster

There is no separate "setup" script — `npm run test:integration` creates the `nlp-ms-test` Kind cluster automatically on first run (and reuses it on subsequent runs when passed `--skip-cluster`):

```bash
# First run: builds, creates the cluster, runs everything
npm run test:integration

# Verify cluster is ready
KUBECONFIG=./kubeconfig-test.yaml kubectl get nodes
```

### 2. Start Test Server

Optional: the integration run deploys nlp-ms into the cluster itself. To run nlp-ms on the host instead, on port 3456
against the test cluster, with dispatch working:

```bash
npm run build
PORT=3000 node tests/integration/infrastructure/stub-ic-ms-server.js &   # IC-MS stub
node tests/integration/infrastructure/stub-id-ms-server.js &             # ID-MS stub, port 3001
export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"   # required; never written in the repository
export IC_MS_BEARER_TOKEN=local-stub-bearer              # the IC-MS stub refuses a create without one
npm run test:integration:server
```

`IC_MS_BASE_URL` and `ID_MS_BASE_URL` default to those stubs; set them to use other services. `NLP_MS_LOCAL_PORT` moves
the server off 3456. See
[Integration Testing Guide, step 2](../../docs/dev/integration-testing-guide.md) for what each variable does and a
dispatch through the server.

### 3. Run Integration Tests

```bash
# Run all integration tests
npm run test:integration

# Run tests in watch mode
npm run test:integration:watch

# Run specific test
npm run test:integration -- --testNamePattern="Version Tool"
```

## Advanced Test Runner Options

The batch test runner (`./tests/integration/infrastructure/run-integration-tests.sh`) supports advanced modes for optimized development workflows:

### Execution Modes

```bash
# Full suite (build → setup → all batches)
./run-integration-tests.sh

# Single batch (build → setup → one batch)
./run-integration-tests.sh --batch intent

# Single test file (build → setup → one file)
./run-integration-tests.sh --file intent-resolution-1.test.ts

# Individual test (build → setup → test matching pattern)
./run-integration-tests.sh --test "Edge Cases"

# Only NEW tests vs git HEAD (uncommitted) — fastest TDD loop on an up cluster
./run-integration-tests.sh --changed --skip-build --skip-cluster

# Only NEW tests added since a ref (e.g. everything this branch adds vs main)
./run-integration-tests.sh --changed main --skip-build --skip-cluster
./run-integration-tests.sh --changed HEAD~1 --skip-build --skip-cluster
```

> **`--changed [<base>]`** runs only the **newly-added** test cases relative to a
> git diff base (default `HEAD` = uncommitted only; pass `main`, `HEAD~1`, a SHA,
> etc. to include tests already committed on the branch). It collects
> `tests/integration/**/*.test.ts` files that differ from `<base>` (plus any
> untracked test files), then narrows to the added test titles: the diff-added
> `test(...)`/`it(...)` titles for changed files, and every title for untracked
> files. Titles are regex-escaped automatically before being passed to vitest
> `-t`. If a file changed but no new test declarations are detected, the whole
> changed file is run. Exits cleanly with "nothing to run" when nothing differs
> from `<base>`.

> **Note:** `--test` is passed to vitest's `-t`, which treats the pattern as a
> **regex**, not a literal string. Escape regex metacharacters or they will
> silently match nothing (the run "passes" with 0 tests executed). For example
> a describe block named `Dispatch (M3)` must be matched as `--test "Dispatch \(M3\)"`
> or with a safe substring like `--test "M3"`.

### Optimization Flags

```bash
# Skip setup (reuse existing cluster)
./run-integration-tests.sh --skip-cluster --batch intent

# Skip build (no TypeScript compile)
./run-integration-tests.sh --skip-build --skip-cluster --batch intent

# Skip specific batches (supports glob patterns)
./run-integration-tests.sh --skip-batch intent-edge
./run-integration-tests.sh --skip-batch 'intent-*'

# Parallel execution (kb runs first; infra runs in parallel with the rest;
# intent/intent-edge/spec/spec-edge/authentication run sequentially after)
./run-integration-tests.sh --parallel
```

### Development Workflows

```bash
# Watch mode: re-run tests on file changes (TDD)
./run-integration-tests.sh --watch --test "surgical"

# Re-run only failed tests from previous run
./run-integration-tests.sh --rerun-failed

# KB persistence: skip KB re-ingest for faster iteration
./run-integration-tests.sh --skip-cluster --persist-kb --batch intent
```

### Validation & Planning

```bash
# Validate environment variables (fail-fast)
./run-integration-tests.sh --validate-env

# Check cluster health
./run-integration-tests.sh --check-cluster

# Dry-run: show what would run without executing
./run-integration-tests.sh --dry-run --parallel

# Show quick test summary after run
./run-integration-tests.sh --summary
```

### Speed Tiers

| Scenario | Command | Time |
|----------|---------|------|
| Full validation | `./run-integration-tests.sh --parallel` | ~45 min |
| Single batch | `./run-integration-tests.sh --batch intent` | ~8 min |
| Rerun failed | `./run-integration-tests.sh --rerun-failed` | ~1 min |
| Ultra-fast | `--skip-build --skip-cluster --rerun-failed` | ~30 sec |

### Combined Examples

```bash
# Quick iteration: skip build, reuse cluster, skip the slowest batch
./run-integration-tests.sh --skip-build --skip-cluster --skip-batch intent-edge --summary

# TDD workflow: watch mode with no setup
./run-integration-tests.sh --watch --skip-cluster --test "Edge Cases"

# Parallel validation with KB persistence
./run-integration-tests.sh --parallel --persist-kb

# List available batches
./run-integration-tests.sh --list-batches
```

### Batch Structure

Tests are organized into 8 batches (`--list-batches` shows the live definitions; source of truth is `BATCH_ORDER` and the matching `BATCH_*` variables in `run-integration-tests.sh`):

- **infra** — resource-check, resource-check-bash, local-server-dispatch, infrastructure, openapi, version, plugin, dispatch-rest-envelope, dispatch-class-trust, dispatch-target-id-path, malformed-request-target, request-url-userinfo-logs — platform infrastructure (cluster, OpenAPI, version, plugin, HTTP envelope); no AI/KB required
- **kb** — manage-knowledge, manage-knowledge-failed-ingest-job, knowledge-rest-api, kb-deduplication, kb-reingest, kb-reingest-fixture-ensure, kb-gitknowledgesource-sync — KB ingestion, deduplication, reingest, sync
- **intent** — intent-resolution-1 through intent-resolution-10, intent-resolution-location-type, intent-resolution-location-gate-messages, intent-resolution-gating-warning-messages, intent-resolution-reasoning-summary (14 files) — intent resolution core flows (AI + KB)
- **intent-edge** — intent-edge-cases-1, intent-edge-cases-2, domain-ambiguity-override-gate — validation, security, edge-case constraints, domain-ambiguity override gate
- **spec** — spec-authoring-end-to-end.test.ts, filtered to its `Positive workflow` test-name-pattern — spec authoring positive workflow
- **spec-edge** — the same file, filtered to its `Negative cases` test-name-pattern — spec authoring edge cases (template-not-found, dispatch token validation); split via `--test-name-pattern` since (unlike intent/intent-edge) this file doesn't have separate core/edge test files
- **authentication** — auth-rejection, mcp-client-auth, copilot-provider — bearer token authentication rejection + outbound MCP client auth
- **audit** — audit-trail-e2e — audit trail resolve/dispatch persistence, query API, cache (PRD #40)

Six more batches, `intent-a` to `intent-f`, exist for CI only: they split the 14 files of `intent` into six shards (one worker each) that CI runs as separate jobs on separate clusters (see [CI/CD Integration](#cicd-integration)). They are deliberately **not** in `BATCH_ORDER`, so a full local run does not run any file twice and `--list-batches` does not show them; run one with `./run-integration-tests.sh --batch intent-c`. `docs/integration-test-coverage.md` has the file lists and the check that keeps the shards an exact partition of `intent`.

One more batch, `ai-stub`, is also deliberately **not** in `BATCH_ORDER` (a full local run uses your live AI provider, where its scripted answers would not exist): it holds the tests that run against the [deterministic AI provider stub](#deterministic-ai-provider-stub), needs `AI_STUB=true`, and has its own npm script and CI job. Run it with `npm run test:integration:batch:ai-stub`.

Per-batch test counts are not tracked in this doc — the previous counts here were measured 2026-07-12 against a batch composition that has since changed (`spec`/`spec-edge`/`authentication` no longer include the files those counts were measured against), so they were removed rather than left misleading. Run the batch itself, or `--list-batches`, for current numbers.

### 4. Cleanup

```bash
# Destroy test cluster when done
npm run test:integration:teardown
```

## Test Environment Configuration

### Automatic Environment Setup

`tests/integration/setup.ts` configures the environment for isolation before any test runs:

```typescript
// tests/integration/setup.ts
process.env.KUBECONFIG = testKubeconfig;             // NLP_MS_TEST_KUBECONFIG, else ./kubeconfig-test.yaml — test cluster only
process.env.QDRANT_URL = 'http://localhost:6335';    // Test Qdrant instance (6335, not the dev-cluster default 6333)
process.env.DEBUG_NLP_MS = 'true';                   // Detailed logging
```

The AI provider/model is **not** hardcoded here — it's whatever `AI_PROVIDER`/`AI_MODEL` are set to when you invoke the runner (see the `test:integration:sonnet` / `:haiku` / `:gpt` / etc. npm script variants above, or set them yourself before calling `run-integration-tests.sh` directly). The one exception is a run with `AI_STUB=true`, where the runner sets the provider settings itself — see [Deterministic AI provider stub](#deterministic-ai-provider-stub).

### Test Cluster Details

- **Cluster Name**: `nlp-ms-test` (Kind cluster)
- **Kubeconfig**: `./kubeconfig-test.yaml`
- **Context**: `kind-nlp-ms-test`
- **Operators**: CloudNativePG, Kyverno (optional)
- **Port Forwarding**: 3456 → REST API server

These are the defaults. A run can use a cluster of its own, with another name, kubeconfig and host ports, beside another Kind cluster or another run: set `NLP_MS_TEST_CLUSTER` and the two `NLP_MS_TEST_*_PORT` settings, and see what a command would use with `./tests/integration/infrastructure/run-integration-tests.sh --print-cluster-identity`. The settings, the rules the library enforces, a side-by-side recipe and what was and was not run are in [Cluster Identity: Running a Second Cluster](../../docs/dev/integration-testing-guide.md#cluster-identity-running-a-second-cluster) in the Integration Testing Guide.

### Optional: Skip Operators for Faster Setup

For faster test setup (especially useful on slow networks like airport WiFi), you can skip installing operators that aren't needed for your tests:

```bash
# Skip CloudNativePG operator (saves ~256Mi)
SKIP_CNPG=true ./tests/integration/infrastructure/run-integration-tests.sh --batch intent

# Skip Kyverno Policy Engine (saves ~512Mi)
SKIP_KYVERNO=true ./tests/integration/infrastructure/run-integration-tests.sh --batch intent

# Skip Prometheus/MCP server too (saves ~1Gi) — not needed for intent/KB tests
SKIP_PROMETHEUS=true SKIP_CNPG=true SKIP_KYVERNO=true \
  ./tests/integration/infrastructure/run-integration-tests.sh --batch intent
```

**Note**: Only skip operators/services if your tests don't require them. For example:
- `intent`/`intent-edge`/`kb`/`spec`/`spec-edge`/`authentication` batches: Can skip all three (`SKIP_CNPG`, `SKIP_KYVERNO`, `SKIP_PROMETHEUS`) — none of these need PostgreSQL, policy validation, or Prometheus
- `infra` batch: needs Kyverno (`version.test.ts` reports on its presence as part of system status) — don't set `SKIP_KYVERNO=true` for this batch

### Deterministic AI provider stub

**What it is.** An OpenAI-compatible chat-completions server ([`stub-ai-provider-server.js`](infrastructure/stub-ai-provider-server.js), Node built-ins only) that the runner can deploy into the `stub-services` namespace, next to the IC-MS and ID-MS stubs. The service reaches it through the existing `custom` AI provider (`AI_PROVIDER=custom` plus `AI_PROVIDER_BASE_URL`), so the real provider code, the real AI SDK, `parseAIResponse`, `validateAIResolvedResult` and the merge with the deterministic result all run unchanged. A test registers, through the stub's admin API, the exact answer the "model" returns for an intent. Nothing under `src/` and no Helm chart changed to make this possible.

**Use it when** the test's subject is how the service handles a *specific* AI answer: a valid JSON that agrees with the deterministic reading, an answer that is not JSON, a provider error. A live model cannot be made to give those on demand.

**Do not use it** for ordinary behaviour tests. Real AI stays the default, and a test that is about the model reasoning over the knowledge base belongs in a normal batch. The stub is not a general fake model either: it answers with one final assistant message, so there is no streaming, no scripted `tool_calls` and no Anthropic or Responses API. Embeddings, and with them knowledge-base ingest, are **not** replaced: they still use the real provider.

#### Run it

```bash
npm run test:integration:batch:ai-stub
```

The npm script is `AI_STUB=true ./tests/integration/infrastructure/run-integration-tests.sh --batch ai-stub` (`package.json`, entry `test:integration:batch:ai-stub`). Run it with an embeddings key set (`OPENAI_API_KEY`, or with it empty both `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL`; see `select_test_embeddings_credentials` in the runner): the stub replaces the chat model only, embeddings are independent of the chat provider, and the knowledge base the tests ingest needs them.

`AI_STUB=true` does three things in `run-integration-tests.sh`:

1. **Forces the provider settings** for the run, over whatever you exported. The override runs after argument parsing and before the `--validate-env` branch and the mandatory environment gate (the `AI_STUB` override block, about line 890):

   ```bash
   if [[ "${AI_STUB:-}" == "true" ]]; then
     export AI_PROVIDER=custom
     export AI_MODEL=ai-stub
     export AI_PROVIDER_KEY=ai-stub
     export AI_PROVIDER_BASE_URL=http://stub-ai-provider.stub-services.svc.cluster.local:3002/v1
     log_info "AI_STUB=true: the deterministic AI provider stub replaces the chat model (provider custom, model ai-stub); an embeddings key is still required (OPENAI_API_KEY, or EMBEDDINGS_API_KEY with EMBEDDINGS_BASE_URL)"
   fi
   ```

   The key is a non-empty dummy: an empty key would make the service build a no-op provider, and a non-empty one is what lets the environment check pass without a live provider key. The embeddings key is still checked.
2. **Deploys the stub** right after the ID-MS stub (about line 1157): the ConfigMap `stub-ai-provider-code` from the server file, `kubectl apply` of [`infrastructure/helm/stub-ai-provider.yaml`](infrastructure/helm/stub-ai-provider.yaml) (a Deployment and a ClusterIP Service named `stub-ai-provider`, port 3002, image `node:20-alpine`, `/health` probes), then a wait of up to 120 s for the Deployment to become available.
3. **Reserves the stub's resources** in `check_resource_headroom` (about line 222): 100m CPU and 128Mi, its requests.

Without `AI_STUB=true` none of this happens and every other run behaves as before.

The batch itself is one line of the runner (`BATCH_AI_STUB`, about line 135; the fields are files, forks, timeout in ms and description):

```text
BATCH_AI_STUB='tests/integration/tools/ai-stub-resolve-intent.test.ts%1%300000%AI provider stub (deterministic AI answers; needs AI_STUB=true, CI job ai-stub)'
```

It is deliberately **not** in `BATCH_ORDER`: a full local run, and `--list-batches`, use and show only the eight batches of [Batch Structure](#batch-structure), and a full local run uses your live provider, where the example test's scripted answers would not exist. In CI it is the matrix job `ai-stub` (check name `integration-test (ai-stub)`, `tests: --batch ai-stub`), which sets `AI_STUB` in both the run step and the failed-file re-run step; see [CI/CD Integration](#cicd-integration) and `docs/integration-test-coverage.md`.

#### Script a test's AI answer

The helper [`helpers/ai-stub.ts`](helpers/ai-stub.ts) wraps the admin API. A script is `{ id, match, json | text | status (+ body), delayMs? }`:

| Function | What it does |
|---|---|
| `scriptAi(integrationTest, spec)` | Registers the script `spec.id`, or replaces it |
| `clearAiScript(integrationTest, id)` | Removes the script and its recorded calls; removing an id that is not registered succeeds, so a cleanup that runs twice cannot hide a test's own failure |
| `getAiCalls(integrationTest, id)` | The requests the stub answered with that script, oldest first, each `{ lastUserMessage, model, tools }`. Read them **before** clearing: clearing drops them. The id `unmatched` reads the requests no script answered |
| `withAiScript(integrationTest, spec, fn)` | Registers, runs `fn`, and always clears, whether `fn` passed, threw or the registration failed. If `fn` threw, that error is the one reported and a failed clear is only logged; if `fn` passed and the clear failed, the clear error is thrown, because a leftover script could answer a later request |

The negative case of [`tools/ai-stub-resolve-intent.test.ts`](tools/ai-stub-resolve-intent.test.ts), abridged (comments and the `describe.concurrent` wrapper left out). The scripted `text` is not JSON, so the service cannot use it and returns the deterministic result with an `AI_PATH_FAILED` warning:

```typescript
const NEGATIVE_INTENT = 'create load balancer in Sydney DC';
const NEGATIVE_SCRIPT_ID = 'ai-stub-resolve-intent-negative';

function resolve(intent: string) {
  return integrationTest.httpClient.post(NLP_URL, { intent, submit: true });
}

test('a scripted AI answer that is not JSON falls back to the deterministic result with an AI_PATH_FAILED warning', async () => {
  const { response, calls } = await withAiScript(
    integrationTest,
    { id: NEGATIVE_SCRIPT_ID, match: NEGATIVE_INTENT, text: 'I cannot answer that.' },
    async () => ({
      response: await resolve(NEGATIVE_INTENT),
      calls: await getAiCalls(integrationTest, NEGATIVE_SCRIPT_ID),
    })
  );

  expect(response).toMatchObject({
    success: true,
    data: {
      result: {
        resolved: true,
        specification: { specId: 'ispec-lb-001' },
        constraints: { serviceType: 'load-balancing' },
        warnings: expect.arrayContaining([expect.objectContaining({ reason: 'AI_PATH_FAILED' })]),
      },
    },
  });
  expect({ calls }).toMatchObject({
    calls: expect.arrayContaining([
      expect.objectContaining({ lastUserMessage: expect.stringContaining(NEGATIVE_INTENT) }),
    ]),
  });
}, 300000);
```

The file's positive case shows the other pattern: the knowledge-base values live in a private submodule, so nothing about the catalogue is hard-coded. The test resolves the intent once under a `status: 400` script (the AI path fails and the service returns the deterministic result), then scripts an AI answer *derived from that result*, so the two paths agree.

**How the helper reaches the stub.** Tests run on the host and the stub's Service is ClusterIP-only, so every helper call runs inside the stub pod: `kubectl exec -n stub-services deploy/stub-ai-provider -- node -e "<base64 program>"`. The program calls the stub on `127.0.0.1:3002` with `node:http` and prints its acknowledgement. The program is base64-encoded so scripted JSON never meets shell quoting (the same transport `manage-knowledge.test.ts` uses for its Qdrant payload scroll), and the control API is not reachable through the ingress. The whole encoded program is one command-line argument and must stay under 100,000 base64 characters; a longer scripted answer makes the helper throw, so shorten it.

**Admin calls must not block, and must be cheap.** The cases of the file run concurrently and every scripted request makes three admin calls (about 150 in all). The helper therefore runs `kubectl` through `IntegrationTest#kubectlNonBlocking()`, never through `kubectl()`, which runs `execSync`: while each call did, every case waited for every other case's calls and spent its own 300 s on them, and on a slow CI runner three cases timed out although each request was answered in seconds. The in-pod program uses `node:http` rather than `fetch`, whose first use costs most of a call's CPU in a pod limited to half a core, and at most 4 calls run at once, because each is a node process of its own in a 512 MiB pod. `tests/unit/ci/ai-stub-helper-transport.test.ts` pins all three.

**The helper throws on failure.** `IntegrationTest#kubectlNonBlocking()` returns whatever stdout it had (usually an empty string) on any error, so without a check a failed registration would let a test pass against the wrong answer. Every helper function therefore throws, naming the script id and the action, when `kubectl exec` prints nothing, prints something that is not JSON, or the stub's acknowledgement is not `{"ok":true,...}`. The in-pod call is bounded to 10 s: a stalled stub fails the test with `admin call timed out after 10000 ms` instead of hanging it. `kubectl exec` itself is **not** bounded by the helper (`kubectlNonBlocking()` has no timeout), so a hung Kubernetes API server can still stall a test until the vitest timeout.

#### Script kinds

Set exactly one of `json`, `text` or `status`; `body` is only valid together with `status`. Anything else is rejected with HTTP 400 and `{"ok":false,"error":"..."}` and nothing is stored.

| Kind | Value | What the service receives |
|---|---|---|
| `json` | an object | A well-formed completion whose single assistant message (`finish_reason: "stop"`, so the tool loop ends at the first step) holds the object serialised as JSON |
| `text` | a string | The same completion, with the string as the message. Use it for an answer that is not JSON |
| `status` | an integer from 400 to 599, optional `body` | An HTTP error instead of a completion. Without `body` the stub sends an OpenAI-style error body (`stub-ai-provider: scripted provider error <status>`); with `body`, that body as given |
| `delayMs` | optional, 0 to 30000, with any kind | The stub waits that many milliseconds before answering |

A `json` answer that disagrees with the deterministic reading is what trips the service's `*_DIVERGENCE` gating warnings; that is the intended lever for tests that need it. The positive example uses agreeing values.

#### How a request is matched

- A script answers a request when its `match` is a **substring of the last user message** (text parts are joined if the content is an array). The **longest** matching `match` wins, so a specific script overrides a broad one.
- The service wraps the intent in a template (`Resolve this natural language intent …`), and the raw intent appears only in that last user message, not in the system message. Match on the intent text, not on the whole message.
- **Give each test its own distinct intent** (and its own script id). Scripts are chosen by the intent, not by call order, so tests with different intents can run at the same time against one stub, which is what keeps `describe.concurrent` safe. A script whose `match` text also occurs inside another test's intent can answer that test's request (unless a longer script matches it), so keep the intents distinct and not substrings of one another.
- No `Authorization` header is needed, a query string is ignored, and both `/v1/chat/completions` and `/chat/completions` are served (the SDK joins the base URL, which ends in `/v1`, with `/chat/completions`).
- A knowledge-base rerank prompt embeds the query text, so a script that matches only query text could also answer a rerank call and inflate `getAiCalls`. Resolve does not trigger one; match on the full intent.

**An unscripted request answers 400.** When no script matches, the stub answers HTTP 400 with an OpenAI-style error body, never invents an answer, and records the request under the id `unmatched` (a script cannot be registered under that id). A forgotten or mistyped script therefore fails loudly, as an AI-path failure, instead of passing against a default answer or reaching a live provider. A 400 is also not retried by the service.

**Prefer `status: 400` in negative cases.** The service retries 5xx and 429: the SDK retries twice and the service's own retry wrapper makes three attempts, so a `status: 503` or `429` script receives up to 9 calls and slows the test down. A 400 is never retried. Whatever you script, assert call counts with `>= 1`, not an exact number.

**Assert reason codes, not message text.** Assert warning and error `reason` codes (for example `AI_PATH_FAILED`) and values. Do not assert on AI-written or provider-written message text.

#### Limits

The control API is unauthenticated and every pod in the test cluster can reach it, so the stub bounds what one request can make it hold. The body, script, delay, timeout and connection limits are options of `createServer()` (the table gives the defaults); the recorded-field limits are constants. The stub keeps answering other requests after rejecting one.

| What | Limit | Over the limit |
|---|---|---|
| Request body, control API (`/__admin`) | 256 KiB | HTTP 413 |
| Request body, completion route | 1 MiB | HTTP 413 |
| Registered scripts | 100 (replacing an existing id always works) | HTTP 429 for a new id |
| `delayMs` | 30000 | HTTP 400, rejected as malformed |
| Script id | 1 to 120 characters from `A-Z a-z 0-9 . _ -`, and not `.`, `..` or `unmatched` | HTTP 400 |
| Connections served at once | 64 | further connections are refused |
| Request headers | 10 s to arrive | request closed |
| A whole request | 30 s to finish arriving | request closed |
| Calls kept per script | 50, the newest (oldest first) | older calls dropped |
| Recorded `lastUserMessage` | 8192 characters | truncated (matching uses the whole message) |
| Recorded `model` | 200 characters | truncated |
| Recorded tool names | 50 names of at most 200 characters | truncated |

#### Try the stub without a cluster

The stub is plain Node and keeps its state in memory, so you can try it on your machine. These commands were run against a stub on a scratch port (3915) bound to loopback, and the output is pasted as printed, except that the `Date`, `Connection` and `Keep-Alive` response headers are left out. The completion's `id` and `created` change on every request. Run directly, `node tests/integration/infrastructure/stub-ai-provider-server.js` listens on `AI_STUB_PORT` (default 3002) on all interfaces, as in the pod; the command below binds loopback only.

Start it (and kill the background job when you are done):

```bash
node -e "require('./tests/integration/infrastructure/stub-ai-provider-server.js').createServer().listen(3915,'127.0.0.1')" &
```

Health:

```bash
curl -s -i http://127.0.0.1:3915/health
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 11

{"ok":true}
```

Register a `json` script, then send a completion that matches it:

```bash
curl -s -i -X PUT http://127.0.0.1:3915/__admin/scripts/demo-1 -H 'Content-Type: application/json' -d '{"match":"create surgical slice in Sydney","json":{"resolved":true,"operation":{"operation":"create"}}}'
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 25

{"ok":true,"id":"demo-1"}
```

```bash
curl -s -i -X POST http://127.0.0.1:3915/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"ai-stub","messages":[{"role":"system","content":"You resolve intents."},{"role":"user","content":"Resolve this natural language intent:\n\n\"create surgical slice in Sydney\"\n\nSubmit: true"}],"tools":[{"type":"function","function":{"name":"search_kb","parameters":{}}}]}'
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 340

{"id":"chatcmpl-dc2efc55-5dfc-4282-a27e-d726c2bf9fc0","object":"chat.completion","created":1796093518,"model":"ai-stub","choices":[{"index":0,"message":{"role":"assistant","content":"{\"resolved\":true,\"operation\":{\"operation\":\"create\"}}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":13,"total_tokens":14}}
```

Read back what the stub recorded for the script:

```bash
curl -s -i 'http://127.0.0.1:3915/__admin/calls?scriptId=demo-1'
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 176

{"ok":true,"calls":[{"lastUserMessage":"Resolve this natural language intent:\n\n\"create surgical slice in Sydney\"\n\nSubmit: true","model":"ai-stub","tools":["search_kb"]}]}
```

A completion no script matches answers 400 and is recorded as `unmatched`:

```bash
curl -s -i -X POST http://127.0.0.1:3915/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"ai-stub","messages":[{"role":"user","content":"an intent nobody scripted"}]}'
```

```text
HTTP/1.1 400 Bad Request
content-type: application/json
content-length: 103

{"error":{"message":"stub-ai-provider: no script matches this request","type":"invalid_request_error"}}
```

```bash
curl -s -i 'http://127.0.0.1:3915/__admin/calls?scriptId=unmatched'
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 98

{"ok":true,"calls":[{"lastUserMessage":"an intent nobody scripted","model":"ai-stub","tools":[]}]}
```

A `status: 400` script stands in for a provider error:

```bash
curl -s -i -X PUT http://127.0.0.1:3915/__admin/scripts/demo-400 -H 'Content-Type: application/json' -d '{"match":"create load balancer in Sydney DC","status":400}'
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 27

{"ok":true,"id":"demo-400"}
```

```bash
curl -s -i -X POST http://127.0.0.1:3915/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"ai-stub","messages":[{"role":"user","content":"create load balancer in Sydney DC"}]}'
```

```text
HTTP/1.1 400 Bad Request
content-type: application/json
content-length: 98

{"error":{"message":"stub-ai-provider: scripted provider error 400","type":"stub_scripted_error"}}
```

A malformed script (here two kinds of answer) is rejected and nothing is stored:

```bash
curl -s -i -X PUT http://127.0.0.1:3915/__admin/scripts/demo-bad -H 'Content-Type: application/json' -d '{"match":"x","json":{"a":1},"text":"b"}'
```

```text
HTTP/1.1 400 Bad Request
content-type: application/json
content-length: 79

{"ok":false,"error":"set only one of json, text or status (got json and text)"}
```

Remove the script. Removing it again is acknowledged too:

```bash
curl -s -i -X DELETE http://127.0.0.1:3915/__admin/scripts/demo-1
```

```text
HTTP/1.1 200 OK
content-type: application/json
content-length: 25

{"ok":true,"id":"demo-1"}
```

#### What it does not do

- **It replaces the chat model only.** Embeddings and knowledge-base ingest still use the real provider, so the `ai-stub` job still needs `OPENAI_API_KEY`.
- **A timed-out admin call may still be applied late.** The request was already sent when the helper gave up, so a test that saw a timeout has failed and must not rely on what the stub holds afterwards. `withAiScript` still tries to clear after a failed registration, which on a stalled stub costs a second timeout (about 20 s in all) and is best effort: a late registration can land after that clear.
- **The control interface is unauthenticated and reachable from any pod in the test cluster, by design.** It is a ClusterIP service deployed only by the opt-in `AI_STUB` run, in a throwaway cluster. The limits above protect it against a stray or mistaken client; they do not protect it against an in-cluster client that deliberately holds all 64 connection slots (the readiness and liveness probes would then be refused too). That risk is accepted; see the OpenSpec change `add-ai-provider-stub-for-integration-tests`, `design.md`, D11 ("Threat model").
- **The example test has not run outside CI.** It could not run where this change was written (no usable test cluster, no `OPENAI_API_KEY`, and the private knowledge-base submodule `examples/knowledgebase/im` is absent), so its first real run is the CI job `integration-test (ai-stub)`. The `AI_STUB=true` runner path and the service talking to the stub inside the cluster are unproven until that job has run. What is covered locally is the stub itself, by unit tests under `tests/unit/ci/`: its contract (`stub-ai-provider-server.test.ts`), the stub against the real AI SDK with nothing mocked (`stub-ai-provider-sdk-compat.test.ts`), and the runner and CI wiring (`ai-stub-runner-wiring.test.ts`).
- **A failing `ai-stub` job can look like a known transient failure.** The failed-file re-run step in `ci.yml` greps the job log for `Error during investigation`, `API error:` or `sampling error` and, on a hit, re-runs once. The negative case deliberately makes `Error during investigation` appear in the nlp-ms pod log, which the runner dumps on any failure, so a genuine failure of this job is re-run once before it is reported. Harmless, but misleading when you read the log.

## Writing Integration Tests

### Test Development Best Practice

**CRITICAL**: Always inspect actual API responses before writing assertions.

```bash
# 1. Start test server (needs DISPATCH_TOKEN_SECRET; see "2. Start Test Server")
npm run test:integration:server

# 2. Inspect actual API response
curl http://localhost:3456/api/v1/version

# 3. Write assertions based on ACTUAL structure, not assumptions
expect(response.data.result.system.kubernetes.connected).toBe(true);
```

### Base Test Pattern

`IntegrationTest` has no per-test namespace lifecycle (no `setup()`/`cleanup()`
methods exist on it) — it's constructed once per file and its `httpClient` is
used directly. Tests that need a clean state ingest/wipe their own fixtures in
`beforeAll` instead (see any file under `tests/integration/tools/` for real
examples, e.g. `dispatch-rest-envelope.test.ts`):

```typescript
import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

describe('Your Tool Integration', () => {
  const integrationTest = new IntegrationTest();

  test('should validate actual behavior', async () => {
    // Each tool has its own dedicated route — there is no generic catch-all.
    // Check src/interfaces/routes/index.ts for the tool's actual path/method.
    const response = await integrationTest.httpClient.post('/api/v1/your-tool-route', {
      param1: 'value1'
    });

    // Focus on behavioral validation, not just structural
    expect(response.success).toBe(true);
    expect(response.data.result).toBeDefined();

    // Test logical consistency
    if (response.data.result.connected) {
      expect(response.data.result.clusterInfo).toBeDefined();
    }
  }, 300000); // most tools need a long timeout — real AI/cluster calls, not mocks
});
```

### Behavioral vs Structural Testing

**✅ Behavioral Testing (Preferred)**
```typescript
// Test actual behavior and logical consistency
expect(system.version.version).toMatch(/^\d+\.\d+\.\d+$/);  // Valid semver
expect(system.kubernetes.connected).toBe(true);            // Should be connected
expect(result.summary.kubernetesAccess).toBe('connected'); // Consistency
```

**❌ Structural Testing (Only when necessary)**
```typescript
// Only for dynamic/AI-generated content where behavior can't be predicted
expect(response.meta.requestId).toBeDefined();  // Structure only
expect(system.ai.response).toContain('kubernetes'); // AI content varies
```

### State Isolation

There's no per-test Kubernetes namespace isolation today (unlike the pod/scenario-testing
methods below, which exist on the class but currently have no callers in the
suite). Isolation instead comes from each test file:
- Using unique, run-scoped identifiers (e.g. `Date.now()`-suffixed URIs/keys)
  so parallel/repeated runs don't collide
- Wiping and re-ingesting its own KB fixtures in `beforeAll` when it needs
  clean knowledge-base state (see `spec-authoring-end-to-end.test.ts` or
  `intent-resolution-1.test.ts` for real examples) — batches sharing a cluster
  can otherwise leave KB state from a previous batch's fixtures behind

## Available Test Utilities

### IntegrationTest Base Class

```typescript
class IntegrationTest {
  // HTTP client (configured for test server) — what almost every test uses
  httpClient: HttpRestApiClient

  // Kubernetes pod utilities — present on the class, currently unused by any
  // test in the suite (no scenario/journey tests exist in this fork)
  async createPod(name: string, spec: V1PodSpec): Promise<V1Pod>
  async waitForPodCondition(name: string, condition: string): Promise<V1Pod>
  async waitForDeploymentReady(deploymentName: string, timeoutMs?: number): Promise<void>
  async createPodWithMissingConfigMap(name: string): Promise<V1Pod>
  async getPods(): Promise<V1Pod[]>
  async kubectl(command: string): Promise<string>
}
```

### HTTP Client

```typescript
// Configured for test server (localhost:3456)
await integrationTest.httpClient.get('/api/v1/version');
await integrationTest.httpClient.get('/api/v1/health');  // Non-tool endpoints
```

## Performance & Parallelization

### Parallel Execution

The test runner is **Vitest**, not Jest. Concurrency is configured in `vitest.integration.config.ts`:

```typescript
// vitest.integration.config.ts
maxConcurrency: 10,   // Up to 10 tests concurrently within the same file
maxWorkers: 30,       // Up to 30 parallel test-file workers (vitest 4; was poolOptions.forks.maxForks)
```

This is separate from the runner script's own `--parallel` flag (batch-level phasing — see [Optimization Flags](#optimization-flags) above), which controls how the 7 *batches* are scheduled relative to each other, not per-test/per-file concurrency within a batch.

### Fast Feedback

Actual timing depends heavily on cluster state and AI provider latency — use `--rerun-failed`, `--skip-cluster`, and `--skip-build` together for the fastest iteration loop once a cluster is already up (see [Speed Tiers](#speed-tiers) above).

### Resource Management

- **Cluster persistence**: Reuse cluster across test runs (`--skip-cluster`)
- **KB state**: Tests that need clean knowledge-base state wipe and re-ingest
  their own fixtures in `beforeAll` (see [State Isolation](#state-isolation))
  — there's no automatic per-test cleanup, so tests share a cluster/KB across
  a whole batch run

## Test Categories

Current directory structure (`tests/integration/`), by concern rather than
`scenario`/`journey` naming (those directories don't exist in this fork):

### Tool Tests (`tests/integration/tools/`)
The bulk of the suite — one file per MCP tool or closely-related REST surface
(`version`, `manage-knowledge`, `manage-knowledge-failed-ingest-job`, `intent-resolution-1` through `intent-resolution-10`,
`intent-resolution-location-type`, `intent-resolution-location-gate-messages`,
`intent-resolution-gating-warning-messages`, `intent-edge-cases-1`, `intent-edge-cases-2`, `domain-ambiguity-override-gate`,
`spec-authoring-end-to-end`, `auth-rejection`, `mcp-client-auth`,
`copilot-provider`, `kb-deduplication`, `kb-reingest`, `kb-reingest-fixture-ensure`,
`openapi`, `plugin`, `dispatch-rest-envelope`, `dispatch-class-trust`, `dispatch-target-id-path`, `ai-stub-resolve-intent`):
- Input validation
- Output format verification
- Error handling
- End-to-end tool workflows

### Infrastructure Tests (`tests/integration/infrastructure/`)
`infrastructure.test.ts` — verifies the Kind cluster/Helm deployment itself
(namespaces, secrets, deployments) rather than any single tool's behavior.
Its AI key check asks for the key the run's `AI_PROVIDER` reads (`ai-provider-key`,
or `anthropic-api-key` for an Anthropic provider, or `openai-api-key` for `openai`;
the rules are in `helpers/provider-secret-key.ts`), and fails on an absent or empty one.
`resource-check.test.ts`/`resource-check-bash.test.ts` — resource-pressure
preflight checks.

### Interface Tests (`tests/integration/interfaces/`)
REST-surface tests not tied to one specific MCP tool: `knowledge-rest-api.test.ts`, and `malformed-request-target.test.ts` (a malformed request URL or Host header through the ingress gets the server's 400 and the server stays up, issue #365), and `request-url-userinfo-logs.test.ts` (user info in a request-target sent through the ingress stays out of the server log, issue #368).

### Workflow Tests (`tests/integration/workflows/`)
Multi-step, cross-cutting workflows: `kb-gitknowledgesource-sync.test.ts`,
`audit-trail-e2e.test.ts`.

## Troubleshooting

### Common Issues

**Test cluster not accessible:**
```bash
# Check cluster status
kind get clusters
KUBECONFIG=./kubeconfig-test.yaml kubectl get nodes

# Recreate if needed (test:integration always creates the cluster when one isn't running)
npm run test:integration:teardown
npm run test:integration -- --batch infra
```

**Server not responding:**
```bash
# Check if server is running
curl http://localhost:3456/api/v1/health

# Check server logs for errors (needs DISPATCH_TOKEN_SECRET; see "2. Start Test Server")
npm run test:integration:server
```

**Tests failing due to timing:**
- KB ingestion is an async Kubernetes Job — "submitted" isn't "indexed"; tests
  typically sleep briefly per ingest in `beforeAll` as a completion proxy
- AI calls can be slow (30-150s) and occasionally hit transient upstream
  errors — several tests use a small bounded retry for exactly this
- Use `integrationTest.waitForPodCondition()` if a test does create pods directly

### Debug Mode

```bash
# Enable detailed logging
DEBUG_NLP_MS=true npm run test:integration
```

Debug logs are saved to `tmp/debug-ai/` when enabled.

## CI/CD Integration

Tests run automatically in GitHub Actions via **`.github/workflows/ci.yml`** (there is no separate `integration-tests.yml`). The integration jobs start after the `images` job (it builds and uploads the Docker images) and the `audit-test-coverage` job, not after `build` (lint, type-checks and unit tests), which runs beside them. Most CI jobs don't use the local dev `--batch` names — they invoke the same script with **bare positional test-file-name arguments**, split across a matrix of jobs for parallelism and clearer per-area failure isolation. The exceptions run one batch each: the six `intent-resolution-a` to `intent-resolution-f` shard jobs (`--batch intent-a` to `--batch intent-f`, each on its own cluster), `dispatch-spent-nonce-restart` (`--batch spent-nonce`), `multi-replica-mcp-and-nonce` (`--batch multi-replica`), `per-caller-authentication` (`--batch per-caller`), and the `ai-stub` job, which runs `--batch ai-stub` with `AI_STUB=true` (see [Deterministic AI provider stub](#deterministic-ai-provider-stub)):

```yaml
# .github/workflows/ci.yml (integration-test job, trimmed: the matrix is complete, the rest is cut down)
timeout-minutes: ${{ (matrix.name == 'intent-resolution-a' || matrix.name == 'intent-resolution-b' || matrix.name == 'intent-resolution-c' || matrix.name == 'intent-resolution-d' || matrix.name == 'intent-resolution-e' || matrix.name == 'intent-resolution-f') && 240 || 180 }}
strategy:
  # no max-parallel on purpose (GitHub issue #578): every entry may start at once
  matrix:
    include:
      - name: version
        tests: version
      - name: base-group-1
        tests: manage-knowledge auth-rejection
      - name: base-group-2
        tests: openapi plugin.test plugin-auth plugin-body-limit plugin-job-admission plugin-reply-timeout dispatch-rest-envelope dispatch-class-trust dispatch-target-id-path malformed-request-target request-url-userinfo-logs
      - name: infrastructure
        tests: infrastructure
      - name: knowledge-rest-api
        tests: knowledge-rest-api
      # intent-resolution is six shards, each its own job on its own cluster
      - name: intent-resolution-a
        tests: --batch intent-a
      - name: intent-resolution-b
        tests: --batch intent-b
      - name: intent-resolution-c
        tests: --batch intent-c
      - name: intent-resolution-d
        tests: --batch intent-d
      - name: intent-resolution-e
        tests: --batch intent-e
      - name: intent-resolution-f
        tests: --batch intent-f
      - name: intent-edge-cases
        tests: intent-edge-cases domain-ambiguity-override-gate dispatch-intent-no-bearer-in-response dispatch-verdict-tokens
      - name: kb-deduplication-reingest
        tests: kb-deduplication kb-concurrent-ingest kb-reingest
      - name: kb-gitknowledgesource-sync
        tests: kb-gitknowledgesource-sync
      - name: mcp-client-auth
        tests: mcp-client-auth
      - name: spec
        tests: spec-authoring-end-to-end
      - name: audit-trail-e2e
        tests: audit-trail-e2e
      # these need CNPG: they restart the nlp-ms Deployment, raise it to two replicas, and switch it to named callers
      - name: dispatch-spent-nonce-restart
        tests: --batch spent-nonce
      - name: multi-replica-mcp-and-nonce
        tests: --batch multi-replica
      - name: per-caller-authentication
        tests: --batch per-caller
      # the deterministic AI provider stub; AI_STUB=true is set for this entry only
      - name: ai-stub
        tests: --batch ai-stub
      # Not included: copilot-provider (opt-in only, self-skips without
      # AI_PROVIDER=copilot + a token, which CI doesn't set)

steps:
  - name: Run integration tests (${{ matrix.name }})
    run: devbox run -- ./tests/integration/infrastructure/run-integration-tests.sh ${{ matrix.tests }}
    timeout-minutes: ${{ (matrix.name == 'intent-resolution-a' || matrix.name == 'intent-resolution-b' || matrix.name == 'intent-resolution-c' || matrix.name == 'intent-resolution-d' || matrix.name == 'intent-resolution-e' || matrix.name == 'intent-resolution-f') && 150 || 90 }}
    env:
      SKIP_DOCKER_BUILD: "true"
      SKIP_PROMETHEUS: ${{ matrix.name != 'version' && 'true' || '' }}
      SKIP_KYVERNO: ${{ matrix.name != 'version' && 'true' || '' }}
      SKIP_CNPG: ${{ (matrix.name != 'audit-trail-e2e' && matrix.name != 'intent-resolution-a' && matrix.name != 'intent-resolution-b' && matrix.name != 'intent-resolution-c' && matrix.name != 'intent-resolution-d' && matrix.name != 'intent-resolution-e' && matrix.name != 'intent-resolution-f' && matrix.name != 'intent-edge-cases' && matrix.name != 'dispatch-spent-nonce-restart' && matrix.name != 'multi-replica-mcp-and-nonce' && matrix.name != 'per-caller-authentication') && 'true' || '' }}
      SKIP_JAEGER: "true"
      AI_STUB: ${{ matrix.name == 'ai-stub' && 'true' || '' }}   # also set in the failed-file re-run step
      AI_PROVIDER: ${{ vars.AI_PROVIDER }}
      AI_MODEL: ${{ vars.AI_MODEL }}
      AI_PROVIDER_KEY: ${{ secrets.AI_PROVIDER_KEY }}
      # Required when AI_PROVIDER=deepseek (ai-provider-factory.ts has no
      # hardcoded default base URL for it) — empty/unset is a harmless
      # no-op for providers that don't need it (e.g. copilot).
      AI_PROVIDER_BASE_URL: ${{ vars.AI_PROVIDER_BASE_URL }}
      NLP_MS_GIT_TOKEN: ${{ secrets.SUBMODULE_TOKEN }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      GHCR_TOKEN: ${{ secrets.SUBMODULE_TOKEN }}
```

Settings keyed by job name (the job and step `timeout-minutes` and both `SKIP_CNPG` expressions, the latter also in the failed-file rerun step) must name every shard; `tests/unit/ci/ai-integration-shards.test.ts` fails if one is missing. See `docs/integration-test-coverage.md` for what each shard runs and why the shards need the audit database (CNPG).

There's no separate setup/cleanup step — each job's single script invocation creates its own cluster and the runner is discarded afterward (GitHub-hosted runners are ephemeral, so there's nothing to explicitly tear down).

## Architecture

```
GitHub Actions → Vitest → IntegrationTest → HTTP Client → REST API → dot-ai Tools → Test Cluster
                                                              ↓
                                                        AI Provider
                                              (selectable per invocation — see
                                               Automatic Environment Setup above)
```

### Key Design Decisions

1. **Real Kubernetes**: No mocking of the cluster or the service, actual kubectl operations. Only the two external microservices (IC-MS and ID-MS) and, on an explicit opt-in, the chat model are stood in for by stubs deployed into the cluster (see [Deterministic AI provider stub](#deterministic-ai-provider-stub))
2. **Selectable AI provider**: Local dev runs typically default to Anthropic (`test:integration:sonnet`/`:haiku`) or whichever `AI_PROVIDER` is set; CI pins a specific provider via env — not a single hardcoded model across all runs. The default stays a real provider; only a test that must control the exact AI answer opts in to the scripted stub (`AI_STUB=true`, the `ai-stub` batch), and embeddings always use the real provider
3. **Shared cluster/KB, isolated fixtures**: Tests run against one shared cluster per batch and isolate via unique identifiers and their own `beforeAll` setup, not per-test namespaces
4. **HTTP REST API**: Standardized tool interface, easy to test
5. **Behavioral validation**: Test actual system behavior, not just structure

## Future Enhancements

- **Performance testing**: Load and stress testing for tools
- **Multi-cluster scenarios**: Cross-cluster testing
- **Chaos testing**: Tool behavior under failure conditions
- **Security testing**: Authorization and data validation

---

**Remember**: These tests prove the system actually works. Every passing test demonstrates real functionality that would work in production.