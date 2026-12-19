# Backtest and coupling evidence for risk-based-ci-job-selection

Gathered 2026-11-22, read-only, against the tree at `6470992b` and this repository's own GitHub Actions history (`gh run list`, `gh run view`, `gh api .../actions/runs/<id>/jobs`, `gh pr list --json files`). The analysis scripts were scratch files outside the repository; task 5.1 in `tasks.md` re-creates the backtest as a reproducible, committed report. Numbers below are exactly what those scripts printed.

## 1. Data and limits

| Item | Value |
|---|---|
| CI runs listed | 300 (`gh run list --workflow=ci.yml --limit 300`), 2026-07-17 to 2026-11-22: 82 success, 116 failure, 101 cancelled, 1 in progress |
| Failed runs analysed | 116 (78 pull_request, 28 push, 10 workflow_dispatch); changed files retrieved for all 116 |
| Failed runs scored against the rules | 106 (the 10 `workflow_dispatch` runs always run full, so they cannot be missed) |
| Merged PRs analysed | 141 (all merged PRs returned by `gh pr list --state merged --limit 200`, 2026-07-04 to 2026-11-22), of which 88 trigger CI under today's path-ignore list and 53 do not; the "last 25" are #139 to #166 (14 trigger CI, 11 do not) |
| Duration model | medians of per-job durations over the 10 most recent successful runs (the 40 most recent were also read; their maxima are quoted in section 3) |
| Changed files for a failed pull_request run | `compare/main...<head sha>` (the run objects carried no base sha); for a push run the commit's own file list |

Could not obtain, and why:

- Logs of older failures: `gh run view --job <id> --log` returned HTTP 410 for some runs from July (for example 30324042348, 30336031823); for 29842880326 the job log was empty. Those failures are classified from the changed files and from whether the same job failed on other branches at the same time, not from the failure text.
- The "66-minute outlier" named in the request: not identified. The 10 most recent successful runs span 32.0 to 140.0 minutes (the 140-minute run includes a partial re-run); across the 40 most recent successful runs `intent-resolution` ranged 27.0 to 88.3 minutes and `intent-edge-cases` 26.6 to 99.0 minutes.
- Billing data: runner-minutes are modelled from job durations, not read from billing.
- `yq` is not installed on this machine (the repo provides it through devbox), so the claim that the coverage audit would break on a `fromJSON` matrix (D3 in `design.md`) was derived from reading `scripts/audit-integration-test-coverage.sh:37-42`, not executed.

Failure classification used below. A missed failure is the case "the failing integration job is not in the rule's selection for that run". Each miss is then put in one bucket:

- environment-wide (`env`): every missed job also failed on at least two other branches within 48 hours of the run, so the diff is not the cause;
- no runtime path (`noruntime`): not environment-wide, and the diff touches none of `src/`, `charts/`, `packages/`, `prompts/`, `migrations/`, `Dockerfile*`, `package*.json`, `.github/workflows/`;
- runtime (`runtime`): the diff touches at least one of those paths.

`version` is reported separately because it is `continue-on-error` (`ci.yml:203`) and has failed in 35 of the 116 failed runs without failing the run.

## 2. Draft mapping used by the backtest (rule A)

Precedence, as in `design.md` D2: (1) the explicit rows are tried in the order below and the first match decides; (2) a path that matches no explicit row is then tested against the ignore row, which contributes no jobs; (3) a path that matches nothing at all selects the full matrix. The `prompts/` and `shared-prompts/` rows therefore win over the `**/*.md` ignore row, and the selector, rules and matrix rows win over the generic `scripts/**` and `.github/**` rows. `*` below is every integration job; groups are defined after the table.

The backtest script tried the ignore row before the non-prompts explicit rows; it was re-run with the precedence above (explicit rows, then ignore, then full) and printed identical output for every table in section 5.

