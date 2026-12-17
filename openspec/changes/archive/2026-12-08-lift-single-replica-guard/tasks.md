## 1. Design

- [x] 1.1 Get a terra design review (`type: design`) of proposal, design and the spec delta to zero open findings, and record
  the review file name in the PR.
- [x] 1.2 Get a terra security review of the unheld-session path (D2) to zero open findings: authentication ordering, a forged
  or stale session id, the cost of building a server per request, and closing on an aborted request. Record its review file
  name in the PR.
- [x] 1.3 Human design gate (AGENTS.md, D7): it applies. The issue lists options to choose between, the choice changes what an
  MCP client sees on the opt-in path, and it supersedes the Engram decision `architecture/single-server-replica-chart-guard`
  (#1032) and #350's D7. Take the PR to green CI and a terminal review, then stop with "## Human decision needed". Verify
  that the PR body starts with that section, and that the PR is not merged. (PR #439's body starts with it; the owner then merged it.)

## 2. Integration test first (red), tester

- [x] 2.1 Write `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts` (D5): `helm upgrade --reuse-values --set
  replicaCount=2`, two ready server pods, a session initialized before the upgrade still answering after it, per-pod
  port-forward, one session across `initialize` on A and `notifications/initialized`, `tools/list`, `tools/call` on B and A,
  follow-ups through the ingress with both pods shown to have served requests (from their logs); and the strict token proof:
  one real (not dry-run) dispatch on A succeeds and the stub IC-MS shows exactly one create, the replay on B answers
  `TOKEN_ALREADY_USED` and the stub still shows one, the same token posted on A and B at once gives one success and one
  `TOKEN_ALREADY_USED`, and the mandatory audit assertion in two parts (D5, no conditional skip): two ids minted under one
  frozen clock by two simulated processes are persisted through the real audit repository to the cluster's Postgres and both
  read back, and a resolve served by each pod at once leaves two rows under two request ids readable from either pod. If no
  resolve fixture exists in this batch, the tester reports a blocker instead of skipping. In
  `afterAll`, `replicaCount` 1 is restored, an unknown session id then gets 404, and a fresh `initialize` works. Verify RED with
  `--batch` or `--file` (a bare pattern deletes the cluster on success): the upgrade is refused by the guard.
- [x] 2.2 Update the integration assertions that pin a digits-only id (`tests/integration/tools/version.test.ts:199,339`) to
  `<prefix>_<ms>_<uuid>`. Verify RED against the current counter ids.
- [x] 2.3 Wire the new test: `BATCH_*`, `BATCH_ORDER` and `sequential_batches` in `run-integration-tests.sh`; the CI matrix entry,
  `max-parallel` 16 → 17 and both `SKIP_CNPG` expressions in `ci.yml`. Verify with `scripts/audit-integration-test-coverage.sh`.
  The coder runs the `tests/unit/ci` guards (task 3.6).
- [x] 2.4 Cluster: `nlp-ms-test` does not exist when this is written, so the first run is a fresh run (it needs `npm ci`, the
  agentic-tools build and the KB submodule first). Only one unit uses the cluster at a time: check `kind get clusters` and the
  other worktrees before the run. Report what was changed on the cluster, and that `replicaCount` was restored.

## 3. Unit tests first (red), coder

- [x] 3.1 `tests/unit/core/request-id.test.ts` (D1): many ids in one frozen millisecond are distinct; several simulated
  processes never mint the same id; the shape and the label-value bound hold for `mcp`, `rest` and `req`; each of the three call
  sites mints through the helper. Verify RED before the helper exists.
- [x] 3.2 Job-name tests in `tests/unit/core/knowledge-ingestion-job.test.ts`: two ids from one millisecond give different Job
  names; two ids that share their last 8 alphanumerics and differ in characters 9 to 16 from the end give different names; with a long URI slug the name is
  at most 63 characters, ends with the 16-character suffix and has no trailing hyphen; the suffix is the last 16 alphanumerics
  of the id. Verify RED where the current counter ids and the 8-character suffix collide.
- [x] 3.3 Update the unit assertions that pin a digits-only id: `tests/unit/interfaces/mcp-tool-backstop.test.ts:122` and
  `tests/unit/core/error-handling.test.ts:420`. Verify RED.
- [x] 3.4 `tests/unit/interfaces/mcp-cross-pod-sessions.test.ts` (D2, D5): every case listed in D5: the message kinds (`ping`,
  batch, notification-only, response-only), no new session id, `GET`/`DELETE` 405, a POST with no id 404, a terminated id
  served, identity per concurrent call, 401 with a token and a served request with none, cancellation accepted and the call
  completing once with its side effect counted once (cross-server, fallback-to-fallback on one server, and on the owning
  server, plus a client disconnect mid-call), cleanup exactly once in each failure and abort case, including a close that
  arrives before or during connect, with no unhandled rejection, the mixed old and new pair, the MCP SDK client against that
  pair (what it does on a 404, recorded), and the fallback off or set to a value other than `true`. Verify RED.
- [x] 3.5 Rewrite `tests/unit/helm/single-replica-guard.test.ts` for the chart requirement: the default render; two replicas
  with `postgres.enabled` and with `postgres.external.host`, both setting the flag; two replicas with no Postgres refused with
  the reason; 0 and 1 without Postgres; `0.5`, `-1`, `two`, `1.5`, null and a numeric string; `extraEnv` holding
  `POSTGRES_HOST` (empty, a non-empty literal, a `valueFrom`, an expansion) or `MCP_STATELESS_FALLBACK` refused above one
  replica, naming the entry, and rendered at one; a `postgres.external.host` of `$(KNOWLEDGE_URI_PATTERN)` refused above one
  replica and rendered at one; and the effective container environment read from the render, whose `POSTGRES_HOST` is the
  chart's own non-empty literal above one replica. Verify RED.
- [x] 3.6 Run the `tests/unit/ci` guards that parse what task 2.3 touches (`ai-integration-shards.test.ts`,
  `audit-integration-test-coverage.test.ts`, `ai-stub-runner-wiring.test.ts`) and verify they pass.

## 4. Implementation (green), coder

- [x] 4.1 `src/core/request-id.ts` and its three callers (`mcp.ts`, `rest-api.ts`, `error-handling.ts`), counters removed; and
  `getJobName` takes the last 16 alphanumerics (D1). Verify with tasks 3.1 to 3.3.
- [x] 4.2 `src/interfaces/mcp.ts`: the `statelessFallback` config, read from `MCP_STATELESS_FALLBACK` (exactly `true`); the
  unheld-session path for POST, 405 for `GET` and `DELETE`; one idempotent cleanup registered before the first `await`, run from
  the response's `close` and from a `finally`, observing a failing `close()`, awaited by `stop()` (D2). Verify with task 3.4, and
  that `mcp-streamable-http-client.test.ts` still passes.
- [x] 4.3 Chart: the `nlp-ms.postgresConfigured` helper, the guard and its messages, the `extraEnv` check, the flag on the server
  container, the header comment of `deployment.yaml` and the `replicaCount` comment of `values.yaml` (D3). Verify with task 3.5,
  and with a `helm template` of the default values whose output is unchanged.
- [x] 4.4 Measure, with a focused benchmark script (not a pass/fail unit test, so a slow machine does not fail CI), the
  fallback, `initialize` and an owned-session follow-up under the same concurrent workload, with authentication on and off,
  reporting CPU, latency and memory, and write the figures and the operational advice into design.md's first risk (the
  exposure is unbounded and is not claimed otherwise). Verify by reading the figures there, and that the Risks entry no longer
  holds the placeholder sentence.

- [x] 4.5 Log the per-request fallback line at debug, not info, and without the session id (D2 Logging; code review CR-001):
  the start line stays info and close failures stay error. Verify with unit assertions on the level and that a short, a long and an
  odd-looking `Mcp-Session-Id` never appears in any log call, and that the unit test file still passes.
- [x] 4.6 `createSessionServer` closes the `McpServer` it allocated when collecting definitions or registering tools throws,
  observing a failing `close()` without masking the original error (code review CR-002); this covers the fallback and the
  `initialize` path. Verify with unit tests that inject a throw after allocation (in `getToolDefs` and in registration).

## 5. Docs and changelog

- [x] 5.1 Docs, run-then-document (`docs/CLAUDE.md`), with the real output of the `helm template` cases:
  `docs/analysis/deployment-configuration.md` (the replica section, now about Postgres and sessions, and the known
  limitations of D4, the cancellation and no-authentication notes of D2, and the going-up, going-down and revert order of D6),
  `docs/analysis/mcp-request-flow.md` (the session paragraph and "No horizontal scaling"),
  `docs/analysis/risks-and-recommendations.md`, `docs/analysis/intent-resolution-pipeline.md`,
  `docs/nlp-natural-language-guide.md` (the token paragraph's "runs one replica" sentence), and where a doc states an id
  format. Verify by grepping the docs for "one replica", "SESSION_NOT_FOUND" and "per pod" and reading each hit.
- [x] 5.2 Point #350's artifacts here: `share-dispatch-spent-nonce-store/design.md` D7 and its non-goal, and the reason in
  `changelog.d/350-chart-refuses-more-than-one-replica.feature.md`. Verify `openspec validate
  share-dispatch-spent-nonce-store` passes.
- [x] 5.3 `changelog.d/406-lift-replica-guard.feature.md`: the lifted guard and its Postgres condition, the flag, the id
  format, and that nothing changes at one replica. Verify the file name format.
- [x] 5.4 Engram: update `architecture/single-server-replica-chart-guard` (#1032) and save the MCP-session decision as
  `architecture/mcp-sessions-multi-replica`, with status `proposed` while the gate is open. Verify with `mem_search`.
- [x] 5.5 Open the follow-up issues (search for duplicates first): `dispatches.request_id` is `Math.random()` base 36 and can
  collide (#433); the chart sets a `SESSION_MODE` that no code reads (#434); `tools/list` rebuilds every schema per call (#435).
  Link them from the PR. From the audit: session ids are bearer handles that are logged in full (#436), unquoted chart fields
  allow a duplicate env entry from a crafted value (#437), the session map has no cap and a `DELETE` that misses the holder
  leaves the session for an hour (#438).

## 6. Verification

- [x] 6.1 tester re-runs the task 2.1 test with the same `--batch` or `--file` and gets GREEN; `replicaCount` is back to 1.
- [x] 6.2 Terra code review and the audit of the session handling reach zero open findings.
- [x] 6.3 The new CI job failed on the 2-CPU runner (three server pods at the peak of a 1-to-2 upgrade did not fit); the tester
  reproduced it locally with a ballast pod, fixed the test (a lower CPU request before the session, a free-capacity check, a
  `helm rollback` cleanup, diagnostics), and measured the upgrade's peak and the failed-upgrade behaviour (design D6). The
  documentation and the PR text carry both.
- [x] 6.4 PR CI is green, including the new job, and the Cross-Agent Review is terminal. The PR stays open, with
  "## Human decision needed" at the top of its description (task 1.3).
  (PR #439 opened with "## Human decision needed" at the top and was merged by the owner as 6c21efe6, with all 22 checks passed; the merge is the owner's decision on the gate, so the PR no longer stays open.)
