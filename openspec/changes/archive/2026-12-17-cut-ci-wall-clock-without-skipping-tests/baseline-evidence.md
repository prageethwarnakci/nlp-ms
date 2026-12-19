# Baseline evidence for cut-ci-wall-clock-without-skipping-tests

Every figure here was read on 2026-12-17 from the CI mirror (`prageethwarnakci/nlp-ms`) with `gh run view <id> --json jobs`, `gh run list` and the job logs (`gh api repos/prageethwarnakci/nlp-ms/actions/jobs/<id>/logs`). It is a snapshot: the mirror holds no run from 2026-12-12 to 2026-12-15 and its logs expire, so the numbers are kept here. Times are UTC and minutes unless a unit is given.

## E1. How long a full run takes

- 113 completed runs in the mirror's list (2026-12-11 to 2026-12-17, 101 of them on 2026-12-16): 63 success, 6 failure, 43 cancelled (by a newer push to the same branch), 1 skipped.
- The 63 successful runs: median 23.5, p90 26.4, minimum 20.8, maximum 31.6. On 2026-11-28 the median over 19 runs was 20.92 (`risk-based-ci-job-selection/refresh-evidence.md` R2).
- Docs-only pull requests run the whole matrix: the two archive pull requests of 2026-12-17 (#740, #741) ran 22 jobs and took 24.3 and 21.3 minutes.

## E2. Three runs read job by job

| Run | Created | Wall-clock | Jobs | Runner-minutes | `build` | Integration jobs start | Longest job |
|---|---|---|---|---|---|---|---|
| 49977616707 | 2026-12-17 04:41 | 21.3 | 22 | 153 | +0.1 to +5.7 (5.6) | +5.7 | `intent-resolution-b` 15.5 |
| 49974209498 | 2026-12-17 04:15 | 24.3 | 22 | 155 | +0.1 to +7.6 (7.5) | +7.7 | `intent-resolution-b` 16.5 |
| 49927205574 | 2026-12-16 23:02 | 24.9 | 22 | 156 | 6.7 | +6.8 | `intent-resolution-a` 17.9 |

All 17 integration jobs start at the same moment, right after `build` ends; `Audit Integration Test Coverage` takes 0.4 and `Security Analysis` 0.6 to 0.7 minutes; the last job, the report to the source repository, takes 0.1.

## E3. The `build` job, step by step (seconds)

| Step | Run 49977616707 | Run 49974209498 | In `images`? |
|---|---|---|---|
| Set up job | 2 | 2 | yes |
| Checkout code | 3 | 4 | yes |
| Setup Node.js | 4 | 1 | yes |
| Install dependencies (`npm ci`) | 18 | 23 | yes |
| Install Devbox | 10 | 12 | no |
| Run linter | 10 | 13 | no |
| Build project | 7 | 9 | yes |
| Type-check tests | 10 | 15 | no |
| Run unit tests | 208 | 288 | no |
| Run agentic-tools plugin unit tests | 8 | 11 | no |
| Type-check agentic-tools plugin tests | 2 | 3 | no |
| Check if secrets are available | 0 | 0 | yes |
| Build Docker images | 46 | 56 | yes |
| Upload Docker images | 8 | 10 | yes |

The steps marked yes add up to 88 seconds (first run) and 105 seconds (second), plus about 10 seconds for the job to start: about 1.5 to 1.75 minutes, against 5.6 and 7.5. Starting the integration jobs after `images` instead of `build` therefore saves 4.1 minutes in the first run and 5.8 in the second.

## E4. An integration job, step by step

Run 49977616707, `integration-test (intent-resolution-b)`, 15.5 minutes in all: `Free disk space` 1.6 minutes, the job's setup before the test step 2.7 minutes in all, then the step `Run integration tests`, 12.7 minutes: `Creating cluster` at +0.2, `Loading nlp-ms image into Kind cluster` at +1.1, `Waiting for all operators to be ready` at +1.5, the first test file at +2.3, the last result at +12.7 (10.4 minutes of tests). `multi-replica-mcp-and-nonce` shows the same bring-up (tests from +2.3 to +7.2). `Free disk space` took 1.1, 1.6 and 2.3 minutes in the three jobs read. Fixed cost of an AI shard job (job time minus the sum of its files' wall times): median 5.1 minutes over 21 shard jobs.

## E5. Per-file wall time of the 14 `intent-resolution` files

