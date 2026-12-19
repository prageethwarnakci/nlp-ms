## Context

See proposal.md for the motivation (GitHub issue #305). Line numbers are from `main` at `f79cf061`. They were read, not run, except where a run is stated. No local cluster was used: the owner asked not to create one, and the PR's CI validates the wiring.

**Gap 1: finished ingest Jobs.**
- Every ingest runs as a Job. `buildKnowledgeIngestionJobManifest` (`src/core/knowledge-ingestion-job.ts:160`) sets `ttlSecondsAfterFinished: 300` (`:191`) and labels the pod `component=knowledge-ingestion` and `jobName` (`:194-198`).
- Nothing in the server deletes a finished Job. `cancelKnowledgeIngestionJob` (`:585`) deletes only a Job whose wait ended without a result (the comment at `:554-584`). So a finished Job lives exactly its TTL.
- `capture_kb_ingest_job_logs` (`tests/integration/infrastructure/run-integration-tests.sh:554`) is called once, from Step 3b (`:2138`), after the whole test run. Its metadata already admits the limit (`:620`).
- How long a CI step that runs the runner can take before Step 3b:
  - The initial run: `timeout-minutes` is 150 for the three intent shards and 90 otherwise (`.github/workflows/ci.yml:447`).
  - The rerun step: 60 (`:585`). It captures its own Jobs at its own end.
  - The whole job: 240 or 180 (`:203`).
- The chart already passes arbitrary variables to the server: `extraEnv` (`charts/values.yaml:243`, default `[]`), rendered into the container's env (`charts/templates/deployment.yaml:253-256`). The runner already uses it: its `helm upgrade --install` passes a 14-entry `extraEnv` with `--set-json` (`run-integration-tests.sh:1828`).
- Who reads finished Jobs:
  - The only test that lists ingest Jobs is `manage-knowledge-failed-ingest-job.test.ts:137-139` (`kubectl get jobs -l component=knowledge-ingestion` with a jsonpath of small fields). It matches by the exact, per-run-unique uri.
  - `manage-knowledge.test.ts:929-931` looks up one exact Job name it expects not to exist.
  - No test or code depends on a finished Job disappearing after 300 s. Searched `tests/integration` and `src` for `ttl`, `get jobs` and `component=knowledge`.

**Gap 2: the replaced nlp-ms pod.**
- Only one test replaces the nlp-ms pod mid-run. `kb-deduplication.test.ts` defines `redeployWithDedupEnv` (`:278-284`): `kubectl set env deployment/nlp-ms KNOWLEDGE_DEDUPLICATION_ENABLED=<value>`, then `kubectl rollout status --timeout=180s`, then an ingress wait.
  - It is called with `false` (`:299`), `FALSE` (`:316`), `true` (`:330`), and `true` again in `afterAll` (`:292`).
  - The last call changes nothing when the restore test already ran, so it starts no rollout.
  - Searched `tests/integration` for `set env`, `rollout restart`, `rollout status`, `delete pod`, `scale deployment`: no other test.
- In CI the `kb-deduplication-reingest` entry runs `kb-deduplication kb-concurrent-ingest kb-reingest` (`ci.yml:299-300`) as positional filters. They take the runner's direct-execution branch (`run-integration-tests.sh:2025-2040`), which keeps vitest's `maxWorkers: 30` (`vitest.integration.config.ts:12`). So the three files run at the same time, and the other files' requests are served by whichever pod is current.
- `capture_nlp_ms_pod_log` (`run-integration-tests.sh:324`) reads `kubectl logs -l app.kubernetes.io/name=nlp-ms`. That covers only pods that exist at capture time. A replaced pod is deleted, and its log goes with it. `--previous` does not help: it covers a restarted container in the same pod, not a replaced pod.
- How the old pod ends:
  - The deployment has 1 replica (`charts/templates/deployment.yaml:13`) and a 30 s grace period (`:312`).
  - The server handles SIGTERM by draining in-flight requests and exiting (`src/mcp/server-main.ts:195-219`).
  - A pod being deleted is no longer counted as a replica of its ReplicaSet, so `rollout status` can return while the old pod is still shutting down. Until it stops, its log can still be read and followed.
- Server log lines carry their own ISO timestamp (`src/core/error-handling.ts:206-207`). So a saved log and the current pod's log can be put in order without `kubectl --timestamps`.

**Evidence that #283's failure is the shape this addresses.** #283's design (Context, "What CI saw") records:
- The nlp-ms artifact of run 47096293510 started at 11:43:02, after the kb-deduplication redeploys at about 11:41–11:43.
- The concurrent test ran at 11:39:45–11:40:13.
- No Job log was kept.

## Goals / Non-Goals

**Goals:**
- When a CI test run fails, every ingest Job of that run is still in the cluster for `capture_kb_ingest_job_logs`, however early it finished.
- When a CI test run fails, the log of every nlp-ms pod a test replaced during the run is in the pod-log artifact.
- Both go through the one credential screen, print one fixed status line, never change a verdict, and stay in the existing artifacts' naming and 7-day retention.

**Non-Goals:**
- Changing production's Job retention (300 s), the chart or its defaults.
- Keeping logs of pods replaced by anything other than a test helper (an eviction, a node failure). D2's alternative (b) covers those, and is not needed today.
- Changing any KB test's assertions, including `kb-concurrent-ingest.test.ts`.
- Capturing anything on a green run.

## Decisions

### D1: A test-only Job TTL, set through the chart's existing `extraEnv`

`buildKnowledgeIngestionJobManifest` reads `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` when it builds the manifest:
- Only a string of decimal digits with no leading zero, at most 2147483647 (Kubernetes' int32 field), replaces 300.
- Anything else falls back to 300: unset, empty, `0`, `-5`, `1.5`, `1e4`, ` 600`, `abc`, or `2147483648`.
- The fallback is silent, like `positiveNumberFromEnv` (`:257-260`). The manifest builder has no logger, and 300 is the production behavior.

The runner appends `{"name":"KNOWLEDGE_INGESTION_JOB_TTL_SECONDS","value":"10800"}` to its `extraEnv` JSON.

*Why 10800 s (3 h).* The capture runs at the end of the initial-run step, whose limit is at most 150 minutes (`ci.yml:447`). A step that times out is killed before Step 3b and captures nothing. So 3 h keeps every Job of any run whose capture runs. A unit test parses `ci.yml` and pins the TTL at or above the largest initial-run limit, so raising that limit without the TTL fails a test.

*Why strict parsing.* `ttlSecondsAfterFinished` is an int32. A value like `1.5` or `1e4` would make every `kubectl apply` of an ingest Job fail, which breaks ingestion. The parser accepts only what Kubernetes accepts, and otherwise keeps today's value.

*Alternatives.*
- **Stream each Job's log to the artifact directory while the batch runs.** Rejected:
  - Job pods are short-lived, so a collector would have to watch for new pods and read each one's log before its TTL.
  - It would also have to start before the tests and stop on every exit path of a `set -e` runner. Its output would have to stay out of the tee'd run log that the rerun step greps (`ci.yml:568`).
  - #283's D4 rejected the same collector as "a process to start, stop and test". The TTL gives the same retention with one variable and no process.
- **A new chart value** (for example `knowledgeIngestion.jobTtlSecondsAfterFinished`). Rejected: `extraEnv` already reaches the server. A chart value adds surface, docs and a default to keep equal to the code's, for a CI need.
- **`kubectl set env` in the runner after Helm.** Rejected: it would start a second rollout, and it would change the deployment outside Helm. The runner's Helm call already carries `extraEnv`.
- **No TTL in the test cluster** (keep finished Jobs forever). Rejected:
  - Local runs reuse a cluster with `--skip-cluster`, so Jobs would pile up.
  - Each Job carries the document's content in its env and its last-applied annotation (`manage-knowledge-failed-ingest-job.test.ts:126-129`).
  - A finite 3 h covers CI.
- **A shorter value tuned to the KB shard's duration.** Rejected: the capture runs for every failed shard (#283 D4), including the 150-minute intent shards, which also ingest (the KB fixture).

### D2: The redeploy helper follows the outgoing pod's log until it stops

New module `tests/integration/tools/helpers/outgoing-pod-log.ts`, function `saveOutgoingPodLogs({ kubeconfig, namespace, selector, dir, kubectl, endTimeoutMs })`.

When it is called, before the redeploy:
1. If `dir` (default: `NLP_MS_REPLACED_POD_LOG_DIR`) is not an existing directory, it does nothing.
2. Otherwise it lists the pods with `kubectl get pods -n nlp-ms -l app.kubernetes.io/name=nlp-ms`, bounded by `--request-timeout=60s`.
3. For each pod it writes a header line to `<dir>/<ISO time>-<pod>.log`. It then starts `kubectl logs -f pod/<pod> -n nlp-ms --tail=-1 --prefix=true` with that file as its stdout and stderr. The child writes to the file itself, so Node's event loop is not involved, and the synchronous `execSync` calls of the redeploy do not stall it.
4. If the listing fails, it writes one note file that says no outgoing log was saved, and why.

`finish()`, after the rollout:
1. It lists the pods again, with their `deletionTimestamp`.
2. A followed pod that is gone or being deleted was replaced. It waits for that follower to end on its own, which happens when the pod's container stops. The wait is bounded by `endTimeoutMs` (60 s). If the bound is reached, it stops the follower. The footer line says which happened.
3. A followed pod that is still there and not being deleted was not replaced. This is a redeploy that changed nothing, like the `afterAll` restore. It stops the follower at once and removes the file: the pod's log is still in the cluster, and the final capture takes it.
4. If the second listing fails, every pod counts as replaced. It keeps every file, with the bounded wait.

`saveOutgoingPodLogs` and `finish()` never throw and never print. `redeployWithDedupEnv` calls `finish()` in a `finally` around `set env` and `rollout status`, so an error there is rethrown unchanged after the followers end.

*Why follow rather than read once before the redeploy.* The three files of the entry run at the same time (Context). Between `set env` and the old pod's exit, the old pod still serves the other files' requests, through the whole rollout. A read taken before `set env` loses exactly that window. A follower that ends when the pod stops loses nothing.

*Why the wait is short in practice.* The server exits on SIGTERM after draining (`server-main.ts:195-219`). The 60 s bound covers the 30 s grace period with margin. It applies only to a pod that does not stop.

*The runner owns the directory.*
- Before Step 3 it creates `$PWD/tmp/nlp-ms-replaced-pod-logs.XXXXXX` with `mktemp -d` and exports it as `NLP_MS_REPLACED_POD_LOG_DIR`. If `mktemp` fails, it exports an empty value.
- After Step 3b it removes the directory, whatever the run's result.
- So the saved logs, which are unscreened, never outlive the run. A direct `vitest` run without the runner saves nothing.

*Alternatives.*
- **(a) Read the pod's log once before the redeploy.** Rejected: it loses the rollout window above.
- **(b) A log stream for every nlp-ms pod, started with the batch.** Rejected for now:
  - It would also cover pods replaced by something other than a test.
  - But it needs a supervisor in the runner: one that watches for new pods, starts and stops one follower each, survives the runner's many `exit 1` paths, and keeps its output out of the tee'd run log.
  - Today one helper is the only source of replacement (Context). Open Question 1.
- **(c) Run the env-var tests in their own batch or CI entry.** Rejected:
  - It costs a whole extra matrix job (its own Kind cluster) on every CI run.
  - It moves tests between files.
  - Within that job, each redeploy would still discard the previous pod's log of the same file's earlier requests.

### D3: `capture_nlp_ms_pod_log` publishes the saved logs as `nlp-ms-replaced-pods.log`

After it reads the current pods' log, the capture looks at `NLP_MS_REPLACED_POD_LOG_DIR`:
- **Set to an existing directory with `*.log` files:** it concatenates them with `cat`, in name order (save order), into the staging file `nlp-ms-replaced-pods.log`. The file gets its final name only if `cat` succeeded.
- **Set but not a directory, or empty:** the metadata says the logs were not kept.
- **Set to a directory with no file:** the metadata says no pod was replaced.
- **Unset:** a capture run without the runner. The capture adds nothing, so its output is exactly as before.

The new file then goes through the same screen loop as the other three files: the same awk program, the same verdicts and the same publish step. The metadata gives the number of saved files and their lines. The status line gets ` ; <n> replaced-pod log file(s)` only when the file was made, so every status line of the cases that existed before is unchanged.

*Why inside this function, not a third capture.*
- The constraint is the existing artifact's naming and retention. The replaced pods' logs are nlp-ms pod logs, so they belong in `nlp-ms-pod-log-<matrix entry>-attempt-<n>`.
- Running inside the function means there is still one screen run per artifact, not a third copy of the awk program to pin.
- The function's tests already cover staging, screening and publishing, and their harness extends to this file.

*Why copy, not move.* A follower that was still running when the capture started (it should not be; see D2) would keep writing into a moved file after the screen. A copy is screened as it was copied, and later writes stay in the private directory, which the runner removes.

`ci.yml`'s `upload_pod_log` step adds the path `./tmp/nlp-ms-pod-artifact/*/nlp-ms-replaced-pods.log`. Its name, condition, `continue-on-error`, pinned action, `if-no-files-found: ignore` and `retention-days: 7` are unchanged.

### D4: The ingest Job capture says which retention applies

`capture_kb_ingest_job_logs`'s fixed metadata line becomes:

`a Job and its pod are deleted ttlSecondsAfterFinished after the Job finishes (300 s by default; 10800 s in a cluster this runner deployed, KNOWLEDGE_INGESTION_JOB_TTL_SECONDS): ingests that finished earlier are not included`

The function stays self-contained and makes no extra `kubectl` call. A unit test pins the `10800` in this line to the value in the runner's `extraEnv`, so the two cannot drift.

*Alternative.* Read each Job's `spec.ttlSecondsAfterFinished` with one more `kubectl get jobs`. It would be exact even for a cluster an older runner deployed (`--skip-cluster`). Rejected: it adds a call and a parse to a function whose contract is two bounded calls. A cluster an older runner deployed runs at the default, which the line names.

## Risks / Trade-offs

- [Retained finished pods use node capacity] → They are terminal pods: no running container, no CPU or memory. The scheduler does not count them: its pod informer watches only non-terminal pods, with field selector `status.phase!=Succeeded,status.phase!=Failed` (upstream `pkg/scheduler/scheduler.go`, `newPodInformer`; read on `master`, not run). The kubelet's admission count was not verified here. If a shard's pods were rejected for capacity, CI would show it. Reverting is one `extraEnv` entry.
- [More Jobs are listed by `kubectl get jobs -l component=knowledge-ingestion`] → Only `manage-knowledge-failed-ingest-job.test.ts:137-139` lists them. It uses a jsonpath of small fields (about 150 bytes per Job) and matches by exact uri.
- [A Job-name collision lasts longer] → `getJobName` (`:34-43`) keeps 24 characters of the uri slug and the last 8 alphanumeric characters of the request id. A second Job of the same name cannot be applied while the first exists (`:567-571`), so longer retention widens that window in the test cluster from 5 minutes to 3 hours. REST request ids are `rest_<ms>_<counter>` (`src/interfaces/rest-api.ts:2337-2339`), so a collision needs the same uri and the same last 8 digits of time and counter. If it happens, the ingest fails visibly with Kubernetes' immutable-field error; it is not silent.
- [Following the outgoing pod lengthens each redeploy] → By the time the old pod takes to drain and exit, normally seconds (`server-main.ts:195-219`), and at most 60 s. A redeploy that changes nothing stops its follower at once. `afterAll`'s 120 s budget (`kb-deduplication.test.ts:296`) was already shorter than its own 180 s rollout timeout. That is unchanged in kind.
- [A follower connects after the pod is gone] → It is started before `set env`, and the rollout takes at least the new pod's start and readiness. If it still fails, kubectl's error text is in the file and is screened like the rest.
- [Unscreened logs on disk] → They are written only into the runner's private `mktemp` directory under `./tmp`, which no upload path names. It is removed after Step 3b on every run, and the CI workspace is discarded.
- [A saved log holds a credential value] → The whole `nlp-ms-replaced-pods.log` is withheld by the same screen, and the status line counts it. A unit test covers each of the four variables.
- [This change and #306 both touch `ci-failure-diagnostics`] → This change modifies a requirement added by the unarchived change `close-concurrent-cutover-two-active`. Whichever change archives second applies on top of the first.

## Migration Plan

No migration. Production is unchanged: the variable is unset there, so the TTL stays 300. No chart, schema or data change. Rolling back restores the 300 s retention in the test cluster and the pod-log artifact without the replaced pods' logs. Nothing else depends on either.

## Open Questions

1. If a second test, or the runner itself, starts replacing nlp-ms pods mid-run, should the runner own a log stream for every nlp-ms pod (D2 alternative b) instead of each test using the helper? The default taken: the helper, because one test is the only source today.
2. Should operators be able to set the Job retention through a chart value? Not needed for this issue. The variable is available through `extraEnv`, and the chart is unchanged.
