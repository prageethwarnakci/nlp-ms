## Context

See proposal.md - Why. Current state (paths and line numbers on main at 9b3482ff; each was read at
that revision):

- **The wait.** `src/core/knowledge-ingestion-job.ts:417-427` reads
  `Number(process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS || '600')` and calls
  `invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', { args: ['wait', '--for=condition=complete',
  'job/<name>', '-n', <namespace>, '--timeout=<N>s'] })`. Nothing in `charts/` sets the variable and
  the value is not validated. The Job manifest has `backoffLimit: 1`, `ttlSecondsAfterFinished: 300`
  and no `activeDeadlineSeconds`. After the wait, `findSucceededPodName` (`:260-305`, tunable by
  `KNOWLEDGE_INGESTION_POD_LOOKUP_MAX_ATTEMPTS` and `KNOWLEDGE_INGESTION_POD_LOOKUP_RETRY_MS`) finds the
  succeeded pod and `kubectl_logs` reads its result.
- **How a failed wait is reported.** `kubectl_exec_command` catches kubectl's failure and returns a
  nested `{ success: false, error }`; `:441-449` turns that into `Knowledge ingestion job did not
  complete (<pod diagnostics>): <error>` using `describeJobFailureForDiagnostics` (`:347`), which is built on
  `describeJobPodsForDiagnostics` (`:314-345`) and, best effort, a failed pod's log tail. Before
  commit `8b8c946a` the nested failure was ignored and fell through to the pod lookup.
- **Limit 1, the process kill.** `packages/agentic-tools/src/tools/base.ts:138` is
  `config?.timeout || 30000`, applied to `spawn(..., { timeout })` (`:146-148`, only when `stdin` is
  set) and `execAsync(..., { timeout, maxBuffer })` (`:178-181`); `kubectl-exec.ts:78` passes no
  timeout. A timed-out `exec` child is killed with SIGTERM and the error reads `Command failed:
  <command>` with no stderr tail (a local experiment in the review gave `killed: true`, `signal:
  SIGTERM`, `Command failed: sh -c 'sleep 5'`), which matches the observed failure text. Whether
  SIGTERM reaches kubectl through `sh -c` in the `node:24-alpine` plugin image was not tested.
- **Limit 2, the client timer.** `src/core/plugin-client.ts:47` is `config.timeout ?? 300000`, applied
  with an `AbortController` at `:146`; the error reads `Plugin request timed out after <t>ms`
  (`:179`). Plugin configs carry no timeout (the chart emits only name and URL; `:50-56` emits name,
  URL and `required`).
- **Limit 3, the transport.** `plugin-client.ts:148` calls the runtime's global `fetch` with no
  dispatcher, so its default headers timeout (300000 ms, reported independently by Codex and Kody in
  the first design review; not re-measured here) applies. The plugin server writes its response only
  when the handler returns (`packages/agentic-tools/src/index.ts:41-42` `writeHead` and `end`, inside
  the helper the request handler calls after the command finishes), so a call that is quiet for 300 s
  fails even with the first two limits raised. `undici` is in `package-lock.json` only as 6.29.1,
  transitively, and the server image is `node:24`, whose built-in fetch bundles a newer undici major;
  handing an Agent from a different major to the built-in fetch is a known incompatibility, so a
  transport fix would need `undici` as a direct dependency used with its own fetch.
- **Callers.** `executeKubectl` has five callers in the plugin, none passes a timeout
  (`kubectl-logs.ts:54`, `kubectl-get-resource-json.ts:58`, `kubectl-version.ts:29`,
  `kubectl-apply.ts:52` with `{ stdin }`, `kubectl-exec.ts:78`). In the ingestion job, three calls
  use `kubectl_exec_command` (`:265`, `:316`, `:418`); only the wait is long.
- **Why failures are reported fast today.** `kubectl wait --for=condition=complete` does not return
  when a Job fails; it runs to its `--timeout`. A crashed Job is therefore reported only because the
  30 s kill ends the wait. That is accidental, and an unqualified fix of the kill would turn it into a
  600 s hold.
