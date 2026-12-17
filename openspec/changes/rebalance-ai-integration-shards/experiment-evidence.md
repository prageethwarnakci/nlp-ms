# Experiment evidence: rebalance-ai-integration-shards (GitHub #775)

Result: **the experiment of design D6 stopped after two runs, on two of its stop conditions, and the success bar was not met.** No run was retried. The change is not archived (task 8.1 stays open): the owner decides whether to merge, rework or close.

## 1. What ran

- Source commit `495d033344dde7de2ea79099fa2e5ce15d2ed984` (head of the branch `agent/dispatch-ci-rebalance-ai-shards`, pull request 777), pushed once. Mirror run `50075277552` (`prageethwarnakci/nlp-ms`): attempt 1 is the pull request's own run (run 1); attempt 2 is the whole-run re-run (run 2) started after attempt 1 had finished. A third run was not started (section 4).
- Baseline: mirror run `50039406485` attempts 1 to 3 (wall-clock 11.7, 11.5, 11.8 minutes, median 11.7) and, as a fourth same-day sample of the old layout, the last mirror run of `main` at `23b2ae77` (run `50063900372`, 12.0 minutes).
- Every number below is read from the jobs API and the job logs of the mirror (`gh api repos/prageethwarnakci/nlp-ms/actions/runs/<id>/attempts/<n>/jobs` and `.../actions/jobs/<id>/logs`) by `exp_collect.py`, `exp_overlap.py` and `exp_analyse.py` (kept with `dupcheck.py` in `tmp/ci-rebalance-775/` of the primary checkout; Python run with `-I` on the downloaded logs). Wall-clock is the first job start to the last job end; a job's total is its `started_at` to `completed_at`; its test phase is the vitest `RUN` line to the `Duration` line; per-file spans are the last result line of the file minus the `RUN` line (forks) or minus the last result line of the file before it (serial), as in `baseline-evidence.md` E2.

## 2. Results per run, next to the baseline

