# Integration Testing Guide

## Prerequisites

### System Requirements

**Docker Desktop** must be installed and running on your system:
- macOS: [Docker Desktop for Mac](https://docs.docker.com/desktop/install/mac-install/)
- Linux: [Docker Engine](https://docs.docker.com/engine/install/)
- Windows: [Docker Desktop for Windows](https://docs.docker.com/desktop/install/windows-install/)

**Node.js** >= 18.0.0 must be installed on your system

### Development Environment

Install [Devbox](https://www.jetify.com/devbox) if you haven't already, then enter the Devbox shell to get all required tools:

```bash
devbox shell
```

This provides:
- **kind** - Kubernetes in Docker
- **kubectl** - Kubernetes CLI
- **helm** - Kubernetes package manager
- **git**

### Required Environment Variables

Set these before running tests (see the [Deployment Guide](../ai-engine/setup/deployment.md) for all supported models/providers):

```bash
# Example with Claude (default) + OpenAI embeddings
export ANTHROPIC_API_KEY="your-api-key"
export OPENAI_API_KEY="your-api-key"
```

## Quick Start

### 1. Run the Tests (cluster is created automatically)

There is no separate "setup" command — `npm run test:integration` (wrapping `tests/integration/infrastructure/run-integration-tests.sh`) creates the Kind cluster on first run and reuses it on subsequent runs when passed `--skip-cluster`:

```bash
npm run test:integration
```

**What it does:**
- Creates a Kind cluster named `nlp-ms-test` (unless `--skip-cluster` is passed and one already exists). `NLP_MS_TEST_CLUSTER` gives it another name: see [Cluster Identity](#cluster-identity-running-a-second-cluster)
- Installs CloudNativePG operator (PostgreSQL) and Kyverno policy engine (unless `SKIP_CNPG`/`SKIP_KYVERNO` are set)
- Deploys Qdrant as a Kubernetes `Deployment` **inside the cluster** (not a standalone Docker container)
- Loads the stub servers' public image (`node:20-alpine`, read from `tests/integration/infrastructure/helm/stub-*.yaml`) into the Kind node before it applies them, so that the node does not pull it anonymously from Docker Hub, which can answer `429 Too Many Requests` on a shared CI runner (GitHub #631). An image already on the host is not pulled again; a missing one is pulled in up to 3 attempts, 5 s and 10 s apart. Where `kind load docker-image` fails on the pulled image (Docker's containerd image store keeps only the host's platform of it, and `kind` then reports `ctr: content digest ... not found`), the runner loads a `docker save --platform` archive instead, which needs Docker 28 or later. None of this stops the run: if the image cannot be loaded, the runner warns and the node pulls it itself
- Installs Traefik as the ingress controller with `scripts/install-traefik.sh` (the chart version is pinned there, the settings are in `scripts/traefik-values.yaml`; the `IngressClass` `nginx` is what the chart's Ingress names) and waits until it is ready. `./nlp.nu apply ingress nginx --provider kind` runs the same script. ingress-nginx is retired and nothing installs it (GitHub #608)
- Generates `kubeconfig-test.yaml` in the project root (`./tmp/<name>/kubeconfig-test.yaml` for a cluster with its own name)
- Builds the project and runs all batches

See `tests/integration/README.md` for the full command reference (batches, flags, speed tiers) — this guide covers prerequisites and the day-to-day dev loop.

**Time:** varies by batch selection and whether the cluster/build are reused — a fresh full run takes considerably longer than a `--skip-cluster --skip-build` rerun.

---

### 2. (Optional) Start the REST API Server Standalone

`npm run test:integration` deploys nlp-ms into the test cluster and talks to it there, so you don't need this for a normal test run. `npm run test:integration:server` (`tests/integration/infrastructure/start-local-server.sh`) runs nlp-ms on the host instead: port 3456, against the test cluster (`kubeconfig-test.yaml`, or the kubeconfig of the cluster that `NLP_MS_TEST_CLUSTER` names: see [Cluster Identity](#cluster-identity-running-a-second-cluster)), with the build in `dist/`. It's useful when you want to call the server yourself (e.g. with `curl`), dispatches included, without running the suite.

**What a dispatch needs:**

| Variable | Where it comes from |
|----------|---------------------|
| `DISPATCH_TOKEN_SECRET` | Your environment only; it is never written in the repository. nlp-ms signs dispatch verdicts and confirmation tokens with it and dispatches nothing without it, so the script refuses to start when it is unset. Any random value works locally. |
| `IC_MS_BASE_URL`, `ID_MS_BASE_URL` | Your environment, or `http://localhost:3000` and `http://localhost:3001`: the local IC-MS and ID-MS stubs started below. |
| `IC_MS_BEARER_TOKEN` (and `ID_MS_BEARER_TOKEN`, if ID-MS needs its own) | Your environment. The IC-MS stub refuses a create that has no bearer token and accepts any value. The script warns when `IC_MS_BEARER_TOKEN` is unset. |
| `NLP_MS_LOCAL_PORT` | Optional. The server's port, 3456 by default. A `PORT` in your environment is not used. |

**What every request needs:** `NLP_MS_AUTH_TOKEN` (any random value works locally), which your requests then send as
`Authorization: Bearer <token>`. With no token the server refuses every request (GitHub issue #806), so the script
refuses to start unless it is set, or `NLP_MS_AUTH_DISABLED=true` is, which serves anyone who can reach the port.

AI provider keys and every other setting also come from your environment.

```bash
npm run build

# The IC-MS and ID-MS stubs the test cluster runs, on their default ports
PORT=3000 node tests/integration/infrastructure/stub-ic-ms-server.js &
node tests/integration/infrastructure/stub-id-ms-server.js &

export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"
export NLP_MS_AUTH_TOKEN="$(openssl rand -hex 32)"
export IC_MS_BEARER_TOKEN=local-stub-bearer   # any value: the stub only checks for a Bearer token
npm run test:integration:server &
```

**Expected output** (the stubs, then the server, trimmed):
```
Stub IC-MS server listening on port 3000
Stub ID-MS server listening on port 3001

> @prageethw/nlp-ms@1.0.0 test:integration:server
> ./tests/integration/infrastructure/start-local-server.sh

test:integration:server: dispatching to IC-MS at http://localhost:3000 and ID-MS at http://localhost:3001
...
[2026-12-05T03:22:41.494Z] INFO [MCPServer] HTTP server listening on 0.0.0.0:3456
nlp-ms MCP server started successfully
```

**A dispatch through it:** resolve, then pass the result back as you received it:
```bash
curl -s -X POST http://localhost:3456/api/v1/nlp/resolutions \
  -H "Authorization: Bearer $NLP_MS_AUTH_TOKEN" \
  -H 'Content-Type: application/json' -d '{"intent":"list intents"}' \
  | jq '{resolveResult: .data.result}' \
  | curl -s -X POST http://localhost:3456/api/v1/nlp/dispatches \
      -H "Authorization: Bearer $NLP_MS_AUTH_TOKEN" \
      -H 'Content-Type: application/json' --data-binary @- \
  | jq '.data.result | {status, operation, request: {method: .request.method, path: .request.path}, response}'
```
```json
{
  "status": "dispatched",
  "operation": "listIntents",
  "request": {
    "method": "GET",
    "path": "/intentManagement/v5/intent"
  },
  "response": {
    "status": 200,
    "body": []
  }
}
```

The IC-MS stub logs `[stub] GET /intentManagement/v5/intent auth=yes if-match=-`.

**Without `DISPATCH_TOKEN_SECRET`** the script starts nothing and exits 1:
```
test:integration:server: DISPATCH_TOKEN_SECRET is not set, and without it nlp-ms dispatches nothing.
  Set it in your environment (it is never written in the repository), for example:
  export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"
```

**With no token and no `NLP_MS_AUTH_DISABLED=true`** it starts nothing and exits 1 as well:
```
test:integration:server: NLP_MS_AUTH_TOKEN is not set, and without it nlp-ms refuses every request.
  Set it in your environment, for example:
  export NLP_MS_AUTH_TOKEN="$(openssl rand -hex 32)"
  or set NLP_MS_AUTH_DISABLED=true to serve anyone who can reach this port.
```

---

## Selective Test Execution

Use the runner script's own flags (bare positional args also work as filename-substring filters, which is how CI's matrix scopes each job — see `tests/integration/README.md` for the full flag reference):

### Run a Single Test File

```bash
./tests/integration/infrastructure/run-integration-tests.sh --file version.test.ts
# or the shorthand CI uses — a bare filename substring:
./tests/integration/infrastructure/run-integration-tests.sh version
```

### Run Multiple Test Files

```bash
./tests/integration/infrastructure/run-integration-tests.sh manage-knowledge auth
```

### Run Tests by Name Pattern

```bash
./tests/integration/infrastructure/run-integration-tests.sh --test "should return comprehensive system status"
```

This runs only tests whose names match the pattern (the script forwards it to vitest's `-t`, so it's treated as a regex — escape metacharacters as needed).

---

## Debugging Failed Tests

### Increase Verbosity

Tests already run with verbose output by default. Check the terminal for:
- Test names and status
- Execution times
- Detailed error messages and stack traces

### Check Server Logs

The REST API server running in the background shows request/response logs. Check that terminal/process for:
- API requests being made by tests
- Tool execution details
- Error messages from the server

### Verify Cluster State

```bash
export KUBECONFIG=./kubeconfig-test.yaml
kubectl get nodes
kubectl get pods --all-namespaces
```

The commands in this section use the default cluster's kubeconfig. For a cluster with its own name, use its kubeconfig, `./tmp/<name>/kubeconfig-test.yaml` unless the run set `NLP_MS_TEST_KUBECONFIG` (see [Cluster Identity](#cluster-identity-running-a-second-cluster)).

### Check Qdrant Database

Qdrant runs as a Kubernetes `Deployment` inside the test cluster (not a standalone Docker container), reachable from the host at `http://localhost:6335` (the test config's port — the dev cluster's Qdrant, if you have one running separately, defaults to `6333`, so don't confuse the two):

```bash
curl http://localhost:6335/collections
```

### Common Issues

**Port 3456 already in use:**
```bash
lsof -ti:3456 | xargs kill -9
npm run test:integration:server &   # DISPATCH_TOKEN_SECRET and NLP_MS_AUTH_TOKEN must still be set (see step 2)
```
Or start a second server beside it on another port:
```bash
NLP_MS_LOCAL_PORT=3457 npm run test:integration:server &
```
```
[2026-12-05T03:47:16.298Z] INFO [MCPServer] HTTP server listening on 0.0.0.0:3457
```
A value that is not a port from 1 to 65535 starts nothing: `test:integration:server: NLP_MS_LOCAL_PORT must be a port number from 1 to 65535, not 'abc'.`

**Cluster not responding:**
```bash
export KUBECONFIG=./kubeconfig-test.yaml
kubectl get nodes
# If cluster is dead, teardown and recreate (test:integration always creates
# the cluster when one isn't running — there's no separate setup command)
npm run test:integration:teardown
npm run test:integration -- --batch infra
```

**Qdrant not accessible:**
```bash
export KUBECONFIG=./kubeconfig-test.yaml
kubectl get pods -n nlp-ms -l app=qdrant
kubectl logs -n nlp-ms deployment/qdrant
```

**`integration-http-client-early-answer.test.ts` shows 2 skipped tests on a Mac (GitHub #667):**
The file pins what the integration HTTP client returns when a server answers 413 and resets the connection while the client is still sending a large body. Its forced order, with the answer and the reset waiting together, is one that Linux (where CI runs) gives and macOS does not. macOS hands the failed write to libuv before the read, so Node closes the socket before it reads the answer, and the first two cases would fail with `write EPIPE`. It is the operating system, not the Node version: Node 24.23.0 and 26.15.0 behave the same on macOS. So on macOS those two cases are skipped and the others expect `EPIPE` where Linux expects `ECONNRESET`. CI keeps all seven.
```bash
npx vitest run --config=vitest.unit.config.ts tests/unit/ci/integration-http-client-early-answer.test.ts
```
```
 Test Files  1 passed (1)
      Tests  5 passed | 2 skipped (7)
```
This does not mean that an integration run on a Mac loses early 413 answers: with a free event loop the client returned the 413 in 20 of 20 runs on macOS, with the reset 0 to 20 ms after the answer. A failure of a case that does run, on a Mac or anywhere else, is a real failure.

---

## Adding New Integration Tests

### Test File Structure

Create test files in `tests/integration/tools/` following this pattern:

```typescript
import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base';

describe('MyTool Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    // Clean state before tests
    await cleanup();
  });

  test('should complete full workflow', async () => {
    const response = await integrationTest.httpClient.post('/api/v1/tools/mytool', {
      // Test data
    });

    const expectedResponse = {
      success: true,
      data: {
        result: {
          // Expected structure
        }
      }
    };

    expect(response).toMatchObject(expectedResponse);
  }, 300000); // 5-minute timeout for long-running tests
});
```

### Follow Established Patterns

See `tests/integration/CLAUDE.md` for comprehensive integration testing standards:
- Use `toMatchObject` for consistent validation
- Prefer specific values over generic matchers
- One comprehensive workflow test over multiple fragmented tests
- Use `beforeAll` for cleanup to avoid race conditions

### State Isolation

`IntegrationTest` has no per-test namespace lifecycle — tests share one
cluster/KB per batch and isolate via unique run-scoped identifiers plus their
own `beforeAll` fixture setup instead. See `tests/integration/README.md`'s
[State Isolation](../../tests/integration/README.md#state-isolation) section
for the pattern and real examples.

---

## Performance Tips

### Parallel Execution

The runner is **Vitest** (not Jest). Concurrency is configured in `vitest.integration.config.ts`: `maxConcurrency: 10` (tests within the same file) and `maxWorkers: 30` (parallel test-file workers). This is separate from the runner script's own `--parallel` flag, which controls how the 7 dev batches (`infra`, `kb`, `intent`, `intent-edge`, `spec`, `spec-edge`, `authentication`) are phased relative to each other — see `tests/integration/README.md`.

### Test Timeouts

- Default: 20 minutes per test
- Adjust for specific tests: `test('name', async () => { ... }, 600000)` (10 minutes)

### Development Iteration

For fast feedback during development:
1. Keep cluster and server running
2. Use selective test execution for specific files

**Fast iteration workflow:**
```bash
# First run: creates the cluster
npm run test:integration -- --batch infra

# Subsequent runs: reuse the cluster and skip the build for the fastest loop
./tests/integration/infrastructure/run-integration-tests.sh --skip-cluster --skip-build version
```

This avoids paying cluster-creation and build cost on every change — see `tests/integration/README.md`'s Speed Tiers table for the fastest combinations.

---

## Cluster Reuse Flags and Long-running Tests

Moved from `AGENTS.md` (GitHub issue #387), which links here.

### Cluster Reuse Flags

```bash
# Rebuild code + reuse existing cluster (saves 10-15 min)
./tests/integration/infrastructure/run-integration-tests.sh --skip-cluster --batch intent

# Skip both cluster creation AND code rebuild (fastest, reuses everything)
./tests/integration/infrastructure/run-integration-tests.sh --skip-cluster --skip-build --batch intent

# Fresh cluster + fresh code (slowest, full setup)
./tests/integration/infrastructure/run-integration-tests.sh --batch intent

# Lightweight intent-only cluster (skips prometheus; saves ~1Gi RAM)
SKIP_PROMETHEUS=true ./run-integration-tests.sh --batch intent
```

**Flag meanings:**
- `--skip-cluster`: Skip Kind cluster creation (but rebuild code image)
- `--skip-build`: Skip docker build of code image
- Both flags: Reuse cluster AND old code (only use when you haven't changed code)

**Memory-saving env vars (set before running to reduce OOM risk):**
- `SKIP_PROMETHEUS=true`: Omit Prometheus + MCP server (~1Gi). Not needed for intent/KB tests.
- `SKIP_KYVERNO=true`: Omit Kyverno policy engine (~512Mi).
- `SKIP_CNPG=true`: Omit CloudNativePG operator (~256Mi).
- `SKIP_JAEGER=true`: Omit the Jaeger tracing sink. No test asserts on it; always set in CI.

### Cluster Reuse (Efficiency)
- Cluster persists between test runs
- First test run creates cluster (slow, 2-5 minutes)
- Subsequent test runs reuse cluster (fast, seconds)
- Only teardown when done with feature: `./tests/integration/infrastructure/teardown-cluster.sh` (for a cluster with its own name, put `NLP_MS_TEST_CLUSTER=<name>` in front, and the run's `NLP_MS_TEST_KUBECONFIG` if it set one: see [Cluster Identity](#cluster-identity-running-a-second-cluster))

### Long-running Tests
```bash
# Redirect output, check tail for result
npm run test:integration -- feature-name > ./tmp/test-output.log 2>&1
tail -30 ./tmp/test-output.log  # Check pass/fail
# Read full log only if failures detected
```

---

## Teardown

When finished testing, clean up all resources:

```bash
npm run test:integration:teardown
```

**What it does:**
- Deletes the Kind cluster
- Removes `kubeconfig-test.yaml`
- Cleans up any remaining test resources

(Qdrant is deleted along with the cluster since it runs as an in-cluster `Deployment`, not a separate Docker container.)

While another run is using the cluster, the script removes none of this: see [A cluster in use is not deleted](#a-cluster-in-use-is-not-deleted).

That is the default cluster. With `NLP_MS_TEST_CLUSTER=<name>` in front, the script tries to delete the cluster `<name>`, its kubeconfig (the one derived from the name, or the `NLP_MS_TEST_KUBECONFIG` that you also give), its rendered Kind configuration and its two images instead, reports a failed `kind delete` or `docker rmi` and goes on, and names nothing of the default cluster. It takes its steps in that order (the cluster, the kubeconfig, the rendered configuration, the images), skips a step whose check finds nothing, and a failing `rm` ends it before the steps after it. It runs no `docker rm`: a container named `qdrant-test` is left alone, whatever the name (GitHub #654). See [Cluster Identity](#cluster-identity-running-a-second-cluster) for the settings.

---

## A cluster in use is not deleted

A fresh run of the runner (any run without `--skip-cluster`) and the teardown script delete the Kind cluster of their name. Both first check whether another run on this machine is using it, from any checkout, and if one is they exit 1 and remove nothing (GitHub #656). This is the teardown of a cluster that another run held. The cluster was real (`nlp-ms-656`); a `sleep` process, recorded as a run, stood in for the other run:

```text
🧹 Tearing down integration test cluster...
ℹ️  Integration test cluster: name=nlp-ms-656 kubeconfig=./tmp/nlp-ms-656/kubeconfig-test.yaml ingress=http://nlp-ms.127.0.0.1.nip.io:18656
cluster-users: the Kind cluster 'nlp-ms-656' is in use by another run on this machine:
  - pid 1626539: fresh run, since 2026-12-16T09:57:36Z, started in /home/prageeth/workspaces/nlp-ms-dispatch-fix-656-cluster-guard/tmp
  Nothing was deleted. Wait for that run to end (or stop it), or give this one a cluster of its own (NLP_MS_TEST_CLUSTER=<name> and the NLP_MS_TEST_*_PORT settings).
  If nothing needs the cluster, pass --force-delete-cluster to delete it all the same.
```

The same stand-in also made a fresh run (`--batch intent`) refuse. Recorded as a teardown, it made a `--skip-cluster` run refuse too:

```text
cluster-users: the Kind cluster 'nlp-ms-656' is being deleted or replaced by another run on this machine:
  - pid 1626539: teardown, since 2026-12-16T09:57:36Z, started in /home/prageeth/workspaces/nlp-ms-dispatch-fix-656-cluster-guard/tmp
  Wait until it has finished deleting, or give this one a cluster of its own (NLP_MS_TEST_CLUSTER=<name> and the NLP_MS_TEST_*_PORT settings).
```

Once the stand-in had ended, the teardown deleted the cluster.

To delete a cluster in use anyway:

```bash
./tests/integration/infrastructure/run-integration-tests.sh --force-delete-cluster   # a fresh run that replaces it
npm run test:integration:teardown -- --force-delete-cluster
```

**Who is refused.** Every run that goes on to create or reuse the cluster records itself in `~/.cache/nlp-ms/test-cluster-users/<cluster>/<pid>`, and so does the teardown, saying whether it is about to delete.

| Run | Refused while |
|---|---|
| Fresh run, teardown | any other run is recorded |
| `--skip-cluster` run | a run that is deleting or replacing the cluster is recorded |
| Cleanup after a passing full run | any other run is recorded: the cluster is then kept, and the run still passes |

A fresh run counts as deleting from its start until its new cluster is created; after that a `--skip-cluster` run may join it. A record counts while its process is alive, so a run that was killed does not block the next one, and no record has to be removed by hand. A run that cannot write its record is refused, because no other run would see it. `--dry-run`, `--check-cluster`, `--validate-env`, `--print-cluster-identity` and `--list-batches` record nothing.

**What does not count, so is not protected:**

- A cluster kept after its run has ended (`--batch`, `--file`, `--skip-cluster` and the other iterative modes keep it): another fresh run of the same name replaces it.
- A run of a checkout that predates this check, a run by another user or with another `HOME`, and a run in another PID namespace that shares your `HOME` (it looks ended).
- `npm run test:integration:server`, and `kubectl` or `vitest` started by hand: none of them records itself.
- A `kind delete cluster` typed by hand.

A name of your own (below) is still the way to run side by side.

---

## Cluster Identity: Running a Second Cluster

The integration tooling works on one Kind cluster, the one its identity names. That cluster's name (`nlp-ms-test`), its kubeconfig (`./kubeconfig-test.yaml`) and its host ports used to be fixed values in several scripts, so a run met whatever else on the machine held one of them, another Kind cluster or another run's `nlp-ms-test` (GitHub #615). They are now settings with those values as the defaults. Three scripts, `run-integration-tests.sh`, `teardown-cluster.sh` and `start-local-server.sh`, read them through one file that each of them sources, `tests/integration/infrastructure/cluster-identity.sh`. The test processes cannot source a shell file: the runner hands them the kubeconfig, the cluster name, the ingress port and the ingress URL, and the test-side files (`vitest.integration.config.ts`, `tests/integration/setup.ts` and `tests/integration/helpers/http-client.ts`) read the same variables with today's values as their fallbacks (see [What the settings do not do](#what-the-settings-do-not-do)). A name and two ports of your own give a run a cluster of its own beside whatever else is on the machine. With none of the settings set, each cluster name, kubeconfig path, port, URL and image tag is the one used before, and the Kind configuration handed to `kind` has the committed file's bytes, from a rendered copy at `./tmp/nlp-ms-test/kind-test.yaml` (a unit test pins its sha256). What is new for the default identity is that copy, the identity line a run logs and `--print-cluster-identity`.

**Use when:** another Kind cluster or another unit's run holds the default cluster or one of its host ports, or you want a cluster that leaves `nlp-ms-test` alone.

**The port assumption.** The commands below assume that no other process holds the host ports you choose. The library checks that a port is a whole number from 1 to 65535, written without a sign or a leading zero, and differs from the other one. It does not check that the port is free, and a search of the runner for `lsof`, `nc`, `netstat`, `ss` and `/dev/tcp` found no such check either (GitHub #673). What `kind create cluster` does with a busy port was not run for this guide. One failure was seen on a branch cut from `main`: a fresh run of the unit for #430 stopped before any test ran with `Bind for 0.0.0.0:8443 failed: port is already allocated` (a comment on GitHub #615). The runner builds the images before it creates the cluster.

### The settings

| Setting | Default | What it controls |
|---------|---------|------------------|
| `NLP_MS_TEST_CLUSTER` | `nlp-ms-test` | The Kind cluster's name. The derived kubeconfig (in `./tmp/<name>/`, except for the default name), the rendered Kind configuration and the two image tags follow from it. |
| `NLP_MS_TEST_KUBECONFIG` | not set (derived, see the next table) | The kubeconfig path. Optional. The file must be named `kubeconfig-test.yaml` and must be the cluster's own (see [What the library refuses](#what-the-library-refuses-and-why)). An empty value counts as not set. |
| `NLP_MS_TEST_INGRESS_PORT` | `8180` | The host port mapped to port 80 of the Kind node (the ingress), and the port in the ingress URL. |
| `NLP_MS_TEST_HTTPS_PORT` | `8443` | The host port mapped to port 443. |

A setting that is not set keeps its default, so a cluster that sets its name and no port still asks for 8180 and 8443 on the host (its rendered Kind configuration keeps those host ports; a cluster with its name alone was not created in the recorded run). Set both ports when another cluster holds the defaults (the port assumption covers both).

Those two, which lead to the ingress, are the only host ports the Kind configuration maps (`kind` also takes a random loopback port for the Kubernetes API server). It mapped 3100, 16686 and 4318 as well until GitHub #655, with nothing listening behind them, so a local Jaeger on 16686 and 4318 (the recipe in [Observability](../ai-engine/operations/observability.md)) kept the test cluster from starting. `NLP_MS_TEST_API_PORT`, `NLP_MS_TEST_JAEGER_PORT` and `NLP_MS_TEST_OTLP_PORT` went with those mappings: a value left in a shell or in `.env` is not read.

### What follows from the settings

| | Default cluster (`nlp-ms-test`) | A cluster named `<name>` |
|---|---|---|
| Kubeconfig | `./kubeconfig-test.yaml` | `./tmp/<name>/kubeconfig-test.yaml` |
| Rendered Kind configuration | `./tmp/nlp-ms-test/kind-test.yaml` | `./tmp/<name>/kind-test.yaml` |
| Images | `nlp-ms-test:test`, `nlp-ms-test-agentic-tools:test` | `<name>:test`, `<name>-agentic-tools:test` |
| Ingress URL | `http://nlp-ms.127.0.0.1.nip.io:8180` | `http://nlp-ms.127.0.0.1.nip.io:<ingress port>` |

- **The kubeconfig file name stays `kubeconfig-test.yaml`** for a named cluster too (in a directory of its own). Seven integration test files and helpers assert that the kubeconfig path contains that name, and `tests/integration/helpers/http-client.ts` uses it to choose the ingress URL, so a name such as `kubeconfig-nlp-ms-615.yaml` would fail the seven assertions and, where `MCP_BASE_URL` is not set, send `http-client.ts` to `http://localhost:3456`.
- **The rendered Kind configuration** is the committed `tests/integration/infrastructure/kind-test.yaml` with its `name:` line and its two `hostPort:` lines replaced. A fresh run writes it before it deletes or creates the cluster (reusing a cluster with `--skip-cluster` does not). The committed file is not edited, and with no setting the rendered bytes equal it (a unit test pins its sha256).
- **The images follow the name** because runs that use the same Docker daemon share its image tags. With fixed tags, a second run's build would retag the first run's image between its build and its `kind load`, and the first run's cleanup would remove the tag the second is about to load.

### See the identity before you run anything

`run-integration-tests.sh --print-cluster-identity` prints the identity that a command in this shell would use, as `KEY=value` lines, and stops. It exits 0 without an AI provider key, without starting `kind`, `docker`, `kubectl` or `helm`, and without writing a file (unit tests with recording stubs of those tools check the tool part; after the override run below, `./tmp/nlp-ms-615` did not exist). Run it before the first run: a `NLP_MS_TEST_*` setting left in your shell or in `.env` (devbox sources `.env` when you enter its shell) changes which cluster a command works on, and the only notice a run gives is the identity line it logs once it is about to change something (below).

`env -i PATH="$PATH"` starts the command with only `PATH` in its environment, so no `NLP_MS_TEST_*` setting of your shell is read. Leave it out to see what your shell would use.

```bash
env -i PATH="$PATH" ./tests/integration/infrastructure/run-integration-tests.sh --print-cluster-identity
```

Output (real, exit status 0, bash 5.3.9 on Linux):
```
NLP_MS_TEST_CLUSTER=nlp-ms-test
NLP_MS_TEST_KUBECONFIG=./kubeconfig-test.yaml
NLP_MS_TEST_INGRESS_PORT=8180
NLP_MS_TEST_HTTPS_PORT=8443
NLP_MS_TEST_MCP_URL=http://nlp-ms.127.0.0.1.nip.io:8180
NLP_MS_TEST_IMAGE=nlp-ms-test:test
NLP_MS_TEST_AGENTIC_IMAGE=nlp-ms-test-agentic-tools:test
NLP_MS_TEST_KIND_CONFIG=./tmp/nlp-ms-test/kind-test.yaml
```

A cluster with its own name and two ports of its own (the cluster under test of the recorded run below):

```bash
env -i PATH="$PATH" NLP_MS_TEST_CLUSTER=nlp-ms-615 NLP_MS_TEST_INGRESS_PORT=18180 NLP_MS_TEST_HTTPS_PORT=18443 \
  ./tests/integration/infrastructure/run-integration-tests.sh --print-cluster-identity
```

Output (real, exit status 0):
```
NLP_MS_TEST_CLUSTER=nlp-ms-615
NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-615/kubeconfig-test.yaml
NLP_MS_TEST_INGRESS_PORT=18180
NLP_MS_TEST_HTTPS_PORT=18443
NLP_MS_TEST_MCP_URL=http://nlp-ms.127.0.0.1.nip.io:18180
NLP_MS_TEST_IMAGE=nlp-ms-615:test
NLP_MS_TEST_AGENTIC_IMAGE=nlp-ms-615-agentic-tools:test
NLP_MS_TEST_KIND_CONFIG=./tmp/nlp-ms-615/kind-test.yaml
```

With `NLP_MS_TEST_CLUSTER=nlp-ms-615` alone, the same command printed the name-derived lines above and the default ports (8180 and 8443) with `NLP_MS_TEST_MCP_URL=http://nlp-ms.127.0.0.1.nip.io:8180`.

A run that goes on to build, create or delete also logs one line, after its environment gate and after it has started its run log (`./tmp/integration-full.log`), and before the image builds, the project build and any cluster operation. In the recorded run it read `[INFO] Integration test cluster: name=nlp-ms-615 kubeconfig=./tmp/nlp-ms-615/kubeconfig-test.yaml ingress=http://nlp-ms.127.0.0.1.nip.io:18180`. `--print-cluster-identity`, `--check-cluster`, `--dry-run` and `--validate-env` exit before the environment gate, so those four print no such line (a unit test pins where the line stands in the runner; in the recorded run, `--check-cluster` printed none).

### Run a second cluster beside the first

The recorded run (2026-12-14, see [What was run](#what-was-run)) used two named clusters, neither of them `nlp-ms-test`, which it did not touch. `nlp-ms-615-b` stood in for the cluster that must be left alone, and `nlp-ms-615` was the cluster under test. The run predates GitHub #655, when each cluster had five host ports: the table, the commands and the printed hint below are shown without the three settings that no longer exist, and the recorded `docker ps` output is left as it was, with the three mappings a node no longer has.

| Setting | `nlp-ms-615-b` (stand-in) | `nlp-ms-615` (under test) |
|---------|---------------------------|---------------------------|
| `NLP_MS_TEST_INGRESS_PORT` | 28180 | 18180 |
| `NLP_MS_TEST_HTTPS_PORT` | 28443 | 18443 |

The rules for the commands:

- Each command carries the settings of its cluster: the name and the two ports (the teardown uses no port, so it needs the name, and the run's `NLP_MS_TEST_KUBECONFIG` if the run set one). A setting exported once in a shell is easy to forget when you switch clusters, so these commands put them on the command line; a `NLP_MS_TEST_*` setting that is not on the command line is still read from your shell, so check with `--print-cluster-identity` first. Give the same settings on each command for that cluster, `--skip-cluster` re-runs included: the ingress URL follows the ingress port.
- `KUBECONFIG` is set to the cluster's own kubeconfig in the recorded commands, which were recorded before GitHub #672: the runner's `kind delete cluster` before a fresh create had no `--kubeconfig` then, so it acted on the kubeconfig that `KUBECONFIG` names. Every delete that the runner and `teardown-cluster.sh` make passes the cluster's own kubeconfig now ([The delete and the kubeconfig](#the-delete-and-the-kubeconfig), which also lists the deletes it does not cover), so the setting is no longer needed for that. The recorded commands were not run again.
- Start the second runner invocation after the first has finished. Two invocations from one worktree share files (see [What the settings do not do](#what-the-settings-do-not-do)). The recorded invocations ran one after the other, and the two clusters stayed up together.
- The recorded commands kept the stack light (`SKIP_PROMETHEUS`, `SKIP_KYVERNO`, `SKIP_CNPG` and `SKIP_JAEGER` set to `true`) and set `AI_STUB=true`, so no chat-model key was needed (an embeddings key is still required).

```bash
# 1. The stand-in cluster: fresh run (builds, creates the cluster, runs one file, keeps the cluster)
KUBECONFIG=./tmp/nlp-ms-615-b/kubeconfig-test.yaml \
NLP_MS_TEST_CLUSTER=nlp-ms-615-b NLP_MS_TEST_INGRESS_PORT=28180 NLP_MS_TEST_HTTPS_PORT=28443 \
SKIP_PROMETHEUS=true SKIP_KYVERNO=true SKIP_CNPG=true SKIP_JAEGER=true AI_STUB=true \
  ./tests/integration/infrastructure/run-integration-tests.sh --file tests/integration/infrastructure/infrastructure.test.ts

# 2. The cluster under test, while the stand-in is up
KUBECONFIG=./tmp/nlp-ms-615/kubeconfig-test.yaml \
NLP_MS_TEST_CLUSTER=nlp-ms-615 NLP_MS_TEST_INGRESS_PORT=18180 NLP_MS_TEST_HTTPS_PORT=18443 \
SKIP_PROMETHEUS=true SKIP_KYVERNO=true SKIP_CNPG=true SKIP_JAEGER=true AI_STUB=true \
  ./tests/integration/infrastructure/run-integration-tests.sh --file tests/integration/interfaces/malformed-request-target.test.ts

# 3. Look at both
kubectl --kubeconfig ./tmp/nlp-ms-615/kubeconfig-test.yaml get nodes
kubectl --kubeconfig ./tmp/nlp-ms-615-b/kubeconfig-test.yaml get nodes
docker ps --format '{{.Names}}\t{{.Ports}}\t{{.Status}}'
```

Recorded output of step 3, with both clusters up (whitespace adjusted):
```
nlp-ms-615-control-plane   0.0.0.0:18180->80/tcp, 0.0.0.0:18443->443/tcp, 0.0.0.0:13100->3000/tcp, 0.0.0.0:14318->4318/tcp, 127.0.0.1:61563->6443/tcp, 0.0.0.0:26686->16686/tcp   Up 4 minutes
nlp-ms-615-b-control-plane 0.0.0.0:28180->80/tcp, 0.0.0.0:28443->443/tcp, 0.0.0.0:23100->3000/tcp, 0.0.0.0:24318->4318/tcp, 127.0.0.1:61074->6443/tcp, 0.0.0.0:36686->16686/tcp   Up 8 minutes

NAME                       STATUS   ROLES           AGE     VERSION
nlp-ms-615-control-plane   Ready    control-plane   4m16s   v1.35.0

NAME                         STATUS   ROLES           AGE     VERSION
nlp-ms-615-b-control-plane   Ready    control-plane   8m34s   v1.35.0
```

After a run that keeps the cluster, the runner prints how to re-run, with the settings that differ from the defaults in front, so that a pasted command acts on the same cluster (from the recorded run, without the three removed settings):
```
[INFO] Re-run fast:  NLP_MS_TEST_CLUSTER=nlp-ms-615 NLP_MS_TEST_INGRESS_PORT=18180 NLP_MS_TEST_HTTPS_PORT=18443 ./run-integration-tests.sh --skip-build --skip-cluster --batch <name>
```

### Tear down one cluster

Run it from the repository root. The teardown uses no port. The name is enough when the run used the kubeconfig derived from it and your shell holds no other `NLP_MS_TEST_*` setting: the library reads and checks every setting of your shell, so an inherited `NLP_MS_TEST_KUBECONFIG` makes the teardown look for that file in place of the run's (or refuse it, when it is not the cluster's own), and an unusable port makes it refuse. If the run set `NLP_MS_TEST_KUBECONFIG`, give the same value, or the teardown does not look for that kubeconfig, which stays behind. The command below, recorded before GitHub #672, also sets `KUBECONFIG` to the cluster's own file, because the fallback of the teardown's `kind delete` passed no `--kubeconfig` then. Both attempts pass it now, and the command was not recorded again.

```bash
KUBECONFIG=./tmp/nlp-ms-615/kubeconfig-test.yaml NLP_MS_TEST_CLUSTER=nlp-ms-615 \
  ./tests/integration/infrastructure/teardown-cluster.sh
```

Recorded output, with `<repo>` for the checkout's absolute path and two Docker `Deleted: sha256:...` lines left out. A third line is left out too: the run was recorded before GitHub #654, when the script still printed `ℹ️  Qdrant test container does not exist` after the line about the rendered Kind config, and it prints nothing about a container now.
```
🧹 Tearing down integration test cluster...
ℹ️  Integration test cluster: name=nlp-ms-615 kubeconfig=./tmp/nlp-ms-615/kubeconfig-test.yaml ingress=http://nlp-ms.127.0.0.1.nip.io:8180
🗑️  Deleting Kind cluster: nlp-ms-615
✅ Cluster deleted successfully
🗑️  Removing test kubeconfig: <repo>/tmp/nlp-ms-615/kubeconfig-test.yaml
✅ Kubeconfig removed successfully
🗑️  Removing rendered Kind config: ./tmp/nlp-ms-615/kind-test.yaml
🗑️  Cleaning up Docker test images...
  Removing nlp-ms-615:test...
  ✅ nlp-ms-615:test removed
  Removing nlp-ms-615-agentic-tools:test...
  ✅ nlp-ms-615-agentic-tools:test removed
🧹 Cleaning up any remaining test resources...
Remaining Kind clusters:
nlp-ms-615-b

✅ Integration test cluster teardown complete!
```

The `ingress=` URL in that identity line is the default one (`:8180`): the teardown was given the name alone, uses no port, and the line shows the URL that an unset port gives.

What the teardown removed for `nlp-ms-615`: the Kind cluster, its kubeconfig, its rendered Kind configuration (and `./tmp/nlp-ms-615/` once empty) and its two images. What it left as it was in the recorded run: the cluster `nlp-ms-615-b` (container up, node Ready, same server pod, no restarts), its kubeconfig, rendered directory and two images, and the default cluster's two image tags (same image ids before and after).

### What the library refuses, and why

The settings are checked when a script reads them. A refused setting gives a message on stderr that names the setting and the rule, a non-zero exit status, and nothing created, written or removed. The runner sources the library before it reads its arguments, so a refusal ends the run before any mode starts. The runner's unit tests, with recording stubs of the tools, run `--print-cluster-identity`, `--check-cluster`, `--dry-run`, `--validate-env` and `--list-batches` with an unusable setting and check the exit status, the message, an empty standard output, and that no tool ran and no file was written. A fresh run needs a cluster and was not run with a refused setting. The commands below ran `--print-cluster-identity`. The teardown script and the local server script source the same library.

Real output of `env -i PATH="$PATH" <settings> ./tests/integration/infrastructure/run-integration-tests.sh --print-cluster-identity`, standard output empty and exit status 1 each time (`<repo>` stands for the checkout's absolute path, which the messages print in full):

```
NLP_MS_TEST_CLUSTER=My_Cluster
cluster-identity: NLP_MS_TEST_CLUSTER must be 1 to 50 characters: lowercase letters, digits and hyphens, starting and ending with a letter or digit (got 'My_Cluster').

NLP_MS_TEST_CLUSTER=nlp-ms-584-agentic-tools
cluster-identity: NLP_MS_TEST_CLUSTER must not end with -agentic-tools: the image nlp-ms-584-agentic-tools:test of this cluster would also be the agentic image of a cluster named nlp-ms-584, and two runs on one Docker daemon would retag and remove each other's image (got 'nlp-ms-584-agentic-tools').

NLP_MS_TEST_CLUSTER=sessions
cluster-identity: NLP_MS_TEST_CLUSTER must not be one of sessions, debug-ai, gitlab-export: scripts of this repository delete the files in ./tmp/<that name>/ (the runner does, once the cluster is up), where this cluster would keep its kubeconfig and its Kind configuration (got 'sessions').

NLP_MS_TEST_INGRESS_PORT=80a
cluster-identity: NLP_MS_TEST_INGRESS_PORT must be a whole number from 1 to 65535, written without a sign or a leading zero (got '80a').

NLP_MS_TEST_INGRESS_PORT=9000 NLP_MS_TEST_HTTPS_PORT=9000
cluster-identity: NLP_MS_TEST_INGRESS_PORT and NLP_MS_TEST_HTTPS_PORT must differ: both are 9000.

NLP_MS_TEST_KUBECONFIG=./tmp/other/my-kubeconfig.yaml
cluster-identity: NLP_MS_TEST_KUBECONFIG must be a file named kubeconfig-test.yaml, because the integration tests refuse any other kubeconfig file name (got './tmp/other/my-kubeconfig.yaml').

NLP_MS_TEST_CLUSTER=nlp-ms-615 NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-584/kubeconfig-test.yaml
cluster-identity: NLP_MS_TEST_KUBECONFIG must lie inside ./tmp/nlp-ms-615/, the files of the cluster that NLP_MS_TEST_CLUSTER names: any other file may belong to another cluster (the default cluster's ./kubeconfig-test.yaml, the kubeconfig in ./tmp/<another name>/), which a run of this one would write over and whose cleanup would remove it (got NLP_MS_TEST_CLUSTER='nlp-ms-615' and NLP_MS_TEST_KUBECONFIG='./tmp/nlp-ms-584/kubeconfig-test.yaml'). Leave NLP_MS_TEST_KUBECONFIG unset to use ./tmp/nlp-ms-615/kubeconfig-test.yaml.

NLP_MS_TEST_CLUSTER=nlp-ms-615 NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-615/../nlp-ms-584/kubeconfig-test.yaml
cluster-identity: NLP_MS_TEST_KUBECONFIG must not contain a .. part: the file system follows .. through symbolic links, which a comparison of the text cannot, so the file it names could be another cluster's (got NLP_MS_TEST_CLUSTER='nlp-ms-615' and NLP_MS_TEST_KUBECONFIG='./tmp/nlp-ms-615/../nlp-ms-584/kubeconfig-test.yaml').
```

Links. With `./tmp/nlp-ms-584/` a directory and `./tmp/nlp-ms-615` a symbolic link to it, and nothing set but the name, the command printed (exit status 1, nothing written to `./tmp/nlp-ms-584/`):
```
cluster-identity: NLP_MS_TEST_KUBECONFIG (not set, so derived from NLP_MS_TEST_CLUSTER) must lie inside ./tmp/nlp-ms-615/ once symbolic links are followed: its directory resolves to <repo>/tmp/nlp-ms-584, which is not inside <repo>/tmp/nlp-ms-615, so a link leads out of the directory of the cluster, perhaps to the files of another (got NLP_MS_TEST_CLUSTER='nlp-ms-615' and no NLP_MS_TEST_KUBECONFIG, which gives './tmp/nlp-ms-615/kubeconfig-test.yaml'). Remove or repair what is on that path, or set NLP_MS_TEST_CLUSTER to another name.
```
With `./tmp/nlp-ms-615/kubeconfig-test.yaml` itself a symbolic link (to nothing), the message began `NLP_MS_TEST_KUBECONFIG (not set, so derived from NLP_MS_TEST_CLUSTER) must not be a symbolic link: it could lead to the kubeconfig of another cluster, which a run of this one would write over`. A path written in another letter case, `./TMP/nlp-ms-615/kubeconfig-test.yaml`, was refused too, although it names the cluster's own directory, because paths are compared as written (this Mac's volume is case-insensitive).

Accepted, with the first lines of the output checked: `NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-615/a/b/kubeconfig-test.yaml` for `nlp-ms-615`; the name `nlp-ms-sessions` (a longer name that contains a reserved name); `./kubeconfig-test.yaml` for the default cluster; and an empty `NLP_MS_TEST_KUBECONFIG`, which counts as not set.

**The contract** (design D2 and D3 of the OpenSpec change `make-test-cluster-identity-one-setting`, quoted):

> The kubeconfig of a cluster, set or derived, must belong to it: the library accepts it only where it can tell that it is the cluster's own

> An explicit kubeconfig is accepted only when it is (a) the file that would be derived (`./kubeconfig-test.yaml` for the default cluster, else `./tmp/<name>/kubeconfig-test.yaml`), or (b) a file named `kubeconfig-test.yaml` inside the cluster's directory `./tmp/<name>/`, at any depth (for the default cluster, `./tmp/nlp-ms-test/`, where its rendered Kind config already is).

> The default cluster's own file `./kubeconfig-test.yaml` is the one path that is not looked at [...]. It is today's file and the default must not change.

**The limits it states** (quoted, same design):

> The check is made once, when the settings are read, with what the library can see through builtins. It does not see a hard link that someone made inside the cluster's directory to the file of another cluster (it takes `ln`, a deliberate act, and seeing it needs the inode of every other cluster's file, which the library does not enumerate), a link made after the settings were read, or where a link at the default cluster's own file leads.

The design names three things the check does not see: a hard link made on purpose inside the cluster's directory, a link made after the settings were read, and where a link at the default cluster's own `./kubeconfig-test.yaml` leads. That file is accepted as it is, absent, a regular file or a link, so that a developer who keeps it as a link to the kubeconfig of a shared cluster keeps working. Unit tests run the cleanup and the teardown with stubbed tools and show that, for a link to an existing file, their `rm` removes the link and not the file it leads to; both look for the kubeconfig with `[[ -f || -L ]]`, so a link that leads nowhere is removed too (GitHub #681; a unit test shows it with stubs, and neither script was run against a real cluster), and both run under `set -e`, so an `rm` that fails ends them at that point. `kind` writes the file at the path it is given, and a write to a path follows a link, so a fresh run of the default cluster could write through a link that someone pointed at another cluster's kubeconfig; `kind` was not run against such a link. These limits belong to the check of the kubeconfig that the settings name. The caller's own `KUBECONFIG` is outside it (see [What the settings do not do](#what-the-settings-do-not-do)).

### What was run

Observations from one session on 2026-12-14, on one Mac (Docker with 6 CPUs and 16.48 GB of memory), with the checked-in runner of this branch. The run predates GitHub #655, so each cluster had five host ports, where it now has two. The runner ran under bash 5.3.20 and the teardown script under macOS `/bin/bash` 3.2.57. `kind` was v0.31.0 from the primary checkout's devbox profile with the local `kindest/node` v1.35.0 image (this branch's `devbox.json` pins 0.32.0, so the run did not use the pinned version). The commands unset the shell's proxy variables for the runner and appended the devbox `bin` directory to `PATH`. Before the first cluster was created, two idle checks 69 seconds apart found no container, no Kind cluster, no runner, `vitest` or `kind create` process, no container named `qdrant-test`, and all fifteen ports (the ten of the two clusters and the five defaults) free.

| Run | Cluster and arguments | Result | Time |
|-----|-----------------------|--------|------|
| 1 | `nlp-ms-615-b`, fresh, `--file tests/integration/infrastructure/infrastructure.test.ts` | 7 passed | 198 s |
| 2 | `nlp-ms-615`, fresh, `nlp-ms-615-b` up, `--file tests/integration/interfaces/malformed-request-target.test.ts` | 1 passed | 204 s |
| 3 | `nlp-ms-615`, `--skip-cluster --skip-build --file tests/integration/infrastructure/infrastructure.test.ts` | 7 passed | 1 s |
| 4 | `nlp-ms-615`, fresh again, the bare word `malformed-request-target` in place of `--file`, so the runner's own cleanup after a pass ran, `nlp-ms-615-b` up | 1 passed, then the cleanup | 206 s |

The teardowns of `nlp-ms-615` and of `nlp-ms-615-b` took 2 s each. In the recorded checks:

- Each container published its own five host ports (and a random loopback port for the Kubernetes API server), and none of 8180, 8443, 3100, 16686 or 4318 was a host port of either. A request to port 8180 got no answer (curl status 000).
- Each cluster had its own kubeconfig and context (`kind-nlp-ms-615`, `kind-nlp-ms-615-b`), and four image tags existed side by side: `nlp-ms-615:test`, `nlp-ms-615-agentic-tools:test`, `nlp-ms-615-b:test` and `nlp-ms-615-b-agentic-tools:test`. The default cluster's two tags had the same image ids before, during and after.
- `./tmp/nlp-ms-615/` and `./tmp/nlp-ms-615-b/` each held a `kind-test.yaml` (1764 and 1766 bytes, against 1761 for the committed file) and a `kubeconfig-test.yaml`. Each `kind-test.yaml` differs from the committed file in six lines, the `name:` line and the five `hostPort:` lines (the tester reported this for `nlp-ms-615-b`; rendering both files again with the library gave the same sizes and the same six lines). `./kubeconfig-test.yaml` did not exist in the recorded checks, and no container named like `nlp-ms-test` existed in them.
- The test sends three requests: a `GET //` and a `GET /healthz` with a Host header that carries the port 99999, both answered 400, then a plain `GET /healthz`, answered 200 (the test as it was then, behind ingress-nginx; Traefik passes `//` on as `/`, which answers 401). With both clusters up, the ingress access log of `nlp-ms-615` held those three request lines, and the log of `nlp-ms-615-b` held none of them, only `GET /api/v1/version` lines.
- After the teardown of `nlp-ms-615`, `--check-cluster` for it printed `No cluster named 'nlp-ms-615' found` (exit 1) and for `nlp-ms-615-b` it printed `Cluster is healthy` (exit 0). A second teardown of the gone name printed `Cluster nlp-ms-615 does not exist` and left `nlp-ms-615-b` as it was. After the last teardown no container, Kind cluster, `nlp-ms-615*` image or `./tmp/nlp-ms-615*` directory remained.
- A negative control: with no `NLP_MS_TEST_KUBECONFIG`, a hand-run vitest read `<repo>/kubeconfig-test.yaml`, which did not exist, and stopped with `Test kubeconfig not found` and 7 tests skipped.

**Not run:**

- A run on the default identity (`nlp-ms-test`) against a real cluster: the recorded run used two override names and never created `nlp-ms-test`.
- An override cluster beside a real `nlp-ms-test` cluster: a second named cluster stood in.
- Two runner invocations at the same time: the recorded invocations ran one after the other (the clusters ran together).
- A third node: PR #650 reports a limit of 128 inotify instances, which was not verified here. Two nodes ran together without an inotify or port error.
- The runner with a real cluster under macOS `/bin/bash` 3.2.57. Its `--print-cluster-identity` output matched under both bash versions, and the unit tests run the runner with stubbed tools under both.
- `kind` creating a missing kubeconfig directory: the runner made `./tmp/<name>/` itself before `kind create`.
- A busy port, a test file that needs a real AI key, `npm run test:integration:server` on an override cluster (exercised by unit tests with stubbed tools only), and the runner's delete before a create with a `KUBECONFIG` that names a real kubeconfig, against a real cluster (the call is checked with a stub of `kind`, and `kind` itself was run only for a cluster that does not exist: [The delete and the kubeconfig](#the-delete-and-the-kubeconfig)).

### The delete and the kubeconfig

Every `kind delete cluster` that the integration runner and `teardown-cluster.sh` make passes the cluster's own kubeconfig as `--kubeconfig`, so none of them edits the file that the caller's `KUBECONFIG` (or `~/.kube/config`) names (GitHub #672). That is the delete before a fresh create, the cleanup after a passing run and `teardown-cluster.sh`, the last two in both of their attempts (the second repeats the delete when the first failed). `tests/unit/ci/kind-delete-kubeconfig.test.ts` runs the three with a stub of `kind` and a `KUBECONFIG` that names a scratch file, for the default name and for another, and fails on a delete that has no `--kubeconfig` of the cluster.

What the cleanup after a passing run reports and removes (GitHub #681): the runner logs `✅ Kind cluster deleted` and `✅ Docker test images removed` only when `kind delete` (after its second attempt) and both `docker rmi` calls exited 0. A delete, an image or a listing of the clusters that failed is logged as `⚠️  Could not delete Kind cluster <name>`, `⚠️  Failed to remove Docker test image <image>` or `⚠️  Could not list the Kind clusters: <name> was not checked and may still exist`, the closing line says that not everything was removed and names `teardown-cluster.sh`, and the run still exits 0, because the tests passed (`teardown-cluster.sh` reported a failed delete and a failed `docker rmi` already; its own `kind get clusters` that fails is still read as "the cluster does not exist", unchanged). Both scripts remove a kubeconfig that is a symbolic link whatever it leads to, so a `./kubeconfig-test.yaml` link that leads nowhere does not survive a cleanup or a teardown; a link to a file that exists is removed as a link and the file stays. A directory at that path is left alone, as before. `tests/unit/ci/cleanup-reporting.test.ts` runs the runner's final `if` chain and the teardown with stubs of `kind` and `docker` that exit non-zero and with such links in a scratch directory. It was not run against a real cluster or a real image.

Recorded on 2026-12-17: the runner's final `if` chain, run in a scratch directory with recording stubs of `kind` and `docker` first on `PATH` (`kind delete` and `docker rmi` exiting 1, `kind get clusters` listing `nlp-ms-test`) and a `./kubeconfig-test.yaml` link to a file that does not exist. The link was gone afterwards, `kind delete` was called twice, both images were tried, and the exit status was 0:
```
[INFO] 🎉 All integration tests passed!
[INFO] Cleaning up test cluster and resources...
[INFO] Deleting Kind cluster...
[WARN] ⚠️  Could not delete Kind cluster nlp-ms-test
[INFO] Removing test kubeconfig...
[INFO] ✅ Test kubeconfig removed
[INFO] Cleaning up Docker test images...
[WARN] ⚠️  Failed to remove Docker test image nlp-ms-test:test
[WARN] ⚠️  Failed to remove Docker test image nlp-ms-test-agentic-tools:test
[WARN] All tests passed, but not everything was removed (see the warnings above).
[WARN] Remove what is left with './tests/integration/infrastructure/teardown-cluster.sh'.
```
(The `[INFO]`/`[WARN]` prefixes are the unit test's stand-ins for the runner's `log_info` and `log_warn`, whose own formatting differs.)

Not covered, because they are not the runner or the teardown script: `nlp.nu` `main destroy`, which runs `kind delete cluster --name nlp-ms-test`, and the generic Kind destroy in `scripts/kubernetes.nu` (`main destroy kubernetes kind --name <name>`, which `main destroy` runs for `nlp-ms-dev`). Both pass no `--kubeconfig`, so a user who runs either of them for a test cluster still has the kubeconfig that `KUBECONFIG` names edited (read from the scripts, not run).

What `kind` does with the file, run on 2026-12-17 with `kind` v0.32.0 (the version `devbox.json` pins), in an empty environment with a scratch `HOME`, for `--name nlp-ms-672-does-not-exist` (no such cluster existed: `kind get clusters` printed `No kind clusters found.`), a scratch kubeconfig under `./tmp` as `--kubeconfig`, and `KUBECONFIG` naming another scratch file:

- A file that held an entry for another cluster only was left as it was (same checksum and modification time). The call printed `Deleting cluster "nlp-ms-672-does-not-exist" ...` and exited 0.
- A file that held an entry for that cluster (five lines) lost it: the file was rewritten and no line named the cluster. Exit 0.
- A path with no file, in a directory that existed, got no file. Exit 0. A path in a directory that did not exist got that directory, empty, and no file. Exit 0.
- The file that `KUBECONFIG` named had the same checksum and modification time after all four calls: the flag takes the place of `KUBECONFIG`.

Read from the source of `kind` v0.31.0 and v0.32.0 (`pkg/cluster/internal/delete/delete.go`, not run against a real cluster): the nodes are deleted even when the kubeconfig cannot be updated, and the error of the kubeconfig is returned after that. This is why the second attempt names the same kubeconfig and is not removed: it can repeat a deletion of the nodes that failed, and it must not edit another file.

Not run: a delete of a cluster that exists (no cluster was created for this check, and the shared test cluster was not touched), so what the flag changes for the nodes of a real cluster comes from the source above.

### What the settings do not do

- **A fresh run with the default name replaces the cluster of that name unless a live run is recorded as using it** ([A cluster in use is not deleted](#a-cluster-in-use-is-not-deleted), which lists what is not seen). Use a name of your own; do not use `nlp-ms-test` while someone else may hold the default cluster.
- **Two runs in one worktree still share `./tmp/integration-full.log`, `./tmp/sessions/`, `dist/` and the `npm pack` tarball** (a design non-goal). Side by side means different worktrees.
- **A hand-run vitest does not read the library.** `tests/integration/setup.ts` and `vitest.integration.config.ts` read `NLP_MS_TEST_KUBECONFIG`, and the ingress URL fallback in `tests/integration/helpers/http-client.ts` follows `NLP_MS_TEST_INGRESS_PORT` (default 8180), without the checks above. The tests' own checks of the file name `kubeconfig-test.yaml` still apply.
- **`nlp.nu` `main destroy` knows no other test cluster.** It names the dev cluster `nlp-ms-dev` and the default test cluster `nlp-ms-test` (read from `nlp.nu`, not run). Its `kind delete cluster --name nlp-ms-test` passes no `--kubeconfig` either, so it edits the kubeconfig that `KUBECONFIG` names (the runner and the teardown script are covered by [The delete and the kubeconfig](#the-delete-and-the-kubeconfig); `nlp.nu` is not, and neither is the generic Kind destroy in `scripts/kubernetes.nu` that it calls).

---

## CI/CD Integration

Integration tests already run automatically on every pull request via **`.github/workflows/ci.yml`** — split across a matrix of jobs (`version`, `intent-resolution-a` to `-f`, `intent-edge-cases`, `ai-stub`, grouped base tests, etc.), each invoking `run-integration-tests.sh` with bare positional test-file arguments rather than the local dev `--batch` names (the exceptions run one batch each: the six `intent-resolution-a` to `-f` shard jobs, which run `--batch intent-a` to `--batch intent-f`, `dispatch-spent-nonce-restart` (`--batch spent-nonce`), `multi-replica-mcp-and-nonce` (`--batch multi-replica`), `per-caller-authentication` (`--batch per-caller`), and the `ai-stub` job, which runs `--batch ai-stub` with `AI_STUB=true` so the runner deploys the [deterministic AI provider stub](../../tests/integration/README.md#deterministic-ai-provider-stub)). See `tests/integration/README.md`'s CI/CD Integration section for the current matrix and invocation pattern.

---

## Additional Resources

- **Integration Testing Standards**: `tests/integration/CLAUDE.md`
- **Cluster identity (the one file that holds the settings, defaults and rules)**: `tests/integration/infrastructure/cluster-identity.sh`
- **PRD**: `prds/done/111-integration-testing.md`
- **Test Examples**: `tests/integration/tools/*.test.ts`

