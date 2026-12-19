## Why

A full CI run in the mirror takes a median of 23.5 minutes (63 successful runs, p90 26.4, maximum 31.6; it was 20.9 on 2026-11-28), and every pull request, a docs-only one included, waits for it. Measured on three runs (21.3, 24.3 and 24.9 minutes, about 155 runner-minutes each, `baseline-evidence.md`):

- The 17 `integration-test` jobs wait for the whole `build` job (5.6 to 7.5 minutes, of which the unit tests take 3.5 to 4.8) with `needs: [build, audit-test-coverage]` (`.github/workflows/ci.yml:208`), but they use only its `secrets-available` output and the `docker-images` artifact. An images-only path takes about 1.5 to 1.75 minutes.
- Each integration job spends 1.1 to 2.3 minutes in `Free disk space` (eight serial `sudo rm -rf`) before anything else, though nothing waits for it until the cluster is created.
- The longest AI jobs, the three `intent-resolution` shards, run 14 to 18 minutes each, 5.1 of them fixed setup and cluster bring-up and 9.3 to 10.5 of them tests, because 14 files share three clusters.

On 2026-12-17 the owner decided that risk-based job selection (the deferred change `risk-based-ci-job-selection`) stays deferred, because it skips tests and would shorten only about 12% of pull requests, and that a speed-up which skips nothing is welcome at about 50% (GitHub issue #746). This change is that speed-up. The earlier shard design (`speed-up-ai-integration-jobs`, D5) stopped at three shards because the build wait plus the slowest other job set a floor of about 16 minutes; the first part below lowers that floor, which is why the third part pays off only together with it.

## What Changes

- **An `images` job, so the integration jobs stop waiting for the unit tests.** A new job `images` (checkout, Node, `npm ci --ignore-scripts`, `Build project`, the secrets check, the Docker build and `docker save`, the upload of `docker-images`, the fork notice) outputs `secrets-available`. `integration-test` needs `[images, audit-test-coverage]` and reads `needs.images.outputs.secrets-available`. The job `build` stays and keeps lint, type-checks, the unit tests and the plugin unit tests, and still gates the result. `report-to-source` gets `images` in `needs` and a `RESULT_IMAGES` variable, and `scripts/post-mirror-ci-status.sh` and its tests take one more per-job result, so a job that did not report cannot hide. Saves 4.1 to 5.8 minutes.
- **The disk cleanup overlaps the setup.** In each integration job the eight `rm -rf` run in the background and the job waits for them before the step that creates the cluster. Saves about 1 minute.
- **The disk cleanup runs only when the runner needs it, and every job records its disk use (GitHub issue #766, D8).** The cleanup step reads the free space on `/`; at or above a threshold (50 GB to start, set from the measured peak growth of a job) it logs `skipped: N GB free, threshold M GB`, removes nothing and the wait returns at once; below it, or when `df` cannot be read, the removal and the wait run as above. A sampler step after the wait and a last step that runs also when a test failed print `df -h /`, `docker system df` and the highest sampled use. Saves 0.7 to 1.4 minutes of a run and 17.6 to 21.5 runner-minutes (three runs of 2026-12-17), and has an experiment of its own before it merges.
- **Six AI shards instead of three.** `intent-resolution-a` to `-f` run `--batch intent-a` to `intent-f` (`BATCH_INTENT_A` to `BATCH_INTENT_F` in `run-integration-tests.sh`), an exact partition of the 14 files, one worker and one cluster each, measured from seven mirror runs: a 5.5 minutes of tests, b 5.5, c 5.0, d 4.7, e 4.5, f 4.5, so each shard job takes about 9.5 to 10.6 minutes against 14.4 to 15.6 today. Every shard name is listed wherever the workflow keys a setting by job name, and `tests/unit/ci/ai-integration-shards.test.ts` changes from three to six.
- **An experiment before the change is called done**, with the protocol and stop conditions of the earlier shard change: three mirror runs, and a fall back to three shards (keeping the first two parts) on any rate-limit signature, new assertion failure or queue time above 5 minutes.
- Expected: a median of about 12 to 13 minutes, 45 to 50% less. The long pole becomes `intent-edge-cases` (about 10 to 11 minutes). No test is skipped, weakened or renamed, and the check names `integration-test (<name>)` and `mirror-ci` do not change; three names (`intent-resolution-d`, `-e`, `-f`) are added, and the files behind `-a`, `-b` and `-c` change.

## Capabilities

### New Capabilities
- `ci-job-dependencies`: what the integration jobs wait for (the image build and the coverage audit, never lint or the unit tests), that they run only when the secrets are available, that the disk cleanup does not delay the work it precedes and runs only when the runner needs the space, that every job records its disk use, and that the final report waits for every job and carries one result per job.

### Modified Capabilities
- `ai-integration-job-throughput`: the scenario "One shard fails and the others pass" no longer counts the shards (it says "the other two pass"); a new requirement states the rule that `intent-resolution-location-type` shares its shard with a larger file, which today lives only in a unit test and which the six-shard partition must keep.

## Impact

- `.github/workflows/ci.yml` (new job `images`; `integration-test` needs, condition and matrix; `Free disk space`, the sampler and the last report step of the disk use; `report-to-source`), `scripts/post-mirror-ci-status.sh`, `tests/integration/infrastructure/run-integration-tests.sh` (the shard batches, the header comments), `scripts/audit-integration-test-coverage.sh` only if it needs the new names.
- Tests: new `tests/unit/ci/ci-job-dependencies.test.ts`; updated `tests/unit/ci/ai-integration-shards.test.ts`, `mirror-ci-status-script.test.ts` and `mirror-workflows.test.ts`, and three more that read `ci.yml` and failed against the new layout (found when the work was done): `plugin-unit-tests-step.test.ts` and `plugin-typecheck-tests-step.test.ts` (the Docker build is no longer in `build`, so the order check is made only where that build exists) and `pod-log-artifact-step.test.ts` (it reads the Docker upload from `images`).
- Docs: `docs/integration-test-coverage.md`, `docs/dev/ci-mirror.md`, `docs/troubleshooting.md`, `docs/dev/integration-testing-guide.md`, `CONTRIBUTING.md` and `tests/integration/README.md` where they name the jobs or the shards; a changelog fragment.
- Costs: about 12 to 15 more runner-minutes per run (8 to 10%), about 40% more simultaneous calls on the one shared AI provider token, 21 jobs at a run's widest point (17 today) against an account limit of 60 concurrent jobs that busy days already reach (`baseline-evidence.md` E8), and a pull request whose lint or unit tests fail now also spends its integration minutes before the next push cancels them. Rollback is one revert of the change; nothing is migrated.

## Non-goals

- Skipping, selecting or weakening any job or test by path or risk (the deferred `risk-based-ci-job-selection` stays as it is).
- A pre-built cluster image or any change to cluster bring-up (about 1 minute for 1.5 to 2 days of work; not chosen by the owner).
- Sharding `intent-edge-cases` or the other non-AI jobs, or any change to what a test asserts.
