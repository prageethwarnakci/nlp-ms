## Context

See proposal.md for the motivation (GitHub issue #283). Line numbers are from `main` at `6739867b`. They were read, not run, except where a run is stated.

**What CI saw, and what it kept.**
- The failure:
  - Run 47096293510, job 144221040406, matrix entry `kb-deduplication-reingest`, PR #280's head `954f2e2c`, 2026-12-03 11:40 UTC.
  - `kb-concurrent-ingest.test.ts:107-134` seeds version 1 (3 chunks), sends two PUTs at once (7 and 4 chunks), and asserts exactly one active version.
  - It got version 1 retired, versions 2 and 3 active, one PUT answered 409 `INGEST_SUPERSEDED` and the other a success.
- What the run kept:
  - The test files of the batch ran concurrently. The kb-deduplication env-var tests redeployed the nlp-ms pod at about 11:41–11:43, after the concurrent test (11:39:45–11:40:13).
  - So the nlp-ms pod-log artifact (15714407301, 3401 bytes, restart count 0 on the new pod) starts at 11:43:02 and holds nothing of the test.
  - The ingests ran as Jobs (`src/core/knowledge-ingestion-job.ts:175-205`). Their pod logs were not captured.
  - Even if they had been, the worker logged at ERROR only (`src/jobs/knowledge-ingest-worker.ts:35` on `main`), and the cutover's decisions are info and warn lines.
- Recurrence: none.
  - The `kb-deduplication-reingest` job passed in all four complete runs since: 47096790574 (`4826a95d`), 47100742902 (`fe3722f0`), 47100972540 (`84e58602`) and 47105090473 (`main` `6739867b`).
  - Two other runs were cancelled (47102942999, 47104990362).
  - Checked with `gh run list` / `gh api` at about 18:10 UTC.

**The cutover today.**
- After an ingest has stored its version, `runCutover` (`src/core/knowledge-ingestion.ts:1056`) loops: a guarded fresh read (`:1070`, `vector_query { guard: uri }`), then `decideCutover` (`:1013`), then the flips through `setChunksLifecycleState` (`:272`).
- The loop runs at most `MAX_LIFECYCLE_ATTEMPTS = 5` times (`:1108`; `src/core/knowledge-lifecycle-guard.ts:26`). On the last refusal it gives up: "its last decision stands, with the flips it could not make" (`:1148`).
- The guard (`packages/agentic-tools/src/qdrant/operations.ts:219` `queryGuarded`, `:315` `updatePayloadGuarded`) works like this:
  - A guarded read returns the uri's current token.
  - A guarded write is refused unless its token is current.
  - A write that is let through replaces the token whatever it changed, even a write of a value the chunk already has (`:326-330`).
- A version's chunk stores are not guarded and do not replace the token. Only the flips do.
- `decideCutover` has two outcomes:
  - A superseded ingest, which finds a higher complete active version, retires every chunk it wrote: `retire: written` (`:1021`), including those the fresh read already shows retired.
  - Otherwise the ingest retires every lower active chunk.

**Reproduced.**
- How:
  - The stateful plugin fake (`tests/unit/core/_helpers/knowledge-store-fake.ts`) gains `interleave`.
  - It runs named operations (here two real `ingestKnowledgeDocument` calls) one plugin call at a time, in a scripted order. `AsyncLocalStorage` attributes each call to its operation.
  - The cases are in `tests/unit/core/knowledge-lifecycle-interleavings.test.ts`, run alone.
- Every case seeds version 1 (2 chunks).
  - A claims version 2 (4 chunks, 3 in T4); B claims 3 (2 chunks).
  - The claim (`vector_query`, then `vector_store { ifAbsent }`), the stores, the guarded reads and the guarded flips are all separate turns.

| # | Interleaving | End state on `main` | After this change |
|---|---|---|---|
| T1 | B's (v3) cutover reads while A (v2) is still storing, and runs whole first | `[3]`, but A re-retires 2 chunks B already retired (writes that change nothing) | `[3]`, each chunk flipped once |
| T2a | A's cutover reads while B is still storing; A writes first; B is refused and reads again | `[3]` | `[3]` |
| T2b | The same; B writes first; A is refused, reads again, finds 3 complete and stands down | `[3]` | `[3]` |
| T3 | B's read saw chunks 0–2 of version 2 (5 flips planned). A stores chunk 3 and then reads with the same token. Each of B's five flips lands between A's read and A's write, so A is refused 5 times and gives up | **`[2,3]`, version 1 retired; A `INGEST_SUPERSEDED`, B success: CI's end state and answers** | `[3]`, A refused 5 times and still finishes |
| T4 | Both cutovers hold one token. A (superseded) retires its chunks while B is refused; A's re-reads plan re-retires of chunks already retired, and those writes refuse B until B gives up | **`[1,3]`**, A `INGEST_SUPERSEDED`, B success | `[3]` |

- Two more cases pin which refused attempts count (design D2). Both run against an operation that retires the chunk just before each write of the cutover lands:
  - (a) With 6 lower chunks to retire, every write of the cutover is refused. On `main` it gives up after 5 with version 1 active (`[1,2]`). After this change it reads 7 times and finishes `[2]`.
  - (b) As (a), but each such write also activates a chunk that was not active. Every read counts, so it gives up after 5, as on `main`: `[1,2]` both times.
- Exploration on `main`, a throwaway test file not committed: stateless model checking (depth-first over the choice of which ingest makes the next plugin call), with no-op logging.
  - Seed 1 chunk, A 2, B 2: 4,264 schedules, all ending `[3]`.
  - Seed 2, A 3, B 2 (capped at 200,000 schedules): **72 end `[1,3]`**, A superseded and B a success. Their trace is T4.
  - Random and alternation-biased sampling (20,000–30,000 schedules per shape) found none: these schedules are rare when each call is equally likely to go next.
  - Against this change, every schedule ended `[3]` in every sweep:
    - the same two depth-first sweeps (2,854 schedules; 67,025, complete);
    - 20,000 random and 20,000 alternation-biased schedules for each of the shapes (seed 2, A 3, B 2), (2, 4, 3), (2, 4, 2) and (3, 4, 3).
- Is T3's timing plausible in CI? A's read-then-write and B's write are all calls to one plugin process, which runs guarded calls of one key in order through its per-key lock. Two cutovers sending at nearly the same moment alternate in that lock, so one of B's writes lands in each of A's read→write windows. T3 is that alternation five times in a row: unlikely, but the two ingests' cutovers start within milliseconds of each other in this test.

**Conclusion.**
- An interleaving inside #274's one-process limit ends in exactly CI's state, with exactly CI's two answers.
- Its cause is in the cutover, not in the guard:
  - a refusal that reflects progress costs an attempt;
  - a write that changes nothing still replaces the token.
- It is not confirmed from the failed run's own logs: there were none. Decision D5 covers what that means for the issue.

## Goals / Non-Goals

**Goals:**
- Two overlapping cutovers of one uri end with one active version whenever the plugin's guard holds (one plugin process).
- Keep every rule of #274 and #282: the guard, the bound against rollbacks and new versions, payload-only flips, and deploy skew.
- The next time a KB integration job fails, the ingest Jobs' decisions are in a CI artifact.

**Non-Goals:**
- Changing the guard or its one-process limit (#274 D6). A plugin scaled beyond one replica, or the overlap of its rolling update, is still outside it.
- Changing what a rollback or the reconciler does when refused.
- Changing the claim (#255) or the `INGEST_SUPERSEDED` / `INGEST_VERSION_CONFLICT` answers.
- Raising the Job TTL, or keeping Job logs outside CI.
- Changing `tests/integration/tools/kb-concurrent-ingest.test.ts`: it already asserts the outcome.

## Decisions

### D1: A superseded ingest does not re-retire its own chunks that are already retired

`decideCutover`'s superseded branch retires `written` minus the chunks the fresh read shows retired. A chunk the read does not show at all (deleted, #278) is still handed to the payload-only update, which answers "missing", as before.

*Why.* Retiring a retired chunk changes nothing, but it replaces the token (`operations.ts:326-330`), so it refuses the winner's next write for no reason. T4's loss comes from exactly these writes. T1 shows they happen even when nothing goes wrong.

*Alternatives.*
- Make the plugin not replace the token when an update changes nothing. Rejected:
  - It changes a plugin tool's contract (#282's `vector-payload-update`).
  - It needs a read-compare inside the plugin.
  - A server-only fix serves all callers of this path.
- Apply the same filter to the other branches. Not needed: the "complete" branch already retires only active chunks (`:1037`), and the rollback branch only `ownStillActive` (`:1027`).

### D2: A refused attempt does not count when the read after it shows the uri moved toward one active version

`runCutover` keeps the set of active chunk ids from its last read. A read whose set is smaller and contains no id the last one did not have (`movedTowardOneVersion`) is a free read: it does not count toward `MAX_LIFECYCLE_ATTEMPTS`, and it is logged at info. Every other read counts, the first one included.

*Why.*
- Two overlapping cutovers refuse each other by design (#274 D3). Each of their flips is a retirement, so a refusal between them always comes with progress. Counting it let the loser give up with its flips unmade (T3).
- A read that shows only retirements (or deletes) can only come from a cutover, the reconciler, the retire step of a rollback, or a delete. None of these can make the cutover's decision wrong.
- A rollback's activation, a new version's chunk, or no change at all still counts. So the bound still stops a cutover that keeps losing to rollbacks or to a stream of new versions (test (b)).

*Why it ends.* Each free read sees strictly fewer active chunks than the read before it. Active chunks can be added only between counted reads. So between two counted reads there are at most as many free reads as chunks were active at the first: at most `5 × (1 + n)` reads in all, for `n` active chunks. `n` is bounded by the per-uri read cap (`URI_QUERY_LIMIT`, `:54`).

*Alternatives.*
- Raise `MAX_LIFECYCLE_ATTEMPTS`. Rejected:
  - The loss scales with the number of chunks the winner retires (T3 needs 5 flips; a 20-chunk version would need 20 interleavings), so any fixed number only makes it rarer.
  - It also lengthens the bound against rollbacks, which do need one.
- Count only refusals by a lifecycle write of another version. Rejected: the server cannot see who wrote. The plugin's refusal carries no writer, and adding one changes the plugin contract.
- Back off before reading again (sleep with jitter). Rejected: it makes the race rarer instead of impossible, and it slows every overlapping cutover.
- Have the two cutovers settle who retires what (for example, a superseded ingest leaving its chunks to the winner). Rejected: the winner's read may predate the loser's last stores (T3's chunk 3). The loser must retire its own, as #274 decided.

### D3: The ingest Job worker logs at INFO, every line on stdout, none after its result

The worker's logger (`src/jobs/knowledge-ingest-worker.ts:38`) is a `ConsoleLogger` at INFO with a line writer. The writer sends each line to stdout and drops lines once the result line is out. `ConsoleLogger` gains this optional `write` argument (`src/core/error-handling.ts`); without it, it calls the console as before.

*Why.*
- The cutover's decisions are info and warn lines: "A cutover write was refused", the new free-read line, "stood down", "lost every attempt". At ERROR none of them reached the pod log.
- The runner takes the last line of the Succeeded pod's log as the result (`src/core/knowledge-ingestion-job.ts:683-684`). `ConsoleLogger` sends warn and error lines to stderr, and the container runtime reads stdout and stderr separately. So a warn line written just before the result could be logged after it, and a correct ingest would fail as "Failed to parse knowledge ingestion job output".
- One stream, written in order, keeps the result last. Dropping lines after the result keeps a late callback from displacing it.
- The ingest logs no document text: a scan of its info and warn calls found only `contentSize`.

*Alternatives.*
- WARN level: misses the refused-write and free-read lines, which are the evidence this issue lacked.
- Make the runner search backwards for the last line that parses. Rejected: it changes `knowledge-ingestion-job.ts`, which another unit owns, and the result protocol. One stream is enough.
- A worker-local logger class. Rejected: it would copy `ConsoleLogger`'s formatting and error serialization.

### D4: CI captures the ingest Job pods' logs the way it captures the nlp-ms pod log

`capture_kb_ingest_job_logs` (`tests/integration/infrastructure/run-integration-tests.sh`) is called right after `capture_nlp_ms_pod_log`, inside `if [[ $EXIT_CODE -ne 0 ]]`. It follows that function's boundary:
- a private `mktemp` staging directory;
- a `set +e` subshell whose output goes to a file there;
- one fixed status line through descriptor 8, never log text, so the rerun step's transient-signature grep sees nothing new;
- the same credential screen over every file, for the four CI credential variables. A unit test pins the two awk programs equal, so they cannot drift.
- only screened files published, under `./tmp/kb-ingest-job-artifact/<staging name>/`;
- always returns 0.

It lists the pods (`kubectl get pods -n nlp-ms -l component=knowledge-ingestion`, with each pod's `jobName` label and phase) and reads all their logs with the pod prefix and timestamps (`kubectl logs ... --tail=-1 --prefix=true --timestamps=true`). Timestamps matter because the order of two ingests' decisions is the evidence. Every call is bounded by `--request-timeout=60s`.

`ci.yml` gets an upload step `upload_kb_ingest_job_logs` and a warning step, right after the pod-log pair. They have the same condition, non-fatal rule, pinned action, naming scheme (`kb-ingest-job-logs-<matrix>-attempt-<n>`), path list and 7-day retention.

*Why these selectors.*
- The manifest labels the Job `app=nlp-ms`, `component=knowledge-ingestion`, `requestId` (`knowledge-ingestion-job.ts:183-187`), and its pod `component`, `jobName` (`:194-198`).
- The namespace is `KNOWLEDGE_INGESTION_NAMESPACE` (`:165`), which the chart sets to the release namespace (`charts/templates/deployment.yaml:61`), `nlp-ms` in the test cluster.

*Why for every failed shard, not only KB ones.* Ingests also run in other shards (the KB fixture ensure), and a list of shard names would drift. A shard with no ingest gets a metadata record saying no pod was found.

*Limit.* A Job and its pod are deleted 300 s after the Job finishes (`ttlSecondsAfterFinished`, `:191`), so the capture misses ingests that finished earlier. The metadata says so. In run 47096293510 the gap from the ingests to the end of the batch was about 248 s, so they would have been kept.

*Alternatives.*
- A background collector that streams every Job's log during the run: it catches every ingest whatever its age, but it is a process to start, stop and test in the runner, far beyond what one failure needs.
- A longer Job TTL in the test cluster: it changes the deployed manifest's behavior for a CI need. It is left as an Open Question.
- Extending `capture_nlp_ms_pod_log` to also take the Job pods: it changes that function's tested contract (exactly three files, its fixed status lines). A second self-contained function keeps both contracts simple.

### D5: The PR says "Refs #283", not "Closes #283"

The reproduction matches CI's end state and answers exactly, and the change closes that interleaving. But the failed run kept no log of its ingests, so this run's cause is shown to be possible, not shown to be what happened. A cause outside the one-process limit (a second plugin process) cannot be excluded from what was kept.

*What the captured logs will show next time.*
- Each Job's version (its "Document ingestion completed" line, or the `INGEST_SUPERSEDED` result line) and its "A cutover write was refused … attempt N" lines.
- The new free-read lines.
- A final "lost every attempt" warning if a cutover still gives up.
- If two versions stay active with no refused write in either Job's log, the two cutovers did not share one guard: two plugin processes, outside this fix.

*Alternative.* "Closes #283": it reads the reproduction as proof. The brief asks for "Refs" when the cause is not settled, so the owner closes the issue.

## Risks / Trade-offs

- [A cutover that keeps winning free reads takes longer than 5 reads] → Each free read sees strictly fewer active chunks, so the extra reads are bounded by the active chunks (D2). Each read is one paged query. The two cases (a) and (b) pin both sides of the rule, and the mutant without the subset check fails (b).
- [A read that shows fewer active chunks because a rollback retired some, before it activates its target] → The read still counts as progress. The next read sees the activation and counts, and the decision is always made from the latest read, so nothing wrong is written. The rollback cases of `knowledge-lifecycle-interleavings.test.ts` still pass unchanged.
- [The worker's INFO lines make Job logs longer] → The server reads only the last line, and `--tail=200` (`knowledge-ingestion-job.ts:674`) still contains it. A failed pod's `--tail=50` now shows the last info lines before the error, which is more useful. The ingest logs no document text.
- [A library writes directly to stderr after the result] → Unchanged by this change (it could happen before). The worker's own lines are now all on stdout.
- [The new artifact holds a credential] → The same screen as the nlp-ms capture, pinned equal by a test. A file with a value is withheld, and a file whose check fails is withheld too. The rule "run the check once against a real captured artifact" applies to the first failing CI run that uploads one (tasks 6.4).
- [An artifact for every failing shard, even with no ingest] → It holds only a short metadata record. `if-no-files-found: ignore` covers a capture that published nothing.

## Migration Plan

No migration. There is no data, schema, plugin or chart change. The server and the worker ship in the same image, and no deploy order is needed beyond #274's plugin-first rule. Rolling back restores the old cutover (the race returns, nothing else changes) and removes the capture.

## Open Questions

1. Close #283 now on the reproduction, or after a period of CI runs without it (D5)? The default taken: "Refs #283", so the owner decides.
2. Should the test cluster keep finished ingest Jobs longer than 300 s (a chart value for `ttlSecondsAfterFinished`), so that the capture also covers ingests that finished well before a failure? The default taken: no manifest change.
3. The kb-deduplication env-var tests redeploy nlp-ms mid-batch, so the nlp-ms pod-log artifact loses everything before the redeploy (it did in this run). Should those tests run in their own batch, or should the capture also read the previous pod's log? Not changed here.
