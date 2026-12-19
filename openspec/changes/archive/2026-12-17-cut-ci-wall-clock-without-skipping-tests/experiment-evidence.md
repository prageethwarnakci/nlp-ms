# Experiment evidence for cut-ci-wall-clock-without-skipping-tests

This file holds the three measurements the change's tasks 8.2, 9.2 and 10.6 to 10.7 say go here: the three-run experiment of design D6 (pull request #756, issue #746), the ten mirror runs after that pull request merged (task 9.2), and the three-run experiment of design D8 (pull request #768, issue #766). It was written on 2026-12-17 by the archive unit of GitHub issue #771.

**How every figure here was obtained.** Each one was read on 2026-12-17, the run figures from the CI mirror (`prageethwarnakci/nlp-ms`) and the dates of pull requests and issues from GitHub itself (see the next paragraph for the second kind): the jobs API (`gh api repos/prageethwarnakci/nlp-ms/actions/runs/<id>/jobs --paginate`, and `.../runs/<id>/attempts/<n>/jobs` for the attempts of one run) and the job logs (`gh api repos/prageethwarnakci/nlp-ms/actions/jobs/<id>/logs`; `gh run view --log` truncates). The small scripts that parsed them were not committed (they stayed under `tmp/ci-evidence/` of the archive worktree); every number below says whether it was **re-derived** from the mirror by that script or **copied** from the pull request description and not checked again. The exception is **GitHub metadata**: the creation, merge and close times of pull requests #756 and #768 and issues #746, #766 and #770, the `mirror-ci` commit statuses, and the heads and commits of the pull requests were read with `gh pr view`, `gh issue view` and `gh api repos/prageethwarnak/nlp-ms/commits/<sha>/statuses`, not from the mirror's jobs or logs; they were read once and are marked "GitHub metadata" where they first appear. Times are UTC. Definitions used throughout:

- **Wall-clock** is the first job's start to the last job's end of the run (the report job included), the measure of the earlier change and of pull request #768. Where it is useful, the **creation-to-end** figure is given too: it also counts the wait of a run that queues behind another run (runs on `main` do: `cancel-in-progress` is false there, `ci.yml:30-32`), which no change to the jobs can shorten.
- **Wait for a runner** (queue time) is a job's `started_at` minus its `created_at`.
- A **signature** is a line of an AI job log that matches `Forbidden`, a standalone `429` (not next to a letter, a digit or a dot, so a timestamp cannot match), `API error`, `sampling error`, `DUPLICATE_`, `Error during investigation`, or `rate limit` / `too many requests` in any case, after the log's timestamp and colour codes were removed.

## 1. D6: the three runs of pull request #756 (tasks 8.1, 8.2, 8.3)

### How it was measured

Pull request #756 (merged 2026-12-17 09:24:52Z as `58a6956a`, issue #746 closed at 09:24:53Z; GitHub metadata) recorded the experiment in its description as a table of three runs. Its description holds, per run: the wall-clock, the job count and result, the longest AI shard, the longest queue wait, signatures and reruns, "spans within 25%" and the test inventory. It does **not** hold the per-file spans, the counts per signature, or the number of jobs of other runs that were running when each job started (task 8.2 asks for all three). Those three were derived here from the mirror: the jobs of runs `50006430083`, `50012577817` and `50017148081`, the logs of their six `intent-resolution` shard jobs and of `intent-edge-cases` (21 logs), and the jobs of every other run of the workflow created between 06:32 and 09:28 that day (the runs that could overlap). A per-file span is measured as the baseline did (`baseline-evidence.md` E5): the time from the previous file's last result line to this file's last result line, the first file starting at the runner's `Files:` line.

### The three runs

All figures re-derived from the jobs API unless the row says otherwise.