- **Tests.** `tests/unit/core/knowledge-ingestion-job.test.ts` mocks `invokePluginTool` and asserts the
  wait call with `toHaveBeenNthCalledWith(2, 'agentic-tools', 'kubectl_exec_command',
  objectContaining({ args: [..., '--timeout=42s'] }))` at `:317-333`, and models kubectl's own timeout
  (`timed out waiting for the condition`) at `:573` and `:613`. The existing pod-lookup tests tune
  `KNOWLEDGE_INGESTION_POD_LOOKUP_*` so they do not wait on real timers; the same pattern fits a poll
  interval. `tests/integration/tools/manage-knowledge.test.ts` (around `:43-52`) mentions the 600 s wait.
- **Specs.** No main spec under `openspec/specs/` describes ingestion waiting, and no open change
  touches it (`speed-up-ai-integration-jobs` covers the `ingestKbData` hook cost, not this code).

## Goals / Non-Goals

**Goals:**
- A Job that completes within `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is reported complete.
- A crashed Job is reported within seconds, as it is today.
- No limit in the plugin, its client or the transport can end the wait.
- No new dependency and no change outside `knowledge-ingestion-job.ts`.

**Non-Goals:** see proposal.md.

## Decisions

**D1. Poll short status queries instead of making one long call.** The first version of this change
raised the limits layer by layer (derive the process timeout from `--timeout`, add a per-call client
timeout). The design review showed a third limit under them, and removing it needs a new direct
dependency used with its own fetch or a different transport for long calls. Polling makes every call a
sub-second `kubectl get`, so all three limits are irrelevant at once, and the fix is one file.
Alternatives rejected: the layered fix (more code across two packages, a new dependency, an unproven
transport change, and a real >300 s test); a loop of `kubectl wait --timeout=20s` (stays under the
caps but relies on matching kubectl's timeout stderr text and still cannot see a failed Job).

**D2. Poll with `kubectl get ... -o jsonpath` on the Job's conditions.**
`kubectl get job/<name> -n <ns> -o jsonpath={.status.conditions[?(@.status=="True")].type}` prints the
types of the conditions that are true, separated by spaces: `Complete`, `Failed`, or empty while the
Job runs. Newer Kubernetes versions add types such as `SuccessCriteriaMet` and `FailureTarget`; the
code looks for the words `Complete` and `Failed` among the tokens, so extra types are ignored. One
command, exit code 0 while the Job exists, no dependence on any kubectl error wording. The command
goes through the same `kubectl_exec_command` tool and the same nested-result handling as the other two
calls in the file; the empty-output case is read as "no terminal condition yet", as `findSucceededPodName`
already does for an empty pod list.

*The query carries no `--request-timeout` (amended after the first live run, 2026-11-24).* The design
reviewed in the spec PR used `--request-timeout=10s` to bound a hung API server (design review CR-005).
The live proof on the test cluster (task 6.2) showed that the flag cannot be used in the plugin pod:
with kubectl v1.36.0 there, any non-zero `--request-timeout` makes kubectl ignore its in-cluster
configuration and send its discovery requests to `http://localhost:8080`, so every poll fails with
`Error from server (NotFound)`. A `-v=6` run in the plugin pod shows `GET
http://localhost:8080/api?timeout=10s` answered 404 with the flag, and `GET
https://10.96.0.1:443/apis/batch/v1/namespaces/nlp-ms/jobs` answered 200 without it (a zero value is
accepted but means no timeout). The unit tests could not show this, because they mock the plugin
call. The plugin tool takes no timeout argument and changing the plugin stays a non-goal, so the
bound on one status query is the plugin's own 30 s process limit (`base.ts:138`), which ends a query
that hangs and surfaces as a failed query, which D5 reports at once. The consequences, used in D3,
D4 and the risks: the deadline is overrun by at most one poll interval plus 30 s; a `Failed` Job is
normally reported within one poll interval; and, only when the API server answers slowly, at worst
within two query limits plus one interval (65 s at the defaults: a query already in flight when the
Job fails can take up to 30 s and show the old state, the loop sleeps one interval, and the next
query can take up to 30 s; design review CR-007). The pod diagnostics that follow a `Failed`
condition, a failed kubectl query or the timeout are two more plugin calls (`kubectl get pods`, then
`kubectl_logs`), each with the same 30 s limit, so the error can follow the failure by 125 s at the
defaults and the timeout by 95 s, when the API server is slow (code review CR-001 of PR #187; the
diagnostics themselves are unchanged and existed before this change).

