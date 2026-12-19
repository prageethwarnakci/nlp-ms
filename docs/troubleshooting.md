# Troubleshooting

**Symptoms, causes and fixes for CI, the dev cluster and integration tests.**

The environment variables and AI provider selection, the dev and test cluster
tables, deploying the dev cluster, rebuilding its image and the NLP curl
commands are in [Dev and Test Environments](dev/dev-environment.md).

## CI Failure Triage

**MANDATORY: never classify a CI test failure without first reproducing it locally.**
Reading logs is necessary but not sufficient — a failure's error text can match a pattern while still needing a real local run to confirm the actual cause.

**How to apply:**
1. Get the job's actual current status (`gh run view <id> --json jobs`)
2. Start reproducing that specific test locally with `--file`/`--test` flags (in parallel with the still-in-progress CI job)
3. Only after that real local run do you classify:
   - **Transient/non-deterministic** (retry succeeds, or prior docs show "retry fixed it") — retry, don't chase a fix
   - **Deterministic external fault** (fails same way on retry, credential stale) — remediate (e.g., `scripts/sync-ci-secrets.sh`)
   - **Real code regression** — fix the code
   - **Local-environment-only gap** (e.g., uninitialized submodule) — fix local setup

**CI automatic retry (for transient AI-provider failures):**
Every `integration-test` matrix job greps the run log for `"Error during investigation"`, `"API error:"`, or `"sampling error"`, and reruns the failed test file once (with `--rerun-failed --skip-cluster --skip-build`) if found. Three signatures checked because multiple call paths wrap AI SDK errors differently. A failure without any signature (genuine assertion/logic bug) is NOT retried.

### Known Patterns

**`aiProvider.connected: false` / `version` batch test fails**
- Symptom: the `version` batch's "should return comprehensive system status with correct structure" test fails with an assertion diff showing `system.aiProvider.connected: false`, `keyConfigured: false`, `summary.overall: "degraded"` (expected `"healthy"`), and the `ai-recommendations` capability missing from `summary.capabilities`, while every other batch in the same run passes
- Root: the CI `AI_PROVIDER_KEY` secret (a Copilot `gho_` token when `AI_PROVIDER=copilot`) went stale between syncs. These tokens don't live as long as a rotated PAT: one went stale in well under 24h (last sync 2026-07-19T12:03 UTC, CI run failed by 2026-07-20T05:16 UTC), so this can happen without an explicit local rotation
- Fix: re-run `./scripts/sync-ci-secrets.sh` (it refreshes from whatever Copilot token is currently valid in your shell) and re-run the failed job:
  ```bash
  ./scripts/sync-ci-secrets.sh
  gh run rerun <run-id> --failed
  ```
  No code change needed: the job went green on rerun with no other changes

**`version` batch + 3 other batches fail with `dispatch.ready: false` / `"Error during investigation: Forbidden"`**
- Symptom (2026-07-27): four `integration-test` jobs in the same run (`base-group-1`, `intent-edge-cases`, `intent-resolution` and `audit-trail-e2e`) fail together. `version`'s own diagnostic output shows `aiProvider.connected: false, keyConfigured: false`; the other three fail on assertions like `expected false to be true` for `dispatch.ready`, or on content diffs containing `"AI resolution failed (Error during investigation: Forbidden)"`. Unlike the entry above (one batch, fixed by one token refresh), this cascade did not clear on a resync
- Root: CI was pinned to `AI_PROVIDER=copilot` with a stale `AI_PROVIDER_KEY` (`gho_` token)
- Fix: switch CI's provider to `deepseek` (the local default, see `.env`) instead of depending on a Copilot token staying fresh. The switch also wired `AI_PROVIDER_BASE_URL` through the `integration-test` matrix env block of `.github/workflows/ci.yml` and through `scripts/sync-ci-secrets.sh`, so CI calls the same deepseek endpoint as your `.env` (without it, deepseek calls `https://api.deepseek.com/v1`; see [AI provider selection](dev/dev-environment.md#ai-provider-selection)):
  ```bash
  # .github/workflows/ci.yml, integration-test matrix env block:
  #   AI_PROVIDER_BASE_URL: ${{ vars.AI_PROVIDER_BASE_URL }}
  # scripts/sync-ci-secrets.sh: sync_variable "AI_PROVIDER_BASE_URL" "${AI_PROVIDER_BASE_URL:-}"

  set -a && source .env && set +a && ./scripts/sync-ci-secrets.sh
  ```
  A full CI run went green after the fix; the run before it failed on the same four jobs. The fix is CI-only: GitHub-hosted runners are not behind the corporate proxy that causes a separate, still-open, intermittent deepseek 403 on the *local* dev cluster, and this fix does not touch that

**`integration-test (intent-resolution-a)` to `(intent-resolution-f)` (the single `intent-resolution` job until it was split into shards: three, then six) / `(intent-edge-cases)` killed mid-cleanup by step timeout despite all tests passing**
- Root: 70-minute step timeout too tight for 64.87-minute test run
- Fix: bumped timeouts (job-level 75→95, step-level 70→90)
- Now: the job and step timeouts in `.github/workflows/ci.yml` are keyed by `matrix.name`: 240 (job) and 150 (step) for the six shards, 180 and 90 for every other job. A new shard must be added to both expressions (and to both `SKIP_CNPG` expressions); `tests/unit/ci/ai-integration-shards.test.ts` fails if it is not.

