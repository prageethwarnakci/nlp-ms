# Dev and Test Environments

**The environment variables and how the server picks its AI provider, the dev and test cluster details, deploying the dev cluster, rebuilding its image, and the NLP curl commands.**

Moved from `AGENTS.md` (GitHub issue #387), which links here: Codex loads only
the first 32,768 bytes of `AGENTS.md`, so reference material lives in `docs/`.
This doc says how things are set up. When one of them fails (a deploy, a CI
job, a stale key), the symptom, cause and fix are in
[Troubleshooting](../troubleshooting.md), and the entries below link to them.

## Environment

```bash
# AI provider for chat and reasoning (see "AI provider selection" below)
export AI_PROVIDER=deepseek           # anthropic, openai, google, xai, deepseek, copilot, ...
export AI_MODEL=deepseek-v4-flash     # a model of that provider
export AI_PROVIDER_KEY=sk-...         # that provider's key
export AI_PROVIDER_BASE_URL=          # optional: another endpoint for that provider

# Embeddings for the knowledge base (not an AI provider key)
export OPENAI_API_KEY=sk-proj-...     # or EMBEDDINGS_API_KEY with EMBEDDINGS_BASE_URL

# Optional
export ANTHROPIC_API_KEY=sk-ant-...   # the AI key only when AI_PROVIDER is unset or an Anthropic provider
export DEBUG_NLP_MS=true              # Debug logging to tmp/
export KUBECONFIG=/path/to/kubeconfig
```

`cp .env.example .env` gives a template with these variables. The deploy and
test scripts read the shell's environment, not `.env`, so load it first:
`set -a && source .env && set +a`. Without `OPENAI_API_KEY`, see
[Embeddings without `OPENAI_API_KEY`](../troubleshooting.md#embeddings-without-openai_api_key-github-issue-302).

### AI provider selection

The server picks its provider in `AIProviderFactory.createFromEnv`
(`src/core/ai-provider-factory.ts`):

1. A base URL on `openrouter.ai` (`CUSTOM_LLM_BASE_URL`, else `AI_PROVIDER_BASE_URL`) selects `openrouter`.
2. Otherwise `AI_PROVIDER`, when set, always wins, whatever `ANTHROPIC_API_KEY` holds. So `ANTHROPIC_API_KEY` can stay set in your shell for another tool (for example Claude Code pointed at a local Copilot proxy) without changing this app's provider.
3. Otherwise the provider is `anthropic`. With `ANTHROPIC_API_KEY` set, that is the zero-config quick start.

`AI_PROVIDER` takes `host` (the factory's own case) or one of the cases of
`initializeModel` in `src/core/providers/vercel-provider.ts`: `anthropic`,
`anthropic_opus`, `anthropic_haiku`, `openai`, `google`, `google_flash`,
`kimi`, `kimi_thinking`, `xai`, `amazon_bedrock`, `openrouter`, `deepseek`,
`custom` and `copilot`.

The key is `AI_PROVIDER_KEY` for every provider, with these exceptions:
`host` needs no key (it hands generation to the MCP client by sampling); the
three Anthropic names (`anthropic`, `anthropic_opus`, `anthropic_haiku`) read
`ANTHROPIC_API_KEY` first; `amazon_bedrock` uses the AWS credential chain;
`copilot` falls back to `GITHUB_COPILOT_TOKEN` and then to `GH_TOKEN` or
`GITHUB_TOKEN`. A provider's own key name (`OPENAI_API_KEY` for `openai`,
`DEEPSEEK_API_KEY` for `deepseek`, ...) is a legacy fallback for that provider
only: it never selects a provider. `ANTHROPIC_API_KEY` is read only for an
Anthropic provider. When the selected provider finds no key, the server starts
without AI, and the tools that need no AI still work. That is the server's rule:
the dev deploy and the test runner are stricter, and ask for `AI_PROVIDER_KEY`
for `host` and `amazon_bedrock` (see below).

`AI_MODEL` wins when set. Otherwise the three Anthropic names all use
`claude-3-5-haiku` (not their own `CURRENT_MODELS` entries; GitHub issue #418), and every other
provider uses its entry in `CURRENT_MODELS` (`src/core/model-config.ts`).
`deepseek` without `AI_PROVIDER_BASE_URL` calls `https://api.deepseek.com/v1`
(`src/core/providers/vercel-provider.ts`).

What the server picked for each environment, from `createFromEnv` in the built
`dist/` (run on 2026-12-05 with an empty environment plus the variables shown):

| Variables set | Provider | Model |
|---|---|---|
| `AI_PROVIDER=deepseek`, `AI_PROVIDER_KEY`, `ANTHROPIC_API_KEY` | `deepseek` | `deepseek-v4-flash` |
| `ANTHROPIC_API_KEY` only | `anthropic` | `claude-3-5-haiku` |
| `AI_PROVIDER_KEY` only | `anthropic` | `claude-3-5-haiku` |
| `AI_PROVIDER=anthropic_opus`, `AI_PROVIDER_KEY` | `anthropic_opus` | `claude-3-5-haiku` |
| `AI_PROVIDER=openai`, `OPENAI_API_KEY` | `openai` | `gpt-5.1-codex` |
| `AI_PROVIDER=host` | `host` (`HostProvider`) | `host` |
| `AI_PROVIDER=deepseek`, `ANTHROPIC_API_KEY` | none (`NoOpAIProvider`) | none |
| `OPENAI_API_KEY` only | none (`NoOpAIProvider`) | none |
| nothing | none (`NoOpAIProvider`) | none |

Without a provider the server writes this to stderr:

```text
INFO: AI_PROVIDER_KEY not configured. AI features will be unavailable. Tools that don't require AI (prompts, project-setup) will still work.
```

The scripts are stricter than the server:
- `npm run dev:deploy` (`scripts/deploy-dev-complete.sh`): with `ANTHROPIC_API_KEY` set and `AI_PROVIDER` unset or an Anthropic provider (and no `openrouter.ai` `AI_PROVIDER_BASE_URL`), `AI_PROVIDER` defaults to `anthropic` and `AI_MODEL` to `claude-3-5-haiku`, and nothing else is checked. Otherwise it stops unless `AI_PROVIDER`, `AI_MODEL` and `AI_PROVIDER_KEY` (or, for `openai`, `OPENAI_API_KEY`) are all set. So `AI_PROVIDER` unset with only `AI_PROVIDER_KEY` stops here, although the server would run as `anthropic`: the deploy passes `AI_PROVIDER` to the chart explicitly.
- The integration-test runner (`tests/integration/infrastructure/run-integration-tests.sh`) needs `AI_PROVIDER` and `AI_MODEL` when it deploys nlp-ms; with `--skip-cluster` it reuses the deployed release and checks neither. Its environment check takes `AI_PROVIDER_KEY` (or `OPENAI_API_KEY` for `openai`), or `ANTHROPIC_API_KEY` when `AI_PROVIDER` is unset or an Anthropic provider (and the base URL is not on `openrouter.ai`). `AI_PROVIDER` unset with only `AI_PROVIDER_KEY` passes that check, as the server would run it.

Both scripts take `ANTHROPIC_API_KEY` as the AI key only where the server reads it:
`AI_PROVIDER` unset, or one of `anthropic`, `anthropic_opus` and `anthropic_haiku`.
For any other provider (`AI_PROVIDER=deepseek` with only `ANTHROPIC_API_KEY`, say) they
stop with a message that names `AI_PROVIDER_KEY`, because the server would start
without AI (see the table above; GitHub issue #419). The one other key they accept is
`OPENAI_API_KEY` for `AI_PROVIDER=openai`: the factory falls back to it, and the chart
passes the server `AI_PROVIDER_KEY`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` only, so
`DEEPSEEK_API_KEY` and the other legacy keys never reach a deployed server.

An `openrouter.ai` `AI_PROVIDER_BASE_URL` makes the server use `openrouter`, which
reads only `AI_PROVIDER_KEY`, so both scripts then require `AI_PROVIDER_KEY` whatever
`AI_PROVIDER` says. (The server also reads `CUSTOM_LLM_BASE_URL`, but neither script
passes it to the server, so they look at `AI_PROVIDER_BASE_URL` only.)

Two providers the server needs no key for, `host` and `amazon_bedrock`, need
`AI_PROVIDER_KEY` in both scripts: since issue #419 neither script lets
`ANTHROPIC_API_KEY` stand in for it, and without it they stop. The server ignores
the key for these two, so any dummy value passes. `copilot` needs a real
`AI_PROVIDER_KEY`: the chart passes the server none of its fallbacks
(`GITHUB_COPILOT_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`). Set `AI_PROVIDER_KEY` for any
other provider.

## Dev Environment

| Detail | Value |
|--------|-------|
| Kind cluster name | `nlp-ms-dev` (reserves `nlp-ms` for a future prod cluster — see note below) |
| Kubeconfig | `./kubeconfig-nlp-ms-dev.yaml` (still `./kubeconfig-nlp-ms.yaml` on a pre-2026-07-24 cluster — see note below) |
| Ingress URL | `http://nlp-ms.127.0.0.1.nip.io` (port 80, direct Kind mapping) |
| Auth token | `my-secret-token` (Bearer, from `nlp-ms-secrets` secret in `nlp-ms` namespace) |
| IC-MS stub | `stub-ic-ms.stub-services.svc.cluster.local:3000` (in-cluster) |
| ID-MS stub | `stub-id-ms.stub-services.svc.cluster.local:3001` (in-cluster) |
| Dispatch token secret | Random: `npm run dev:deploy` generates it (`openssl rand -hex 32`) the first time and keeps the one in the `nlp-ms-secrets` secret on later runs, so a redeploy does not invalidate issued tokens and verdicts (it replaces the old `my-secret-token`, once, and restarts the `nlp-ms` deployment so the running server signs with the new value: it reads the secret when its pod starts; the same restart happens when `NLP_MS_DISPATCH_TOKEN_SECRET` differs from the cluster's value, and when the `nlp-ms-secrets` secret held no dispatch secret but the deployment already exists). The restart is recorded in the cluster: the script writes the annotation `nlp-ms.dev/restart-pending=true` on `nlp-ms-secrets` together with the new value and removes it after a successful restart, so a run that stops in between (a failed Helm upgrade, Ctrl-C, a killed or hung-up run, a failed restart) does not lose it: it prints `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms`, and the next `dev:deploy` restarts the deployment. If the script cannot read the secret from the cluster (API error, not a missing secret), it stops instead of generating a new one. Set `NLP_MS_DISPATCH_TOKEN_SECRET` to choose it. Read it with `kubectl --namespace nlp-ms get secret nlp-ms-secrets -o jsonpath='{.data.dispatch-token-secret}' \| base64 -d`. Wired into `DISPATCH_TOKEN_SECRET`. `nlp.nu` (`main setup`, `main apply nlp-ms`) follows the same rules (GitHub issue #500): `--dispatch-token-secret`, then `NLP_MS_DISPATCH_TOKEN_SECRET`, then the value already in the cluster's `nlp-ms-secrets` (kept, unless it is the old `my-secret-token` or `dev-dispatch-secret`, which are replaced), else a generated `openssl rand -hex 32`; it restarts the `nlp-ms` deployment after the Helm upgrade when the value changed, with the same `nlp-ms.dev/restart-pending` annotation, and it stops when it cannot read the secret from the cluster. A re-run of `nlp.nu` no longer writes a constant back over the generated value. Both scripts write the Secret without putting any value in `kubectl`'s arguments |
| IC/ID bearer token | `my-secret-token` (Bearer, from `nlp-ms-secrets` secret — wired into `IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN`) |

**Cluster rename: script fixed 2026-07-24, physical swap still pending.**
`nlp.nu`'s `main setup`/`main destroy`/`main redeploy` now create, load
images into, and destroy a cluster named `nlp-ms-dev` by default (previously
they hardcoded `nlp-ms`, colliding with the name reserved for a future prod
cluster). Any *fresh* `nlp.nu main setup` run from here on gets the correct
name automatically — no manual `--name` overrides needed.

However, `kind` clusters can't be renamed in place, only deleted and
recreated, and doing that to the cluster that's currently running would wipe
all existing dev-cluster state (ingested KB data, deployed images). So if a
cluster created *before* 2026-07-24 is still running locally, it is still
literally named `nlp-ms` (node shows as `nlp-ms-control-plane`) until someone
deliberately tears it down and re-runs `nlp.nu main setup` (or
`deploy-dev-complete.sh`) to pick up the new name. Check which one you have
with `kind get clusters`; if it prints `nlp-ms` rather than `nlp-ms-dev`,
use `--name nlp-ms` / `./kubeconfig-nlp-ms.yaml` against it until you choose
to recreate it.

### Rebuilding the local image

`npm run dev:deploy` never builds `nlp-ms-dev-local:latest`
itself — it only assumes the image already exists and is current. After any
source change, rebuild and reload it before redeploying, or the cluster keeps
running stale code silently (confirmed 2026-07-15: the image had been running
the pre-rename `@vfarcic/dot-ai` package for an entire session's worth of
otherwise-correct-looking work, because nothing had rebuilt it):
```bash
# Pick your cluster (`kind get clusters`). nlp-ms-dev:
CLUSTER_NAME=nlp-ms-dev KUBECONFIG_FILE=./kubeconfig-nlp-ms-dev.yaml
# nlp-ms, created before 2026-07-24 (see the note above): use this line instead
# CLUSTER_NAME=nlp-ms KUBECONFIG_FILE=./kubeconfig-nlp-ms.yaml

rm -f prageethw-nlp-ms-*.tgz
npm run build
npm pack
docker build --file Dockerfile --tag nlp-ms-dev-local:latest .
kind load docker-image nlp-ms-dev-local:latest --name "$CLUSTER_NAME"
npm run dev:deploy -- --kubeconfig "$KUBECONFIG_FILE"
kubectl --kubeconfig "$KUBECONFIG_FILE" rollout restart deployment/nlp-ms --namespace nlp-ms
```
The last line is needed because `dev:deploy` deploys the same `:latest` tag
with `pullPolicy: Never`, and the chart puts no checksum annotation on the pod.
When nothing else in the release changed, Helm's upgrade leaves the running pod
on the old image. `nlp.nu`'s `main redeploy` ends with the same restart.

On 2026-12-05 the `rm`, `npm run build`, `npm pack` and `docker build` lines
ran as written (with a scratch image tag):
`npm pack` wrote `prageethw-nlp-ms-1.0.0.tgz`, and the image built from it
holds `@prageethw`, `corepack` and `npm` in `/usr/local/lib/node_modules/`. The
`kind load`, `dev:deploy` and `kubectl` lines need a kind cluster and were not
run then. If `kind load` fails, see
[`kind load` fails on containerd v4](../troubleshooting.md#kind-load-fails-on-containerd-v4-2026-07-29).

A stale image is easy to miss because application-level tests (unit tests,
anything not going through this image) stay green regardless — verify by
`kubectl exec`-ing into the running pod and checking
`/usr/local/lib/node_modules/` for `@prageethw` (current) vs `@vfarcic`
(stale, pre-rename).

### NLP curl commands

`submit` is the caller's choice, not something to default in examples: omit
it to submit straight away (the API default is `true` unless the intent text
itself says "draft"), or pass `"submit": false` explicitly to force a draft.
Don't copy the draft variant unless the user actually asked for a draft.

```bash
# Resolve — submits immediately (default; omit "submit" entirely)
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"intent": "create a load balancer in Sydney"}' | jq .

# Resolve — explicit draft (only when the user wants one)
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"intent": "create a load balancer in Sydney", "submit": false}' | jq .

# Query KB
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"query": "what service types are available for load balancers?"}' | jq .

# Dispatch
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"resolveResult": <from /resolutions>, "confirmationToken": "<from resolveResult.dispatch.confirmationToken>", "dryRun": true}' | jq .
```

## Test Environment

| Detail | Value |
|--------|-------|
| Kind cluster name | `nlp-ms-test` |
| Kubeconfig | `./kubeconfig-test.yaml` |
| Ingress URL | `http://nlp-ms.127.0.0.1.nip.io:8180` (port 8180 — Kind hostPort mapping) |
| Auth token | `test-auth-token-integration` (Bearer, env: `NLP_MS_AUTH_TOKEN`) |
| IC-MS stub | `stub-ic-ms.stub-services.svc.cluster.local:3000` (in-cluster) |
| ID-MS stub | `stub-id-ms.stub-services.svc.cluster.local:3001` (in-cluster) |
| Dispatch token secret | `integration-test-dispatch-secret` |
| IC/ID bearer token | `integration-test-bearer` |

## Dev Cluster Deployment

**Deploy complete dev environment (nlp-ms + stubs for M3 testing):**

```bash
# Set required env vars (or load .env: set -a && source .env && set +a)
export AI_PROVIDER=deepseek
export AI_MODEL=deepseek-v4-flash
export AI_PROVIDER_KEY=sk-...
export OPENAI_API_KEY=sk-proj-...

# Deploy everything with one command
npm run dev:deploy -- --kubeconfig ~/.kube/config

# Or use the script directly
./scripts/deploy-dev-complete.sh --kubeconfig ~/.kube/config
```

The script checks the provider variables as
[AI provider selection](#ai-provider-selection) describes, then picks the
embeddings key (see
[Embeddings without `OPENAI_API_KEY`](../troubleshooting.md#embeddings-without-openai_api_key-github-issue-302)).

**Cleanup:**
```bash
npm run dev:teardown
```

**Keep CI credentials in sync with what you're using locally:**
```bash
# Sync AI_PROVIDER, AI_MODEL, AI_PROVIDER_BASE_URL (repo variables) and
# AI_PROVIDER_KEY, OPENAI_API_KEY, GITHUB_TOKEN (repo secrets) to CI in one
# shot, whenever you rotate one
./scripts/sync-ci-secrets.sh

# Or fold it into the dev deploy itself
./scripts/deploy-dev-complete.sh --kubeconfig ~/.kube/config --sync-ci-secrets
```
CI secrets are static copies — nothing in GitHub Actions watches your
local env for changes, so a rotated token (PAT expiry, `gh auth login`
re-run, key rotation) needs an explicit re-sync or CI starts failing
with an auth error until you do.

**When the deploy or CI fails**, see [Troubleshooting](../troubleshooting.md):
- CI's `version` batch fails on `aiProvider.connected: false`, or several batches fail on `"Error during investigation: Forbidden"`: a stale `AI_PROVIDER_KEY`, under [Known Patterns](../troubleshooting.md#known-patterns).
- `nlp-ms-secrets` disappears, or the redeploy stops on the KB-sync hook: [`nlp-ms-secrets` disappears](../troubleshooting.md#nlp-ms-secrets-disappears-or-the-deploy-stops-on-the-kb-sync-hook) and [An empty KB, or a deploy that stops on the KB-sync hook](../troubleshooting.md#an-empty-kb-or-a-deploy-that-stops-on-the-kb-sync-hook-github-issue-329).
- `kind load` fails: [`kind load` fails on containerd v4](../troubleshooting.md#kind-load-fails-on-containerd-v4-2026-07-29).
