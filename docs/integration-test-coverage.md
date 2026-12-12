# Integration Test Coverage

Reference for which integration test files are covered by which local batch
and/or CI matrix job, and which are deliberately excluded from automated
runs. Verified against source — not the original 2026-07-12
`integration-batch-playbook` PRD text, which named files and a `spec-tools`
batch that don't exist in the current tree (`auth.test.ts`, `rbac.test.ts`,
`spec-tools`) — those names were stale even at time of writing; this doc
reflects what's actually in the repo.

**Last verified:** 2026-12-01, against the tree of the branch for the OpenSpec
change `add-ai-provider-stub-for-integration-tests`, which adds
`ai-stub-resolve-intent.test.ts`, the 39th integration test file, in its own
local batch `ai-stub` (`BATCH_AI_STUB`, not in `BATCH_ORDER`) and as the 15th CI
matrix job `ai-stub`. `intent-resolution-reasoning-summary.test.ts`, the 14th
`intent-resolution-*` file (OpenSpec change
`show-interpreted-query-and-reasoning-status`), the split of the
`intent-resolution` job into three shards (stage 2 of the OpenSpec change
`speed-up-ai-integration-jobs`) and
`intent-resolution-gating-warning-messages.test.ts` (OpenSpec change
`state-dispatch-withheld-in-gating-warnings`) were already in the tree. Re-run
the audit whenever a new integration test file is added, through devbox because
the script needs `yq`, which is a devbox package and not on a bare `PATH`
(`npm run audit:test-coverage` is the same script and fails with
`yq: command not found` outside devbox):

```bash
devbox run -- ./scripts/audit-integration-test-coverage.sh
```

```text
All integration tests are covered (39 files).
```

(devbox's own `Info: Running script ...` line is left out of the output above.
The 2026-11-29 run printed 38 files; the one added since is
`ai-stub-resolve-intent.test.ts`, which the `ai-stub` row below lists. The
2026-11-24 run printed 36 files. Of the two added between then and 2026-11-29,
one is `intent-resolution-reasoning-summary.test.ts`; the other is
`manage-knowledge-failed-ingest-job.test.ts`, which the `kb` row below already
lists.) The audit is also wired into CI (`.github/workflows/ci.yml`, job
`audit-test-coverage`, blocks the `integration-test` matrix from running if
anything is orphaned).

## Local batches

`tests/integration/infrastructure/run-integration-tests.sh --list-batches`

```text
Available batches (run order):
  infra          — Platform infrastructure (cluster, OpenAPI, version, plugin, HTTP envelope)
  kb             — KB ingestion, deduplication, reingest, sync
  intent         — Intent resolution — core flows (AI + KB)
  intent-edge    — Intent resolution — edge cases (validation, security, constraints, domain-ambiguity override gate)
  spec           — Spec authoring — positive workflow
  spec-edge      — Spec authoring — edge cases (template-not-found, dispatch token validation)
  authentication — Bearer token authentication rejection + outbound MCP client auth
  audit          — Audit trail — resolve/dispatch persistence, query API, cache (PRD #40)

Use: ./run-integration-tests.sh --batch <name>
```

(The listing prints ANSI colors around the names; they are stripped above.
It shows only the batches in `BATCH_ORDER`, so the three shard batches and the
`ai-stub` batch in the next two sections do not appear in it.)