**D3. Interval and deadline.** The poll interval defaults to 5000 ms, tunable by
`KNOWLEDGE_INGESTION_JOB_POLL_MS` in the style of the existing `KNOWLEDGE_INGESTION_POD_LOOKUP_*`
variables, so tests set a few milliseconds instead of waiting on real timers. The deadline is
wall-clock: the loop checks `Date.now()` against the start plus the timeout before each poll, so the
wait can overrun the configured timeout by at most one poll interval plus the plugin's 30 s query
limit (D2), plus up to two diagnostic calls of 30 s each before the error (95 s in all, only when the
API server is slow). Polling 120 times in the default case costs about 120 short `kubectl get`
calls, which is small next to the Job itself.

**D4. A failed Job ends the wait at once.** The poll sees `Failed` and throws the existing
`Knowledge ingestion job did not complete (<diagnostics>): ...` error with a message that names the
condition. The failure is reported at the first successful poll after the Job fails: normally within
one poll interval, and at worst, when the API server answers slowly, within two 30 s query limits plus
one poll interval (65 s at the defaults, when a query already in flight when the Job fails takes up
to 30 s and shows the old state; see D2), and the two pod-diagnostic calls that follow can add up to
60 s more, 125 s in all. A query that times out instead ends the wait as a query error (D5). This is required, not an extra: it replaces the accident that made failures fast (Context).
Its logic is pinned by deterministic unit cases (the third poll reports `Failed`, no fourth query is
made; and, with fake timers, a failure that appears during a slow in-flight query is reported by the
next poll, which is how the worst case in D2 is shown). A CI integration check cannot pin the
five-second interval from outside (design review CR-006), so the live proof in task 6.2 shows the
jsonpath reports `Failed` for a real failing Job. Whether a failing ingestion can be produced through
the public API is open: the worker exits 1 when `ingestKnowledgeDocument` returns `success: false`
(`src/jobs/knowledge-ingest-worker.ts:34-41`), so a request that passes the synchronous frontmatter
validation (`src/tools/manage-knowledge.ts:170-199`) but fails inside the worker, for example content
that is empty after the frontmatter, would make the pod fail and the Job fail after its one retry
(`backoffLimit: 1`); task 3.1 traces whether such a request exists (design review CR-008). The code
comment at `manage-knowledge.ts:170-178` independently records that a failed pod never satisfies
`condition=complete`, so the caller would otherwise wait out the Job timeout.
`describeJobFailureForDiagnostics` is reused unchanged.

**D5. A failing status query ends the wait without retry.** A kubectl error (Job not found,
forbidden) or a plugin error is reported at once, matching the single wait's behavior. A retry layer
would reintroduce the ambiguity between a slow Job and a broken environment; the pod-lookup retries
that already exist are for a different, known race.

**D6. Sanitize the two environment variables.** `Number('abc')` is `NaN`, which today is sent to
kubectl as `--timeout=NaNs`. The loop needs a usable deadline, so a value that is not a finite number
greater than zero falls back to the default, for both variables. This is a small behavior change for a
misconfigured deployment, called out in the proposal.

