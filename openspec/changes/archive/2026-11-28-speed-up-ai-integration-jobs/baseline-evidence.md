# Baseline evidence

Supporting data for `proposal.md` and `design.md`. Nothing here is a product or CI change.

## 0. Provenance and limits

- **Source.** A read-only investigation on 2026-11-22: `gh run view --json jobs` and job logs for 8 successful `ci.yml` runs (2026-11-21/22; run ids 44850447611, 44854297888, 44887610758, 44960853758, 44966117257, 44983712974, 44988153915, 44992165921), and the 89 failed AI-job logs of 60 failed runs between 2026-08-06 and 2026-11-21. The raw data was kept outside the repository (`tmp/ci-sharding-investigation/` of the primary checkout: `NOTES.txt`, `per-file-table.txt`, `steps-summary.txt`, `edge-per-test.txt`, `lpt-out.txt`, `failure-patterns.txt`); this file is the committed digest.
- **Re-checked against the tree** for this change: every file:line in `proposal.md` and `design.md` was read in the worktree at `84d262dc`. `origin/main` has since moved (`38b889f1`, the merged sibling proposal; `cbf0d292`, a change to `src/` warning text); `git diff 84d262dc origin/main` is empty for `ci.yml`, the audit script, the runner script, `tests/integration/tools/` and `vitest.integration.config.ts`, so every citation to those files still holds. Three additional read-only `gh` calls on this repository (rerun durations of runs 44880457458, 40290337116, 40422487578; branch protection; rulesets) were made for this change.
- **Post-baseline drift (added 2026-11-23; no measurement was made for it).** After this change's proposal merged, PR #175 (`d6708c34`, on `main` at `41ddf373`) added `tests/integration/tools/intent-resolution-location-gate-messages.test.ts` (4 tests) and appended it to `BATCH_INTENT` (`run-integration-tests.sh:81`), so `BATCH_INTENT` lists 12 files and the `intent-resolution-*.test.ts` files on disk number 12. **That file has no baseline span: it did not exist when the runs of this file were measured, so no section below contains a duration, overhead or outcome for it, and none is invented here.** The design's estimate for it is derived in `design.md` D5 and labelled there as an estimate. Everything in sections 1 to 9 is the 11-file baseline unless a line says otherwise. The statement above that `git diff 84d262dc origin/main` was empty for the runner script and `tests/integration/tools/` holds for `cbf0d292`, not for `41ddf373`: `git diff --stat 84d262dc HEAD` over `ci.yml`, the audit script, the runner script, `tests/integration/tools` and `vitest.integration.config.ts` shows only `run-integration-tests.sh` (line 81) and the one new test file. The file counts in section 9 (13 files matched by `*intent*`, 33 integration test files) are 14 and 34 on `41ddf373` (`find tests/integration -name '*.test.ts'`), and 14 and 35 at the stage-2 tip (stage 1 added `kb-reingest-fixture-ensure.test.ts`, which matches no `*intent*` name; re-counted 2026-11-24).
- **After the baseline (added 2026-11-24).** Stage 1 merged as PR #180 (`dcb02dd4`). Section 10 holds what its CI runs measured, and the estimates of section 7 were recomputed with the measured cost of the presence check (task 1.2). Section 10 is a measurement of the changed code, not baseline; sections 1 to 9 stay the pre-change baseline. Stage 2 then merged as PR #183 (`7171ae04`); section 11 holds what its two CI runs measured (also not baseline). **Added 2026-11-28:** section 12 holds the local KB-drift runs of task 1.1 (also not baseline; local runs on the shared test cluster, not CI).
- **Limits.** Medians over 5 to 8 runs, all successful, all in a 24-hour window. Per-file spans come from log timestamps, not from the vitest reporter. "Runner-minutes" are modelled from job durations, not billing. Everything labelled *estimate* is arithmetic on these medians, not a measurement of changed code.

## 1. Job durations (median over 8 successful runs; pre-steps + the "Run integration tests" step)

| Job | Pre-steps (s) | Test step (s) | Total (min) |
|---|---:|---:|---:|
| `intent-edge-cases` | 160 | 1649 | 30.3 |
| `intent-resolution` | 187 | 1587 | 29.6 |
| `kb-deduplication-reingest` | 158 | 415 | 9.4 |
| `base-group-1` | 131 | 322 | 7.6 |
| `audit-trail-e2e` | 164 | 281 | 7.6 |
| `knowledge-rest-api` | 192 | 265 | 7.6 |
| `version` | 158 | 268 | 7.2 |
| `kb-gitknowledgesource-sync` | 154 | 218 | 6.2 |
| `spec` | 148 | 209 | 6.0 |
| `mcp-client-auth` | 172 | 178 | 5.8 |
| `base-group-2` | 161 | 180 | 5.6 |
| `infrastructure` | 134 | 180 | 5.2 |

PR #168's own figures over its 10 most recent runs are consistent: edge 30.6, intent-resolution 29.4, every other job at most 9.5 median and 10.7 maximum, full run about 35.5 minutes and 135.9 runner-minutes.

**Fixed cost per job** (not reducible by this change): pre-steps about 160-190 s, cluster bring-up and deploy inside the test step about 210 s, teardown about 15 s: about 410 s (6.8 minutes). The `build` job before every integration job is about 5 minutes, so wall-clock is about 5 + slowest job.

## 2. Per-file spans (median of 5 runs, seconds)

`span` is the wall time from the previous file's last test to this file's last test for the serial `intent-resolution` job, and from vitest start to the file's last test for the concurrent edge job. `ovh` is span minus the sum of its tests' reported durations.

| File | Tests | Span | Min-max | Overhead |
|---|---:|---:|---:|---:|
| `intent-edge-cases-1.test.ts` | 28 | 1480 | 1406-1513 | 54 |
| `intent-edge-cases-2.test.ts` | 20 | 1017 | 970-1054 | 51 |
| `domain-ambiguity-override-gate.test.ts` | 1 | 86 | 79-95 | 40 |
| `intent-resolution-2.test.ts` | 10 | 264 | 259-296 | 67 |
| `intent-resolution-6.test.ts` | 12 | 158 | 156-162 | 70 |
| `intent-resolution-4.test.ts` | 8 | 155 | 144-165 | 67 |
| `intent-resolution-1.test.ts` | 9 | 153 | 142-167 | 66 |
| `intent-resolution-3.test.ts` | 6 | 132 | 123-149 | 67 |
| `intent-resolution-5.test.ts` | 6 | 125 | 120-131 | 68 |
| `intent-resolution-8.test.ts` | 7 | 120 | 114-136 | 66 |
| `intent-resolution-7.test.ts` | 6 | 105 | 97-107 | 66 |
| `intent-resolution-9.test.ts` | 6 | 85 | 83-87 | 65 |
| `intent-resolution-10.test.ts` | 6 | 67 | 65-68 | 66 |
| `intent-resolution-location-type.test.ts` | 7 | 13 | 11-14 | -59 |

- Edge job: the three spans sum to 2583 s, while vitest's wall time was 1405-1513 s: the files overlap. The job's wall time is `intent-edge-cases-1`'s span (24.7 minutes).
- `intent-resolution`: the 11 spans sum to 1377 s (22.9 minutes). The 10 files that call the shared setup carry about 66 s of overhead each (9 documents ingested with 9 fixed 2 s sleeps, `intent-resolution-shared.ts:70,:82`, plus the delete at `:105`): about 660 s, 48% of the serial test time. `location-type` has none (it found the KB already ingested by a sibling).
- Test counts are the baseline the experiment must reproduce: `intent-resolution` 83 tests (matches the "83/83" noted at `ci.yml:142-146`), edge 28 + 20 + 1 = 49. Since #175 the suite has 87 `intent-resolution` tests: the 83 here plus the 4 of `intent-resolution-location-gate-messages.test.ts`, which is not in the table above because it has no baseline span (section 0).

## 3. Edge per-test cost (5 runs)

