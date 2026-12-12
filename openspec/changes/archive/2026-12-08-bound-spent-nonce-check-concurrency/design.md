## Context

`isVerdictSpent` (`src/db/spent-nonce-store.ts`) runs one `SELECT` on a connection of the store's pool of 4 under the 3 s end-to-end deadline. A real write's `spend` runs one transaction on one connection of the same pool. pg-pool queues checkouts first-come, first-served with a 2 s checkout timeout. The server has no rate limit on `dispatchIntent` and the store sees no caller identity: the only limiter in `src/interfaces/mcp.ts` bounds MCP sessions, not dispatch calls, and authentication is one shared bearer token, so there is no caller to key a limit on.

## Decisions

**D1. Cap the checks in the store, not the callers.** Options weighed:

- (a) a semaphore on the check path (chosen). It needs no caller identity, no new configuration and no new refusal code, and it fixes the starvation at its cause: checks can no longer hold more than their share of the pool. Memory mode is untouched.
- (b) a short cache of "not spent" results by verdict id. Rejected: it does not bound the load (a flood of distinct valid verdicts, or one verdict after its entry expires, still reaches the store), it adds a memory structure to bound, and a per-process cache can answer "not spent" for a verdict another replica has just spent, which weakens the check this branch exists for (cross-agent review CR-001 of #350).
- (c) a per-caller or global rate limit on `dispatchIntent`. Rejected: the repository has no such mechanism, a per-caller key does not exist (one shared token), and a limit needs a new configuration knob and a new refusal for every dispatch, not only the bootstrap check. That is a design change the owner has not asked for.
- (d) leave it documented. Rejected: the audit finding is real and (a) is small.

**D2. The limit.** `maxInFlight = max(1, pool size - 2) = 2`. The floor of 1 is deliberate (cross-agent review CR-002 of PR #495): a pool of 2 or fewer would otherwise refuse every bootstrap check, and a preview that cannot get a token is a worse outage than a smaller reserve for spends; with the floor a tiny pool still issues tokens and the reserve shrinks to what the pool leaves. The pool is a constant 4 today. A spend holds one connection for four statements, and a prune run holds one batch at a time; reserving two keeps a connection for a spend even while a prune batch runs and the checks are at their limit. A check is one indexed `SELECT`, so two at a time answer far more than any honest caller posts. `maxWaiting = 8`: a short burst of honest previews waits a few milliseconds for a slot; a flood is refused at once instead of queueing without bound. Both are constants beside the pool settings, not configuration.

**D3. The wait is inside the deadline, and the slot outlives the deadline.** A check waits for its slot for at most the store deadline. A waiter that times out leaves the queue and rejects with the existing `SpentNonceStoreDeadlineError`; a waiter that is granted a slot runs under the time that is left of the deadline, and rejects at once when none is. The check is answered at that deadline, but its slot is given back only when it no longer holds or waits for a connection: its client has been released, its request for a connection has failed, or a connection served after the deadline has been given back (cross-agent review CR-001 of PR #495). Giving the slot back at the deadline would leave the request in pg-pool's queue (up to its 2 s checkout timeout) without a slot to count it, so checks could queue more requests in front of the spends than the limit says; measured on a real pool held by long statements, `waitingCount` reached 19 that way, against the limit of 2. So the gate bounds the checks in flight and the checks waiting for a connection. A connection that reaches a check after its deadline has run no statement, so it goes back to the pool as it is instead of being destroyed (the spend and prune paths keep releasing a late checkout with an error, design D5 of `share-dispatch-spent-nonce-store`). A backstop gives the slot back the pool's checkout timeout plus 500 ms after the deadline, so a pool that never settles a request cannot take the slots for good; pg-pool itself always settles a request within its checkout timeout.

**D4. The refusal.** A check over the limit rejects with `SpentNonceStoreBusyError` (a fixed message, no text of the caller). `dispatchIntent` already turns any error from the check into `SPENT_NONCE_STORE_UNAVAILABLE` with no token ("Try again."), and logs the fields of `dbErrorFields`, which maps this error to `reason: "busy"`. It is a fail-closed refusal of a preview's bootstrap token, never of a confirmed write.

## Risks

- [A flood still denies other callers their bootstrap token] -> The store sees no caller. The flood cannot reach a confirmed write: a spend does not pass the gate. The caller retries ("Try again"). A per-caller limit would need an identity the server does not have; recorded as the failure mode this change leaves.
- [Per-process gate with several replicas] -> Each replica has its own pool and its own gate, so the starvation is fixed per replica; the database sees at most 2 checks per replica.
- [The gate's counters drift if a slot is not given back] -> The slot is given back once, by `underDeadline` when the operation's connection is done, with the backstop of D3 for a pool that never settles; the waiter timeout, the late checkout, the failed checkout and the backstop are tested.
- [Honest concurrent previews refused] -> Up to 10 (2 + 8) checks in a process are served at once; each takes about a millisecond. The refusal says "Try again".

## Migration

None. Reverting the change restores the unbounded check.