| | baseline a1 | baseline a2 | baseline a3 | main 23b2ae77 | **run 1** | **run 2** |
|---|---|---|---|---|---|---|
| wall-clock (min) | 11.7 | 11.5 | 11.8 | 12.0 | **11.9** | **12.1** |
| integration jobs green | 20 of 20 | 20 of 20 | 19 of 20 (`kb-gitknowledgesource-sync`) | 20 of 20 | 20 of 20 | 19 of 20 (`mcp-client-auth`) |
| slowest job (s) | edge 602 | edge 580 | edge 605 | edge 631 | **shard f 595** | **shard d 626** |
| edge job total / test phase (s) | 602 / 388 | 580 / 386 | 605 / 394 | 631 / 443 | **488 / 293** | **517 / 302** |
| slowest shard job (s) | b 590 | a 559 | a 591 | a 596 | f 595 | d 626 |
| mean shard job (s) | 531 | 503 | 536 | 540 | 535 | 565 |
| median fixed cost of an AI job (s) | 214 | 194 | 212 | 189 | 190 | 215 |
| images job (s) | 86 | 98 | 94 | 76 | 99 | 86 |
| longest wait for a runner (s) | 7 | 7 | 8 | 21 | 19 | 13 |
| jobs of other runs running at the start | 0 | not sampled | not sampled | not sampled | 0 | 0 |
| total tests (sum of the jobs' summary lines) | 533 | 533 | 525 | 560 | 560 | 545 (15 of `mcp-client-auth` never ran) |
| edge job tests | 65 | 65 | 65 | 65 | 65 | 65 |
| `Forbidden`, `429`, `API error`, `sampling error`, `DUPLICATE_` in the AI job logs | 0 | 0 | 0 | 0 | **0** | **0** |
| `attempt N of M` lines in the edge job (highest N) | 0 | 1 (2) | 2 (2) | 1 (2) | 1 (2 of 7) | 1 (2 of 7) |

Shard jobs of the new partition (total / test phase, s): run 1: a 484 / 302, b 535 / 345, c 532 / 348, d 541 / 316, e 522 / 332, f 595 / 373; run 2: a 595 / 357, b 566 / 344, c 535 / 332, d 626 / 381, e 532 / 337, f 538 / 346. Predicted (E4, 202 s fixed cost): a 523, b 515, c 525, d 526, e 501, f 524; edge 450 s total, 248 s test phase.

The failed job of run 2 is `integration-test (mcp-client-auth)` (job `154393403619`): its stub IC-MS pod could not pull `node:20-alpine`, `unexpected status from HEAD request to https://registry-1.docker.io/v2/library/node/manifests/20-alpine: 429 Too Many Requests`, so `[ERROR] Stub IC-MS failed to become ready` and the job ended after 254 s. That is Docker Hub's anonymous pull limit, not the AI provider's, in a job that touches none of the files of this change. It was not re-run (section 4).

## 3. The conditions of D6

| condition | outcome |
|---|---|
| all 20 integration jobs green and `mirror-ci` posted, in every run | run 1 yes; **run 2 no** (`mcp-client-auth`, Docker Hub 429, unrelated); `mirror-ci` is `fail` for the head because of run 2 |
| total test count equal to the last run on `main` | run 1: 560 = 560 of `main`'s last run; the edge job runs the same 65 tests in all six samples; D6 named 532, which predates the 27 tests that `main` gained in the `infrastructure` job (80 tests now, 53 then; baseline run 533) |
| median wall-clock at or below 10.9 minutes | **no**: 11.9 and 12.1; the median of three runs is at least 11.9 whatever run 3 gives, a saving of at most -0.2 minutes |
| no AI job above about 11 minutes | yes: the longest AI job is 626 s (10.4 minutes) |
| zero `Forbidden`, `429`, `API error`, `sampling error`, `DUPLICATE_` in the AI job logs | yes: zero in all 14 AI job logs (seven in each run). (The `429` of Docker Hub above is outside the AI jobs.) |
| **stop**: median saving below 0.5 minutes | **fired** (settled by two runs) |
| **stop**: a file's span more than 25% above its baseline median in two runs | **fired**: `intent-edge-cases-2` 284 and 278 s against 220 s (1.29 and 1.26); `domain-ambiguity-override-gate` 89 and 76 s against 60 s (1.48 and 1.27). Against the three baseline attempts (median 218 s and 55 s) the ratios are 1.30, 1.28 and 1.62, 1.38. `intent-resolution-5` was 1.30 in run 2 only |
| stop: any rate-limit signature | not in an AI job; Docker Hub's 429 in `mcp-client-auth` is the only one, and it is not the provider's |
| stop: a job red for a reason that cannot be traced | no: the red job is traced above (a baseline run showed the same kind of unrelated red job: `kb-gitknowledgesource-sync` in a3) |
| stop: a test of the split files that fails and passed in the baseline | no: every test of the six edge files passed in both runs |

## 4. What was not done, and why

- **Run 3 was not started.** The success bar is a median of three; with 11.9 and 12.1 in hand the median cannot be at or below 10.9 and the saving cannot reach 0.5 minutes, so a third sample would cost a mirror run and change nothing. D6 says to stop and report, not to re-run until it passes.
- **The red job of run 2 was not re-run.** It is unrelated, but the number that decides the experiment is the wall-clock of the slowest AI job, which did not depend on it (the job is 254 s long). The next push of this branch gets its own run; any numbers from it are in the pull request description, not in this file.
- Overlap of other runs was sampled for both runs (none of other runs' jobs was running when the 20 started).

## 5. Why the saving did not appear

All numbers from the table in section 2 and `exp/analysis.txt` of the scratch folder.

1. **The edge job got shorter, as intended, but not by the predicted amount.** Today's old layout takes 580 to 631 s (test phase 386 to 443 s); the new one 488 and 517 s (293 and 302 s): about 60 to 140 s shorter, depending on which old sample is paired. The prediction was 450 s and 248 s. Each file of the job ran longer than its 17-run median while six forks shared the runner: `intent-edge-cases-3` 293 and 302 s against 247, `intent-edge-cases-1` 274 and 294 s against 235, and the two files nobody touched, `intent-edge-cases-2` 284 and 278 s against 219 s (median of the four same-day old-layout samples: 186, 218, 233, 220) and `domain-ambiguity-override-gate` 89 and 76 s against 53 s. That is +27% and +55% on files whose code did not change, which is what a sixth fork on the runner (or its share of the provider's calls) costs. The design's "no measurable contention" came from runs with five forks and did not carry to six; the helper's cap of 7 was not the problem (the highest `attempt N of 7` is 2, one resubmission per run, as in the old layout's runs).
2. **The floor moved to the shards, and the shards did not get cheaper.** The shards hold the same work as before; a better partition lowers only the largest, not the mean (535 and 565 s in the new layout against 503 to 540 s in the old). The slowest of six jobs is the mean plus the noise: 595 s (shard f, 1.14 times its predicted 524) and 626 s (shard d, 1.19 times 526).
3. **The noise is larger than the gain of the partition.** The fixed cost of an AI job varied from 182 to 245 s within one run, and the per-file spans of these two runs were 6 and 10% above the 17-run medians (the sum of the 14 `intent-resolution-*` spans is 2,017 and 2,099 s against 1,901 s for the medians, 1,872, 1,863 and 1,898 s in the three baseline attempts and 2,029 s in `main`'s last run). Rebuilding the largest shard from each sample's own spans and its own median fixed cost, the new partition's largest shard is 47, 45 and 45 s below the old one's in the three baseline attempts, but only 6, 1 and 0 s below in `main`'s last run, run 1 and run 2. A gain of about 45 s on the largest shard is the size of one job's fixed-cost noise, so two runs cannot see it.
4. **Sum:** the edge job fell from the slowest job (15 of 17 earlier runs) to 488 and 517 s, and the slowest job is now a shard at about 600 s, the same height as the old edge job (580 to 631 s). The wall-clock is the images job (76 to 99 s) plus the slowest job, which is why it is 11.9 and 12.1 minutes and not 10.9.

What it would take, from these numbers: with the 20 jobs kept, the six shards hold about 535 s each on average and the slowest of six sits 60 to 90 s above that; to bring the wall-clock to 10.9 minutes (a slowest job of about 555 s) the AI work itself must shrink (fewer or faster ingests: each file pays an ingest of 69 to 90 s at its start, 14 files today) or the work be spread over more jobs than 20, which the owner ruled out for this change. Moving files between shards or cutting a file further does not change the mean.

## 6. Other results of the push

- SonarCloud failed the pull request: **19.7% duplication on new code** (required at most 3%). The new code is the 13 tests moved unchanged into `intent-edge-cases-3.test.ts`; a window check of this branch (`dupcheck.py`) finds none of the new unit-test lines duplicated and, with literals normalised, 87 of the 174 new lines of the moved file in repeated shapes. The task said to move the tests without editing them, so they were not changed to pass the gate: folding the repeats into tables would change the tests' bodies and titles, which is the owner's call.
- `Kody Code Review` was `skipping`; the labeler and `Publish the CI snapshot to the mirror` passed.