- `intent-edge-cases-1`: 28 tests, median per test 48.7 s, minimum 37.8 s, sum 1409 s. `intent-edge-cases-2`: 20 tests, median 48.3 s, minimum 39.4 s, sum 956 s.
- The pure-HTTP test `returns 405 for GET request to NLP endpoint` (`intent-edge-cases-2.test.ts:315-320`, no AI call, no KB read): 37.4, 39.4, 41.5, 38.3, 41.5 s. Other near-floor tests: `rejects missing intent field` 37.3-48.4 s, `returns 400 INVALID_REQUEST for malformed JSON body` 38.3-43.9 s.
- Reading: the hook costs about 37-41 s per test and the median test has about 11 s of other work. That 11 s is measured while the hook throttles the request rate (each edge file spends about 80% of its time in ingest, not calling the AI provider), so it may be larger or smaller once the hook is gone (design risk R4).
- **Measured later (task 1.2, PR #180, live cluster).** A real `PUT /api/v1/knowledge` of one fixture document took 3.6-7.0 s, and the 7 documents of the edge fixture 37.2 s in all, which matches the 37-41 s hook cost above.
- 48 tests x 7 PUTs + 1 gate test x 5 PUTs = 341 PUT calls per run from the hook alone; the unconditional per-file ingest adds 7 + 7 + 5 = 19 more, which stay.

## 4. Order in which vitest ran the serial `intent-resolution` files (runs 44887610758 and 44960853758, from the test-result lines)

`6, 2, 7, location-type, 9, 4, 1, 5, 3, 10, 8`: identical to descending file size (15796, 12752, 11457, 10073, 9731, 9062, 8538, 8177, 7724, 7534, 4359 bytes). The investigation's partition model placed `location-type` last in its shard; the logs show it ran fourth in the serial job (after the three files larger than it had ingested the KB). In the proposed shard C `{4, 1, 7, location-type}` the size order is `7, location-type, 4, 1`: `location-type` runs second, after `intent-resolution-7` has ingested the KB, so its 24 x 3 s wait (`intent-resolution-location-type.test.ts:80-87`) is not triggered. The size order is an observation of this vitest (`^3.2.4`, `package.json:125`), not a documented guarantee.

## 5. Partitions (investigation `lpt.py`, estimates)

Durations are the median spans of section 2 (each including its own 66 s KB setup); fixed cost 410 s per job.

| Shards | Partition (files) | Longest shard test | Job | Extra runner-min |
|---|---|---:|---:|---:|
| 1 (today) | all 11 | 22.9 min | 29.8 min | 0 |
| 2 | {2,1,5,7,10} / {6,4,3,8,9,loc} | 11.9 min | 18.7 min | 6.8 |
| **3** | **{2,5,9} / {6,3,8,10} / {4,1,7,loc}** | **8.0 min** | **14.8 min** | **13.7** |
| 4 | {2,7} / {6,8,9} / {4,5,10} / {1,3,loc} | 6.2 min | 13.0 min | 20.5 |

Shards of 7.9, 8.0 and 7.1 minutes for the 3-way split. This section partitions the 11 files measured; the 12th file (no baseline span, section 0) is assigned in `design.md` D5, not here.

## 6. Reruns (`--rerun-failed`) on real data

`run-integration-tests.sh` reruns whole failed files, serially (`maxForks=1`), with no `-t` (`:1473-1512`).

| Run | Job | Initial step | Rerun step |
|---|---|---:|---:|
| 40290337116 (2026-10-26, provider incident) | `intent-edge-cases` | 33.7 min | 49.9 min, failed |
| 40290337116 | `intent-resolution` | 46.1 min | 5.7 min, failed |
| 40422487578 (2026-10-26) | `intent-edge-cases` | 22.1 min | 8.9 min, cancelled |
| 40422487578 | `intent-resolution` | 15.0 min | 1.3 min, failed |
| 44880457458 (2026-11-21) | `intent-edge-cases` | 26.4 min | 0.0 min (step failed at once) |

Today a rerun of `intent-edge-cases-1` alone costs its whole span (about 25 minutes) and a rerun of both edge files about 42 minutes sequentially (the 49.9-minute rerun above is that case plus provider failures). After the hook is gone: about 7 and about 11-12 minutes (estimates, section 7).

## 7. Estimates (arithmetic on sections 1-6; assumptions listed)

Assumptions: (a) the hook costs 38 s per test (section 3) and nothing else changes in the test; (b) the check-then-ingest step adds about 0.05 s per test (**measured**, task 1.2, PR #180: 20 sequential `GET /api/v1/knowledge/documents` calls on a live cluster, 7-document KB min 0.047 s, median 0.048 s, p95 0.048 s, max 0.049 s; 11-document KB median 0.049 s, p95 0.051 s, max 0.054 s). The first version of this section assumed about 1 s per test, an estimate that was about 20 times too high; the rows below are recomputed with the measured figure and show the original in brackets; (c) per-test AI time is unchanged by removing the hook (unmeasured, risk R4); (d) fixed cost 410 s per job; (e) the 3-way partition's shard times of section 5.

| Quantity | Today | After (estimate) | Derivation |
|---|---:|---:|---|
| `intent-edge-cases-1` span | 24.7 min | about 7.0 min [7.4] | 1480 - 28 x 38 + 28 x 0.05 = 417 s [444 s with 1 s per test] |
| `intent-edge-cases-2` span | 17.0 min | about 4.3 min [4.6] | 1017 - 20 x 38 + 20 x 0.05 = 258 s [277 s] |
| `intent-edge-cases` job | 30.3 min | 13-16 min | 417 s (files overlap) + 410 s fixed = 13.8 min [14.2 min], range for assumption (c). **Measured after stage 1: 12.7 and 11.8 min (section 10), below the low end of the range** |
| `intent-resolution` jobs (3 shards, longest) | 29.6 min | about 14.8 min | section 5 |
| Slowest non-AI job | 9.4 min (median), 10.7 (max) | unchanged | section 1 and PR #168 |
| Wall-clock | about 35 min | about 20 min | 5 + max(14.8, 13.8, 10.7); floor from non-AI jobs about 16 min |
| Runner-minutes, AI jobs | 59.9 | about 57.2 [57.6] | edge 13.8 + 3 shards (3 x 6.8 fixed + 23.0 test) = 57.2 |
| Runner-minutes per run, net | 0 | about 0 to -5 | edge about -16.5 [-16], shards about +13.7 |
| KB PUT calls per run from the hook | 341 | 0 (49 GETs instead, about 2.5 s in all at the measured 0.05 s) | 48 x 7 + 5; 49 x 0.05 s [49 s at 1 s each] |

Every figure in this table is an estimate except the two it labels as measured: the 0.05 s of assumption (b) and the job durations quoted from section 10. Stage 2's two CI runs have since measured the shard jobs, the wall-clock and the AI-job runner-minutes (section 11); this table keeps the estimates unedited, so the two can be compared.

A serial edge job (aligning CI with the `BATCH_INTENT_EDGE` forks=1 definition) would be about 417 + 258 + 48 = 723 s + 410 s = 1133 s = 18.9 minutes [771 s, 19.7 minutes with 1 s per test, and 50 s for the gate file], about 5 minutes slower than the overlapping run (design D4). It is an estimate; no serial edge run was measured.

## 8. Failure evidence (89 failed AI-job logs, 2026-08-06 to 2026-11-21)

| Signature | Failed logs containing it | Months | Last seen |
|---|---:|---|---|
| `Forbidden` (Copilot transient 403) | 24 | 2026-09 | 2026-09-15 |
| `API error:` / `sampling error` | 3 each | 2026-10 (2 logs), 2026-11 (1 log) | 2026-11-21 |
| `Error during investigation` | 53 | 2026-09 (50), 2026-10 (2), 2026-11 (1) | 2026-11-21 |
| 5xx pattern | 38 | 2026-08 (2), 2026-09 (34), 2026-10 (2) | 2026-10-26 |
| `429` | 1 | 2026-09-05 (disk-pressure window) | 2026-09-05 |
| `DiskPressure` / `Evicted` | 13 | 2026-09 | 2026-09-06 |
| `DUPLICATE_URI` / `DUPLICATE_CONTENT` | 1 of 92 failed-job log files and 0 of 10 successful logs | 2026-09-14, an `intent-resolution` log from before the `--batch intent` fix of PR #135 | no edge-job log |

Reading: the `Forbidden` cluster is confined to 2026-09-06..09-15 in this data; provider-class errors (`API error:`, `sampling error`, 5xx, a failed rerun) recur on 2026-10-26 and 2026-11-21, so "no provider evidence since September" is not what the logs show. Provider limits are unknown; nothing in this data identifies a rate or concurrency limit. No ingest-race signature appears in any edge-job log, failed or successful (the single hit is the `intent-resolution` log above), which is the only direct evidence about the edge files running in parallel; absence in these logs is evidence, not proof.

## 9. Tree facts checked for this change (worktree at `84d262dc`)

- Edge job runs its three files in parallel: matrix `tests: intent-edge-cases domain-ambiguity-override-gate` (`ci.yml:255-256`) takes the bare-positional branch (`run-integration-tests.sh:1514-1529`), which passes no `--poolOptions.forks.maxForks`, so the config default `maxForks: 30` applies (`vitest.integration.config.ts:14`) and no `--test-timeout` is passed (config `testTimeout: 1200000`, `:8`). The local `BATCH_INTENT_EDGE` (`run-integration-tests.sh:91`) is `%1%300000`.
- History of the divergence: the bare-stem matrix entry dates from `c56897b1` (2026-07-02); the file split and the "must NOT run concurrently" headers from `7c674f92` (2026-07-13); the hook was added to `intent-resolution.test.ts` in `e53b7686` (2026-06-24, for a local parallel run with `knowledge-rest-api`), inherited by the edge file at the 2026-06-25 split (`95b7a2dd`), removed from `intent-resolution.test.ts` in `da314f90` (2026-06-28), and never removed from the edge files. The headers describe the local batch and were never true of CI.
- `GET /api/v1/knowledge/documents` (`rest-api.ts:1184-1280`, `manage-knowledge.ts:460-600`) lists documents by URI with `chunkCount`, `totalChunks`, `ingestedAt` and metadata, from a Qdrant scroll (`vector_list`, `packages/agentic-tools/src/tools/vector.ts:312-360`): no embedding call, no AI call. It does not filter retired chunks and does not expose a checksum or lifecycle state. `GET /api/v1/knowledge` search embeds the query and, by default, reranks with the AI provider when `limit` is within the rerank cap (`manage-knowledge.ts:297, :425`; the REST search passes no `rerank:false`).
- Search excludes retired chunks by default (`src/tools/knowledge-filter.ts:112-113`); every PUT of an existing URI writes a new version and retires the previous one (`src/core/knowledge-ingestion.ts:435-449, :505-507`).
- Embeddings always use OpenAI (`run-integration-tests.sh:416`); chat/tool-loop calls use `AI_PROVIDER` (Copilot in CI).
- Coverage audit: `scripts/audit-integration-test-coverage.sh:37-42` tokenizes each `tests:` value on spaces and runs `find tests/integration -name "*<token>*.test.ts"`; a simulation of that expansion over the current matrix gives `--batch` -> 0 files and `intent` -> 13 files (all `*intent*` files). `yq` is not installed locally (it is in the devbox used by CI). The same simulation over the proposed matrix (`--batch intent-a|b|c` tokens, no `intent` token) with the unchanged audit logic also finds no orphans, because every test file is also on a `BATCH_*` line of `run-integration-tests.sh`: the audit's CI side is redundant today and cannot detect a shard that drops a file. Re-run after review round 1: with file 10 deleted from a simulated `BATCH_INTENT_B` and `BATCH_INTENT` unchanged, the unchanged audit logic still reports no orphans. The alternative of scoping the audit to files claimed by the matrix alone (stems plus resolved `--batch` entries, no `BATCH_*` union) would catch that dropped file, but flags 3 of 33 files on the current tree even with a correct partition: `resource-check.test.ts`, `resource-check-bash.test.ts` and `vitest-invocation-race-guard.test.ts`, which CI runs through the `infrastructure` filter (vitest filters match paths) but the audit's stem expansion cannot claim (it matches file names).
- No intent-resolution file asserts a list count or reads another file's audit rows; each calls `setupIntentResolutionKb` in `beforeAll` (all of `intent-resolution-1..10`), and `intent-resolution-location-type.test.ts` reads or ingests its own required documents (`:53-96`). This is a reading, not proof of order independence. The 12th file also calls `setupIntentResolutionKb` in `beforeAll` (`intent-resolution-location-gate-messages.test.ts:73-75`), but it was not part of this grep (task 1.5 covers it).

## 10. Stage 1 measurements (PR #180; measured on the changed code, not baseline)

Added 2026-11-24. Stage 1 (the edge files' check-then-ingest, no `ci.yml` change) merged as PR #180 (`dcb02dd4`). Job start and completion timestamps were re-read from GitHub with `gh run view <id> --json jobs` on 2026-11-24 and agree with the durations below; the test-step, vitest and log-search figures are those recorded in PR #180's description (task 3.5).

| | Baseline (section 1, median of 8 runs) | First head `05c0065d`, run 45128604209 | Second head `bc58f345`, run 45133139099 |
|---|---:|---:|---:|
| `intent-edge-cases` job | 30.3 min | 12.7 min (12 m 40 s) | 11 m 47 s (11.8 min) |
| of which the test step | 1649 s (27.5 min) | 10.1 min | not recorded |
| vitest result | 49 tests | 49/49 passed, Duration 391.7 s | not recorded |
| `DUPLICATE_URI` / `DUPLICATE_CONTENT` lines in the job log | 0 of 10 successful logs (section 8) | 0 | not recorded |
| `kb-fixture-ensure` restore or presence-unknown messages | not applicable | none | not recorded |
| `intent-resolution` job (serial, 12 files; the baseline measured 11) | 29.6 min | 31.1 min | 32.5 min |
| Workflow wall-clock (run start to last update) | about 35.5 min (PR #168's 10 runs) | 36.8 min | 37.2 min |
| Jobs | | 15/15 success | 15/15 success (PR #180) |

Reading:

- **The edge job fell from a median of 30.3 minutes to 12.7 and 11.8 minutes**, 17.6 and 18.5 minutes less. These are two single runs, not a median.
- **The estimate of about 14 minutes for the edge job (14.2 in section 7) was pessimistic by about 2 minutes: the job took about 12.** Correcting the presence-check cost to the measured 0.05 s (section 7) lowers the estimate to 13.8 minutes, which explains about 0.4 minute of the gap; the remaining 1.1 to 2.0 minutes against 13.8 are not attributed here. Two observations narrow it without settling it. First, the test step (10.1 min) minus vitest's Duration (391.7 s) is about 3.6 minutes, in line with the about 210 s for cluster bring-up and deploy of section 1, so the fixed-cost assumption (d) was not what was off. Second, vitest's 391.7 s for all three concurrent files is about 6% below the 417 s the corrected estimate gives for `intent-edge-cases-1` alone, so the per-test AI time (assumption (c)) or the overlap was somewhat more favorable than assumed, by an amount this data cannot separate. Local one-at-a-time runs on `bc58f345` (PR #180, real provider) gave per-test medians of 12.0 s, 11.3 s and 14.1 s (`intent-edge-cases-2` 20/20 in 282.7 s, `intent-edge-cases-1` 28/28 in 404.3 s, the gate 1/1 in 43.6 s) against the baseline median of about 48 s, consistent with the assumed 11 s of non-hook work.
- **The workflow wall-clock did not fall: 36.8 and 37.2 minutes against about 35.5.** The longest job is `intent-resolution` (31.1 and 32.5 minutes), which stage 1 does not change; it is stage 2's target. Those two jobs run 12 files and the 29.6-minute baseline median ran 11, so they are not like-for-like.
- **Task 3.5's stop condition did not fire:** the edge job was well under 20 minutes and no baseline test changed outcome.
- **Not measured here:** the second head's vitest Duration and log searches, the three shard jobs (stage 2 has not run on CI; measured later, section 11), and the restore path through the hooks (it never fired naturally in any run; PR #180 shows it only with a throwaway probe).

## 11. Stage 2 measurements (runs 1 and 2: PR #183 CI runs 45279545089 and 45283289770; run 3: the `workflow_dispatch` run 45317260097, added at the end of this section; measured on the changed code, not baseline)

Added 2026-11-24. Stage 2 (the three shards, `ci.yml`, the audit, the docs) merged as PR #183 (`7171ae04`). Its two pull-request CI runs are the first CI measurement of the shards: run 1 `45279545089` (head `17b5aeab`, created 2026-11-23 22:25:32Z) and run 2 `45283289770` (head `9cbb4093`, created 22:49:21Z). The two heads differ only in `changelog.d/speed-up-ai-integration-jobs.misc.md` and `tests/integration/README.md` (`git diff --stat 17b5aeab 9cbb4093`), and `9cbb4093` has the same tree as the squash commit (`git rev-parse <commit>^{tree}` gives `de99c2e17b4f3902799a88fd37a89521baa65432` for both `9cbb4093` and `7171ae04`), so both runs executed the merged workflow and tests.

- **Sources.** Job, step and queue times are from `gh api repos/<owner>/<repo>/actions/runs/<id>/jobs` (`created_at`, `started_at`, `completed_at`, per step), re-read on 2026-11-24; the workflow wall-clock is the run's `created_at` to its last job's `completed_at`. The per-file spans, vitest summaries and the signature scan of run 1 come from its job logs, kept outside the repository (`tmp/speed-up-ai-integration-jobs-evidence/stage2/ci183/` of the primary checkout, gitignored): `job-<name>.log` for the 17 jobs, `jobs.json`, `jobs-api.tsv` and `run.json` for the run's metadata, `start-<job>.txt` and `tests-<job>.txt` (the vitest `RUN` timestamp and the per-test result lines of the four AI jobs), and `version-45128604209.log` and `version-45133139099.log` (the `version` jobs of stage 1's two runs). The spans, test counts and signature counts below were recomputed from those logs for this section. Run 2's four AI-job logs and its `version` log were read with `gh run view 45283289770 --log --job <id>` for the vitest summary lines and the signature scan only; **run 2's per-file spans were not derived, so every per-file span below is run 1's.** (Run 2's spans were derived afterwards: see "Run 3 and the three-run reading" at the end of this section.)
- **Queue time (definition).** Queue time is each job's own `started_at` minus its own `created_at` from the Actions jobs API (`gh api actions/runs/<id>/jobs`); a matrix job's `created_at` is when its `needs` (`build`) finished, so the wait for `build` (about 5 minutes) is dependency time, not queue time, and is not counted. Measured from the run's start instead, the matrix jobs start about 5 minutes (run 1: 313-314 s, run 2: 294-295 s) after the run was created. Run 1: the 14 matrix jobs were created 22:30:43Z and started 22:30:45-46Z (run created 22:25:32Z); run 2: created 22:54:13Z, started 22:54:15-16Z (run created 22:49:21Z).
- **Run 2 is not a repeat at another time of day.** It started 24 minutes after run 1 (22:49Z against 22:25Z), so the two runs say little about variation across the day; D10 asks for different times of day to sample provider variance. The reduced plan the owner approved on 2026-11-24 (D10) adds run 3, a `workflow_dispatch` run of `ci.yml` on `main` (45317260097, created 2026-11-24T03:07:20Z), for the different time of day; it was dispatched before PR #185, which records the owner's approval of the reduced plan, existed (task 6.1); its results are at the end of this section ("Run 3 and the three-run reading").

**Jobs** (total = `completed_at` minus `started_at`; test step = the `Run integration tests (<name>)` step; vitest Duration from the `Duration` line of each job's log):

| | Baseline median (section 1) | Run 1: total (min) | Run 1: test step (min) | Run 1: vitest Duration | Run 2: total (min) | Run 2: test step (min) | Run 2: vitest Duration |
|---|---:|---:|---:|---:|---:|---:|---:|
| `intent-resolution-a` | | 13.82 (829 s) | 11.30 (678 s) | 462.09 s | 12.95 (777 s) | 10.85 (651 s) | 469.75 s |
| `intent-resolution-b` | | 13.18 (791 s) | 10.57 (634 s) | 440.80 s | 13.08 (785 s) | 10.82 (649 s) | 469.43 s |
| `intent-resolution-c` | | 15.90 (954 s) | 12.15 (729 s) | 493.82 s | 13.75 (825 s) | 11.20 (672 s) | 481.98 s |
| `intent-resolution` (the unsharded job it replaces) | 29.6 (31.1 and 32.5 on stage 1's two runs, section 10) | | | | | | |
| `intent-edge-cases` | 30.3 (12.7 and 11.8 after stage 1, section 10) | 12.87 (772 s) | 9.37 (562 s) | 353.16 s | 12.10 (726 s) | 9.35 (561 s) | 369.75 s |
| Workflow wall-clock (`created_at` to last job end) | about 35.5 (36.8 and 37.2 on stage 1's two runs) | **21.13** (22:25:32 to 22:46:40) | | | **18.67** (22:49:21 to 23:08:01) | | |
| Critical path | `build`, then the slower AI job | `build` (5.12 min) then `intent-resolution-c` | | | `build` (4.78 min) then `intent-resolution-c` | | |
| Jobs | | 17; 16 success, 1 failure (`version`, non-blocking, below) | | | 17; 17 success | | |
| Queue time (each job's own `started_at` minus its own `created_at`; see "Queue time (definition)" above; the wait for `build` is not counted) | | 2-3 s for every job | | | 2-3 s for every job | | |
| Sum of the four AI jobs (runner-minutes, modelled from durations) | 59.9 (30.3 + 29.6) | 55.77 (3346 s) | | | 51.88 (3113 s) | | |
| Sum of all 17 jobs (runner-minutes, modelled) | | 131.10 (7866 s) | | | 126.77 (7606 s) | | |
| Slowest non-AI integration job | 9.4 (median), 10.7 (max) | 9.10 (`kb-deduplication-reingest`) | | | 10.18 (`kb-deduplication-reingest`) | | |

All 14 matrix jobs were created 1 s after `build` finished in both runs. In both runs the `Re-run failed test file on known AI-provider-transient failure` step was **skipped** in all four AI jobs. The sums are not billed minutes and are not like-for-like with PR #168's 135.9 (a different run set, 15 jobs); only the four-AI-job sum is compared with its baseline (59.9, section 1).

**Per-file spans, run 1 only, by the method of section 2.** For a serial shard, the span is the time from the previous file's last test-result line to this file's last test-result line, and for the first file from vitest's `RUN` line (`start-<job>.txt`); the edge files overlap, so each edge span is from `RUN` to the file's last result line. The baseline column is section 2's median span.

| Shard | File (run order) | Tests | Span (s) | Baseline span (s) | Against baseline |
|---|---|---:|---:|---:|---:|
| A | `intent-resolution-2` | 10 | 259.1 | 264 | -1.8% |
| A | `intent-resolution-9` | 6 | 82.6 | 85 | -2.8% |
| A | `intent-resolution-5` | 6 | 120.3 | 125 | -3.7% |
| B | `intent-resolution-6` | 12 | 144.9 | 158 | -8.3% |
| B | `intent-resolution-3` | 6 | 120.1 | 132 | -9.0% |
| B | `intent-resolution-10` | 6 | 63.4 | 67 | -5.4% |
| B | `intent-resolution-8` | 7 | 112.4 | 120 | -6.4% |
| C | `intent-resolution-7` | 6 | 102.4 | 105 | -2.4% |
| C | `intent-resolution-location-gate-messages` | 4 | 78.9 | none (did not exist; D5 estimated about 90) | not comparable |
| C | `intent-resolution-location-type` | 7 | 11.9 | 13 | -8.4% |
| C | `intent-resolution-4` | 8 | 146.1 | 155 | -5.7% |
| C | `intent-resolution-1` | 9 | 154.5 | 153 | +1.0% |
| edge | `domain-ambiguity-override-gate` | 1 | 42.3 | 86 | not comparable (files overlap; the baseline had the per-test re-ingest) |
| edge | `intent-edge-cases-2` | 20 | 208.0 | 1017 | not comparable |
| edge | `intent-edge-cases-1` | 28 | 353.1 | 1480 | not comparable |

- Every `intent-resolution` file with a baseline span is within -9.0% to +1.0% of its baseline median, all inside the 25% band of D10 criterion 1; the shards are slightly faster than the serial baseline, not slower.
- Vitest ran each shard's files in **descending file-size order**: A `2, 9, 5`, B `6, 3, 10, 8`, C `7, location-gate-messages, location-type, 4, 1`. File sizes on `7171ae04`: `-6` 15,796, `-2` 12,752, `-7` 11,457, `location-gate-messages` 11,285, `location-type` 10,073, `-9` 9,731, `-4` 9,062, `-1` 8,538, `-5` 8,177, `-3` 7,724, `-10` 7,534, `-8` 4,359 bytes (`wc -c`). That is the order section 4 observed for the serial job and D6 predicted for C, on vitest 3.2.6 (the runner's `RUN v3.2.6`; `package.json` declares `^3.2.4`).
- The edge files' spans (353.1 s and 208.0 s) are inside D10 criterion 1's limits (at most 10 and 6.5 minutes).

**Test inventory.** Vitest's summary lines in both runs: shard A `Test Files 3 passed (3)`, `Tests 22 passed (22)`; shard B 4 files, 31 tests; shard C 5 files, 34 tests; so 12 files and **87 tests** across the shards (the baseline's 83 plus the 4 of `intent-resolution-location-gate-messages`); `intent-edge-cases` 3 files and **49 tests**. Every summary line reads `passed (N)` with no `failed` and no `skipped` in any AI job, in both runs. The per-file test counts above agree with section 2's for every file that has a baseline. Test names were not compared with a baseline list (none is kept), and "no assertion edits" is a review item, not a log observation.

**Failure and rate-limit signatures.** All 17 run-1 logs were scanned, with each line's job/step/timestamp prefix stripped (a plain `grep 429` matches timestamps and commit hashes: 2 to 34 lines in every log), for `Forbidden`, `429` as a word, `API error:`, `sampling error`, `Error during investigation`, `DUPLICATE_URI`, `DUPLICATE_CONTENT`, `rate limit`/`rate-limit`/`Too Many Requests`, `DiskPressure`/`Evicted` and 5xx status text. **There are 0 real hits in any of the four AI jobs.** The raw hits elsewhere are not failures: 7 unit-test names in the `build` job (circuit-breaker rate-limit tests, a VercelProvider 429 test, a tool-loop-retry status-code test, knowledge-deduplication test names), 3 test names in `kb-deduplication-reingest`, 2 lines in `infrastructure` (a mocked-kubectl test printing `DiskPressure`), and 3 lines in `version` that are the rerun step's own `grep` script text. In run 2 the four AI jobs and `version` were scanned the same way: 0 hits (the other 12 jobs of run 2 were not scanned). The edge job logs of both runs contain no `kb-fixture-ensure` message. Pod logs are captured only when tests fail (the runner prints `Tests failed -- capturing nlp-ms pod logs` only then), so **provider-side retries inside passing jobs are not visible in these logs.**

**`integration-test (version)`: failed in run 1, unexplained.** It failed in run 1, passed in run 2, and passed in both of stage 1's runs (45128604209 and 45133139099, vitest 5/5 each; `version-45128604209.log`, `version-45133139099.log`): one failure in four runs, a sample of four and not a rate (that count was written before run 3, which failed too: see "Run 3 and the three-run reading" at the end of this section). The job is non-blocking by design (`continue-on-error: ${{ matrix.name == 'version' }}` at `ci.yml:211`), which is why run 1's workflow conclusion was success. The name-keyed expressions that PR #183 edited (job timeout, step timeout, both `SKIP_CNPG`) evaluate identically for `version` before and after (180 minutes, 90 minutes, `true`; read from the `ci.yml` diff). The one change that reaches every job is `max-parallel` 12 to 14, so 14 matrix jobs started together instead of 12; whether that matters for this job was not examined. **The cause is not established**, so this section neither ties the failure to the diff nor calls it unrelated, and it does not call it a flake. (The Cross-Agent Review of PR #183 records the failure as unrelated to the reviewed diff; what this section can support is only the statement about the job's settings.)

- **What failed.** One of its five tests, `version.test.ts` > `System Status via REST API` > `should return comprehensive system status with correct structure` (3108 ms), at line 272 (`expect(response).toMatchObject(expectedVersionResponse)`): received `overall` `degraded` (expected `healthy`), `capabilityScanning` `not-ready` (expected `ready`), `collectionAccessible` `false`, `vectorDBHealthy` `false` and `systemReady` `false` (each expected `true`); `Tests 1 failed | 4 passed (5)`, Duration 4.39 s.
- **What the pod log shows.** The job captured 74 pod-log lines (`mcp-server` container only). They show five `version` requests (`rest_..._1` to `_5`), all with `vectorDBConnected` `true`, `embeddingAvailable` `true`, `aiProviderConnected` `true`, `kubernetesConnected` `true` and `kyvernoReady` `true`, and `capabilitySystemReady` `false` in exactly one of them, request `_4` (started 22:36:57.872Z, completed 22:37:00.921Z; requests `_3`, `_4` and `_5` started within 20 ms of each other). The `agentic-tools` plugin's initial discovery failed at 22:36:21.947Z (`Some plugins failed initial discovery`, retry in the background) and succeeded in the background at 22:36:51.955Z, about 5.9 s before request `_4` started.
- **What the rerun step did.** The `Re-run failed test file on known AI-provider-transient failure` step ran (conclusion failure, 0 s), found none of `Error during investigation`, `API error:`, `sampling error` in `./tmp/integration-full.log`, printed its "not retrying" error and exited 1, so no rerun happened.

**Reading:**

- **The workflow wall-clock fell from 36.8 and 37.2 minutes (stage 1's runs) to 21.13 and 18.67 minutes.** The critical path in both runs is `build` then `intent-resolution-c`. The estimate was about 20.4 minutes (design D5: 5 + 15.4); run 1 was about 0.7 minute above it, run 2 about 1.7 minutes below. Two runs, 24 minutes apart, are not a distribution.
- **The three shard jobs took 13.18 to 15.90 minutes in run 1 and 12.95 to 13.75 in run 2, against 31.1 and 32.5 minutes for the unsharded job** (estimate: shard C about 15.4, A about 14.7 and B about 14.8 as test time plus the 6.8 minutes of fixed cost). The edge job took 12.87 and 12.10 minutes with the shards running beside it, against 12.7 and 11.8 after stage 1 alone (the edge code is the same in all four runs).
- **Measured shard test time against the D5 estimates (vitest Duration).** A 7.70 minutes (462.09 s; estimate 7.9), B 7.35 (440.80 s; estimate 8.0), C 8.23 (493.82 s; estimate about 8.6). All three are below their estimates, by 0.2, 0.65 and about 0.4 minute; C is the longest shard in run 1, as estimated.
- **The 12th file.** `intent-resolution-location-gate-messages` took 78.9 s (4 tests) against the D5 estimate of about 90 s (+1.5 minutes of C for the file), which the 2026-11-24 note of D5 had already flagged as possibly pessimistic; it is about 11 s, or 12%, below the estimate.
- **Shard C against the longer of A and B (R16), run 1.** A is the longer of the two. C's test step ran 51 s (0.85 minute) longer than A's (729 s against 678 s), and C's vitest Duration 31.7 s (0.53 minute) longer (493.82 s against 462.09 s); both are under R16's trigger of about 1 minute. C's whole job ran 125 s (2.08 minutes) longer than A's (954 s against 829 s), which is over the trigger if the job rather than the test time is compared. Of those 125 s, 72 s are pre-steps before the test step (the `Free disk space` step took 123 s on C and 70 s on A, +53 s), about 20 s is cluster bring-up and deploy inside the test step (236 s from the step's start to vitest's `RUN` on C, 216 s on A), 31.7 s is vitest Duration and 2 s is post-steps: only the 31.7 s is test work. In run 2 C's test step was 21 s longer than A's (672 s against 651 s). **Judgement recorded 2026-11-24: the partition is left as is.** Moving a file from C to A could shorten the longest shard by at most about half of the 0.85-minute test-step gap (arithmetic, not a measurement), so by well under a minute. R12 did not fire (below).
- **`location-type` did not wait.** It ran third in shard C, after `-7` and `location-gate-messages`, and its span was 11.9 s against D6's expectation of about 13 s and criterion 5's limit of 30 s; the roughly 69 s poll of D6 was not triggered.
- **Queue time (defined above: each job's own `started_at` minus its own `created_at`, not counting the wait for `build`) was 2-3 s for every job in both runs** (the 14 matrix jobs started together, one second after `build` ended), so no runner starvation appeared at 14 concurrent matrix jobs.
- **Runner-minutes.** The four AI jobs summed to 55.77 minutes in run 1 and 51.88 in run 2, against 59.9 at baseline (-4.1 and -8.0) and the section 7 estimate of about 57.2 (-1.4 and -5.3). Run 1's `build` took 5.12 minutes and run 2's 4.78.
- **Fixed cost per job** (job minus vitest Duration: pre-steps, cluster bring-up and deploy, teardown) in run 1 was 6.1 minutes for A, 5.8 for B, 7.7 for C and 7.0 for the edge job, against the 6.8 minutes assumed in section 1 (d); in run 2 5.1, 5.3, 5.7 and 5.9. The `Free disk space` step ranged from 51 to 123 s across the four AI jobs of the two runs; whether that spread is runner variance was not examined.

**What these logs cannot show:**

- **Provider-side retries and limits.** Pod logs are captured only on failure, so retries inside passing jobs (which would show as time, not as a failed test) are not visible, and nothing here identifies the provider's rate or concurrency limit. "0 signatures" means no failed test and no signature in the captured output, not "no retry".
- **Why `version` failed in run 1.** The logs do not show which condition made the capability status `not-ready` and `collectionAccessible` `false`, the state of the Qdrant and `agentic-tools` pods at that moment, or the pod logs of the passing runs of the same job to compare with.
- **Whether the run-1 spread between shards is repeatable.** C's job was 2.08 minutes longer than A's in run 1 and 0.67 minute longer than the longer of A and B in run 2; the run-1 pre-step difference (the `Free disk space` step) is not explained.
- **Run 2's per-file spans, test names against a baseline list, in-flight tests per second (the R2 measurement) and billed runner-minutes** were not derived or are not available; the figures are job durations. Run 2's per-file spans and a test-name comparison across the three runs were derived afterwards (end of this section); the baseline name list, the in-flight tests per second and billed runner-minutes remain unavailable.
- **Anything across times of day or load.** Both runs were within 43 minutes of each other on one evening (22:25Z to 23:08Z). Run 3 (03:07Z the next day, a `workflow_dispatch` on `main`) is a third sample at a different time of day (end of this section); three runs are not a distribution.

### Run 3 and the three-run reading (added 2026-11-24; D10 reduced plan)

Run 3 is the experiment's one `workflow_dispatch` run: run `45317260097` of `ci.yml` on `main` at `f8c49ee8`, created 2026-11-24T03:07:20Z (14:07 AEDT), run conclusion `success`, run attempt 1. Runs 1 and 2 are PR #183's `45279545089` and `45283289770` (above). Run 3's code is the same as run 2's except for documentation: `git diff --stat 9cbb4093 f8c49ee8` lists only the changelog fragment and four OpenSpec files. Run 3 was dispatched before PR #185, which records the owner's approval of the reduced plan, existed (`tasks.md` 6.1 states this deviation).

- **Sources.** The researcher's analysis of run 3 (`run3-analysis.md`) and the raw files beside it, kept outside the repository (`tmp/speed-up-ai-integration-jobs-evidence/run3/` of the primary checkout, gitignored): `jobs-api.json` and `run3-run.json` (jobs API and run metadata), `jobs-table.json`, `run1-spans.json`, `run2-spans.json` and `run3-spans.json`, `sigscan-run1.txt`, `sigscan-run2.txt` and `sigscan-run3.txt`, `logs/` (run 3's 17 job logs), `version-history.tsv` with `hist/`, and the scripts `jobs.py`, `spans.py`, `pct.py`, `bringup.py`, `names.py`, `sigscan.py`, `version-history.sh` and `version-history.py`. Method as above (queue time and spans as defined there). Every figure below is from the analysis; the headline figures (workflow wall-clock, each job's duration and queue time, the vitest summary lines, the per-file spans, the signature scan of the four AI job logs, the `version` assertion diff and the 40-run history counts) were re-read from the raw jobs API, log, span and TSV files when this was written, and agree with it.
- **Check of the method.** `spans.py` and `jobs.py` run on run 1's saved logs and jobs API reproduce every run-1 span, duration, sum and wall-clock of this section exactly. A few run-1 percentages differ in the last digit from a recomputation (rounding; see the notes under the spans table). Run 2's per-file spans were not derived above; they are derived here for the first time, from run 2's saved AI job logs, by the same method.

**Jobs, all 17, three runs** (wall = `completed_at` minus `started_at`; queue = each job's own `started_at` minus its own `created_at`, so the wait for `build` is not counted; minutes in brackets; the job name is the part inside `integration-test (...)` except for the first three):

| Job | Run 1 wall | Run 1 queue | Run 2 wall | Run 2 queue | Run 3 wall | Run 3 queue | Run 3 conclusion |
|---|---:|---:|---:|---:|---:|---:|---|
| `build` | 307 s (5.12) | 2 s | 287 s (4.78) | 3 s | 272 s (4.53) | 3 s | success |
| `Security Analysis` | 48 s (0.80) | 3 s | 54 s (0.90) | 3 s | 58 s (0.97) | 3 s | success |
| `Audit Integration Test Coverage` | 58 s (0.97) | 2 s | 23 s (0.38) | 2 s | 59 s (0.98) | 3 s | success |
| `knowledge-rest-api` | 430 s (7.17) | 3 s | 478 s (7.97) | 3 s | 440 s (7.33) | 3 s | success |
| `intent-edge-cases` | 772 s (12.87) | 3 s | 726 s (12.10) | 2 s | **815 s (13.58)** | 3 s | success |
| `kb-gitknowledgesource-sync` | 339 s (5.65) | 3 s | 323 s (5.38) | 2 s | 328 s (5.47) | 3 s | success |
| `base-group-1` | 522 s (8.70) | 3 s | 447 s (7.45) | 2 s | 501 s (8.35) | 3 s | success |
| `infrastructure` | 302 s (5.03) | 3 s | 311 s (5.18) | 2 s | 376 s (6.27) | 3 s | success |
| `version` | 377 s (6.28) | 3 s | 414 s (6.90) | 2 s | 461 s (7.68) | 3 s | **failure** |
| `intent-resolution-a` | 829 s (13.82) | 2 s | 777 s (12.95) | 2 s | 766 s (12.77) | 3 s | success |
| `kb-deduplication-reingest` | 546 s (9.10) | 2 s | 611 s (10.18) | 3 s | 569 s (9.48) | 3 s | success |
| `spec` | 388 s (6.47) | 3 s | 400 s (6.67) | 2 s | 345 s (5.75) | 4 s | success |
| `audit-trail-e2e` | 412 s (6.87) | 3 s | 444 s (7.40) | 3 s | 468 s (7.80) | 3 s | success |
| `intent-resolution-b` | 791 s (13.18) | 2 s | 785 s (13.08) | 3 s | 786 s (13.10) | 3 s | success |
| `base-group-2` | 350 s (5.83) | 2 s | 326 s (5.43) | 2 s | 355 s (5.92) | 3 s | success |
| `intent-resolution-c` | 954 s (15.90) | 3 s | 825 s (13.75) | 3 s | 795 s (13.25) | 3 s | success |
| `mcp-client-auth` | 441 s (7.35) | 3 s | 375 s (6.25) | 3 s | 348 s (5.80) | 3 s | success |

| Summary | Run 1 | Run 2 | Run 3 |
|---|---:|---:|---:|
| Workflow wall-clock (run `created_at` to last job `completed_at`) | 21.13 min (1268 s) | 18.67 min (1120 s) | **18.25 min (1095 s)**: 03:07:20Z to 03:25:35Z |
| Critical path | `build`, then `intent-resolution-c` | `build`, then `intent-resolution-c` | **`build` (272 s), then `intent-edge-cases`**, which ended last (03:25:35Z); shard C ended 03:25:15Z and B 03:25:06Z |
| Queue time, range over all 17 jobs | 2-3 s | 2-3 s | **3-4 s** (4 s: `spec` only) |
| Matrix jobs `created_at` against `build` `completed_at` | 1 s later | 1 s later | same second (both 03:11:57Z) |
| The four AI jobs summed (runner-minutes, modelled from durations) | 55.77 (3346 s) | 51.88 (3113 s) | **52.70 (3162 s)** |
| All 17 jobs summed (runner-minutes, modelled) | 131.10 (7866 s) | 126.77 (7606 s) | **129.03 (7742 s)** |
| Slowest non-AI integration job | 9.10 (`kb-deduplication-reingest`) | 10.18 (`kb-deduplication-reingest`) | 9.48 (`kb-deduplication-reingest`) |
| Jobs | 17: 16 success, 1 failure (`version`) | 17: 17 success | 17: 16 success, 1 failure (`version`) |
| `Re-run failed test file on known AI-provider-transient failure` step, four AI jobs | skipped in all four | skipped in all four | skipped in all four (it ran only in `version`: conclusion failure, 03:19:39Z to 03:19:39Z) |

The sums are modelled the way this section models them, from job durations; they are not billed minutes. Run 3's 129.03 is under the approximately 135 runner-minutes approved for it (D10, Cost). Fixed cost per AI job in run 3 (job wall minus vitest Duration): A 5.48 min, B 5.67, C 5.03, edge 7.63. From the test step's start to vitest `RUN`: A 188.2 s, B 190.8 s, C 172.9 s, edge 218.2 s. Pre-steps (job start to test-step start): A 139 s, B 147 s, C 127 s, edge 199 s. Run 3's test step and `Free disk space` step: A 625 s and 67 s, B 636 s and 71 s, C 666 s and 54 s, edge 613 s and 123 s.

**Critical path, run 3.** The longest job in run 3 was the edge job (13.58 min), not shard C (13.25 min), which was the longest in runs 1 and 2; the edge job ended last. Its vitest Duration (357.19 s) lies between its run-1 and run-2 values (353.16 s and 369.75 s), so its extra time is outside vitest: pre-steps of 199 s (`Free disk space` 123 s), 218.2 s from the test step's start to `RUN` (the longest of the four AI jobs in run 3), and about 38 s of cluster and image teardown after vitest (`logs/job-intent-edge-cases.log`, 03:24:54 to 03:25:32). In this run the shard jobs log `Cluster kept (iterative mode)` instead. Why the edge job's pre-steps and bring-up were longer in this run was not examined.

**Per-file spans, runs 1, 2 and 3** (method of section 2; run 1 is the table above, run 2 is derived here for the first time, run 3 is new; percentages are against the baseline median of section 2; "Pos" is the order in which the files finished, identical in all three runs):

| Shard | Pos | File | Tests | Baseline (s) | Run 1 (s) | Run 2 (s) | Run 3 (s) | Run 2 against baseline | Run 3 against baseline |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| A | 1 | `intent-resolution-2` | 10 | 264 | 259.1 | 269.5 | 251.7 | +2.1% | -4.7% |
| A | 2 | `intent-resolution-9` | 6 | 85 | 82.6 | 82.3 | 72.0 | -3.2% | -15.3% |
| A | 3 | `intent-resolution-5` | 6 | 125 | 120.3 | 117.9 | 113.7 | -5.7% | -9.0% |
| B | 1 | `intent-resolution-6` | 12 | 158 | 144.9 | 155.8 | 142.0 | -1.4% | -10.1% |
| B | 2 | `intent-resolution-3` | 6 | 132 | 120.1 | 130.1 | 124.5 | -1.4% | -5.7% |
| B | 3 | `intent-resolution-10` | 6 | 67 | 63.4 | 67.0 | 65.0 | +0.0% | -3.0% |
| B | 4 | `intent-resolution-8` | 7 | 120 | 112.4 | 116.5 | 114.0 | -2.9% | -5.0% |
| C | 1 | `intent-resolution-7` | 6 | 105 | 102.4 | 107.2 | 102.3 | +2.1% | -2.6% |
| C | 2 | `intent-resolution-location-gate-messages` | 4 | none (D5 estimate about 90) | 78.9 | 71.9 | 77.9 | not comparable | not comparable |
| C | 3 | `intent-resolution-location-type` | 7 | 13 | 11.9 | 13.6 | 11.5 | +4.6% | -11.5% |
| C | 4 | `intent-resolution-4` | 8 | 155 | 146.1 | 141.0 | 147.0 | -9.0% | -5.2% |
| C | 5 | `intent-resolution-1` | 9 | 153 | 154.5 | 148.2 | 154.5 | -3.1% | +1.0% |
| edge | 1 | `domain-ambiguity-override-gate` | 1 | 86 | 42.3 | 51.7 | 44.3 | not comparable (files overlap; the baseline had the per-test re-ingest) | not comparable |
| edge | 2 | `intent-edge-cases-2` | 20 | 1017 | 208.0 | 221.7 | 215.5 | not comparable (criterion limit 390 s) | not comparable |
| edge | 3 | `intent-edge-cases-1` | 28 | 1480 | 353.1 | 369.7 | 357.2 | not comparable (criterion limit 600 s) | not comparable |

- **Order.** Run 3 has the same order as runs 1 and 2 in every shard: A `2, 9, 5`; B `6, 3, 10, 8`; C `7, location-gate-messages, location-type, 4, 1`. `intent-resolution-location-type` ran third in shard C, after `intent-resolution-7` and `location-gate-messages`, and took 11.5 s (vitest `RUN v3.2.6`, `logs/job-intent-resolution-c.log`, 03:16:59.94Z). It took 11.9 s in run 1 and 13.6 s in run 2, third in shard C each time; the roughly 69 s poll of D6 was not triggered in any run.
- **Ranges.** Run 1: -9.0% to +1.0% (above). Run 2: -9.0% to +4.6%. Run 3: -15.3% to +1.0%. The largest deviation in any of the three runs is `intent-resolution-9` in run 3 (-15.3%, inside the 25% band). The edge files' spans (357.2 s and 215.5 s in run 3; 369.7 s and 221.7 s in run 2) are inside criterion 1's limits (600 s and 390 s).
- **Vitest Duration** (summary line of each log): run 3 A 437.43 s, B 445.57 s, C 493.24 s, edge 357.19 s; run 2 A 469.75 s, B 469.43 s, C 481.98 s, edge 369.75 s; run 1 A 462.09 s, B 440.80 s, C 493.82 s, edge 353.16 s.
- **R16 balance.** Run 3: B is the longer of A and B; C's vitest Duration is 47.7 s (0.79 min) longer than B's and C's test step is 30 s longer than B's (666 s against 636 s), both under R16's trigger of about 1 minute. Run 2 (newly derived): C's vitest Duration is 12.2 s longer than A's (481.98 s against 469.75 s). The trigger did not fire in any of the three runs, and the partition is unchanged.
- **Rounding note.** The run-1 percentage column of the table above differs from a recomputation by 0.1 point in four rows (for example `intent-resolution-2`: -1.8% above, -1.856% recomputed, which rounds to -1.9%). The spans themselves match exactly. The run-1 percentages above were left as they are.
- **Other observations, not explained.** Run 3's three concurrent `version` requests have REST ids `_3`, `_5` and `_6`, skipping `_4` (run 1's `_3`, `_4`, `_5` are contiguous); it may be a non-`version` REST call in between, which the captured pod lines do not show. Matrix jobs in run 3 were created in the same second that `build` completed, where in runs 1 and 2 they were created 1 s later; this is a timestamp-resolution difference with no effect.

**Test inventory** (vitest summary lines of each AI job log):

| Job | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| `intent-resolution-a` | 3 files, 22 passed | 3 files, 22 passed | 3 files, 22 passed (22) |
| `intent-resolution-b` | 4 files, 31 passed | 4 files, 31 passed | 4 files, 31 passed (31) |
| `intent-resolution-c` | 5 files, 34 passed | 5 files, 34 passed | 5 files, 34 passed (34) |
| Shards total | 87 passed | 87 passed | 87 passed, 0 failed, 0 skipped |
| `intent-edge-cases` | 3 files, 49 passed | 3 files, 49 passed | 3 files, 49 passed (49), 0 failed, 0 skipped |

- The per-file test counts in run 3 match runs 1 and 2 and section 2 of the baseline for every file.
- **Test names (new comparison).** In each AI job the set of result-line test names, with durations stripped, is identical across runs 1, 2 and 3: 22, 31, 34 and 49 distinct names, every one marked passed in every run. This compares the three experiment runs with each other, not with the pre-change baseline: no baseline name list is kept, so names against the baseline remain not answerable. "No assertion edits" is a review item, not a log observation.

**Failure and rate-limit signatures, run 3.** All 17 run-3 logs were scanned by the method above (job/step/timestamp prefix and ANSI codes stripped before matching) for `Forbidden`, `429` as a word, `rate limit`/`rate-limit`/`Too Many Requests`, `DUPLICATE_`, `Error during investigation`, `API error:`, `sampling error`, `DiskPressure`/`Evicted` and `kb-fixture-ensure`. **There are 0 hits in any of the four AI jobs** (`intent-resolution-a`, `-b`, `-c`, `intent-edge-cases`). The non-zero cells elsewhere are not failures: `build` (2 for `429`, 4 for rate limit, 2 for `DUPLICATE_`, 62 for `kb-fixture-ensure`: unit-test names such as the circuit-breaker rate-limit tests, the VercelProvider 429 test, the tool-loop-retry status-code list, the knowledge-deduplication tests and the 62 `kb-fixture-ensure.test.ts` unit-test names), `kb-deduplication-reingest` (3 `DUPLICATE_`: integration-test names), `infrastructure` (2 `DiskPressure`: a mocked-kubectl test, `resource-check-bash.test.ts`, printing `[ERROR] Node(s) reporting resource pressure: node-a: DiskPressure`, plus its test name) and `version` (3 each for `Error during investigation`, `API error:` and `sampling error`: lines of the rerun step's own `grep`/`echo` script text). The rerun step wrote no log lines in any job except `version` (27 lines: its script and its error). The same scan on run 1 gives exactly the same counts per job as run 3 (`sigscan-run1.txt`, 17 logs); on run 2 it covers the 5 saved logs (the four AI jobs and `version`) and gives 0 in all five (`sigscan-run2.txt`). No `kb-fixture-ensure` restore or presence-unknown message appears in the edge job log of any of the three runs.

**`integration-test (version)`: failed again in run 3; the cause is not established.**

**What failed in run 3** (`logs/job-version.log`): the same test as in run 1, `version.test.ts` > `Version Tool Integration` > `System Status via REST API` > `should return comprehensive system status with correct structure` (2928 ms; run 1: 3108 ms), at line 272 (`expect(response).toMatchObject(expectedVersionResponse)`). Vitest printed `Tests 1 failed | 4 passed (5)` with Duration 4.13 s (run 1: 4.39 s). The rerun step found no transient signature, printed `integration-test (version) failed without a known AI-provider-transient signature -- not retrying`, and exited 1.
**Assertion diff, run 3 against run 1** (`diff` of the two assertion outputs): the test, the line and five of the six differing fields are the same (`summary.overall` `degraded`; `summary.capabilityScanning` `not-ready`; `summary.capabilities` has `pattern-management` and lacks `capability-scanning`; `system.capabilities.collectionAccessible` `false`; `system.capabilities.systemReady` `false`; `storedCount` absent). **One field differs: `system.capabilities.vectorDBHealthy` was `false` in run 1 and `true` in run 3** (run 3's value matches the expected one).
**Pod-log timing** (74 pod lines captured after the failure in each run, all from the `mcp-server` container):

| Event | Run 1 (2026-11-23) | Run 3 (2026-11-24) |
|---|---|---|
| Helm `Release "nlp-ms" does not exist. Installing` (runner) | 22:36:17.68 | 03:18:52.13 |
| First timestamped pod line (`Starting plugin discovery`) | 22:36:20.891 | 03:18:55.137 |
| `Some plugins failed initial discovery` (agentic-tools, retry in background) | 22:36:21.947 | 03:18:56.177 |
| `HTTP server listening` | 22:36:22.114 | 03:18:56.336 |
| `Plugin discovered in background` (agentic-tools, 16 tools) | 22:36:51.955 | 03:19:26.184 |
| `deployment.apps/nlp-ms condition met` (runner) | 22:36:52.39 | 03:19:26.68 |
| First `version` request (`rest_..._1`) | 22:36:52.823 | 03:19:31.476 |
| Second request (`_2`) completed; runner logs `agentic-tools plugin registered` | 22:36:55.409 / 22:36:55.42 | 03:19:33.949 / 03:19:33.96 |
| vitest `RUN` (runner) | 22:36:56.75 | 03:19:35.07 |
| Three concurrent test requests start | 22:36:57.862 / .872 / .882 (`_3`, `_4`, `_5`) | 03:19:36.165 / .186 / .215 (`_3`, `_5`, `_6`) |
| The one request with `capabilitySystemReady:false` | `_4`, start 22:36:57.872, completed 22:37:00.921 | `_3`, start 03:19:36.165, completed 03:19:39.046 |
| First pod line to failing request start | 37.0 s | 41.0 s |
| Background plugin discovery to failing request start | 5.9 s | 10.0 s |

Requests `_1` and `_2` end within 15 ms of the runner's `agentic-tools plugin registered` line, which is consistent with the runner's readiness poll (`run-integration-tests.sh`, the loop that reads `pluginCount` from the version response); the log does not label them. In both runs all 5 diagnostics lines report `vectorDBConnected`, `embeddingAvailable`, `aiProviderConnected`, `kubernetesConnected` and `kyvernoReady` as `true`, and exactly one of the three concurrent requests reports `capabilitySystemReady:false` while the other two report `true`.
**History over the last 40 `ci.yml` runs** (2026-09-18 to 2026-11-24; `gh run list --workflow ci.yml --limit 40` and the jobs API per run; "sharded" = the run has an `integration-test (intent-resolution-a)` job, 17 jobs, from run `45279545089` onward; the counts are of the `integration-test (version)` job's conclusion):

| Counts | Runs | success | failure | cancelled |
|---|---:|---:|---:|---:|
| Before sharding (in the window) | 37 | 32 | 1 | 4 |
| Sharded workflow (runs 1, 2 and 3) | 3 | 1 | 2 | 0 |

The two failures in the sharded runs are run 1 (`45279545089`) and run 3 (`45317260097`); run 2 (`45283289770`) passed. The one earlier failure is run `40422487578` (2026-10-26, branch `ci-audit-fix-2026-10`, whose workflow run was `cancelled`): the same test name and `Tests 1 failed | 4 passed (5)`, but its diff shows `system.aiProvider.connected` and `keyConfigured` `false` and `overall` `degraded`, not the `collectionAccessible`/`capabilityScanning` pattern of runs 1 and 3. In every failing run the `Run integration tests (version)` step reports conclusion `success`, because that step is `continue-on-error: true` (`ci.yml:390`); the job is failed by the rerun step, and the job itself is `continue-on-error` for `version` (`ci.yml:211`).
**What was seen, and what it does not show.** The same test fails the same way, with one field different, in 2 of the 3 sharded runs; before sharding the window shows 1 failure in 37 runs, with a different signature. In both failing sharded runs one of three concurrent `version` requests got `capabilitySystemReady:false`, 6 to 10 s after the agentic-tools plugin's background discovery succeeded and about 40 s after the pod's first log line. Three sharded runs and 37 earlier runs are counts, not a rate, and this section does not tie the failure to the sharding or to any change.
**Code reading only, not a cause.** In `src/tools/version.ts` (the capability diagnosis, lines 408-502 as read for the analysis), a received `vectorDBHealthy: true` with `collectionAccessible: false` and no `storedCount` (run 3) fits only the branch where `capabilityService.initialize()` or `getCapabilitiesCount()` threw and was caught; the run-1 values (`vectorDBHealthy: false`) fit the health-check branch.

**Follow-on, 2026-11-26 (added after run 3; the paragraphs above stay as written at run 3).** `integration-test (version)` failed a third time, outside the three experiment runs: `ci.yml` run `45510168368` (event `pull_request`, branch `implement-capture-failing-request-server-log`, head `c8a6a402`, created 2026-11-24T23:27:47Z). The job's attempt 1 started 2026-11-24T23:32:22Z and completed 2026-11-24T23:39:14Z with conclusion `failure`; the workflow run concluded `success` because the job is non-blocking. All times are UTC, which makes the run 2026-11-25 in Melbourne; the run and its job log were re-read on 2026-11-26. The failing test is the same one as in runs 1 and 3 (`version.test.ts` > `Version Tool Integration` > `System Status via REST API` > `should return comprehensive system status with correct structure`, 2885 ms). In its assertion diff `summary.capabilityScanning` is `not-ready` (expected `ready`), `summary.overall` is `degraded` (expected `healthy`), `system.capabilities.collectionAccessible`, `systemReady` and `vectorDBHealthy` are `false`, and `storedCount` is absent; `vectorDBHealthy` is `false` as in run 1 (it was `true` in run 3). Later runs: `integration-test (version)` succeeded in each of the 8 most recent `ci.yml` runs as of 2026-11-26, created 2026-11-24T23:58:49Z to 2026-11-25T23:46:32Z (`45514400113`, `45514692250`, `45518712831`, `45518794639`, `45522563587`, `45535128398`, `45717699537`, `45723906143`; all pull-request runs, the last two both of PR #200), all later than the third failure; no `ci.yml` run exists after 2026-11-25T23:46:32Z as of that check. Count: `version` failed in 3 of the runs examined (run 1 `45279545089`, run 3 `45317260097`, and `45510168368`) and passed in run 2 (`45283289770`) and in those 8 runs; the `ci.yml` runs in between were not tallied, so no rate is quoted. "2 of the 3 sharded runs" above was correct for the three experiment runs and is no longer the whole picture. Instrumentation merged after #188: #194 (`3e7a8592`) uploads the whole nlp-ms pod log of a failed initial run as the artifact `nlp-ms-pod-log-<matrix name>-attempt-<run attempt>` (`retention-days: 7`), and #200 (`1ade06b7`, merged 2026-11-26) makes `BaseVectorService.healthCheck()` log a WARN `Vector DB health check failed` (`src/core/base-vector-service.ts:100`). The third failure ran on the branch of PR #194 and predates #200, so its pod log has no such line (a grep of the saved copy finds 0 lines with that text); its artifact `nlp-ms-pod-log-version-attempt-1` exists and expires 2026-12-01T23:39:11Z (a copy is kept outside the repository). Both runs of PR #200 passed `version`, so no failure has produced the new line yet. The cause is still not established; this follow-on records no cause and does not call the failure a flake. The decision on the scope of the stop condition is in `design.md` open question 8 (update 2026-11-26).

**What the run-3 logs cannot show:**

- **Why `version` failed in run 3 and in run 1.** The `error`/`rawError` text that both branches put into the response is not in the logs (the `toMatchObject` diff prints only the expected keys); only the `mcp-server` pod log is captured, not the Qdrant or `agentic-tools` pod logs at that moment; pod logs of the passing runs are captured only on failure; and whether `max-parallel` 14 or anything else about the sharded runs relates to it is not known. Evidence that would settle it: that response's `system.capabilities.error`/`rawError` field, the Qdrant pod log around the failing request, and the same capture from passing runs.
- **Provider-side retries and limits.** Unchanged from above: pod logs are captured only on failure and the reduced plan built no retry-count step, so retries inside passing jobs are not visible and nothing identifies the provider's rate or concurrency limit. "0 signatures" means no failed test and no signature in the captured output, not "no retry".
- **Not measured in any of the three runs:** the tests in flight per second (the R2 measurement), billed runner-minutes, and test names against a baseline list.
- **Why the edge job's pre-steps and bring-up were longer in run 3** (critical path, above), and why the `Free disk space` step ranged as it did, were not examined.
- **Time of day.** Run 3 started at 03:07Z, runs 1 and 2 at 22:25Z and 22:49Z the evening before; three runs are not a distribution, and no conclusion about time-of-day variation is drawn here.

## 12. Task 1.1: KB-drift runs (2026-11-28; local runs on the shared test cluster; measured on the changed code, not baseline)

Added 2026-11-28. Task 1.1 (design D4, risk R1; `tasks.md`) asked whether the outcomes of the edge tests depend on the domain set of the KB: `intent-edge-cases-1`, `intent-edge-cases-2` and the gate against (a) a 3-domain KB and (b) the 5-domain KB, twice each, with the real provider. It was run locally, not on CI, against the existing shared `nlp-ms-test` kind cluster, which was never recreated. Every figure in the tables is **measured**, except that `sum(totalChunks)` is arithmetic on measured listing values and is a readout, not an observed count of active chunks (see 12.2): it was read from the runs' vitest output, their vitest JSON reporter files and their KB listings (`GET /api/v1/knowledge/documents`), and was re-derived from those raw files, independently of the study's extractor, when this section was written; every figure used here agrees with the extractor's `RESULTS.md`. A line is labelled *reading* when it is arithmetic or a code reading, and *not verified* when it was not checked. Nothing here is a CI measurement and nothing here is baseline.

- **Sources (not in the repository).** The raw evidence is local scratch and git-ignored, so a reader of this repository cannot open it; the tables below are the durable record. The study worktree held it in `tmp/kb-drift/` (worktree `nlp-ms-kb-drift`); it was copied to `tmp/evidence/kb-drift/` of the worktree that wrote this section, with the read-only recon report `tmp/evidence/recon-1-1.md`. Files: `RESULTS.md` (generated by `extract-outcomes.py`), `DECISION-RULE.md`, `DONE`, `script.log`, `run-study.sh`, `extract-outcomes.py`, `config-a.patch`, and one directory per run (`01-A1-edge1` to `11-B2-gate`, `06-delete-4-uris` for the delete step, `aborted-launch-1` for the launch that aborted before any test) holding `vitest.raw.log` (with colour codes; `vitest.log` is the stripped copy), `result.json`, `meta.txt`, the KB listings before and after (`kb-pre`, `kb-post`), `pod.log`, `gap-pod.log` and the pod fingerprints.
- **Method.** On 2026-11-28 from 09:45:41 to 10:23:30 AEDT (2026-11-27T22:45:41Z to 23:23:30Z). The KB started absent: `GET /api/v1/knowledge/documents` returned `LIST_DOCUMENTS_ERROR` ("Collection 'knowledge-base' does not exist"), and Qdrant listed no `knowledge-base` collection. (Reading, from the recon: the Qdrant deployment has no volume and its container was recreated on 2026-11-25, which is consistent with the empty KB.) Vitest was called directly, one file per run (`vitest run --config=vitest.integration.config.ts --reporter=verbose <file>`, the arguments of the runner's `--file` branch, `tests/integration/infrastructure/run-integration-tests.sh:1770-1785`, plus a JSON reporter), with `kubeconfig-test.yaml` and the owner's `.env` loaded into the vitest process (values not printed; the AI calls are made by the deployed app, which uses the key it received at deploy time, per the recon), and not through the runner, because the runner deletes and recreates `nlp-ms-test` unless `--skip-cluster` is given (`:996-998`). Config (a), the 3-domain KB: the location registry plus `surgical-slice`, `load-balancer` and `ran-energy`, 7 documents, made with a local, uncommitted one-line patch of `tests/integration/tools/helpers/kb-fixture-ensure.ts:125` (`EDGE_FIXTURE_DOMAINS = [...EDGE_OWN_DOMAINS]`, `config-a.patch`), applied before A1 and A2 and reversed before B1 and B2 (each run's `meta.txt` records the patch state before and after: A for the (a) runs, B for the (b) runs). Config (b): the unmodified default `EDGE_FIXTURES`, 11 documents (the registry plus 5 domains). Order: A1 (edge-1, edge-2), B1 (edge-1, edge-2, gate), four exact-URI `DELETE /api/v1/knowledge?uri=` calls (`https://x/mobile-connectivity/resolution-config.md`, `https://x/mobile-connectivity/spec-identity-catalogue.md`, `https://x/fixed-connectivity/resolution-config.md`, `https://x/fixed-connectivity/spec-identity-catalogue.md`; four HTTP 200; the KB then held exactly the 7-document set), A2 (edge-1, edge-2), B2 (edge-1, edge-2, gate): 10 file-runs, no retries anywhere, the first invalid run to stop everything. A run was valid only if the KB's document set before and after was the one expected for its configuration, the nlp-ms and Qdrant pod fingerprints (restart count and image id) were unchanged, and the log held no `[kb-fixture-ensure] restored` or `presence unknown` message. All 10 were valid, and all 20 fingerprints (before and after each run) are identical: nlp-ms pod `nlp-ms-5b48df8c47-xpbj9` with 3 restarts, Qdrant pod `qdrant-5cf975f6c4-75x66` with 1. The gate always writes its own 2 domains in its `beforeAll` (`GATE_FIXTURES`), so it cannot run on a 3-domain KB: its (a) row equals its (b) row by construction, and it is reported once, from its two runs on the 11-document KB (B1 and B2).
- **Pre-registered decision rule.** `DECISION-RULE.md` was written on 2026-11-28 at 09:08:57 AEDT (2026-11-27T22:08:57Z), before the first run (09:45:41 AEDT). Its sha256 is `efa64dd5b284d79d21661cec8e5675126e29c7ede7b06a2e9a95f061ffe976ac` (re-checked with `shasum -a 256` on 2026-11-28), and the study script logged that hash and the file's modification time (2026-11-28 09:08:58 AEDT) at the start of each of its two launches (`script.log:3` at 22:45:38Z, and the same line in `aborted-launch-1/script.log` at 22:44:50Z). The modification time of the copy under `tmp/evidence/` is the time of the copy (10:25 on 2026-11-28, shared by every file there), so the original time survives only in those log lines. Both the file and the log lines are the study's own records, not an independent timestamp. The rule, as written:

  > Per test and config, the cell is the pair of outcomes of the 2 repeats: {pass,pass}, {fail,fail} or mixed (a skipped test counts as its own outcome). A test "matters" iff both cells are consistent (not mixed) and the two cells differ (for example (a) pass,pass and (b) fail,fail). A test with a mixed cell is "inconclusive" and is reported as such, never counted either way. Overall: "domain set matters" if at least one test matters; "no difference observed in 2 repeats" if every test has the same consistent outcome in all four runs; otherwise "inconclusive". The D4 outcome stays the 5-domain declaration unless the result is "no difference observed" with no inconclusive test. Gate row: reported once (A=B by construction). Record chunksScanned at the first ingest of each configuration (the 40-chunk search limit is the mechanism worth watching: 7 documents vs 11 documents).

  Operational definitions added by the tester before any run, which do not change the rule: a test's outcome in a run is the status of its result line in vitest's verbose output (pass, fail, skip), and no result line in a valid run is "missing"; a test is identified by file name plus its full title path; only the edge-1 and edge-2 tests enter the overall verdict; the gate's single test is reported separately; the extractor applies the rule mechanically and no result was edited by hand.

**12.1 The 10 runs** (duration = the study script's wall-clock seconds for the file-run, from `meta.txt` and `script.log`; run 06 is the delete step; `chunksScanned` counts every stored chunk including retired versions, and "sum totalChunks" adds each document's `totalChunks`, which the listing derives as the largest `totalChunks` value seen on any stored chunk of that URI, retired versions included; it is a readout from the listing that approximates the active chunk count and is not an observed count of active chunks, because the listing code never reads whether a chunk is active or retired (reading, `src/tools/manage-knowledge.ts:563-590`; see 12.2)):

| Run | Config | Repeat | File | Duration (s) | Vitest result | KB before -> after (documents) | `chunksScanned` before -> after | `sum(totalChunks)` after (readout) |
|---|---|---:|---|---:|---|---|---|---:|
| 01-A1-edge1 | (a) | 1 | `intent-edge-cases-1` | 347 | Tests 28 passed (28) | absent -> 7 | none -> 25 | 25 |
| 02-A1-edge2 | (a) | 1 | `intent-edge-cases-2` | 187 | Tests 20 passed (20) | 7 -> 7 | 25 -> 50 | 25 |
| 03-B1-edge1 | (b) | 1 | `intent-edge-cases-1` | 365 | Tests 28 passed (28) | 7 -> 11 | 50 -> 88 | 38 |
| 04-B1-edge2 | (b) | 1 | `intent-edge-cases-2` | 216 | Tests 20 passed (20) | 11 -> 11 | 88 -> 126 | 38 |
| 05-B1-gate | (b) | 1 | `domain-ambiguity-override-gate` | 40 | Tests 1 passed (1) | 11 -> 11 | 126 -> 145 | 38 |
| 06-delete-4-uris | | | 4 exact-URI deletes | | 4 x HTTP 200 | 11 -> 7 | 145 -> 106 | 25 |
| 07-A2-edge1 | (a) | 2 | `intent-edge-cases-1` | 337 | Tests 28 passed (28) | 7 -> 7 | 106 -> 131 | 25 |
| 08-A2-edge2 | (a) | 2 | `intent-edge-cases-2` | 176 | Tests 20 passed (20) | 7 -> 7 | 131 -> 156 | 25 |
| 09-B2-edge1 | (b) | 2 | `intent-edge-cases-1` | 342 | Tests 28 passed (28) | 7 -> 11 | 156 -> 194 | 38 |
| 10-B2-edge2 | (b) | 2 | `intent-edge-cases-2` | 196 | Tests 20 passed (20) | 11 -> 11 | 194 -> 232 | 38 |
| 11-B2-gate | (b) | 2 | `domain-ambiguity-override-gate` | 46 | Tests 1 passed (1) | 11 -> 11 | 232 -> 251 | 38 |

Every run exited 0 with `Test Files 1 passed (1)`, and no run had a failed or skipped test (the JSON reporter files report 0 failed and 0 pending in each). Vitest's own `Duration` for the same runs, in seconds: edge-1 341.65 (A1), 363.92 (B1), 335.09 (A2), 337.64 (B2); edge-2 181.97, 211.43, 172.38, 191.02; gate 37.31 (B1) and 42.26 (B2). The run order was not randomised: the configurations alternate by repeat (A1, B1, A2, B2) over 38 minutes.

**12.2 KB size** (the 40-chunk search limit is the four searches at `src/tools/intent-resolution.ts:3251-3258`, `limit: 40` each, with the comment above them at `:3233-3250`; the listing `limit` is 10000, `src/interfaces/rest-api.ts:1198`):

| Point | Documents | `chunksScanned` | `sum(totalChunks)` (listing readout, approximates the active chunk count) | Listing `limit` | Search `limit` |
|---|---:|---:|---:|---:|---:|
| (a) after the first ingest of the 7 documents (run 01) | 7 | 25 | 25 | 10000 | 40 |
| (b) after the first ingest of the 11 documents (run 03) | 11 | 88 | 38 | 10000 | 40 |
| after the delete step (7 documents) | 7 | 106 | 25 | 10000 | 40 |
| (a) after A2 (run 08) | 7 | 156 | 25 | 10000 | 40 |
| (b) after B2, the end of the study (run 11) | 11 | 251 | 38 | 10000 | 40 |

The first ingest of (a) is clean on the listing's evidence (`chunksScanned` equals the sum, 25); the first ingest of (b) happened on top of the 7 documents already stored, so only the sum is comparable between the two. **What the sum is, and is not.** The listing counts every chunk it scrolls by URI for `chunkCount` and derives `totalChunks` as the largest `chunk.payload.totalChunks` value seen for the URI; it never reads whether a chunk is active or retired (`src/tools/manage-knowledge.ts:563-590`). So `sum(totalChunks)` (25 under (a), 38 under (b)) is a readout from the listing, each document's stored per-version total, summed. It approximates the active chunk count, and equals it only if every document's active version is complete and as large as that stored total; that was not checked. `chunksScanned` is a different quantity, every scrolled chunk including retired versions, and is unchanged here. `chunksScanned` growing with every run while the sum does not is what stored versions accumulating would produce (reading: every PUT of an existing URI stores a new version and retires the previous one, section 9; the listing does not show which chunks are retired). The per-document `totalChunks` at the end of the study, as the listing reports them (`kb-final.raw.json`; the 7 documents of (a) are the first seven rows):

| Document | `totalChunks` |
|---|---:|
| `https://x/nlp-kb/location-registry.md` | 6 |
| `https://x/surgical-slice/resolution-config.md` | 7 |
| `https://x/surgical-slice/spec-identity-catalogue.md` | 2 |
| `https://x/load-balancer/resolution-config.md` | 5 |
| `https://x/load-balancer/spec-identity-catalogue.md` | 1 |
| `https://x/ran-energy/resolution-config.md` | 3 |
| `https://x/ran-energy/spec-identity-catalogue.md` | 1 |
| `https://x/mobile-connectivity/resolution-config.md` | 6 |
| `https://x/mobile-connectivity/spec-identity-catalogue.md` | 1 |
| `https://x/fixed-connectivity/resolution-config.md` | 5 |
| `https://x/fixed-connectivity/spec-identity-catalogue.md` | 1 |
| `sum(totalChunks)` (readout; the 7 of (a): 25; all 11 of (b): 38) | 38 |

**12.3 Verdict by the pre-registered rule** (edge-1 and edge-2 tests only): 48 tests classified (28 + 20, the expected number); MATTERS 0; same consistent outcome in all four runs 48; inconclusive 0. **Overall: "no difference observed in 2 repeats".** The rule's D4 clause releases the extra 5-domain declaration for dropping ("MAY be dropped"); it does not require it, and the recommendation recorded in design D4 is to keep it.

**12.4 The six starting assertions** (current lines; the lines in the text of task 1.1 and in design D4 have moved):

| Location (current lines) | Test | (a) rep 1 | (a) rep 2 | (b) rep 1 | (b) rep 2 |
|---|---|---|---|---|---|
| `intent-edge-cases-1.test.ts:342-353` (was `:369-377`) | returns ambiguous:false and no candidates when single domain matches | pass | pass | pass | pass |
| `intent-edge-cases-1.test.ts:215-231` (was `:243-258`) | requests refinement for a misspelled two-domain intent instead of picking one | pass | pass | pass | pass |
| `intent-edge-cases-1.test.ts`, assertion `:73` (was `:103`) | returns refinement when intent field is missing | pass | pass | pass | pass |
| `intent-edge-cases-1.test.ts`, assertion `:86` (was `:116`) | returns refinement for gibberish/nonsense intent | pass | pass | pass | pass |
| `intent-edge-cases-1.test.ts`, assertion `:495` (was `:522`) | returns refinement for empty or whitespace-only intent | pass | pass | pass | pass |
| `intent-edge-cases-2.test.ts:247-269` | strips fields with no slot in the downstream schema, even when the NL explicitly asks for them | pass | pass | pass | pass |

**12.5 Gate row** (reported once; its (a) row equals its (b) row by construction):

| Test | B1 (run 05) | B2 (run 11) | Consistent |
|---|---|---|---|
| `domain-ambiguity-override-gate.test.ts`: Domain-Ambiguity Override Gate Integration (PRD #68) > one path ambiguous, the other resolves confidently > "create mobile broadband in Sydney" - override-gated divergence dispatches successfully (the title has a dash character, written here as a hyphen) | pass | pass | yes |

**12.6 Per-test outcomes** (the table task 1.1 asked for; test titles from the vitest JSON reporter, in file order; every edge test has the title path `IntentResolution Integration > Edge Cases > <title>`; A = 3-domain KB, B = 5-domain KB; the column order is A1, A2, B1, B2, and every cell is `pass`):

`intent-edge-cases-1.test.ts` (28 tests)

| # | Test | A1 | A2 | B1 | B2 |
|---:|---|---|---|---|---|
| 1 | returns refinement when intent field is missing | pass | pass | pass | pass |
| 2 | returns refinement for gibberish/nonsense intent | pass | pass | pass | pass |
| 3 | returns refinement when all three domains mentioned at once | pass | pass | pass | pass |
| 4 | returns refinement when only targets specified, no service or location | pass | pass | pass | pass |
| 5 | handles self-contradicting priority gracefully | pass | pass | pass | pass |
| 6 | handles typo-heavy intent | pass | pass | pass | pass |
| 7 | resolves a typo-heavy service type and location, gated as LOCATION_NOT_GROUNDED and not dispatch-ready | pass | pass | pass | pass |
| 8 | does not resolve an intent that names no recognisable service type | pass | pass | pass | pass |
| 9 | requests refinement for a misspelled two-domain intent instead of picking one | pass | pass | pass | pass |
| 10 | handles extremely brief shorthand | pass | pass | pass | pass |
| 11 | resolves surgical across multiple phrasings | pass | pass | pass | pass |
| 12 | resolves all LB shorthand variations | pass | pass | pass | pass |
| 13 | resolves RAN energy across multiple phrasings | pass | pass | pass | pass |
| 14 | handles extreme verbose intent with all domains | pass | pass | pass | pass |
| 15 | detects draft keyword in NLP | pass | pass | pass | pass |
| 16 | handles ALL CAPS intent | pass | pass | pass | pass |
| 17 | returns ambiguous:false and no candidates when single domain matches | pass | pass | pass | pass |
| 18 | surfaces meaningful guidance text when ambiguous | pass | pass | pass | pass |
| 19 | candidates contain domainKey, serviceType, and confidence | pass | pass | pass | pass |
| 20 | ambiguous create/delete verb intent returns a well-formed, non-dispatchable response | pass | pass | pass | pass |
| 21 | ambiguous candidate confidence is >= threshold | pass | pass | pass | pass |
| 22 | extracts location with "on" preposition | pass | pass | pass | pass |
| 23 | extracts location with "near" preposition | pass | pass | pass | pass |
| 24 | extracts location with "at" preposition | pass | pass | pass | pass |
| 25 | returns refinement for empty or whitespace-only intent | pass | pass | pass | pass |
| 26 | returns refinement for intent with only punctuation | pass | pass | pass | pass |
| 27 | handles non-ASCII / emoji gracefully | pass | pass | pass | pass |
| 28 | handles very long intent gracefully | pass | pass | pass | pass |

`intent-edge-cases-2.test.ts` (20 tests)

| # | Test | A1 | A2 | B1 | B2 |
|---:|---|---|---|---|---|
| 1 | rejects missing intent field | pass | pass | pass | pass |
| 2 | rejects entirely unrelated intent (confidence floor) | pass | pass | pass | pass |
| 3 | resolves with flow-through location when location is missing | pass | pass | pass | pass |
| 4 | applies default targets when availability/SLA not specified | pass | pass | pass | pass |
| 5 | classifies read operation as in-scope, dispatchable without confirmation | pass | pass | pass | pass |
| 6 | classifies destructive operation as in-scope; blocked only by missing target id | pass | pass | pass | pass |
| 7 | handles extra fields in request body gracefully | pass | pass | pass | pass |
| 8 | strips fields with no slot in the downstream schema, even when the NL explicitly asks for them | pass | pass | pass | pass |
| 9 | returns 400 INVALID_REQUEST for malformed JSON body | pass | pass | pass | pass |
| 10 | returns 405 for GET request to NLP endpoint | pass | pass | pass | pass |
| 11 | rejects nonexistent service type | pass | pass | pass | pass |
| 12 | handles regex special characters in intent without crashing | pass | pass | pass | pass |
| 13 | rejects only-location intent with no service type | pass | pass | pass | pass |
| 14 | rejects numeric-only intent | pass | pass | pass | pass |
| 15 | handles conflicting priority constraints gracefully | pass | pass | pass | pass |
| 16 | handles HTML/script tags in intent without injection | pass | pass | pass | pass |
| 17 | handles duplicate locations gracefully | pass | pass | pass | pass |
| 18 | handles out-of-range availability targets | pass | pass | pass | pass |
| 19 | handles negative constraint values gracefully | pass | pass | pass | pass |
| 20 | bare noun-phrase without a verb never reaches dispatch-ready (PRD #51) | pass | pass | pass | pass |

**Reading:**

- **The domain set made no difference to any outcome in these runs.** All 48 edge tests and the gate's one test passed in every run in which they ran (28 + 20 tests in four runs each, and 1 test in two). The runs compared pass or fail, not response content (the JSON reporter files hold no response bodies), and several edge tests accept more than one outcome (design D2), so "no difference in outcome" is weaker than "no difference in behavior".
- **The (b) KB cost a little more time per edge file (crude, not controlled for noise).** In each of the four pairs the (b) run took longer than the (a) run of the same repeat: edge-1 365 against 347 s (repeat 1) and 342 against 337 s (repeat 2); edge-2 216 against 187 s and 196 against 176 s; that is 5 to 29 s per edge file. The same configuration varied between its two repeats by 10 to 23 s (A edge-1 347 and 337, A edge-2 187 and 176, B edge-1 365 and 342, B edge-2 216 and 196), so with 2 repeats the difference cannot be separated from run-to-run noise. One reading is that the unconditional start-of-file ingest writes 11 documents under (b) and 7 under (a); the time was not attributed to a cause.
- **The 40-chunk search limit, which the rule named as the mechanism worth watching.** The four searches that build the domain contexts ask for 40 chunks each (`src/tools/intent-resolution.ts:3251-3258`). `sum(totalChunks)` was 25 under (a) and 38 under (b) (12.2), a readout from the listing that approximates the active chunk count. Against the limit of 40, 38 is only a **capacity-risk indicator**: the margin is small (2). It is **not evidence that none of the four searches was truncated**, because the sum is not a lifecycle-aware count (the listing does not expose lifecycle state, `src/tools/manage-knowledge.ts:563-590`). Establishing that would need a lifecycle-aware probe, a search or a lifecycle-filtered vector inspection of the 11 fixture URIs, which was not run: no run searched the KB directly to see what a search returned. A larger fixture set could cross 40 and change the answer. Code reading, not a measurement: the model's own tool-loop KB search asks for 5 chunks (`:362`) and so truncates in any KB with more than 5 matching chunks; no pass or fail outcome changed in the runs.
- **Provider and error signals.** The nlp-ms pod log of every run (`pod.log`) holds 0 ERROR lines, and 0 lines for `API error`, `rate limit`, `Forbidden` or a retry (the counters in each run's `meta.txt`); no pod log holds a whole-word `429` or a `Too Many Requests` line. The extractor's "429" column (12 in run 01, 2 in run 07, 3 in run 09, 0 elsewhere) **is a false positive**: `grep -c 429` matches the substring `429` inside request ids such as `rest_1795819642929_37`, which is not an HTTP status. The pod logs hold the same count of the WARN `AI resolution failed, will revalidate with regex` in every run of a file (11 in each edge-1 run, 6 in each edge-2 run, 0 in the gate runs); reading: `src/tools/intent-resolution.ts:2183` logs it when the AI's parsed result is not resolved, and the provider-failure path is a separate ERROR log (`:2169`), so identical counts across runs are consistent with the tests' own inputs and not with provider failures. The pod log of a passing run shows retries only if the provider logs them; as in section 11, "0 signatures" does not mean "no retry".
- **The deployed app.** The cluster's app image is `nlp-ms-test:test` (image id `sha256:1b3fc47220a67f7f71a6ff2d52da9110d11ce9965359cf11007d2bc4787a4992`), loaded on the node at 2026-11-24T00:29:51Z (the image config blob's write time, read-only `ls` in the recon), with no labels, so **its commit cannot be proven**. By dates it predates the merges of #186 (`e8b97a5c`, 2026-11-24), #187 (`64845734`) and #200 (`1ade06b7`, 2026-11-26) unless it was built from their branches (a reading, not a measurement). One observation narrows that for #186: the gate's assertion (`domain-ambiguity-override-gate.test.ts:117-127`) matches the exact `DOMAIN_AMBIGUITY_DIVERGENCE` warning message including the sentence " Dispatch is withheld. Confirm the service, ..." that `src/tools/intent-resolution.ts:1606` appends since #186, and the gate passed in both of its runs, so the deployed image returned that sentence. That does not identify the commit, and it says nothing about #187 or #200. The provider reported by `GET /api/v1/version` was `copilot` and `gpt-6-luna` (`connected: true`), which matched the owner's `.env` by a yes/no comparison made inside a subshell that printed nothing else.
- **Process facts.** The first launch aborted before any test: its patch-state check found state B where A was expected (`aborted-launch-1/script.log`); a second launch ran. `GET /api/v1/version`, which makes a live AI call, was called 3 times by the study (the start of each launch and the end of the second), in addition to the 2 calls of the earlier read-only recon. Between the runs the app's pod log (`gap-pod.log`) shows only the study's own requests (the version call, listing calls and the four deletes). The final KB is the 11-document set; the study's `DONE` file records `patch_reversed=yes tree_clean=yes` (not re-checked when this section was written). Two comments still say the analysis is pending and were not edited (this change's record touches the change directory only): `tests/integration/tools/helpers/kb-fixture-ensure.ts:123` and `tests/unit/ci/kb-fixture-ensure.test.ts:453-455`.

**Caveats and what these runs cannot show:**

- **Only 2 repeats per cell.** The rule's cells are pairs; two passes cannot show that a flaky test would never differ.
- **One provider and model** (`copilot`, `gpt-6-luna`), one 38-minute window (09:45 to 10:23 AEDT).
- **One deployed image, older than `main`, whose commit cannot be proven** (above).
- **The cluster looked idle and the KB started absent** (the app's pod log shows no request between 2026-11-25 and the recon of 2026-11-27). An absent KB is what a fresh CI cluster starts with; a long-lived cluster, with other documents or more retired versions, was not tested.
- **Every test passed in every run.** The experiment can show "no difference observed" and cannot show that no difference exists. It compared pass or fail, not response content.
- **One file at a time.** CI runs the three edge files concurrently (`baseline-evidence.md` section 9); these runs did not, so the overlap of their start-of-file ingests (R7) and the gate's setup timing were not tested. The analysis says nothing about an ingest-race effect, which is what the D4 serial fallback is conditioned on together with a domain-set effect.
- **`sum(totalChunks)` under (b), 38, is just under the 40-chunk search limit.** It is a listing readout that approximates the active chunk count, so this is a capacity-risk indicator with a margin of 2, not evidence that no search was truncated (that would need a lifecycle-aware probe, which was not run); a larger fixture set could change the answer (design R1).
- **The gate's (a) row equals its (b) row by construction**, and its single test passed twice.
- **The "429" column of the extractor is a false positive** (above); the real API-error, rate, forbidden and retry counters were 0.
- **The scripts and per-run logs are local scratch**, git-ignored and not in the repository; the tables above are what the repository holds.
