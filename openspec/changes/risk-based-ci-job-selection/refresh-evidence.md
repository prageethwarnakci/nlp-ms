# Refresh evidence for risk-based-ci-job-selection (numbers after speed-up-ai-integration-jobs)

Gathered 2026-11-28, read-only, from `main` at `0e19612e` and this repository's GitHub Actions history. This file records the re-measured CI numbers and the re-run backtest; `refresh-staleness.md` records what else in this change is out of date. It records facts only: it does not decide go, shrink or shelve, and it changes no figure of `proposal.md`, `design.md` or `backtest-evidence.md`, which stay as written on 2026-11-22.

Labels: MEASURED (from a command whose raw output was kept), DERIVED (arithmetic on measured values, formula shown), READING (code or document reading, file:line). File names without a directory (`proposal.md`, `design.md`, `tasks.md`, `backtest-evidence.md`) are files of this change; their line numbers are those of the files at `0e19612e`, before the refresh paragraphs were added. Other paths are repository-relative.

## R1. Provenance, limits and what was re-checked when this was recorded

The raw data and the scripts behind these numbers are local scratch files outside the repository, like the scripts of the original backtest (`backtest-evidence.md` line 3). They are not committed. Task 5.1 of `tasks.md` is the task that re-creates the backtest as a committed, reproducible report. File names used below refer to that scratch:

| File | What it is |
|---|---|
| `runs-all.json` | `gh run list --workflow ci.yml --limit 300 --json databaseId,event,conclusion,status,createdAt,updatedAt,headBranch,headSha,attempt,displayTitle,number` |
| `ids.txt` | the 21 after-state run ids plus the two stage-2 PR runs 45279545089 and 45283289770 (pre-merge, used only as a cross-check) |
| `jobs/<id>.json`, `jobs/run-<id>.json` | `gh api repos/prageethwarnak/nlp-ms/actions/runs/<id>/jobs?per_page=100` and `.../runs/<id>` |
| `jobs-nov/<id>.json` | jobs API for the 21 runs immediately before the cut (2026-11-21 to 2026-11-23), for a same-length failure comparison |
| `a_runs.py` -> `runs-classified.json` | per-run classification (event, conclusion, attempt, job count, integration jobs, skipped, wall-clock, per-job durations, failed jobs) |
| `a_stats.py` -> `after-stats.json` | per-job medians, sums, per-run critical path and longest AI job over the successful full-matrix runs |
| `prs-merged.json` | `gh pr list --state merged --limit 300 --json number,title,mergedAt,createdAt,files,additions,deletions,changedFiles,headRefName` (187 PRs, 2026-07-04 to 2026-11-28) |
| `prfiles-rest-{3,54,56}.txt` | full file lists from `gh api --paginate repos/.../pulls/<n>/files` for the 3 PRs whose GraphQL `files` list is truncated at 100 |
| `c_backtest.py` -> `backtest-results.json`, `backtest-stdout.txt`, `pr-classification.tsv` | rule A re-implementation and backtest; sensitivity runs `backtest-results_rest-files.json`, `backtest-results_docker-anywhere.json` |
| `run-level-counts.txt`, `nov-before-failures.txt` | run-level conclusion counts and the pre-cut per-job failures |

Checked when this refresh was recorded (2026-11-28), against the scratch data that was available then (`runs-classified.json`, `after-stats.json`, `backtest-stdout.txt`, `pr-classification.tsv`, `ids.txt`, `run-level-counts.txt`, `nov-before-failures.txt` and the two sensitivity files):