| Batch | Description | Files | Forks | Timeout |
|---|---|---|---|---|
| `infra` | Platform infrastructure (cluster, OpenAPI, version, plugin, HTTP envelope) | `resource-check.test.ts`, `resource-check-bash.test.ts`, `vitest-invocation-race-guard.test.ts`, `local-server-dispatch.test.ts`, `infrastructure.test.ts`, `openapi.test.ts`, `version.test.ts`, `plugin.test.ts`, `dispatch-rest-envelope.test.ts`, `dispatch-class-trust.test.ts`, `dispatch-target-id-path.test.ts`, `malformed-request-target.test.ts`, `request-url-userinfo-logs.test.ts` | 3 | 300s |
| `kb` | KB ingestion, deduplication, reingest, sync | `manage-knowledge.test.ts`, `manage-knowledge-failed-ingest-job.test.ts`, `knowledge-rest-api.test.ts`, `kb-deduplication.test.ts`, `kb-reingest.test.ts`, `kb-reingest-fixture-ensure.test.ts`, `kb-gitknowledgesource-sync.test.ts` | 1 | 480s |
| `intent` | Intent resolution — core flows (AI + KB). The whole suite on one cluster; CI runs the same 14 files as the three shards below | `intent-resolution-1.test.ts` through `intent-resolution-10.test.ts` (10 files), `intent-resolution-location-type.test.ts`, `intent-resolution-location-gate-messages.test.ts`, `intent-resolution-gating-warning-messages.test.ts`, `intent-resolution-reasoning-summary.test.ts` | 1 | 480s |
| `intent-edge` | Intent resolution — edge cases (validation, security, constraints, domain-ambiguity override gate) | `intent-edge-cases-1.test.ts`, `intent-edge-cases-2.test.ts`, `domain-ambiguity-override-gate.test.ts`, `dispatch-intent-no-bearer-in-response.test.ts` | 1 | 300s |
| `spec` | Spec authoring — positive workflow | `spec-authoring-end-to-end.test.ts` (positive `describe` block only) | 1 | 300s |
| `spec-edge` | Spec authoring — edge cases (template-not-found, dispatch token validation) | `spec-authoring-end-to-end.test.ts` (negative `describe` block only) | 1 | 300s |
| `authentication` | Bearer token authentication rejection + outbound MCP client auth | `auth-rejection.test.ts`, `mcp-client-auth.test.ts`, `copilot-provider.test.ts` | 3 | 300s |
| `audit` | Audit trail — resolve/dispatch persistence, query API, cache (PRD #40) | `audit-trail-e2e.test.ts` | 1 | 300s |

`forks: 1` (sequential) on `kb`/`intent`/`intent-edge`/`spec`/`spec-edge`/`audit`
is a property of how these local batches run, and the reason differs:
`kb` deletes and recreates the Qdrant `knowledgeBase` collection, and 13 of
the 14 `intent-resolution-*` files (all but `intent-resolution-location-type`)
wipe and re-ingest the shared knowledge base in their own `beforeAll`
(`setupIntentResolutionKb`), which is safe only when the files run one at a
time on one cluster. `intent-edge` runs its four files one at a time locally,
but CI does not use this batch: the `intent-edge-cases` job passes bare file
names, so vitest runs those files as concurrent forks (see the comment above
`BATCH_INTENT_EDGE` in `run-integration-tests.sh`).
`audit` runs alone in its batch, so `forks: 1` is just the default rather
than a shared-state requirement.

### Intent-resolution shard batches (CI)

CI does not run `intent` as one job. It runs the same 14 files as three
shards, each on its own cluster (OpenSpec change
`speed-up-ai-integration-jobs`, design D5). The three batches are defined in
`run-integration-tests.sh` as `BATCH_INTENT_A`, `BATCH_INTENT_B` and
`BATCH_INTENT_C`, and are run with `--batch intent-a|b|c`:

| Batch | CI job | Files | Forks | Timeout |
|---|---|---|---|---|
| `intent-a` | `intent-resolution-a` | `intent-resolution-2.test.ts`, `intent-resolution-5.test.ts`, `intent-resolution-9.test.ts`, `intent-resolution-gating-warning-messages.test.ts` | 1 | 480s |
| `intent-b` | `intent-resolution-b` | `intent-resolution-6.test.ts`, `intent-resolution-3.test.ts`, `intent-resolution-8.test.ts`, `intent-resolution-10.test.ts`, `intent-resolution-reasoning-summary.test.ts` | 1 | 480s |
| `intent-c` | `intent-resolution-c` | `intent-resolution-4.test.ts`, `intent-resolution-1.test.ts`, `intent-resolution-7.test.ts`, `intent-resolution-location-type.test.ts`, `intent-resolution-location-gate-messages.test.ts` | 1 | 480s |

- **Not in `BATCH_ORDER`.** A full local run (`./run-integration-tests.sh`)
  runs `intent`, not the shards, so no file runs three times. For the same
  reason `--list-batches` does not list them. To run one locally, name it:
  `./run-integration-tests.sh --batch intent-c`.
- **An exact partition.** Every `intent-resolution-*.test.ts` file is in
  exactly one shard, and the shards together list exactly the files of
  `BATCH_INTENT`. The coverage audit cannot check this, because it unions
  every `BATCH_*` line and `BATCH_INTENT` still lists all 14 files: a file
  dropped from one shard would still be claimed through `BATCH_INTENT`. The
  unit test `tests/unit/ci/ai-integration-shards.test.ts` is the check (it
  also runs in the `build` job's `npm run test:unit`). Adding a 15th
  `intent-resolution-*` file means adding it to `BATCH_INTENT` and to one
  shard, or that test fails naming the file.
- **One worker per shard.** Each shard line ends `%1%480000%...`, like
  `BATCH_INTENT`, because the files in it wipe and re-ingest the shared
  knowledge base (all but `intent-resolution-location-type`). Separate shards
  use separate clusters, so one shard's wipe cannot reach another's files.
- **`location-type` is not placed alone.** `intent-resolution-location-type`
  waits (polls the document listing, up to 24 reads 3 s apart) for a sibling
  file to have ingested its documents, so it must share a shard with a larger
  file that runs before it. In shard C that is `intent-resolution-7` (and
  `intent-resolution-location-gate-messages`, which is also larger than
  `location-type` at the time of writing). The partition test asserts a larger
  file is in its shard; vitest's by-size order is an observation, not a
  guarantee (design D6).
- **Measured durations (CI).** The shards' job durations in the three runs of
  the experiment of design D10 are in the table below. A job duration is the
  job's `completed_at` minus `started_at` from the GitHub Actions jobs API
  (`gh api repos/<owner>/<repo>/actions/runs/<id>/jobs`), read on 2026-11-24.
  It includes the runner pre-steps, cluster bring-up and deploy, the tests and
  teardown, so it is longer than the tests themselves. Runs 1 and 2 are the two
  CI runs of the pull request that introduced the shards (`45279545089` and
  `45283289770`); run 3 is a `workflow_dispatch` run of `ci.yml` on `main`
  (`45317260097`) at a different time of day.

  | Job | Run 1 | Run 2 | Run 3 |
  |---|---:|---:|---:|
  | `intent-resolution-a` | 13.82 min (829 s) | 12.95 min (777 s) | 12.77 min (766 s) |
  | `intent-resolution-b` | 13.18 min (791 s) | 13.08 min (785 s) | 13.10 min (786 s) |
  | `intent-resolution-c` | 15.90 min (954 s) | 13.75 min (825 s) | 13.25 min (795 s) |

  The tests alone (the `Duration` line of vitest's summary in each job log) took
  462.09 s, 469.75 s and 437.43 s for shard A, 440.80 s, 469.43 s and 445.57 s for
  shard B, and 493.82 s, 481.98 s and 493.24 s for shard C in runs 1, 2 and 3.
  Shard C is the longest of the three in every run. These are CI measurements of
  three runs of the same code, not a median and not billed minutes. The method,
  the per-file spans and the limits of these figures are in the OpenSpec change
  `speed-up-ai-integration-jobs`, `baseline-evidence.md`, section 11.

  These figures were measured before `intent-resolution-reasoning-summary.test.ts`
  existed. Shard B now runs one more file than it did in those runs, and this
  document records no shard B duration that includes it.

`--dry-run` is not a way to check a batch: `--batch intent-a --dry-run`
prints only `Would run batch: intent-a` (with the `Build`/`Setup` lines), and
`--batch intent-x --dry-run`, for a batch that does not exist, prints
`Would run batch: intent-x` the same way. It neither resolves the name nor
lists the files. Use the audit and the partition test (see
[Recurring audit](#recurring-audit)).

### AI provider stub batch (`ai-stub`)

One more batch is defined in `run-integration-tests.sh` and is, like the
shards, not in `BATCH_ORDER`: `BATCH_AI_STUB` (OpenSpec change
`add-ai-provider-stub-for-integration-tests`). It holds the tests that run
against the deterministic AI provider stub instead of a live AI provider. The
stub, the opt-in and the test helper are described in
[`tests/integration/README.md`](../tests/integration/README.md#deterministic-ai-provider-stub).

| Batch | CI job | Files | Forks | Timeout |
|---|---|---|---|---|
| `ai-stub` | `ai-stub` | `ai-stub-resolve-intent.test.ts` | 1 | 300s |

- **Not in `BATCH_ORDER`.** A full local run (`./run-integration-tests.sh`)
  uses the caller's live AI provider, where the scripted answers the example
  test registers do not exist, so adding the batch there would make the full run
  fail. For the same reason `--list-batches` does not list it. Run it with
  `npm run test:integration:batch:ai-stub`, which sets `AI_STUB=true`; the same
  batch without that variable deploys no stub, and the test fails at its first
  script registration.
- **What `AI_STUB=true` changes.** The runner forces `AI_PROVIDER=custom`,
  `AI_MODEL=ai-stub`, `AI_PROVIDER_KEY=ai-stub` and the in-cluster base URL of
  the stub, deploys the stub into `stub-services`, and reserves 100m CPU and
  128Mi in its headroom check. Embeddings are independent of the chat provider
  and still use the real one, so the job still needs `OPENAI_API_KEY`.
- **How the audit claims the file.** The CI matrix entry `--batch ai-stub` is
  read as a reference to the local batch of that name (see
  [Recurring audit](#recurring-audit)), so the audit attributes to it the files
  on the `BATCH_AI_STUB` line. The batch line alone would claim the file too
  (the audit counts a file listed on any `BATCH_*` line), so dropping the matrix
  entry would not orphan it.
- **`forks: 1`.** The example test registers its scripts on one shared stub and
  resets the shared knowledge base in its own `beforeAll`, so the runner keeps
  it to one worker, as for the intent batches.
- **Guarded by a unit test.** `tests/unit/ci/ai-stub-runner-wiring.test.ts`
  fails if `BATCH_AI_STUB` stops listing exactly the example test or ends up in
  `BATCH_ORDER`, if the `AI_STUB` override moves after the `--validate-env`
  branch or the mandatory environment gate, if the stub deploy moves out of its
  place (after the ID-MS stub, before the operators), if the `ai-stub` matrix
  entry or its `AI_STUB` value in the run and re-run steps is wrong, if the job
  stops keeping the default `SKIP_CNPG`, or if `max-parallel` stops admitting
  every matrix entry.
- **The first real run is CI.** The example test could not run where the
  change was written (no usable test cluster, no `OPENAI_API_KEY`, and the
  private knowledge-base submodule is absent), so the CI job
  `integration-test (ai-stub)` is its first real run. The audit and the unit
  tests above prove that the file is claimed and the wiring is in place, not
  that the job passes.

## CI matrix

`.github/workflows/ci.yml`, job `integration-test`, regroups the same files
into 15 jobs by explicit `tests:` values (file stems, or `--batch <name>` for
the three shards and for `ai-stub`), not a 1:1 mirror of the local batch names
above. The real matrix, read with the `yq` path the audit uses (here with `.name`
added; devbox's `Info: Running script ...` line is left out of the output):

```bash
devbox run -- yq '.jobs.integration-test.strategy.matrix.include[] | .name + " | " + .tests' .github/workflows/ci.yml
```

```text
version | version
base-group-1 | manage-knowledge auth-rejection
base-group-2 | openapi plugin dispatch-rest-envelope dispatch-class-trust dispatch-target-id-path malformed-request-target request-url-userinfo-logs
infrastructure | infrastructure
knowledge-rest-api | knowledge-rest-api
intent-resolution-a | --batch intent-a
intent-resolution-b | --batch intent-b
intent-resolution-c | --batch intent-c
intent-edge-cases | intent-edge-cases domain-ambiguity-override-gate dispatch-intent-no-bearer-in-response
kb-deduplication-reingest | kb-deduplication kb-reingest
kb-gitknowledgesource-sync | kb-gitknowledgesource-sync
mcp-client-auth | mcp-client-auth
spec | spec-authoring-end-to-end
audit-trail-e2e | audit-trail-e2e
ai-stub | --batch ai-stub
```

| CI job | Files |
|---|---|
| `version` | `version` |
| `base-group-1` | `manage-knowledge`, `auth-rejection` (the stem `manage-knowledge` also matches `manage-knowledge-failed-ingest-job`) |
| `base-group-2` | `openapi`, `plugin`, `dispatch-rest-envelope`, `dispatch-class-trust`, `dispatch-target-id-path`, `malformed-request-target`, `request-url-userinfo-logs` |
| `infrastructure` | `infrastructure` |
| `knowledge-rest-api` | `knowledge-rest-api` |
| `intent-resolution-a` | `--batch intent-a`: `intent-resolution-2`, `intent-resolution-5`, `intent-resolution-9`, `intent-resolution-gating-warning-messages` |
| `intent-resolution-b` | `--batch intent-b`: `intent-resolution-6`, `intent-resolution-3`, `intent-resolution-8`, `intent-resolution-10`, `intent-resolution-reasoning-summary` |
| `intent-resolution-c` | `--batch intent-c`: `intent-resolution-4`, `intent-resolution-1`, `intent-resolution-7`, `intent-resolution-location-type`, `intent-resolution-location-gate-messages` |
| `intent-edge-cases` | `intent-edge-cases-1`, `intent-edge-cases-2`, `domain-ambiguity-override-gate`, `dispatch-intent-no-bearer-in-response` |
| `kb-deduplication-reingest` | `kb-deduplication`, `kb-reingest` (the stem `kb-reingest` also matches `kb-reingest-fixture-ensure`) |
| `kb-gitknowledgesource-sync` | `kb-gitknowledgesource-sync` |
| `mcp-client-auth` | `mcp-client-auth` |
| `spec` | `spec-authoring-end-to-end` |
| `audit-trail-e2e` | `audit-trail-e2e` |
| `ai-stub` | `--batch ai-stub`: `ai-stub-resolve-intent`, run with `AI_STUB=true` (see [AI provider stub batch](#ai-provider-stub-batch-ai-stub)) |

The former single `intent-resolution` job (`tests: --batch intent`) is gone;
its check name `integration-test (intent-resolution)` is replaced by the
three shard checks. A bare stem would not work for a shard: a stem such as
`intent-resolution-1` also matches `intent-resolution-10`, and plain stems run
files in parallel (the config default `maxWorkers: 30`), which the shared-KB wipe
cannot tolerate.

### Settings keyed by job name

A matrix entry is not complete until it is covered by the settings
`ci.yml` keys by `matrix.name`. Each of these must name all three shards:

| Setting | Where in `ci.yml` | Shards | Other jobs |
|---|---|---|---|
| Job `timeout-minutes` | `integration-test` job | 240 | 180 |
| Step `timeout-minutes` | `Run integration tests` step | 150 | 90 |
| `SKIP_CNPG` | initial test step | not skipped | `true`, except `audit-trail-e2e` and `intent-edge-cases` (not skipped) |
| `SKIP_CNPG` | failed-file rerun step | not skipped | the same |
| `strategy.max-parallel` | `integration-test` job | 15: at least the number of matrix entries, so no job queues behind another | (one setting for the whole matrix) |

`tests/unit/ci/ai-integration-shards.test.ts` parses `ci.yml` and fails if a
shard is missing from any of the four name-keyed expressions or if
`max-parallel` is lower than the matrix size, so a forgotten name fails the
`build` job instead of a late, confusing integration run.

The `ai-stub` job is keyed by name too, but not by the settings above: it
falls under "Other jobs" in the table (job timeout 180 minutes, step timeout
90, `SKIP_CNPG` left at its default `true`, because the example test makes no
audit assertion). Its own setting is `AI_STUB`, `${{ matrix.name == 'ai-stub'
&& 'true' || '' }}`, in both the run step and the failed-file re-run step, so
the re-run of an `ai-stub` failure also uses the stub.
`tests/unit/ci/ai-stub-runner-wiring.test.ts` pins both lines.

Five matrix jobs do not pass `SKIP_CNPG=true` — every other job skips
CloudNativePG to save cluster resources:

- `audit-trail-e2e` needs the CNPG-backed Postgres this test itself added
  (`postgres.enabled`/`cache.enabled` default true in `charts/values.yaml`).
  Added 2026-07-17 — the file existed since PRD #40 merged the same day but
  was initially orphaned (missed both the local batch list and the CI
  matrix), caught by `audit-test-coverage` failing on the next push to
  `main`.
- `intent-resolution-a`, `intent-resolution-b`, `intent-resolution-c` (every
  shard, since each runs `intent-resolution-*` files) and `intent-edge-cases`
  need it because PRD #49 added `expectAuditResolutionPath` checks
  (`GET .../audit/resolutions/:id`) to those files. `auditResolution()` is
  fail-open (never throws) when Postgres is unavailable, so without CNPG those
  checks don't time out or error — they deterministically 404 on every call.
  Skipping CNPG for these jobs would silently mask that path rather than fail
  loudly (`ci.yml`'s own `SKIP_CNPG` comment carries this reasoning). Each
  shard therefore needs the audit database, exactly as the single
  `intent-resolution` job did.

`kb-gitknowledgesource-sync` runs in its own isolated-cluster job rather
than folding into `kb-deduplication-reingest`, sidestepping any
intra-job fork-parallelism question around shared-collection mutation
(each named matrix job gets its own Kind cluster/Qdrant instance, so
cross-job races aren't possible regardless).

## Documented exclusions

One file runs locally (in the `authentication` batch above) but is
intentionally absent from the CI matrix:

- **`copilot-provider.test.ts`** — verified accurate 2026-07-14. Self-skips
  via `test.skipIf(!shouldRun)` unless both `AI_PROVIDER=copilot` and a
  supported GitHub token env var (`GITHUB_COPILOT_TOKEN`/`GH_TOKEN`/
  `GITHUB_TOKEN`) are set (the `isCopilotProvider`/`hasToken`/`shouldRun`
  constants in `copilot-provider.test.ts`). CI's
  `AI_PROVIDER` var is not `copilot` by default, so the test correctly
  no-ops rather than failing — exclusion reason confirmed still valid.

`kb-gitknowledgesource-sync.test.ts` was excluded until 2026-07-14 on the
claim it "writes real commits to github.com/prageethwarnak/im on every run."
That claim was verified false — the file has zero imports beyond `vitest`;
every network call targets `${KB_ENDPOINT}/api/v1/knowledge*` (this
server's own REST API), and `https://github.com/prageethwarnak/im/...` appears
only as a string literal `uri` field value, never an address actually
fetched, cloned, or pushed to. The exclusion was lifted the same day (user
confirmed) — see CI matrix table above.

## Playbook Status

- Initial audit completed: 2026-07-14
- Automated script created: `scripts/audit-integration-test-coverage.sh`
- CI gate added: `.github/workflows/ci.yml` (`audit-test-coverage` job,
  blocks `integration-test` matrix)
- Stale exclusion corrected and lifted: `kb-gitknowledgesource-sync.test.ts`
  now runs in CI as its own matrix job (see above)
- Orphan caught and fixed 2026-07-17: `audit-trail-e2e.test.ts` (PRD #40)
  was missing from both the local batch list and CI matrix, caught by the
  `audit-test-coverage` CI job failing on push. Added as the `audit` batch
  and `audit-trail-e2e` matrix job (see above). PRD #49 later added two more
  jobs (`intent-resolution`, `intent-edge-cases`) to the set that enables
  CNPG rather than skipping it — see the CI matrix section above. Since
  2026-11-24 `intent-resolution` is three shard jobs, all of which enable it.
- `integration-batch-playbook` Task Master tag: complete (8/8 tasks done)
- Corrected 2026-08-05 (CR-009, external cross-agent review CR-001 on
  PR #90): the `infra`/`intent-edge` local batch rows and the
  `intent-edge-cases` CI matrix row had each drifted out of sync with the
  files their `BATCH_*`/`tests:` definitions actually run (missing
  `resource-check.test.ts`/`resource-check-bash.test.ts` and
  `domain-ambiguity-override-gate.test.ts` respectively), and the CNPG note
  undercounted the exempted jobs (three, not one). All other rows in both
  tables were re-verified against `run-integration-tests.sh` and `ci.yml`
  directly and found accurate.
- Corrected 2026-11-24 (OpenSpec change `speed-up-ai-integration-jobs`,
  stage 2): the `intent` local batch row was stale (it listed
  `intent-resolution.test.ts`, which no longer exists, and only 2 of the 12
  files `BATCH_INTENT` runs); the `kb` row missed
  `kb-reingest-fixture-ensure.test.ts` (added by stage 1); the CI matrix is
  now 14 jobs, with the single `intent-resolution` job replaced by the shard
  jobs `intent-resolution-a|b|c` (batches `intent-a|b|c`, not in
  `BATCH_ORDER`); five jobs, not three, keep CNPG; and the audit now
  resolves a `--batch <name>` matrix entry to its `BATCH_<NAME>` line and
  fails on an unknown name. Every file named in the tables above was checked
  to exist in the tree, and every batch name against its `BATCH_*` line in
  `run-integration-tests.sh`.
- Updated 2026-11-29 (OpenSpec change
  `show-interpreted-query-and-reasoning-status`): the new
  `intent-resolution-reasoning-summary.test.ts` is in `BATCH_INTENT` and in
  `BATCH_INTENT_B` of `run-integration-tests.sh`, so the file counts in this
  document went from 13 to 14 `intent-resolution-*` files, the `intent` row and
  the shard B and CI `intent-resolution-b` rows list it, and the audit now
  prints 38 files (it printed 36 on 2026-11-24; see above). No CI matrix entry
  changed: `intent-resolution-b` still runs `--batch intent-b`, so the new file
  reaches CI through the shard. The audit, the `--list-batches` listing, the
  `yq` matrix listing and the two unit tests of the shard partition and the
  audit (62 tests: 49 and 13) were re-run on this tree and match what this
  document shows.
- Updated 2026-12-01 (OpenSpec change
  `add-ai-provider-stub-for-integration-tests`): the new
  `ai-stub-resolve-intent.test.ts` is on the `BATCH_AI_STUB` line of
  `run-integration-tests.sh` (not in `BATCH_ORDER`) and runs in CI as the new
  matrix job `ai-stub` (`--batch ai-stub`, with `AI_STUB=true`). The CI matrix
  went from 14 to 15 jobs and `max-parallel` from 14 to 15, and the audit now
  prints 39 files (it printed 38 on 2026-11-29; see above). The audit, the
  `--list-batches` listing, the `yq` matrix listing and the two unit tests of
  the shard partition and the audit (62 tests: 49 and 13, unchanged) were
  re-run on this tree and match what this document shows. The example test
  itself has not run yet: its first real run is the CI job
  `integration-test (ai-stub)`.
- Next audit due: whenever a new integration test file is added, or every
  2 weeks — whichever comes first (see `.taskmaster/docs/integration-batch-playbook-prd.txt`)

## Recurring audit

```bash
devbox run -- ./scripts/audit-integration-test-coverage.sh
```

(`npm run audit:test-coverage` runs the same script, but it needs `yq` on
the `PATH`, which only devbox provides.) It fails with a list of any
`tests/integration/**/*.test.ts` file not claimed by a local batch, a CI
matrix job, or the exclusions above. Also runs as a required CI job
(`audit-test-coverage`) ahead of the `integration-test` matrix. See
`docs/analysis/integration-test-coverage.md` for the fuller architectural
writeup (coverage-gap analysis per tool, not just per file).

A matrix entry of the form `--batch <name>` is read as a reference to the
local batch of that name: the audit attributes to the entry the files on that
batch's `BATCH_<NAME>` line (name upper-cased, dashes to underscores, the way
`run-integration-tests.sh` resolves it), and does not use the name as a
filename filter. A name with no such line fails the audit and names the
entry. With the matrix entry `intent-resolution-c` pointed at a batch that
does not exist (`--batch intent-x`, on a throwaway copy of the tree; the
tracked `ci.yml` is unchanged):

```text
ERROR: CI matrix entries select a local batch that is not defined:
  --batch intent-x   (no BATCH_INTENT_X= line in tests/integration/infrastructure/run-integration-tests.sh)

Fix the `--batch` name in the entry's `tests:` value in .github/workflows/ci.yml, or
add the missing BATCH_* line to tests/integration/infrastructure/run-integration-tests.sh.
```

and the script exits 1. What the audit does **not** check is that the shards
partition the suite: it unions every `BATCH_*` line, `BATCH_INTENT` included,
so a file removed from one shard but still listed by `BATCH_INTENT` stays
"claimed" and the audit stays green. That check is
`tests/unit/ci/ai-integration-shards.test.ts`:

```bash
npx vitest run --config=vitest.unit.config.ts tests/unit/ci/ai-integration-shards.test.ts tests/unit/ci/audit-integration-test-coverage.test.ts
```

```text
 Test Files  2 passed (2)
      Tests  62 passed (62)
```

(49 tests in the shard test, 13 in the audit test; the audit's `--batch`
behavior, including this limit, is pinned by `audit-integration-test-coverage.test.ts`.)
