## Why

When an integration test fails in CI, the server evidence for it is gone. On the first CI run of PR #186, `integration-test (intent-resolution-b)` failed once in `intent-resolution-6.test.ts` (run 45328252116). The assertion failed at 04:56:33Z (line 721 of the job log), but the runner's pod-log dump (`kubectl logs --tail=500`, 500 lines, about 120 KB as rendered in the job log) covers only 04:57:00.991Z to 05:02:22Z, because the rest of the shard kept writing log lines after the failure. The failing request's server log was never captured, so the failure is still unexplained (recorded as such, not called a flake).

## What Changes

- The runner (`tests/integration/infrastructure/run-integration-tests.sh`) stages the nlp-ms pod log the cluster still retains (the whole retained log, not the last 500 lines), a metadata record (pods, restart counts, line count) and its own captured error text in a private staging directory, screens them, and publishes only the screened files into `./tmp/nlp-ms-pod-artifact/`, at its existing failure-capture point (Step 3b). The existing `--tail=500` dump stays exactly as it is, and the capture prints only a fixed one-line status, so the CI rerun step's grep input is unchanged.
- The capture moves into a function so it can be exercised without a cluster (the existing `resource-check-bash.test.ts` already runs real runner functions against a stub `kubectl`).
- The capture checks every file it writes (log, metadata, captured error text) for the values of the four CI credential variables the runner receives (`AI_PROVIDER_KEY`, `OPENAI_API_KEY`, `NLP_MS_GIT_TOKEN`, `GHCR_TOKEN`) before publishing, and withholds any file in which one is found; everything the capture runs (`kubectl` and every helper) has its output redirected to a private file, so nothing but a fixed status line reaches the runner's output and a failing helper cannot abort the runner.
- `ci.yml` uploads the files under `./tmp/nlp-ms-pod-artifact/` (three exact file names, in directories the capture created) as artifact `nlp-ms-pod-log-<matrix entry>-attempt-<run attempt>` whenever the initial integration run failed and the job was not cancelled (`!cancelled()`), including when the rerun then passed, with 7-day retention. The upload is non-fatal (`continue-on-error`) and a failed upload prints a warning, so the job's verdict is never changed.
- A one-off scan for credentials in a real captured log is part of the change's verification.
- No change to what the CI rerun step greps (`integration-full.log`), to any test, to production code or to any API.

## Capabilities

### New Capabilities
- `ci-failure-diagnostics`: what a failed integration run in CI must leave behind for diagnosis (the retained nlp-ms pod log of the failing run with a metadata record, as a downloadable artifact, without changing the job log, the transient-failure rerun input or the job's verdict).

### Modified Capabilities

None.

## Impact

- `tests/integration/infrastructure/run-integration-tests.sh` (new capture function and its call at Step 3b).
- `.github/workflows/ci.yml` (one new step in the `integration-test` job, after the rerun step).
- New tests: a runner-function test with a stub `kubectl` and a workflow-shape unit test under `tests/unit/ci/`.
- Docs: `docs/troubleshooting.md` (where to find the artifact), `docs/integration-test-coverage.md` if a new test file is listed there.
- CI cost: one artifact per failed shard run, about 120 KB per 500 lines of log (a long shard's whole log is expected to be about 1 MB, to be measured); no extra job time on green runs.
- Not in scope: the agentic-tools pod log (open question in the design), the unexplained `intent-resolution-6` failure itself, and any change to the rerun heuristics.