| | run 1 | run 2 | run 3 |
|---|---|---|---|
| Mirror run | `50006430083` | `50012577817` | `50017148081` |
| Trigger | push (the PR's own run) | `workflow_dispatch` | push (the final head) |
| Source commit (from the `mirror-ci` status) | `403ad231` | `403ad231` | `2527a805` |
| Mirror head | `716ca63a` | `716ca63a` | `aedaa713` |
| Created (UTC) | 08:04:23 | 08:41:20 | 09:07:58 |
| Jobs, conclusion `success` | 26 of 26 | 26 of 26 | 26 of 26 |
| Wall-clock, first job start to last job end | **12.5 min** | **12.6 min** | **13.4 min** |
| Wall-clock, run creation to last update (the description's figure) | 12.5 min | 12.7 min | 13.5 min |
| `images` job / `build` job | 1.5 / 5.8 min | 1.7 / 5.0 min | 1.6 / 5.9 min |
| Integration jobs start, after the run's first job | 1.6 min | 1.8 min | 1.7 min |
| Six AI shard jobs, shortest to longest | 9.1 to 9.7 min | 8.6 to 10.5 min | 8.8 to 10.3 min |
| Longest integration job | `intent-edge-cases`, 10.8 min | `intent-edge-cases`, 10.6 min | `intent-edge-cases`, 11.7 min |
| Longest wait for a runner (job start minus job creation) | 7 s | 8 s | 7 s |
| Jobs of other runs running when the 20 integration jobs started | 6 | 18 | 18, 19 |

The description's wall-clock figures (12.5, 12.7 and 13.5 minutes) are creation to last update; first job start to last job end gives 12.5, 12.6 and 13.4. The median of the three is 12.6 (12.7 by the description's measure), the mean 12.8. The description's "26 of 26 green, `mirror-ci` pass" is confirmed: all 26 jobs of each run have the conclusion `success`, and the `mirror-ci` status (GitHub metadata) of commit `403ad231` links runs `50006430083` and `50012577817` and that of `2527a805` links run `50017148081`, each with a `success` after its `pending`. The `images` job ended before any integration job started in all three runs (2 to 3 seconds before), and `build` kept running beside the integration jobs (5.0 to 5.9 minutes).

### Per-file spans (re-derived)

The 14 `intent-resolution` files, in seconds, with the deviation from the median of `baseline-evidence.md` E5 (copied from there, not re-measured):

| File | Shard | Baseline median (min to max), s | Run 1 | Run 2 | Run 3 |
|---|---|---|---|---|---|
| `intent-resolution-2` | e | 261 (234 to 272) | 299 s (+15%) | 286 s (+9%) | 283 s (+8%) |
| `intent-resolution-4` | f | 168 (155 to 177) | 168 s (0%) | 172 s (+2%) | 177 s (+5%) |
| `intent-resolution-1` | d | 164 (157 to 176) | 151 s (-8%) | 168 s (+3%) | 166 s (+1%) |
| `intent-resolution-6` | c | 162 (156 to 181) | 173 s (+7%) | 183 s (+13%) | 162 s (0%) |
| `intent-resolution-3` | b | 145 (137 to 154) | 150 s (+3%) | 162 s (+12%) | 160 s (+10%) |
| `intent-resolution-5` | c | 137 (118 to 146) | 134 s (-2%) | 143 s (+4%) | 144 s (+5%) |
| `intent-resolution-8` | a | 134 (129 to 147) | 143 s (+7%) | 137 s (+2%) | 143 s (+7%) |
| `intent-resolution-7` | d | 119 (111 to 124) | 123 s (+3%) | 119 s (0%) | 113 s (-5%) |
| `intent-resolution-reasoning-summary` | f | 101 (92 to 109) | 94 s (-7%) | 99 s (-2%) | 109 s (+8%) |
| `intent-resolution-9` | a | 100 (91 to 108) | 97 s (-3%) | 96 s (-4%) | 100 s (0%) |
| `intent-resolution-gating-warning-messages` | a | 97 (84 to 101) | 80 s (-17%) | 98 s (+1%) | 99 s (+2%) |
| `intent-resolution-location-gate-messages` | b | 94 (84 to 106) | 103 s (+10%) | 106 s (+12%) | 97 s (+3%) |
| `intent-resolution-10` | b | 90 (75 to 97) | 86 s (-4%) | 100 s (+11%) | 90 s (0%) |
| `intent-resolution-location-type` | e | 11 (10 to 13) | 13 s (+14%) | 12 s (+11%) | 16 s (+43%) |

41 of the 42 file-runs are within 25% of their baseline median (the largest others are -17% and +15%). **One is not:** `intent-resolution-location-type` took 16 s in run 3 against a median of 11 s (+43%; the baseline's own maximum is 13 s). The file is 11 s long, so a 5 s excess is a small absolute amount: it may be one more poll of its 3-second wait for a sibling file (design D6 of `speed-up-ai-integration-jobs`), but that is a reading, not a measurement. The earlier change also held this file to an absolute "at most 30 s" (its D10, criterion 5), which 16 s meets. The description's "spans within 25%: yes" does not hold literally for this one file in this one run. No D6 stop condition depends on it.

### Signatures, reruns and assertions (re-derived)

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Logs scanned (six shards and `intent-edge-cases`) | 7 | 7 | 7 |
| `Forbidden`, `429`, `API error`, `sampling error`, `DUPLICATE_`, `Error during investigation`, `rate limit` | 0 of each | 0 of each | 0 of each |
| Step "Re-run failed test file on known AI-provider-transient failure" in the six shard jobs | skipped in 6 | skipped in 6 | skipped in 6 |
| Tests passed / failed in the six shards (`Tests` line) | 98 / 0 | 98 / 0 | 98 / 0 |
| Step `Wait for the disk cleanup`, 20 integration jobs | success in 20, 18 to 114 s | success in 20, 0 to 100 s | success in 20, 0 to 109 s |
| Median time before the step `Run integration tests` starts | 128 s | 119 s | 118 s |

No job failed in any run, so no assertion failure outside the baseline occurred.

### Jobs of other runs running when a job started (derived here; evidence, not proof of a cause)

For each job, the number of jobs of other runs of the workflow that were running at its `started_at` (a job counts if it started at or before that moment and ended after it; other workflows and repositories are not counted; the count is taken at the job's start, not through its wait). The 20 integration jobs of a run all start within 1 to 6 seconds of each other, so they share one count:

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Other runs' jobs running when the 20 integration jobs started | 6 (runs `50003206484` 2, `50005942794` 1, `50006653211` 3) | 18 (`50011026830` 17, `50011836985` 1) | 18 or 19 (`50016260567` 14 to 15, `50014126633` 3, `50016838064` 1) |
| Longest wait for a runner in the run | 7 s | 8 s | 7 s |

Every wait was 8 seconds or less (the stop condition is 5 minutes, the success criterion 2), so the counts do not have to explain a wait. The count for every one of the 26 jobs of each run, with that job's own wait for a runner in brackets (the first five jobs start when the run starts; the report job starts when the run ends, which is why it sees 51 in run 1):

| Job | Run 1: jobs of other runs running at its start (wait for a runner) | Run 2 | Run 3 |
|---|---|---|---|
| Audit Integration Test Coverage | 4 (2 s) | 18 (2 s) | 6 (3 s) |
| Build and upload the Docker images | 4 (2 s) | 18 (3 s) | 6 (3 s) |
| Security Analysis | 4 (2 s) | 18 (3 s) | 6 (2 s) |
| Report pending to the source repository | 4 (3 s) | 18 (2 s) | 6 (3 s) |
| build | 4 (3 s) | 18 (3 s) | 6 (3 s) |
| Report the result to the source repository | 51 (3 s) | 10 (6 s) | 12 (2 s) |
| `ai-stub` | 6 (3 s) | 18 (3 s) | 18 (3 s) |
| `audit-trail-e2e` | 6 (3 s) | 18 (3 s) | 18 (3 s) |
| `base-group-1` | 6 (2 s) | 18 (3 s) | 18 (3 s) |
| `base-group-2` | 6 (2 s) | 18 (2 s) | 18 (3 s) |
| `dispatch-spent-nonce-restart` | 6 (3 s) | 18 (6 s) | 18 (3 s) |
| `infrastructure` | 6 (3 s) | 18 (3 s) | 18 (3 s) |
| `intent-edge-cases` | 6 (2 s) | 18 (3 s) | 18 (3 s) |
| `intent-resolution-a` | 6 (2 s) | 18 (2 s) | 19 (4 s) |
| `intent-resolution-b` | 6 (2 s) | 18 (3 s) | 19 (4 s) |
| `intent-resolution-c` | 6 (3 s) | 18 (4 s) | 18 (3 s) |
| `intent-resolution-d` | 6 (2 s) | 18 (3 s) | 19 (7 s) |
| `intent-resolution-e` | 6 (3 s) | 18 (3 s) | 18 (3 s) |
| `intent-resolution-f` | 6 (3 s) | 18 (3 s) | 18 (3 s) |
| `kb-deduplication-reingest` | 6 (2 s) | 18 (3 s) | 18 (3 s) |
| `kb-gitknowledgesource-sync` | 6 (2 s) | 18 (3 s) | 18 (3 s) |
| `knowledge-rest-api` | 6 (7 s) | 18 (3 s) | 18 (3 s) |
| `mcp-client-auth` | 6 (2 s) | 18 (2 s) | 18 (3 s) |
| `multi-replica-mcp-and-nonce` | 6 (3 s) | 18 (8 s) | 18 (3 s) |
| `spec` | 6 (2 s) | 18 (3 s) | 18 (3 s) |
| `version` | 6 (2 s) | 18 (8 s) | 18 (3 s) |

### Criteria of D6 against the result

| Criterion of D6 | Result |
|---|---|
| All jobs green, `mirror-ci` posted | Met in 3 of 3 (26 of 26 jobs each) |
| Test inventory and names identical to the last run on `main` | **Copied** from the description (532 tests in each run); not re-derived |
| Each file's span within 25% of its baseline | Met for 41 of 42 file-runs; **not met** for `location-type` in run 3 (see above). This is a success criterion, not a stop condition, and whether 5 s on an 11 s file satisfies it is the owner's decision: task 8.2 is left unticked for it. Owner decision 2026-12-17: leave 8.2 unticked; the criterion is not declared met (41 of 42 file-runs within 25%; location-type in run 3 +43%, 5 s on an 11 s file). |
| Zero `Forbidden`, `429`, `API error` and `sampling error` in every AI job log, rerun skipped everywhere | Met (0 in 21 logs of 3 runs; rerun skipped in 18 of 18 shard jobs) |
| Each AI shard job at most about 11 minutes | Met (longest 10.5) |
| Longest queue wait under 2 minutes | Met (8 s) |
| Wall-clock about 13 minutes or less | Met in runs 1 and 2 (12.5, 12.6); run 3 took 13.4 (13.5 by creation to update), at the edge of "about 13", because `intent-edge-cases` took 11.7 minutes there against 10.8 and 10.6 |
| Stop conditions: any rate-limit signature, any new assertion failure, any queue wait above 5 minutes | None fired (0 signatures, no failed job, longest wait 8 s) |

### Departures from the text of tasks 8.1 and 8.2, and what was not verified

- Task 8.1 says one push. Pull request #756 had two: the first (mirror run `50006430083`, 08:04) and, after SonarCloud failed the new `images` job's `npm ci` (rule `githubactions:S6505`), a second of the final head `2527a805` (mirror run `50017148081`, 09:07:58). The description says so under "The second push"; the `mirror-ci` statuses of both heads exist.
- Task 8.2 says runs 2 and 3 are `workflow_dispatch` runs. Run 2 is (`50012577817`, 08:41:20, on the first head); run 3 is the push of the final head. Runs 1 and 2 therefore ran the code of `403ad231` and run 3 that of `2527a805`, which differs by two lines of the workflow, one unit test and two sentences of the change text (copied from the description; the diff was not re-read).
- **Copied, not re-derived:** the inventory of 532 tests; the baselines of the comparison (runs `49977616707` and `49978188920`, 21.3 and 22.6 minutes, longest shard 14.8 to 15.6) and the baseline setup median of 166 s; the per-file baseline medians (from `baseline-evidence.md`); the review rounds and the SonarCloud outcome (see tasks 7.1 and 8.1); the unit-test counts.
- The signature counts cover the six shard jobs and `intent-edge-cases` of each run, not the other 13 integration jobs; the D6 criterion names the AI job logs.
- Whether the AI provider's limits were near is not shown by this: zero signatures say none was hit in these runs, no more.

## 2. The ten runs after pull request #756 merged (task 9.2)

### The rule, and how the ten were chosen

The rule is the one the work order gave: the first ten completed (not cancelled) runs of the mirror workflow "CI Pipeline & Security" (the title "Snapshot for CI" is the title of every push run), on any branch, created after 09:24:52Z and before pull request #768 merged (12:05:10Z; both times are GitHub metadata), leaving out run `50039406485` (it already contains #768's change and ran four times). I listed every run the mirror created from 09:00 to 13:00 (21 runs) and applied it, and added one condition: a run counts only if its job list shows the new layout (the job `Build and upload the Docker images` and six `intent-resolution` shards, 26 jobs), because a branch cut before the merge would run the old workflow. All 12 completed runs created between the two merges (run `50039406485` included) have the new layout (26 jobs), so the condition removed none; run `50019127461` (created 09:19:01Z, before the merge, 22 jobs, three shards) is correctly outside.

The dispatcher's list of candidates differed from the result in two places: run `50020232413` (the push of the merge commit itself, created 09:25:11Z, 19 seconds after the merge) is in the first ten and was not on the list, and run `50036572533` (10:56:13Z) is the eleventh and is out. Run `50028847646` (cancelled, no job started) is skipped as the rule says; `50017954604` (cancelled, created before the merge) is outside the window. With the dispatcher's list instead, the median would be 13.0 minutes.

### The ten runs (re-derived from the jobs API)

| # | Mirror run | Branch | Created (UTC) | Result | Queue before the first job | First job start to last job end | Creation to last job end | Longest AI shard | Longest job | Longest wait for a runner |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `50020232413` | main | 09:25:11 | success (26 of 26) | 2.2 min | 13.7 min | 15.9 min | `b` 10.5 min | `intent-edge-cases` 11.9 min | 7 s |
| 2 | `50021145702` | main | 09:30:24 | success (26 of 26) | 10.8 min | 12.2 min | 23.0 min | `a` 10.4 min | `intent-edge-cases` 10.5 min | 9 s |
| 3 | `50021352135` | fix-493-replace-draft-required-fields | 09:31:30 | success (26 of 26) | 3 s | 14.1 min | 14.1 min | `a` 10.9 min | `intent-edge-cases` 12.4 min | 18 s |
| 4 | `50022865260` | fix-470-claim-sub-issues | 09:40:01 | failure (25 of 26 jobs succeeded; `build` failed) | 3 s | 12.5 min | 12.6 min | `a` 10.4 min | `intent-edge-cases` 11.0 min | 23 s |
| 5 | `50023571617` | main | 09:43:56 | success (26 of 26) | 9.5 min | 15.6 min | 25.1 min | `c` 10.0 min | `intent-edge-cases` 13.7 min | 8 s |
| 6 | `50025410117` | fix-470-claim-sub-issues | 09:54:00 | success (26 of 26) | 3 s | 13.0 min | 13.0 min | `c` 10.9 min | `intent-edge-cases` 11.2 min | 8 s |
| 7 | `50025879804` | fix-763-kyverno-spec-change | 09:56:37 | success (26 of 26) | 3 s | 15.0 min | 15.1 min | `a` 11.7 min | `intent-edge-cases` 13.0 min | 49 s |
| 8 | `50027939291` | main | 10:07:52 | success (26 of 26) | 72 s | 13.0 min | 14.2 min | `b` 11.3 min | `intent-resolution-b` 11.3 min | 22 s |
| 9 | `50030009272` | main | 10:19:13 | success (26 of 26) | 2.9 min | 13.4 min | 16.3 min | `a` 10.6 min | `intent-edge-cases` 11.6 min | 8 s |
| 10 | `50034338679` | doc-646-plugin-plaintext-transport | 10:43:24 | success (26 of 26) | 4 s | 12.0 min | 12.1 min | `a` 10.3 min | `intent-resolution-a` 10.3 min | 19 s |

Median of the ten, first job start to last job end: **13.2 min** (mean 13.4, minimum 12.0, maximum 15.6). Median creation to last job end: 14.6 min.

Reading the table:

- Five of the ten are runs on `main`, which queue behind each other: the wait before their first job was 2.2, 10.8, 9.5, 1.2 and 2.9 minutes; the branch runs waited 3 to 4 seconds. That is why the first-job-start to last-job-end measure is used, and why the creation-to-end median (14.6 minutes) is higher than 13: it counts a queue that no job change shortens.
- Run `50022865260` failed in the `build` job, step `Run unit tests`: nine tests of `tests/unit/docs/claim-sub-issues-instructions.test.ts` (issue #470) read `.claude/skills/nlp-prd-start/SKILL.md` and `.claude/skills/nlp-prd-next/SKILL.md`, which the mirror does not have, and failed with `ENOENT: no such file or directory, open '/home/runner/work/nlp-ms/nlp-ms/.claude/skills/...'` (full job log `154200529126`). The other 25 jobs, all 20 integration jobs among them, passed, and its wall-clock (12.5 minutes) is in line with the others, which is what design D2 says about a failing unit test. The next push of that branch (`50025410117`) passed.
- `intent-edge-cases` was the longest job in 8 of the ten runs; it took 13.7 minutes in run 5 and 13.0 in run 7, against 10.5 to 12.4 in the six other runs where it was the longest and 10.6 to 11.7 in the three D6 runs. Those two runs are the two slowest (15.6 and 15.0 minutes). I did not look for the cause.
- Per-file spans are not part of task 9.2, but I computed them for the 60 shard logs. Two runs had a file more than 25% over its baseline median from `baseline-evidence.md` E5: run 9 (`50030009272`), `intent-resolution-1` +29% (212 s), `-2` +29% (338 s) and `-4` +26% (211 s); and run 7 (`50025879804`), `intent-resolution-location-type` 17 s against 11 s (+55%, under the 30 s that the earlier change allowed it). The other eight runs had none.

### Median and rate-limit signatures

- **Median wall-clock of the ten, first job start to last job end: 13.2 minutes** (mean 13.4; minimum 12.0, maximum 15.6; the nine passing runs: 13.4). Task 9.2 asks for "at or below about 13 minutes"; 13.2 is within "about 13" and well below the 14 the work order named as clearly above. Creation to last job end: median 14.6 minutes.
- **Rate-limit signatures: none.** 0 matches of every signature in the 60 shard logs and 10 `intent-edge-cases` logs of the ten runs (70 logs; the signatures are defined above), and the rerun step was skipped in all 60 shard jobs. The other 14 integration jobs of each run were not scanned.

### What was not verified

- Why `main` runs differ in length, and whether the AI provider was slower in the two slowest runs.
- The signatures in the 14 non-AI integration jobs and in the `build` job logs (the failed run's `build` log was read for its cause only).
- That the ten runs are representative: they are the first ten after the merge on one afternoon, five of them on `main`, and the work order's rule decided which ones; the median is about the shape of the run, not a proof for another day.

## 3. D8: the three runs of pull request #768 (tasks 10.5, 10.6, 10.7)

### How it was measured

Pull request #768 (merged 2026-12-17 12:05:10Z as `99b7764f`, issue #766 closed at 12:05:11Z; GitHub metadata) pushed one commit (mirror head `a75649ae`, which the description says is the snapshot of `e9bcd344`; that mapping is copied) and ran mirror run `50039406485` three times (attempts 1, 2 and 3), then re-ran the one failed job of attempt 3 (attempt 4). Its description holds the table of D8. The figures were re-derived here: the jobs of each attempt from `.../runs/50039406485/attempts/<n>/jobs`, and the logs of all 20 integration jobs of attempts 1 to 3 plus the re-run job (61 logs) for the line `The disk cleanup is skipped: N GB free, threshold M GB`, the first and the end-of-job `df -h /`, the Docker data root and its `df`, and `Highest disk use sampled`; the step `Wait for the disk cleanup` is its duration in the jobs API. The growth of a job is the highest sampled use minus the used space at the job's start (the `df -h /` line before the cleanup step), as design D8 defines it. The description's 20-row per-job table was regenerated from those 61 logs and compared with it by script: all 20 rows are identical.

### The three runs and the baselines

| | Attempt 1 | Attempt 2 | Attempt 3 |
|---|---|---|---|
| Integration jobs passed | 20 of 20 | 20 of 20 | 19 of 20 (`kb-gitknowledgesource-sync` failed; it passed in attempt 4) |
| Jobs that logged `skipped: N GB free` | 20 of 20 (85 to 90 GB free) | 20 of 20 (85 to 90) | 20 of 20 (85 to 90) |
| Longest `Wait for the disk cleanup` | 1 s | 0 s | 1 s |
| Wall-clock, first job start to last job end | **11.7 min** | **11.5 min** | **11.8 min** |
| Highest used at the end of a job | 69 G (`intent-resolution-f`) | 68 G (seven jobs) | 69 G (`dispatch-spent-nonce-restart`) |
| Highest sampled use | 68.6 GB (`intent-resolution-f`) | 68.6 GB (`version`) | 68.5 GB (`dispatch-spent-nonce-restart`) |
| Lowest free space at the end of a job | 76 G | 77 G | 76 G |
| Docker data root | `/var/lib/docker`, on the same filesystem as `/`, in 20 of 20 jobs | the same, 20 of 20 | the same, 20 of 20 |

| Baseline run (`main`, before #768) | Wall-clock | Wait step per job: longest / mean / sum |
|---|---|---|
| `50027939291` | 13.0 min | 110 s / 65 s / 1292 s |
| `50036572533` | 12.9 min | 114 s / 48 s / 959 s |
| `50030009272` | 13.4 min | 99 s / 58 s / 1153 s |

The three attempts took 11.5 to 11.8 minutes against 12.9 to 13.4 for the baselines: 1.1 to 1.9 minutes shorter.

Every integration job in the three attempts and the re-run (the table below; the job `kb-gitknowledgesource-sync` shows its attempt-4 figures, marked †):

| Job | `skipped: N GB free` (run 1 / 2 / 3) | Used at the start, then used + free at the end of the job, G (`df -h /`) | Highest sampled use, GB | Highest sampled minus used at the start, GB | Wait step, s |
|---|---|---|---|---|---|
| ai-stub | 86 / 86 / 85 | 58 → 67+78 / 58 → 67+78 / 59 → 68+77 | 66.5 / 66.5 / 67.5 | 8.5 / 8.5 / 8.5 | 0 / 0 / 0 |
| audit-trail-e2e | 86 / 85 / 86 | 58 → 62+84 / 59 → 63+83 / 58 → 62+84 | 67.8 / 68.5 / 67.6 | 9.8 / 9.5 / 9.6 | 0 / 0 / 0 |
| base-group-1 | 86 / 86 / 86 | 58 → 62+84 / 58 → 62+84 / 58 → 62+84 | 66.5 / 66.5 / 66.5 | 8.5 / 8.5 / 8.5 | 0 / 0 / 0 |
| base-group-2 | 90 / 86 / 85 | 55 → 58+87 / 58 → 62+84 / 59 → 63+83 | 63.1 / 66.5 / 67.5 | 8.1 / 8.5 / 8.5 | 0 / 0 / 0 |
| dispatch-spent-nonce-restart | 86 / 86 / 85 | 58 → 68+77 / 58 → 68+77 / 59 → 69+76 | 67.6 / 67.6 / 68.5 | 9.6 / 9.6 / 9.5 | 0 / 0 / 1 |
| infrastructure | 86 / 86 / 86 | 58 → 62+84 / 58 → 62+84 / 58 → 62+84 | 66.7 / 66.7 / 66.7 | 8.7 / 8.7 / 8.7 | 0 / 0 / 0 |
| intent-edge-cases | 86 / 86 / 86 | 58 → 62+84 / 58 → 62+84 / 58 → 62+84 | 67.6 / 67.8 / 67.7 | 9.6 / 9.8 / 9.7 | 0 / 0 / 0 |
| intent-resolution-a | 86 / 86 / 86 | 58 → 68+77 / 58 → 68+77 / 58 → 68+77 | 67.6 / 67.6 / 67.6 | 9.6 / 9.6 / 9.6 | 0 / 0 / 0 |
| intent-resolution-b | 90 / 86 / 90 | 55 → 65+81 / 58 → 68+77 / 55 → 65+81 | 64.2 / 67.6 / 64.2 | 9.2 / 9.6 / 9.2 | 0 / 0 / 0 |
| intent-resolution-c | 86 / 86 / 86 | 58 → 68+77 / 58 → 68+77 / 58 → 68+77 | 67.7 / 67.6 / 67.6 | 9.7 / 9.6 / 9.6 | 0 / 0 / 0 |
| intent-resolution-d | 86 / 86 / 86 | 58 → 68+77 / 58 → 68+77 / 58 → 68+77 | 67.6 / 67.6 / 67.6 | 9.6 / 9.6 / 9.6 | 0 / 0 / 0 |
| intent-resolution-e | 86 / 86 / 86 | 58 → 68+77 / 58 → 68+77 / 58 → 68+77 | 67.6 / 67.6 / 67.6 | 9.6 / 9.6 / 9.6 | 1 / 0 / 0 |
| intent-resolution-f | 85 / 86 / 86 | 59 → 69+76 / 58 → 68+77 / 58 → 68+77 | 68.6 / 67.6 / 67.6 | 9.6 / 9.6 / 9.6 | 0 / 0 / 0 |
| kb-deduplication-reingest | 86 / 86 / 86 | 58 → 62+84 / 58 → 62+84 / 58 → 62+84 | 66.5 / 66.5 / 66.5 | 8.5 / 8.5 / 8.5 | 0 / 0 / 0 |
| kb-gitknowledgesource-sync† | 90 / 86 / 86 | 55 → 58+87 / 58 → 62+84 / 58 → 62+84 | 63.1 / 66.5 / 66.5 | 8.1 / 8.5 / 8.5 | 0 / 0 / 0 |
| knowledge-rest-api | 86 / 86 / 86 | 58 → 62+84 / 58 → 62+84 / 58 → 62+84 | 66.5 / 66.5 / 66.5 | 8.5 / 8.5 / 8.5 | 0 / 0 / 0 |
| mcp-client-auth | 90 / 86 / 86 | 55 → 58+87 / 58 → 62+84 / 58 → 62+84 | 63.0 / 66.5 / 66.5 | 8.0 / 8.5 / 8.5 | 0 / 0 / 0 |
| multi-replica-mcp-and-nonce | 86 / 90 / 90 | 58 → 68+77 / 55 → 65+81 / 55 → 65+81 | 67.6 / 64.2 / 64.2 | 9.6 / 9.2 / 9.2 | 0 / 0 / 0 |
| spec | 90 / 90 / 86 | 55 → 58+87 / 55 → 58+87 / 58 → 62+84 | 63.1 / 63.1 / 66.5 | 8.1 / 8.1 / 8.5 | 0 / 0 / 0 |
| version | 85 / 85 / 86 | 59 → 63+83 / 59 → 63+83 / 58 → 62+84 | 68.5 / 68.6 / 67.5 | 9.5 / 9.6 / 9.5 | 0 / 0 / 0 |

### Docker's data root and disk pressure

- **Docker's data root is `/var/lib/docker` in all 61 job reports, on the same device as `/`**: `/dev/root` in 52 and `/dev/mapper/cow-root` in 9, both 145G. The start step reads `/`, so it reads the disk Docker and Kind use. This is the stop condition of task 10.6; it did not fire.
- **No disk pressure.** I searched all 79 logs of attempts 1 to 3 (26 jobs each) and of the re-run job, case-insensitively, for `DiskPressure|Evicted|ENOSPC|No space left|eviction`. 73 lines match. 61 are the echo of the wait step's own failure message in the printed script (`...instead of failing later with DiskPressure...`). The other 12 are test output, the same four in each of the three attempts: a `build` unit-test title about a Cluster Autoscaler that "evicted" a hook Job, a `build` unit-test title of a table whose oldest entry "is evicted", and the two `infrastructure` lines of the mocked-`kubectl` test `fails when a node reports DiskPressure=True` (`[ERROR] Node(s) reporting resource pressure: node-a: DiskPressure` is that test's own expected output). No kubelet or node text matches.

### The threshold (task 10.7)

The largest growth over the 60 job-runs that passed (the three attempts plus the attempt-4 re-run, minus the failed job of attempt 3) is **9.8 GB** (`audit-trail-e2e` in attempt 1 and `intent-edge-cases` in attempt 2); every passing job grew by 8.0 to 9.8 GB. The failed job of attempt 3 stopped after 76 seconds with 4 samples and grew by 5.1 GB. The rule of design D8 (the threshold stays 50 GB when the largest growth is 25 GB or less) therefore keeps it at 50 GB, and `.github/workflows/ci.yml` at `99b7764f` has `DISK_CLEANUP_MIN_FREE_GB: "50"` (line 598). The least free space at the end of any job was 76 G, against the Kind eviction line of 5% (`tests/integration/infrastructure/kind-test.yaml:21-23`), about 7 GB on this 145 GB disk (copied from the description, the file was not re-read).

### The one failed job of attempt 3

`integration-test (kb-gitknowledgesource-sync)` (job `154273301673`) failed 76 seconds after it started. It had logged `skipped: 85 GB free, threshold 50 GB` and its wait step took 0 s, so the cause is not the disk. In its log the resource preflight prints `./tests/integration/infrastructure/run-integration-tests.sh: line 337: allocatable_mem_mi + 15883Mi: value too great for base (error token is "15883Mi")`: `check_resource_headroom` cannot parse a node memory quantity printed in `Mi`, the run goes on, and the 8 tests then fail with `fetch failed` against a cluster with nothing deployed (the step `Re-run failed test file on known AI-provider-transient failure` is the step that failed; the earlier test step is recorded as `success`). That is issue #770 (a bug in the runner script, open when this file was written, labelled `priority: p2`; GitHub metadata), not a consequence of #768: the merged diff of #768 (`99b7764f`) changed `.github/workflows/ci.yml`, a changelog fragment, `docs/troubleshooting.md`, four files of this change and `tests/unit/ci/ci-job-dependencies.test.ts`, and no script or integration test. The string `value too great for base` appears in 1 of the 171 job logs read for this file (the 79 of #768, the 78 AI shard logs and 13 `intent-edge-cases` logs of section 1 and 2, and one `build` log), and that one is this job. Re-running only that job (attempt 4, job `154280971627`) passed on the same commit: `skipped: 86 GB free`, wait step 0 s, end of job 62 G used and 84 G free, highest sample 66.5 GB.

### What was not verified

- The description's statement that all 60 jobs of the three baseline runs started with 86 to 91 GB free (the free space of the baselines was not re-read; the figures above are for the three experiment attempts).
- The sampler reads every 10 seconds, so the highest sample is a lower bound for a shorter spike; `df -h` rounds the used space at the start up to a whole gigabyte, so a growth can be understated by under 1 GB. Neither changes the 25 GB rule by a margin that matters (9.8 against 25).
- One day (2026-12-17) and two hosted-runner storage layouts (`/dev/root` and `/dev/mapper/cow-root`, both 145G). A smaller runner image would still get the removal (below 50 GB free, or when `df` cannot be read); that case was not run on a real runner, only in the unit tests of #768.
- The review of #768 (task 10.5) rests on its review file; its reviewer could not run two process-lifecycle tests in its sandbox (`EPERM`).
- Task 10.7 says the dispatcher merges after the owner has seen the numbers. GitHub metadata shows the numbers in the description of #768 from its creation (11:59:31Z) and the merge by `prageethw` 5 minutes 39 seconds later (12:05:10Z); it does not show who looked at them, and no comment records a sign-off. I could not verify that part.