Method: the files of a shard run one at a time, so a file's wall time is the gap between its last result line and the previous file's last result line (the first file starts at the runner's `Files:` line). Seven successful full runs (2026-12-17 03:46 to 04:45), three shard jobs each. Size is bytes on disk; "Today" is the shard the file runs in now.

| File | Bytes | Median s | Min s | Max s | Today |
|---|---|---|---|---|---|
| `intent-resolution-2` | 12901 | 261 | 234 | 272 | a |
| `intent-resolution-4` | 10100 | 168 | 155 | 177 | c |
| `intent-resolution-1` | 8930 | 164 | 157 | 176 | c |
| `intent-resolution-6` | 18891 | 162 | 156 | 181 | b |
| `intent-resolution-3` | 9347 | 145 | 137 | 154 | b |
| `intent-resolution-5` | 8177 | 137 | 118 | 146 | a |
| `intent-resolution-8` | 5631 | 134 | 129 | 147 | b |
| `intent-resolution-7` | 11948 | 119 | 111 | 124 | c |
| `intent-resolution-reasoning-summary` | 19093 | 101 | 92 | 109 | b |
| `intent-resolution-9` | 9731 | 100 | 91 | 108 | a |
| `intent-resolution-gating-warning-messages` | 16223 | 97 | 84 | 101 | a |
| `intent-resolution-location-gate-messages` | 11562 | 94 | 84 | 106 | c |
| `intent-resolution-10` | 7534 | 90 | 75 | 97 | b |
| `intent-resolution-location-type` | 10122 | 11 | 10 | 13 | c |

Today's shards (minutes of tests, the sum of the medians; the job totals were 14.4, 15.6 and 14.7 minutes):

| Shard | Files | Tests | Files in it |
|---|---|---|---|
| a | 4 | 9.9 | gating-warning-messages, 2, 9, 5 |
| b | 5 | 10.5 | reasoning-summary, 6, 3, 10, 8 |
| c | 5 | 9.3 | 7, location-gate-messages, location-type, 4, 1 |

## E6. The six-way partition

Chosen by a local search that minimises the longest shard, under rule D6 (`intent-resolution-location-type`, 10,122 bytes, shares a shard with a larger file). Job = tests plus the fixed 5.1 minutes (about one minute less after the disk cleanup overlaps the setup).

| Shard | Files | Tests | Job | Files in it |
|---|---|---|---|---|
| a | 3 | 5.5 | 10.6 | gating-warning-messages, 9, 8 |
| b | 3 | 5.5 | 10.5 | location-gate-messages, 3, 10 |
| c | 2 | 5.0 | 10.0 | 6, 5 |
| d | 2 | 4.7 | 9.8 | 7, 1 |
| e | 2 | 4.5 | 9.6 | 2, location-type |
| f | 2 | 4.5 | 9.5 | reasoning-summary, 4 |

The other long jobs, from the runs read: `intent-edge-cases` 10.8 to 11.2, `multi-replica-mcp-and-nonce` 9.5 to 10.1, `kb-deduplication-reingest` 9.1 to 10.2 minutes. After the change the long pole is `intent-edge-cases`; the expected critical path is about 1.6 (images) + 10 to 11 (longest job) + 0.1 = 11.5 to 13 minutes.

## E7. Limits

- All the runs are from 2026-12-16 and 2026-12-17; the AI provider's latency can differ on another day, so the spans are a snapshot (the minimum and maximum above show about 10 to 15% spread over seven runs).
- The partition is balanced on measured medians, not proven: the experiment (design D6) is the proof.
- The shard job totals after the change are predictions: fixed cost plus tests; the cleanup overlap saving is estimated at about one minute from the overlapping steps, not measured.

## E8. The account's concurrent-job limit

Read on 2026-12-17 with a script that is not committed (`tmp/ci-speedup/union-concurrency.py`), over the 122 runs of the workflow listed since 2026-12-11 (1,992 jobs with timestamps); the figures are kept here.

- The organisation `prageethwarnakci` is on the Team plan (`gh api /orgs/prageethwarnakci`, `plan.name`). Issue #578 quotes GitHub's limit for that plan as 60 concurrent jobs (Free 20, Pro 40, Team 60, Enterprise 500); the documentation page itself could not be fetched on 2026-12-17.
- The jobs of all runs together peaked at 64 running at once (2026-12-16 11:08 UTC, a day with 101 completed runs, E1) and at 60 on 2026-12-17, with today's 17-job runs. The wait for a runner (a job's `started_at` minus `created_at`), by the number of jobs running when it started (itself included): median 3 s up to 54 running, 4 s at 55 to 59, 33 s at 60 to 64 (56 jobs, longest 256 s).
- 46 of the 1,992 jobs waited more than 60 s. 36 of them started with 50 to 60 running (run 49800126145: 17 jobs, 164 to 256 s; run 49800225018: 12 jobs, 132 to 251 s; four more runs with 1 to 3 jobs). The other 10 are run 48708260927 of 2026-12-11: 376 to 807 s with only 5 to 8 of the workflow's jobs running. Issue #578 puts that down to the account's runner allowance of that day; this data cannot explain it (other repositories of the organisation are not in it).
- A run's own widest point today is 17 jobs (median and maximum over the 83 runs that reached the integration stage). After the change it is 21: the 20 integration jobs and `build`, which still runs for about 7 minutes. Three overlapping runs at their widest hold 51 jobs today and 63 after, against 60. On the other hand a run lasts about half as long, so fewer runs overlap, and the extra runner-minutes are 8 to 10%.
- Consequence for the experiment: each queue wait is recorded together with the number of jobs of other runs of the workflow running when the job started (design D6). That count is taken at the start of the job, not through its wait, and leaves out other workflows and repositories, so it is evidence and not proof of a cause; the owner's stop condition (a wait above 5 minutes) is unchanged.
