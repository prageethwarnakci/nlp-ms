# Staleness audit for risk-based-ci-job-selection (refresh 2026-11-28)

Audited 2026-11-28, read-only, against `main` = `origin/main` = `0e19612e` (clean). The change was authored against tree `6470992b` (design.md:3, backtest-evidence.md:3) and merged as `38b889f1` (PR #168, merged 2026-11-22T07:29:41Z per `gh api repos/prageethwarnak/nlp-ms/pulls/168`). `git log 6470992b..origin/main` has 46 commits; `git log --oneline --since=2026-11-22 origin/main` lists 44 (#170 to #212, plus #167 at 6470992b+1, merged 17:48 +1100 on 2026-11-22, before #168).

This file records facts only. It does not decide go, shrink or shelve, and it changes no claim, decision or task of the change: the original text stays as written, and dated updates in `proposal.md`, `design.md` and `tasks.md` point here. The re-measured CI numbers are in `refresh-evidence.md`.

Paths abbreviated below: P = proposal.md, D = design.md, T = tasks.md, B = backtest-evidence.md, S = specs/ci-job-selection/spec.md (all under `openspec/changes/risk-based-ci-job-selection/`); their line numbers are those of the files at `0e19612e`, before the refresh updates were added (`git show 0e19612e:<path>` reads them). `ci.yml` = `.github/workflows/ci.yml` (now 638 lines; was 561 at `6470992b`). `rit.sh` = `tests/integration/infrastructure/run-integration-tests.sh` (now 1932 lines). `audit.sh` = `scripts/audit-integration-test-coverage.sh` (now 115 lines). TPS = `openspec/specs/ai-integration-job-throughput/spec.md`.

Re-checked when this was recorded (2026-11-28, against the tree at `0e19612e` and the GitHub API; read-only). Compared with this table and found equal, by row: 1, 2, 6 to 9 and 13 (14 matrix entries at `ci.yml:247-305`, 17 jobs per run, timeout `:203`, `continue-on-error` `:214`, `fail-fast` `:218`, `max-parallel: 14` `:243`, shards `:284-289`, `needs` `:137`, `if` `:138`); 12, 14, 25 and 44 (type-check `:71-72`, unit tests `:74-75`, audit devbox run `:133`, harness call `:395`, `devbox.json:7` and `:14`); 28 and 10 (`SKIP_CNPG` lists five names at `:451` and `:567`, pod-log artifact name `:596`); 32 and 36 (`BATCH_INTENT` lists 13 files at `rit.sh:90`, `BATCH_INTENT_A|B|C` hold 4, 4 and 5 files at `:102-104`, `BATCH_ORDER` `:129`); 35, 37 and 38 (`rit.sh:1729`, `:1767`, `:1770`, `:1875`, `:1890`, `:1057`, `:1116`); 40 to 43 and conflicts 3 and 4 (`audit.sh:14`, `:20-21`, `:34`, `:36-46`, `:56`, `:60-79`, `:85`, `:90-97`; 37 integration test files, all 37 on a `BATCH_` line); 41 and conflicts 1 and 2 (`ai-integration-shards.test.ts:196-198` reads `JOB.strategy.matrix.include` from `ci.yml`, `:329-331` asserts `max-parallel >= MATRIX.length`; the audit test stubs the `yq` query at `audit-integration-test-coverage.test.ts:27`; the documented `yq` command is at `docs/integration-test-coverage.md:157`); 15, 83 and conflict 5 (TPS requirement 8 at `spec.md:97-114`, requirement 9 at `:116`, requirement 11 at `:146-155`; `openspec/specs` has 19 directories, three of them the CI capabilities named in row 83); 46 (the audit unit test exists, added by `7171ae04`, covers cases at `:103` and `:189`); 57, 64, 69 and 81 (`labeler.yml:25`, `intent-resolution.ts:2102`, `validate-kb.yml:8`, `rest-api.ts:1402`); 61 and 88 (3 repository variables, no `ci:full` label); 66, 73, 74, 76, 80 and 82 (17 prompt files, 2 partials, 11 shared prompts, 7 evaluation prompts; 13 files mention `intent-resolution-shared`; the new helpers `kb-fixture-ensure.ts`, `ai-path-guard.ts`, `gating-warning-text.ts`, `memoized-resolution.ts` are absent at `6470992b`; `kb-fixture-ensure.ts` has 5 importers; 123 `.ts` files under `src/`; `setupIntentResolutionKb` at `intent-resolution-shared.ts:102-106`; the stems at `ci.yml:251` and `:293` also match the two newer test files); 72 (`docs/integration-test-coverage.md:130`, `:149`, `:157`); 86 and 89 (branch protection HTTP 404, rulesets `[]`, run 30326858317 a failed push of 2026-07-28); 87 (20 check runs on `c8fac50a`, 14 of them `integration-test`); 90 and conflict 9 (66 of 66 commits on `main` since 2026-09-20 carry `[skip ci]`; 65 push runs of `ci.yml` in total, the newest created 2026-09-12); 92 (46 commits since `6470992b`); conflict 11 (no selector script, rules file or matrix file; no `fromJSON` or `schedule:` in `ci.yml`). Differences found, corrected in this file: row 75 (24 at `6470992b`, not 26, and 28 now), the archive `design.md` line cited three times (the State 2 paragraph is line 137, not 136), the archive `tasks.md` line of the 12-versus-13 files note (line 80, not 81), the count of changed files under `src/` and `prompts/` (6 and 1), and the grep result in conflict 11. Not re-checked: rows 33, 34 (the cancelled count), 39, 68 and 91, the file lists behind the task classification beyond reading the task texts, and whether `vitest list` works under vitest 4 (task 1.3).

Commits that moved the cited files since `6470992b` (from `git log 6470992b..origin/main -- <file>`):
- `ci.yml`: #183 `7171ae04` (shards), #194 `3e7a8592` (pod-log upload step), #195 `2b2133d7` (Type-check tests step), #208 `ab50b17c` (vitest 4).
- `rit.sh`: #167 `84d262dc`, #175, #180, #183, #186, #187, #194, #208.
- `audit.sh`: #183 only.
- `docs/integration-test-coverage.md`: #175, #183, #186, #187, #188, #208. `docs/troubleshooting.md`: #183, #187, #191, #194, #200.
- `src/` and `prompts/`: 7 files changed (`git diff --stat 6470992b origin/main -- src prompts`; 6 under `src/`, 1 under `prompts/`), one added: `src/core/safe-error-text.ts`. `prompts/intent-resolution.md` changed (12 lines).
- Not changed since `6470992b`: `.github/labeler.yml`, `.github/workflows/labeler.yml`, `stale.yml`, `scorecard.yml`, `validate-kb.yml`, `devbox.json`, `AGENTS.md`, `.github/CODEOWNERS`, `src/core/shared-prompt-loader.ts`, `src/core/providers/host-provider.ts`, `tests/integration/tools/helpers/intent-resolution-shared.ts`, `src/core/platform-utils.ts`.

Old-to-new `ci.yml` line map used below (old lines read with `git show 6470992b:.github/workflows/ci.yml`, new lines read on `main`):

| Content | Old | Now |
|---|---|---|
| triggers / paths-ignore / dispatch / concurrency / permissions | 3-23, 8, 17, 23, 25-27, 30 | unchanged |
| `build` job | 33-111 | 33-114 |
| Type-check tests step (new, #195) | none | 71-72 |
| unit tests | 71-72 | 74-75 |
| secrets check | 74-84 | 77-87 |
| image build | 86-95 | 89-98 |
| upload images (`if` at) | 97-105 (98) | 100-108 (101) |
| fork notice | 107-111 | 110-114 |
| `audit-test-coverage` (devbox run at) | 113-130 (130) | 116-133 (133) |
| `integration-test` job | 132-530 | 135-607 |
| `needs` / job `if` | 134 / 135 | 137 / 138 |
| job comment block | 132-192 | 140-202 |
| job timeout | 192 (`intent-resolution` 240) | 203 (`intent-resolution-a|b|c` 240) |
| `continue-on-error` (version) | 203 | 214 |
| `fail-fast` | 207 | 218 |
| OPENAI_API_KEY incident comment | 208-224 | 224-236 |
| `max-parallel` | 226 (12) | 243 (14) |
| matrix `include` | 227-270 (12 entries) | 244-313 (14 entries at 247-305) |
| `--batch intent` entry | 254 | gone; shards at 284-289 |
| disk-pressure comment | 282-296 | 317-333 |
| run step `continue-on-error` / harness call | 356 / 358 | 393 / 395 |
| SKIP_PROMETHEUS/KYVERNO, SKIP_CNPG (initial) | 395-396, 406 | 439-440, 451 |
| `AI_PROVIDER_KEY` (initial step) | 412 | 457 |
| git-token comment | 417-419 | 462-465 |
| rerun step | 428-530 | 473-575 |
| rerun grep of `integration-full.log` | 500 | 545 |
| rerun timeout 60 | 517 | 562 |
| rerun SKIP_* | 520-522 | 565-567 |
| pod-log upload + warn steps (new, #194) | none | 577-607 |
| `security` job | 532-561 | 609-638 |

## 1. Claim table

Row counts (92 rows): STALE 59, STILL TRUE 28, NOT VERIFIED 4, figures-predate-the-speed-up 1 (row 3; rows 2 and 33 also carry pre-speed-up figures). Rows with two statuses are counted under the status of the claim as it reads today in the present tense: rows 4 and 44 as STALE, rows 5, 31 and 34 as STILL TRUE. The first draft of this audit counted 58, 28, 5 and 1; row 75 moved from NOT VERIFIED to STALE when its count was reproduced (see row 75). Many STALE rows are line-number drift only (the behaviour cited is unchanged); the substantive STALE rows are 1, 2, 4, 6, 8, 9, 14, 15, 26, 28-30, 32, 35, 40, 41, 43, 46, 72-74, 79, 80, 82, 83, 85, 90.

Status key: STALE = contradicted by the current tree or GitHub; STILL TRUE = verified now; NOT VERIFIED = not re-checked or not checkable read-only. "Figures predate the speed-up" = a measured number from before PR #183/#180 (not recomputed in this file; `refresh-evidence.md` re-measures the CI figures).

### 1a. Job counts, names, matrix shape

| # | Location | Stale claim (quote) | Current fact | Status | Proposed minimal rewrite |
|---|---|---|---|---|---|
| 1 | P:3 | "`build`, `audit-test-coverage`, `security` and 12 integration jobs (`.github/workflows/ci.yml:33-561`, matrix at `:227-270`)" | 14 integration entries, `ci.yml:247-305`; jobs span `ci.yml:33-638`; `max-parallel: 14` at `:243` | STALE | "... and 14 integration jobs (`ci.yml:33-638`, matrix at `:244-313`)" |
| 2 | P:7 | "The sum of the 15 job medians is 135.9 runner-minutes" | A full run has 17 jobs: `gh api .../actions/runs/46116548452/jobs` total_count 17 (build, audit, security + 14 integration) | STALE (count); figures predate the speed-up | "17 jobs"; re-measured sum is 133.33 (`refresh-evidence.md` R2.2) |
| 3 | P:3, P:7, B:85-105, D:84, D:106, D:169 | per-job medians (`intent-edge-cases` 30.6, `intent-resolution` 29.4, others) and 35.5 wall-clock / 135.9 runner-minutes, 32.0-140.0 run span | `intent-resolution` no longer exists; `docs/integration-test-coverage.md:130` lists shard times of about 12.8-13.8 min; archive tasks.md:83 records 18-21 min workflow wall-clock | figures predate the speed-up | Replace with re-measured table keyed by the 17 current job names |
| 4 | P:3, P:8, P:9, B:29, B:75, B:90, B:161-199 | "`intent-resolution`" as one job | Matrix has `intent-resolution-a|b|c` (`ci.yml:284-289`) and no `intent-resolution` entry; check names `integration-test (intent-resolution-a)` etc. on commit `c8fac50a` (`gh api .../commits/c8fac50a/check-runs`) | STALE for present-tense uses; STILL TRUE as history (B:161-199 describe past runs) | Present tense: "the three `intent-resolution-a|b|c` shard jobs"; keep historical rows, add "(pre-#183 single job)" |
| 5 | P:26 | "No existing check name changes: integration legs keep the name `integration-test (<name>)`." | Pattern unchanged (`ci.yml:136`); the one name `integration-test (intent-resolution)` was already replaced by three by #183 (archive design D9, `openspec/changes/archive/2026-11-28-speed-up-ai-integration-jobs/design.md:139`) | STILL TRUE (as a statement about this change) | Add: "the current names are the 14 at `ci.yml:247-305`" |
| 6 | D:8 | "`timeout-minutes` 240 for `intent-resolution` and 180 otherwise (`:192`)" | 240 for the three shards, 180 otherwise, `ci.yml:203` | STALE | "240 for `intent-resolution-a|b|c` ... (`:203`)" |
| 7 | D:8 | "`continue-on-error` only for `version` (`:203`)" | `ci.yml:214` | STALE (line) | `:214` |
| 8 | D:8 | "`fail-fast: false`, `max-parallel: 12` (`:207`, `:226`)" | `fail-fast` `ci.yml:218`; `max-parallel: 14` `ci.yml:243` | STALE | "`max-parallel: 14` (`:218`, `:243`)" |
| 9 | D:8 | "The matrix is 12 `include` entries with `name` and `tests` (`:227-270`): ... `intent-resolution` (`--batch intent`, `:254`) ..." | 14 entries (`ci.yml:247-305`); `intent-resolution-a|b|c` with `tests: --batch intent-a|b|c` (`:284-289`) | STALE | List the 14 names; "`intent-resolution-a|b|c` (`--batch intent-a|b|c`, `:284-289`)" |
| 10 | D:8 | "Entry names also drive `SKIP_PROMETHEUS`/`SKIP_KYVERNO` (`:395-396`) and `SKIP_CNPG` (`:406`)" | `ci.yml:439-440`, `:451` (initial), `:565-567` (rerun); SKIP_CNPG lists 5 names now | STALE (lines) | `:439-440`, `:451`, `:565-567`; add "and the pod-log artifact name (`:596`)" |
| 11 | D:8 | "The run step is `continue-on-error` (`:356`) and the rerun step re-runs one failed file once (`:428-530`)" | `ci.yml:393`; rerun step `:473-575` | STALE (lines) | `:393`, `:473-575` |
| 12 | D:7 | "`build` (`:33-111`: ... unit tests at `:71-72`, secrets check at `:74-84` ..., image build at `:86-95`, upload ... `:97-105`, fork notice at `:107-111`); `audit-test-coverage` (`:113-130`); `integration-test` (`:132-530`); `security` (`:532-561`)" | See line map: `:33-114`, type-check `:71-72`, unit `:74-75`, secrets `:77-87`, image `:89-98`, upload `:100-108`, fork `:110-114`, audit `:116-133`, integration `:135-607`, security `:609-638` | STALE (lines); build also now type-checks tests (`ci.yml:71-72`) | Replace line numbers; add "type-check of tests" to the build step list |
| 13 | D:8 | "`needs: [build, audit-test-coverage]` (`:134`), runs only when `secrets-available` is `true` (`:135`" | `ci.yml:137`, `:138` | STALE (lines) | `:137`, `:138` |
| 14 | D:10 | "Every job runs `.../run-integration-tests.sh` (`ci.yml:358`); only `intent-resolution` uses `--batch` (`:254`...)" | Harness call `ci.yml:395`; three shard jobs use `--batch` (`ci.yml:284-289`) | STALE | "(`ci.yml:395`); only the three `intent-resolution-a|b|c` shards use `--batch` (`:284-289`)" |
| 15 | D:56 | "Move the 12 `include` entries ... keeps `fail-fast: false`, `max-parallel: 12`" | 14 entries; `max-parallel` must be at least the matrix size (TPS:98, TPS:108-110; `tests/unit/ci/ai-integration-shards.test.ts:329-331`) | STALE | "Move the 14 entries ... keeps `max-parallel` at or above the entry count (14)" |
| 16 | D:60 | "rerun step (`ci.yml:428-530`) ... log (`./tmp/integration-full.log`, `:500`) ... `SKIP_*` ... (`:520-522`) ... 60-minute rerun budget (`:517`)" | `:473-575`, `:545`, `:565-567`, `:562` | STALE (lines); behaviour STILL TRUE | Update the four line numbers |
| 17 | D:62 | "incident comments at `ci.yml:229-279` and `:132-192`" | Matrix comments now `ci.yml:246-313` (incl. shard comments `:258-283`), job comments `:140-202` | STALE | `:246-313` and `:140-202` |
| 18 | D:219, T:22 (3.5) | "the incident comments in `ci.yml:229-279`" | `ci.yml:246-313` | STALE | `:246-313` |
| 19 | P:45 | "the rerun step (`ci.yml:428-530`)" | `ci.yml:473-575` | STALE (lines) | `:473-575` |
| 20 | D:109 | "invalid `OPENAI_API_KEY` day described at `ci.yml:208-224` and the disk-pressure regression at `ci.yml:282-296`" | `ci.yml:224-236` and `:317-333` | STALE (lines) | Update |
| 21 | B:171, B:183 | "documented at `ci.yml:208-224`" | `ci.yml:224-236` | STALE (lines) | Update |
| 22 | B:193 | "disk-pressure regression, `ci.yml:282-296`" | `ci.yml:317-333` | STALE (lines) | Update |
| 23 | B:29, D:157, T:29 (4.4) | "`continue-on-error` (`ci.yml:203`)" | `ci.yml:214` | STALE (lines) | `:214` |
| 24 | B:41, B:66 | "`ci.yml:86-95` builds the images from the whole tree" | `ci.yml:89-98` | STALE (lines) | `:89-98` |
| 25 | B:44 | "every job runs `run-integration-tests.sh` (`ci.yml:358`)" | `ci.yml:395` | STALE (lines) | `:395` |
| 26 | B:46 | "matrix `ci.yml:229-270`"; rule "the job whose `tests:` stem is a substring of the file name" | Matrix `ci.yml:247-305`; shard entries carry no stem (`tests: --batch intent-a` etc.), so the substring rule maps no intent-resolution file to any job; `audit.sh:48-79` now resolves `--batch` to `BATCH_<NAME>` files | STALE | "`ci.yml:247-305`; for `--batch` entries the files are the `BATCH_<NAME>` line's files (`audit.sh:36-46`), and any intent-resolution file selects all three shards (TPS:146-151)" |
| 27 | B:47 | "unit tests run in `build` (`ci.yml:71-72`)" | `ci.yml:74-75` (and `tests/**` is also linted and type-checked: `package.json:59`, `ci.yml:71-72`) | STALE (lines) | `:74-75` |
| 28 | B:60, D:169 | "`SKIP_CNPG` off only for `audit-trail-e2e`, `intent-resolution`, `intent-edge-cases`; `ci.yml:395-406`" | Off for `audit-trail-e2e`, `intent-resolution-a|b|c`, `intent-edge-cases` (`ci.yml:451`, `:567`); range now `:439-451` | STALE | Name the five jobs; `:439-451` |
| 29 | B:61 | "intent pipeline = `intent-resolution`, `intent-edge-cases`, `spec`, `audit-trail-e2e`, `base-group-2`, `base-group-1`" (6 jobs) | Must name `intent-resolution-a|b|c` as one unit (TPS:147); 8 jobs | STALE | Replace `intent-resolution` with the three shards; "8 jobs" |
| 30 | B:62 | "KB family = every integration job except `version`, `infrastructure`, `mcp-client-auth` (9 jobs, both AI jobs included)" | 14 - 3 = 11 jobs, including all three shards and the edge job | STALE (count) | "(11 jobs, the three shards and `intent-edge-cases` included)" |
| 31 | B:237, B:242, B:246, B:249, B:250 | "intent pipeline (6 jobs...)", "KB family (9 jobs...)" | Historical selection counts against the 12-entry matrix | STILL TRUE as history | Add "(12-entry matrix)" or recount as 8 / 11 |
| 32 | B:75 | "`intent-resolution` / `--batch intent` (11 files)" | `BATCH_INTENT` lists 13 files (`rit.sh:90`, counted by `grep -o`); shards A 4, B 4, C 5 (`rit.sh:102-104`) | STALE | "`intent-resolution-a|b|c` / `--batch intent-a|b|c` (13 files: 4 + 4 + 5)" |
| 33 | B:12 et seq. | "300 runs listed ... 82 success, 116 failure, 101 cancelled" (also P:8) | Historical, 2026-07-17 to 2026-11-22 | NOT VERIFIED (not re-queried; figures predate the speed-up) | Leave as dated history |
| 34 | D:6 | "Of the 65 `push` runs in the history, 21 were cancelled" | `gh api .../workflows/ci.yml/runs?event=push` total_count 65, newest 2026-09-12 | STILL TRUE (total); cancelled count NOT VERIFIED | none |

### 1b. Harness and audit citations

| # | Location | Stale claim (quote) | Current fact | Status | Proposed minimal rewrite |
|---|---|---|---|---|---|
| 35 | P:10 | "The two shell test brackets ... sit in the `--rerun-failed` branch (`:1473-1510` ...) and in the end-of-run exit-code check (`:1617` ...)" | Those two brackets were changed by PR #167 (`84d262dc`, merged before #168); the rerun branch is now `rit.sh:1729-1770` (bracket at `:1767`), the exit-code check `rit.sh:1875` | STALE (lines; the motivating fix is already merged) | "The two shell test brackets that motivated this change (fixed by PR #167) sit in the `--rerun-failed` branch (`rit.sh:1729-1770`) and the end-of-run check (`:1875`)" |
| 36 | D:10 | "batch definitions at `run-integration-tests.sh:77-103`" | `rit.sh:69-129` (BATCH_ lines `:86-127`, `BATCH_ORDER` `:129`); three new lines `BATCH_INTENT_A|B|C` `:102-104`, not in `BATCH_ORDER` | STALE | `:69-129` |
| 37 | D:10 | "The `--rerun-failed` branch is `:1473-1510`, the end-of-run exit-code check `:1617`, the cluster-keep decision `:1627`" | `rit.sh:1729-1770`, `:1875`, `:1890` | STALE (lines) | Update |
| 38 | B:45 | "the stubs back the dispatch tests (`run-integration-tests.sh:801-860`)" | Stub deploy now `rit.sh:1057-1116` | STALE (lines) | `:1057-1116` |
| 39 | B:73 | "`infrastructure` ... (the filter is a substring of the path, so the other files under `tests/integration/infrastructure/` very likely run here too, not verified)" | `ci.yml:255` still `tests: infrastructure`; `audit.sh:82` uses `find -name "*${pattern}*.test.ts"` (basename match, so the audit credits only `infrastructure.test.ts`); what vitest runs was not checked | NOT VERIFIED | Keep as task 1.3 |
| 40 | D:9 | "`yq '.jobs.integration-test.strategy.matrix.include[].tests' .github/workflows/ci.yml` (`:37-42`), then expands each stem ... local batches (`:27-30`) and the exclusions (`:20-22`)" | The `yq` call is now `audit.sh:56`; stems and `--batch <name>` tokens are split at `:60-79`; `--batch` resolves to `BATCH_<NAME>` files via `files_of_batch` `:36-46`; unknown batch fails `:90-97`; local batches `:34`; exclusions `:20-21` | STALE | Cite `:56`, `:36-46`, `:60-79`, `:34`, `:20-21` and describe the `--batch` resolution |
| 41 | D:9 | "A grep ... found no other reader" of the matrix | Readers now: `audit.sh:56`, `tests/unit/ci/ai-integration-shards.test.ts:196-198` (parses `ci.yml` with js-yaml, reads `JOB.strategy.matrix.include`), `tests/unit/ci/audit-integration-test-coverage.test.ts:27` (yq stub keyed on the ci.yml query), `docs/integration-test-coverage.md:157` (documented `yq` command); found with `git grep -n -E "matrix\.include|strategy\.matrix|matrix: \{ include"` | STALE | List the four readers |
| 42 | D:56, D:58, T:4 (1.2), T:18 (3.1) | "`scripts/audit-integration-test-coverage.sh:37`" | `audit.sh:56` | STALE (line) | `:56` |
| 43 | D:58, B:21 | "with `matrix: ${{ fromJSON(...) }}`, `yq` at `...:37` returns nothing ..., no stem expands to a file, and every integration test file is reported as orphaned" | `audit.sh:85` unions all `BATCH_*` files into `covered`; all 37 integration test files appear on a `BATCH_` line (computed: `find tests/integration -name '*.test.ts'` = 37, files on `^BATCH_` lines = 37, difference empty); at `6470992b` likewise 33 of 33. So an empty matrix read would not orphan any file. What yq actually prints or exits with for a string-valued `matrix` under `set -euo pipefail` (`audit.sh:14`) is not known (yq was not on PATH where this was checked: `command -v yq` empty) | STALE (orphan prediction contradicted by script logic); yq behaviour NOT VERIFIED | "With a `fromJSON` matrix the `yq` read at `:56` no longer sees the entries; because every file is also on a `BATCH_` line the audit would still pass (it would silently stop checking the matrix), unless `yq` errors under `set -e`; task 1.2 establishes which" |
| 44 | D:56 | "`jq` is in `devbox.json`, the audit job runs under devbox, `ci.yml:130`" | `devbox.json:14` (`jq@1.8.1`), `:7` (`yq-go@4.53.2`); devbox run at `ci.yml:133` | STILL TRUE (jq); STALE (line) | `ci.yml:133` |
| 45 | B:21, D:58 | "`yq` is not installed on this machine" | `command -v yq` returns nothing; `/usr/bin/jq` present | STILL TRUE | none |
| 46 | T:14 (2.4), P:38 | "Write `tests/unit/scripts/audit-integration-test-coverage.test.ts` ... verify ... fails ... (the script still calls `yq` on `ci.yml`)" | An audit unit test already exists at `tests/unit/ci/audit-integration-test-coverage.test.ts` (added by `7171ae04`, 2026-11-24), runs the real script in a temp tree with a `yq` stub (`:27-39`), covers covered/orphan/`--batch` cases (`:103-189`) | STALE | "Extend `tests/unit/ci/audit-integration-test-coverage.test.ts` (replace the yq stub with the matrix file)" |

### 1c. Other repository citations

| # | Location | Stale claim (quote) | Current fact | Status | Proposed minimal rewrite |
|---|---|---|---|---|---|
| 47 | P:22, D:183, B:226 | "`**/*.md` is path-ignored (`.github/workflows/ci.yml:8`, `:17`)" | `ci.yml:8`, `:17` | STILL TRUE | none |
| 48 | D:5 | triggers, `paths-ignore` list, `workflow_dispatch` (`ci.yml:3-23`), no `schedule`, `read-all` (`:30`) | Same, `ci.yml:3-30` | STILL TRUE | none |
| 49 | P:8, D:6, D:125, D:131 | concurrency `ci.yml:25-27`, `:26`, `:27`; types `[opened, synchronize, reopened]` `ci.yml:5` | Same | STILL TRUE | none |
| 50 | D:36 | "pinned by commit SHA (for example `ci.yml:43`, `:52`, `:61`)" | Same lines | STILL TRUE | none |
| 51 | D:152 | "`secrets-available` (the `build` job's output, `ci.yml:39`)" | `ci.yml:39` | STILL TRUE | none |
| 52 | D:137, D:161 | "secrets are unavailable (`ci.yml:98`, `:107-111`, `:135`)", "(`ci.yml:107-111`, `:135`)" | `ci.yml:101`, `:110-114`, `:138` | STALE (lines) | Update |
| 53 | D:123 | "`AI_PROVIDER_KEY`, `ci.yml:412`" | `ci.yml:457` (also `:80`, `:571`) | STALE (line) | `:457` |
| 54 | B:73 | "secrets non-empty (`ci.yml:417-419`)" | `ci.yml:462-465` | STALE (lines) | Update |
| 55 | B:55 | "these patterns also skip the workflow ... `ci.yml:7-13`" | `ci.yml:7-13` | STILL TRUE | none |
| 56 | D:194, D:218, T:43 (6.2) | "`ci.yml:23`; `AGENTS.md:488`" | `ci.yml:23` `workflow_dispatch:`; `AGENTS.md:488` is "Running Integration Tests via CI" | STILL TRUE | none |
| 57 | D:13, D:137 | "`labeler.yml` ... `sync-labels: true` (`:7-8`, `:24`)", "(`labeler.yml:24`)" | `.github/workflows/labeler.yml:7-8` trigger; `:24` is `configuration-path`, `sync-labels: true` is `:25` (file unchanged since `6470992b`, so off by one at authoring) | STALE (line) | `:25` |
| 58 | D:13 | `.github/labeler.yml` defines `documentation`, `source`, `tests`, `ci-cd`, `infrastructure` and more, not `ci:full` | Labels at `.github/labeler.yml:5,13,19,27,36,49,58` (also `dependencies`, `config`); no `ci:full` | STILL TRUE | none |
| 59 | D:13 | "`test-fork-pr.yml` is manual (`workflow_dispatch`, `:9-14`)" | `on: workflow_dispatch` with `pr_number` input at `test-fork-pr.yml:9-15` (#195 touched the file) | STILL TRUE (approx. lines) | `:9-15` |
| 60 | D:13, D:123, D:238 | "`stale.yml` ... (`:12`)", "`scorecard.yml` ... (`:23`)" | `stale.yml:12` `cron: '0 0 * * *'`; `scorecard.yml:23` `cron: '30 1 * * 6'` | STILL TRUE | none |
| 61 | D:13 | "Repository variables today: `AI_MODEL`, `AI_PROVIDER`, `AI_PROVIDER_BASE_URL`" | `gh api repos/prageethwarnak/nlp-ms/actions/variables` returns exactly these 3; no `CI_SELECTION_MODE` or `CI_FORCE_FULL` | STILL TRUE | none |
| 62 | D:14 | "`validate-kb-frontmatter.ts` (run by `npx tsx`, `package.json:27`) and `check-codex-reviews.sh`" as the script conventions | Still true (`package.json:27`); a newer precedent exists: `scripts/check-test-types.js`, standard library only (`require('node:fs')` etc. at `:48-50`), run by `node` (`package.json:63`, `ci.yml:72`), tested in `tests/unit/ci/check-test-types.test.ts` | STILL TRUE, incomplete | Add `check-test-types.js` as the closest precedent for D1 (plain Node, no install) and note CI tests live in `tests/unit/ci/` |
| 63 | D:14 | `workflow-run-step-injection.test.ts` parses every workflow with `js-yaml` and fails on direct `github.*`/`inputs.*` | `tests/unit/ci/workflow-run-step-injection.test.ts:7-12`, `:54` | STILL TRUE | none |
| 64 | D:187, B:39 | "`loadPrompt` (`src/core/shared-prompt-loader.ts:66-81`) from `operation-classifier-ai.ts:47`, `intent-resolution.ts:2089`, `knowledge-ask.ts:227`, `knowledge-rerank.ts:93` and `capabilities.ts:186`" | `shared-prompt-loader.ts:66` `export function loadPrompt(`; callers `operation-classifier-ai.ts:47`, `intent-resolution.ts:2102`, `knowledge-ask.ts:227`, `knowledge-rerank.ts:93`, `core/capabilities.ts:186` | STALE (one line: 2089 -> 2102) | `intent-resolution.ts:2102` |
| 65 | D:187 | "`loadPromptFile` for `prompts/host-tools.md` (`src/core/providers/host-provider.ts:255-265`)" | `host-tools.md` at `:263`, `loadPromptFile(...)` at `:265` | STILL TRUE | none |
| 66 | D:187, D:188, D:190 | "17 files plus 2 in `prompts/partials/`", "`shared-prompts/**` ... 11 files", "`src/evaluation/prompts/*.md` (7 files" | `find prompts -maxdepth 1 -type f` 17; `prompts/partials` 2; `shared-prompts` 11; `src/evaluation/prompts` 7 | STILL TRUE | none |
| 67 | D:189 | "`ingestKbData` (`tests/integration/tools/helpers/intent-resolution-shared.ts:62-82`)" | `ingestKbData` starts `:60` (file unchanged since `6470992b`); KB base path `:61` | STILL TRUE (approx.) | `:60-82` |
| 68 | D:189 | "mentioned by 10 integration test files" | Method not reproducible exactly | NOT VERIFIED | task 8.1 repeats it |
| 69 | D:189 | "`validate-kb.yml` already runs on `examples/knowledgebase/im/**` (`validate-kb.yml:9`)" | That path is `validate-kb.yml:8` (and `:14` for push); `:9` is `scripts/validate-kb-frontmatter.ts`; file unchanged since `6470992b` | STALE (line) | `:8` |
| 70 | D:210 | "`CODEOWNERS` has a single owner (`* @prageethw`)" | `.github/CODEOWNERS` line `* @prageethw` | STILL TRUE | none |
| 71 | D:142, T:37 (5.4) | `docs/troubleshooting.md`'s CI Failure Triage | `docs/troubleshooting.md:3` `## CI Failure Triage` | STILL TRUE | none |
| 72 | P:39, T:42 (6.1) | `docs/integration-test-coverage.md` to be updated with the matrix, "the 12 entries" | Doc already documents the 14-entry matrix, the shards, the name-keyed settings table and the `yq` read (`docs/integration-test-coverage.md:149-240`, `:157`, `:212`) | STALE (count, and part of the content is already there) | "the 14 entries"; update the existing CI matrix section rather than add one |
| 73 | B:43 | "`tests/integration/tools/helpers/intent-resolution-shared.ts` -> `base-group-2`, `intent-resolution` ... imported by `dispatch-class-trust.test.ts` and the 10 `intent-resolution-N.test.ts` files" | Imported by `dispatch-class-trust` plus 12 intent-resolution files (the 10 numbered, `-location-gate-messages`, `-gating-warning-messages`; `git grep -l intent-resolution-shared`); selection must be `base-group-2` + all three shards | STALE | "`base-group-2`, `intent-resolution-a|b|c` ... and 12 intent-resolution files" |
| 74 | B:41-56 (rules table) | No row for the newer helpers | New since `6470992b`: `tests/integration/tools/helpers/kb-fixture-ensure.ts` (#180; imported by both edge files, `domain-ambiguity-override-gate`, `-gating-warning-messages`, `kb-reingest-fixture-ensure`), `ai-path-guard.ts` (#181), `gating-warning-text.ts` and `memoized-resolution.ts` (#186). Under the stated precedence they match no row, so they select full | STALE (incomplete) | Add rows, or accept "unmatched = full" explicitly |
| 75 | B:41 | "`tests/integration/helpers/test-base.ts` is imported by 24 test files" | `git grep -l helpers/test-base -- 'tests/integration/*.test.ts'` gives 24 at `6470992b` (the original count reproduces) and 28 now; the 4 extra files are the integration test files added since (`intent-resolution-gating-warning-messages`, `intent-resolution-location-gate-messages`, `kb-reingest-fixture-ensure`, `manage-knowledge-failed-ingest-job`) | STALE (count) | "28 test files" |
| 76 | B:66, B:83 | "static import graph of `src/` (122 `.ts` files ...)" | `find src -name '*.ts'` = 123 (`src/core/safe-error-text.ts` added) | STALE (count) | Re-run the graph (task 1.1) |
| 77 | B:47 | "`getScriptsDir()` (`src/core/platform-utils.ts:16`) has no caller" | `platform-utils.ts:16`; `grep -rn getScriptsDir src` finds no other file | STILL TRUE | none |
| 78 | B:50 | "`dispatch-intent.ts:24` imports `intent-resolution.ts`, and 6 intent-resolution files, `domain-ambiguity-override-gate`, `spec` and `audit-trail-e2e` all call `/api/v1/nlp/dispatches`" | `dispatch-intent.ts:24` import STILL TRUE; `DISPATCH_URL` users: intent-resolution-3,4,6,7,8,9 (6 files, spread over shards A, B, C), `domain-ambiguity-override-gate`, `spec-authoring-end-to-end`, `audit-trail-e2e`, plus `dispatch-class-trust`, `dispatch-rest-envelope` | STILL TRUE | none |
| 79 | D:11 | "Dispatch endpoints are called from 5 jobs (`base-group-2`, `intent-resolution`, `intent-edge-cases`, `spec`, `audit-trail-e2e` ...)" | 7 jobs now: `base-group-2`, `intent-resolution-a`, `-b`, `-c`, `intent-edge-cases`, `spec`, `audit-trail-e2e` (row 78) | STALE | "7 jobs (... the three shards ...)" |
| 80 | D:11, B:51 | "KB ingest is exercised by the AI jobs through `setupIntentResolutionKb`" | True for the shards (`intent-resolution-shared.ts:102-106`); the edge job's files use `kb-fixture-ensure.ts` instead (row 74; TPS:8-45) | STALE (partial) | "... through `setupIntentResolutionKb` (shards) and `kb-fixture-ensure.ts` (edge job)" |
| 81 | B:77 | "`rest-api.ts:1400` (`parseBooleanEnv`)" | `src/interfaces/rest-api.ts:1402` | STALE (line) | `:1402` |
| 82 | B:71, B:77 | `base-group-1` stems `manage-knowledge`, `auth-rejection`; `kb-deduplication-reingest` stems | Same stems (`ci.yml:251`, `:293`), but they now also match `manage-knowledge-failed-ingest-job.test.ts` (#187) and `kb-reingest-fixture-ensure.test.ts` (#180) by substring | STALE (file sets grew) | Add the two files to the coupling rows |
| 83 | P:34 | "openspec/specs/ has 13 capabilities and none covers CI behaviour" | `ls openspec/specs` = 19; three cover CI behaviour: `ai-integration-job-throughput`, `ci-failure-diagnostics`, `test-code-static-checks` | STALE | "19 capabilities; `ai-integration-job-throughput` constrains job selection (requirement 'The shards are one coverage unit for job selection', TPS:146-155)" |
| 84 | S:131 | "The build job (lint, build, unit tests, image build)" | Build also type-checks tests (`ci.yml:71-72`) and lints `src/` and `tests/` (`package.json:59`) | STALE (incomplete) | "(lint, build, test type-check, unit tests, image build)" |
| 85 | S:73-75 | "neither `intent-resolution` nor `intent-edge-cases` is selected" | Job is now three shards | STALE | "none of `intent-resolution-a|b|c` nor `intent-edge-cases` is selected" |

### 1d. GitHub facts (branch protection, rulesets, variables, labels, checks, runs)

| # | Location | Stale claim (quote) | Current fact | Status | Proposed minimal rewrite |
|---|---|---|---|---|---|
| 86 | P:11, D:12, D:165 | "`main` has no branch protection (... HTTP 404 ...) and no rulesets (`[]`)" | `gh api .../branches/main/protection` -> 404 "Branch not protected"; `gh api .../rulesets` -> `[]` (2026-11-28) | STILL TRUE | none |
| 87 | D:12, P:46 | checks on a PR commit are the workflow's jobs plus `SonarCloud Code Analysis` (sonarqubecloud), `Kody Code Review` (kody-ai) and `labeler` | Commit `c8fac50a` check-runs: 17 workflow jobs, `SonarCloud Code Analysis` (sonarqubecloud), `Kody Code Review` (kody-ai), `labeler` (github-actions, from labeler.yml) | STILL TRUE (labeler is a workflow, not a separate app) | "... and the `labeler` workflow's job" |
| 88 | D:7, T:28 (4.3) | `ci:full` label does not exist yet | `gh api .../labels` has no `ci:full` | STILL TRUE | none |
| 89 | P:9 | "run 30326858317, a push of a 3-line `.gitignore` edit to `main` (2026-07-28)... failed" | `gh api .../actions/runs/30326858317`: push, failure, 2026-07-28T03:46:32Z, "chore: gitignore graphify-out/" | STILL TRUE | none |
| 90 | D:121, S:96-101, P:20 | "push to `main`" as an always-full trigger and backstop; B:137 "the always-full push trigger would still catch them after merge" | Newest `ci.yml` push run is 2026-09-12 (`gh api .../workflows/ci.yml/runs?event=push`); every one of the 66 commits on `main` since 2026-09-20 carries `[skip ci]` (`git log --since=2026-09-20 origin/main`, 0 without it). Why there was no push run for the non-`[skip ci]` commits of 2026-09-14 to 09-19 was not established | STALE as a practical backstop (the trigger exists but has not fired since 2026-09-12) | State that merges use `[skip ci]`, so the nightly is the only main-branch full run |
| 91 | P:11, B:3 etc. | PR, run and SHA history (#160, #165, #149, runs 44842902900, 29842880326, ...) | Not re-queried except row 89; PRs #168, #183, #187, #208, #211, #212 verified merged with squashes `38b889f1`, `7171ae04`, `64845734`, `ab50b17c`, `0e19612e`, `8aadc705` | NOT VERIFIED (historical rows other than 89) | none |
| 92 | D:3, B:3 | "Current state of the pipeline, from the tree at `6470992b`" | 46 commits later (`git log 6470992b..origin/main`) | STALE | "from the tree at `<refresh sha>`" |

## 2. Conflicts with what is now on main

1. **D3 matrix file vs the shard guard test.** D:56 moves the matrix to `.github/ci-matrix.json` and makes `ci.yml` read `fromJSON(needs.changes.outputs.matrix)`. `tests/unit/ci/ai-integration-shards.test.ts:196-198` parses `ci.yml` and reads `JOB.strategy.matrix.include`; its matrix tests (`:316-331`: exactly the three shards, no `--batch intent`, `max-parallel >= MATRIX.length`) would read `undefined` after the move. TPS:72 and TPS:98 require those automated checks to exist. The change's tasks (T:13, T:18) never mention this file. Either D3 must also rewrite the shard guard to read the JSON (the speed-up change already planned that variant: archive design.md:137, "the guard test parses the JSON for entries and `ci.yml` only for the name-keyed conditions and `max-parallel`"), or D3 is dropped.
2. **D3 `max-parallel: 12` vs TPS requirement 8.** D:56 keeps `max-parallel: 12`; TPS:98 and TPS:108-110 require the limit to be at least the number of entries; `ci.yml:243` is 14 and `ai-integration-shards.test.ts:329-331` enforces it.
3. **D3 audit switch vs the audit already changed by #183.** D:56 and T:18 replace `yq` at line 37 with `jq -r '.include[].tests'`. The audit now does more than read stems: it splits each `tests:` value into stems and `--batch <name>` tokens (`audit.sh:60-79`), resolves names to `BATCH_<NAME>` lines (`:36-46`) and fails on unknown names (`:90-97`), which TPS:117 (requirement 9) mandates. A `jq` reader must feed the same loop; replacing line 56 only is enough, but the audit test (`tests/unit/ci/audit-integration-test-coverage.test.ts:27-39`) stubs `yq` with the `ci.yml` query and must change in the same PR. T:14 (2.4) would create a second audit test in `tests/unit/scripts/`, duplicating the existing one in `tests/unit/ci/` (the speed-up change anticipated extending, not duplicating: archive design.md:137).
4. **D3's stated reason is weaker than written.** D:58 says the audit "would otherwise break" with every file orphaned. Every integration test file is on a `BATCH_` line (37 of 37), and `audit.sh:85` unions them, so the likely result is a silent pass (the matrix check quietly disappears) or a `yq` error, not an orphan list (row 43). The single-source argument still holds (the selector, the shard guard, the audit and the doc each read the matrix), but the "break" claim needs to be re-derived in task 1.2.
5. **TPS requirement 11 ("The shards are one coverage unit for job selection", TPS:146-155) vs the change's rules.** (a) B:46's per-file rule ("the job whose `tests:` stem is a substring of the file name") gives no job for an intent-resolution file, and a natural fix (look up which `BATCH_INTENT_X` holds the file) would select one shard, which requirement 11 forbids. The rules must map every intent-resolution file, `intent-resolution-shared.ts` and anything that selected `intent-resolution` to all three shards. (b) The spec delta has no requirement or scenario for this; the delta should at least reference TPS requirement 11 or add a scenario, and D2's validation ("every job named exists in the matrix file", D:50) turns red until `intent-resolution` is replaced by the three names (archive design.md:137 describes this RED/GREEN pair). (c) Open question 4 (D:241: "run only one AI job, or one shard, as a cheaper representative") and task 5.5 directly contradict requirement 11; adopting it would need a MODIFIED requirement in `ai-integration-job-throughput`, and P:33-34 ("Modified Capabilities: None") would then be wrong.
6. **Open question 7 / D10 premise.** D:171 and D:244 say `intent-resolution` is "the only job that uses `--batch`" and costs "the 30-minute AI job". Now three shard jobs use `--batch` (`ci.yml:284-289`), and requirement 11 means selecting one selects all three; the archive (design.md:139) already restated question 7 as "select every `--batch` shard". The cost figure predates the speed-up (`docs/integration-test-coverage.md:130`: about 13 min per shard in the recorded runs).
7. **Spec delta "matrix definition has one source" (S:209-218) vs the current four readers.** On main the matrix is read by `audit.sh:56`, the shard guard test, the audit test's stub and the documented `yq` command (`docs/integration-test-coverage.md:157`). The requirement is still implementable, but its tasks must cover all four, not only the audit.
8. **D3 comment move vs comments that now carry the shard invariants.** D:62 and T:22 (3.5) move the per-entry comments to the doc. The shard comments at `ci.yml:258-283` state the maintenance rule ("keep BATCH_INTENT_A/B/C an exact partition ... add its name to the job timeout, the step timeout and both SKIP_CNPG expressions") that `ai-integration-shards.test.ts` enforces; much of the rationale is already in `docs/integration-test-coverage.md:149-240`. Moving them is now partly done and partly a hazard.
9. **Push-to-main as a backstop.** D:121, S:97 and B:137 rely on "push to main always runs full". Squash merges carry `[skip ci]` (row 90), so no push run has happened since 2026-09-12. The nightly (D6, task 4.2) is therefore the only full run on `main` under enforce mode; the design's risk list (D:207, D:214-215) treats the nightly as one of several backstops and leaves its owner open.
10. **The rerun step and pod-log step are matrix.name consumers too.** D:60 says generated entries must keep exactly `name` and `tests`. Still correct, and now also required by `openspec/specs/ci-failure-diagnostics/spec.md:9` (artifact named after the matrix entry; `ci.yml:596`). No conflict, but the list of consumers in D:8 and D:60 is incomplete.
11. **Already done elsewhere.** The motivating harness bracket fix is merged (#167, row 35). An audit unit test exists (row 46). The CI matrix doc section exists (row 72). Nothing in the change's own deliverables (selector, rules file, matrix file, `changes` job, `ci-gate`, nightly, label, variables) exists on main: `ls .github` has no `ci-matrix.json` or `ci-job-rules.json`, `ls scripts` has no `select-ci-jobs.js`, `grep -n 'fromJSON\|schedule' ci.yml` finds no `fromJSON` and no `schedule:` trigger (its one hit is a comment about the Kubernetes scheduler, `ci.yml:433`; the only trigger besides `pull_request` and `push` is `workflow_dispatch`, `ci.yml:23`), and the variables and label do not exist (rows 61, 88).
12. **Build job scope grew.** The build now runs a test type-check (`ci.yml:71-72`) and lints `tests/` (`package.json:59`) under ratchet baselines (`typecheck-tests-baseline.json`, total lowered to 80 by #211; `tests/unit/ci/static-check-baselines.test.ts`). New tests from tasks 2.1-2.4 must type-check and lint cleanly or the baseline test fails; task 7.2 mentions only `npm run lint`.

## 3. Tasks (41)

| Task | Classification |
|---|---|
| 1.1 | still valid (section 3 is now certain to change: shards, 4 new test files, 4 new helpers, 123 `src/` files) |
| 1.2 | depends on a decision (D3); if D3 stays, needs rewording: run against `audit.sh:56` and expect a pass or a `yq` error, not "every file orphaned" |
| 1.3 | still valid (`vitest list` under vitest 4.1.12 not checked here) |
| 1.4 | still valid |
| 1.5 | still valid |
| 2.1 | needs rewording: add scenarios that any intent-resolution path selects all three shards and that a narrow selection never contains one shard alone (TPS requirement 11) |
| 2.2 | needs rewording: #84 now yields `intent-resolution-a|b|c`, the KB family has 11 jobs, and the snapshot covers the four new helper files |
| 2.3 | needs rewording: keep the `max-parallel >= entries` check and, if D3 stays, say how `ai-integration-shards.test.ts` reads the matrix |
| 2.4 | needs rewording: extend the existing `tests/unit/ci/audit-integration-test-coverage.test.ts` (yq stub) instead of creating `tests/unit/scripts/...`; depends on D3 |
| 3.1 | depends on a decision (D3); if kept: 14 entries, `audit.sh:56`, keep the `--batch` resolution, update the shard guard and the doc's `yq` command |
| 3.2 | needs rewording: groups must name the three shards as one unit (intent pipeline 8 jobs, KB family 11) and add rows for the new helpers |
| 3.3 | still valid |
| 3.4 | needs rewording: "the 12 `integration-test (<name>)` checks" becomes 14; the `fromJSON` part depends on D3 |
| 3.5 | depends on a decision (D3); if kept, cite `ci.yml:246-313` and keep the shard maintenance rule next to the matrix or in the guard test |
| 4.1 | still valid |
| 4.2 | still valid (time is open question 1; more important now that main merges skip CI) |
| 4.3 | still valid |
| 4.4 | needs rewording: cite `ci.yml:214` for the `version` `continue-on-error` |
| 4.5 | needs rewording: "run all 12 jobs" becomes "all 14 integration jobs" |
| 5.1 | needs rewording: rescore with re-measured, shard-era durations instead of matching section 5's figures |
| 5.2 | still valid |
| 5.3 | still valid |
| 5.4 | still valid |
| 5.5 | depends on a decision: question 4 (single-shard representative) conflicts with TPS requirement 11 and question 7 now means all three shards |
| 6.1 | needs rewording: the doc already has a 14-entry CI matrix section (`docs/integration-test-coverage.md:149-240`); update it, "the 12 entries" becomes 14 |
| 6.2 | still valid |
| 6.3 | still valid |
| 7.1 | still valid |
| 7.2 | needs rewording: add `ai-integration-shards` and the existing audit test to the targeted runs, and `npm run typecheck:tests` (ratchet) next to `npm run lint` |
| 7.3 | still valid |
| 8.1 | still valid |
| 8.2 | still valid |
| 8.3 | still valid |
| 8.4 | still valid |
| 8.5 | still valid |
| 9.1 | still valid |
| 9.2 | still valid |
| 9.3 | still valid |
| 9.4 | still valid |
| 10.1 | still valid |
| 10.2 | still valid |

Counts: still valid 26; needs rewording 11 (2.1, 2.2, 2.3, 2.4, 3.2, 3.4, 4.4, 4.5, 5.1, 6.1, 7.2); depends on a decision 4 (1.2, 3.1, 3.5, 5.5); moot 0. Total 41. Two of the rewordings (2.4, 3.4) also partly depend on the D3 decision.

## 4. Open decisions the refresh cannot settle

1. **Is the change still worth doing at its current size?** The wall-clock benefit was argued from two 30-minute AI jobs (P:3, D:106). The archive records 18-21 min full-workflow wall-clock after the speed-up (archive tasks.md:83) and about 13 min per shard (`docs/integration-test-coverage.md:130`). Go, shrink or shelve depends on the re-measured figures, now recorded in `refresh-evidence.md` R5 (no recommendation there).
2. **D3: move the matrix to JSON or keep it inline.** Hinges on: four current readers (row 41), the shard guard test that reads `ci.yml` (conflict 1), and the fact that the audit would not loudly break (conflict 4). An alternative the owner could weigh: the `changes` job emits only the list of selected names and the inline matrix gains an exclusion by name; not designed or verified here.
3. **Open question 4 (single shard as representative).** Hinges on TPS requirement 11 (TPS:146-155), which forbids it unless that spec is modified.
4. **Harness group and `--batch` (open question 7, D10).** Hinges on: three shards now use `--batch` and must be selected together, at about 13 min each in the recorded runs; whether a harness-only change should pay three shard runs.
5. **Shadow mode and its length (open question 2, D8).** Hinges on the CI-triggering PR rate after the speed-up and on the owner's willingness to keep paying full runs during shadow; the 4.4 per week rate (D:239) predates the speed-up.
6. **Nightly run as the only main-branch backstop.** Hinges on row 90: merges to `main` use `[skip ci]`, so no push run since 2026-09-12. The owner decides the time, the owner of failures (open question 1) and whether the nightly becomes an exit criterion instead of being excluded (D:215).
7. **Whether the change should declare a dependency on `ai-integration-job-throughput`** (P:33-34 "Modified Capabilities: None"): fine if requirement 11 is honoured, wrong if question 4 is adopted.

## 5. Side observations (not part of the change, not edited)

- `ci.yml:259-260` says "the 12 files" and lists 12, and `ci.yml:276` says "BATCH_INTENT still lists all 12 files"; `BATCH_INTENT` lists 13 (`rit.sh:90`). `rit.sh:59` also says "the same 12 files". Already noted in the speed-up archive (`openspec/changes/archive/2026-11-28-speed-up-ai-integration-jobs/tasks.md:80`).

## 6. What was not verified

- Any yq behaviour on a string-valued matrix (yq not on PATH; nothing executed).
- The vitest file set selected by the `infrastructure` filter (task 1.3), and whether `vitest list` behaves the same in vitest 4.
- Historical run and PR facts other than run 30326858317 and PRs #168, #183, #187, #208, #211, #212; all measured durations and backtest counts (not recomputed by design).
- The static import graph counts (46 files, 19 unreachable, 55 from the version root, 66 of 122 from `intent-resolution.ts`).
- Why `ci.yml` push runs stopped after 2026-09-12 for the few non-`[skip ci]` merges of 2026-09-14 to 09-19.
