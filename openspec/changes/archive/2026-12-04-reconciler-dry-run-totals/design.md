## Context

See proposal.md for the motivation (GitHub issue #297). Line numbers are from `main` at `ea4953af` and were read, not run, except where a run or a measurement is stated.

**The per-`uri` chunk count.** `UriReconcileResult.chunksToRetire` (`src/core/knowledge-cutover-reconciler.ts:115`) is set from the plan for every result that got that far (`planned`, `:317-323`, `chunksToRetire: plan.retire.length` at `:322`). The dry-run branch logs it (`:353`) and returns the planned result with the status `would-converge` (`:347-356`). So a `would-converge` result's `chunksToRetire` is exactly what the dry run would retire. In a normal run the same field is set on `converged` results and on results that stopped part way (`skipped` with `changed-concurrently`, `failed`), because it is the plan, not what was written. A result that stops before the plan (`read-capped`, `:313`; a failure in the catch) has `chunksToRetire: 0` from `empty` (`:291-300`). The plan of a `uri` with no complete version, or whose winner is partly retired, has `retire: []` (`:199`, `:203`), so those `unchanged` and `skipped` results have `chunksToRetire: 0` too.

**The summary.** `ReconcileSummary` (`:134-159`) declares `converged`, `wouldConverge`, `unchanged`, `skipped`, `failed` and `chunksRetired`. `reconcileKnowledgeBase` returns it (`:554-568`): the counts by status (`count`, `:552`; `:560-564`) and `chunksRetired`, the sum of each result's `chunksRetired` (`:565`). There is no total of `chunksToRetire`.

**The worker.** `runKnowledgeReconcile` writes the summary as one JSON line with the plain `unchanged` results filtered out (`src/jobs/knowledge-reconcile-worker.ts:63`), then logs `Knowledge cutover reconcile complete` with `uris`, `suspects`, `converged`, `wouldConverge`, `skipped`, `failed`, `chunksRetired`, `scanPages`, `scanTruncated` and `dryRun` (`:64-76`), and exits 1 only when `failed > 0` (`:77`). `unchanged` is in the JSON line (it is a key of the summary) and not in the closing line. `scannedChunks` is not in the closing line either; the issue does not ask for it (Non-Goals).

**Who reads them.** A search of the repository outside `node_modules` for `reconcileKnowledgeBase`, `runKnowledgeReconcile`, `ReconcileSummary` and the closing line's text finds the reconciler, the worker, their two unit-test files, `docs/troubleshooting.md` (the check run, `:273-295`, and the summary table, `:297-303`), `docs/knowledge-ingestion-architecture.md` (the summary table, `:920-930`), two changelog fragments and OpenSpec changes. No script, workflow, chart template, alert or integration test reads the line. The unit tests assert the summary with `toMatchObject`, never with whole-object equality, so a new key breaks none of them.

**The stale example (item 3).** `openspec/changes/audit-accepted-dispatch-overrides/specs/dispatch-override-audit/spec.md:55-57` says a dry run of a read with an accepted override records `outcome` "whatever a dry run of a read returns today (`dispatched`: …)". PR #290 (#285; open when this design was written, merged as `f5ab31b3` on 2026-12-03 just before this change's pull request opened) makes `dispatchRead` return `dry_run` on a dry run, and the audit row records the dispatch result's status (`src/tools/dispatch-intent.ts:761`, `outcome: result.status`), so the row will say `dry_run`.

**The assumption (item 4).** #255's design says, in D5, that "with Qdrant 1.17's insert-only upsert the body of `storeIfAbsent` becomes one conditional call" (`openspec/changes/guard-concurrent-kb-ingest-versions/design.md:93`), and its Open Question repeats that "the change in the plugin is one function" (`:127`). D1's claim needs the answer "this call created the point" (`:45`; `storeIfAbsent` returns it, `packages/agentic-tools/src/qdrant/operations.ts:88-90`). #263 measured that v1.15.5 answers every upsert with the same `{"operation_id", "status":"completed"}` and ignores `update_mode` (`openspec/changes/make-kb-lifecycle-flips-conditional/design.md:30-44`, rows M1 to M2).

**What Qdrant v1.17.1 does (measured, 2026-12-03).** A throwaway `qdrant/qdrant:v1.17.1` container (version string `1.17.1`, commit `eabee371`), bound to `127.0.0.1`, driven with `curl` against its REST API, a collection of 3-dimensional cosine vectors; the container and the image were removed afterwards. The pinned version in the chart (`charts/values.yaml:285`, `v1.15.5`) was not changed.

| | Request (`PUT /collections/<c>/points?wait=true` unless stated) | Response | Point afterwards |
|---|---|---|---|
| N1 | `update_mode: "insert_only"`, id 1 does not exist | `{"result":{"operation_id":1,"status":"completed"},"status":"ok"}` | **Inserted** |
| N2 | `update_mode: "insert_only"`, id 1 exists, a different payload | `{"result":{"operation_id":2,"status":"completed"},"status":"ok"}` | **Unchanged** (the first payload) |
| N3 | `update_mode: "insert_only"`, two points, id 1 exists and id 2 does not | `{"result":{"operation_id":3,"status":"completed"},"status":"ok"}` | id 1 unchanged, id 2 inserted; the response does not say which |
| N4 | no `update_mode`, id 2 exists | `{"result":{"operation_id":4,"status":"completed"},"status":"ok"}` | Overwritten (a plain upsert, as before) |
| N5 | `update_mode: "update_only"`, id 3 does not exist | `{"result":{"operation_id":5,"status":"completed"},"status":"ok"}` | Not created (`GET` answers 404) |
| N6 | `update_mode: "bogus"` | HTTP 400 "unknown variant `bogus`, expected one of `upsert`, `insert_only`, `update_only`" | The field is parsed, unlike v1.15.5 (M2) |
| N7 | `update_mode: "insert_only"` without `wait`, on an existing id and on a missing one | `{"operation_id":…, "status":"acknowledged"}` for both | Existing unchanged, missing inserted |
| N8 | 20 concurrent `insert_only` upserts of one missing id, each from its own `curl` process, each with its own token in the payload | 20 identical `{"operation_id":…, "status":"completed"}` (operation ids aside) | Exactly one point, holding one writer's token |

So v1.17.1 has a real database-side insert-if-absent (N1, N2, N8), atomic across connections and therefore across plugin processes, which v1.15.5 does not (M2). But no response says whether the call inserted the point (N1 against N2, N3, N7, N8). A claim built on it needs a second call that reads the point and recognises this call's own write, and so something in the payload that identifies the call.

## Goals / Non-Goals

**Goals:**
- One summary line of a dry run states how many chunks the run would retire.
- The closing log line carries `unchanged`.
- Every key the summary line and the closing line have today stays, with the same value.
- The two OpenSpec documents state what is true: the dry-run read's audit outcome after #285, and what Qdrant 1.17 measurably offers.

**Non-Goals:**
- What a real run retires, its order, guard or safety rules (#242, #263, #278).
- The scan and its paging (#266, #268).
- Any per-`uri` status or result field.
- `scannedChunks` or any other key in the closing log line beyond the two added here (the issue asks for `unchanged`; D2 explains the second).
- Designing the claim on Qdrant 1.17 (the read-back and what identifies the call), changing the pinned Qdrant version, or editing the plugin's `storeIfAbsent` comment (`packages/agentic-tools/src/qdrant/operations.ts:84-86`), which says only that the body of that function would be replaced.

## Decisions

### D1: `chunksWouldRetire`, the sum of `chunksToRetire` over the `would-converge` results, in every summary

The summary gains `chunksWouldRetire`, placed after `chunksRetired`. It is the sum of `chunksToRetire` over the results whose status is `would-converge`, so in a dry run it is the number of chunks the run would retire and in a normal run it is 0. It is present in every run, as `wouldConverge` is (#279, its D2), so the line has one shape whatever the mode.

Why only the `would-converge` results: `chunksToRetire` is the plan, and a normal run plans too. Summed over every result, a normal run would report the chunks it planned beside `chunksRetired`, the chunks it wrote, and a `uri` that stopped part way (`skipped`, `failed`) would be counted as if it were retired. In a dry run the other statuses carry `chunksToRetire: 0` today (Context), so the filter changes nothing there; it keeps the total right if a future status ever carries a plan without being retired.

Why this name: it pairs with `wouldConverge` the way `chunksRetired` pairs with `converged`, and it is the name the issue proposes. Alternatives considered:
- **`chunksToRetire` in the summary**, the per-result name. Rejected: in a normal run's results that field is non-zero, so the same word would mean "planned" in the results and "would retire in a dry run" in the summary.
- **Report the dry run's total in `chunksRetired`.** Rejected: that is the defect #279 fixed for `converged`; `chunksRetired` means written.
- **Only in a dry run.** Rejected: two shapes of one line, as #279's D2 says for `wouldConverge`.

### D2: The closing log line carries `unchanged` and `chunksWouldRetire`

The closing line gains `unchanged` after `wouldConverge` and `chunksWouldRetire` after `chunksRetired`. The issue asks for `unchanged`. `chunksWouldRetire` is added too because the line is documented as the run's totals (`docs/troubleshooting.md:295`) and #279 put `wouldConverge` there for the same reason; a dry run's closing line without its chunk total would be the gap this issue reports, one line later.

Alternative considered: **log the whole summary without `results`** (`const { results, ...totals } = summary`), so that no count can be left out again. Rejected for this change: it also adds `scannedChunks`, which the issue does not ask for, and makes the log line take any key a later change adds to the summary, including a large one, without a decision. The explicit list stays, and a test pins each count in it.

### D3: Two ADDED requirements; neither existing summary requirement is modified

The summary's counts are listed in "The sweep finds the uris that need reconciling and reports what it did", which `page-the-cutover-reconciler-scan` modifies, and the dry-run counts in "A dry run reports the plan and writes nothing", which `report-reconciler-dry-run-honestly` (#279) modifies. Both changes are unarchived. A third MODIFIED delta of either would replace the whole requirement, and whichever change archives last would drop the other's text (#279 avoided the same clash, its design D3). So this change ADDS two requirements to `knowledge-cutover-reconciliation`: one for `chunksWouldRetire`, one for the closing log line. An ADDED requirement replaces nothing, so it cannot clobber either delta. Archive order: after `reconcile-stuck-kb-cutover`, which creates the capability; any order relative to the other two.

Alternative considered: **MODIFY the dry-run requirement and carry #279's text in full.** Rejected: it would work only if this change archived after #279's, and a later edit of #279's change would have to be copied here by hand.

### D4: The two document corrections, in place

- **Item 3:** only the bracketed example at `dispatch-override-audit/spec.md:56-57` changes, to `dry_run`, saying that a dry run sends nothing and has no confirmation step. Nothing else in `audit-accepted-dispatch-overrides` is edited. The example states a fact about the code after #285 (PR #290), which merged first (`f5ab31b3`).
- **Item 4:** the Open Question (`guard-concurrent-kb-ingest-versions/design.md:127`) is corrected with the measured answer and stays open, because moving Qdrant is still the owner's deployment decision. D5's sentence (`:93`) that made the assumption gets a dated note pointing to it, as #279 corrected `:11` in place (its D4): a correction elsewhere would leave the claim wrong where a reader of #255 opens it. `:52` and `:109` ("changes one plugin function") are not edited: the claim would still be confined to `storeIfAbsent`; what the measurement disproves is "one conditional call". `:11`'s hedge ("the exact parameter names must be confirmed") is not edited either; the measurement confirms `update_mode: "insert_only"` in the body (N1, N6).

Why the Open Question is not closed: the measurement shows Qdrant 1.17 can make the insert atomic across processes, so the move can still close D5's window; it only shows that the plugin cannot learn the outcome from the response. Whether to move, and how to read the outcome back, are decisions for a change that adopts 1.17.

### D5: No integration test

The reconciler has no integration test, for the reason its design gives (`openspec/changes/reconcile-stuck-kb-cutover/design.md:132`): the state it repairs cannot be produced through any public API, and it runs as a CronJob. The new key and the log line are computed by the real reconciler and the real worker against the stateful plugin fake (`tests/unit/core/_helpers/knowledge-store-fake.ts`), which is where the unit tests drive them. Positive cases: a dry run totals the chunks of two `uri`s; the worker's dry-run line and closing line carry the total and `unchanged`. Negative cases: a normal run has `chunksWouldRetire: 0` although its results carry `chunksToRetire`; a dry run's `skipped` and `unchanged` `uri`s add nothing; a dry run whose `uri` read fails has `chunksWouldRetire: 0` and exits 1.

## Risks / Trade-offs

- [Risk] A reader adds `chunksRetired` and `chunksWouldRetire` and expects the sum of the results' `chunksToRetire` in a normal run. → Mitigation: the docs say `chunksWouldRetire` is a dry run's total and 0 in a normal run, as `wouldConverge` is.
- [Risk] A dry run's total differs from the next real run's `chunksRetired`. → That is expected: the real run plans again from a fresh read per chunk (#263), and a `uri` may change or be skipped in between. The docs' check run shows both totals for the same data (3 and 3).
- [Risk] PR #290 does not merge, or changes what a dry-run read returns, and the corrected example is wrong the other way. → Mitigation: the pull request body records the state of #290 (it merged as `f5ab31b3`, unchanged on this point); the example names #285 so a reader can check it.
- [Risk] The Qdrant measurement is of one patch version (1.17.1), over REST only. → Mitigation: the table and the corrected Open Question name the tag and the commit, and say what was not measured. The JavaScript client hands back the REST body; its `UpdateResult` type has only `operation_id` and `status` (`@qdrant/js-client-rest` 1.16.2 in the root `node_modules`, `dist/types/openapi/generated_schema.d.ts:1500-1507`), so it cannot report more than N1 to N8 show. gRPC was not measured.
- Failure mode considered: a dry run whose `uri` read fails. It returns `failed` from the catch with `chunksToRetire: 0` (`empty`) before any plan, so the total is unaffected, and the worker still exits 1; a test pins both.

## Migration Plan

No data migration: the key exists only in the worker's output and log. Rollback is a revert: the summary loses `chunksWouldRetire` and the closing line loses `unchanged` and `chunksWouldRetire`. The two document corrections are text only.

## Open Questions

None for this change. The question of moving Qdrant to 1.17 stays open in #255's design, corrected (D4).
