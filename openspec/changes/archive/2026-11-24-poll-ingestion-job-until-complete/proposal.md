## Why

Knowledge-base ingestion waits for its Kubernetes Job with one call,
`kubectl wait --for=condition=complete job/<name> --timeout=600s`, through the plugin tool
`kubectl_exec_command`. That single call can never last 600 s, because three independent limits sit
between the ingestion job and kubectl:

- The plugin kills the kubectl process after 30 s. `executeKubectl` applies
  `config?.timeout || 30000` (`packages/agentic-tools/src/tools/base.ts`) and
  `kubectl_exec_command` passes no timeout.
- The plugin client aborts every plugin call after 300 s (`src/core/plugin-client.ts`); no plugin
  configuration sets a timeout.
- The client's `fetch` uses the runtime's default headers timeout of 300 s, and the plugin server
  writes its response only after the command has finished (`packages/agentic-tools/src/index.ts`),
  so a quiet call is cut off near 300 s even if the first two limits were raised. Two reviewers
  (Codex and the Kody bot) found this independently in the design review of the first version of
  this change.

On a local run, three tests in `intent-edge-cases-1` failed in their KB-ingest hook about 30 s
after the request with `INGEST_ERROR ... Command failed: kubectl wait ... --timeout=600s` and the
pod still `Running`; those Jobs did finish a minute to five minutes later. The wait gave up long
before the configured time, which turns any slow Job into a failed ingest.

The 30 s kill also has a side effect that a fix must keep: a Job that crashes is reported at about
30 s today. A plain longer wait would hold such a request for the full 600 s, because
`kubectl wait --for=condition=complete` does not return when a Job has failed.

## What Changes

- The ingestion job stops using one long `kubectl wait`. It polls the Job's conditions with short
  calls, `kubectl get job/<name> -n <namespace> -o jsonpath={.status.conditions[?(@.status=="True")].type}`,
  every `KNOWLEDGE_INGESTION_JOB_POLL_MS` (default 5000 ms), until the Job reports `Complete`, reports
  `Failed`, or `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` (default 600) has elapsed. Every call is
  a sub-second status read, so the 300 s client timer and the headers timeout cannot end the wait, and
  the plugin's 30 s process limit ends a call that hangs. The query carries no `--request-timeout`
  (design D2: kubectl in the plugin pod fails every query when it is set).
- A Job that completes after any time within the timeout is reported complete.
- A Job that reports `Failed` ends the wait at the first successful poll after it fails, normally within
  one poll interval and at worst, when the API server answers slowly, within two 30 s query limits plus one interval (65 s at
  the defaults), then the existing pod diagnostics (two more plugin calls, each up to 30 s: 125 s in
  all), instead of waiting out the timeout.
- A Job still running when the timeout elapses fails with `INGEST_ERROR`, the pod diagnostics and a
  message that states the timeout. A status query that itself fails (Job not found, permission, a
  plugin error) ends the wait at once with that error, as the single wait did.
- An unusable `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` (not a number, or zero or negative) falls back
  to 600; an unusable poll interval falls back to 5000. Today a bad timeout value reaches kubectl as
  `--timeout=NaNs`.
- The error text keeps its `Knowledge ingestion job did not complete` prefix for a `Failed` Job, a
  timeout and a kubectl error; a plugin call that itself fails or is rejected keeps the plugin's own
  message, as before.
- No change to the plugin, the plugin client, the transport, the Job manifest, the pod lookup, the
  log parsing or any other caller.

## Capabilities

### New Capabilities
- `knowledge-ingestion-job-wait`: how the ingestion job waits for its Kubernetes Job (polling, the
  total timeout, early failure, the failure messages and the environment variables). No existing spec
  describes any of it.

### Modified Capabilities
<!-- None. -->

## Impact

- **Code**: `src/core/knowledge-ingestion-job.ts` only (the wait at lines 417-450 becomes a poll loop
  plus a small status-parsing helper; `describeJobFailureForDiagnostics` and the pod lookup are reused).
- **Behavior**: ingestion that previously failed at about 30 s because a Job was slow now succeeds when
  the Job completes within the timeout; a crashed Job is still reported within seconds.
- **Tests**: `tests/unit/core/knowledge-ingestion-job.test.ts` (the wait assertions at lines 307-337,
  `--timeout=42s`, and the nested-failure cases around lines 556-626 are replaced by polling cases),
  plus live proofs on the test cluster that the polling command reports `Complete` and `Failed` for
  scratch Jobs and that a slow Job now succeeds, and a CI integration check of a failing ingestion if the
  public API can produce one (traced in the implementation).
- **Docs and release notes**: a note where `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is described (or
  `docs/troubleshooting.md`) that also names the new poll interval variable, and a `bugfix` changelog
  fragment.
- **Audit trail, API schemas, Helm chart**: none. Nothing in `charts/` sets either variable.

## Non-goals

- No change to the plugin's 30 s process limit, the client's 300 s timeout or the headers timeout.
  They stay as documented limits; every call this change makes is short, so none of them is reached.
  Making the generic `kubectl_exec_command` honor a command's own `--timeout` is a separate change
  that nothing needs yet.
- No cancellation of the ingestion Job when its wait fails or times out: the Job may still finish and
  ingest after the caller saw an error (existing behavior).
- No concurrency limit or child-process cleanup in the plugin server (existing behavior).
- The unexplained slowness of those ingest Jobs is not diagnosed here.
- No wiring of `packages/agentic-tools/tests` into CI.