- Recomputed independently from `runs-classified.json` (MEASURED, a second script, not `a_stats.py`): N = 19 successful full-matrix runs; wall-clock median 20.92 minutes, range 18.25 to 22.43; the sum of the 17 per-job medians 133.33 runner-minutes (133.333 unrounded); the median of the per-run sum of job durations 134.83 (range 129.03 to 145.82); the longest AI job per run median 15.73, range 13.58 to 16.78; an AI job was the longest integration job in 19 of 19 runs (intent-resolution-a 12, intent-resolution-c 4, intent-edge-cases 2, intent-resolution-b 1); the critical path median 20.82 minutes (`after-stats.json`); the four AI job medians sum to 56.18; 5.07 + 15.35 = 20.42. Every value equals the figure in R2 below.
- Cross-check against `openspec/changes/archive/2026-11-28-speed-up-ai-integration-jobs/baseline-evidence.md` section 11 (MEASURED): the same data gives 21.13, 18.67 and 18.25 minutes of wall-clock for runs 45279545089, 45283289770 and 45317260097, and 13.58 minutes for the longest AI job of 45317260097 (`intent-edge-cases`). They equal the archived values.
- The 21 rows of R2.1 equal the run records; the gap between 45354257959 and 45355179754 is 6.38 minutes from the created timestamps, on the same branch.
- The replication and result figures of R4 equal the lines printed in `backtest-stdout.txt` (the five result lines and the last-25 line).
- Push history (MEASURED): `git log --since=2026-11-24T00:00:00Z --first-parent origin/main` lists 29 commits and none lacks `[skip ci]`; `git log --since=2026-09-20 origin/main` lists 66 commits and none lacks it; `gh api repos/prageethwarnak/nlp-ms/actions/workflows/ci.yml/runs?event=push` returns 65 push runs in total, the newest created 2026-09-12.
- The statement in R5 fact 7 (5 of the 12 new full-class PRs went full because of paths that did not exist before 2026-11-22) was checked against the file lists of the squash commits of #180, #181, #186, #198 and #211 (`git show --name-only`), classified with the `classify()` function of `c_backtest.py`. The only full-class paths are, per PR: #180 `tests/integration/tools/helpers/kb-fixture-ensure.ts`; #181 `tests/integration/tools/helpers/ai-path-guard.ts`; #186 `tests/integration/tools/helpers/gating-warning-text.ts` and `tests/integration/tools/helpers/memoized-resolution.ts`; #198 `eslint-suppressions.json` and `typecheck-tests-baseline.json`; #211 `typecheck-tests-baseline.json`. Each of those files is absent at `6470992b` (`git cat-file -e 6470992b:<path>` fails), and every other changed path of those PRs matches a narrow row or the ignore rows of the original mapping.

Not re-checked when recording: the job step conclusions behind "the rerun step ran only in the `version` job of two runs" (only the `rerun_steps_run` field of `after-stats.json` was read), the per-PR classification of the PRs other than the five above, and the historical 116 / 79 / 74 counts.

## R2. After-state full-run statistics

### R2.1 Run list (MEASURED, `runs-classified.json`)