**D7. Error text.** All terminal failures start with `Knowledge ingestion job did not complete`, which
callers and tests already match on. The new tails are `the Job reported the Failed condition` and
`timed out after <N>s`. A status query's own error text is passed through, with the same prefix and
the pod diagnostics for a kubectl error; when the plugin call itself fails (`success: false` at the RPC
level) or is rejected, the plugin's message is passed through unchanged, exactly as the single wait
did (code review CR-002 of PR #187).

**D8. Test strategy.** Unit (first, RED then GREEN): the wait assertions at `:317-333` and the
nested-failure cases around `:556-626` are replaced by polling cases driven by the mocked
`invokePluginTool`, with `KNOWLEDGE_INGESTION_JOB_POLL_MS` set to a few milliseconds and a short
timeout: complete on the fifth poll (five queries, then the pod lookup), `Failed` on the third (no
fourth query, diagnostics included), timeout (message names the seconds), a failing query (one query,
the text passed through), the two environment fallbacks, and that no `wait` call and no `--timeout` flag
are used. Amended 2026-11-24 after the first live run (D2): a guard case fails if any status query carries
`--request-timeout` or `--timeout`, and the fake-timer in-flight case uses a 29 s query and a 34 s total.
The plugin's 30 s kill of a hung query cannot be shown by a unit test; it is shown live (task 6.2).
Integration: no public handle makes an ingest Job slow on demand, so the slow-success case
cannot be forced in CI; the tester (a) traces whether a schema-valid public request reaches a worker
`success: false` path (D4) and, if one does, writes an integration check for it, otherwise records why
(no `INGEST_ERROR` check exists under `tests/integration` today), and (b)
proves the slow path live by serving a deliberately slow document to the ingest Job on the test cluster,
or, if no slow source is reachable from the cluster, reports why and relies on the unit cases, the
scratch-Job proofs of the polling command and the live check that ordinary ingestion still passes. The
reviewer is asked to judge that fallback.

**D9. What stays as it is, and why it is acceptable.** The 30 s process limit (which is now also the bound on one status query, D2), the 300 s client timer
and the headers timeout remain, so a future caller that makes one long plugin call hits them; the
proposal records this as a known limit and the generic `--timeout` handling as a separate change. A
killed or timed-out wait still does not cancel the Job. The ingest hook's own 300 s test timeout
(`setupIntentResolutionKb`) may now be the binding limit for a very slow Job.

## Risks / Trade-offs

- [A crashed Job takes longer to report than today's accidental 30 s] -> Normally within one poll
  interval (5 s); at worst 125 s at the defaults when the API server is slow (65 s of polling plus the two diagnostic
  calls, D2), and then still far below the 600 s a plain longer
  wait would hold it; the logic and the worst case are pinned by unit cases with fake timers and the
  jsonpath is shown live with a scratch Job (task 6.2).
- [A hung API server holds a poll] -> the plugin's 30 s process limit ends that query (kubectl's
  `--request-timeout` cannot be used in the plugin pod, D2); the failed query ends the wait (D5). A transient API hiccup therefore fails the
  ingest, as the single wait did.
- [kubectl behaves differently in the plugin pod than the mocked unit tests can show] -> The status query
  is run for real from inside the pod (task 6.2) and by the failing-ingest integration check, which
  fails if every poll fails; the unit tests also pin that the query never carries `--request-timeout`.
- [Polling adds up to 120 `kubectl get` calls per ingest in the worst case] -> Each is a sub-second
  call; the default interval is tunable; a normal ingest completes in seconds, so a handful of calls.
- [`Complete` is missed if the Job is deleted before a poll sees it] -> The Job has
  `ttlSecondsAfterFinished: 300`, far longer than the interval; a vanished Job is reported as a failed
  query (D5).
- [The jsonpath filter behaves differently on an old kubectl] -> The filter expression is standard
  kubectl jsonpath; the empty-output case is handled; a parse mismatch would show as "never terminal"
  and end in the timeout error, not as a false success. Verified live in task 6.2.
- [The tunable interval makes tests fast but is a new variable] -> It follows the existing
  `KNOWLEDGE_INGESTION_POD_LOOKUP_*` convention and is documented with the timeout.
- [Another open change edits the same batch list] -> If a new integration file is registered, the
  `BATCH_INTENT`-style line conflicts with `speed-up-ai-integration-jobs`; whichever merges second
  rebases and re-runs `npm run audit:test-coverage`.

## Migration Plan

No migration. Rolling back is a revert; nothing persists. After deploying, the first slow ingest is the
real test: it should succeed instead of failing at 30 s.

## Open Questions

- Whether a deliberately slow document source can be reached from the test cluster's Jobs (D8): answered
  by the tester in task 3.2; the fallback is stated there.