| Path pattern | Selection | Evidence |
|---|---|---|
| `prompts/**` (all `.md`) | KB family | loaded at runtime by `loadPrompt` (`src/core/shared-prompt-loader.ts:66`) from `intent-resolution.ts:2089`, `knowledge-ask.ts:227`, `knowledge-rerank.ts:93`, `capabilities.ts:186`; matched by the `**/*.md` path-ignore today, see D13 |
| `shared-prompts/**` | full | shipped in the package (`package.json` `files`); no read from `src/` found by grep (`design.md` D13); consumer unknown |
| `.github/workflows/**`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.integration.config.ts`, `Dockerfile*`, `.dockerignore`, `devbox.json`, `charts/**`, `packages/agentic-tools/**`, `tests/integration/helpers/**`, `tests/integration/setup.ts`, `tests/integration/fixtures/**` | full | shared by every job (`ci.yml:86-95` builds the images from the whole tree; `tests/integration/helpers/test-base.ts` is imported by 24 test files) |
| `.github/ci-job-rules.json`, `.github/ci-matrix.json`, `scripts/select-ci-jobs.js` | full | `design.md` D6 and the spec: a change to the selector, its rules or its matrix selects full. These files do not exist in the history, so they have no effect on the backtest; they are listed ahead of the generic `scripts/**` and other-`.github/**` rows, which would otherwise match them first |
| `tests/integration/tools/helpers/intent-resolution-shared.ts` | `base-group-2`, `intent-resolution` | imported by `dispatch-class-trust.test.ts` and the 10 `intent-resolution-N.test.ts` files |
| `tests/integration/infrastructure/*` other than test files | harness group | every job runs `run-integration-tests.sh` (`ci.yml:358`) |
| `tests/integration/infrastructure/stub-i{c,d}-ms*`, `helm/**` | harness group + intent pipeline | the stubs back the dispatch tests (`run-integration-tests.sh:801-860`) |
| `tests/integration/**/<name>.test.ts` | the job whose `tests:` stem is a substring of the file name (the rule `scripts/audit-integration-test-coverage.sh:37-42` already uses) | matrix `ci.yml:229-270` |
| `tests/unit/**`, `scripts/**` (except the future selector, its rules and matrix files, which are full) | no integration job | unit tests run in `build` (`ci.yml:71-72`); `getScriptsDir()` (`src/core/platform-utils.ts:16`) has no caller, so shipped scripts are not read at runtime |
| `src/tools/version.ts` | `version`, `base-group-2` | static import graph: reached only from the version root; `openapi.test.ts` calls `/api/v1/version` |
| `src/core/mcp-client-*.ts` | `version`, `mcp-client-auth`, `base-group-2` | `mcp-client-auth.test.ts` imports them directly; reached only from the version root |
| `src/tools/{dispatch-intent,operation-*,confirmation-tokens,spec-body-builder,service-type-registry,intent-resolution}.ts`, `src/clients/**`, `src/db/**`, `src/cache/**` | intent pipeline | see the coupling table; `dispatch-intent.ts:24` imports `intent-resolution.ts`, and 6 intent-resolution files, `domain-ambiguity-override-gate`, `spec` and `audit-trail-e2e` all call `/api/v1/nlp/dispatches` |
| `src/tools/{manage-knowledge,knowledge-*}.ts`, `src/core/{knowledge-*,*-vector-service,embedding-service,frontmatter,git-utils}.ts`, `src/jobs/knowledge-*` | KB family | `intent-resolution.ts` imports the KB search and rerank modules (static graph); `setupIntentResolutionKb` ingests KB (`intent-resolution-shared.ts:60,102`) |
| `src/evaluation/**` | smoke (`infrastructure`) | none of its 16 `.ts` files is reachable from a runtime root |
| any other `src/**` (`src/interfaces/**`, `src/core/**` otherwise, `src/mcp/**`, `src/index.ts`) | full | 46 files (45 under `src/core/`) are reached from 6 or more of the 8 runtime roots; `src/core/error-handling.ts` from all 8 |
| `.claude/**`, `.codex/**`, `prds/**`, `eval/**`, `mock-server/**`, `.taskmaster/**`, `.engram/**`, other `.github/**`, `*.nu`, `renovate.json`, `Taskfile.yml`, `.gitignore`, `.gitmodules`, `LICENSE` | no integration job | tooling and metadata with no runtime path |
| `**/*.md`, `docs/**`, `changelog.d/**`, `openspec/**`, `examples/knowledgebase/**`, `.dot-agent-deck.toml` | no jobs, tried only after every explicit row above has failed to match (these patterns also skip the workflow when they are the only change, `ci.yml:7-13`) | existing path-ignore list |
| everything else (`assets/**`, `schema/**`, `server.json`, `opencode.json`, `.nsprc`, `dex-theme/**`, `user-prompts*`, ...) | full | fail-safe |

Groups:

- harness group = `infrastructure`, `version`, `audit-trail-e2e`: one job per cluster bring-up profile (`SKIP_PROMETHEUS`/`SKIP_KYVERNO` off only for `version`, `SKIP_CNPG` off only for `audit-trail-e2e`, `intent-resolution`, `intent-edge-cases`; `ci.yml:395-406`).
- intent pipeline = `intent-resolution`, `intent-edge-cases`, `spec`, `audit-trail-e2e`, `base-group-2`, `base-group-1`. The first draft left out `base-group-1`; the backtest found four failures of that job that the first draft missed, so it was added (section 5).
- KB family = every integration job except `version`, `infrastructure`, `mcp-client-auth` (9 jobs, both AI jobs included).

## 3. Coupling of each integration job

The integration tests are black-box: they call the deployed server through the ingress (`tests/integration/helpers/test-base.ts`, `http-client.ts`) and use `kubectl`. The image comes from `npm pack` plus `docker build` of the whole tree (`ci.yml:86-95`), so in principle any `src/` change reaches every job. Coupling below is therefore by behaviour (endpoints and fixtures the test calls) and by the static import graph of `src/` (122 `.ts` files, regex-resolved relative imports; dynamic path loading is not seen). Only 4 test files import `src/` directly: `manage-knowledge.test.ts` (`src/core/git-utils.js`), `mcp-client-auth.test.ts` (`mcp-client-manager`, `mcp-client-types`, `error-handling`), `copilot-provider.test.ts` (excluded from CI), `version.test.ts` (`dist/core/model-config.js`, `package.json`).

| Job | Test files (stems) | What it exercises | Source and config it depends on | Unknown |
|---|---|---|---|---|
| `version` (non-blocking) | `version` | `/api/v1/version`, `/api/v1/tools/:toolName`, Kyverno and Prometheus MCP server status | `src/tools/version.ts`, `src/core/model-config.ts`, `src/core/mcp-client-*`, charts | which of the 55 files reached from the version root matter to it |
| `base-group-1` | `manage-knowledge`, `auth-rejection` | `/api/v1/knowledge` (83 calls), `/api/v1/nlp/queries` (11), versions, rollback, ingestion Jobs; bearer rejection on `/nlp/resolutions` and `/audit/resolutions` | `manage-knowledge.ts`, `knowledge-*.ts`, `knowledge-ingestion*`, vector services, `bearer-auth.ts`, `git-utils.ts` | none found |
| `base-group-2` | `openapi`, `plugin`, `dispatch-rest-envelope`, `dispatch-class-trust` | `/api/v1/openapi` (14), tools, version, `/nlp/dispatches`, the shared intent helper, plugin pod via `kubectl` | `openapi-generator.ts`, `schemas/**`, `plugin-*`, `dispatch-intent.ts`, `operation-dispatcher.ts`, `confirmation-tokens.ts`, the IC-MS and ID-MS stubs | how much of `openapi.test.ts` depends on `rest-api.ts` route wiring (treated as full) |
| `infrastructure` | `infrastructure` (the filter is a substring of the path, so the other files under `tests/integration/infrastructure/` very likely run here too, not verified) | Helm release state, secrets non-empty (`ci.yml:417-419`), resource checks, vitest invocation guard | `charts/**`, `run-integration-tests.sh`, `infra-profiles.sh` | the exact file set the filter selects |
| `knowledge-rest-api` | `knowledge-rest-api` | `/api/v1/knowledge` REST | `rest-api.ts` knowledge routes, `manage-knowledge.ts` | none found |
| `intent-resolution` | `--batch intent` (11 files) | `/api/v1/nlp/resolutions`, `/nlp/dispatches` (6 files), `/audit/resolutions`, KB ingest through the helper, real AI provider, CNPG | `intent-resolution.ts` (reaches 66 of 122 `src/` files), `prompts/intent-resolution.md`, operation catalogue and dispatch, KB search and rerank, `src/db/**` | which prompt partials matter |
| `intent-edge-cases` | `intent-edge-cases-1/-2`, `domain-ambiguity-override-gate` | resolutions, knowledge, audit, dispatches (override gate), real AI provider, CNPG | same as `intent-resolution` | same |
| `kb-deduplication-reingest` | `kb-deduplication`, `kb-reingest` | `/api/v1/knowledge`, `/knowledge/source/*`, `kubectl` for ingestion Jobs | `knowledge-ingestion*`, `manage-knowledge.ts`, `src/jobs/knowledge-ingest-worker.ts`, `rest-api.ts:1400` (`parseBooleanEnv`) | none found |
| `kb-gitknowledgesource-sync` | `kb-gitknowledgesource-sync` | `/api/v1/knowledge`, the KB-sync CronJob | `src/jobs/knowledge-git-sync-worker.ts`, `git-utils.ts`, `charts/templates/kb-sync-cronjob.yaml` | none found |
| `mcp-client-auth` | `mcp-client-auth` | in-process MCP client auth against a local HTTP server (no cluster call) | `src/core/mcp-client-manager.ts`, `mcp-client-types.ts`, `error-handling.ts` | none found |
| `spec` | `spec-authoring-end-to-end` | resolutions, dispatches, knowledge (spec authoring flow) | `spec-body-builder.ts`, `intent-resolution.ts`, `dispatch-intent.ts` | none found |
| `audit-trail-e2e` | `audit-trail-e2e` | resolutions, dispatches, `/audit/resolutions`, `/audit/dispatches`, CNPG | `src/db/**`, `src/cache/audit-cache.ts`, `audit-retention-worker.ts`, charts postgres | none found |

Static-graph facts used for the mapping: `src/tools/version.ts` and 8 other files are reached only from the version root; `src/tools/dispatch-intent.ts` and `src/clients/intent-management-client.ts` only from `dispatchIntent`; `src/core/error-handling.ts` from all 8 runtime roots; 19 files are not reachable from any runtime root (16 under `src/evaluation/`, `src/index.ts`, `src/tools/index.ts`, `src/tools/operation-classifier-ai.ts`).

## 4. Measured durations (minutes, 10 most recent successful runs)

| Job | Median | Min | Max |
|---|---|---|---|
| `intent-edge-cases` | 30.6 | 26.6 | 32.9 |
| `intent-resolution` | 29.4 | 27.0 | 31.0 |
| `kb-deduplication-reingest` | 9.5 | 9.0 | 10.7 |
| `base-group-1` | 7.8 | 6.9 | 8.5 |
| `audit-trail-e2e` | 7.8 | 6.5 | 9.2 |
| `knowledge-rest-api` | 7.6 | 5.9 | 8.5 |
| `version` | 7.1 | 6.4 | 10.7 |
| `kb-gitknowledgesource-sync` | 6.3 | 5.4 | 9.0 |
| `spec` | 6.2 | 5.4 | 7.5 |
| `mcp-client-auth` | 5.8 | 5.1 | 9.2 |
| `base-group-2` | 5.8 | 5.3 | 6.4 |
| `infrastructure` | 5.4 | 5.0 | 7.1 |
| `build` | 4.9 | 4.1 | 5.5 |
| `audit-test-coverage` | 1.0 | 0.4 | 1.2 |
| `security` | 0.8 | 0.6 | 1.1 |

Model: wall-clock = `max(build, audit)` + the longest selected integration job (the integration job needs both, `ci.yml:134`); runner-minutes = sum of the medians of every job that runs. Full run: 35.5 wall-clock minutes, 135.9 runner-minutes. A selection that contains either AI job saves no wall-clock time, only runner-minutes.

## 5. Results

### 5.1 Three rules, side by side

Rule A is the path-area union above (with `base-group-1` in the intent pipeline). Rule B is the owner's file-count rule: fewer than T changed files, the selection is rule A's union for those files; T or more, the full matrix. "raw" counts every changed file; "rel" counts only the files the selector must classify (not ignored; prompts count). B1 is the owner's rule as written. BL is the lines variant: exactly one relevant file and at most L changed lines. Rule C is rule A plus a size guard: more than N relevant files or more than M relevant changed lines selects the full matrix.

Merged PRs that trigger CI today. "Reduced" = a smaller set than the full matrix. Saved minutes are summed over the PRs, one run each. Wall = wall-clock, Run = runner-minutes.

| Rule | Last 25 (14 trigger CI): reduced | Wall saved | Run saved | All 141 (88 trigger CI): reduced | Wall saved | Run saved | PRs saving over 5 wall min |
|---|---|---|---|---|---|---|---|
| A path-area union | 6 | 22.8 | 270.9 | 39 | 299.8 | 2510.8 | 11 |
| B1 files < 2 raw (owner) | 0 | 0 | 0 | 5 | 78.7 | 559.5 | 3 |
| B2 files < 2 rel | 0 | 0 | 0 | 7 | 110.6 | 788.7 | 4 |
| B3 files < 3 raw | 0 | 0 | 0 | 10 | 109.3 | 855.7 | 4 |
| B4 files < 3 rel | 2 | 22.8 | 150.7 | 18 | 225.2 | 1577.6 | 8 |
| B5 files < 5 raw | 1 | 22.8 | 108.9 | 16 | 246.8 | 1503.2 | 9 |
| B6 files < 5 rel | 4 | 22.8 | 234.2 | 32 | 278.6 | 2234.0 | 10 |
| BL1 one file, at most 20 lines | 0 | 0 | 0 | 3 | 84.0 | 367.5 | 3 |
| BL2 one file, at most 100 lines | 0 | 0 | 0 | 6 | 109.3 | 688.8 | 4 |
| C1 A + more than 5 files = full | 4 | 22.8 | 234.2 | 32 | 278.6 | 2234.0 | 10 |
| C2 A + more than 10 files = full | 6 | 22.8 | 270.9 | 37 | 278.6 | 2372.7 | 10 |
| C3 A + more than 300 lines = full | 3 | 22.8 | 192.4 | 22 | 225.2 | 1674.5 | 8 |
| C4 A + more than 1000 lines = full | 5 | 22.8 | 252.5 | 35 | 278.6 | 2335.9 | 10 |
| C5 A + more than 5 files or 500 lines = full | 3 | 22.8 | 192.4 | 26 | 248.0 | 1908.6 | 9 |
| C6 A + more than 10 files or 1000 lines = full | 5 | 22.8 | 252.5 | 35 | 278.6 | 2335.9 | 10 |

Baseline over the 88 CI-triggering PRs: 88 x 35.5 = 3,124 wall-clock minutes and 88 x 135.9 = 11,959 runner-minutes. Rule A saves 9.6% of the wall-clock and 21.0% of the runner-minutes.

### 5.2 Failures each rule would have missed

Scored over the 106 failed runs that are not manual dispatches (78 pull_request, 28 push). A "PR-run" or "push-run" miss is a run in which at least one failing integration job is outside the rule's selection. Push runs are scored as if the same selection had been made at pull-request time (the always-full push trigger would still catch them after merge). Recall counts (run, integration job) pairs from the 78 pull_request runs: 163 integration-job failures in total.

| Rule | PR-run misses | Push-run misses | Misses excluding `version`-only | Environment-wide | No runtime path | Runtime diff | Failures still selected (of 163) | Failed runs reduced (of 106) | Misses per reduced failed run |
|---|---|---|---|---|---|---|---|---|---|
| A path-area union | 13 | 8 | 16 | 12 | 8 | 1 (version only) | 134 | 44 | 0.48 |
| B1 files < 2 raw (owner) | 3 | 5 | 8 | 4 | 4 | 0 | 156 | 9 | 0.89 |
| B2 files < 2 rel | 5 | 5 | 10 | 6 | 4 | 0 | 151 | 12 | 0.83 |
| B3 files < 3 raw | 5 | 6 | 11 | 6 | 5 | 0 | 151 | 12 | 0.92 |
| B4 files < 3 rel | 8 | 6 | 14 | 7 | 7 | 0 | 139 | 19 | 0.74 |
| B5 files < 5 raw | 8 | 7 | 14 | 7 | 7 | 1 | 139 | 18 | 0.83 |
| B6 files < 5 rel | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 31 | 0.58 |
| BL1 one file, at most 20 lines | 2 | 3 | 5 | 2 | 3 | 0 | 155 | 6 | 0.83 |
| BL2 one file, at most 100 lines | 5 | 3 | 8 | 5 | 3 | 0 | 151 | 10 | 0.80 |
| C1 A + more than 5 files | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 31 | 0.58 |
| C2 A + more than 10 files | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 39 | 0.46 |
| C3 A + more than 300 lines | 9 | 8 | 14 | 9 | 7 | 1 | 138 | 25 | 0.68 |
| C4 A + more than 1000 lines | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 35 | 0.51 |
| C5 A + more than 5 files or 500 lines | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 29 | 0.62 |
| C6 A + more than 10 files or 1000 lines | 10 | 8 | 15 | 10 | 7 | 1 | 137 | 35 | 0.51 |

Reading the table:

- Every rule misses some failures, because every rule reduces some runs and the AI jobs and `version` fail often on runs whose diff cannot reach them. Absolute miss counts are not comparable across rules that reduce different numbers of runs, so the last two columns give the denominator: how many of the 106 scored failed runs the rule reduced, and misses per reduced failed run.
- Rule B1, the owner's file-count rule, misses fewer failed runs than rule A in absolute terms (8, which is 3 pull-request runs and 5 push runs, against A's 21, which is 13 and 8), but only because it reduces far fewer runs: it reduced 9 of the 106 failed runs and missed 8 of them (0.89 per reduced failed run), while A reduced 44 and missed 21 (0.48). On merged PRs B1 reduces 5 of 88 against A's 39 and saves 78.7 wall-clock minutes against A's 299.8 (section 5.1). B1 therefore misses fewer in total, misses more per run it reduces, and saves far less. The merged-PR reduction counts (5 and 39) and the failed-run counts (9 and 44) are different populations, so the per-reduced-failed-run figure is the comparable one.
- The column that matters for safety is "Runtime diff" (with the classification columns before it): no rule, including the owner's, missed a failure of a gating job whose diff touched a runtime path. The single "runtime diff" entry for rules A, B5, B6 and C is the 2026-07-27 push (`src/tools/intent-resolution.ts`, two unit tests, changelog), where the missed job was `version`, which is `continue-on-error`.

### 5.3 What the first draft of rule A missed, and the gap that closed

Without `base-group-1` in the intent pipeline, rule A had 4 runs with a runtime diff and a missed gating job, all `base-group-1`:

| Run | Context | Missed job | What the evidence shows |
|---|---|---|---|
| 44842902900 | PR #152, 2026-11-21 (6-line rename in `src/tools/intent-resolution.ts`) | `base-group-1` | the failing assertion is `chunk[0].rerankScore missing -- reranking not yet wired into searchKnowledgeBase()` in `manage-knowledge.test.ts` (log read): an AI-provider rerank fail-open, unreachable from the rename |
| 30237676540 | push, 2026-07-27 (`intent-resolution.ts`, 2 unit tests) | `base-group-1`, `version` | `expected 'ai answer synthesis failed (error dur...' to contain 'blue'` in the Knowledge Ask test (log read): AI-provider failure on the `askQueries` path |
| 29688714241 | PR #50, 2026-07-19 | `base-group-1` | environment-wide: the day the invalid `OPENAI_API_KEY` secret broke KB ingest in 8 of 11 jobs (documented at `ci.yml:208-224`) |
| 29842880326 | push, 2026-07-21 (`src/tools/dispatch-intent.ts`, 15 lines) | `base-group-1` | log empty; same job failing on other branches in the preceding 48 hours; cause unknown |

None is demonstrably caused by its diff, but one has no readable log, so the gap was closed instead of argued away: `base-group-1` joins the intent pipeline. It costs no wall-clock time (it runs in parallel with the AI jobs) and 7.8 runner-minutes. It also removes 3 of the first draft's 24 missed runs.

### 5.4 Every run rule A (final mapping) would have missed

21 runs. `version` is `continue-on-error`.

| Date | Event | PR | Missed jobs | Bucket |
|---|---|---|---|---|
| 2026-07-17 | pull_request | #47 | `version` | environment-wide |
| 2026-07-18 | pull_request | #48 (`scripts/deploy-dev-complete.sh`, `deploy-stubs-to-dev.sh`, changelog) | 9 of 12 integration jobs failing together | no runtime path (and the day `ci.yml:208-224` describes, when an invalid `OPENAI_API_KEY` made 8 of 11 jobs fail at once) |
| 2026-07-22 | push | none (`tests/unit` file only) | `spec` | no runtime path |
| 2026-07-24 | push | none (4-line edit of `intent-resolution.test.ts`, which selects only `intent-resolution`) | `version`, `intent-edge-cases` | no runtime path |
| 2026-07-27 | push | none (`intent-resolution.ts` plus unit tests) | `version` | runtime diff, non-gating job |
| 2026-07-28 | pull_request | #70 (`.gitignore`, `AGENTS.md`, `CLAUDE.md`, `scripts/link-agent-reviews.sh`) | `intent-resolution`, `version` | no runtime path |
| 2026-07-28 | push | none (2 unit test files) | `intent-edge-cases` | no runtime path |
| 2026-07-28 | push | none (`.gitignore`, 3 lines) | `intent-resolution` | no runtime path |
| 2026-08-02 | pull_request | #81 | `intent-resolution` | environment-wide |
| 2026-08-04 | pull_request | #85, #84 | `intent-edge-cases` | environment-wide |
| 2026-08-05 | pull_request | #90 (`tests/unit/**`, one kb-deduplication test, docs) | `audit-trail-e2e` | no runtime path; log not readable |
| 2026-09-05 | pull_request | #103 (`.claude/settings.json`) | both AI jobs, `audit-trail-e2e`, `version` | environment-wide (first day of the disk-pressure regression, `ci.yml:282-296`) |
| 2026-09-06 | pull_request | branch `fix-intent-resolution-test-timeout` | `intent-edge-cases` | environment-wide |
| 2026-09-07 | pull_request | #114 (2 runs) | `version` | environment-wide |
| 2026-09-09 | pull_request | #118 (`nlp.nu`; `base-group-2` failed at the "Install Devbox" step) | 4 jobs | no runtime path |
| 2026-09-09 | push | none | `intent-edge-cases`, `base-group-1` | environment-wide |
| 2026-09-11 | push | none (2 runs) | `version`; `version`, `intent-edge-cases`, `base-group-1` | environment-wide |
| 2026-09-13 | pull_request | #132 (one test file, `manage-knowledge.test.ts`) | `intent-edge-cases`, `intent-resolution` | environment-wide |

Result: 12 environment-wide, 8 with no runtime path, 1 runtime-diff miss of a non-gating job, 0 misses of a gating job whose diff touched a runtime path. Several of the 8 are failures the full matrix reported as red for changes (`.gitignore`, unit tests only) that cannot reach the failing job: a reduced selection would have avoided that noise, not hidden a regression.

## 6. Counter-examples: file count misleads in both directions

All from this repository's 141 merged PRs; "relevant" means files the selector must classify (not in the path-ignore list).

Few files, high blast radius (a count of 1 or 2 says "small", the file says "everything"):

- One relevant file that is the pipeline itself: `.github/workflows/ci.yml` alone in #160, #137, #136, #133, #107, #93, #31 (7 PRs, 2 to 153 lines); `release.yml` alone in #22, #23, #24. On the CI runs of #133 and #107, `intent-edge-cases` and `intent-resolution` ran and failed, which is exactly what a change to the pipeline has to exercise. The rule must run the full matrix; a file count has no "group of that file's area" for these.
- One relevant file that is a dependency manifest: `package-lock.json` alone in #149 (60 lines) and #86 (42 lines), `package.json` plus lockfile in #153 (511 lines). Every job runs the rebuilt image.
- Two relevant files, 7 lines in total, both shared wiring: #105 (`src/interfaces/mcp.ts` 5 lines, `charts/values.yaml` 2 lines).
- A one-file change in the dispatch confirmation path, `src/tools/dispatch-intent.ts` (15 lines), pushed directly on 2026-07-21 (run 29842880326): the dispatch tests that gate it sit in 5 jobs (`base-group-2`, `intent-resolution`, `intent-edge-cases`, `spec`, `audit-trail-e2e`), not in "the dispatch group" that a name-based area would pick, and `base-group-1` failed on it (log not readable). PR #165 (the confirmation-class change) touched 13 files, 6 relevant, 1,016 lines, and rule A selects the full matrix for it.
- A one-file change in widely shared code: no merged PR changed `src/core/error-handling.ts` alone (it appears once, #56, a 100-file PR, 4 lines). The static graph shows it is reached from all 8 runtime roots, so a one-file rule would have to treat it as full anyway.
- Of 12 PRs that changed exactly one file in total, 7 (#160, #104, #93, #80, #24, #23, #22) land in the full class, 5 do not (#132, #118, #113, #85, #28).

Many files, low blast radius (a count of 5 to 34 says "big", the paths say "small"):

- Documentation and OpenSpec PRs with many files and no CI at all today: #166 (6 files), #164 (12), #163 (5), #162 (6), #159 (5), #157 (8), #155 (12). A raw count applied before the path-ignore list would send them to full.
- The changelog fragment every PR carries (about 80 files in `changelog.d/`) and the OpenSpec files inflate the raw count: 10 PRs have 2 or more files but exactly one relevant file (#149, #137, #136, #133, #107, #103, #87, #86, #84, #31); #84 has 7 files, one relevant (`intent-resolution.test.ts`), and rule A selects only `intent-resolution` while B1 selects full.
- Multi-file changes confined to one area: #143 (4 files, 2 relevant, 152 lines, harness only: A selects `audit-trail-e2e`, `infrastructure`, `version`, saving 22.8 wall-clock minutes), #81 (3 relevant files, 479 lines, harness), and 32 merged PRs in total with 2 or more relevant files that all map to a group.
- A size guard also mislabels: #90 changed 34 files and 8,662 lines, almost all `tests/unit/**` (run by `build` on every run); rule A selects one integration job, a guard of 10 files or 1,000 lines forces full. #101 (613 lines, 2 relevant files: a script and its unit test) and #21, #48, #70, #118 are cheap-only under rule A.
- 6 of the 88 CI-triggering PRs have only cheap paths (no integration job at all): #118, #103, #101, #70, #48, #21.

What forces the full matrix in history (PRs containing at least one such path, of the 88): `.github/workflows/**` 21, `package.json` 11, `package-lock.json` 11, `src/interfaces/**` 10, `src/core/**` 9, `charts/**` 9, `packages/**` 6, `.nsprc` 4, `src/mcp/**` 4, `opencode.json` 3, `shared-prompts/**` 3, `dex-theme/**` 3, `schema/**` 3, `server.json` 3. 49 of the 88 PRs are full under rule A.

Prompts: 7 merged PRs touched `prompts/**` (#156, #146, #129, #102, #99, #7, #3). All also changed code, so all ran CI; none was prompts-only. A prompts-only PR starts no CI today, because every prompt is a `.md` file matched by `**/*.md` (`ci.yml:8`).

## 7. Last 25 merged PRs under rule A (final mapping)

| PR | Files | Relevant | Lines | Selection |
|---|---|---|---|---|
| #166 | 6 | 0 | 0 | no CI (path-ignore) |
| #165 | 13 | 6 | 1,016 | full |
| #164 | 12 | 0 | 0 | no CI |
| #163 | 5 | 0 | 0 | no CI |
| #162 | 6 | 0 | 0 | no CI |
| #161 | 9 | 4 | 691 | intent pipeline (6 jobs, both AI jobs) |
| #160 | 1 | 1 | 2 | full (`ci.yml`) |
| #159 | 5 | 0 | 0 | no CI |
| #158 | 2 | 0 | 0 | no CI |
| #157 | 8 | 0 | 0 | no CI |
| #156 | 15 | 8 | 1,199 | KB family (9 jobs, both AI jobs; includes a `prompts/` file) |
| #155 | 12 | 0 | 0 | no CI |
| #154 | 3 | 0 | 0 | no CI |
| #153 | 7 | 2 | 511 | full (`package.json`, lockfile) |
| #152 | 10 | 3 | 40 | intent pipeline (6 jobs) |
| #151 | 19 | 8 | 1,030 | full |
| #149 | 4 | 1 | 60 | full (lockfile) |
| #148 | 8 | 2 | 37 | intent pipeline (6 jobs) |
| #146 | 9 | 7 | 413 | KB family (9 jobs) |
| #144 | 2 | 0 | 0 | no CI |
| #143 | 4 | 2 | 152 | harness group (3 jobs), 22.8 wall-clock minutes saved |
| #142 | 3 | 0 | 0 | no CI |
| #141 | 10 | 2 | 6 | full (`packages/agentic-tools/**`) |
| #140 | 19 | 11 | 1,578 | full |
| #139 | 6 | 4 | 308 | full (`.github/workflows/ci.yml`) |
