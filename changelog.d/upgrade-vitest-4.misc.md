## Upgrade vitest and @vitest/ui to 4.1.12 and drop the four vitest-chain audit exceptions

`vitest` and `@vitest/ui` move from `^3.2.4` to `^4.1.12` (the lockfile had 3.2.6). `vite` stays on 7.x: it is now a direct devDependency (`^7.3.8`) instead of floating to 8.x, so the test toolchain keeps the transformer the two vitest configs were written for. The lockfile goes from 618 to 609 packages (11 removed, among them `tinypool` and `vite-node`; 2 added; 15 version changes). `engines` is unchanged.

Audit: with the 4.1.12 lockfile and an empty `.nsprc`, `better-npm-audit audit --level moderate` exits 0 and lists only `GHSA-866g-f22w-33x8` (`@ai-sdk/provider-utils`, low), which is below the moderate level CI uses. The four `.nsprc` entries (`GHSA-5gmw-xhrv-c9v3`, `GHSA-85c8-ppgw-ccpr`, `GHSA-qxg6-89mg-rqv8`, `GHSA-82fw-gwwq-j7x9`) are removed and `.nsprc` is now `{}`. The `GHSA-82fw-gwwq-j7x9` note said only vitest 5.0.0 would clear it; the advisory data does not bear that out (vulnerable `>= 2.1.0, < 4.1.11`, first patched 4.1.11) and the audit passes on 4.1.12. Removing the entries is housekeeping: with the new lockfile the audit also passed with the old entries marked expired.

Changes the vitest 4 migration forced in this repository:

- `vitest.integration.config.ts` replaces `poolOptions.forks.maxForks: 30` with a top-level `maxWorkers: 30` (`pool: 'forks'` stays). vitest 4 removed `poolOptions`.
- `tests/integration/infrastructure/run-integration-tests.sh` passes `--maxWorkers` instead of `--poolOptions.forks.maxForks` in its three vitest invocations (the batch path, `--changed` and `--rerun-failed`). On 4.1.12 the old flag is rejected with `Unknown option --poolOptions`. The one-worker serialization of the intent batches, `--changed` and `--rerun-failed`, which avoids the shared-KB race, is kept. The runner's batch definitions keep their historical `maxForks` field name. Comments and docs that named the old shape are updated where they would otherwise be wrong.
- `tests/integration/infrastructure/vitest-invocation-race-guard.test.ts` now expects `--maxWorkers` and fails if `poolOptions` returns to the runner.
- Five arrow-function `EmbeddingService` constructor mocks in `knowledge-ingestion.test.ts`, `manage-knowledge-search-filter.test.ts` and `manage-knowledge-search-rerank-wiring.test.ts` became `function` implementations, because vitest 4 fails a `new` call on an arrow-function mock ("is not a constructor"). Those three files failed on 4.1.12 before the change and pass after it.

Not changed: vitest 5.x, anything under `@ai-sdk`, the audit level, `GHSA-866g-f22w-33x8` (low, unfixed; its own follow-up if its severity rises to moderate or above), and the Node versions in CI and the images.
