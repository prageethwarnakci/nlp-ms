## Why

The Postgres spent-nonce store has a dedicated pool of 4 connections (`SPENT_NONCE_POOL_SETTINGS.max`, `src/db/spent-nonce-store.ts`). It serves the spend of a real write and `isVerdictSpent`, the check that runs before a bootstrap token is issued (`src/tools/dispatch-intent.ts`, the `bootstrap && verdict.status === 'valid'` branch). The check never spends its verdict, so an authenticated caller can post one valid, ready verdict again and again without a token, and every call reaches the store. Once the 4 connections and the pool's checkout queue are taken by checks, a spend waits behind them until the 2 s checkout timeout or the 3 s store deadline and is refused with `SPENT_NONCE_STORE_UNAVAILABLE`. That is fail-closed, so single use holds, but it denies confirmed writes for as long as the flood lasts (GitHub issue #422, finding A1-04 of the security audit of #350). Before #350 the check was an in-memory lookup.

## What Changes

- The store limits the bootstrap check: at most `SPENT_NONCE_CHECK_LIMITS.maxInFlight` (the pool size minus 2, at least 1, so 2) checks hold a connection or wait for one at once, and at most `maxWaiting` (8) more wait their turn, under the same 3 s end-to-end deadline as the check itself. A further check is refused at once with a new `SpentNonceStoreBusyError`.
- A check keeps its slot until its request for a connection has ended, not only until its deadline, so the requests it leaves in the pool's queue are bounded too; a connection served to it late goes back to the pool unused.
- The dispatcher is unchanged: any error from the check already becomes `SPENT_NONCE_STORE_UNAVAILABLE` with no token (design D5 of `share-dispatch-spent-nonce-store`). The log line's `reason` gains one value, `busy`.
- Spends are not limited, so a spend always finds a connection that checks do not hold; the 2 connections the checks leave also serve a prune batch.
- The deployment guide's note that a flood "can take all of them" is replaced by the limit and what a flood still costs.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `dispatch-confirmation-gate`: one added requirement, "A flood of bootstrap checks cannot take every spent-nonce connection". The requirements it builds on ("A store failure refuses the write and sends nothing" and the store requirements) are added by the not yet archived `share-dispatch-spent-nonce-store`, so this delta is ADDED and is synced into `openspec/specs/` after that change is archived.

## Impact

- Code: `src/db/spent-nonce-store.ts` (the gate, `SPENT_NONCE_CHECK_LIMITS`), `src/db/db-error-fields.ts` (`SpentNonceStoreBusyError`, reason `busy`). `src/tools/dispatch-intent.ts` and `src/tools/confirmation-tokens.ts` are unchanged.
- Tests: `tests/unit/db/spent-nonce-store-check-flood.test.ts` (new), `tests/unit/db/spent-nonce-store.test.ts` (a real-Postgres flood), `tests/unit/tools/dispatch-intent-spent-nonce-store.test.ts` (the refusal for load). No integration test is edited.
- Docs: `docs/analysis/deployment-configuration.md`; changelog fragment `422-bound-spent-nonce-check-concurrency.bugfix.md`.
- MCP tool schemas, REST paths, the refusal code and message, the chart, configuration and dependencies: unchanged. No migration; reverting restores the unbounded check.
- What it leaves: a flood still makes bootstrap checks of other callers wait or be refused (`SPENT_NONCE_STORE_UNAVAILABLE`, no token), because the store sees no caller. The limit is per process: with several replicas each holds its own gate and its own pool. The memory store is not affected. A flood also still costs the server its normal request handling; this change bounds only the store's connections.
