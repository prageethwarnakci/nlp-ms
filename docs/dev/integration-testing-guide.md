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
- Creates a Kind cluster named `nlp-ms-test` (unless `--skip-cluster` is passed and one already exists)
- Installs CloudNativePG operator (PostgreSQL) and Kyverno policy engine (unless `SKIP_CNPG`/`SKIP_KYVERNO` are set)
- Deploys Qdrant as a Kubernetes `Deployment` **inside the cluster** (not a standalone Docker container)
- Generates `kubeconfig-test.yaml` in the project root
- Builds the project and runs all batches

See `tests/integration/README.md` for the full command reference (batches, flags, speed tiers) — this guide covers prerequisites and the day-to-day dev loop.

**Time:** varies by batch selection and whether the cluster/build are reused — a fresh full run takes considerably longer than a `--skip-cluster --skip-build` rerun.

---

### 2. (Optional) Start the REST API Server Standalone

`npm run test:integration` deploys nlp-ms into the test cluster and talks to it there, so you don't need this for a normal test run. `npm run test:integration:server` (`tests/integration/infrastructure/start-local-server.sh`) runs nlp-ms on the host instead: port 3456, against the test cluster (`kubeconfig-test.yaml`), with the build in `dist/`. It's useful when you want to call the server yourself (e.g. with `curl`), dispatches included, without running the suite.

**What a dispatch needs:**

| Variable | Where it comes from |
|----------|---------------------|
| `DISPATCH_TOKEN_SECRET` | Your environment only; it is never written in the repository. nlp-ms signs dispatch verdicts and confirmation tokens with it and dispatches nothing without it, so the script refuses to start when it is unset. Any random value works locally. |
| `IC_MS_BASE_URL`, `ID_MS_BASE_URL` | Your environment, or `http://localhost:3000` and `http://localhost:3001`: the local IC-MS and ID-MS stubs started below. |
| `IC_MS_BEARER_TOKEN` (and `ID_MS_BEARER_TOKEN`, if ID-MS needs its own) | Your environment. The IC-MS stub refuses a create that has no bearer token and accepts any value. The script warns when `IC_MS_BEARER_TOKEN` is unset. |
| `NLP_MS_LOCAL_PORT` | Optional. The server's port, 3456 by default. A `PORT` in your environment is not used. |

AI provider keys and every other setting also come from your environment.

```bash
npm run build

# The IC-MS and ID-MS stubs the test cluster runs, on their default ports
PORT=3000 node tests/integration/infrastructure/stub-ic-ms-server.js &
node tests/integration/infrastructure/stub-id-ms-server.js &

export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"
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
  -H 'Content-Type: application/json' -d '{"intent":"list intents"}' \
  | jq '{resolveResult: .data.result}' \
  | curl -s -X POST http://localhost:3456/api/v1/nlp/dispatches \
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

### Check Qdrant Database

Qdrant runs as a Kubernetes `Deployment` inside the test cluster (not a standalone Docker container), reachable from the host at `http://localhost:6335` (the test config's port — the dev cluster's Qdrant, if you have one running separately, defaults to `6333`, so don't confuse the two):

```bash
curl http://localhost:6335/collections
```

### Common Issues

**Port 3456 already in use:**
```bash
lsof -ti:3456 | xargs kill -9
npm run test:integration:server &   # DISPATCH_TOKEN_SECRET must still be set (see step 2)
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
- Only teardown when done with feature: `./tests/integration/infrastructure/teardown-cluster.sh`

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

---

## CI/CD Integration

Integration tests already run automatically on every pull request via **`.github/workflows/ci.yml`** — split across a matrix of jobs (`version`, `intent-resolution-a|b|c`, `intent-edge-cases`, `ai-stub`, grouped base tests, etc.), each invoking `run-integration-tests.sh` with bare positional test-file arguments rather than the local dev `--batch` names (there are two exceptions: the three `intent-resolution-a|b|c` shard jobs, which run `--batch intent-a|b|c`, and the `ai-stub` job, which runs `--batch ai-stub` with `AI_STUB=true` so the runner deploys the [deterministic AI provider stub](../../tests/integration/README.md#deterministic-ai-provider-stub)). See `tests/integration/README.md`'s CI/CD Integration section for the current matrix and invocation pattern.

---

## Additional Resources

- **Integration Testing Standards**: `tests/integration/CLAUDE.md`
- **PRD**: `prds/done/111-integration-testing.md`
- **Test Examples**: `tests/integration/tools/*.test.ts`

