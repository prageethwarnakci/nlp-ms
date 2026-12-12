`run-integration-tests.sh`'s `--rerun-failed` and `--changed` code paths now
pin `--poolOptions.forks.maxForks=1` when invoking vitest, matching the
`--batch intent` path's existing fix (Cross-Agent Review CR-001, PR #135)
for the same `intent-resolution-N.test.ts` shared-setup race. Previously
these two paths had no batch context and fell back to
`vitest.integration.config.ts`'s default `maxForks: 30`, letting concurrent
files race on `setupIntentResolutionKb()`'s unsynchronized delete-all-then-
reingest against the shared Qdrant collection.
