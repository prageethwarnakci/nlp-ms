## Why

`integration-test (intent-edge-cases)` fails on `main` and on pull requests since #255 (GitHub issue #246) merged. #255 made a concurrent ingest of one `uri` that does not win get HTTP 409 `INGEST_SUPERSEDED` (or `INGEST_VERSION_CONFLICT`) instead of the earlier silent last-writer-wins. That job runs four test files as concurrent forks (`.github/workflows/ci.yml:298`, bare file names, `vitest.integration.config.ts` `maxWorkers: 30`), and each file ingests the same fixture URIs in its `beforeAll` through one shared helper, `writeDocs` in `tests/integration/tools/helpers/kb-fixture-ensure.ts`. `writeDocs` treats any non-success answer as fatal, so the file that loses the race fails in setup before a single test runs.

Observed in the job logs (read, not assumed):
- `main` run 46786817132 (head `84dcbde7`): `intent-edge-cases-1.test.ts` fails in `beforeAll` on `https://x/nlp-kb/location-registry.md`, stored as version 2, superseded by version 4. The other three files passed.
- PR #258 run 46791299674: `dispatch-intent-no-bearer-in-response.test.ts` fails on `https://x/surgical-slice/resolution-config.md` (version 2 superseded by 3) and `domain-ambiguity-override-gate.test.ts` fails on `https://x/nlp-kb/location-registry.md` (version 2 superseded by 3). Both at `kb-fixture-ensure.ts:281`.

The product behaves as designed (#255 design D3). The fixture helper is the caller that was written for last-writer-wins and has to handle the 409.

## What Changes

- `writeDocs` (the one write path under `ingestFixtures`, `ensureFixtures` and `installKbFixtureHooks`) resubmits the same `PUT` when the API answers with `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT`, at most 5 attempts in all, and logs each resubmission. The write counts as done only when an attempt is accepted.
- Every other outcome is unchanged: any other refusal, a response that is not a success, a request that rejects, or a fifth conflict still throws, naming the uri; the helper never reports a refused write as written.
- No assertion, no test body and no declared fixture set changes. Nothing is skipped.
- Test-only. The 409 contract, `src/core/knowledge-ingestion.ts`, `src/core/knowledge-ingest-conflict.ts`, `rest-api.ts`, `packages/agentic-tools` and the #255 OpenSpec change are untouched. Whether a superseded writer should get 409 or success-with-warning stays a separate owner decision (#255 design, Open Questions).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ai-integration-job-throughput`: a KB fixture write that loses a concurrent ingest of the same uri is resubmitted, bounded, and never reported as written while refused.

## Impact

- Code: `tests/integration/tools/helpers/kb-fixture-ensure.ts` only.
- Tests: `tests/unit/ci/kb-fixture-ensure.test.ts` (new cases, written first and seen RED on the unmodified helper).
- Changelog: `changelog.d/resubmit-superseded-kb-fixture-ingest.misc.md`.
- Not covered on purpose: the private ingest loops in `intent-resolution-shared.ts`, `manage-knowledge.test.ts`, `audit-trail-e2e.test.ts`, `spec-authoring-end-to-end.test.ts` and `intent-resolution-location-type.test.ts`. Each runs in a job where it is the only writer of its uris, or sequentially (`forks=1`); see design, "Other callers".
