## Why

The slowest integration job of a mirror run sets the run's wall-clock (84 s for `images`, then that job). Mirror run 50039406485 (three attempts, 11.7, 11.5 and 11.8 minutes, median 11.7) had `intent-edge-cases` as its slowest job in each attempt (599 s in attempt 1), and across 17 runs of 2026-12-17 with the same six-shard layout it was the slowest of the 20 integration jobs in 15 of them (a shard was in the other 2). An earlier look at GitHub issue #775 found that moving files between the six shards cannot shorten the run alone: the edge job's test phase (398 s median, 360 to 459) is one file, `intent-edge-cases-1.test.ts`, with 35 tests (83 s of start-of-file ingest, then about 315 s of tests), and the other four files of that job finish by 220 s. On 2026-12-17 the owner approved the way past that floor (GitHub issue #775, retitled, and its comment of 14:01 UTC): cut that file in two, move the six AI shards' files so that none is longer than the edge job's new length, and prove it with the same three-run experiment as before. `baseline-evidence.md` holds the measurements.

## What Changes

- **`intent-edge-cases-1.test.ts` is cut in two by moving tests, none changed.** Its first 13 tests (through "resolves RAN energy across multiple phrasings") move, with their titles and bodies unchanged, to a new `tests/integration/tools/intent-edge-cases-3.test.ts`; the file keeps tests 14 to 35, which are the ones other files cite by name. The two parts run as concurrent forks in the `intent-edge-cases` job next to `intent-edge-cases-2` and the three other files, like the files already there. Predicted test phase of the job: 398 s to about 248 s, so the job goes from about 600 s to about 450 s. The full test names of the five files at `main` and of the six files after are the same 65 names (35 + 20 + 1 + 5 + 4 before, 13 + 22 + 20 + 1 + 5 + 4 after; `baseline-evidence.md` E6).
- **The 14 `intent-resolution-*` files are redistributed over the same six shards** (`BATCH_INTENT_A` to `BATCH_INTENT_F`, still `%1%480000%`, still one cluster each, still an exact partition with `location-type` next to a larger file): a `gating-warning-messages`, `7`, `10`; b `reasoning-summary`, `location-gate-messages`, `9`; c `6`, `8`; d `1`, `5`; e `2`, `location-type`; f `4`, `3`. By the median spans of 17 runs the shards' tests take 321, 313, 323, 324, 299 and 322 s (the slowest was 357 s), so the slowest shard job goes from about 575 s to about 526 s and no job is longer than that.
- **The KB fixture helper retries a lost concurrent ingest up to 7 times, not 5.** The job has six forks writing the location registry uri at the same moment (it had five), the helper's cap was set when four forks wrote (cap = writers + 1), and each round of conflicts has only the guarantee of one winner, so six writers of a uri can need six attempts for their initial ingests (restores that rewrite a document are not covered; design D4 names that residual risk). The cap becomes 7 (a requirement replaced by one with the new bound, see the delta spec), and `tests/unit/ci/ai-integration-shards.test.ts` now fails when the job gains a writer and the cap does not follow. This is an addition the split needs, not something the issue asked for, and it is a one-constant revert if the owner prefers the residual risk (design D4).
- **No change to `ci.yml`.** The edge job's `tests:` value is the bare stem `intent-edge-cases`, which vitest matches against every file path, so the new file runs without a workflow edit; the coverage audit resolves the stem the same way. A unit test pins the six files the job reaches and that the local `intent-edge` batch lists the same six. The job count stays 20; the matrix, the name-keyed timeouts and `SKIP_CNPG` are untouched.
- **An experiment before the change is called done**, with the protocol and stop conditions of the earlier changes (design D6): the pull request's own run and two whole-run re-runs of the same commit, one after the other, compared with the 11.7-minute baseline.
- Expected: a median wall-clock of about 10.7 minutes (a saving of 0.9 to 1.2 minutes, predicted from 17 runs), no test skipped, weakened or renamed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `ai-integration-job-throughput`: the fixture helper's retry bound follows the number of concurrent writers (5 attempts become 7, and the rule "writers plus one" is stated); a new requirement says the local `intent-edge` batch and the CI `intent-edge-cases` job run the same files. The requirements on the shards (exact partition, one worker, name-keyed settings, the `location-type` larger sibling) name no file and no count of files, so they stay as they are.

## Impact

- Tests: `tests/integration/tools/intent-edge-cases-1.test.ts` (35 tests become 22), new `intent-edge-cases-3.test.ts` (13 tests, moved), the header comments of `-2` and of the files that cite the edge files by name; `tests/integration/tools/helpers/kb-fixture-ensure.ts` (`MAX_INGEST_ATTEMPTS`); `tests/unit/ci/ai-integration-shards.test.ts` (new checks for the edge job's files, the local batch and the writers against the cap) and `tests/unit/ci/kb-fixture-ensure.test.ts` (the cap).
- `tests/integration/infrastructure/run-integration-tests.sh` (`BATCH_INTENT_A` to `_F`, `BATCH_INTENT_EDGE`, their comments), `eslint-suppressions.json` (the one `no-explicit-any` of the moved tests follows them), `docs/integration-test-coverage.md` and `tests/integration/README.md` where they list the files; a changelog fragment. `.github/workflows/ci.yml` and `scripts/audit-integration-test-coverage.sh` are unchanged (the audit resolves the six `--batch` entries and the bare stems as before).
- Costs: the edge job runs one more fork next to five (six concurrent ingest writers, each with its own `beforeAll` ingest of 11 documents and its own AI calls; the number of AI calls does not change, their concurrency in that job does, by one more stream of about 13 tests). Rollback is one revert; nothing is migrated.

## Non-goals

- A seventh shard or any change to the number of jobs (20 stay).
- Any change to what a test asserts, to a title, or to the order of the tests inside a file; skipping, selecting or weakening any test.
- Changing the setup cost of a job (about 200 s of runner setup and cluster bring-up), the `images` job, or the shards' one-worker, one-cluster rule.