**A knowledge-base setup fails in `beforeAll` with `Knowledge base delete-all (DELETE /api/v1/knowledge) did not succeed` (before GitHub issue #371: a `409 DUPLICATE_URI` from the first ingest)**
- Root (#371): the delete-all failed and the setup ignored its response, so the old documents stayed and the first ingest reported `DUPLICATE_URI`. In run 47486875812 (`intent-resolution-c`) the server logged `DeleteAll knowledge base operation failed` with `fetch failed`, thrown in `getKnowledgeBaseChunkCount` from the plugin's `collection_stats` answer, not from `PluginClient`. So the connection that failed was the plugin's own call to Qdrant
- Why that call can fail: Qdrant v1.15.5 sends no `Keep-Alive` header and closed an idle connection after 4682 ms in a local probe, while `@qdrant/js-client-rest` keeps idle connections for 10 s (`keepAliveTimeout: 10000` in its undici dispatcher). Sending a read at the moment Qdrant closes the connection failed 1 time in 603 probes with `TypeError: fetch failed`, cause `UND_ERR_SOCKET other side closed`. The server→plugin hop does not have this race: the plugin's Node server sends `Keep-Alive: timeout=5`, fetch closes its idle connection before that, and 0 of 1,402 probes failed
- Fix: the plugin's Qdrant client retries a read (`getCollections`, `getCollection`, `query` (the vector search), `scroll`, `retrieve`, ...) once on a transport failure, never retries a write, and names the cause in every transport failure's message (`packages/agentic-tools/src/qdrant/transport-retry.ts`). Each retry logs `[agentic-tools] Qdrant <method> failed at the transport level (<cause>); retrying once on a new connection` in the plugin pod. `PluginClient` logs `Plugin request failed at the transport level` with `causeCode` and `causeMessage` (bounded and redacted) when the server's own call to the plugin gets no response. The setups call `deleteAllKnowledge` (`tests/integration/helpers/kb-delete-all.ts`), which fails at once with the delete's own response
- Now: the message quotes the server's response. Since #375 its `details.error` names only the requestId, for example `An unexpected error occurred while deleting all knowledge base chunks (requestId rest_...)`; the server log line `DeleteAll knowledge base operation failed` with that `requestId` carries the cause in `errorText`, for example `fetch failed (UND_ERR_SOCKET: other side closed)`. The read has already been retried once, so this is not the race: check whether Qdrant and the plugin pod were up. It is not a CI rerun signature (see the note in the rerun step of `.github/workflows/ci.yml`)

## Dev cluster deploy problems

Deploying the dev cluster, the cluster name and kubeconfig, and rebuilding the
local image are in
[Dev and Test Environments](dev/dev-environment.md#dev-cluster-deployment).
This section has what goes wrong.

### `kind load` fails on containerd v4 (2026-07-29)

**Symptom.** `kind load docker-image` loads nothing and stops with a containerd
config version error. On 2026-12-11, with kind v0.31.0, Docker Desktop 4.101.0
(Docker Engine 29.10.1, arm64) and a throwaway cluster named `nlp-ms-doc413`
whose node image was `kindest/node:v1.36.1`:

```text
$ kind load docker-image nlp-ms-dev-local:latest --name nlp-ms-doc413
Image: "nlp-ms-dev-local:latest" with ID "sha256:d691089d60c389ec4788a344741bad4b80acc0647f6b1004d05ecd5be9c13737" not yet present on node "nlp-ms-doc413-control-plane", loading...
ERROR: unknown containerd config version: 4 (supported versions: 2 and 3)
```

The command exits 1 and the node has no image afterwards. The `4` in the
message, and the "v4" in this heading, is containerd's config version; the
containerd release in that node is 2.3.1. A Deployment with
`imagePullPolicy: Never`, as `dev:deploy` sets it, then waits in
`ErrImageNeverPull`: `Container image "nlp-ms-dev-local:latest" is not present
with pull policy of Never`.

**Cause.** `kind load` runs `containerd config dump` in the node and accepts
only config versions 2 and 3 in kind v0.31.0 (`parseSnapshotter` raises the
message above for any other version). kind v0.32.0, the version `devbox.json`
pins since GitHub issue #583, also accepts 4. The node image of the cluster
decides which version the node reports:

| Node image | containerd in the node | `containerd config dump` | `kind load` with kind v0.31.0 |
|---|---|---|---|
| `kindest/node:v1.35.0`, the default node image of kind v0.31.0 | 2.2.0 | `version = 3` | works: exits 0, and `crictl images` on the node lists the image |
| `kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5`, the default node image of kind v0.32.0 | 2.3.1 | `version = 4` | fails with the error above |

To see which version your cluster's node reports (`CLUSTER_NAME` is set as in
[Rebuilding the local image](dev/dev-environment.md#rebuilding-the-local-image)):

```bash
NODE=$(kind get nodes --name "$CLUSTER_NAME")
docker exec "$NODE" containerd config dump 2>/dev/null | grep '^version'
```

On the `kindest/node:v1.36.1` node it printed:

```text
version = 4
```

The node image decides the version, not the Kubernetes version in its name. The
[kind v0.32.0 release notes](https://github.com/kubernetes-sigs/kind/releases/tag/v0.32.0)
list four node images published with that release (`v1.36.1`, `v1.35.5`,
`v1.34.8` and `v1.33.12`) and say that `kind load` needs kind v0.32.0 or newer
for such images ("Due to a containerd upgrade"). They also list "Support for
containerd config v4 format: Enabled support for containerd's config v4 format
in `kind load` and snapshotter parsing, which is required for newer containerd
versions." A cluster has such a node when kind v0.32.0 created it with its
default image (`v1.36.1`), or when `kind create cluster --image` named one of
the four, as on 2026-12-11. Of the four, only `v1.36.1` was run here, and it
reports version 4; `kindest/node:v1.35.0` reports version 3. The check above
tells for sure.

**Fix.** Use kind v0.32.0 or newer; `devbox.json` pins v0.32.0 since GitHub issue
#583 (`kind version` shows which one you run). On 2026-12-11, on a throwaway
cluster with the `kindest/node:v1.36.1` node (`version = 4`), kind v0.32.0's
`kind load` of the same image exited 0, and `crictl images` on the node listed
it. With an older kind, load the image by hand as below. Recreating the cluster
from kind v0.31.0's own node image also works, but it deletes the cluster's
state: the ingested KB data and the deployed images.

**Workaround.** Import the image into the node with `ctr` yourself, which skips
the version check. For an image the node does not have, `kind load` in kind
v0.31.0 runs four commands in the node (read from its source,
[`docker-image.go`](https://github.com/kubernetes-sigs/kind/blob/v0.31.0/pkg/cmd/kind/load/docker-image/docker-image.go)
and [`util.go`](https://github.com/kubernetes-sigs/kind/blob/v0.31.0/pkg/cluster/nodeutils/util.go)):

```text
crictl inspecti <image ID>
crictl inspecti <image name>
containerd config dump
ctr --namespace=k8s.io images import --all-platforms --digests --snapshotter=<snapshotter> -
```

The two `crictl inspecti` calls ask whether the node has the image already, and
the `not yet present ... loading...` line above comes from the second.
`containerd config dump` is the version check that fails here, and kind also
reads the snapshotter from it. The last command reads the image archive from
stdin (the `-`). The lines below run a shorter form of that last command,
without `--all-platforms`, `--digests` and `--snapshotter`. The shorter form is
the one that was run here, on a node that `kind load` refuses; kind's full set
of flags was not tried in a manual import. Use these lines in place of the
`kind load` line of
[Rebuilding the local image](dev/dev-environment.md#rebuilding-the-local-image),
with `CLUSTER_NAME` set as there:

```bash
NODE=$(kind get nodes --name "$CLUSTER_NAME")
docker save nlp-ms-dev-local:latest \
  | docker exec --interactive "$NODE" ctr --namespace k8s.io images import -
docker exec "$NODE" crictl images | grep nlp-ms-dev-local
```

The last line shows what the kubelet sees. On the `kindest/node:v1.36.1` node,
whose `kind load` had failed, the import and the check printed this (`ctr`
writes the image name with the hyphens as spaces and the last letter cut off;
the `crictl` line has the real name):

```text
docker.io/library/nlp ms dev local:lates saved
application/vnd.oci.image.index.v1+json sha256:d691089d60c389ec4788a344741bad4b80acc0647f6b1004d05ecd5be9c13737
Importing elapsed: 4.9 s total:   0.0 B (0.0 B/s)
docker.io/library/nlp-ms-dev-local              latest               1f818435910ff       173MB
```

If the `grep` prints nothing, the image is not on the node: run the import
again before you deploy. Once `crictl` lists the image, run
`npm run dev:deploy` as in Rebuilding the local image, and restart the
Deployment, which that section also does:

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" rollout restart deployment/nlp-ms --namespace nlp-ms
kubectl --kubeconfig "$KUBECONFIG_FILE" rollout status deployment/nlp-ms --namespace nlp-ms --timeout=180s
```

```text
deployment.apps/nlp-ms restarted
Waiting for deployment "nlp-ms" rollout to finish: 1 old replicas are pending termination...
Waiting for deployment "nlp-ms" rollout to finish: 1 old replicas are pending termination...
Waiting for deployment "nlp-ms" rollout to finish: 1 old replicas are pending termination...
deployment "nlp-ms" successfully rolled out
```

The restart is not optional: a running pod keeps the image it started with.
After a different image was imported under the same tag, the running pod's
`imageID` did not change, and the pod the restart started had the new one.
`dev:deploy` does not replace the pod when nothing else in the release changed
(see Rebuilding the local image).

Each part of the import is needed. On 2026-12-11 the earlier version of this
entry, and the import with one part left out, printed this:

| What was run | What happens |
|---|---|
| The earlier line, `docker save \| docker exec ctr images import -`: no image name after `docker save`, no node name | Two errors: `docker: 'docker save' requires at least 1 argument`, and `Error response from daemon: No such container: ctr` (`docker exec` takes the first word as the container) |
| Image and node named, no `--interactive` | `ctr: unrecognized image format`: `docker exec` does not pass the piped archive on, and nothing is imported |
| Image, node and `--interactive`, no `--namespace k8s.io` | Exits 0, but the image lands in containerd's `default` namespace. `crictl images` does not list it, and the pod stays in `ErrImageNeverPull` |

**`docker cp` is not broken by this.** The first version of this entry listed
it as broken too. On 2026-12-11, on the version 4 node, a copy into the node's
`/tmp` printed no error and exited 0 but delivered nothing, and a copy into
`/root` arrived. On the version 3 node (`kindest/node:v1.35.0`, where
`kind load` works) the result was the same: the `/tmp` copy exited 0 and left
no file, and the `/root` copy arrived. The cause is the tmpfs mounts. kind
creates every node container with `--tmpfs /tmp --tmpfs /run`
([`provision.go` in kind v0.31.0](https://github.com/kubernetes-sigs/kind/blob/v0.31.0/pkg/cluster/internal/providers/docker/provision.go)),
and Docker documents that `docker cp` cannot copy into a tmpfs: "It isn't
possible to copy certain system files such as resources under `/proc`, `/sys`,
`/dev`, tmpfs, and mounts created by the user in the container" (the
[Corner cases](https://github.com/docker/cli/blob/v29.10.1/docs/reference/commandline/container_cp.md)
section of the `docker container cp` reference). So test a copy somewhere else,
such as `/root`:

```text
$ docker cp ./tmp/cp-probe.txt "$NODE":/tmp/cp-probe.txt; echo "docker cp exit: $?"
docker cp exit: 0
$ docker exec "$NODE" ls -l /tmp/cp-probe.txt
ls: cannot access '/tmp/cp-probe.txt': No such file or directory
$ docker cp ./tmp/cp-probe.txt "$NODE":/root/cp-probe.txt; echo "docker cp exit: $?"
docker cp exit: 0
$ docker exec "$NODE" ls -l /root/cp-probe.txt
-rw-r--r-- 1 502 dialout 16 Dec 11 05:56 /root/cp-probe.txt
$ docker exec "$NODE" sh -c 'mount | grep -E " on /(tmp|run) "'
tmpfs on /run type tmpfs (rw,nosuid,nodev,noexec,relatime,mode=755)
tmpfs on /tmp type tmpfs (rw,nosuid,nodev,noexec,relatime)
```

The `docker cp` lines printed nothing but the `echo` because this run had no
terminal: the Docker CLI prints `Successfully copied <size> to <container>:<path>`
only when its output is a terminal and `--quiet` is not set
([`cp.go` in docker/cli v29.10.1](https://github.com/docker/cli/blob/v29.10.1/cli/command/container/cp.go)).
In a terminal, a copy that exits 0, like the lost `/tmp` copy, is expected to
print that message too. That is read from the source and was not seen in this
run, so check that the file is on the node.

What backs this entry: the commands and outputs above were run on 2026-12-11 on
throwaway kind clusters named `nlp-ms-doc413`, one after the other, created with
kind v0.31.0 and deleted afterwards; what was only read from a source is listed
at the end of this paragraph. One used the default node image and one
used `kind create cluster --image` with the `kindest/node:v1.36.1` reference
above. The Deployment was a stand-in, also named `nlp-ms` in namespace
`nlp-ms`, that runs `sleep` from `nlp-ms-dev-local:latest` with
`imagePullPolicy: Never`. A second stand-in in that namespace, `probe`, showed
that a running pod keeps its `imageID` until the restart: it ran
`nlp-ms-doc413-probe:latest`, a scratch tag that pointed first at
`nlp-ms-dev-local:latest` and then at `nlp-ms-agentic-dev-tools-local:latest`,
so the real tag was never moved. Neither stand-in is the Helm chart:
`npm run dev:deploy` and Helm were not run, and kind v0.32.0 or newer was run
only on a separate throwaway cluster, `nlp-ms-pin583` (GitHub issue #583), for the
`kind load` in the Fix paragraph. Read from a source and not run: the
kind v0.32.0 release notes, the four
commands `kind load` runs and the node's `--tmpfs` flags (kind v0.31.0), and the
Corner cases text and the `docker cp` success message (docker/cli v29.10.1).
Docker Desktop 4.101.0 is the version in the installed app's `Info.plist`, last
changed before the run;
`docker version` printed Engine 29.10.1 for client and server during it. Docker
used the containerd image store (`io.containerd.snapshotter.v1` in
`docker info`); `docker save` from the classic image store was not tried.

### Embeddings without `OPENAI_API_KEY` (GitHub issue #302)

`EmbeddingService` (`src/core/embedding-service.ts`) uses `OPENAI_API_KEY` when it is set. Otherwise it uses `EMBEDDINGS_API_KEY` at `EMBEDDINGS_BASE_URL`. `npm run dev:deploy` gives the dev cluster the same choice. The function `select_embeddings_credentials` in `scripts/deploy-dev-complete.sh` picks the path before the script changes anything on the cluster:

| Your shell or `.env` | `nlp-ms-secrets` gets | Helm value `nlp-ms.ai.embeddings.baseURL` | The script |
|---|---|---|---|
| `OPENAI_API_KEY` set | `openai-api-key` | pinned to `""` | uses OpenAI; says any `EMBEDDINGS_*` is ignored |
| `OPENAI_API_KEY` unset or empty, `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` set | `custom-embeddings-api-key`, and no `openai-api-key` | `EMBEDDINGS_BASE_URL` | uses the fallback |
| `OPENAI_API_KEY` unset, only one of the two `EMBEDDINGS_*` set | nothing | nothing | stops with exit 1 |
| none of the three | an empty `openai-api-key`, as before | not passed: the release keeps its value | warns that embeddings will fail |

The script logs the path it took and never a key value. For example, when a proxy blocks `api.openai.com` from the pod, GitHub Copilot's endpoint serves compatible embeddings. Put this in `.env` (`cp .env.example .env` gives a template with every variable this section names) and remove `OPENAI_API_KEY` or leave it empty:

```bash
export EMBEDDINGS_BASE_URL=https://api.githubcopilot.com
export EMBEDDINGS_API_KEY=<gho_ token>
```

The deploy then logs:

```text
[OK] Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)
```

With only one of the two set, it stops:

```text
[ERROR] EMBEDDINGS_API_KEY is set but EMBEDDINGS_BASE_URL is not, and OPENAI_API_KEY is not set: without a base URL the key would be sent to api.openai.com. Set EMBEDDINGS_BASE_URL too, or set OPENAI_API_KEY
```

The fallback key goes into the Secret, not into `extraEnv`. The chart always sets `KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME`, so `buildSecretOrValueEnv` (`src/core/knowledge-ingestion-job.ts`) gives each KB ingest Job the key from that Secret key, never from the server pod's env. A key passed only through `extraEnv` reaches the server but not ingestion, and not the KB git-sync pod either.

The other two ways to put nlp-ms on a cluster make the same choice (GitHub issue #329):
- **`./nlp.nu setup`** (`main apply nlp-ms` in `scripts/nlp-ms.nu`): the same four paths as the table, with the same wording. With `OPENAI_API_KEY` empty and both `EMBEDDINGS_*` set, the key goes into `nlp-ms-secrets` as `custom-embeddings-api-key` (no `openai-api-key` is written) and the URL into the chart value `nlp-ms.ai.embeddings.baseURL`, not `extraEnv`, so the KB-sync pod gets both. With only one of them set, it stops before it touches the cluster. The script prints the path it took without a prefix:

  ```text
  Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)
  ```

  `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` still go through `extraEnv`; the script warns when either is set, because the KB-sync pod does not receive them.
- **Local integration runs** (`select_test_embeddings_credentials` in `tests/integration/infrastructure/run-integration-tests.sh`): `OPENAI_API_KEY` wins, and then the run writes exactly what it wrote before. With `OPENAI_API_KEY` empty and both `EMBEDDINGS_*` set, the key goes into the Secret as `custom-embeddings-api-key` and the URL into the chart value `ai.embeddings.baseURL`, and the run logs that it took the fallback. With only one of them set, `validate_environment` refuses the run. Both CI test steps pass the two keys from secrets, so a CI run takes the fallback only where the `OPENAI_API_KEY` secret is empty (`docs/dev/ci-mirror.md`). The runner's credential screen for CI artifacts checks both keys.

**Copilot's intermittent 403.** Copilot answers a valid request with a generic 403 at times ("unauthorized: not authorized to use this Copilot feature"), and the AI SDK never retries a 403. When the embeddings base URL's host is `githubcopilot.com` or a subdomain of it, `EmbeddingService` sends a 401 or 403 again by the chat path's rule (`retryCopilotAuthStatuses` in `src/core/providers/copilot-fetch-retry.ts`: 3 attempts in all). A 403 that a retry recovers is a success, so it does not count toward the `embedding-api` circuit breaker; 403 on all 3 attempts fails the call and counts once. A real bad key now costs 3 requests per call. No other embeddings endpoint is retried.

What backs this section:
- **The table and the log lines:** `tests/unit/scripts/deploy-dev-complete-embeddings.test.ts` runs the script with stub `kubectl` and `helm`. The log lines above come from such a stub run. No cluster was used.
- **`./nlp.nu setup` and local runs:** `tests/unit/scripts/nlp-ms-nu-embeddings.test.ts` runs `main apply nlp-ms` in nushell with the same stubs; `tests/unit/ci/runner-embeddings-credentials.test.ts` runs the runner's `select_test_embeddings_credentials` and `validate_environment` and pins CI's path. Neither was run against a cluster.
- **The Copilot retry:** `tests/unit/core/embedding-service.copilot-403.test.ts` runs the real AI SDK against a stubbed `fetch`; it was not run against Copilot itself.
- **The Copilot endpoint:** checked live from the dev pod on 2026-12-04, as recorded in issue #302. `POST /embeddings` returned 1536-dimension `text-embedding-3-small` vectors that match the stored KB vectors, so switching needs no re-ingest.

### An empty KB, or a deploy that stops on the KB-sync hook (GitHub issue #329)

When `nlp-ms.nu` or `dev:deploy` finds a git token, it enables the KB git-sync:
- a CronJob, `nlp-ms-kb-sync-company-operations`, every 6 hours;
- a Helm post-install/post-upgrade hook Job, `nlp-ms-kb-sync-company-operations-init`.

Both run the same pod spec, which gets the same embeddings variables as the server (`nlp-ms.embeddingsEnv` in `charts/templates/_helpers.tpl`). When a run ingests no file and at least one file fails, the worker prints its summary, logs `KB sync ingested no file: every file failed`, and exits 1.

**Symptom 1: `resolveIntent` cannot find a spec.** The KB is empty. On 2026-12-04, before this fix, `create lb in sydney` returned:

```json
{"resolved":false,"errors":[{"code":"VALIDATION_FAILED","reason":"SPEC_NOT_FOUND","message":"No matching IntentSpecification identity was found for the load-balancing service.","httpStatus":422}],"reasoning":{"semanticAi":"FAILED","deterministic":"FAILED","operation":"MATCHED","serviceType":"UNMATCHED","location":"NOT_GROUNDED"},"dispatch":{"ready":false}}
```

Check Qdrant from inside the `agentic-tools` plugin pod: the chart's NetworkPolicy blocks the other pods, the server's included ([Who Can Connect to the Chart's Qdrant](ai-engine/setup/deployment.md#who-can-connect-to-the-charts-qdrant), GitHub issue #725). Do not dump the pod's env.

```bash
kubectl -n nlp-ms exec deploy/nlp-ms-stack-agentic-tools -- node -e 'fetch(process.env.QDRANT_URL+"/collections").then(r=>r.json()).then(j=>console.log("collections",j.result.collections.map(c=>c.name)))'
```

```text
collections []
```

A healthy dev KB answers `collections [ 'knowledge-base' ]`.

**Symptom 2: the deploy stops on the hook.** Captured on 2026-12-04 by enabling the sync on a test cluster whose embeddings key Netskope blocks:

```text
Error: UPGRADE FAILED: post-upgrade hooks failed: 1 error occurred:
	* job nlp-ms-kb-sync-company-operations-init failed: BackoffLimitExceeded
```

The workloads keep running. The failed hook Job stays for 5 minutes (`ttlSecondsAfterFinished: 300`), so read its log straight away:

```bash
kubectl -n nlp-ms get jobs | grep kb-sync
kubectl -n nlp-ms logs job/nlp-ms-kb-sync-company-operations-init | grep -E 'ERROR|^\{'
```

```text
nlp-ms-kb-sync-company-operations-init   Failed     0/1           24s        24s
[2026-12-04T12:06:46.955Z] ERROR [KnowledgeGitSyncWorker] Document ingestion failed {"error":{"name":"Error","message":"Embedding generation failed: Embedding API circuit open: Circuit 'embedding-api' is open. Retry after 28933ms", ...
{"sourceIdentifier":"company-operations","filesProcessed":0,"filesUnchanged":0,"filesFailed":11,"chunksCreated":0,"documentsDeleted":0,"errors":[{"uri":"https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/fixed-connectivity/resolution-config.md","error":"Document ingestion failed"}, ...
[2026-12-04T12:06:46.998Z] ERROR [KnowledgeGitSyncWorker] KB sync ingested no file: every file failed {"requestId":"kb-sync_…","sourceIdentifier":"company-operations","filesFailed":11,"firstError":"Document ingestion failed"}
```

The cause is in the per-document `Document ingestion failed` lines (`error.message`). When there is no key at all, the summary says `Embedding service not available` instead. Once the Job is gone, run the sync again by hand. It uses the CronJob's current pod spec:

```bash
kubectl -n nlp-ms create job --from=cronjob/nlp-ms-kb-sync-company-operations kb-sync-manual
kubectl -n nlp-ms logs job/kb-sync-manual | grep -E 'ERROR|^\{'
```

A healthy run, from the dev cluster after the fix:

```text
{"sourceIdentifier":"company-operations","filesProcessed":11,"filesUnchanged":0,"filesFailed":0,"chunksCreated":38,"documentsDeleted":0,"errors":[]}
```

**Check which embeddings settings the sync pod gets.** This prints names and Secret key names only:

```bash
kubectl -n nlp-ms get cronjob nlp-ms-kb-sync-company-operations -o json | jq -r '.spec.jobTemplate.spec.template.spec.containers[0].env[] | select(.name|test("EMBEDDINGS|OPENAI")) | "\(.name) " + (if .value then "value=\(.value)" else "secretKeyRef=\(.valueFrom.secretKeyRef.key)" end)'
```

```text
EMBEDDINGS_PROVIDER value=openai
EMBEDDINGS_BASE_URL value=https://api.githubcopilot.com
OPENAI_API_KEY secretKeyRef=openai-api-key
CUSTOM_EMBEDDINGS_API_KEY secretKeyRef=custom-embeddings-api-key
```

**Causes and fixes:**

| Cause | Fix |
|---|---|
| No embeddings credential at all | Set `OPENAI_API_KEY`, or both `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL`, and deploy again. |
| `OPENAI_API_KEY` exported in your shell (not just `.env`), on a machine whose proxy blocks `api.openai.com` from kind | It wins over the fallback pair. Deploy with it unset, e.g. `env -u OPENAI_API_KEY ./nlp.nu apply nlp-ms ...`. |
| A release first installed by an older `nlp-ms.nu` still has the key in `extraEnv` | Run `nlp-ms.nu` once more. It does not reuse Helm values, so its run replaces `extraEnv`. `dev:deploy` uses `--reuse-values` and would keep it. |

The same hook failure has another cause: the hook's `git-token` is gone with
`nlp-ms-secrets`. See the next entry.

### `nlp-ms-secrets` disappears, or the deploy stops on the KB-sync hook

Symptom: `npm run dev:deploy` fails with `UPGRADE FAILED: post-upgrade hooks failed:
job nlp-ms-kb-sync-company-operations-init failed: BackoffLimitExceeded`, and
`kubectl get secret nlp-ms-secrets -n nlp-ms` returns `NotFound` even seconds
after the script's own "Secrets created" step — including right after you
manually recreate it.

**Root cause:** `charts/templates/secret.yaml` only renders a `nlp-ms-secrets`
Secret when at least one `nlp-ms.secrets.*` Helm value is non-empty. Every
`dev:deploy` run deliberately pins those values empty (`--set
nlp-ms.secrets.auth.token=`, etc. — see the script's own comment near those
flags) so Helm never owns the Secret; it's meant to be managed exclusively by
the script's plain `kubectl apply` step. But if an *earlier* revision of this
same release (e.g. its very first `helm install`, run before that
empty-pinning existed, or before you rotated a credential a different way)
ever rendered a real Secret, Helm's `upgrade` prunes any resource that was in
a previously-tracked manifest but is absent from the new one — diffed against
the last **successfully deployed** revision, not the last attempted one. So
every subsequent upgrade silently deletes the Secret again, even upgrades
that then fail on an unrelated hook (like the KB sync job needing
`git-token`).

**Fix — does NOT require tearing down the Kind cluster:**
```bash
# Pick your cluster's kubeconfig (`kind get clusters`). nlp-ms-dev:
KUBECONFIG_FILE=./kubeconfig-nlp-ms-dev.yaml
# nlp-ms, created before 2026-07-24: use this line instead
# KUBECONFIG_FILE=./kubeconfig-nlp-ms.yaml

# Removes only the Helm release + its revision history (pods, Qdrant, ingress);
# the Kind cluster itself (nodes, networking) is untouched.
helm uninstall nlp-ms-stack -n nlp-ms --kubeconfig "$KUBECONFIG_FILE"

npm run dev:deploy -- --kubeconfig "$KUBECONFIG_FILE"
```
This creates a clean revision 1 using the current (empty-pinning) script from
the start, so Helm never owns the Secret and the prune-on-upgrade can't
recur. Confirm the fix stuck: `kubectl --kubeconfig "$KUBECONFIG_FILE" get secret nlp-ms-secrets -n nlp-ms`
should still show it present several minutes after the redeploy, and
`kubectl --kubeconfig "$KUBECONFIG_FILE" get jobs -n nlp-ms` should show no lingering `Failed` KB-sync job.

Since GitHub issue #619 the scripts also put the two plugin tokens (`plugin-server-token`, `plugin-worker-token`) into this Secret, so a prune takes them too: a plugin pod that restarts while the Secret is gone is expected to wait in `CreateContainerConfigError` (no pod was run here), and the fix above restores them. See [the plugin entry](#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619).

## Integration Test Troubleshooting

**Timeout exceeded despite tests passing:**
- Check pod logs: `kubectl logs deploy/nlp-ms` for `"retrying"` evidence
- Grep job log for AI-provider retry signatures before assuming retries are cause
- Bumping timeout again without evidence risks hiding real problems

**Test hangs on AI-provider timeout:**
- `toolLoopWithRetry()` implements up to 3 attempts on transient failure (401/403/408/429/5xx)
- Stack traces of repeated retries can multiply latency
- Current timeouts assume ~81 of 90 minutes for test execution; if approaching limit, capture pod logs and investigate before bumping further

**`version` shows `system.capabilities.vectorDBHealthy: false` with no `error`:**
- The nlp-ms pod log carries a `Vector DB health check failed` WARN with the reason; see [A degraded capability status in `version`](#a-degraded-capability-status-in-version) and, for the failing job's pod-log artifact in CI, [A failed integration job in CI](#a-failed-integration-job-in-ci)

## A failed integration job in CI

When an `integration-test` job's initial test run fails, the job log shows only the last 500 lines of the nlp-ms pod log. In a large shard that window can start after the failing test's requests, because the tests that run after the failure keep writing. So that a one-off failure can still be explained after the job is gone, the same job also uploads the pod log the cluster still retains as a workflow artifact.

In one real proof run (a throwaway branch with a deliberately failing test at 23:25:38 UTC in the `base-group-1` shard) the job log's 500-line dump covered only 23:27:33 to 23:28:04 UTC, starting about two minutes after the failing test. The artifact's `nlp-ms-pod.log` (1,195 lines, 265,774 bytes) covered 23:24:59 to 23:28:04 UTC: 658 of its lines were older than the dump's first line, and 27 of those were written before the failure.

**Where to find it:**
- Open the workflow run on GitHub and look under Artifacts on the run page
- The artifact is named `nlp-ms-pod-log-<matrix entry>-attempt-<n>`: `<matrix entry>` is the failed job's matrix name and `<n>` is the workflow run attempt. In the proof run it was `nlp-ms-pod-log-base-group-1-attempt-1`, shown as 20,486 bytes (compressed) on the run page
- One artifact per failed matrix job, so two failing shards in one run give two artifacts and neither overwrites the other
- When "Re-run failed jobs" repeats a failed job under a new run attempt and it fails again, its artifact carries the new attempt number and the earlier attempt's artifact is kept
- The artifact is kept for 7 days from the upload and then expires (the proof run's artifact was uploaded 2026-11-24 23:28 UTC and showed an expiry of 2026-12-01 23:28 UTC)
- Downloaded, it holds one directory per capture, `pod-log-staging.<random>/`, with the files below inside. The random part is `mktemp`'s and does not say whether the capture is the initial run's or the rerun's; the `captured at:` line in `nlp-ms-pod.meta` does

**What it holds:**
- `nlp-ms-pod.log`: the nlp-ms server pod log, all of it that the cluster still retains for the current containers of the matching pods when the failure was handled, with the same pod prefix as the job log's 500-line dump. This is not limited to the last 500 lines, so it includes the lines written during the failing test's requests even when later tests wrote more than 500 lines after them
- `nlp-ms-pod.meta`: a record of what the capture saw and what the log does not cover. It has the capture time in UTC (`captured at:`), one total line count for the whole log (not one per pod), and one line per matching pod with its restart count. The proof run's record, whole:
  ```text
  nlp-ms pod log capture
  captured at: 2026-11-24T23:28:04Z
  captured lines: 1195
  pod nlp-ms-68f44d8446-dgq9v restartCount 0
  ```
  When a pod has restarted it also says that earlier containers' output is not included. When no nlp-ms pod was found, or the pod listing failed, it says so. When the log call failed, or ran past its 60 second time limit, after returning some lines, it says the log is incomplete and gives the call's exit status, and the lines received are kept in `nlp-ms-pod.log`
- `capture-stderr`: the error text the capture itself met (for example from `kubectl`). It is kept in this file, not in the job log. It was empty (0 bytes) in the proof run
- `nlp-ms-replaced-pods.log`, only when a test replaced the nlp-ms pod during the run (GitHub issue #305). The `kb-deduplication` env-var tests redeploy nlp-ms three times, and the pod each redeploy replaces had served every request of the batch up to then. Before each redeploy, the test's helper (`tests/integration/tools/helpers/outgoing-pod-log.ts`) follows that pod's log until the pod stops, or for at most 60 s after the rollout. This file holds those logs in the order they were saved, each between two `=== nlp-ms pod <pod>: ... ===` lines. The first says when the follow began. The last says the follow ended (`kubectl exit 0`), or that it was stopped at the limit and the log may be incomplete. If the pods could not be listed before a redeploy, a `=== nlp-ms pods not listed before a redeploy (...) ===` line says so instead. The `.meta` record adds one line: `logs of pods replaced during the run: <n> file(s), <lines> lines, in nlp-ms-replaced-pods.log`, `... none saved (no test replaced the nlp-ms pod)`, `... <n> file(s) saved but not copied`, or `... not kept (NLP_MS_REPLACED_POD_LOG_DIR is not a directory)`
- The cluster's limits still apply. Output of a container that was replaced by a restart, lines the node has rotated away, and the log of a deleted pod are not in `nlp-ms-pod.log`; the `.meta` record says when a restart means output is missing but cannot recover it. A pod deleted by something other than that test helper (an eviction, for example) is in neither file
- If the pod log could not be read at all, there is no `nlp-ms-pod.log`, and the artifact holds the `.meta` record and `capture-stderr`

**The status line in the job log:**
- After the 500-line dump the capture prints one fixed line and nothing else: no pod log text, no `kubectl` output. In the proof run it was `nlp-ms pod log captured: 1195 lines, 1 pod(s)`
- The `pod(s)` count is the number of pods the selector `app.kubernetes.io/name=nlp-ms` matched, not the number of server pods. On a local test cluster the line was `nlp-ms pod log captured: 537 lines, 2 pod(s)` because the selector also matched the Completed audit-retention CronJob pod (`nlp-ms-audit-retention-...`); that pod has its own `pod ... restartCount` line in the record
- Other wordings: `nlp-ms pod log captured, incomplete (kubectl exit <code>): <n> lines` (the log call failed after returning lines; they are kept), `nlp-ms pod log captured: <n> lines, pod listing failed (kubectl exit <code>)`, `nlp-ms pod log not captured (kubectl exit <code>)` (the log call failed before any line), `nlp-ms pod log not captured: no pod found` and `nlp-ms pod log not captured: no staging directory`
- Suffixes, when they apply: ` ; <n> replaced-pod log file(s)` (only when `nlp-ms-replaced-pods.log` was made), ` ; <k> file(s) withheld: credential value found`, ` ; <k> file(s) withheld: credential check not completed`, ` ; nothing published` and ` ; <p> of <n> file(s) published`

**When it is uploaded:**
- Only when the job's initial run failed, including when the one-shot rerun of the failed file then passed: the initial run's failure is the evidence, so it is uploaded even though the job passes
- A job whose initial run passed uploads no pod-log artifact, and neither does a cancelled job, whenever the cancellation arrives
- A job whose rerun also fails captures a second time, into a second directory of the same artifact, so the initial run's files are not overwritten. A unit test covers this; it has not been seen in a CI run yet
- When no file is published (the `no staging directory` line, the `nothing published` suffix, or every file withheld) there is no artifact and no warning, because the upload ignores an empty set of files; the status line in the job log is the only trace
- A job that failed before the capture ran (for example before the cluster existed) has no artifact and no status line

**What it does not change:**
- The job log still shows the 500-line dump, in the same place as before
- The rerun decision still reads only the job's own log (`./tmp/integration-full.log`) for the three signatures in "CI automatic retry" under [CI Failure Triage](#ci-failure-triage). The capture writes none of the pod log text or `kubectl` output to that log (it adds one fixed status line), so a signature that appears in the artifact files, or only in pod log lines older than the last 500, never decides a rerun
- A failed upload only prints a `::warning::` in the job that the pod-log artifact was not uploaded. It never changes the job's result, so a run that recovered on the rerun stays passed
- The capture gives up on any call to the cluster after 60 seconds, so it adds at most about two minutes to a failed job, and it never changes the run's exit status or the test failures it reports. When the cluster answers it is fast: in the proof run the job log's timestamps put the line announcing the pod log dump and the capture's status line (the 500-line dump and the capture together) under 0.3 s apart, and on a local test cluster one capture took about 0.4 s for a retained log of about 111 KB

**Credentials:**
- GitHub masks CI secrets in job logs but not in artifacts, so before publishing, the capture checks each of `nlp-ms-pod.log`, `nlp-ms-replaced-pods.log`, `nlp-ms-pod.meta` and `capture-stderr` for the values of `AI_PROVIDER_KEY`, `OPENAI_API_KEY`, `NLP_MS_GIT_TOKEN`, `GHCR_TOKEN` and `EMBEDDINGS_API_KEY`
- A file in which any of those values is found is withheld, not uploaded, and so is a file whose check could not be completed. The other files are still uploaded
- The job log's status line says how many files were withheld and why (`credential value found`, or `credential check not completed` when the check itself failed). It does not name the files and never prints a value
- A variable that is unset, empty or shorter than 8 characters is skipped, and the fixed test bearer token the runner exports is a public fixture and is not checked

### The knowledge-ingest Job logs (GitHub issue #283)

Every knowledge-base ingest of the test cluster runs as a Kubernetes Job, and its decisions are only in that Job's pod log, not in the nlp-ms pod log. They include a lost version claim, a refused cutover write, a read that does not count as an attempt, standing down (`INGEST_SUPERSEDED`), losing every attempt, and the completed ingest with its version. So a failed run also uploads the logs of the ingest Job pods the cluster still has. Everything above applies to it, with these differences:

- The artifact is named `kb-ingest-job-logs-<matrix entry>-attempt-<n>`. Downloaded, it holds one `kb-ingest-log-staging.<random>/` directory per capture, with these files:
  - `kb-ingest-jobs.log`: every matching pod's whole log. Each line carries its pod prefix (`[pod/<pod>/knowledge-ingest]`) and a timestamp, so the decisions of two overlapping ingests can be put in order.
  - `kb-ingest-jobs.meta`: the capture time, the line count, and one `pod <pod> job <job> phase <phase>` line per pod.
  - `capture-stderr`.
- The pods are those labelled `component=knowledge-ingestion` in namespace `nlp-ms`.
- A Job and its pod are deleted `ttlSecondsAfterFinished` after the Job finishes. That is 300 s by default, but the test runner deploys nlp-ms with `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS=10800` (3 hours, longer than any CI step whose capture runs; GitHub issue #305). So in CI every ingest Job of the run is still there when the capture runs. A cluster deployed some other way keeps the default, and then ingests that finished more than 300 s before the failure are not in it. The `.meta` record names both values, and says when no pod was found at all.
- The status line follows the nlp-ms one: `knowledge-ingest Job logs captured: <n> lines, <p> pod(s)`, `knowledge-ingest Job logs not captured: no pod found`, `knowledge-ingest Job logs captured, incomplete (kubectl exit <code>): <n> lines`, `knowledge-ingest Job logs not captured (kubectl exit <code>)`. It takes the same suffixes.
- The same credential check covers its three files.
- A failed upload prints a `::warning::` that the knowledge-ingest Job log artifact was not uploaded.
- It is uploaded for every failed shard, not only the knowledge-base ones. A shard that ran no ingest gets only the `.meta` record.

These wordings come from the captures' unit tests (`tests/unit/ci/kb-ingest-job-log-capture.test.ts`, `tests/unit/ci/pod-log-capture.test.ts` and, for the saved logs, `tests/unit/ci/outgoing-pod-log.test.ts`), which run the runner's functions and the helper with a stub `kubectl`. No CI run has uploaded this artifact or `nlp-ms-replaced-pods.log` yet.

**What to look for after two overlapping ingests of one `uri`:**
- Each Job's version: its `Document ingestion completed` line, or the `INGEST_SUPERSEDED` result line, which is the last line of its log.
- `A cutover write was refused ... attempt <n>`: the two cutovers refused each other, which is expected.
- `The uri moved toward one active version ...`: a re-read that did not count as an attempt.
- `The cutover lost every attempt ...`: a cutover gave up with flips not made. The reconciler finishes it.
- If two versions stay active and neither Job logged a refused write, the two cutovers did not share one write guard. That means two plugin processes (more than one replica, or a rolling update), which is outside the guard's limit.

## A degraded capability status in `version`

When the `system.capabilities` block of the `version` response shows `systemReady: false`, `vectorDBHealthy: false` and `collectionAccessible: false` with no `error` field, the probe behind it (one `collection_stats` call on the `capabilities` collection) failed, and the nlp-ms pod log now says what the probe saw. That is the shape of the intermittent CI `version` failure, whose cause is still open.

**What the pod log carries:** one `WARN` line, `Vector DB health check failed`, written as `[<timestamp>] WARN [BaseVectorService] Vector DB health check failed` followed by a JSON object (in the CI artifact, after the pod prefix). The object has these fields:

| Field | Meaning |
|-------|---------|
| `collection` | The collection the probe checked (`capabilities` for `version`) |
| `errorName` | `error.name` for an `Error`, the type (`string`, `object`) for anything else. A name is writable, so it is cut to 100 characters, put on one line and redacted like the message; an `Error` whose `name` cannot be read is named `Error` |
| `errorCode` | A string code, for example a socket error code, from the error or its cause chain (up to three levels deep). Left out when there is none |
| `message` | A bounded excerpt of the error text, described below |
| `suppressed` | How many identical failures were not logged since this diagnostic's previous line. Left out when zero |

**How often:**
- At most one line per distinct diagnostic (collection, error name, error code and message) per 60 seconds, per nlp-ms process, so a readiness poll every 2 seconds does not flood the log. The process remembers at most 100 diagnostics and forgets the oldest first
- A change in any of the four writes a line at once; the first failure of the same diagnostic after the 60 seconds is logged with the `suppressed` count

**The message is an excerpt, and the redaction is best-effort:**
- It is at most 200 characters in total on a single line; a longer text is cut and ends with `...(truncated)`
- For a failed HTTP call to a plugin that has no `tokenEnvVar` the error text is `Plugin returned HTTP <status>: <response body>`, so the excerpt can be the start of the plugin's response body. For a plugin that has one (the chart's `agentic-tools`, since GitHub issue #619) it is the fixed `Plugin returned HTTP <status>` with no body, because a refused credential must not reach a log through a response body, and the status is in the error's `status` field. For a transport failure it is the transport error text (for a plugin with `tokenEnvVar`, only `Failed to communicate with plugin (<name>: <code>)`, where the name and code come from a fixed table and anything else reads `UNKNOWN`), and for an error the plugin reports in its result it is the plugin's own text
- Bearer tokens, URL user-info and query strings, and the values of `key=value`, `key: value` and JSON pairs whose key contains `token`, `secret`, `password`, `api-key`, `authorization` or `credential` are replaced with `***`. A quoted value ends at its closing quote, or where another credential's key and `=` or `:` begin when the quote was never closed
- This is not a guarantee that no sensitive text appears: a secret in a shape those patterns do not recognise stays in the line. Treat the line, like any pod log, as sensitive

**How to find it:**
- On a cluster: `kubectl logs deploy/nlp-ms -n nlp-ms | grep 'Vector DB health check failed'`
- In CI: the pod-log artifact of the failing job, `nlp-ms-pod-log-<matrix entry>-attempt-<n>`, file `nlp-ms-pod.log`, with the same filter. Its name, when it exists and how long it is kept are in [A failed integration job in CI](#a-failed-integration-job-in-ci)

**What it does not do:**
- It does not change the `version` response (the probe still returns `false` and the `error` field is still absent), retry the probe or fix anything
- It does not explain the cause by itself: a line shows what the probe saw, and the cause of the intermittent CI failure stays open until a line from a real failure has been read. No real line is quoted here yet; one will be added once one is captured
- No line is written while the plugin registry is not yet initialised (early in start-up the probe returns `false` without calling the plugin). A `vectorDBHealthy: false` with no line in the log is that case, or the same diagnostic was already logged less than 60 seconds earlier, so look just before it

## Knowledge Ingestion Job Wait

In `job` ingestion mode (`KNOWLEDGE_INGESTION_MODE=job`) an ingest request submits a Kubernetes Job and waits for it. After submitting the Job, the runner polls the Job's conditions every `KNOWLEDGE_INGESTION_JOB_POLL_MS` (default `5000`, milliseconds) until the Job reports `Complete` or `Failed`, or until `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` (default `600`, seconds) has elapsed. Both are measured from the first poll. The Helm chart does not set either variable, so the defaults apply unless you add them to the nlp-ms container environment. When the wait ends without a result (the timeout, or a failed status query) the runner also deletes the Job, as described below.

**Job completes within the timeout:**
- The ingest succeeds, however long the Job took

**Job reports `Failed`:**
- Reported at the next successful poll, with the pod diagnostics, not when the timeout elapses
- Normally within one poll interval of the Job failing plus the time of the two pod-diagnostic calls (`kubectl get pods`, then `kubectl_logs`), which on a healthy API server is milliseconds
- At worst, and only when the API server answers slowly, the error follows the failure by 125 s at the defaults: 65 s of polling (a status query already in flight when the Job fails can take up to 30 s and still show the old state, then one poll interval, then the next query's own up to 30 s) plus up to 30 s (the plugin's process limit) for each of the two diagnostic calls
- The error message starts with `Knowledge ingestion job did not complete`, includes the pod summary and, when the failed pod's last log line is the worker's own failure result, that result's message (`; <pod> result: <message>`), and names the `Failed` condition. It never carries a line of the worker's log: see "What the failure message carries of the worker's log" below
- The Job is not deleted: it has already stopped, so it cannot write, and its pods and their logs stay available for the Job's retention (`ttlSecondsAfterFinished`, with `backoffLimit: 1`, in `src/core/knowledge-ingestion-job.ts`): 300 s, unless the server's environment sets `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` to another whole number of seconds (the chart does not; the integration test runner sets 10800)

**Job still running when the timeout elapses:**
- The ingest fails with `INGEST_ERROR`; the message starts with `Knowledge ingestion job did not complete`, includes the pod summary and, when one of the Job's pods had already failed with a worker result, that result's message (the same pod diagnostics as for a `Failed` Job, never a log line), and states the timeout that elapsed
- The runner then deletes the Job (see "The Job is deleted when the wait ends without a result" below), so a Job that is still running at the timeout is told to stop instead of finishing in the background. The error message is the same as it was before the delete existed
- The deadline is checked before each poll, so the wait can overrun the configured timeout by at most one poll interval plus 30 s (the plugin's process limit) for the last status query
- The two pod-diagnostic steps that precede the error (`kubectl get pods`, then `kubectl_logs`, two reads at once) and the Job delete that follows them each have the same 30 s limit, so only when the API server answers slowly the error can follow the timeout by up to 125 s at the defaults: one poll interval, 30 s for the last query, 2 x 30 s for the diagnostics and 30 s for the delete. Before the delete existed the bound was 95 s. Both figures are bounds derived from the 30 s limit, not measured times

**A status query fails** (Job not found, access denied, or the plugin call itself fails):
- The wait ends at once and the ingest fails with that error; the query is not retried. The Job is deleted first, because a failed query says nothing about whether the Job is still running
- For a kubectl error the message the runner throws carries the same `Knowledge ingestion job did not complete` prefix and the pod diagnostics (the pod summary and, when the failed pod printed one, the worker's result), and the Job is deleted after the diagnostics. The caller does not see that text: `manageKnowledge` answers a fixed message naming the requestId (GitHub issue #385), so the diagnostics are in the server log only. With a slow API server the error can follow its query by up to 90 s (2 x 30 s for the diagnostics and 30 s for the delete)
- When the plugin call itself fails (a plugin-level `success: false`) or is rejected (for example a plugin or client timeout), the plugin's own message is passed through unchanged, with no prefix and no pod diagnostics, exactly as the old single `kubectl wait` did. The delete is attempted before that error is thrown, so with a slow plugin the error can follow the query by up to 30 s more. When the plugin is down the delete usually fails too, and then it only appears as a warning in the log
- The status query has no `--request-timeout`; an API server that does not answer is ended by the plugin's 30 s process limit, which ends the wait as a failed query instead of hanging it
- If you change the status query, do not add `--request-timeout`: kubectl in the plugin pod (v1.36.0 when this was written) then ignores its in-cluster configuration and every poll fails (design D2 of the OpenSpec change `poll-ingestion-job-until-complete`). The Job delete has none either; see below for the check

**What the failure message carries of the worker's log (GitHub issue #400):**
- The message of a Job that reported `Failed` or timed out holds the pod summary (`pods: <pod>=<phase>[/<reason>] ...`) and, only when the failed pod's last log line is the worker's own failure result (a JSON line with `success: false` and a message), that message after `<pod> result:`: one line, at most 500 characters, credential-shaped values redacted. The pod is the first of the Job's pods whose phase is `Failed`. Nothing else of the worker's log is in the response
- `<reason>` is why the worker's container ended, so the cause is in the message after the Job and its pods are gone. It is shown only when it is one of `OOMKilled`, `Error`, `Completed`, `ContainerCannotRun`, `DeadlineExceeded` or `StartError`; any other reason, and a container that has not ended, leaves `<pod>=<phase>`. `<pod>=Failed/OOMKilled` means the container ran out of memory: raise `knowledge.ingestionJob.resources.limits.memory` (see [The knowledge ingestion Job](ai-engine/setup/deployment.md#the-knowledge-ingestion-job)). `<pod>=Failed/Error` means the worker exited with an error; its result, when it printed one, follows. A pod the server cannot describe this way (evicted before its container started, or already deleted) shows its phase only, or nothing
- A Job that reported `Complete` whose last log line is the worker's own failure result (the current worker exits 1 for every failure but a conflict, so a `Failed` Job is the usual case; a `Complete` Job with such a result means a worker image that differs from the server's, `KNOWLEDGE_INGESTION_JOB_IMAGE`) is reported as `Knowledge ingestion job failed: <message>`, with the message bounded and redacted as above. `Failed to parse knowledge ingestion job output` now means the last log line was not a result (not JSON, or JSON that is neither an object with a truthy `success` nor an object with `success` of `false`; a truthy `success` that is not the boolean `true` is still read as a success, as before, and the current worker always writes a real boolean); the caller never sees that text, it gets the fixed text naming the requestId, and the parser's text is in the server log's `Knowledge ingestion job failed` line (GitHub issue #401). The redaction is best effort: a bare token with no key (a bare JWT or a bare `sk-` key) is not recognised (see `safe-error-text`)
- A conflict result (`INGEST_SUPERSEDED`, `INGEST_VERSION_CONFLICT`, HTTP 409) is not reported that way: its body carries a fixed message for the code and only `operation`, `code`, `version`, `currentVersion`, `retired`, `attempts` (and `error`, a copy of the message, in job mode) in its details, in direct mode and in job mode alike. The worker's own message and every other field of its error object, the `uri` included, never reach the caller (GitHub issue #480). To read what the worker said, read the Job's pod log (its last line is the result) within the Job's retention; the server log has the code and the versions in its `Knowledge ingestion job failed` line (`code` and `details`).
- The worker's log lines are in the server log, not the response: one warning, `Knowledge ingestion job failed pod log tail`, with the fields `requestId`, `jobName`, `namespace`, `pod` and `tail`. `tail` is the pod's last 50 log lines on one line, with credential-shaped values redacted (best effort: a secret in a shape the redaction does not know is not caught). A tail over 4000 characters is cut to its last 4000 characters, the leading `(truncated)...` marker included, so the end, where the worker's result or a crash's stack trace is, stays; a log over 1 MiB is first cut at a line boundary, see the known limitation below. No warning is written when the log could not be read or was empty. The pod's own log holds the same lines while the Job exists: for a Job that reported `Failed`, until its retention ends (`ttlSecondsAfterFinished`, above)
- Find the warning the same way as the vector DB health check line in [A degraded capability status in `version`](#a-degraded-capability-status-in-version), filtering on `Knowledge ingestion job failed pod log tail`. Key it by the Job name: the pod names in the message start with it. The warning's `requestId` is the tool's own id (`mcp_...`, the one the Job name's tail is built from), a different id from the REST response's `meta.requestId` (`rest_...`). When the warning lacks the cause, see the known limitation below
- Known limitation: a worker that crashed before it printed a result (a stack trace, a missing environment variable) shows the caller only the pod summary. For an ordinary log its cause is in the end of that warning's `tail`. A log over 1 MiB (1,048,576 characters) is cut differently; for a pod's last 50 lines that is an abnormal log, such as one enormous line. Such a tail is first reduced to its last whole lines that fit in 1 MiB, and only then redacted, so a credential written on one line is never cut in half. That cut drops no other line: it keeps an `Error: ...` line in front of a stack trace when it fits, and the worker's result line, which is the last line, unless it alone is over 1 MiB. The 4000-character bound above can still cut either one: an `Error: ...` line followed by long stack frames, or a very long result line, can be missing or shortened in the `tail`, and the pod's own log (retention above) has the full text. A tail that lost lines to the 1 MiB cut begins with the `(truncated)...` marker even when what is left is short, and when the last line alone is over 1 MiB it contributes no text and the `tail` is the marker alone; in that case the cause is in the pod's own log, which holds the same lines while the Job exists (retention above). A log of up to 1 MiB is not cut by the runner; only the 4000-character bound above applies to it (the `tail` is cut to its last 4000 characters, the leading `(truncated)...` marker included). The redaction is best effort in one more way, for a log of any size: it sees only the lines it is given, the pod's last 50 lines or what is left of them after the 1 MiB cut. A credential written on several lines (a quoted value with a real line break, `key:` at the end of one line and the value on the next, `Authorization: Bearer` and then the token) is redacted whole when both lines are in that text. The text starts at a line boundary that can fall between the key's line and the value's line: the start of the 50-line window, for every failed pod whatever its size, and, for a log over 1 MiB, the cut at 1 MiB. So the runner reads 250 lines (`--tail=250`): the lines before the last 50 are never logged, they are only context. It reads 51 lines (`--tail=51`) at the same time and uses those when the longer read fails (the plugin buffers 100 MiB of kubectl output at most), which leaves one line of context. It is judged twice, as the one line before the `tail`'s text and as all the lines read before it, each with the lines dropped after it: while either leaves a credential open at its end (a credential key and separator, a key whose separator starts the next line, an authorization scheme, an unterminated quote of a credential's value), the lines at the start of the `tail` are dropped one by one until the credential is closed, except that the last line (the worker's result, or the end of a stack) is never dropped, so the value of a credential whose key is out of the window is not logged, except when that last line is itself the only line left (the log's last line alone after a full drop, or the single line that fits the 1 MiB cut): it is then logged as written. A `tail` that dropped lines this way begins with the `(truncated)...` marker, and the pod's own log has the dropped lines while the Job exists (retention above). A context that leaves nothing open drops nothing. A quote left unterminated inside the 50 lines does not hide the credential after it: the redaction ends a quoted value where another credential's key and `=` or `:` begin, so `token="zzz` on one line and `password="S"` on the next are both redacted (a quoted value that itself holds `token=...` is redacted in two parts). What is left, best effort: the context is 200 lines, so a credential whose key is further back than that, or a quoted value that opened more than 1 MiB before the context's end (only its last 1 MiB is judged), can still show the value in the `tail` as written; a context that merely ends in a credential word (`expired token`) costs the next line; and a secret in a shape the redaction does not know is not caught. This reaches the server log only, never the caller, and the pod's own log has the full text while the Job exists (retention above)
- A real message and its warning, from one run on the integration cluster (captured before GitHub issue #620, so its pod entries have no `/<reason>`; a current server writes `=Failed/Error` for these): `POST /api/v1/knowledge` with valid frontmatter and an empty body, answered HTTP 500 `INGEST_ERROR`. The message is 355 characters; the em dash is in the worker's own message. In the log line, `...` and `{...}` mark text left out to shorten it, and the rest is as written:

```text
Knowledge ingestion job did not complete (pods: kb-ingest-ingestfail-1796560084348-b1d210b542260d22-h65jg=Failed kb-ingest-ingestfail-1796560084348-b1d210b542260d22-z8k6c=Failed; kb-ingest-ingestfail-1796560084348-b1d210b542260d22-h65jg result: Document body is empty after stripping frontmatter — nothing to ingest): the Job reported the Failed condition
```

```text
[2026-12-06T12:28:21.278Z] WARN [MCPServer] Knowledge ingestion job failed pod log tail {"requestId":"mcp_1796560085797_77e13176-...-10b542260d22","jobName":"kb-ingest-ingestfail-1796560084348-b1d210b542260d22","namespace":"nlp-ms","pod":"kb-ingest-ingestfail-1796560084348-b1d210b542260d22-h65jg","tail":"[2026-12-06T12:28:06.634Z] INFO [KnowledgeIngestWorker] Starting plugin discovery {...} ... [2026-12-06T12:28:06.660Z] INFO [KnowledgeIngestWorker] Starting document ingestion {...} {\"success\":false,\"error\":{\"message\":\"Document body is empty after stripping frontmatter — nothing to ingest\",\"operation\":\"ingest\",\"uri\":\"...\"}}"}
```

**The Job is deleted when the wait ends without a result:**
- When the timeout elapses, or a status query fails (a kubectl error such as Job not found or access denied, or the plugin call itself fails or is rejected), the Job's state is unknown: it can still be running and writing to the knowledge base after the caller has been given the error. `ttlSecondsAfterFinished` does not help there, because it removes only a Job that has finished. So the runner deletes the Job, after the pod diagnostics and before it throws
- A Job that reported `Failed` is not deleted (it has stopped, see above), and a Job that reported `Complete` is never deleted
- The command is `kubectl delete job/<name> -n <namespace> --ignore-not-found=true --wait=false`, run through the same `kubectl_exec_command` plugin tool as the status queries and by the exact Job name, not by a label selector. It has no `--request-timeout` and no `--timeout`, for the same reason the status query has none: its bound is the plugin's 30 s process limit
- The Job name is not an ownership check. It is built from the first 24 characters of the lowercase slugified uri (`doc` when that is empty) and up to the last 16 lowercase alphanumeric characters of the server-generated request id (a base-36 timestamp when none remain; it was 8 characters before GitHub issue #406), so two requests can in principle produce the same name. A request id ends in a random version 4 UUID, so those 16 characters carry 62 random bits, and two ids give one name only with a probability of about 2^-62. It is safe in practice because this request's own `kubectl apply` of the Job has succeeded before the wait begins, and a second Job of the same name with a different template cannot be applied while the first exists: a Job's `spec.template` is immutable, and the template carries the uri, the content, the metadata and the full request id, so a different request always has a different template. On a throwaway Kind cluster (kubectl v1.36.0 client, API server v1.35.0, test Jobs running `sleep` or `echo`, not the real worker) a Job of the same name with a different template was applied once while the first Job was running and once while it was `Complete`. Both applies exited 1 and left the first Job unchanged (same uid and resourceVersion). The error, with the pod template kubectl prints between the braces (about 2.6 KB) left out:

```text
The Job "kb-ingest-https-github-com-test-or-53048912" is invalid: spec.template: Invalid value: {...}: field is immutable
```

- The remaining gap is a known limitation: a Job that disappears on its own and is re-created under the same name by a colliding request before this request's delete runs would be deleted by that delete. Counted from this request's last successful status query to its delete, that window is, on a slow API server and with `KNOWLEDGE_INGESTION_JOB_POLL_MS` as the poll interval, up to the poll interval plus 90 s on the timeout path (about 95 s at the defaults), up to the poll interval plus 120 s when a status query returns a kubectl error (about 125 s at the defaults), and up to the poll interval plus 60 s when the status call itself fails or is rejected (about 65 s at the defaults). Each is a bound derived from the plugin's 30 s per-call limit, not a measured time. It also needs a collision in those last 16 alphanumeric characters of the request id, which the server generates and a client cannot choose: the id ends in a random UUID, so a pair collides with a probability of about 2^-62 (before GitHub issue #406 the suffix was 8 characters, 32 bits, taken from an id that ended in a per-process counter). Creating the Job exclusively instead of by apply would remove the gap entirely, and is not part of this change
- The delete is best-effort. When it fails (the plugin call returns `success: false`, kubectl returns an error, or the call is rejected) the runner logs a warning and still throws the original error, so a failed delete never replaces the cause or changes the message. A Job whose delete failed and that is still running keeps running until it finishes; Kubernetes then removes it after the Job's retention (300 s by default)

**What the delete does, as captured on a throwaway Kind cluster** (kubectl v1.36.0 client, API server v1.35.0, a test Job whose container was `sleep`, not the real worker):

```bash
kubectl delete job/kb-ingest-live-aaaa1111 -n kb242-live --ignore-not-found=true --wait=false
```

```text
job.batch "kb-ingest-live-aaaa1111" deleted from kb242-live namespace
```

- On a running Job it exited 0 in about 36 ms and the Job object was gone on the first check. Its pod showed `Terminating` and was gone about 31 s later, because `sleep` as the container's PID 1 ignores SIGTERM until the 30 s default grace period ends. The command itself does not wait for that (`--wait=false`)
- Run again, or for a Job name that never existed, or in a namespace that does not exist, it exits 0 and prints nothing (`--ignore-not-found=true`). Without that flag a missing Job fails with `Error from server (NotFound): jobs.batch "kb-ingest-never-existed-zzzz9999" not found` and exit code 1
- Run from inside a pod with no kubeconfig, only the in-cluster ServiceAccount (the `registry.k8s.io/kubectl:v1.36.0` image, not the plugin image), kubectl v1.36.0 reached the API and deleted the Job. The control, the same pod running `kubectl get jobs -n kb242-live --request-timeout=30s`, failed with `dial tcp [::1]:8080: connect: connection refused`, which is the defect that keeps `--request-timeout` out of these commands

**The worker stops at once when its Job is deleted:**
- Deleting a Job makes Kubernetes send SIGTERM to the pod's process. The ingestion worker (`src/jobs/knowledge-ingest-worker.ts`) is the container's PID 1, and a PID 1 process with no SIGTERM handler ignores the signal until the grace period (30 s by default) ends and the container is killed, as the capture above showed with `sleep`. A healthy ingest could therefore finish writing after the caller had been given an error. The worker now exits at once with code 143 (128 plus the signal number) and writes `knowledge-ingest-worker: received SIGTERM, exiting` to stderr, without finishing the document it was ingesting
- A worker that is not signalled behaves as before: it ingests one document, prints its result line and exits with the result's status
- Check run: the worker source, started against a local server that never answered, so it was waiting in plugin discovery (not part-way through a document, not PID 1, not in a container), exited with code 143 16 ms after SIGTERM and wrote that stderr line. That is one run on a development machine outside a container, not a benchmark. How long the real worker image takes to stop in a cluster was not measured

**How an operator sees it:**
- The runner writes one log line for the delete, in the nlp-ms pod log, with the request id, the Job name and the namespace. Find it the same way as the vector DB health check line in [A degraded capability status in `version`](#a-degraded-capability-status-in-version), filtering on `after its wait ended without a result`

| Message | Level | When |
|---------|-------|------|
| `Deleted the knowledge ingestion job after its wait ended without a result` | `INFO` | The delete returned no failure (a Job that was already gone counts, because `--ignore-not-found=true` makes that a success) |
| `Failed to delete the knowledge ingestion job after its wait ended without a result` | `WARN` | The delete failed; the fields are `requestId`, `jobName`, `namespace` and `reason`, the failure text cut to at most 500 characters |

- Two lines in the form the runner writes them, from two runs with the plugin call stubbed (no cluster), so the `reason` is the stub's text; on a real failure it is the plugin's or kubectl's message. The request id and the Job name are the ones of the format since GitHub issue #406: the Job name is the one `getJobName` builds for that id (`tests/unit/core/knowledge-ingestion-job.test.ts` pins the rule), not a fresh capture:

```text
[2026-12-01T01:51:38.942Z] WARN [MCPServer] Failed to delete the knowledge ingestion job after its wait ended without a result {"requestId":"rest_1796089809205_8044d90d-4737-410d-9098-10e0a5db6ca3","jobName":"kb-ingest-https-github-com-test-or-909810e0a5db6ca3","namespace":"nlp-ms","reason":"plugin unavailable (stubbed)"}
[2026-12-01T01:51:40.370Z] INFO [MCPServer] Deleted the knowledge ingestion job after its wait ended without a result {"requestId":"rest_1796089809205_8044d90d-4737-410d-9098-10e0a5db6ca3","jobName":"kb-ingest-https-github-com-test-or-909810e0a5db6ca3","namespace":"nlp-ms"}
```

- The timeout itself keeps its own existing `WARN` line, `Knowledge ingestion job did not reach a terminal condition before the timeout`, written before the pod diagnostics and the delete

**Known limitations:**
- A worker stopped part-way through a document (by the Job delete, or by anything else that kills its pod) can leave a partly written new version while the previous version is still active, because the previous version is retired only after every new chunk is stored. The cutover reconciler (below) retires that partly written version once it is older than its grace period, and converges a cutover that stopped with two versions active. Retention of retired versions is what remains of item 2 of GitHub issue #242 and is still open (the guard for concurrent writers of one `uri` is GitHub issue #246, below). See [Document Lifecycle Versioning and Rollback](knowledge-ingestion-architecture.md#document-lifecycle-versioning-and-rollback-prd-108-milestone-6)
- Two ingests of the same `uri` that overlap are guarded (GitHub issue #246): each claims its own version number, so they never share a version or mix chunks. A caller can get the error code `INGEST_SUPERSEDED` (HTTP 409): its document was stored, as a retired version, because a concurrent ingest of the same `uri` that claimed a later version completed first and is the current version; submit the document again if it should replace that one, or restore the retired version with a rollback. The 409's message is a fixed text and the two version numbers are in `details.version` and `details.currentVersion` (GitHub issue #480). `INGEST_VERSION_CONFLICT` (HTTP 409) means the version claim was lost five times in a row and nothing was stored; retry. An ingest that fails with a message naming insert-if-absent means the `agentic-tools` plugin is older than the server: update the plugin to the same version. The guard is atomic inside one plugin process, so it does not cover a plugin scaled beyond one replica or the moments of a plugin rolling update. See [Concurrent ingests of one uri](knowledge-ingestion-architecture.md#concurrent-ingests-of-one-uri-github-issue-246)
- An ingest, a `rollback` and the cutover reconciler of the same `uri` that overlap are ordered by the plugin's write guard (GitHub issue #263), so none of them undoes another. Two overlapping ingests' cutovers refuse each other's writes and read again; a read that shows only retirements since the one before does not count toward their 5 attempts (GitHub issue #283), so they end with one active version. `INGEST_SUPERSEDED` (HTTP 409) can also mean that a rollback of the `uri` ran while the document was being stored: the rollback stands, `currentVersion` is the version it restored, and the document is stored as a retired version. A rollback that fails with a message saying the `agentic-tools` plugin cannot guard knowledge-base lifecycle writes wrote nothing: the plugin is older than the server; update it to the same version. A rollback that fails with a message saying the `uri` kept changing lost to other operations of that `uri` five times in a row and may be partly applied: run it again. The guard is atomic inside one plugin process, with the same limits as above. See [Lifecycle operations beside each other](knowledge-ingestion-architecture.md#lifecycle-operations-beside-each-other-github-issue-263)
- A delete of a `uri` (`deleteByUri`, the git-sync worker removing a document, a delete of its source, `deleteAll`) that overlaps an ingest, a `rollback` or the cutover reconciler of it stays deleted (GitHub issue #278): no lifecycle flip brings a deleted chunk back. A rollback beside such a delete can answer that the version does not exist, or that it does not exist whole any more (REST: HTTP 404 `VERSION_NOT_FOUND`): the delete removed it, or part of it while the delete was still running; a message that says the rollback may be partly applied means it had activated part of the version before it stopped. A rollback, an ingest or the reconciler whose log says the `agentic-tools` plugin cannot update a knowledge-base chunk without the risk of recreating a deleted one (it is older than the server) made no lifecycle flip: the rollback failed (its message says whether anything was written), the reconciler skipped the `uri` as `unguarded-plugin`, and the ingest succeeded but left the previous version active beside the new one, so search returns both until the plugin is updated to the same version and the reconciler retires the lower one. See [Lifecycle operations beside each other](knowledge-ingestion-architecture.md#lifecycle-operations-beside-each-other-github-issue-263)

**Unusable values:**
- A `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` that is not a finite number greater than zero (for example `abc`, `0` or `-5`) falls back to `600`
- A `KNOWLEDGE_INGESTION_JOB_POLL_MS` that is not a finite number greater than zero falls back to `5000`

### An ingest is refused with 503 `INGEST_BUSY` (GitHub issue #621)

**What you see.** A `POST` or `PUT /api/v1/knowledge` fails with HTTP 503, a `Retry-After: 30` header and `error.code` `INGEST_BUSY`, and the `manageKnowledge` tool's `ingest` returns `success: false` with the same code. The whole answer and the tool's result are in [Job mode: concurrent ingests](knowledge-restful-api.md#job-mode-concurrent-ingests). The `error` object of a real answer, from a server with a cap of 4:

```json
{
  "code": "INGEST_BUSY",
  "message": "The server is already running the most knowledge ingests it allows at once (knowledge.ingestionJob.maxConcurrent). Nothing was stored and no Job was created; retry the ingest after a short wait.",
  "details": {
    "maxConcurrent": 4,
    "retryAfterSeconds": 30
  }
}
```

The server log has one warning for each refusal, with the request id and the two numbers, never the uri or the content. Its `requestId` is the tool's own (`mcp_...`), not the `rest_...` of the answer's `meta.requestId`:

```text
[2026-12-18T03:52:00.394Z] WARN [MCPServer] Knowledge ingest rejected: ingest Job limit reached {"requestId":"mcp_1797565920394_6d269c47-d470-4ae4-9a22-b6d10f516d22","maxConcurrent":4,"retryAfterSeconds":30}
```

**Why.** One server pod waits on at most `knowledge.ingestionJob.maxConcurrent` ingest Jobs at once (default 4), and this ingest would have been the next. The pod refuses it before it creates a Job, so nothing was stored and the same request can be sent again. A slot is held for the Job's whole wait and freed when the ingest ends, however it ends, so the usual cause is a burst: a bulk loader that runs more ingests at once than the value, or Jobs that are slow and keep their slots (a Job the scheduler cannot place keeps its slot until its wait times out, 600 s by default). Before the value existed such a burst was served, and a client written for that meets the 503 now. The count is per pod and in the pod's memory: with N replicas the release waits on up to N times the value, and a restarted pod starts at 0 while the Jobs of the old pod run on until they end. Only ingests through `POST` and `PUT /api/v1/knowledge` and the `manageKnowledge` tool are counted; the KB sync and the KB-reconcile CronJob are not. The count is of the ingests the pod is waiting on, not of the Job objects: a Job the pod has stopped waiting on (after a timeout, a deletion that failed, a lost submit answer or a restart) is not counted and runs until it ends by itself, because an ingest Job has no deadline of its own.

**What to do.**
- **Retry after `Retry-After`** (30 seconds). Nothing was stored and no Job was created, so the request is safe to send again. Do not retry in a tight loop: a slot frees only when another ingest of the pod ends.
- **Send fewer at once.** The cap is the pod's and is shared by every caller of it. A loader that keeps no more than `details.maxConcurrent` ingests in flight is not refused for its own load.
- **Raise or lower the cap:** set `knowledge.ingestionJob.maxConcurrent` in the chart values; the server pods roll when it changes. It must be a whole number of at least 1: the chart refuses `0`, `-1`, `2.5`, `4k`, `true` and an empty string, and names the key. A `null`, or a release upgraded with `--reuse-values` from before the key, gets 4. The chart's renders and refusals, with their output, are in [How many ingest Jobs a pod waits on at once](ai-engine/setup/deployment.md#how-many-ingest-jobs-a-pod-waits-on-at-once).
- **Count what raising it costs.** With the default `knowledge.ingestionJob.resources`, each slot can use up to 1Gi of memory (128Mi is requested) and 500m CPU, so a pod that waits on 8 ingests has up to 8Gi of memory limit in use by them, N replicas N times that, and a Job a pod has stopped waiting on comes on top. Raise it only where the nodes have room for it, and lower it for nodes that cannot hold four Jobs at their limits.
- **Check where the value comes from.** A `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT` set outside the chart (`extraEnv`) is checked by the server instead: it ignores anything that is not a plain positive integer (`0`, a negative number, `4k`, `1e3`), logs `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT is not a positive integer: using the default` once per process and uses 4. The integration test runner installs the chart with 100, so that the suite's parallel ingests never meet the cap; a cluster deployed another way has 4 unless you set it.
- **A bound for the whole cluster** is a namespace `ResourceQuota` on `count/jobs.batch`; the chart does not render one. It counts every Job of the namespace, so also the other Jobs of the release (KB sync, KB reconcile, audit retention and migrate), a Job a pod has stopped waiting on for as long as its object exists, and each finished ingest Job until `ttlSecondsAfterFinished` (300 s by default) deletes it. A Job the quota refuses makes the server's submit fail, and that ingest ends with the generic 500 `INGEST_ERROR` answer, not a retryable 503: the quota's text is in the server log, not in the answer. Keep the cap beside a quota, since the cap is what gives the caller a refusal it can retry.
- **A memory request equal to the limit** (`knowledge.ingestionJob.resources.requests.memory` set to the value of `limits.memory`) stops the scheduler from overcommitting a node's memory with ingest Jobs, and caps no count: a Job the scheduler cannot place waits `Pending` inside the 600 s timeout, and its ingest then fails with a timeout error (500), not a retryable 503. A request of `1Gi` instead of `128Mi` also changes how many Jobs a node takes. It complements the cap and does not replace it.
- **There is no metric of ingests in progress.** The repository has no metrics system: a refusal is logged, as above, and nothing reports how many slots a pod holds before it is full.

## Knowledge Cutover Reconcile

A cutover can stop with two versions of one `uri` active (a failed re-read or retire that the ingest still reported as success, a superseded ingest that could not retire itself, or a writer that died part-way), so search returns chunks of both. The `<release>-kb-reconcile` CronJob converges such a `uri` to its highest complete version; it only retires (it never deletes a chunk or sets one active) and it leaves a version alone that may still be being written. How it decides, and the options that were considered, are in [Reconciling a stuck cutover](knowledge-ingestion-architecture.md#reconciling-a-stuck-cutover-github-issue-242).

**Before enabling it on an existing cluster, look first.** The chart runs it by default (`knowledgeReconcile.enabled`, every 15 minutes). Install or upgrade with `knowledgeReconcile.dryRun=true` (`nlp-ms.knowledgeReconcile.dryRun=true` when the chart is the `nlp-ms` subchart of the stack, as `scripts/deploy-dev-complete.sh` sets `nlp-ms.knowledgeSync.*`; rendered and checked with `helm template --set knowledgeReconcile.dryRun=true`: the container gets `KNOWLEDGE_RECONCILE_DRY_RUN=true`) to see what it would retire in the first run's output, then set it back to `false`.

**What a run prints.** Check run: the worker's own code (`runKnowledgeReconcile`) against an in-memory stand-in for the plugin (no cluster, no Qdrant, so the chunks are made up), over four `uri`s: `a.md` is a stopped cutover (versions 1 and 2, both complete), `b.md` a writer that died (complete version 2, and version 3 with one of three chunks, three hours old), `c.md` a writer that may still be writing (complete version 1, and version 2 with one of three chunks, one minute old), and `d.md` one version. First as a dry run, then for real, then once more. The stand-in pages `vector_query` the way Qdrant's scroll does, and the 11 chunks fit one page (`scanPages: 1`). The one JSON summary line is shown with its `results` array elided. Re-run on 2026-12-02 for GitHub issue #266, which added `scanPages`, on 2026-12-03 for GitHub issue #279, which added `wouldConverge` and made a dry run report `would-converge` where it said `converged`, on 2026-12-03 for GitHub issue #297, which added `chunksWouldRetire` and put `unchanged` and `chunksWouldRetire` in the closing log line, and on 2026-12-04 for GitHub issue #315, which put `scannedChunks` in the closing log line; the decisions are those of the first run.

```text
[2026-12-04T04:39:55.320Z] INFO [KnowledgeReconcileWorker] Dry run: would retire the chunks of the lower or dead versions {"requestId":"kb-reconcile_demo","uri":"https://example.test/a.md","winner":2,"retiredVersions":[1],"chunksToRetire":2}
[2026-12-04T04:39:55.320Z] INFO [KnowledgeReconcileWorker] Dry run: would retire the chunks of the lower or dead versions {"requestId":"kb-reconcile_demo","uri":"https://example.test/b.md","winner":2,"retiredVersions":[3],"chunksToRetire":1}
[2026-12-04T04:39:55.320Z] INFO [KnowledgeReconcileWorker] Leaving incomplete versions alone: they may still be being written {"requestId":"kb-reconcile_demo","uri":"https://example.test/c.md","winner":1,"inFlightVersions":[2]}
{"scannedChunks":11,"scanPages":1,"scanTruncated":false,"uris":4,"suspects":3,"converged":0,"wouldConverge":2,"unchanged":1,"skipped":0,"failed":0,"chunksRetired":0,"chunksWouldRetire":3,"dryRun":true,"results":[…]}
[2026-12-04T04:39:55.320Z] INFO [KnowledgeReconcileWorker] Knowledge cutover reconcile complete {"requestId":"kb-reconcile_demo","uris":4,"suspects":3,"converged":0,"wouldConverge":2,"unchanged":1,"skipped":0,"failed":0,"chunksRetired":0,"chunksWouldRetire":3,"scannedChunks":11,"scanPages":1,"scanTruncated":false,"dryRun":true}
exit code 0; active versions: a.md v1, a.md v2, b.md v2, b.md v3, c.md v1, c.md v2, d.md v1
```

```text
[2026-12-04T04:39:55.320Z] INFO [KnowledgeReconcileWorker] Reconciled the uri to its highest complete version {"requestId":"kb-reconcile_demo","uri":"https://example.test/a.md","winner":2,"retiredVersions":[1],"chunksRetired":2}
[2026-12-04T04:39:55.321Z] INFO [KnowledgeReconcileWorker] Reconciled the uri to its highest complete version {"requestId":"kb-reconcile_demo","uri":"https://example.test/b.md","winner":2,"retiredVersions":[3],"chunksRetired":1}
[2026-12-04T04:39:55.321Z] INFO [KnowledgeReconcileWorker] Leaving incomplete versions alone: they may still be being written {"requestId":"kb-reconcile_demo","uri":"https://example.test/c.md","winner":1,"inFlightVersions":[2]}
{"scannedChunks":11,"scanPages":1,"scanTruncated":false,"uris":4,"suspects":3,"converged":2,"wouldConverge":0,"unchanged":1,"skipped":0,"failed":0,"chunksRetired":3,"chunksWouldRetire":0,"dryRun":false,"results":[…]}
[2026-12-04T04:39:55.321Z] INFO [KnowledgeReconcileWorker] Knowledge cutover reconcile complete {"requestId":"kb-reconcile_demo","uris":4,"suspects":3,"converged":2,"wouldConverge":0,"unchanged":1,"skipped":0,"failed":0,"chunksRetired":3,"chunksWouldRetire":0,"scannedChunks":11,"scanPages":1,"scanTruncated":false,"dryRun":false}
exit code 0; active versions: a.md v2, b.md v2, c.md v1, c.md v2, d.md v1
```

- The dry run wrote nothing: the same four `uri`s were active afterwards. It counts the `uri`s it would retire down to their winner as `wouldConverge` (2 here, `a.md` and `b.md`; their entries in `results` say `would-converge`) and the chunks it would retire as `chunksWouldRetire` (3: 2 of `a.md` and 1 of `b.md`, the `chunksToRetire` of those two entries), and `converged` and `chunksRetired` stay 0. The real run reports the same two `uri`s as `converged: 2` and the same 3 chunks as `chunksRetired: 3`, with `chunksWouldRetire: 0`.
- The real run retired version 1 of `a.md` (2 chunks) and the dead writer's version 3 of `b.md` (1 chunk), and left `c.md` alone: a version that is incomplete and younger than `graceSeconds` is presumed to be still written. It is the only `uri` that was reported again on the next run, which found nothing to retire.
- Every decision has a log line with the `requestId` and the `uri`; the last line of a run is the totals. It carries every count of the summary line: `unchanged` too (1 here, `c.md`), and `scannedChunks`, the non-retired chunks the scan read (11 here; 8 on the next run, after 3 were retired).

| Summary field | What a non-zero value means |
|---|---|
| `wouldConverge` | Only in a dry run: `uri`s it would retire down to their winner, with nothing written (`chunksToRetire` of each entry in `results` is how many chunks). The exit status stays 0. A normal run has `wouldConverge: 0` and counts the `uri`s it retired in `converged` |
| `chunksWouldRetire` | Only in a dry run: the chunks it would retire, the sum of `chunksToRetire` over its `would-converge` entries, with nothing written. The exit status stays 0. A normal run has `chunksWouldRetire: 0` and counts the chunks it retired in `chunksRetired` |
| `failed` | A `uri` whose read or retire failed; the log has an error or a warning with its `uri` and `requestId`. The worker exits 1, the Job shows as Failed, Kubernetes retries it once, and the next scheduled run retries it too. The `reason` of its entry in `results` is `chunks-not-retired` (some chunks could not be flipped), `no-active-version` (every chunk of the `uri` is retired after the run, which only a write made without the guard by an `agentic-tools` plugin older than the server can cause beside a rollback; nothing was deleted, so a `rollback` to a version restores it) or the text of an unexpected error |
| `skipped` | A `uri` not acted on; the exit status stays 0. The `reason` of its entry in `results` is `read-capped` (the read returned as many points as the read limit, 10000, so it may hide chunks of its winner), `winner-partly-retired` (its highest complete version already has retired chunks, so a rollback is in flight or stopped half way: run the rollback again to finish it) `changed-concurrently` (a rollback, another cutover or a delete changed the `uri` while it was being reconciled, so its write was refused or not made; the next run decides) or `unguarded-plugin` (the `agentic-tools` plugin is older than the server and cannot guard the write or does not have `vector_update_payload`: nothing was written; update the plugin to the same version) |
| `scanTruncated` | The scan of non-retired chunks stopped before the end of the knowledge base, so `uri`s beyond it were not seen; `scanPages` is how many pages of 10000 it read. The exit status stays 0. The warning before the summary says why in its `reason`: `paging-unsupported` (the `agentic-tools` plugin is older than the server and cannot continue past the first page: update the plugin to the same version), `page-repeated` or `cursor-repeated` (the plugin answered a continuation with a page or a cursor the scan had already had; the scan does not use it), `page-empty` (the plugin answered an empty page that names a next page, which Qdrant never does; the scan does not follow it) or `page-limit` (more than 100 pages, 1,000,000 non-retired chunks) |
| `chunksRetired` | Chunks flipped to retired in this run |

A scan that fails (Qdrant or the `agentic-tools` plugin is down) prints no summary and the worker exits 1 with the error.

**Unusable values:**
- A `KNOWLEDGE_RECONCILE_GRACE_SECONDS` that is not a finite number greater than zero (for example `abc`, `0` or `-5`) falls back to `3600`
- A `KNOWLEDGE_RECONCILE_DRY_RUN` is on only when it is exactly `true`

**Known limitations:**
- The grace period is an assumption: a writer whose newest chunk is older than `graceSeconds` looks dead. Keep it longer than a whole ingest (the ingestion Job times out at 600 seconds; the default is 3600)
- A stuck cutover is converged within about one schedule period, and a dead writer's partial version within about the grace period plus one period
- Retired versions are never deleted. Deletion is deferred with a recorded trigger and policy (GitHub issue #264): see [Knowledge base growth and the per-uri read limit](#knowledge-base-growth-and-the-per-uri-read-limit)

## Knowledge base growth and the per-uri read limit

Retired versions of a document are never deleted. An ingest of content that the
active version already holds writes nothing, and so does an ingest of a
pre-retired document (`lifecycle-state: retired`) that the `uri`'s retired
highest version already holds, so a `uri` grows only when its content changes. One read of a `uri` returns at most 10000 points
(`URI_QUERY_LIMIT`), and an operation that needs every point of a `uri` refuses a
read that reaches that limit. How it works is in
[Growth of a uri and the per-uri read limit](knowledge-ingestion-architecture.md#growth-of-a-uri-and-the-per-uri-read-limit-github-issue-264).

**What you see.** This was captured by running the server's own code
(`ingestKnowledgeDocument` and the `manageKnowledge` operations) against an
in-memory stand-in for the plugin, so there was no cluster or Qdrant and the
chunks are made up. The run:

1. ingested one document twice;
2. ingested `busy.md`, which held 5003 points;
3. ingested `capped.md`, which held 10003 points, then listed and deleted it.

The log lines, at INFO and above:

```text
[2026-12-04T07:14:56.922Z] INFO [ManageKnowledge] Document unchanged: its active version already holds this content and metadata; nothing was written {"requestId":"req-2","uri":"https://example.test/docs/guide.md","activeVersion":1,"chunks":3,"attempt":1}
[2026-12-04T07:14:56.953Z] WARN [ManageKnowledge] The uri holds many stored points: its retired versions are never removed (GitHub issue #264) {"requestId":"req-3","uri":"https://example.test/docs/busy.md","points":5003,"versions":2,"warnAbovePoints":5000,"readLimit":10000}
[2026-12-04T07:14:57.013Z] WARN [ManageKnowledge] Document ingestion refused: the read of the uri reached its limit {"requestId":"req-4","uri":"https://example.test/docs/capped.md","readLimit":10000,"reason":"The uri holds 10000 or more stored points, the most one read returns, so its read may be incomplete"}
[2026-12-04T07:14:57.038Z] WARN [ManageKnowledge] ListVersions operation refused: the read of the uri reached its limit {"requestId":"req-5","uri":"https://example.test/docs/capped.md","readLimit":10000,"reason":"The uri holds 10000 or more stored points, the most one read returns, so its read may be incomplete"}
[2026-12-04T07:14:57.080Z] INFO [ManageKnowledge] The read of the uri was full, so it may not have held every point; reading it again for the rest {"requestId":"req-5","uri":"https://example.test/docs/capped.md","chunksDeleted":10000,"readLimit":10000}
[2026-12-04T07:14:57.081Z] INFO [ManageKnowledge] DeleteByUri operation completed {"requestId":"req-5","uri":"https://example.test/docs/capped.md","chunksDeleted":10003}
```

The answer to the second ingest of the same document:

```json
{"success":true,"operation":"ingest","chunksCreated":0,"chunkIds":[],"uri":"https://example.test/docs/guide.md","unchanged":true,"activeVersion":1,"message":"Document unchanged: version 1 is already active with the same content and metadata; nothing was written"}
```

A pre-retired document (GitHub issue #346), captured the same way on
2026-12-05: a document whose frontmatter declares `lifecycle-state: retired`,
ingested twice. The second ingest logs:

```text
[2026-12-05T03:18:11.635Z] INFO [ManageKnowledge] Document unchanged: its retired version already holds this content and metadata, and no version of the uri is active; nothing was written {"requestId":"req-2","uri":"https://example.test/docs/archive.md","retiredVersion":1,"chunks":3,"attempt":1}
```

and answers:

```json
{"success":true,"operation":"ingest","chunksCreated":0,"chunkIds":[],"uri":"https://example.test/docs/archive.md","unchanged":true,"retiredVersion":1,"message":"Document unchanged: version 1 already holds the same content and metadata, retired as the document declares; nothing was written"}
```

The answer to the ingest of `capped.md`:

```json
{"success":false,"error":{"message":"The uri holds 10000 or more stored points, the most one read returns, so its read may be incomplete. Nothing was stored. Retired versions are not removed yet; deleting the uri (every version) and ingesting it again starts a new history.","operation":"ingest","code":"KNOWLEDGE_URI_READ_CAPPED","uri":"https://example.test/docs/capped.md","readLimit":10000}}
```

**What each one means and what to do:**

| You see | Meaning | Do |
|---|---|---|
| `unchanged: true` in an ingest answer, or `filesUnchanged` in the git-sync summary | With `activeVersion`: the active version already holds this exact content, metadata, frontmatter and embedding model. With `retiredVersion`: no version of the `uri` is active, and its highest version, retired as the document declares (`lifecycle-state: retired`), already holds it. Nothing was written. | Nothing. To make a new version, change the document. There is no `force` option. |
| An ingest of the same document writes a version anyway | Its version was stored before chunks recorded `embeddingModel` (once per `uri` after the upgrade), or the `uri` is not settled. Not settled means two versions are active, a rollback is half applied, or a version is partly retired or incomplete. For a pre-retired document (no version active), its highest version is compared, so an incomplete highest version (an ingest still storing it, or one that stopped) also makes it write, once. | Nothing, for the upgrade case. Otherwise, check `listVersions` for the `uri`. |
| The `The uri holds many stored points` warning | The `uri` holds more than 5000 points (`URI_POINTS_WARN_THRESHOLD`, half the read limit). This is the recorded trigger to build deletion of retired versions. | Report it on GitHub issue #264 with the `uri`, `points` and `versions`. If the `uri` changes often, deleting it and ingesting it again starts a new history. |
| `KNOWLEDGE_URI_READ_CAPPED` from an ingest, `listVersions` or rollback | The `uri` holds 10000 points or more, so one read may miss some of its versions. Nothing was written, unless a rollback's message says it may be partly applied: an earlier attempt flipped chunks before a re-read reached the limit. | Delete the `uri` (`deleteByUri`, which removes every version and reads again until none is left), then ingest it again. |

Through REST, a capped ingest answers 500 `INGEST_ERROR`, with the error above in
`details`. In `job` ingestion mode, the worker exits 1 on it, so the Job is
retried once and the caller gets a generic failure. The refusal is then in the
Job pod's log as the `Document ingestion refused` warning.

## A stalled audit database (GitHub issue #414)

**What it is.** `resolveIntent` and `dispatchIntent` each wait for their audit row before they return. The audit write is fail-open: it never changes a response, and a failed write is only logged. Before issue #414 a database that accepted the connection but then stopped answering (a held lock, a frozen primary, a black-holed network path) never failed that write either, so the `audit-postgres` circuit breaker never opened and every response waited on it.

**What the server does now.**
- Each audit write has one end-to-end deadline, from before its pool checkout: `AUDIT_WRITE_DEADLINE_MS`, default **2000** ms. It is below the pool's 3 s connect timeout, so the deadline is what a response waits for.
- A write that passes it is abandoned and counted as one failure of the `audit-postgres` breaker. The response is returned as it would have been, with no audit row for that call.
- After 3 such failures in a row the breaker opens for 30 s: responses skip the write and wait for nothing, and no connection is used. After the cooldown one write is let through as a probe; if it stalls too, the breaker reopens for another 30 s, so a stalled database costs at most one deadline per 30 s.
- The abandoned write is not cancelled, so a row may still land after its response was returned. It carries the same value as the driver's per-query `query_timeout`, so the pool destroys its connection once that passes instead of holding it for ever. A write that is still waiting for a pool connection when its deadline passes sends nothing: the connection it is later given goes back to the pool unused.

**What you see.** The first 3 responses after the database stalls each take about the deadline longer. The log shows, for each, the breaker's failure line (rate-limited to one per 30 s) and the wrapper's line, then an `ERROR` when the breaker opens:

```text
[2026-12-06T04:34:00.120Z] WARN [CircuitBreaker] Circuit 'audit-postgres' recorded failure {"consecutiveFailures":1,"threshold":3,"error":"The audit write passed its deadline of 300 ms"}
[2026-12-06T04:34:00.121Z] WARN [audit-repository] Audit trail unavailable, resolution not recorded (fail-open) {"requestId":"held-lock-1","error":"The audit write passed its deadline of 300 ms"}
```

*Capture note:* taken from the unit test `tests/unit/db/audit-write-deadline-postgres.test.ts`, which holds an `ACCESS EXCLUSIVE` lock on `resolutions` in a real `postgres:16-alpine` (testcontainers) and sets `AUDIT_WRITE_DEADLINE_MS=300`. In a deployment the message says `2000 ms` unless you changed it.

While the breaker is open the wrapper's line carries `Circuit 'audit-postgres' is open. Retry after <n>ms` instead, and no audit rows are written for those calls.

**Tuning.** Set `AUDIT_WRITE_DEADLINE_MS` on the server (chart `extraEnv`). It takes whole milliseconds from `100` to `30000`; an unset, malformed or out-of-range value keeps the default of 2000. A lower value shortens the stall after a database freeze, but a value under what a loaded database needs for one `INSERT` opens the breaker and drops audit rows. Keep it above the audit `INSERT`'s slowest normal time, with room.

```yaml
extraEnv:
  - name: AUDIT_WRITE_DEADLINE_MS
    value: "1000"
```

**What it does not cover.**
- The spent-nonce store of `dispatchIntent` (confirmation tokens and verdicts) has its own pool and its own 3 s deadline, and it fails closed, not open. See `openspec/changes/archive/2026-12-08-share-dispatch-spent-nonce-store/design.md`, D5.
- The audit pool is also used by the migration CLI, the retention worker and the `GET /api/v1/nlp/audit/*` reads. They have no statement timeout from this change: a migration or a retention `DELETE` may legitimately run longer than any write's deadline, so the timeout is set per audit `INSERT`, not on the pool.
- The deadline bounds the wait of the response; it does not stop the database from running the abandoned statement. A `INSERT` blocked on a lock waits server-side until the lock is released.

## The migrate hook Job fails with `BackoffLimitExceeded` or a Helm timeout (GitHub issue #662)

**What you see.** `helm install` or `helm upgrade` stops on the hook of the audit migrate Job (`<release>-audit-retention-migrate`), after the chart's resources were created. Before #662 a fresh install failed like this (the incident of #662, 2026-12-13):

```text
Error: failed post-install: 1 error occurred:
        * job nlp-ms-audit-retention-migrate failed: BackoffLimitExceeded
```

Each of the Job's four pods logged the same line:

```text
Error: connect ECONNREFUSED 10.96.193.88:5432
```

`10.96.193.88` was the ClusterIP of `nlp-ms-audit-postgres-rw`, which has no endpoint until the Postgres pod is Ready. The four attempts started at 04:24:17, 04:24:27, 04:24:47 and 04:25:27; Postgres turned Ready at 04:25:34, 7 seconds after the fourth one started.

**Why.** Helm starts a post-install hook as soon as the chart's resources exist and does not wait for the CNPG `Cluster` to be healthy, so the Job's pod starts while the Postgres pod is still being created. On a node that does not have the image yet, that pod first pulls the 277 MB Postgres image (1m0.9s in the run below, on the dev cluster). Before #662 the migrate CLI tried the database once and exited 1, and with `backoffLimit: 3` (retries after 10, 20 and 40 s) the Job was over about 70 s after it started. A node that already had the image did not hit it.

**What the Job does now.** The CLI checks that the database accepts connections before it applies any migration, and waits through the errors that mean it is not accepting connections yet, for up to `MIGRATE_DATABASE_WAIT_SECONDS` (the chart value `auditRetention.migrate.databaseWaitSeconds`, 240 by default, `0` for no wait). What it waits through and what fails at once are listed in [The migrate Job waits for the database](ai-engine/setup/deployment.md#the-migrate-job-waits-for-the-database-github-issue-662).

**Read the pod's log while the install runs.** The wait is only in the pod's log, and Helm deletes the Job when it succeeds (`hook-delete-policy: hook-succeeded`), so `kubectl logs` after a good install finds nothing. From a second terminal, once the pod exists (`--tail=-1` because with a selector `kubectl logs` shows only the last 10 lines of each pod, and `--prefix` names the pod when the Job has started several):

```bash
kubectl -n <namespace> logs -f -l job-name=<release>-audit-retention-migrate --tail=-1 --prefix
```

From a run on a cold node (the Postgres image removed from the node first; lines 1, 10 and 11 of the 11 shown in [the deployment guide](ai-engine/setup/deployment.md#the-migrate-job-waits-for-the-database-github-issue-662)). The Job and the `Cluster` were created at 05:44:45 UTC, Postgres was Ready at 05:45:59, and the Job reported `succeeded=1` with one pod and no failed pod:

```text
[2026-12-13T05:44:46.595Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":1,"waitedSeconds":1,"budgetSeconds":240}
[2026-12-13T05:45:51.645Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":10,"waitedSeconds":66,"budgetSeconds":240}
[2026-12-13T05:46:01.679Z] INFO [MigrateCLI] Migrations applied {"applied":[1,2,3,4]}
```

Each `WARN` line is one wait:

| Field | What it holds |
|-------|---------------|
| `operation` | always `migrate` |
| `reason` | `connect`: a refused, timed-out or unreachable connection, a host name that does not resolve, the connection pool's connect timeout, or Postgres `57P03` or `53300`. `connection_lost`: a reset connection (`ECONNRESET`) |
| `code` | the error's socket code: `ECONNREFUSED` (nothing accepts connections at that address: for the bundled Postgres, its `-rw` Service has no Ready pod behind it yet), `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND` or `EAI_AGAIN` (the host name does not resolve), `ECONNRESET`. Not there when the error has none (the pool's connect timeout) or has a `sqlstate` |
| `sqlstate` | the Postgres code, `57P03` (the database system is starting up) or `53300` (too many connections), when the error is one |
| `check` | the number of the check that failed, from 1 |
| `waitedSeconds` | whole seconds from the first check to the moment the line was written |
| `budgetSeconds` | the budget, `MIGRATE_DATABASE_WAIT_SECONDS` |

A wait line is written only for an error that is waited through. Any other error (a wrong password, `28P01`, or a database or role that does not exist, `3D000`) writes no wait line: the CLI prints the error and its stack to stderr and exits 1 at once, the Job retries the pod up to its `backoffLimit`, and the same error repeats in each pod before Helm reports `BackoffLimitExceeded` (from the CLI's code and its spec; not captured on a cluster).

**When the budget is used up** the pod exits 1 with one error that names the budget and the last error. This is the first line of it from a run of the CLI with `MIGRATE_DATABASE_WAIT_SECONDS=2` against `127.0.0.1:1`, where nothing listens (on a workstation, not in a pod); in a pod the number is the budget and the address is the database host:

```text
Error: The database did not accept connections within 2 seconds (MIGRATE_DATABASE_WAIT_SECONDS); the last error was: connect ECONNREFUSED 127.0.0.1:1
```

**What to do.**

| What the log shows | Cause | Fix |
|---|---|---|
| Wait lines with `ECONNREFUSED`, then `Migrations applied` | Postgres was not up yet when the hook started, and came up inside the budget | Nothing: the install succeeds, later than the Job's first attempt. |
| The budget used up with the last error `ECONNREFUSED`, bundled Postgres | The Postgres pod was not Ready within the budget: a slow image pull, a pod that cannot be scheduled, slow storage | Look at the Postgres pod (`kubectl -n <namespace> get pods`, then `kubectl -n <namespace> describe pod <pod>`). If it is only slow, raise the budget and Helm's `--timeout` together (below). |
| Every wait line has `ENOTFOUND` or `EAI_AGAIN`, with `postgres.external.host` set | The host name does not resolve: a typo, or a name that is not in DNS yet | Correct `postgres.external.host`. |
| Every wait line has `ETIMEDOUT`, `EHOSTUNREACH` or `ENETUNREACH`, with `postgres.external.host` set | The address does not answer from the cluster | Fix the network path to the database. |
| Every wait line has `ETIMEDOUT` and the final error says "The database accepted the connection but did not answer SELECT 1 within 3 seconds" | The server takes the connection and logs the client in but does not answer the check (for example a database that is stuck, or a proxy that accepts and forwards nothing). Each check is cut off after 3 s and its connection closed; not captured on a cluster | Look at the database or the proxy in front of it, not at the chart. The command ends no later than the budget plus 6 s. |
| No wait line, the error at once, exit 1 | An error that is not waited through: wrong credentials, a database or role that does not exist | Correct the credentials or the database name. |

To give the database longer, raise `auditRetention.migrate.databaseWaitSeconds` (a whole number from 0 to 3600) and Helm's `--timeout` together, because `--timeout` (5 minutes unless you set it) also bounds the hook: Helm stops waiting for the Job when it passes, whatever the pod is doing, so a budget longer than the timeout cannot be used. For example, `--set auditRetention.migrate.databaseWaitSeconds=600 --timeout 15m`. (`npm run dev:deploy` already runs its `helm upgrade` with `--timeout 8m`, in `scripts/deploy-dev-complete.sh`.)

**`0` restores the old immediate failure.** `--set auditRetention.migrate.databaseWaitSeconds=0` turns the wait off: the CLI makes no check of its own and exits 1 on its first error, with its stack trace, as in the incident above. It is useful for a mistyped `postgres.external.host`: that name is waited through like any other (`ENOTFOUND`), so with the default it takes up to 240 s to fail, with `ENOTFOUND` on every wait line, where `0` fails on the first attempt.

**What it does not cover.**
- The audit-retention CronJob does not wait. It also applies the migrations, runs daily with `backoffLimit: 1`, and so runs long after the database exists. Only the migrate Job gets the variable.
- A database that never comes up still fails the install, later than before, and Helm does not report `BackoffLimitExceeded` for it. The Job's first pod ends at the budget (240 s), the Job starts a second pod after its 10 s back-off, and Helm's default 300 s timeout fires while that pod is still waiting, so Helm reports a timeout. The cause is in the first pod's log (the wait lines and the last error), not in Helm's message: read it with the command above. The text of Helm's timeout message was not captured.
- `backoffLimit: 3` stays, because a pod can still die for a reason the wait does not cover (an eviction, a node drain, an out-of-memory kill).
- Helm still does not wait for the CNPG `Cluster`, and `scripts/deploy-dev-complete.sh` is unchanged: the wait is in the CLI.

## Every request gets 401 `Authentication is not configured` (GitHub issue #806)

```json
{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication is not configured. Set NLP_MS_AUTH_TOKEN in your deployment."}}
```

The server has no token: `NLP_MS_AUTH_TOKEN` is unset or empty and `NLP_MS_AUTH_DISABLED` is not `true`. Since #806 it refuses every request that needs authentication instead of serving it. The pod is Ready all the same (`/healthz` is public); its log holds an `ERROR` line at start that says so.

- **On Kubernetes:** `kubectl --namespace nlp-ms describe secret nlp-ms-secrets` lists the keys with their sizes and prints no value. `auth-token` must be there and not 0 bytes, under the Secret name `secrets.name` and the key `secrets.auth.keyName`. Set it, then restart: `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms` (a changed chart-owned Secret restarts the server by itself on `helm upgrade`).
- **To run without authentication:** `auth.enabled=false` on the chart, or `NLP_MS_AUTH_DISABLED=true` on a server you start yourself. See [A server with no token refuses requests](ai-engine/setup/authentication.md#a-server-with-no-token-refuses-requests) for what that opens.

## A follow-up gets 404 `SESSION_NOT_FOUND` during or after a rollout (GitHub issue #406)

**What you see.** An MCP request fails with HTTP 404, the code `SESSION_NOT_FOUND` and the message `Session not found`. It is a follow-up: any request after `initialize` (`notifications/initialized`, `tools/list`, `tools/call`) that carries an `Mcp-Session-Id` the pod that received it does not hold. A `GET` for such a session gets 405, not 404, and a `POST` that is not `initialize` and carries no `Mcp-Session-Id` gets the same 404.

**Why.** An MCP session lives in the memory of the pod that served `initialize`, and the chart sets no session affinity. A pod refuses a follow-up for a session it does not hold, unless `MCP_STATELESS_FALLBACK` is `true` on that pod. The usual causes:
- **A pod was replaced or restarted** (a rollout, a node drain, an out-of-memory kill). Its sessions are gone. A pod also drops a session after an idle hour, and one that never received a request after `initialize` after 5 to 10 minutes.
- **A rollout that adds or removes the fallback**, that is, a change of `replicaCount` between 1 and more than 1. The pod template changes, so old and new pods run side by side, and a follow-up that reaches a pod without the fallback is refused. Going from 1 to 2 (the only rollout measured, in [Capacity for a 1-to-N upgrade](analysis/deployment-configuration.md#capacity-for-a-1-to-n-upgrade) and by this change's integration test), a session the old pod held is served by the new pods, and after the rollout every follow-up works on every pod. Going from N to 1, a session held by a pod that ended is gone: that is reasoned from the chart and the design, not measured (the integration test checks only the end state at one replica), and so is what a rollout to more than 2 replicas does.
- **Named callers: the id is not this caller's** (GitHub issue #436). A session serves only the caller that opened it, so a client that changed to another caller's token, or two programs that share one session with different tokens, get 404. So does every id issued before named callers were switched on, or before `DISPATCH_TOKEN_SECRET` changed, once no pod holds it. The pod logs `MCP session refused: its id was not issued to this caller` with the caller. See [MCP sessions belong to their caller](ai-engine/setup/authentication.md#mcp-sessions-belong-to-their-caller).
- **More than one replica without the fallback.** Replicas created outside the chart (`kubectl scale`, an HPA of your own) do not set `MCP_STATELESS_FALLBACK`, so about (N-1)/N of follow-ups reach a pod that does not hold their session (reasoned, assuming the Service spreads requests evenly; not measured).

**What to do.**
- **Start a new session** by sending `initialize` again. The MCP specification requires a client to do this when it gets a 404, but a client library may not. The MCP TypeScript SDK's own client does not: its next request rejects with a `StreamableHTTPError` whose `code` is 404 (its message names `SESSION_NOT_FOUND` and has no "404" digits, so test the `code`), it sends no `initialize` and keeps its session id. An application built on it must close that client and connect a new one.
- **Wait for the rollout to finish** before judging the result, and change the replica count when your clients can reconnect. The order for going up and down is in [Rolling out and rolling back](analysis/deployment-configuration.md#rolling-out-and-rolling-back). If the rollout does not finish because a server pod stays `Pending`, see [Upgrade to more than one replica times out with a Pending server pod](#upgrade-to-more-than-one-replica-times-out-with-a-pending-server-pod).
- **Still 404 after the rollout, with `replicaCount` above 1:** check that the server container has `MCP_STATELESS_FALLBACK` set to `true`. The chart sets it above one replica; a release scaled outside the chart does not have it. Render with `replicaCount` instead of scaling by hand, so the chart also checks that Postgres is configured.

**What it does not cover.** A session id that a pod itself ended (a `DELETE`, or the idle hour) is served, not refused, when the fallback is on: the pod cannot tell it from one another pod holds. A `DELETE` for a session another pod holds is answered 405 with the fallback on (and 404 with it off), which a client should treat as "already gone or held elsewhere": the session is not ended early, and the pod that holds it ends it after its idle hour. Known limitations are in [Known limitations above one replica](analysis/deployment-configuration.md#known-limitations-above-one-replica).

## A pod refuses `initialize` with 503, session limit reached (GitHub issue #438)

**What you see.** An MCP `initialize` fails with HTTP 503, a `Retry-After: 60` header and a JSON-RPC error body, and no `Mcp-Session-Id` is issued. Captured from a server started with `MCP_MAX_SESSIONS=1` and one session held:

```
HTTP 503 retry-after=60 content-type=application/json
{"jsonrpc":"2.0","error":{"code":-32000,"message":"Server busy: this server already holds its limit of 1 MCP sessions. Retry later."},"id":null}
```

The server log has one warning, at most once a minute, with the number of refusals it stands for:

```
WARN [MCPServer] MCP session limit reached: initialize refused {"heldSessions":1,"maxSessions":1,"refusedSinceLastLog":1}
```

**Why.** One pod holds at most `MCP_MAX_SESSIONS` sessions (chart value `mcp.maxSessions`, default 10000). A session is about 42 KiB of heap (measured on an empty session), so 10000 is about 410 MiB of the 2 Gi default limit. The pod refuses a new `initialize` past the cap and keeps every session it holds: it does not evict, because under a flood the sessions that look oldest are the real ones. A session leaves the count when it is ended with `DELETE`, when its transport closes, or when the reaper removes it (idle one hour; 5 to 10 minutes if no request ever followed its `initialize`). The cap is per pod: with N replicas the deployment holds up to N times it. A `DELETE` that reaches a pod that does not hold the session frees nothing, so behind several replicas without affinity slots free up mainly through the reaper.

**What to do.**
- **A legitimate client:** retry the `initialize` after the `Retry-After` time. Sessions that are held are not affected.
- **Find out whether it is a flood:** read `heldSessions` on the `Session initialized` and `Session closed` lines of the pod's log. A count that climbs with no matching closes, from clients that never send `notifications/initialized`, is a flood: those sessions are reaped after 5 to 10 minutes. With authentication switched off (`NLP_MS_AUTH_DISABLED=true`), anyone can send `initialize`; an ingress rate limit is the lever that bounds the rate.
- **Raise or lower the cap:** set `mcp.maxSessions` in the chart values. It must be a whole number of at least 1: the chart refuses to render `2.5`, `0`, a negative number or `10k`, and names `mcp.maxSessions`. A string of digits is read as decimal, leading zeros included (`"010"` renders `10`, `"0010000"` renders `10000`); a string of zeros is refused. A `MCP_MAX_SESSIONS` set outside the chart (`extraEnv`, `kubectl set env`) is checked by the server instead: it ignores anything that is not a positive integer (`0`, a negative number, `10k`, `1e3`), logs `MCP_MAX_SESSIONS is not a positive integer: using the default` once at startup and uses 10000. Lower it for a pod with less memory than 2 Gi.
- **There is no held-sessions metric.** The repository has no metrics system, so the count is in the logs only.

## A request is refused with 400 because its JSON-RPC id is already in flight (GitHub issue #436)

**What you see.** A `POST` to a held session fails with HTTP 400 and a JSON-RPC error with code `-32600`. Captured from a batch that repeats id 5 (a request that reuses an id still in flight on the session gets the same body):

```
HTTP 400 content-type=application/json
{"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid Request: a request with this id is already in flight on this session"},"id":null}
```

The server log has one warning with the session reference and the reason, never the id value. The same message is logged for all three refusals below (a duplicate id, an id that is too long, a session at its held-ids limit); the `reason` field tells them apart (`duplicate`, `id-too-long`, `too-many-ids`):

```
WARN [MCPServer] MCP request refused: a request id is already in flight, too long or too many are held {"sessionRef":"6ef1f930ad80","reason":"duplicate","duplicates":1}
```

**Why.** The MCP SDK keeps one stream per JSON-RPC request id and does not reject a second request that reuses an id still in flight: it would take over the first request's stream, and the owner would never get its answer. The server refuses the second request before the transport sees it; the first request completes. An id is in flight from the moment its POST is accepted until that POST's response has been written to its end, so reusing an id after its request has been answered works. If the client's connection drops first, the id stays refused until the session ends: the tool call keeps running and the SDK still routes its result to a stream, so a reuse that was accepted would be given the earlier request's result.

**Two bounds on the ids a session holds.** A request whose string id is longer than 128 characters is refused with 400 and `-32600`, message `Invalid Request: a request id is too long (at most 128 characters)`; a UUID is 36 characters. A session holds at most 1024 request ids (running requests and the ids that dropped or cancelled requests left behind): past that, a request with a new id gets HTTP 429 with `-32000` and a message telling the client to end the session and open a new one, because the ids held are only released when the session ends. The 429 message reads `This session holds 1024 request ids (those of requests that are running or were dropped or cancelled) and cannot take another: end the session and open a new one`. Both log the warning `MCP request refused: a request id is already in flight, too long or too many are held` with `sessionRef` and `reason` (`id-too-long`, `too-many-ids`), never the id; for a 129-character id the real line is `WARN [MCPServer] MCP request refused: a request id is already in flight, too long or too many are held {"sessionRef":"6ef1f930ad80","reason":"id-too-long"}`. Neither bound is configurable. If every session of a pod were malicious and full, the ids held would exceed the 2 Gi default memory limit (about 10 million dropped calls); that residual is accepted and lowering `MAX_HELD_REQUEST_IDS` in `src/interfaces/mcp-session-limits.ts` is the mitigation.

**What to do.** A client must not reuse a request id on a session while an earlier request with that id is unanswered (the MCP specification requires ids to be unique within a session). A retry after a timeout needs a new id. A request that was cancelled with `notifications/cancelled`, or whose connection dropped, is never answered on that connection, so its id stays refused until the session ends: a client that gets this 400 on a retry must use a new id (or start a new session).

**Reading the session lines.** The log never carries a full `Mcp-Session-Id`. `sessionRef` is the first 12 hex characters of the SHA-256 of the id, the same on every line of one session. To find a session's lines from an id you hold, compute it: `printf %s "<session id>" | shasum -a 256 | cut -c1-12`.

## Upgrade to more than one replica times out with a Pending server pod

**What you see.** A `helm upgrade` that raises `replicaCount` from 1 (for example `--set replicaCount=2 --wait`) ends, when its `--timeout` is over (5 minutes by default), with:

```text
Error: UPGRADE FAILED: context deadline exceeded
```

`kubectl get pods -n <namespace>` shows one server pod `Pending`, and `kubectl describe pod <pod> -n <namespace>` on it ends with an event that says why. Both were measured on a node left with 300m of free CPU (GitHub issue #406), and the two excerpts are two captures of one run, taken at different times, not one moment. First, `kubectl get pods` about 45 s into the upgrade (07:49:03; columns trimmed; the Pending pod is 29 s old):

```text
NAME                      READY   STATUS    RESTARTS   AGE
nlp-ms-659b67445c-bpczq   0/1     Pending   0          29s
nlp-ms-86f6f7f5f8-lx2zg   0/1     Running   0          29s
nlp-ms-86f6f7f5f8-s8kt7   1/1     Running   0          104s
```

Second, `kubectl describe pod <pod> -n <namespace>` on the same Pending pod, taken later in the run. The saved output has no time for it; that it was late is inferred from the event's own age, `x2 over 6m51s`, which puts it about 7 minutes after the pod was created, not 29 s. The output ends with this event:

```text
Warning  FailedScheduling  109s (x2 over 6m51s)  default-scheduler  0/1 nodes are available: 1 Insufficient cpu. no new claims to deallocate, preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.
```

The pods that were running keep serving, so nothing is down, but `helm history` shows the revision as `failed`.

**Why.** Raising `replicaCount` from 1 adds `MCP_STATELESS_FALLBACK`, which changes the pod template, so the Deployment runs old and new pods together. Going from 1 to 2 it ran **three** server pods at once for about a minute, two more than before the upgrade. The scheduler counts requests, so with the chart's defaults (200m CPU and 512Mi memory per server pod) the node needs 400m of CPU and 1024Mi of memory free. A node that has less leaves the third pod `Pending` for as long as the shortage lasts. A shortage of memory reads `Insufficient memory` instead. The chart has no `strategy` value, so the surge cannot be lowered through it.

**What to do.** In this order. The failed revision stays applied, with the new replica count and the fallback on, and the rollback in step 1 has to be the first Helm command that changes the release: measured on a failed 1-to-2 upgrade, the same rollback run after another upgrade left the fallback on and needed `--force` (see [After a failed upgrade](analysis/deployment-configuration.md#after-a-failed-upgrade) for the output).

In the commands, `<release>` is the Helm release name and `<namespace>` the namespace it is installed in (`helm list -A` shows both). `<chart>` is the chart you installed or upgraded from (a path such as `./charts`, or a chart reference; add the `--version` you used). `<deployment>` is the server's Deployment: the name of a server pod without its last two parts (the pod `nlp-ms-659b67445c-bpczq` above belongs to the Deployment `nlp-ms`), which `kubectl get deploy -n <namespace>` also lists. The chart (`nlp-ms.fullname` in `charts/templates/_helpers.tpl`) names it `fullnameOverride` if that is set. Otherwise it takes a *name*, which is `nameOverride` if that is set and `nlp-ms` if not, and the Deployment is the release name when the release name contains that *name*, and `<release>-<name>` when it does not. Either way the result is cut at 63 characters and loses a trailing `-`. So a release `nlp-ms` has the Deployment `nlp-ms`, a release `prod` has `prod-nlp-ms`, a release `prod` with `nameOverride=other` has `prod-other`, a release `my-other-prod` with `nameOverride=other` has `my-other-prod`, and a release `prod` with `nameOverride=prod-x` has `prod-prod-x` (all checked with `helm template`, not on a cluster). Taking the name from a server pod, as above, is the simplest way whatever the overrides are. `helm` and `kubectl` must point at the same cluster. The measured run was a release `nlp-ms` in the namespace `nlp-ms`, on a node with 300m of CPU free.

1. **Undo the failed upgrade first.** Read the `REVISION` and `STATUS` columns of `helm history <release> -n <namespace>`. Start at the `failed` revision of the upgrade that timed out (its `DESCRIPTION` reads `Upgrade "<release>" failed: context deadline exceeded`; an older, unrelated `failed` row is not it) and go down to the most recent revision before it whose `STATUS` is not `failed` (and not a `pending-…` one, which means a Helm operation is still running or was cut off). That is the `<good revision>` below. In the measured history it was revision 12, `deployed`, with revision 13 `failed` (the output is in [After a failed upgrade](analysis/deployment-configuration.md#after-a-failed-upgrade)). Do not take the row just above the failed one for granted: a history can hold several failed revisions in a row, and a rollback to a failed one is itself a release-changing command. Only that single failure was measured, so what the `STATUS` column shows after two failures in a row, or after a rollback or an upgrade, was not: read the column, do not count rows. Then roll back to the revision you found:

   ```bash
   helm rollback <release> <good revision> -n <namespace> --wait
   ```

   **If no such revision is left** (the first install failed, every earlier revision is `failed`, or `--history-max`, 10 revisions by default, has trimmed the good one away), there is nothing to roll back to. Do not guess a revision number and do not run `helm rollback`. Read the live Deployment first (`kubectl get deploy <deployment> -n <namespace> -o yaml`, and `kubectl get pods -n <namespace>`), and only then choose between fixing forward with a corrected `helm upgrade` and `helm uninstall <release> -n <namespace>`. An uninstall deletes what the release created, and `helm get manifest <release> -n <namespace>` lists it. Neither way was measured, and whether `helm upgrade` accepts a release that has no good revision was not tried.

   Do not run `helm upgrade <release> <chart> -n <namespace> --reuse-values --set replicaCount=1` instead: measured, it leaves the fallback on. Run no other release-changing Helm command before the rollback either. To check the result, read the live Deployment, not `helm get values`, which looks the same either way:

   ```bash
   kubectl get deploy <deployment> -n <namespace> -o yaml | grep -A1 MCP_STATELESS_FALLBACK
   ```

   With the flag on it prints `- name: MCP_STATELESS_FALLBACK` and, on the next line, `value: "true"`. It prints nothing when the Deployment has no such variable. A `NotFound` error means the Deployment name or the namespace is wrong, not that the flag is off, and a release that sets the variable itself in `extraEnv` (the chart allows that at one replica; checked with `helm template`) prints it too. If you did run another Helm command first, see [The fallback flag is still on at one replica after a failed upgrade](#the-fallback-flag-is-still-on-at-one-replica-after-a-failed-upgrade).
2. **Look at the room:** `kubectl get nodes` lists the nodes. Run `kubectl describe node <node-name>` on each node the server's pods can run on, and subtract the `Requests` of `Allocated resources` from the node's `Allocatable`. A pod needs one node with its whole request free, so the free room of several nodes does not add up for one pod (reasoned from how the scheduler places pods by requests; the measured cluster had one node). The arithmetic and the measured output are in [Capacity for a 1-to-N upgrade](analysis/deployment-configuration.md#capacity-for-a-1-to-n-upgrade).
3. **Make the room, after the rollback.** Two kinds of change differ in what they do to the Helm release:
   - **Adding capacity changes no release:** add a node, or stop other workloads that hold requests. No Helm command is involved, so this can be done at any time.
   - **Lowering the server's `resources.requests` is a release change:** it is an upgrade of its own (it changes the pod template too), so run it only after the rollback of step 1, never before it. What such an upgrade leaves behind when it runs on a failed revision was not measured, which is why the rollback comes first.

     ```bash
     helm upgrade <release> <chart> -n <namespace> --reuse-values --set resources.requests.cpu=<value> --wait
     ```

     Set `resources.requests.memory` instead when the event says `Insufficient memory`. `--wait` makes the command return once the replaced pod is Ready, so that step 4 starts from a settled release (the integration test for this change waits the same way).
4. **Retry the upgrade** once the room is there, with the same chart and `--version` as before, for example `helm upgrade <release> <chart> -n <namespace> --reuse-values --set replicaCount=2 --wait`. `--reuse-values` keeps the values the release has after the rollback, which are those of the good revision (measured: identical to revision 12's). The rollback undid every value the failed upgrade set, so pass again any other `-f` or `--set` it carried.

## The fallback flag is still on at one replica after a failed upgrade

**What you see.** After a failed upgrade to more than one replica, you set `replicaCount` back to 1 (`helm upgrade <release> <chart> -n <namespace> --reuse-values --set replicaCount=1`, or a plain `helm rollback`). The server runs one replica, but the live Deployment still has the flag:

```bash
kubectl get deploy <deployment> -n <namespace> -o yaml | grep -A1 MCP_STATELESS_FALLBACK
```

It prints `- name: MCP_STATELESS_FALLBACK` and, on the next line, `value: "true"`, where a release that never went above one replica prints nothing. `helm get values` looks as it did before the upgrade, so it does not show this: check the Deployment. What `<release>`, `<namespace>` and `<deployment>` stand for is explained under "What to do" in [Upgrade to more than one replica times out with a Pending server pod](#upgrade-to-more-than-one-replica-times-out-with-a-pending-server-pod). A `NotFound` error means the name or the namespace is wrong, and a release that sets the variable itself in `extraEnv` (the chart allows that at one replica) prints it too: this entry is for a release whose `helm history` shows a failed upgrade to more than one replica.

**Why.** The failed revision is the only one whose manifest has the flag. Helm patches against the previous revision's manifest, which has none, so no later upgrade or plain rollback removes it (measured with Helm v3.20.2).

**What to do.** The flag at one replica grants nothing new, so this is untidy, not unsafe. To remove it, run `helm rollback <release> <good revision> -n <namespace> --force --wait`. Here `<good revision>` is the revision that was live before the failed upgrade: in `helm history <release> -n <namespace>`, start at the failed revision and go down to the most recent one before it that is not `failed` (revision 12 in the measured history). It is not one that your own later commands created above the failed revision (an upgrade back to one replica, a plain rollback): `--force` to revision 12 is what was measured. The full rule is step 1 of the entry above, and so is what to do when no such revision is left (do not guess one: rollback cannot be used then, and neither an uninstall nor a fix-forward upgrade was measured). Had the rollback been the first Helm command after the failure, it would not have needed `--force`. `--force` deletes and recreates resources where it has to, so expect the server to be interrupted (for how long was not measured). See [After a failed upgrade](analysis/deployment-configuration.md#after-a-failed-upgrade).

## The chart refuses to render more than one server replica

**What you see.** `helm template`, `helm install` or `helm upgrade` fails while rendering `charts/templates/deployment.yaml` with `Error: execution error at (nlp-ms/templates/deployment.yaml:<line>:4): replicaCount is <value>, but ...`. Nothing is changed in the cluster. It happens when `replicaCount` asks for more than one server pod and something that must hold above one replica does not (GitHub issues #350 and #406).

| The message says | What it means | The fix |
|---|---|---|
| `replicaCount is <value>, but it must be a whole number of at least 0 (the number of nlp-ms server pods; at most 2147483647)` | The value is a fraction (`0.5`), negative (`-1`), a word (`two`), null, or above 2147483647 | Set a whole number from 0 to 2147483647. A numeric string such as `"2"` is judged by its value |
| `replicaCount is <value>, but no Postgres is configured (postgres.enabled is false and postgres.external.host is empty)` | Above one replica the spent-nonce store of dispatch tokens and verdicts must be the shared Postgres one. With none it is per process, so one resolve result could send one write per replica | Configure Postgres through the chart's values: `postgres.enabled: true`, or `postgres.enabled: false` with `postgres.external.host`. A `POSTGRES_HOST` in `extraEnv` does not count. Or set `replicaCount` to 1 (or 0) |
| `replicaCount is <value>, but extraEnv entry <n> defines POSTGRES_HOST` | An `extraEnv` entry replaces the chart's. An empty value, or a `valueFrom` or an expansion that resolves to one, makes every pod refuse every dispatch write (`SPENT_NONCE_STORE` is `postgres`), and the chart cannot read what they resolve to. `<n>` counts from 0 | Remove the entry and set the host through `postgres.external.host` |
| `replicaCount is <value>, but extraEnv entry <n> defines MCP_STATELESS_FALLBACK` | The chart owns this variable and sets it to `true` above one replica; an `extraEnv` entry would replace it | Remove the entry |
| `replicaCount is <value>, but extraEnv entry <n> defines SPENT_NONCE_STORE` | The chart owns this variable and sets it to `postgres` when it configures Postgres; an `extraEnv` entry would replace it, and `memory` would give every replica its own spent-nonce store (GitHub issue #421) | Remove the entry |
| `replicaCount is <value>, but postgres.external.host is "<host>": above one replica the host must be a literal` | The host contains `$(`. Kubernetes expands `$(VAR)` from a variable defined earlier in the container, and a reference to an empty one gives an empty `POSTGRES_HOST`, which makes every pod refuse every dispatch write | Set a literal host name |

Every message except the first also names the same way out: set `replicaCount` to 1 (or 0), where none of these checks applies. The value after `replicaCount is` is what the render read, so `replicaCount is 2` tells you which setting to look for.

**What the render does not check.** It reads this chart's values only. `kubectl scale`, an HPA of your own, or a variable set on the Deployment outside the chart (`kubectl set env`, a patch) bypasses it, and without Postgres still allows one write per replica. The full rules, and the real `helm template` output for each case, are in [More than one server replica](analysis/deployment-configuration.md#more-than-one-server-replica-github-issues-350-and-406).

## The chart refuses a `postgres.instances`, plugin `port` or `postgres.external.port` that is not a whole number (GitHub issues #488, #497)

**What you see.** `helm template`, `helm install` or `helm upgrade` fails while rendering with one of these (the output of `helm template ./charts --set <value>`; nothing is changed in the cluster):

```text
Error: execution error at (nlp-ms/templates/postgres-cluster.yaml:24:16): postgres.instances is "abc", but it must be a whole number of at least 1 (the number of CNPG Postgres instances; null leaves the CNPG default of 1).
Error: execution error at (nlp-ms/templates/plugin-deployment.yaml:8:13): plugins.agentic-tools.port is "8080.5", but it must be a whole number from 1 to 65535 (the port the plugin container listens on, which the chart sets as its PORT environment variable, and its Service and URL port).
Error: execution error at (nlp-ms/templates/deployment.yaml:196:12): postgres.external.port is 70000, but it must be a whole number from 1 to 65535 (the port of the external Postgres server, set as POSTGRES_PORT).
Error: execution error at (nlp-ms/templates/plugin-deployment.yaml:8:13): plugins.agentic-tools.port is required when image is set
```

**Why.** `postgres.instances` and the plugin `port` are written into the manifests as unquoted numbers, so the chart checks them instead of converting them. Before this check they went through `int`, which rendered `0` for `abc`, for a null `postgres.instances` and for a decimal given with `--set` (`2.7`, `8080.5`), and cut a float in a values file down to its integer part (`2.7` became `2`, `8080.5` became `8080`): a wrong value that deployed. `postgres.external.port` never went through `int`: it is written as a string, so the chart passed any text to `POSTGRES_PORT` as it was (`abc`, `0`, `70000`, `2.7`, `" 8080"`, `"0x1F"`, `1e3` all rendered). The server starts with any of them, because it checks `POSTGRES_PORT` only when it first uses Postgres. It then refused `abc`, `0`, `2.7` and a negative number: the migrate hook Job, which runs after the Deployment is applied, failed, every dispatch write was refused with `SPENT_NONCE_STORE_UNAVAILABLE`, and no audit row was written (an audit write fails open, so the request itself was still answered). It accepted `70000`, `1e3`, `" 8080"` and `"0x1F"` and read them as the ports 70000, 1000, 8080 and 31: `70000` is not a valid port, so it failed only when the server tried to connect, and the other three used the ports 1000, 8080 and 31. Since #497 the render stops first.

**Upgrading a release whose `postgres.external.port` is empty or null.** Before #497 such a release rendered a `POSTGRES_PORT` with no value, so the server counted its Postgres settings as incomplete: every dispatch write was refused with `SPENT_NONCE_STORE_UNAVAILABLE`, no audit row was written, and the migrate hook Job failed. Now `helm upgrade` stops at render with `postgres.external.port is null, ...` whenever the values it renders still leave `port` empty or null: the same values file (`-f`), the stored values with `--reuse-values` or `--reset-then-reuse-values`, or the stored values Helm reuses when you pass no values at all. An upgrade that passes `--set` or `-f` without those flags replaces the stored values and renders with what you gave it. Nothing is applied: Helm renders before it creates the release record or sends anything to the cluster, so no new revision exists and the running revision is left as it is (it was already refusing dispatch writes). Set `postgres.external.port` in your values file (`port: "5432"`), or add `--reuse-values --set-string postgres.external.port=5432` to the command, and upgrade again.

| Value | Rule | Renders |
|---|---|---|
| `postgres.instances` | a whole number of at least 1 | the number, unquoted |
| `postgres.instances` null (`null` in a values file or `--set postgres.instances=null`) | the field is left out and the CNPG Cluster CRD default of 1 applies (the CRD's `spec.instances` has `default: 1`, `minimum: 1`) | no `instances` line |
| `postgres.external.port`, when the chart uses an external Postgres (`postgres.enabled: false` and `postgres.external.host` set; GitHub issue #497) | a whole number from 1 to 65535; null is refused. Not read when the chart deploys its own CNPG Postgres, which has a fixed `5432` | the decimal text as the `POSTGRES_PORT` environment variable (a string, `"5432"`; the default is unchanged) |
| `plugins.<name>.port`, for a plugin with an `image` | a whole number from 1 to 65535; null is refused | the number, unquoted, in the container port, probes, Service and URL, and as the container's `PORT` environment variable (a string, `"9090"`; GitHub issue #505) |
| a string of digits (`--set-string`, a quoted value) | accepted, read as decimal: `"08080"` renders `8080`, `"02"` renders `2`; a string of zeros is refused | as above |
| `abc`, `0`, a negative number, `2.7`, `8080.5`, `70000`, `true`, an empty string | refused, from a values file and from `--set` alike | the render fails |
| a string that is not only digits, given with `--set` or `--set-string`: `"3.0"`, `"8080.0"`, `"0x1F"` | refused. For `postgres.instances` and the plugin `port`, before #488 these rendered `3`, `8080` and `31`, because `int` read the string, so they now fail where they used to render the right number; write `3` or `8080`. For `postgres.external.port`, before #497 the text passed through to `POSTGRES_PORT` unchanged (`"0x1F"` reached the server, which read it as 31) | the render fails |
| a whole float in a values file or `--set-json`: `3.0`, `8080.0`, `1e3` | accepted, rendered as a whole number | `3`, `8080`, `1000` |
| an unquoted number in a values file with a leading zero, an `0o` or `0x` prefix, or underscores: `05432`, `017`, `0o17`, `0x1F`, `1_000` | accepted, but YAML converts it before the chart sees it, so it is not the digits you wrote and the chart cannot tell (known limitation; the plugin `port` and `postgres.instances` behave the same, and it was so before #488 and #497). Quote the value (`port: "5432"`) or use `--set-string` to keep the digits as written. `--set` reads the digits as decimal instead: `--set postgres.external.port=017` renders `17` | `05432` renders `2842` (octal), `017` and `0o17` render `15`, `0x1F` renders `31`, `1_000` renders `1000` |

The check is the same helper that `mcp.maxSessions` uses (`nlp-ms.wholeNumber` in `charts/templates/_helpers.tpl`), so a leading zero is read the same way. A plugin that has only an `endpoint` has no port to check.

## The agentic-tools plugin refuses calls or does not start (GitHub issue #619)

Since #619 the plugin answers `POST /execute` only to a caller with a bearer token, and it does not start without its two tokens (a server token and a worker token; see [Plugin authentication](ai-engine/setup/deployment.md#plugin-authentication)). That is a breaking change, so an upgrade that has not provisioned the tokens fails in one of the ways below. The render errors and the plugin and worker logs below are from the committed chart and the committed plugin and worker code, run locally with throwaway tokens. The Helm behaviours (a rollback, an owner change, the KB sync hook) were observed with Helm 3.20.2 against a real API server that has no kubelet, so no pod existed and no Job ran: what only pods show (pod states, events, what an old server pod does against the new plugin) is described in words and marked as not run. The integration tests ran later on a Kind cluster (2026-12-16); they do not provoke these failures.

| What you see | What it means | The fix |
|---|---|---|
| `helm template`, `install` or `upgrade` stops while rendering `templates/secret.yaml` with `The chart renders the Secret "nlp-ms-secrets" (a secrets.* credential value is supplied, so the chart owns every key of it) and plugins.agentic-tools.auth.enabled is true, so the plugin needs two different tokens. Choose one: ...` | A `secrets.*` value, such as `secrets.auth.token`, is supplied, so the chart creates the whole Secret, and the two plugin token values are not both supplied. Nothing in the cluster changed: Helm renders before it sends anything | One of the three ways the message names: supply both `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`, or set `plugins.agentic-tools.auth.enabled=false`, or supply no `secrets.*` value and manage the whole Secret yourself. `helm upgrade --reuse-values` does not carry token values: pass them again |
| The same stop with `secrets.pluginServerToken.token and secrets.pluginWorkerToken.token hold the same value, but the plugin refuses to start with two equal tokens ...` | The two values are equal | Two different values: `openssl rand -hex 32` for each |
| The same stop with `Plugin authentication is not configured correctly: secrets.pluginServerToken.token has fewer than 32 characters` (or `contains a character that is not visible ASCII`) | The chart owns the Secret and a token value is one the plugin would refuse (after trimming: fewer than 32 characters, or a space, control character or non-ASCII character in it; a U+0085 (NEL) counts wherever it stands, at an edge too, because the chart's trim removes it and the plugin's does not). The message names the value and never prints it. Without this check the plugin pod would crash-loop during `helm upgrade --wait` | Supply a valid value for the one it names (`openssl rand -hex 32`) |
| The same stop with `plugins.agentic-tools.env names AGENTIC_TOOLS_AUTH_DISABLED, but the chart owns that variable of the plugin ...` (or `AGENTIC_TOOLS_SERVER_TOKEN`, `AGENTIC_TOOLS_WORKER_TOKEN`; with two or three of them the message lists each name once and reads `... but the chart owns those variables of the plugin: env entries of those names ...`) | An `env` entry of the plugin overrides the chart's own entry of that name: it would switch authentication off, or put a token into the Deployment in place of the Secret reference. It applies with authentication on or off, and to an external plugin | Remove the entry. Switch authentication off with `plugins.agentic-tools.auth.enabled=false`, and supply tokens with `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token` or the keys of your own Secret |
| The same stop with `plugins.agentic-tools.env is a map, but it must be a list (or unset) ...` (or `plugins.agentic-tools.envFrom`, and `is a string`, `is a float64` for a number, and so on for what you wrote) | `plugins.agentic-tools.env` or `envFrom` is not a list. `env: {}` and `envFrom: {}` are the usual cause: before #619 they rendered without an error (checked against the chart of `main`), and now they stop the render, because the chart reads the entries of the list to keep its own variables out of the plugin's env and cannot vouch for another shape. It applies with authentication on or off, and to an external plugin (an `endpoint` and no `image`); a plugin with `enabled: false` is not checked. For a map Helm 3.20.2 also prints `coalesce.go:319: warning: destination for nlp-ms.plugins.agentic-tools.env is a table. Ignoring non-table value ([])` lines on stderr before the chart's error: one per key under `--reuse-values`, two per key for a plain upgrade with no values flag and for an install with `env: {}` in a values file. The chart's message is the one to act on. The message names the key and the kind and never prints the value. A release of `main` can **store** `env: {}` (it was accepted), and `helm upgrade --reuse-values` of such a release is refused by this error even when you change no env value, and so is a plain `helm upgrade` with no values flag, which reuses the stored values (both observed with Helm 3.20.2 against a bare kube-apiserver) | Write it as a list: `env: []` (or `envFrom: []`) in a values file. An upgrade that carries a values flag (`-f` or `--set`, each run on its own; `--set-json` is a values flag of the same kind but was not run on its own) and no `--reuse-values` does not reuse the stored values, so `env: []` or leaving the key out works there, but give every other value the release needs again, because a values flag drops the stored ones; a plain `helm upgrade` with no values flag is refused and the release is unchanged. With `--reuse-values` a stored value is not dropped by deleting the key or by setting it to `null` (`--set-json` or `-f`; `--reset-then-reuse-values` stayed refused too), so pass `--set-json 'plugins.agentic-tools.env=[]'` (`...envFrom=[]` for `envFrom`) or `env: []` in a `-f` file (observed for a stored `{}`): the message gives the `--set-json` form for the key it names, one key at a time, so a release that stores both needs both. If the stored value is a non-empty map, Helm prints it on stderr in a `coalesce.go:316` warning when `[]` replaces it, so look at `helm get values <release>` first; `--reset-values` with every value given again printed no such line. What was observed for each way of upgrading is in [Plugin authentication](ai-engine/setup/deployment.md#plugin-authentication) |
| The same stop with `plugins.agentic-tools.env[1] is a string, but each entry must be a map with a string name ...` (or `is a slice` for a nested list, `is a float64` for a number, `is a bool`, `is null`; or `is a map with no name`, `is a map whose name is a float64`, `is a map whose name is empty`). The number in the brackets is the position in the list, counted from 0 | The entry that position names is not a map with a non-empty string `name`, so the chart cannot read which variable it sets: a string such as `"LOG_LEVEL=debug"`, a list inside the list, a number or `null`; or a map with no `name` (a capitalised `Name` and `name: null` count as no name), a `name` that is not a string (`name: 5`) or an empty `name`. The first such entry stops the render, even when an earlier entry names a variable the chart owns. It applies with authentication on or off and to an external plugin; a plugin with `enabled: false` is not checked. The message names the position and the kind (Go's: `slice` is a list, `float64` is a number) and never prints the entry's value | Rewrite or remove that entry: a map with a lower-case `name` and a `value` or a `valueFrom`, as `- name: LOG_LEVEL` followed by `value: debug`. On a release that **stores** the list (an external plugin of `main` accepted a list with a bad entry), `--reuse-values` does not drop it when the key is deleted or set to `null`, and only a list replaces it: if the bad entry was the only one, pass `--set-json 'plugins.agentic-tools.env=[]'`, not a deleted key or `null` (observed with Helm 3.20.2: over a stored list of one string entry `--set-json 'plugins.agentic-tools.env=[]'` was accepted, and a stored list of one map with no name was not cleared by `--set-json 'plugins.agentic-tools.env=null'`). `env: []` in a values file was not observed over a stored list (it was over a stored `{}`) |
| The same stop with `plugins.agentic-tools.auth.enabled is "false", but it must be true or false ...` | `--set-string` made the string `"false"`, which the chart does not read as `false` | Use `--set plugins.agentic-tools.auth.enabled=false`, or a boolean in a values file |
| The plugin pod stays in `CreateContainerConfigError` after an install or upgrade, and `kubectl describe pod` shows an event that names a missing key (what Kubernetes does with a missing key that is not optional; seen on Kind, GitHub issue #726) | You own the Secret (no `secrets.*` value supplied) and it lacks `plugin-server-token` or `plugin-worker-token`, or the names you gave `secrets.pluginServerToken.keyName` and `secrets.pluginWorkerToken.keyName`. The plugin's `secretKeyRef`s are not optional, on purpose. The chart cannot see your Secret, so the render passed and the release showed `deployed` | Add the keys to the Secret `secrets.name`, then restart the server Deployment: `kubectl rollout restart deployment/<fullname>` (in the release namespace). The server that the same upgrade rolled started without its token, reads none until it is restarted, and a second `helm upgrade` with the same values restarts nothing (see [Install and upgrade, in this order](ai-engine/setup/deployment.md#install-and-upgrade-in-this-order), step 6). If the plugin pod does not start once the keys exist, delete it and its Deployment makes another |
| The plugin pod starts and exits, then restarts, and its log has `plugin_auth_config_invalid` | The keys exist but a token is not acceptable: empty, shorter than 32 characters, not visible ASCII, or the two are equal. This is a Secret you own: when the chart owns the Secret it refuses such a value at render time (the row above), and it cannot see yours, so the plugin finds it at start. The line names the variables and never a value | Fix the Secret's value (`openssl rand -hex 32`), then restart the plugin Deployment |
| A worker (KB sync, KB reconcile or an ingest Job) logs a WARN with `Plugin discovery was refused by the plugin` and `"status":401`, and then exits with `Required plugins failed to discover: agentic-tools` | The plugin refused the worker's token: it is not the one the running plugin holds. Usually the Secret was changed and the plugin was not restarted, or the worker's pod has an older value | Make the Secret and the running plugin agree: restart the plugin as in the rotation steps of [Plugin authentication](ai-engine/setup/deployment.md#install-and-upgrade-in-this-order), then run the worker again (a CronJob picks the value up on its next pod) |
| A worker logs `Plugin discovery failed because its credential variable is not set, is empty or is not a valid token` with `"tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"` | The worker's variable is empty. Its `secretKeyRef` is `optional: true`, so a Secret without the key starts the pod with an empty variable, and the client refuses to send a request without a token | Add `plugin-worker-token` to the Secret (or the name you configured), or fix its value, then run the worker again |
| The server's log has the same `Plugin discovery was refused by the plugin` WARN with `"status":401`, or the plugin's tools are missing | The server's token is wrong, or this is a rollout: an older server image drops `tokenEnvVar`, sends no token and is answered with 401 by the new plugin until it is replaced. An ingest Job that an old server pod built has no token either and fails | Wait for the rollout to end, then run the failed ingest again. If the plugin was down for more than 10 minutes the server stopped looking for it: restart the server Deployment. Read the server's log for the plugin after every upgrade |
| A call to the plugin that worked fails: the client's error is `Plugin returned HTTP 401` (or `403`), and the server's log has no `Plugin discovery was refused by the plugin` line | Discovery had already succeeded, and only a refused discovery is a warning in the caller's log. A refusal of a later call reaches the caller as an error, and the code that made the call decides whether to log it and at which level. For a 401 the server holds a token that the running plugin does not, for example after the Secret was changed and only the plugin was restarted (the case of GitHub issue #639, below). For a 403 a worker asked for a tool outside its seven | Read the plugin's own log first: it has one line for every refusal, `plugin_auth_refused` with a `reason` for a 401 and `plugin_tool_denied` with the tool for a 403 (shown below). For a 401 make the Secret agree with the running plugin and server, restarting the plugin Deployment and the server Deployment as in the rotation steps of [Plugin authentication](ai-engine/setup/deployment.md#install-and-upgrade-in-this-order) |
| The server's or a worker's log has one `Plugin request failed at the transport level` WARN per attempt with `"errorName":"TypeError","causeCode":"UNKNOWN"` for a plugin whose entry has `tokenEnvVar`, and the error is `Failed to communicate with plugin (TypeError: UNKNOWN)` | Among other causes, this is what a **redirect** looks like. A request that carries the token is sent with `redirect: 'error'`: the plugin never redirects, and `fetch` would otherwise send the `Authorization` header on to a redirect target of the same origin. So a proxy or ingress in the path that answers `POST /execute` with a 301, 302, 303, 307 or 308 (http to https, a trailing slash, a moved path) fails the call, and nothing of the redirect (its target, the `Location` value) is written. The text cannot tell it from any other `fetch failed` that has no error code, because the client writes only literals from a fixed table. Discovery retries it like any transport failure: a plugin that is not `required` goes to the background retry, and a required one fails discovery. A plugin entry without `tokenEnvVar` is not affected: it follows redirects | Send the same request **without a token** to the configured URL and read the status and where it points (a placeholder URL, never a token): `curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' -X POST -H 'Content-Type: application/json' -d '{"hook":"describe"}' <url>/execute`. Against a local throwaway server that redirects `/execute` to `/execute/` it printed `308 http://127.0.0.1:46153/execute/`; against one that answered 401 it printed `401` and an empty redirect URL. A 3xx and a redirect URL mean `<url>/execute` is not the address that answers the `POST`. The client calls `<url>/execute`, so read the redirect URL against that. If it **ends in `/execute`**, the redirect moves the base (http to https, another host or port, a path prefix): put the part before `/execute` in the plugin's `url` (in the chart, `endpoint` of an external plugin) and run the same `curl` against it, which must print no redirect URL. If it **does not end in `/execute`** (a trailing slash on `/execute`, a different path, and the `308 http://127.0.0.1:46153/execute/` above is this case), this client cannot follow it for any plain base URL: a `url` of `http://127.0.0.1:46153/execute/` would make the client call `http://127.0.0.1:46153/execute//execute`, not the target. The proxy or ingress has to answer `POST /execute` itself, without a redirect, or be reconfigured. See [Plugin credential: `tokenEnvVar`](ai-engine/setup/deployment.md#plugin-credential-tokenenvvar). No 3xx and no redirect URL means the cause is something else. A plugin that is down writes `"causeCode":"ECONNREFUSED"` (a closed local port gave that code in `fetch` on Node v26.14.0), and an `UNKNOWN` can also be another failure whose code is not in the client's table, such as an `https` URL on a port that speaks plain HTTP (`fetch` gave `ERR_SSL_WRONG_VERSION_NUMBER`) |
| `helm upgrade` fails at the KB sync hook (`post-upgrade hooks failed: job ...-kb-sync-...-init failed: BackoffLimitExceeded`, see [the hook entry above](#nlp-ms-secrets-disappears-or-the-deploy-stops-on-the-kb-sync-hook)) | The hook worker found no usable plugin within about a minute: the plugin was not Ready yet (no `--wait`), a key is missing, or the worker token is wrong. A failed hook fails the release, which stays `failed`, and the failed hook Job stays in place, until the next `helm upgrade` replaces it. The hook Job has `backoffLimit: 1`, so a failing hook makes two pod attempts and takes about two minutes or more to fail (the Job-level time was not measured) | Fix the keys (your Secret) or the values (the chart's), then `helm upgrade --wait` again, or `helm rollback`. Observed on an upgrade with Helm 3.20.2: without `--wait` the hook Job existed about 2 seconds in, while no Deployment was Ready; with `--wait` the hook Job was not created until the Deployments were Ready (in the test they never were, and the upgrade ended with `context deadline exceeded`) |
| `helm upgrade` ends with `post-upgrade hooks failed: 1 error occurred:` and `timed out waiting for the condition`, not with the worker's failure | The `--timeout` ended while the hook Job was still running. A failing hook makes two pod attempts, about a minute each (`backoffLimit: 1`), and Helm's default `--timeout` is five minutes; a value under about two minutes can end it this way. The text was seen from a hook whose Job never finished under a 25-second `--timeout` | Give `--timeout` room for an image pull and two attempts, then read the hook's pod log (`kubectl logs` of the Job's pods, while the failed Job is still there) for the worker's own failure |
| After a `helm rollback` or an upgrade, a key your values no longer supply is still in `nlp-ms-secrets` | You own the Secret, which Helm never changes, or an earlier chart wrote it with `stringData`, from which Helm never removed a key (GitHub issue #641) | Remove it by hand, then restart the pods: see [Keys left behind](ai-engine/setup/deployment.md#keys-left-behind-by-an-earlier-chart-version), and for the plugin keys after a rollback [Rollback](ai-engine/setup/deployment.md#rollback-and-removing-the-keys-it-leaves) |
| `helm install` stops with `Secret "nlp-ms-secrets" in namespace "<namespace>" exists and cannot be imported into the current release: invalid ownership metadata` | You gave the chart a `secrets.*` value while `secrets.name` names a Secret you created yourself, so the chart tries to own an object it did not create. Your Secret is untouched. Do **not** answer it with `helm install --take-ownership`: Helm then adopts the Secret and overwrites its values with the chart's (the `auth-token` value changed in the test) | Change owner the supported way, by copying to a new name: [Changing who owns the Secret](ai-engine/setup/deployment.md#changing-who-owns-the-secret) |
| `helm rollback` ends with `Error: no Secret with the name "nlp-ms-secrets" found` and the release is `failed` | The Secret carried `helm.sh/resource-policy: keep` and an upgrade to an operator-owned release kept it as an orphan; Helm does not adopt it again when the rollback renders it. Do not use that annotation to hand a Secret over | Recreate or remove the orphan, see [Changing who owns the Secret](ai-engine/setup/deployment.md#changing-who-owns-the-secret), then roll back again |
| You edited `plugin-server-token` or `plugin-worker-token` by hand in a chart-owned Secret and the next `helm upgrade` put the chart's value back | Observed with Helm 3.20.2: a hand edit of a key the chart renders is reverted by any upgrade, even one with identical values. A key the chart does not render survives | A chart-owned Secret has one owner: change the value in your values file, or switch to a Secret you own |
| A call gets 403 | The worker token asked for a tool outside its seven (`plugin_tool_denied`), or named a collection other than `knowledge-base` (`plugin_collection_denied`). That is a refusal working as designed, or a worker that now needs more than it has | See the plugin's lines below. Your own scripts that work on another collection need the server token. A shipped worker that is refused is a bug to report: both rules are in `packages/agentic-tools/src/auth.ts` and its tests |

**What a refused discovery looks like in a worker's log.** The KB reconcile worker, run against a plugin that holds a different worker token, wrote this (each failed attempt writes one WARN, two here, then the worker exits with status 1; the stack that follows the error is cut):

```text
[2026-12-12T16:27:15.643Z] INFO [KnowledgeReconcileWorker] Starting plugin discovery {"pluginCount":1,"plugins":["agentic-tools"]}
[2026-12-12T16:27:15.667Z] WARN [KnowledgeReconcileWorker] Plugin discovery was refused by the plugin {"plugin":"agentic-tools","status":401}
[2026-12-12T16:27:16.671Z] WARN [KnowledgeReconcileWorker] Plugin discovery was refused by the plugin {"plugin":"agentic-tools","status":401}
[2026-12-12T16:27:16.671Z] WARN [KnowledgeReconcileWorker] Some plugins failed initial discovery {"failed":["agentic-tools"],"willRetryInBackground":[]}
PluginDiscoveryError: Required plugins failed to discover: agentic-tools
```

The same worker with `PLUGIN_AUTH_AGENTIC_TOOLS` unset wrote, in place of the 401 lines (one WARN per attempt, two here):

```text
[2026-12-12T16:27:16.902Z] INFO [KnowledgeReconcileWorker] Starting plugin discovery {"pluginCount":1,"plugins":["agentic-tools"]}
[2026-12-12T16:27:16.903Z] WARN [KnowledgeReconcileWorker] Plugin discovery failed because its credential variable is not set, is empty or is not a valid token {"plugin":"agentic-tools","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}
[2026-12-12T16:27:17.905Z] WARN [KnowledgeReconcileWorker] Plugin discovery failed because its credential variable is not set, is empty or is not a valid token {"plugin":"agentic-tools","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}
[2026-12-12T16:27:17.905Z] WARN [KnowledgeReconcileWorker] Some plugins failed initial discovery {"failed":["agentic-tools"],"willRetryInBackground":[]}
PluginDiscoveryError: Required plugins failed to discover: agentic-tools
```

The KB sync worker, which tries discovery 6 times, 10 seconds apart, gave up with exit status 1 after 57 seconds in the same two cases, and in a third in which its config had no `tokenEnvVar` at all (what a worker, an ingest Job or a server built by the previous release sends): the same `refused by the plugin ... "status":401` line. A worker with the right token discovered the plugin's 17 tools. The pod that this runs in, and the Job around it, were not run.

Before #619 such a failure was logged at debug, so the worker's log showed only the last line (`Required plugins failed to discover: agentic-tools`) and not why. No line holds a token or any text the plugin sent. A failure with no connection, or a timeout, is still logged as it was.

**Only a refused discovery is a warning in the caller's log.** After discovery has succeeded, a refusal of a later call (a server whose token went stale after a rotation that restarted only the plugin, or a worker that asks for a tool outside its seven) reaches the caller as an error with the fixed text `Plugin returned HTTP 401` or `Plugin returned HTTP 403`, with no body and no token. The plugin client and `PluginManager.invokeToolOnPlugin` write no line for it at info, warn or error. Whether the code that made the call logs it, and at which level, is that code's choice. The plugin's own log, below, has a line for every refusal, so that is where to look. A throwaway script (not committed) discovered a local stand-in for the plugin that answers 401 to `vector_list` and 403 to `kubectl_apply`, called both tools through `invokeToolOnPlugin`, then called `vector_list` through `createToolExecutor`, the executor of the AI tool loop and one caller that does log. It printed this (its own format, not the server's log format; a stand-in, not the plugin):

```text
invokeToolOnPlugin(vector_list) threw PluginClientError: "Plugin returned HTTP 401" (status 401)
invokeToolOnPlugin(kubectl_apply) threw PluginClientError: "Plugin returned HTTP 403" (status 403)
createToolExecutor result: "Error: Plugin returned HTTP 401"
ERROR Plugin invokeToolOnPlugin failed with exception {"tool":"vector_list","plugin":"agentic-tools"}
```

The two `invokeToolOnPlugin` calls wrote nothing at info, warn or error. The `ERROR` line is the executor's own: it names the tool and the plugin, not the status.

**What the plugin logs about a refusal** (one line per refused call, from the plugin started with throwaway tokens: no header, a wrong token, then the worker token asking for `kubectl_apply` and for `vector_search`; the tool name is logged only for a registered tool, `unregistered` for any other string):

```text
{"level":"warn","event":"plugin_auth_refused","reason":"missing"}
{"level":"warn","event":"plugin_auth_refused","reason":"invalid"}
{"level":"warn","event":"plugin_tool_denied","callerClass":"worker","tool":"kubectl_apply"}
{"level":"warn","event":"plugin_tool_denied","callerClass":"worker","tool":"vector_search"}
```

A tool of the worker's list that names another collection is logged without the collection, which is the caller's text. The plugin, started from source with throwaway tokens against a local Qdrant and sent `vector_delete` for `capabilities` with the worker token, answered 403 and wrote (GitHub issue #644):

```text
{"level":"warn","event":"plugin_collection_denied","callerClass":"worker","tool":"vector_delete"}
```

**What the plugin logs when it cannot start.** With `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN` both set to a value of fewer than 32 characters, it exited with status 1 and never listened, after writing:

```text
{"level":"error","event":"plugin_auth_config_invalid","message":"Plugin authentication is not configured correctly: AGENTIC_TOOLS_SERVER_TOKEN has fewer than 32 characters; AGENTIC_TOOLS_WORKER_TOKEN has fewer than 32 characters. Set AGENTIC_TOOLS_SERVER_TOKEN and AGENTIC_TOOLS_WORKER_TOKEN to two different tokens of at least 32 visible ASCII characters (for example the output of \"openssl rand -hex 32\"), or set AGENTIC_TOOLS_AUTH_DISABLED=true to run without authentication."}
```

**The dev cluster and the integration runner** supply the tokens themselves (see [Dev and Test Environments](dev/dev-environment.md)); a dev script stops before it writes the Secret when `NLP_MS_DEV_PLUGIN_SERVER_TOKEN` or `NLP_MS_DEV_PLUGIN_WORKER_TOKEN` is shorter than 32 characters, holds a character that is not visible ASCII, or equals the other, and its error names the key and the variable and never the value. They no longer write a fixed value: each token is the variable when it is set (used as it is, whatever it holds), else the value `nlp-ms-secrets` already holds if the scripts accept it (the plugin's rule, a little stricter: no space at either end; and it is not an old fixed value and not equal to the other token), else a new `openssl rand -hex 32` (GitHub issue #640), and a cluster that still holds either of the two old values that were published in the repository gets a new token for it on its first redeploy, unless a variable sets that value. A token that changes in an existing cluster, or that the Secret no longer holds while the plugin Deployment still runs (a deleted Secret, a `helm rollback`), **restarts nothing** (a pod reads its token when it starts, and GitHub issue #639 is closed as not planned: rotating an operator-owned Secret is an explicit restart). The running plugin and server keep the old tokens. If the worker token changed, the KB reconcile CronJob and new ingest Jobs, which read it when their pod starts, get 401 from the plugin (`Plugin returned HTTP 401`); if the server token changed, the server's calls get 401 while only one of the plugin and the server has restarted. Restart the plugin and then the server: `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-stack-agentic-tools`, then `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms`. The scripts print those two commands when they change a token.

**The NetworkPolicy** (`<release>-agentic-tools`) can also stop a legitimate caller on a cluster that enforces policies, if your CNI does not admit the kubelet's probes (the plugin pod never becomes Ready) or `kubectl port-forward` to the plugin, or if the caller's pod carries none of the four label sets it admits. Both were admitted with Calico v3.33.1 (GitHub issue #694); other network plugins were not run. Set `plugins.agentic-tools.networkPolicy.enabled=false` to take the policy away: the token still applies.

## TLS between the plugin and its callers fails (GitHub issue #646)

This applies with `plugins.agentic-tools.tls.enabled=true` (see [TLS between the plugin and its callers](ai-engine/setup/deployment.md#tls-between-the-plugin-and-its-callers)). A caller that cannot verify the plugin sends it nothing. `helm upgrade --wait` can still succeed and every probe stay green, because the kubelet does not verify the certificate and the server's readiness does not depend on the plugin, so read the logs.

What the server logged when its CA bundle held another CA than the one that signed the certificate:

```text
[2026-12-18T11:59:33.086Z] WARN [PluginManager] Plugin request failed at the transport level {"plugin":"agentic-tools","hook":"describe","errorName":"TypeError","causeCode":"TLS_LEAF_UNVERIFIED"}
[2026-12-18T11:59:33.086Z] WARN [PluginManager] Plugin discovery failed because its certificate could not be verified {"plugin":"agentic-tools","code":"TLS_LEAF_UNVERIFIED"}
[2026-12-18T11:59:34.091Z] INFO [PluginManager] Plugin discovery complete {"discovered":0,"totalTools":0,"pendingBackgroundRetry":1}
```

A failed discovery writes the `WARN` `Plugin discovery failed because its certificate could not be verified` with a `code`; a failed later call writes `Plugin request failed at the transport level` with the same value as `causeCode`.

| Code | What it means | The fix |
|---|---|---|
| `TLS_LEAF_UNVERIFIED` (Node's `UNABLE_TO_VERIFY_LEAF_SIGNATURE`) | Nothing in the CA bundle signed the certificate the plugin sent: the wrong CA is in the ConfigMap, or `tls.crt` lacks its intermediate | Put the signing CA in the bundle; put the intermediates after the leaf in `tls.crt` |
| `TLS_ISSUER_UNKNOWN` (Node's `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`) | The plugin sends an intermediate, and the bundle lacks the CA that signed it | Put the root CA in the bundle |
| `SELF_SIGNED_CERT_IN_CHAIN` | `tls.crt` ends in a root that is not in the bundle | Put that root in the bundle, or use a certificate of the CA the bundle holds |
| `DEPTH_ZERO_SELF_SIGNED_CERT` | The plugin's certificate is self-signed and not in the bundle | Sign it with a CA, or put the certificate itself in the bundle |
| `CERT_SIGNATURE_FAILURE` | The bundle holds a CA of the same name with another key, and the certificate has no authority key identifier | Add the identifier, or give the new CA a new name ([the `openssl` recipe](ai-engine/setup/deployment.md#tls-between-the-plugin-and-its-callers) does both) |
| `ERR_TLS_CERT_ALTNAME_INVALID` | The certificate does not have the host name of the URL | Issue it for `<release>-agentic-tools.<namespace>.svc.cluster.local` (an external plugin: the host of `endpoint`) |
| `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID` | The dates of the certificate or of a CA in the bundle, or a node's clock | Renew it, or fix the clock |
| `EPROTO` | The listener does not speak TLS: the rollout of switching TLS on or off, or a plugin image from before TLS | Wait for the rollout; check the plugin's image |

| What you see | What it means | The fix |
|---|---|---|
| `Plugin discovery failed because its CA bundle cannot be used` (with `caCertFile`), or the error `Plugin CA bundle cannot be read or holds no certificate` | The file in the caller's pod holds no certificate, or cannot be read | Check the ConfigMap's `tls.caBundle.key` |
| The new plugin pod stays in `ContainerCreating` | The Secret `tls.secretName` does not exist. The old pod goes on serving | Create it |
| New server or worker pods stay in `ContainerCreating` | The ConfigMap `tls.caBundle.configMapName` does not exist, or lacks the key | Create it |
| The plugin pod exits and restarts; its log has `plugin_tls_config_invalid` | The message says which: a file that cannot be read or parsed, a key of another certificate, an expired or not yet valid certificate | Replace the Secret |
| The plugin logs `plugin_tls_reload_failed` | A replaced pair was refused for one of the same reasons. It goes on serving the old one | Fix the Secret; no restart needed |
| The plugin logs `plugin_tls_certificate_expiring` | The served certificate has fewer than 14 days left | Renew it. Once it expires, every call fails while the pod looks healthy |

The server stops retrying discovery 10 minutes after it starts. If you fixed the certificate or the bundle later than that, restart the server.

## Reading an error in the server log (GitHub issue #534)

A line written by `logger.error(message, error)` or `logger.fatal(message, error)` carries the error as `"error":{...}` in the JSON after the message. Since #534 the object is bounded and has no raw stack text, so read it like this:

| Field | What it holds |
|-------|---------------|
| `error.name` | The error's name, cut to 100 characters, on one line and redacted. A value that is not an `Error` is named by its type (`string`, `object`) |
| `error.message` | The error's message, cut at 500 characters (`...(truncated)` ends a cut one), on one line and redacted. A message that cannot be read is `[unprintable error]` |
| `error.stack` | The stack frames only, on one line (`at fn (file:line:col) at ...`), at most 30 frames and 4000 characters, redacted. The header (`Name: message`) is not in it, so look in `error.message` for the text. Left out when the frames cannot be told apart from the message with certainty (a stack that no longer begins with the error's name and message, or that has a line that is not a frame) |
| `error.context.stackTrace` | The same for an `AppError` (it has `id`, `code`, `category`, `severity`, `message`, `context` instead of `name` and `stack`) |

From a run of the real logger on 2026-12-09, a message of about 1,200 characters ending in `password=hunter2` (cut off before it, so it is not in the line), `...` marking text left out here:

```text
[2026-12-09T09:02:10.771Z] ERROR [Demo] Lookup failed {"error":{"name":"Error","message":"Plugin returned HTTP 500: {\"detail\":\"upstream said no\"} {\"detail\":\"upstream said no\"} ... {\"detail\":...(truncated)","stack":"at lookup (.../logline.ts:6:9) at <anonymous> (.../logline.ts:10:3) at Object.<anonymous> (.../logline.ts:15:1) at Module._compile (node:internal/modules/cjs/loader:1968:14) ..."},"requestId":"req_demo"}
```

- A message longer than 500 characters shows only its start in the log, and the logger keeps the rest nowhere. `logUnexpectedError` (the `errorText` field of the lines written for an unexpected exception) cuts at the same 500
- The redaction is best effort (see `safe-error-text`): a secret in a shape it does not know, such as a bare token with no key, is not caught in `message`. It does not reach `stack` through the header, because the header is never logged. The one way text of the message can appear in `stack` is a message shortened after its stack was first read, whose leftover tail is made only of lines that look like frames (`    at ...`); that text is redacted and bounded like the rest, and a tail with any line that is not a frame leaves the stack out
- `context.originalError` of an `AppError` is logged as `name`, `message` and `stack` (the same bounds as above), never with its own properties, so a response body or request header attached to it is not in the line
- The whole line, not only `error`, is built by `safeLogJson` (`src/core/safe-log-json.ts`, issue #565), so for any `data` or `error` argument, and any `message`, a logger method no longer throws because of what it was given. Ordinary data is written exactly as before (two exotic values are the known exceptions: a function that has a `toJSON` is left out, and a `JSON.rawJSON(...)` value is written as an object with one key), and these texts can appear in its place. `"[Circular]"`: an object that is already being written higher up (a cycle; an object merely shared in two places is written in full both times). `"10n"`: a BigInt, as its decimal text and an `n`, so it is told apart from the string `"10"`. `"[unprintable]"`: a value that could not be read (a `toJSON`, getter or proxy trap that throws, a revoked proxy, a Number whose `valueOf` throws); its siblings are still written, and when it is the `data` argument of `logger.error` or `logger.fatal` the line has `"data":"[unprintable]"` next to `error`. `"[Max depth]"`: an object or array at depth 64 or more, the top-level value being depth 0, so 64 levels are written and the 65th is cut. `"[Truncated]"`: what is left of the value after the first 1,000,000 values or the first 64 MiB (2^26 characters) of strings and keys; the line stays valid JSON, and one `"[Truncated]"` stands for the rest of a list or object. A key counts like a string and is not written when it does not fit: the object then ends with `"[Truncated]"` under the key it was cut at when that key is at most 256 characters long (so the line says where), and under the key `"[Truncated]"` otherwise. `"[Too large]"`: the whole data, if the final `JSON.stringify` still fails (a backstop that the budget is meant to make unreachable)
- A `message` that is not a string is written with `String()`, and one that cannot be turned into text (a Symbol is fine, an object whose `toString` throws or that has none is not) is written as `[unprintable message]`. A `write` sink or console method that throws synchronously is swallowed by the logger, so the caller carries on and answers; the line is lost and nothing else reports it. That covers a custom `write` sink, not a closed stdout or a broken pipe: Node reports a write to a broken pipe as an `'error'` event on `process.stdout`, asynchronously and not as a throw, so the logger never sees it (`console.*` ignores that event by itself; a sink that calls `process.stdout.write`, as the knowledge-ingest worker's does, ends the process with exit status 1 unless the stream has an `'error'` listener). A full pipe does not throw either: `write` returns `false` and the line is buffered
- Known limitations: the rest of an `AppError`'s `context` (`input`, `parameters`) is logged as it is, now through `safeLogJson`, so it is not bounded in length below the budget above (a large `input` makes a large line, up to 64 MiB of text, and up to six times that if the text is all control characters, which JSON writes as `\u00XX`). The budget also bounds the memory of the copy `safeLogJson` makes: a value that shares one object very many times (a diamond chain, or a million references to one object) is cut at 1,000,000 values, in 0.2 s and about 270 MB of process memory in the shared-reference cases measured (about 410 MB for 60 MB of text), where before it was written whole at several times the size of the line, and could abort the process when the line was hundreds of megabytes. Not guarded: an exotic value whose own getters or `toJSON` do unbounded work, which runs before the budget can count it

## Known Gaps

**nested `testcontainers` → `undici` requires Node >=22.19.0** (2026-08-04)
- `testcontainers` depends on `undici@^8.5.0`, all 8.x versions declare `engines.node: ">=22.19.0"`
- No patched 8.x for Node 20; this is a devDependency-only (not in prod image)
- CI and Docker both run Node 24.x; `.npmrc` has no `engine-strict`, so `npm install` on Node 20 warns only
- Treated as accepted interim condition until `testcontainers` or `undici` support Node 20 upstream

**Corporate proxy CA** (2026-07-25)
- Most hosts: Netskope CA
- `*.corp.example.com` internal hosts: also append ExampleCorp PKI CA (2026-09-06 addendum)

**CI disk pressure repo-wide** (2026-09-06)
- Security Analysis + 4 integration-test jobs fail identically on every branch (DiskPressure/pod eviction)
- Not a per-PR code issue; runner-level problem
- Since GitHub issue #766 the cleanup added for this runs only when the runner has less free space on `/` than `DISK_CLEANUP_MIN_FREE_GB` in `.github/workflows/ci.yml`, or when `df` cannot be read; a job log shows `The disk cleanup is skipped: N GB free, threshold M GB` or `The disk cleanup runs: ...`. If DiskPressure comes back, read the last step of the failing job (`Report the disk use of the job`: `df -h /`, `docker system df` and `Highest disk use sampled`) and raise that value
