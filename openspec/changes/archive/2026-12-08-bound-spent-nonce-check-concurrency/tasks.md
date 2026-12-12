## 1. Design

- [x] 1.1 Options (semaphore, cache, rate limit, leave) weighed with the repository's facts (design D1): no dispatch rate limiter exists, no caller identity exists, and the chosen option needs no new dependency, configuration or refusal code, so the human design gate does not apply.

## 2. Unit tests first (RED)

- [x] 2.1 `tests/unit/db/spent-nonce-store-check-flood.test.ts`: with a model of the pool (4 connections, first-come queue, 400 ms checkout timeout, 150 ms checks), 40 callers check one verdict in a loop while 5 spends are made; the spends must all be `spent` and fast. Verified RED against the unlimited store: the spends were refused with the pool's checkout timeout.
- [x] 2.2 The same file: the surplus beyond `maxInFlight + maxWaiting` is refused at once; checks within the limit are answered; spends are not limited; a queued check at its deadline rejects and leaves the queue, and its slot is not lost.
- [x] 2.3 `tests/unit/db/spent-nonce-store.test.ts`: against a real Postgres, 20 spends during a flood of 200 callers are all `spent`.
- [x] 2.4 `tests/unit/tools/dispatch-intent-spent-nonce-store.test.ts`: a check refused for load is `SPENT_NONCE_STORE_UNAVAILABLE`, no token, `reason: busy` in the log.

- [x] 2.5 Review CR-001 of PR #495 (RED first): the model pool counts requests waiting for a connection (21 against the limit of 2 before the fix), a connection served late is returned unused, and on a real pool of 4 held by `pg_sleep` statements `pool.waitingCount` reached 19 against the limit of 2 before the fix. CR-002: the limit is at least 1. CR-003: the queued-check timeout test runs on fake timers, so the waiter's own timer is the one that ends it.

## 3. Implementation

- [x] 3.1 `src/db/db-error-fields.ts`: `SpentNonceStoreBusyError`, reason `busy`.
- [x] 3.2 `src/db/spent-nonce-store.ts`: `SPENT_NONCE_CHECK_LIMITS` (floor of 1), the gate, `isVerdictSpent` through it, the slot kept until the connection request has ended (`underDeadline`'s `onConnectionDone`), a late connection returned unused for a check, the backstop.

## 4. Docs and changelog

- [x] 4.1 `docs/analysis/deployment-configuration.md`: the pool note replaced by the limit, the failure mode it leaves, and the `busy` reason.
- [x] 4.2 `changelog.d/422-bound-spent-nonce-check-concurrency.bugfix.md`.
- [x] 4.3 Sync the delta into `openspec/specs/dispatch-confirmation-gate/spec.md` after `share-dispatch-spent-nonce-store` is archived (archive order: that change first; this one adds a requirement that refers to its requirements).

## 5. Verification

- [x] 5.1 Scoped runs: `spent-nonce-store`, `dispatch-intent-spent-nonce`, `confirmation-tokens`; `npx tsc --noEmit`; `npm run lint`; `npm run typecheck:tests`.
- [x] 5.2 No integration test is edited, and none of those that exist exercises the store pool under load.