Filter: `ci.yml` runs with `created_at` after 2026-11-23T23:08:50Z (PR #183 merge). 21 runs. Every one has 17 jobs and all 14 `integration-test (...)` jobs present; none had integration jobs skipped (`secrets-available` true in all); every `run_attempt` is 1 (no partial re-run). No `push` run exists in the window (all 29 first-parent commits on `main` since 2026-11-24T00:00Z carry `[skip ci]`: MEASURED, `git log --since=2026-11-24T00:00:00Z --first-parent main`).

| Run id | Created (UTC) | Event | Conclusion | Wall (min) | Failed jobs |
|---|---|---|---|---:|---|
| 45317260097 | 2026-11-24 03:07 | workflow_dispatch | success | 18.25 | version (non-blocking) |
| 45328252116 | 2026-11-24 04:42 | pull_request | failure | 19.78 | intent-resolution-b (rerun step failed) |
| 45330215252 | 2026-11-24 05:00 | pull_request | success | 20.80 | |
| 45334161787 | 2026-11-24 05:33 | pull_request | success | 20.52 | |
| 45336060378 | 2026-11-24 05:50 | pull_request | success | 19.92 | |
| 45337170330 | 2026-11-24 05:59 | pull_request | success | 20.07 | |
| 45347593757 | 2026-11-24 07:23 | pull_request | success | 19.97 | |
| 45354257959 | 2026-11-24 08:13 | pull_request | cancelled | 6.65 | (all 14 integration jobs cancelled; a newer run on the same branch, 45355179754, was created 6.4 min later, consistent with `cancel-in-progress`, `.github/workflows/ci.yml:27`) |
| 45355179754 | 2026-11-24 08:19 | pull_request | success | 20.45 | |
| 45510168368 | 2026-11-24 23:27 | pull_request | success | 21.22 | version (non-blocking) |
| 45514400113 | 2026-11-24 23:58 | pull_request | success | 22.43 | |
| 45514692250 | 2026-11-25 00:01 | pull_request | success | 21.12 | |
| 45518712831 | 2026-11-25 00:31 | pull_request | success | 20.92 | |
| 45518794639 | 2026-11-25 00:31 | pull_request | success | 22.30 | |
| 45522563587 | 2026-11-25 01:01 | pull_request | success | 21.20 | |
| 45535128398 | 2026-11-25 02:44 | pull_request | success | 20.90 | |
| 45717699537 | 2026-11-25 22:58 | pull_request | success | 21.63 | |
| 45723906143 | 2026-11-25 23:46 | pull_request | success | 22.07 | |
| 45790581334 | 2026-11-26 09:17 | pull_request | success | 20.83 | |
| 46083684886 | 2026-11-27 23:39 | pull_request | success | 21.20 | |
| 46116548452 | 2026-11-28 06:25 | pull_request | success | 22.22 | |

Totals (MEASURED): 21 runs = 19 success, 1 failure, 1 cancelled; 20 pull_request, 1 workflow_dispatch, 0 push.

Cross-check (MEASURED): the same script gives 21.13 (45279545089), 18.67 (45283289770) and 18.25 (45317260097) minutes of wall-clock, identical to `openspec/changes/archive/2026-11-28-speed-up-ai-integration-jobs/baseline-evidence.md` section 11; run 3's longest AI job 13.58 (intent-edge-cases) also matches. The two PR #183 runs predate the merge and are excluded from the statistics.

### R2.2 Statistics over the N = 19 successful full-matrix runs

Run ids: 45317260097, 45330215252, 45334161787, 45336060378, 45337170330, 45347593757, 45355179754, 45510168368, 45514400113, 45514692250, 45518712831, 45518794639, 45522563587, 45535128398, 45717699537, 45723906143, 45790581334, 46083684886, 46116548452. N = 19 (at least 10). Job duration = `completed_at - started_at`.

Per-job medians (MEASURED, minutes), with the proposal's before-state median (READING, `backtest-evidence.md:87-103`):

| Job | After median | Min | Max | Before median |
|---|---:|---:|---:|---:|
| integration-test (intent-resolution-a) | 15.35 | 12.77 | 16.78 | 29.4 (unsharded `intent-resolution`) |
| integration-test (intent-resolution-c) | 14.63 | 13.25 | 16.55 | (as above) |
| integration-test (intent-resolution-b) | 14.22 | 13.10 | 15.85 | (as above) |
| integration-test (intent-edge-cases) | 11.98 | 10.42 | 15.08 | 30.6 |
| integration-test (kb-deduplication-reingest) | 10.05 | 9.47 | 12.78 | 9.5 |
| integration-test (base-group-1) | 8.43 | 7.32 | 9.63 | 7.8 |
| integration-test (version) | 7.35 | 5.88 | 9.52 | 7.1 |
| integration-test (knowledge-rest-api) | 7.33 | 6.17 | 9.07 | 7.6 |
| integration-test (audit-trail-e2e) | 7.08 | 6.23 | 11.80 | 7.8 |
| integration-test (kb-gitknowledgesource-sync) | 6.50 | 5.30 | 7.82 | 6.3 |
| integration-test (spec) | 6.18 | 5.53 | 8.22 | 6.2 |
| integration-test (base-group-2) | 6.12 | 5.03 | 7.17 | 5.8 |
| integration-test (infrastructure) | 5.97 | 4.60 | 9.92 | 5.4 |
| integration-test (mcp-client-auth) | 5.80 | 4.65 | 7.10 | 5.8 |
| build | 5.07 | 4.45 | 6.23 | 4.9 |
| Security Analysis | 0.80 | 0.60 | 1.17 | 0.8 |
| Audit Integration Test Coverage | 0.47 | 0.35 | 0.98 | 1.0 |

- Sum of the 17 job medians (DERIVED, sum of the column): **133.33 runner-minutes per run** (before: 135.9 over 15 jobs). The median of the per-run sum of all 17 job durations is 134.83 (MEASURED per run, `after-stats.json` `per_run[].sum_jobs`, range 129.03 to 145.82).
- The four AI jobs: 15.35 + 14.63 + 14.22 + 11.98 = 56.18 runner-minutes (DERIVED) against 29.4 + 30.6 = 60.0 before (DERIVED from the proposal's table).
- Wall-clock, run created to last job completed (MEASURED): median **20.92**, min 18.25, max 22.43 minutes (before: median 36.2 over 10 runs, range 32.0 to 140.0; `proposal.md:7`).
- Critical path measured per run, `build` + longest integration job (DERIVED per run): median 20.82 minutes.
- Modelled critical path from medians, `max(build, audit) + longest integration median` (the proposal's model, `backtest-evidence.md:105`): 5.07 + 15.35 = **20.42 minutes** (DERIVED; before 4.9 + 30.6 = 35.5).
- Longest AI job per run (MEASURED): median **15.73**, min 13.58, max 16.78 minutes. Which job was longest: intent-resolution-a 12 runs, intent-resolution-c 4, intent-edge-cases 2, intent-resolution-b 1. In every one of the 19 runs the longest integration job was an AI job.
- The in-job AI rerun step ran (not skipped) only in the `version` job of 45317260097 and 45510168368 (MEASURED, step conclusions in the job JSON exports); no AI job used its rerun in the 19 successful runs, so the durations above contain no AI rerun time.

## R3. Failure statistics in the after-state

MEASURED (`runs-classified.json`): among the 20 completed, non-cancelled runs (19 success, 1 failure):

| Job | Runs in which it failed | Effect on the run |
|---|---:|---|
| integration-test (version) | 2 (45317260097, 45510168368) | none, `continue-on-error` (`.github/workflows/ci.yml:214`, READING) |
| integration-test (intent-resolution-b) | 1 (45328252116) | run failed; the in-job rerun step ran and failed; the next run on the same branch (45336060378) succeeded. Cause not examined (log not read). |
| any other job (incl. the other AI jobs, build, security, audit) | 0 | |

- After-state: 1 failed run of 21 (4.8%, DERIVED 1/21). Before (proposal, READING `proposal.md:8`): 116 failed of 299 completed (38.8%, DERIVED 116/299) since 2026-07-17, `intent-resolution` in 79 and `intent-edge-cases` in 74.
- The comparison is not like-for-like: 21 runs over 4.5 days against about 300 runs over 4 months, and the long window includes episodes the proposal itself calls environment-wide (invalid key 2026-07-19, disk pressure 2026-09-05). A same-length window immediately before the cut is more comparable (MEASURED, `nov-before-failures.txt`): the 21 runs from 2026-11-21 00:18 to 2026-11-23 22:49 had 2 failed runs (44842902900: Security Analysis + base-group-1; 44880457458: intent-edge-cases) and 1 non-blocking `version` failure (45279545089). So the low failure rate was already present just before the speed-up; 21 runs on each side cannot show whether sharding changed it.
- Run-level counts of the whole 300-run listing (MEASURED, `run-level-counts.txt`): the 279 runs before the cut (2026-07-21 to 2026-11-23) are 86 success, 109 failure, 84 cancelled. This listing starts 2026-07-21, not 2026-07-17, so it does not reproduce the proposal's 116 exactly (older runs fell off the 300 limit).

## R4. Backtest of D5 rule A

### R4.1 Method (READING and what was done)

- Rule: the path-area union exactly as tabled in `backtest-evidence.md:31-62` (first matching explicit row decides, then the ignore row, then full; groups harness / intent pipeline with `base-group-1` / KB family), re-implemented in `c_backtest.py` (`classify()`). The original scratch scripts were not committed (`backtest-evidence.md:3`), so this is a re-implementation from the written table, not a re-run of the original code.
- Interpretation choices where the table is not explicit (each a replication assumption): globs are anchored at the repository root (`Dockerfile*` and `package.json` match root files only; `**/` matches zero or more directories); a `.test.ts` under `tests/integration/` is mapped by filename substring of the matrix stems (the audit rule, READING `git show 6470992b:scripts/audit-integration-test-coverage.sh`, `find -name "*${pattern}*.test.ts"`), any `intent-resolution*.test.ts` maps to the intent-resolution unit, an unmatched test under `tests/integration/infrastructure/` maps to `infrastructure` (`backtest-evidence.md` section 3, `infrastructure` row), `copilot-provider.test.ts` (excluded from CI) maps to no job, any other unmatched path falls to full. Sensitivity: matching `Dockerfile*` anywhere, and using the full REST file lists for the 3 PRs with more than 100 files (#3, #54, #56), change no number (MEASURED, `backtest-results_docker-anywhere.json`, `backtest-results_rest-files.json`).
- Population: original = the 141 merged PRs numbered up to #166 (#166 merged 2026-11-22T05:57:46Z, the tree `6470992b` is 2026-11-22T05:57:46Z); new = the 46 merged PRs #167 to #212 (2026-11-22T06:48Z to 2026-11-28T07:58Z). "Triggers CI" = at least one changed path not matched by today's `paths-ignore` (READING `.github/workflows/ci.yml:7-13`, unchanged since 6470992b).
- After-state: the three shards are one unit (READING `openspec/specs/ai-integration-job-throughput/spec.md:146-148`), costed as 15.35 + 14.22 + 14.63 runner-minutes and 15.35 minutes of wall (the longest shard median). Cost model as the original (READING `backtest-evidence.md:105`): runner-minutes = sum of the medians of the jobs that run (build, audit, security always), wall = `max(build, audit, security)` + longest selected integration median.
- The mapping was NOT updated for files that appeared after the original backtest. New paths therefore fall to the fail-safe full class (for example `tests/integration/tools/helpers/kb-fixture-ensure.ts`, `typecheck-tests-baseline.json`, `eslint-suppressions.json`); a real rules file might classify some of them narrower. This is how the proposal's rules would behave unchanged, not how a maintained rules file would.

### R4.2 Replication check (original 88 PRs, original medians)

| Figure | Original (READING `backtest-evidence.md:117,133`) | Replicated (MEASURED, `backtest-stdout.txt`) |
|---|---:|---:|
| PRs that trigger CI | 88 | 88 |
| Reduced under rule A | 39 (44%) | 39 (44.3%) |
| Runner-minutes saved / total | 2,510.8 / 11,959 (21.0%) | 2,510.0 / 11,968 (21.0%) |
| Wall-clock saved / total | 299.8 / 3,124 (9.6%) | 299.5 / 3,124 (9.6%) |
| PRs saving over 5 wall minutes | 11 | 11 |
| Last 25 (#139 to #166): trigger / reduced / wall / run saved | 14 / 6 / 22.8 / 270.9 | 14 / 6 / 22.8 / 270.7 |

The small differences (0.3 wall, 0.8 runner-minutes, 9 total runner-minutes) are attributed to rounding: the re-implementation used the 1-decimal medians printed in `backtest-evidence.md` section 4, whose sum is 136.0, while the original used unrounded medians (sum 135.9; DERIVED 88 x 136.0 = 11,968 against 88 x 135.9 = 11,959). This attribution is an inference: the original unrounded medians are not available, so it was not tested by re-running with them. The replication is treated as faithful. Beyond the 11 PRs that skip both AI jobs, 3 more (#113, #85, #84) save 1.2 wall minutes in the original model (they select `intent-resolution` but not `intent-edge-cases`, 30.6 - 29.4).

### R4.3 Results with after-state medians (MEASURED from `c_backtest.py`; percentages DERIVED)

Full run in the model: 20.42 wall, 133.33 runner-minutes.

| Population | Trigger CI | Reduced | Skip both AI units | Runner-min saved / total (%) | Wall saved / total (%) | PRs with shorter wall: count, median saving |
|---|---:|---:|---:|---:|---:|---|
| Original 141 PRs | 88 | 39 (44.3%) | 11 | 2,460.1 / 11,733.0 (21.0%) | 128.3 / 1,797.0 (7.1%) | 11, median 15.35 |
| New 46 PRs (#167 to #212) | 17 | 5 (29.4%) | 2 | 288.2 / 2,266.6 (12.7%) | 23.4 / 347.1 (6.7%) | 2 (8.00 and 15.35) |
| All 187 PRs | 105 | 44 (41.9%) | 13 | 2,748.3 / 13,999.7 (19.6%) | 151.7 / 2,144.1 (7.1%) | 13, median 15.35 |

Distribution of wall-clock saving among the 13 PRs with a shorter critical path (all 187 PRs, after medians, MEASURED): 5.30 (1 PR, #90, kb-deduplication-reingest only), 6.92 (1, #132, base-group-1 only), 8.00 (4, harness group: #167, #143, #81, #28), 15.35 (7, no integration job: #173, #118, #103, #101, #70, #48, #21). Every other PR saves 0 wall minutes: any selection containing either AI unit keeps a 15.35-minute job (DERIVED: shard A median 15.35 is the longest integration median).

The 17 new CI-triggering PRs (MEASURED, `pr-classification.tsv`): full for 12 (#211, #208, #205, #200, #198, #195, #194, #191, #186, #183, #181, #180; first full-class path: `.github/workflows/ci.yml` x4, new `tests/integration/tools/helpers/*.ts` x3, other `src/core/*` x2, `.nsprc`, `typecheck-tests-baseline.json`, `eslint-suppressions.json`); reduced for 5: #187 KB family (5.8 runner-min saved), #175 intent pipeline + harness (29.68), #170 KB family (19.12), #167 harness (106.59, 8.00 wall), #173 no integration job (126.99, 15.35 wall).

Same new PRs costed with the ORIGINAL medians, for comparison (MEASURED): 5 reduced, 291.6 of 2,312 runner-minutes (12.6%), 53.4 wall minutes.

## R5. Decision-relevant summary

| Measure | Before (proposal) | After (measured now) | Label |
|---|---|---|---|
| Full-run wall-clock | about 35 min (median 36.2 of 10 runs; model 35.5) | median 20.92 of 19 runs (18.25 to 22.43); model 20.42 | MEASURED / DERIVED |
| Runner-minutes per run (sum of job medians) | 135.9 | 133.33 (per-run sum median 134.83) | DERIVED / MEASURED |
| Jobs per full run | 15 (12 integration) | 17 (14 integration) | MEASURED |
| Longest AI job | 30.6 (edge median), 29.4 (intent-resolution median) | per-run longest median 15.73 (13.58 to 16.78); longest job median 15.35 (shard A) | MEASURED |
| Share of CI-triggering PRs that skip both AI jobs under rule A | 11 of 88 (12.5%) | 11 of 88 (12.5%) original population; 2 of 17 (11.8%) new PRs; 13 of 105 (12.4%) all | DERIVED |
| Share of CI-triggering PRs with any reduced set | 39 of 88 (44%) | 39 of 88 (44%); 5 of 17 (29%) new; 44 of 105 (42%) all | DERIVED |
| Runner-minutes saved by rule A | about 2,500 of 11,960 (21%) | 2,460 of 11,733 (21.0%) on the same 88 PRs; 2,748 of 14,000 (19.6%) on all 105 | DERIVED |
| Wall-clock saved, PRs that skip | about 300 of 3,120 minutes (10%); 22.8 to 30.6 min per skipping PR | 128 of 1,797 (7.1%) on 88 PRs, 152 of 2,144 (7.1%) on 105; 5.3 to 15.35 min per skipping PR, median 15.35 | DERIVED |

Facts a decision needs (no recommendation):

1. Wall-clock, the proposal's headline motivation (`proposal.md:3,7`), has already fallen by about 15 minutes per full run (DERIVED 35.5 - 20.42 = 15.1 model; 36.2 - 20.92 = 15.3 measured medians) through sharding, which the proposal listed as a non-goal and a separate decision (`proposal.md:45`, `design.md:25`). Rule A's remaining wall-clock benefit is for about 12% of CI-triggering PRs, saving 5.3 to 15.35 minutes each, 7.1% of total modelled wall-clock.
2. Runner-minutes per full run are essentially unchanged (133.33 vs 135.9, DERIVED -1.9%): sharding moved cost, it did not remove it. Rule A's runner-minute saving stays about 21% on the original population and is 12.7% on the 17 PRs since 2026-11-22 (19.6% combined). Per new CI-triggering PR that is DERIVED 288.2 / 17 = 17.0 runner-minutes on average. Runner-minutes are modelled from job durations, not billing (`backtest-evidence.md:20`); whether they cost money on this repository was not checked.
3. Selecting the intent-resolution unit now costs three jobs (44.20 runner-minutes, DERIVED 15.35 + 14.22 + 14.63) instead of one (29.4), so a selection that keeps the AI jobs saves fewer runner-minutes relative to the full run than it did per job, while a selection that drops them saves more in runner-minute terms; the net on the 88 PRs is 2,460 vs 2,510.
4. Red-run noise, the proposal's second motivation (`proposal.md:8-9`): 1 failed run of 21 in the after-state (an AI shard) and 2 non-blocking `version` failures; in the 21 runs just before the cut, 2 failed runs. The 116-of-299 historical rate is dominated by older periods. Samples of 21 are too small to quantify the change.
5. Cost side (READING): 41 tasks in `tasks.md` (MEASURED `grep -c '^- \['`), across 10 groups including a separate prerequisite PR (group 8, narrowing `**/*.md`) and a separate enforce PR (group 9); new files `scripts/select-ci-jobs.js`, `.github/ci-job-rules.json`, `.github/ci-matrix.json`, unit tests and a wiring test; changed `ci.yml` (`changes` and `ci-gate` jobs, dynamic matrix, nightly `schedule`, new concurrency group), the coverage audit and docs (`proposal.md:38-41`). Running cost: one extra short `changes` job per run and one nightly full run on `main` (`proposal.md:41`). The nightly's cost and what rule A would have saved, with the derivation:
   - Nightly (DERIVED): one full run at the after-state medians is 133.33 runner-minutes; 133.33 x 7 = 933.3 runner-minutes per week (about 930).
   - Saved by rule A on the 17 new CI-triggering PRs (DERIVED from R4.3): 288.2 runner-minutes, merged between 2026-11-22T06:48Z and 2026-11-28T07:58Z (about 6 days): 288.2 / 6 = 48.0 per day, against 133.33 per night.
   - Limits. (a) The 6-day window had 17 CI-triggering PRs; the design assumes about 4.4 per week (`design.md:239`). At 4.4 per week the saving would be about 75 runner-minutes per week at the new-PR average (DERIVED 4.4 x 288.2 / 17 = 74.6) or about 123 at the original-population average (DERIVED 4.4 x 2,460.1 / 88 = 123.0), so the 6-day figure is not a weekly rate to extrapolate either way. (b) Savings begin only in enforce mode; in shadow mode the full matrix still runs (`design.md:141`, spec requirement "Shadow mode reports the selection without enforcing it"), while the nightly trigger is part of the first implementation pull request (`design.md:228`), so the nightly cost is paid from that pull request on and the saving only from the enforce flip. (c) The nightly is additional: no push run exists to replace (fact 6). (d) The cost is modelled from job durations, not billing; the rules mapping was not updated for new paths (R4.1), so the 12.7% may be understated for a maintained rules file; the sample is 17 PRs.
6. Push runs: the design always runs full on push to `main` (`design.md:121`), but there were 0 push runs in the after-state because merges carry `[skip ci]` (MEASURED: event counts; all 29 first-parent `main` commits since 2026-11-24 carry `[skip ci]`; also 66 of 66 commits since 2026-09-20; newest push run of `ci.yml` is 2026-09-12). The original 116 failures included 28 push runs (`backtest-evidence.md:10`).
7. Fail-safe drift: with the original mapping unchanged, 5 of the 12 full-class new PRs went full only because of paths that did not exist from July to November 22 (three new `tests/integration/tools/helpers/*.ts` files in #180, #181 and #186, `typecheck-tests-baseline.json` in #211, `eslint-suppressions.json` in #198), illustrating the rules-drift risk (`design.md:208`) in 6 days.
8. Design items that the speed-up changed (READING): the matrix has 14 entries and `max-parallel: 14` (`.github/workflows/ci.yml:243`), not 12 (`design.md:8`, D3); `continue-on-error` for `version` is now `ci.yml:214`, not `:203`; most `ci.yml` line citations in the change are stale. The coverage audit now parses `--batch <name>` entries (`scripts/audit-integration-test-coverage.sh:36-72`), so D3's planned switch to `jq -r '.include[].tests'` must keep that logic. The shards-as-one-unit rule is already a main-spec requirement (`openspec/specs/ai-integration-job-throughput/spec.md:146-155`) the selector must honour. D10's harness-group figure "about 12.7 wall-clock minutes instead of 35.5" becomes about 12.15 instead of 20.42 (DERIVED 5.07 + 7.08 vs 5.07 + 15.35). Open question 4 (cap AI jobs to one shard on narrow selections) now has real shards to choose from; open question 7 (harness and `--batch`) now concerns three `--batch` jobs, the shards, not one.
9. Shadow-length assumption: the design assumes about 4.4 CI-triggering PRs per week (`design.md:239`); the last 6 days had 17 (MEASURED, PRs #167 to #212 merged 2026-11-22 to 2026-11-28), so the count of 20 PRs would currently be reached in about a week, not four (DERIVED 20 / (17 / 6) = 7.1 days). The design's proposal is 20 PRs or 4 weeks, whichever is later (`design.md:239`), so at the recent rate the 4-week half of that rule would set the length of the shadow period.

## R6. What could not be verified

- The original backtest scripts are not committed; the rule was re-implemented from `backtest-evidence.md` section 2, with the interpretation choices listed in R4.1. Replication matches within rounding, but identical per-PR classification could only be checked through the published aggregates and the last-25 table (not every PR).
- Failure-miss scoring (D5 section 5.2) was not re-run for the after-state: there is only 1 failed run of a gating job, so there is nothing to score.
- The cause of the intent-resolution-b failure in 45328252116 and of the two `version` failures was not examined (logs not read).
- Billing: runner-minutes are durations, not billed minutes.
- The proposal's 116 / 79 / 74 counts could not be reproduced exactly from today's 300-run listing (it now starts 2026-07-21).
- Two further limits of the samples: N = 19 runs over 4.5 days, and 17 new CI-triggering PRs over 6 days. Both are small; neither is a rate over months.
