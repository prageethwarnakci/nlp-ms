## Context

See proposal.md for the motivation (GitHub issue #279). Line numbers are from `main` at `6739867b` and were read, not run, except where a run is stated.

**Where the status comes from.** `UriReconcileStatus` is `'converged' | 'unchanged' | 'skipped' | 'failed'` (`src/core/knowledge-cutover-reconciler.ts:103`). `reconcileKnowledgeUri` plans a `uri` from a fresh read and returns early, before any write, for a capped read (`skipped`, `:296-306`), no complete version (`unchanged`, `:320`), a partly retired winner (`skipped`, `:327`) and nothing to retire (`unchanged`, `:337-339`). The dry-run branch comes next: it logs `Dry run: would retire the chunks of the lower or dead versions` and returns `{ ...planned, status: 'converged' }` (`:340-349`, the return at `:348`). A normal run goes on to write and returns `converged` only after every retire succeeded (`:417`). So in a dry run `converged` is the one status that says something happened when it did not; the others are decided before any write and mean the same in both modes.

**Where it is counted and read.**
- The summary counts each status (`count`, `:545`) into `converged`, `unchanged`, `skipped` and `failed` (`:553-556`), and carries `dryRun` (`:558`). `ReconcileSummary` declares those keys (`:130-152`).
- The worker prints the summary as one JSON line with the trivial results filtered out (`src/jobs/knowledge-reconcile-worker.ts:63`; `isNonTrivial`, `:47-48`, keeps every result whose status is not `unchanged`), logs a closing line with `converged`, `skipped` and `failed` (`:64-75`), and exits 1 only when `failed > 0` (`:76`).
- Unit tests pin the dry-run status: `tests/unit/core/knowledge-cutover-reconciler.test.ts:137-147` (`status: 'converged'` with `dryRun: true`) and `:441-449` (`converged: 1, chunksRetired: 0`), `tests/unit/jobs/knowledge-reconcile-worker.test.ts:116-127` (`converged: 1` in a dry run).
- Docs: `docs/troubleshooting.md:279-280` show a dry run's line with `"converged":2`, and `:293` says "`converged` in a dry run counts the `uri`s that would be retired down to their winner"; `docs/knowledge-ingestion-architecture.md:927` says the same in the summary table.
- Nothing else reads it. A search of the repository for `converged` outside these files, the OpenSpec changes and `node_modules` finds no script, workflow, chart template, alert or integration test (the reconciler has no integration test, `openspec/changes/reconcile-stuck-kb-cutover/design.md:132`). `UriReconcileStatus` is used only in the reconciler. The chart passes the dry-run switch (`charts/templates/kb-reconcile-cronjob.yaml:55-56`) and does not read the output; its values comment describes `dryRun` (`charts/values.yaml:340-341`).

**The wrong sentence in #255's design.** `openspec/changes/guard-concurrent-kb-ingest-versions/design.md:11` says "Conditional updates arrived in Qdrant 1.16 and an insert-only upsert mode (`update_mode`) in 1.17 ... Neither is available on the pinned version." #263 measured a `qdrant/qdrant:v1.15.5` container (`openspec/changes/make-kb-lifecycle-flips-conditional/design.md:30-44`): an upsert with an `update_filter` the point does not match leaves it unchanged (M1), a matching one updates it (M1b), an `update_filter` for an id with no point inserts it (M1c), every one of these answers the same `{"operation_id", "status":"completed"}`, and `update_mode: "insert_only"` is ignored and the point overwritten (M2). #255's D1 needs a claim that answers whether this call created the point (`guard-concurrent-kb-ingest-versions/design.md:45`, `:89`); `update_filter` gives no such answer, so the decision stands and only the sentence is wrong.

## Goals / Non-Goals

**Goals:**
- A dry run never reports a `uri` as `converged`, in its per-`uri` result or in the summary.
- A reader of one summary line can tell what was written from what would be, without cross-reading `dryRun`.
- Every key the summary line has today stays, with the same meaning in a normal run.
- #255's design states what Qdrant v1.15.5 does, and that its decision still holds.

**Non-Goals:**
- What a normal run retires, or its order, guard or safety rules (#242, #263, #278).
- The scan and its paging (#266, `page-the-cutover-reconciler-scan`).
- A dry run's other statuses: `unchanged`, `skipped` and `failed` are decided before any write and already mean the same in both modes.
- A summary total of the chunks a dry run would retire. Each `would-converge` result already carries `chunksToRetire`, and the per-`uri` log line has it.
- Any other part of #255's design. Its later mentions of Qdrant 1.17 (`:91`, `:107`, `:125`) are about the insert-only mode, which is 1.17, and are not wrong.

## Decisions

### D1: A new per-`uri` status, `would-converge`, for a `uri` a dry run would retire down to its winner

The dry-run branch returns `status: 'would-converge'` instead of `'converged'`, and `UriReconcileStatus` gains the value. `converged` then means one thing in every run: the retires were written. The result keeps everything it carries today (`winner`, `retiredVersions`, `chunksToRetire`, `chunksRetired: 0`, `dryRun: true`).

Why a status and not only a count: the per-`uri` entries in the summary line's `results` are what an operator reads to see which `uri`s would change, and each of them said `converged`. A count alone would leave the entries wrong.

Why this name: it reads as the dry-run form of `converged`, matches the log line's "would retire", and is the name the issue proposes. Alternatives considered:
- **Keep `converged` and add a dry-run count beside it** (the issue's second option). The per-`uri` entries would still say `converged`, which is the defect.
- **A generic `planned` status.** It says less: a dry run also plans `unchanged` and `skipped` `uri`s, and `planned` does not say what the plan is.
- **No status at all, `converged` with a `dryRun` flag on the result** (today). The flag already exists on every result and in the summary; the issue is that the word contradicts it.

### D2: A `wouldConverge` count in every summary; `converged` counts only written `uri`s

The summary gains `wouldConverge`, the number of results with the status `would-converge`, placed after `converged`. It is present in every run, zero in a normal run, so the line has one shape whatever the mode. `converged` is computed as today, from the `converged` status, so in a dry run it is now zero. No key is removed or renamed. The worker's closing log line gains `wouldConverge` beside `converged`.

Why present in every run: a reader or a parser that looks for the key should not need to know the mode first, and the other counts (`skipped`, `failed`) are always present too. Alternative: add the key only in a dry run. Rejected: two shapes of one line for no gain.

Why the exit status does not change: a `would-converge` `uri` is not a failure, and the exit code is `failed > 0` (`knowledge-reconcile-worker.ts:76`), which does not read the new count.

### D3: The delta spec modifies only the dry-run requirement

The requirement that lists the summary's counts ("The sweep finds the uris that need reconciling and reports what it did") is also modified by the unarchived change `page-the-cutover-reconciler-scan`. Modifying it here as well would make two unarchived deltas replace the same requirement, and whichever archives last would drop the other's text. The new status and count are about the dry run, so they go into the requirement "A dry run reports the plan and writes nothing", which no other change modifies. That requirement now states that the summary carries `wouldConverge` in every run. Archive order: `reconcile-stuck-kb-cutover`, `page-the-cutover-reconciler-scan`, then this change.

### D4: Correct #255's sentence in place, with a dated note and a pointer to #263's measurements

The two sentences at `guard-concurrent-kb-ingest-versions/design.md:11` are replaced by what #263 measured: `update_filter` is honoured on v1.15.5, the insert-only `update_mode` is 1.17 and is silently ignored on v1.15.5. A dated note names issue #279, the old claim, and `make-kb-lifecycle-flips-conditional/design.md` (its table M1 to M2), and states why #255's decision stands: `update_filter` constrains only the update of a point that exists, inserts one that does not, and answers the same either way, so it cannot make D1's insert-only claim, which needs the answer "this call created the point". Nothing else in that folder is edited.

Why in place and not a new note elsewhere: the sentence is in the design a reader of #255 opens, and a correction somewhere else would leave it wrong there. Why a dated note: the change is unarchived, and a reader comparing it with its PR (#255) should see that the text was corrected later and why.

### D5: No integration test

The reconciler has no integration test, for the reason its design gives (`reconcile-stuck-kb-cutover/design.md:132`): the state it repairs cannot be produced through any public API, and it runs as a CronJob. This change adds nothing that an integration test could reach that the unit tests do not: the status and the count are computed by the real reconciler and the real worker against the stateful fake of the plugin (`tests/unit/core/_helpers/knowledge-store-fake.ts`). The unit tests are the TDD tests, with a positive case (a dry run reports `would-converge`), negative cases (a normal run reports no `would-converge`; a dry run's `uri` with nothing to retire stays `unchanged` and its skipped `uri` stays `skipped`) and the worker's line and exit code.

## Risks / Trade-offs

- [Risk] Someone who read a dry run's `converged` to see how many `uri`s would change now reads zero. → Mitigation: that reading is what the issue calls wrong; the count moved to `wouldConverge`, which sits next to it in the same line; the changelog fragment and both docs say so; no reader in the repository parses the line (Context).
- [Risk] A reader that matches statuses against a closed list of four values meets a fifth. → Mitigation: the only such reader is the reconciler's own `count` (`:545`), which is typed by `UriReconcileStatus`; the worker's filter tests `!== 'unchanged'` and so prints the new entries; TypeScript checks every other use of the type at build.
- [Risk] A dry run and a normal run over the same `uri`s are compared and disagree (`wouldConverge: 1` against `converged: 1`). → That is the intended difference; the docs' check run shows both lines one after the other.
- Failure mode considered: a dry run whose `uri` read fails. It returns `failed` from the catch (`:418-421`) before any status is chosen, exactly as today, and the worker exits 1; a test of the worker pins the exit code for a failed `uri`.

## Migration Plan

No data migration: the status and the count exist only in the worker's output and log. Rollback is a revert: the dry run then reports `converged` again and the line loses `wouldConverge`. The change to #255's design is text only.

## Open Questions

None.
