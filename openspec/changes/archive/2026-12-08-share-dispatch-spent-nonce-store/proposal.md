## Why

#237 made confirmation tokens and signed verdicts single-use, but they are spent in a `Map` in the server's memory
(`src/tools/confirmation-tokens.ts:121`). So one resolve result can still send its write again:
- once per extra replica (`kubectl scale`, or an HPA outside the chart);
- once more after a pod restart;
- once more during a rolling update's overlap.

Each repeat is possible within the token lifetime (default 900 s). PR #358 only stops the chart from rendering more than one
replica. Issue #350 (item 2) asks for a shared store that survives a restart.

## What Changes

- **The store moves to the audit Postgres.**
  - Spent token and verdict nonces live in a new table, `spent_nonces`, written by migration 004.
  - The server spends a token and its verdict in one transaction. It refuses on a unique-key conflict, so there is no
    check-then-write race between requests, processes or pods.
- **The token and verdict formats move one version** (token `v3`, verdict `v2`, new MAC domains). A token or verdict
  issued by an earlier version, whose spends live only in that pod's memory, no longer verifies. So the upgrade, its
  rollout overlap and a rollback are not replay windows. Confirmations in flight at the deploy resolve again. #237's
  format is unreleased, and its `breaking` fragment already tells released users this, so no release sees a second
  break.
- **A server with Postgres configured fails closed.** If the store cannot be reached or errors, a real write is refused with
  the new code `SPENT_NONCE_STORE_UNAVAILABLE` (`status: "error"`), and nothing is sent. This happens within a 3 s
  end-to-end deadline. Reads, dry runs and previews spend nothing and are unaffected. Store errors are logged as an
  SQLSTATE and a fixed reason only, never with their message text.
- **A server with no Postgres configured keeps the in-process store,** with one startup warning that says single use is per
  process. This covers no `POSTGRES_HOST`, local runs, and chart installs with `postgres.enabled=false` and no external
  database.
- **Spent entries are kept longer.** Each is kept for its lifetime plus the maximum configurable lifetime (86400 s) and the
  clock-skew allowance. So raising `DISPATCH_TOKEN_TTL_SECONDS`, or a replica's skewed clock, cannot revive a spent token.
  The server prunes old rows best-effort.
- **The chart's migrate Job renders whenever Postgres is configured,** not only when `auditRetention.enabled` is true.
  Otherwise the table would never be created, and a fail-closed store would refuse every write.
- **The pg pools get an `'error'` listener.** An idle client's connection error, for example during a Postgres restart, no
  longer crashes the server. This is a pre-existing hazard, but the store puts the pool on the dispatch path.
- **The chart's single-replica guard stays, with a new reason.** MCP Streamable-HTTP sessions are per pod, and the chart
  routes with no session affinity. Proving and lifting the guard is #406.
- **Docs follow the change:** the deployment guide, the user guide's token paragraph, the pipeline analysis, PRD #40's data
  model, and #237's design D5 and spec sentence about process memory, which now point here.

No release sees a new break:
- response shapes are unchanged;
- the new error code is additive, because the output schema's `error.code` is `z.string()`;
- the format move falls in the same unreleased window as #237's own `breaking` format change, which already covers it.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `dispatch-confirmation-gate`:
  - Spent nonces are shared by every replica and survive a restart.
  - A store failure refuses the write with `SPENT_NONCE_STORE_UNAVAILABLE`.
  - A server without Postgres keeps the per-process store and says so.

  The requirement it narrows, "Confirmation tokens expire and are used once", is still in the unarchived change
  `sign-dispatch-verdict-and-single-use-tokens`. This change therefore adds requirements, and amends that change's
  sentence about process memory so that it points here.

## Impact

- **Code:**
  - `src/tools/confirmation-tokens.ts`: a store interface with in-memory and Postgres implementations, an async spend and
    check, and a test seam.
  - `src/tools/dispatch-intent.ts`: awaits the store, and refuses on a store failure.
  - `src/db/`: a dedicated small pool for the store and the store's queries.
  - `src/db/client.ts`: the pool error listener.
- **Schema:** `migrations/004_create_spent_nonces.sql`, additive.
- **Chart:**
  - `charts/templates/audit-retention-cronjob.yaml`: the migrate Job's gate.
  - `charts/templates/deployment.yaml` and `charts/values.yaml`: the guard's wording.
- **Tests:**
  - New unit tests for the store, including concurrent spends and an unreachable store.
  - Updated dispatch harness, helm tests and migration-version test.
  - A new integration test that restarts the server, in its own CI job with CNPG.
- **CI:** one more integration matrix entry (`max-parallel` 15 → 16), and an exception for it in the `SKIP_CNPG` expression.
- **Operations:**
  - With Postgres configured, real writes now depend on Postgres being reachable.
  - On the one upgrade that introduces migration 004, new pods refuse writes until the post-upgrade migrate hook finishes.
  - Confirmations in flight at the deploy, or at a rollback, are refused once, and callers resolve again.
- **No new dependency:** `pg` is already a runtime dependency.
