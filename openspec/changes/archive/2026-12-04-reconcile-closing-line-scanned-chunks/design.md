## Context

See proposal.md for the motivation (GitHub issue #315). Line numbers are from `main` at `b2f5d3c0` and were read, not run, except where a run is stated.

**The closing line.** `runKnowledgeReconcile` writes the summary as one JSON line on stdout (`src/jobs/knowledge-reconcile-worker.ts:63`), then logs `Knowledge cutover reconcile complete` with an explicit list of keys: `uris`, `suspects`, `converged`, `wouldConverge`, `unchanged`, `skipped`, `failed`, `chunksRetired`, `chunksWouldRetire`, `scanPages`, `scanTruncated` and `dryRun` (`:64-78`). `ReconcileSummary` declares `scannedChunks` (`src/core/knowledge-cutover-reconciler.ts:135`) and `reconcileKnowledgeBase` sets it from the scan (`:560`), so the JSON line carries it, and the scan-stop warning logs it (`:542-549`) only when the scan stopped early. A run whose scan reached the end has no log line with the number of chunks it read. #297 left it out on purpose because that issue did not ask for it (`openspec/changes/archive/2026-12-04-reconciler-dry-run-totals/design.md:9`, `:44`, `:64`).

**Who reads the closing line.** The worker's unit test (`tests/unit/jobs/knowledge-reconcile-worker.test.ts:69-73`, `:130`, `:159-176`) asserts it with `expect.objectContaining`, so a new key breaks none of its assertions. `docs/troubleshooting.md` shows the line in its check run (`:305`, `:314`) and says it carries every count of the summary line "except `scannedChunks`" (`:320`). The main spec lists the keys it carries (`openspec/specs/knowledge-cutover-reconciliation/spec.md:285-294`). A search outside `node_modules` for the line's text finds no script, workflow, chart template or alert that reads it.

**The `storeIfAbsent` comment.** `packages/agentic-tools/src/qdrant/operations.ts:73-75` says a Qdrant upsert "has no insert-only mode and does not say whether it created the point", and `:84-86` says closing the multi-process window "needs a database-side insert-only write (Qdrant 1.17+), which would replace the body of this function and nothing else". The chart pins Qdrant `v1.15.5` (`charts/values.yaml:285`). PR #298 measured `qdrant/qdrant:v1.17.1` (`openspec/changes/archive/2026-12-04-reconciler-dry-run-totals/design.md:17-30`, rows N1 to N8): `update_mode: "insert_only"` is honoured and atomic across connections (N1, N2, N8), but the response is the same whether the call inserted the point or not (N1 against N2, N3, N7, N8). #255's design was corrected in place with that measurement (`openspec/changes/archive/2026-12-04-guard-concurrent-kb-ingest-versions/design.md:95`, `:129`). The comment was not; #297's design kept it out of scope (`reconciler-dry-run-totals/design.md:45`).

**The chart comment.** `charts/values.yaml:340-342` says `dryRun` "plans and logs without writing, and counts what it would retire as `wouldConverge` (never as `converged`)". The summary has carried `chunksWouldRetire` since #297 (`src/core/knowledge-cutover-reconciler.ts:160`, `:571`).

**The helper's timeout.** `listPods` runs `kubectl get pods ... --request-timeout=60s` through `spawnSync` with `timeout: LISTING_TIMEOUT_MS` (70 s; `tests/integration/tools/helpers/outgoing-pod-log.ts:45-46`, `:94-110`). Any `result.error` is reported as `kubectl could not run: <message>` (`:111`). Measured on Node v26.13.1 (2026-12-04): a `spawnSync` that reaches its `timeout` returns `error.code` `ETIMEDOUT`, `error.message` `spawnSync <command> ETIMEDOUT`, `status` `null` and `signal` `SIGTERM`; a missing binary returns `error.code` `ENOENT`. So a listing that hung past 70 s is reported as `kubectl could not run: spawnSync kubectl ETIMEDOUT`. The first listing's failure goes into the note file (`:201-207`); the second listing's only makes every followed pod count as replaced (`:175-177`), with no text. A listing that kubectl itself abandons at `--request-timeout=60s` exits non-zero and is reported as `kubectl exit <n>: <first stderr line>` (`:112-115`), which already carries kubectl's own words.

## Goals / Non-Goals

**Goals:**
- The closing log line carries `scannedChunks`, so every run logs how many chunks it read.
- A listing that hits the helper's bound is reported as a timeout, with the bound.
- The plugin comment and the chart comment say what the code does and what was measured.

**Non-Goals:**
- Any change to the JSON summary line, the exit status, the summary or what the reconciler does.
- Any change to the plugin's behaviour, the chart's defaults or the pinned Qdrant version.
- Designing the claim on Qdrant 1.17 (the read-back and what identifies the call). It stays an Open Question of #255's design.
- Any other note of the helper, or the follower's `kubectl could not run` (`outgoing-pod-log.ts:135`), which is a `spawn` error event, never a timeout.

## Decisions

### D1: Add `scannedChunks` to the explicit list, and modify the requirement that lists the keys

The closing line gains `scannedChunks`, placed before `scanPages` as in the summary. The list stays explicit, for #297's reason (its D2): logging the whole summary without `results` would make the line take any key a later change adds, without a decision.

The requirement "The worker's closing log line carries the unchanged count and the dry run's chunk total" (`openspec/specs/knowledge-cutover-reconciliation/spec.md:285-294`) names the keys of the line, so it is modified, with its name and both scenarios kept and one scenario added. The change of #297 is archived, and no active change has a delta for this capability (`openspec/changes/close-concurrent-cutover-two-active/specs/` and `openspec/changes/keep-kb-failure-evidence-across-ttl-and-redeploy/specs/` cover other capabilities), so a MODIFIED delta cannot clobber another change's text.

Alternative considered: **an ADDED requirement for `scannedChunks` alone.** Rejected: the existing requirement would still list every key but one, and a reader of the spec would have to join two requirements to learn what one line carries.

### D2: The helper names a timeout, and its bound becomes an option

`listPods` checks `result.error.code === 'ETIMEDOUT'` first and returns `kubectl timed out after <s> s`, where `<s>` is the bound in seconds, as the footer of a stopped follower reports its bound (`outgoing-pod-log.ts:169`). Every other error keeps `kubectl could not run: <message>`. The note file's frame is unchanged: `=== nlp-ms pods not listed before a redeploy (kubectl timed out after 70 s): no outgoing pod log was saved, at <time> ===`.

The bound becomes the optional `listingTimeoutMs` of `OutgoingPodLogOptions`, default 70 s, as `endTimeoutMs` already is (`:33-34`). Without it, the unit test of a timeout would wait 70 s.

Alternatives considered:
- **Mock `spawnSync` in the unit test.** Rejected: every other case in the file runs the real `spawnSync` against a stub `kubectl` (`tests/unit/ci/outgoing-pod-log.test.ts:10-12`, `:29-50`), and a mock would not show that Node reports a timeout the way the code expects.
- **Match the message text (`/ETIMEDOUT/`).** Rejected: `code` is the documented field; the message is meant for people.

### D3: No change to `ci-failure-diagnostics`

The main spec `openspec/specs/ci-failure-diagnostics/spec.md` has no requirement about the helper; the helper's requirement is in the delta of the active change `keep-kb-failure-evidence-across-ttl-and-redeploy` (`specs/ci-failure-diagnostics/spec.md:98-124`), which is not archived and is not this change's to edit. Its scenario says only that the note "says no outgoing log was saved and why" (`:117-119`), which a timeout note still does, more precisely. `docs/troubleshooting.md:120` shows the note as `(...)`, so it needs no edit either.

### D4: No integration test

The closing line is written by the real worker over the real reconciler against the stateful plugin fake (`tests/unit/core/_helpers/knowledge-store-fake.ts`), as #297's D5 explains; the reconciler has no integration test because the state it repairs cannot be produced through a public API. The helper runs inside an integration test, but a timeout of the pod listing cannot be produced on purpose in a CI cluster; its unit test drives the real `spawnSync` against a stub `kubectl` that never answers.

Positive cases: a normal run's closing line has `scannedChunks` 6; a dry run's has 10; a truncated scan's has 10000; a listing that never answers within the bound gives one note that says it timed out after the bound. Negative cases: a `kubectl` that cannot be started is still reported as `kubectl could not run`; a listing that kubectl fails is still `kubectl exit 1: ...`; the timed-out helper throws nothing, prints nothing and follows no pod.

### D5: The comments

- `storeIfAbsent` (`operations.ts:73-86`): the upsert of the pinned `v1.15.5` has no insert-only mode (#263's M2) and says nothing of the outcome; the plugin keeps the per-point queue. The last sentence states the measurement: Qdrant 1.17.1's `update_mode: "insert_only"` would make the insert atomic across processes, but its response does not say whether the point was created, so this function would still need a read-back that tells its own write from another writer's, and the payload something that identifies the call. It cites the archived design by path. Lines `:70-71` (the change name) are not edited; issue #316 owns comment paths.
- `charts/values.yaml:340-342`: `dryRun` counts the `uri`s it would retire down as `wouldConverge` and their chunks as `chunksWouldRetire` (never as `converged` or `chunksRetired`). The defaults (`:344-348`) are unchanged.

## Risks / Trade-offs

- [Risk] A reader of the closing line takes `scannedChunks` for the knowledge base's size. → Mitigation: it is the summary's value, the non-retired chunks the scan read, as the summary table and the scan warning already use it; when `scanTruncated` is true the line says so beside it.
- [Risk] A later Node changes the `code` of a `spawnSync` timeout. → Mitigation: the unit test drives the real `spawnSync`, so the change turns it red; the fallback is the old `kubectl could not run` text, never an exception.
- [Risk] Issue #316 edits comment lines in `operations.ts` near this change's. → Mitigation: this change edits `:73-86` only and leaves the change name at `:70-71`; any conflict is a text merge in one comment.
- Failure mode considered: the second listing, in `finish()`, times out. It returns the same string, which only decides that every followed pod counts as replaced (`outgoing-pod-log.ts:177`); no note is written and nothing else changes.

## Migration Plan

No data migration: the key exists only in the worker's log, the note only in a CI artifact. Rollback is a revert: the closing line loses `scannedChunks`, the note says `kubectl could not run` again, and the comments return.

## Open Questions

None for this change. Moving Qdrant to 1.17 stays an Open Question of #255's design.
