## Context

See `proposal.md` for why. Line numbers are `main` at `433a574e`. The evidence behind each claim is in the research notes for
this change (issue #350 comments and PR description).

Current state:
- **The store.**
  - It is `const spentNonces = new Map<string, number>()`, with keys `token:<nonce>` / `verdict:<nonce>` and values
    `expiresAt` (`src/tools/confirmation-tokens.ts:115-121`).
  - `pruneSpent` deletes entries at `expiresAt` (`:127-131`).
  - `spendConfirmationAndVerdict` checks the token key, then the verdict key, and writes both only if neither is spent, so
    a refusal marks nothing (`:147-158`).
  - `isVerdictSpent` (`:161-164`) guards the bootstrap token.
  - All three are synchronous. The comments at `:134-135`, `:144-145` and `src/tools/dispatch-intent.ts:788-792` rest the
    race safety on "no `await` between the check and the spend".
- **Call sites.**
  - The only call sites are `dispatch-intent.ts:712` (bootstrap check) and `:793` (spend).
  - The first `await` after the spend is `dispatchOperation` at `:814`.
  - Every refusal leaves through one exit that writes the audit row (`:973-1015`, #237 D7).
- **Lifetime.** It is read on every call (`confirmation-tokens.ts:36-42`), as an integer from 1 to 86400 s, default 900.
  `MAX_CLOCK_SKEW_MS = 60_000` (`:48`).
- **Postgres.**
  - `getAuditPool()` is a lazy singleton from `POSTGRES_HOST/PORT/DB/USER/PASSWORD` (`src/db/pool.ts:15-20`).
  - Its options are `max: 10` and a 3 s connect timeout (`src/db/client.ts:22-27`). The pool has no `'error'` listener
    (`:30-41`).
  - The server's `uncaughtException` handler exits the process (`src/mcp/server.ts:22-25`).
  - Audit writes fail open, behind a shared `audit-postgres` breaker (`src/db/audit-repository.ts:36-40,147-168`).
- **Migrations.**
  - They are plain SQL, `migrations/001..003`, forward-only, applied by `src/db/migrate.ts`. Each file runs in its own
    transaction and is recorded in `_migrations`.
  - The chart runs them in a `post-install,post-upgrade` hook Job (`charts/templates/audit-retention-cronjob.yaml:55-81`).
  - That Job shares the CronJob's gate, which needs `auditRetention.enabled` and some Postgres (`:21`). The gate is pinned
    by `tests/unit/helm/audit-trail-postgres-redis.test.ts:259-264`.
- **Chart Postgres.**
  - CNPG with a 10Gi volume is on by default (`charts/values.yaml:322-336`).
  - An external database is the alternative (`charts/templates/_helpers.tpl:191-205`).
  - With neither, the server gets no `POSTGRES_*` (`:206-217`).
- **Redis.** The chart's Redis runs `--save ""` with no volume and `allkeys-lru` (`charts/templates/redis.yaml:23,43-44`).
- **Replicas.**
  - The server Deployment refuses `replicaCount > 1` (`charts/templates/deployment.yaml:1-10`, PR #358).
  - MCP Streamable-HTTP sessions live in a per-pod `Map` (`src/interfaces/mcp.ts:141,730-779`).
  - The chart's ingress, Service and HTTPRoute set no session affinity.

## Goals / Non-Goals

**Goals:**
- With Postgres configured, a nonce spent by any server process stays spent for every process, across restarts and rollouts.
- The spend is a single atomic database operation, with no check-then-write.
- When the store fails, real writes fail closed, and reads keep working.
- No token or verdict issued by a version with a per-process store can be dispatched by this version, so the upgrade
  itself is not a replay window (D10).
- Deployments without Postgres behave as today.

**Non-Goals:**
- Lifting the single-replica guard (D7). The guard was kept for MCP sessions and per-process request ids, and #406 (OpenSpec
  change `lift-single-replica-guard`) lifts it when Postgres is configured.
- Override limited to an elevated identity (#405).
- Moving the migrate hook to `pre-upgrade`. It changes the ordering of every future migration, and the archived #237 Phase 1
  design already left it to its own change
  (`openspec/changes/archive/2026-12-04-audit-accepted-dispatch-overrides/design.md:349-351`).
- Changing the token or verdict lifetime, or what is spent and when (#237 D4, D5). The token and verdict formats change only
  their version and MAC domain (D10).

## Decisions

### D1. The store is the audit Postgres

The spent nonces move to a new table in the audit database. That database is persistent (CNPG with a PV, or external), the
chart already wires it into the server, and `pg` is already a runtime dependency. So there is no new dependency or service.

*Alternatives.*
- **The chart's Redis** (named in #237's Open Questions).
  - It runs as a cache: no persistence, and `allkeys-lru`.
  - A Redis restart forgets every spent nonce, which reopens the restart hole this change closes.
  - Memory pressure can evict a spent nonce, which allows a silent replay.
  - Making it a store of record means persistence, a `noeviction` policy and a volume. That repurposes a component the
    chart documents as disposable (`redis.yaml:1-13`), and adds storage to the chart.
- **A stateless scheme.** Single use needs a record of what was spent.
- **A server-side record per resolve** (#237 D1's rejected alternative). It is the same state problem, for every resolve
  instead of every write.

### D2. The atomic spend

One transaction on one checked-out client (never `pool.query`, which may run statements on different connections):
1. `BEGIN`.
2. `INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:'||nonce, $expires) ON CONFLICT (nonce_key) DO NOTHING RETURNING nonce_key`.
   If no row comes back: `ROLLBACK`, return `token-used`.
3. If there is a verdict, the same insert for `'verdict:'||nonce`. If no row comes back: `ROLLBACK`, return
   `verdict-used`. The token row is rolled back with it, so a refusal marks nothing.
4. `COMMIT`, return `spent`.

The client is released with the error on any failure (`release(err)`), so a broken connection is not reused.

**Why this is race-free.** The primary key arbitrates:
- An insert of a key that another transaction has inserted but not yet committed waits for that transaction.
- If the other transaction commits, the insert sees the conflict and returns nothing.
- If it rolls back, the insert succeeds.

So of any number of concurrent spends of one nonce, exactly one commits.

**Why no deadlock.** Every spend inserts its token key before its verdict key, and the `token:` and `verdict:` keys never
collide. A wait cycle would need a transaction holding a verdict key while it waits on a token key, which never happens.
Postgres would detect any deadlock anyway, and that error fails closed (D5).

**`isVerdictSpent`** is `SELECT 1 FROM spent_nonces WHERE nonce_key = $1`. Any row means spent.
- Rows are pruned only long after their verdict has expired (D4).
- An expired verdict is refused before this check is reached.

*Alternative.* One multi-row `INSERT … ON CONFLICT DO NOTHING` without a transaction. It would commit the token row alone
when the verdict conflicts, which burns an honest token and breaks "a refusal marks nothing".

### D3. Which store, and the interface

`confirmation-tokens.ts` gains a `SpentNonceStore` interface:
- `spend(token, verdict?) → Promise<'spent' | 'token-used' | 'verdict-used'>`;
- `isVerdictSpent(verdict) → Promise<boolean>`.

`spendConfirmationAndVerdict` and `isVerdictSpent` become async and delegate to the active store. `dispatch-intent.ts:712`
and `:793` await them.

> Amended by OpenSpec change `make-spent-nonce-store-mode-explicit` (GitHub issue #421): the choice below is no longer
> `POSTGRES_HOST` alone. `SPENT_NONCE_STORE` (`postgres` or `memory`) names the store, and when it is unset the mode is
> `postgres` if any `POSTGRES_*` variable is set, so an empty `POSTGRES_HOST` beside other `POSTGRES_*` settings fails closed.

Selection is lazy, on first use, and cached for the life of the process, as `getAuditPool` already does:
- **`POSTGRES_HOST` set and not empty: the Postgres store.**
  - A partial or invalid configuration still selects it. `getPostgresConfigFromEnv` then throws, and that fails closed
    (D5) instead of silently falling back to memory.
  - The store has a dedicated pool, built by `createPostgresPool` from the same env, with `max: 4`. Its timeouts and the
    end-to-end deadline are in D5.
  - The pool is dedicated because a full shared audit pool (`max: 10`, also serving REST audit reads and audit inserts)
    would queue a spend until it times out. That would turn audit load into spurious refusals.
- **Unset or empty: the in-memory store.**
  - This is today's `Map`, behind the same async interface. Its check-and-set has no `await` inside it, so it stays atomic
    within the process.
  - It uses the same retention bound as D4.
  - On selection, it logs one warning saying that single use then holds per process only.

**Test isolation (cross-agent review CR-003).** A test seam, `setSpentNonceStoreForTests(store | undefined)`, installs a
store, or clears both the installed store and the cached selection. `createInMemorySpentNonceStore()` returns a fresh store
with its own size accessor. These replace `resetSpentConfirmationsForTests` and `spentConfirmationCountForTests`, which are
removed.
- Every unit test that reaches the store installs a fresh in-memory store in `beforeEach` and clears it in `afterEach`.
  That covers the shared dispatch harness (`tests/unit/tools/helpers/dispatch-intent-harness.ts:150-157`) and the direct
  spend and lookup tests in `tests/unit/tools/confirmation-tokens.test.ts:245-310`. Those tests become async.
- The selection tests save and restore `POSTGRES_HOST`, and clear the cached selection, around each case.
- One test sets `POSTGRES_HOST` to an unreachable address. It then runs a spend through the harness and through the
  direct-store path, and asserts that both use the installed in-memory store and that no connection is attempted.
- So no unit test reaches a database because a developer's shell has `POSTGRES_HOST` set.

The store code lives in `src/db/` (the table's queries and the pool) and `src/tools/confirmation-tokens.ts` (the interface and
selection). It is server-side state, so the MCP-vs-plugin boundary is unaffected.

### D4. Expiry and cleanup

- Each row stores `expires_at`, the expiry of the token or verdict it spends, as today's `Map` value.
- A row may be pruned only once `expires_at + 86400 s + MAX_CLOCK_SKEW_MS` is in the past. 86400 s is the maximum
  configurable lifetime.
  - Pruning at `expires_at` would let a nonce spent under a 900 s lifetime be spent again by a pod that later runs with a
    longer one. Raising the lifetime across a rollout is enough to cause that.
  - A replica whose clock runs ahead could also prune a row that another replica still needs.
  - The 86400 s margin covers both. The in-memory store has the same hole today and gets the same bound.
- Pruning is best-effort and runs on the server, off the request path (cross-agent review CR-002):
  - **When a run starts.** In two ways:
    - after a successful spend, when the process has not started a run in the last 60 s;
    - from a process timer every 10 minutes (`unref`'d, started when the Postgres store is selected), so cleanup does not
      depend on traffic (pass-2 CR-002).
    A run never starts while another run in the same process is still going. A spend never waits for a run.
  - **A batch** is `DELETE FROM spent_nonces WHERE ctid IN (SELECT ctid FROM spent_nonces WHERE expires_at < now() -
    make_interval(secs => $1) LIMIT 1000)`, with `$1` the retention in seconds, using the `expires_at` index.
  - **Each batch is a store operation under D5's deadline** (pass-3 CR-002). That means the same 3 s client-side deadline,
    measured from before its pool checkout, the same single settlement and `timedOut` flag, and the same disposal of a
    late or timed-out client. So a silent connection or a stuck checkout ends the batch at its deadline, as a
    `reason: deadline` error. The server's `statement_timeout` stays as a backstop.
  - **A run's limits.** It repeats while a batch deletes a full 1000 rows. It stops after 20 batches, or when 5 s have
    passed at the start of a batch, or on the first error, a deadline included. Every batch settles within 3 s, so a run
    ends within about 8 s and deletes at most 20,000 rows.
  - **The run flag.** The in-process "a run is going" flag is cleared in a `finally` when the run settles, so a failed or
    timed-out run never blocks later runs.
  - **Errors and backlog.** Any error is logged with the sanitised fields of D5 and ends the run. A run that stops at its
    batch or time cap, or on an error, logs a warning that expired rows may remain. The next run, from a spend or the timer,
    continues.
  - **The cutoff** is computed from the database's clock (`now()`), the one clock every replica shares (security audit
    A1-05). A replica whose clock runs ahead therefore cannot prune rows that other replicas still need. `expires_at`
    itself comes from the token's expiry, set on the issuing pod's clock, and the retention's 60 s skew allowance covers
    the difference.
- **Capacity is an upper bound, not a guarantee.** One process deletes at most 20,000 rows per run. What it achieves
  depends on database load, locks and errors, and several replicas pruning at once compete for the same rows. The design
  does not claim a throughput. Instead:
  - the backlog warning, logged on every capped or failed run, is the signal to watch;
  - the deployment guide gives a query for the number of prunable rows (`SELECT count(*) FROM spent_nonces WHERE expires_at < now() - interval '86460 seconds'`)
    and a manual cleanup statement.

  Expected load is far below the cap: two rows per real write, and real writes are confirmed operations.
- **Bound.** Rows are added only by spends. While prune runs keep up, the table holds the rows of the last
  `86400 s + 60 s` past their expiry. If they fall behind, the backlog grows by the write rate minus the achieved prune
  rate. The warning reports it, and the timer keeps cleaning when traffic stops. Each row is under 100 bytes plus index.
- **Clock assumption.** The same as #237 D4: server pods' clocks agree within `MAX_CLOCK_SKEW_MS`. The 86400 s margin
  makes pruning tolerant of a far larger skew. A pod clock wrong by more than a day could prune rows that are still
  needed; that pod would mis-judge token expiry in the same way.
- The audit retention CronJob is not used: it may be disabled, and audit retention is a policy, while this bound is a
  correctness rule.

### D5. A store failure fails closed

Any error from the Postgres store refuses the write. The errors include:
- the operation's deadline passing (below);
- no connection within the connect timeout;
- the statement timeout;
- `relation "spent_nonces" does not exist`;
- a deadlock;
- a configuration error from `getPostgresConfigFromEnv`;
- a commit whose outcome is unknown.

`dispatch-intent.ts` catches the error around the bootstrap check and the spend, and returns `status: "error"` with:
- `code: SPENT_NONCE_STORE_UNAVAILABLE`;
- a message that says nothing was sent and to try again;
- no `request` or `response`.

How it fits the existing behaviour:
- `status: "error"` follows `TOKEN_ERROR` (`dispatch-intent.ts:750-757`) and `BASE_URL_NOT_CONFIGURED` (`:676-679`), both
  server-side conditions.
- The output schema's `error.code` is `z.string()` (`:172-175`), so the code is additive.
- The audit row is written through the existing single exit (`outcome: error`, the code in `error_detail`).
- Reads, dry runs and previews do not touch the store, so they are unaffected.

**What is logged (cross-agent review CR-004).** A database error's `message`, `detail`, `hint`, `where` and `stack` can
carry row data, such as an offending key, which is a nonce. So none of them is logged, and the error object is never passed
to the logger. One function maps an error to these allowlisted fields:
- `sqlstate`: the error's `code` only when it matches `^[0-9A-Z]{5}$`, otherwise absent;
- `reason`: one of the fixed values `deadline`, `connect`, `statement_timeout` (57014), `undefined_table` (42P01),
  `deadlock` (40P01), `serialization` (40001), `config` (from `getPostgresConfigFromEnv`), `connection_lost` or `other`;
- `operation`: `spend`, `check`, `prune` or `pool`.

The dispatch refusal's warn line, the prune path and the pool `'error'` listener (below) all log through it. The refusal's
`error_detail` in the audit row carries only the code and the fixed message, never the database error.

**The deadline (cross-agent review CR-005).** Each store operation, spend or check, has one end-to-end deadline:
`SPENT_NONCE_STORE_DEADLINE_MS`, 3000 ms. It is measured from the start, before the pool checkout, and enforced by a
client-side timer that is independent of the server.
- **One settlement.** The operation's promise settles exactly once, by whichever comes first: the timer, or the last
  statement's result. When the timer fires first, the operation rejects at once with `reason: deadline`, and the write is
  refused. A later outcome from that operation, even a successful `COMMIT`, is ignored. A spend is reported `spent` only
  when its `COMMIT` resolved before the deadline.
- **No continuation (pass-2 CR-005).** The operation keeps a `timedOut` flag, which the timer sets. Before each
  statement, and when the pool checkout resolves, the operation checks the flag and stops. It issues no further statement
  and reports nothing.
  - A client acquired after the deadline is released at once with an error and never used.
  - A client checked out when the deadline passed is released with an error (`release(err)`), which destroys it and closes
    its socket.
- **What the server does with an abandoned transaction.** When the socket closes, Postgres ends the backend and rolls back
  an open transaction, which frees its key locks. During a network partition the server may not see the close at once. Then
  `idle_in_transaction_session_timeout: 5000` ends the abandoned transaction. A `COMMIT` that reached the server before
  that commits, and only burns the nonces. The timed-out caller has already been refused, and no continuation reports
  success, so nothing is sent for them.
- **Server-side backstops:**
  - pool `connectionTimeoutMillis: 2000`;
  - `statement_timeout: 2000` and `idle_in_transaction_session_timeout: 5000` on the store pool's connections;
  - pg's client-side `query_timeout: 2500`.
- **What the deadline bounds.** It bounds the store operation: a write refused for the store is decided within about 3 s,
  whatever the network does. It does not bound the whole response. Every dispatch response, refused or not, then awaits
  the existing fail-open audit write (`dispatch-intent.ts:980-1010`, #237 D7). That write runs on the audit pool, which has
  a 3 s connect timeout but no statement timeout, so a stalled audit database can delay any dispatch response. That gap
  predates this change and is not widened by it. It is filed as #414, so this change does not alter
  the audit contract.

**Unknown commit.** If the deadline passes or the connection drops after `COMMIT` was sent, the nonces may or may not be
spent. The write is refused and nothing is sent, so the result is safe either way.

What the refused caller can do:
- After a failure before `COMMIT`, nothing was spent, so the caller can retry with the same token.
- After a commit whose outcome is unknown, the nonces may be spent and a retry gets `TOKEN_ALREADY_USED`. This is the same
  as #237 D5's "a downstream failure spends the token".

There is no circuit breaker, so every write tries the store. A breaker could only refuse faster. The deadline already
bounds the wait, and the audit breaker must not decide dispatch.

**The pool error listener.** `createPostgresPool` attaches a `pool.on('error', …)` listener that logs the sanitised fields
above (`operation: pool`) and does not rethrow.
- pg-pool re-emits an idle client's connection error on the pool. With no listener, that error is thrown, and the server's
  `uncaughtException` handler exits.
- So a Postgres restart or CNPG switchover while idle connections are pooled would kill nlp-ms. That is pre-existing for
  the audit pool, but this change puts a pool on the dispatch path.

**The client error listener (issue #429).** The pool listener covers idle clients only. pg-pool removes its own `error`
listener from a client it hands out, and puts it back on release.
- A connection lost while an operation holds its client (a network drop, a failover, a server that vanished) rejects the
  pending statement, and then pg emits `error` on the client. With no listener on a checked-out client, that event is
  thrown, and the server's `uncaughtException` handler exits the process, instead of failing the one dispatch closed.
- So every store operation (a spend, a check, a prune batch) puts a no-op `error` listener on its client right after the
  checkout, and takes it off just before `release()`, so none pile up on a reused client. The statement's rejection is what
  fails the operation, closed and with `reason: connection_lost`, as before. The listener only keeps the event from being
  thrown. The audit write has the same listener (#414, cross-agent review CR-002).
- A client released at the deadline is destroyed with its listener already off. The pool's own listener is back on from the
  release, so a loss that arrives after that is the pool listener's, not the store's.

### D6. Schema, migration and the migrate Job's gate

`migrations/004_create_spent_nonces.sql`:

```sql
CREATE TABLE IF NOT EXISTS spent_nonces (
  nonce_key  TEXT PRIMARY KEY,           -- 'token:<32 hex>' or 'verdict:<32 hex>'
  expires_at TIMESTAMPTZ NOT NULL,       -- the token's or verdict's expiry; pruned 86400 s + skew after it
  spent_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spent_nonces_expires_at ON spent_nonces (expires_at);
```

Notes on the schema:
- The table has no `audit` prefix: it is correctness data, not audit data, and the 90-day audit purge does not apply to it.
- A nonce is 128 random bits under a MAC, so knowing one helps no forgery, and storing it in clear is safe.
- `IF NOT EXISTS` lets an operator apply 004 by hand before an upgrade (`node dist/db/migrate-cli.js` in a one-off Job) to
  avoid the window below.

**The gate.** The migrate hook Job renders whenever Postgres is configured (`postgres.enabled` or `postgres.external.host`),
whatever `auditRetention.enabled` says. The retention CronJob keeps both conditions.
- Without this, a release with Postgres and retention disabled would give the server `POSTGRES_*` but never create the
  table. Every write would then be refused.
- `audit-trail-postgres-redis.test.ts:259-264` changes to pin the new gate.

**Hook timing.** The hook stays `post-install,post-upgrade`.
- On the one upgrade that introduces 004, new pods start before the table exists. They refuse real writes with
  `SPENT_NONCE_STORE_UNAVAILABLE` until the hook finishes, usually seconds after the rollout.
- During that rollout's overlap, the old pod still spends in its own memory. It cannot replay through a new pod, because
  the new pods refuse every token and verdict the old pod issued (D10). The old pod also refuses the new pods' tokens and
  verdicts.
- The write-refusal window is one-time. It is stated in the changelog and in `docs/analysis/deployment-configuration.md`.
  Applying 004 by hand before the upgrade (`IF NOT EXISTS`) removes it. Unlike before D10, applying it early is enough,
  because no spend from before the upgrade needs to be carried over.
- `pre-upgrade` is out of scope (Non-Goals). It would also fail an upgrade that first enables CNPG, because the Cluster and
  its Secret do not exist before the new manifests apply.

**Rollback.**
- Deploying the previous version restores the in-memory store. The old code never reads `spent_nonces`, and the migration
  runner does not undo 004. Existing tables and data are untouched.
- The old version refuses every token and verdict this version issued, as `INVALID_TOKEN` and an invalid verdict, because
  their version and MAC domain differ (D10). Confirmations in flight at the rollback resolve again.
- **A rollback brings back the old version's own limits for its own credentials (pass-2 CR-001).**
  - Suppose an old-format token or verdict was spent on an old pod shortly before the upgrade, and the release is rolled
    back within that credential's lifetime. The restored old pods start with empty memory and accept it again.
  - The same happens when an old pod restarts during the upgrade's overlap.
  - This is the #350 defect itself, restored by running the code that has it. No change to this version can alter the old
    code's behaviour.
- **The rule, stated in the deployment guide:** a rollback to a version without the shared store always goes through the
  rotation procedure below, so no server pod serves a dispatch with the previous secret value afterwards.
  - Rotation makes every token and verdict signed under the previous value fail to verify, whatever its format. So nothing
    from before the rollback can be replayed. That includes old-format credentials that old pods issued during the
    upgrade's overlap.
  - There is no "wait instead" alternative (pass-3 CR-007). Old pods may issue credentials until the rollout ends, and a
    credential's lifetime is set by the verifier's current `DISPATCH_TOKEN_TTL_SECONDS` (`confirmation-tokens.ts:31-40,93-100`),
    up to 86400 s, not by the value at issue. A wait would have to start at the last old-pod issuance and last the maximum
    lifetime plus skew, which an operator cannot observe reliably.
- **There is no test for it.** It is behaviour of the previous version, which this repository's harness cannot deploy
  beside this one. This version's half, refusing every previous-format credential, is unit-tested (D9, D10).

**Losing spent rows (pass-2 CR-006).** The table is not to be dropped while this version's credentials may still verify.
The same goes for anything else that loses recorded spends: dropping or recreating `spent_nonces`, restoring the audit
database from a backup, or pointing the server at a new, empty database.
- Losing recorded spends while tokens and verdicts may still verify would let the lost ones be spent again. Versions do not
  help here: a re-upgrade signs with the same `v3`/`v2` domains.
- The deployment guide's rule for any such loss is the rotation procedure below, before any pod serves dispatches again.
  As for a rollback, there is no "wait instead" alternative.
- Rotating the secret ends every outstanding confirmation, and callers resolve again.
- The design no longer suggests dropping the table after a rollback. It costs nothing to keep.

**The rotation procedure (pass-4 CR-008, pass-5 CR-008).** `DISPATCH_TOKEN_SECRET` reaches the server as an environment
variable from a `secretKeyRef` (`charts/templates/deployment.yaml:171-175`). So:
- a running process keeps the value it started with when the Secret changes, and changing the Secret alone rotates nothing;
- the Secret may be chart-managed (`secrets.dispatchToken.token`, `charts/templates/secret.yaml:31-32`) or created outside
  the chart;
- a bare `helm rollback` restores the previous release's values: its replica count, and for a chart-managed Secret its
  signing value.

The deployment guide therefore gives one procedure, used for a rollback and for any loss of recorded spends. Throughout it,
the Deployment's desired replica count stays 0 until step 5, so nothing can start a server pod early.
1. **Stop every server pod.** Scale the nlp-ms server Deployment to 0. Wait until no server pod is left, including any pod
   of an overlapping rollout. Dispatches are unavailable from here to step 6.
2. **Deploy the target at zero replicas, with a new secret value.** Use `helm upgrade` (never a bare `helm rollback`) with
   `replicaCount=0` and:
   - for a rollback, the previous chart and image version;
   - after a loss of spends, the current one.

   For a chart-managed Secret, pass the new value as `secrets.dispatchToken.token` in the same command. For a Secret created
   outside the chart, change its `dispatch-token-secret` value before this step.
3. **Make any data change:** the table's restore or recreation, after a loss of spends.
4. **Check the Secret.** Its `dispatch-token-secret` value hashes to the new value's hash.
5. **Start the pods.** Run the same `helm upgrade` with the chart's replica count. The pods are created after step 4, so
   they read the new value.
6. **Verify each pod before resuming traffic.** For every server pod, the pod hashes its own process environment's
   `DISPATCH_TOKEN_SECRET` (`kubectl exec <pod> -- sh -c 'printf %s "$DISPATCH_TOKEN_SECRET" | sha256sum'`), and the
   check prints only `OK` or `MISMATCH` against the new value's hash, so the value never leaves the pod (audit A1-02,
   A2-01). The process reads its environment at start, so this shows what each instance verifies with, without
   needing a still-valid old credential.

   Dispatch traffic resumes only when every pod matches. The ingress serves nothing while the replica count is 0, so no
   separate traffic block is needed before step 5. If a pod does not match, scale back to 0 and repeat from step 2.

**A target whose chart cannot render zero replicas (code-review CR-001).** The chart's `replicaCount` value came with
#358. An older chart renders a fixed `replicas: 1` (`git show v1.0.0:charts/templates/deployment.yaml:13`), so its
`helm upgrade` starts a server pod at once, and step 2 cannot keep the count at 0. For such a target, the order changes
so that the Secret holds the new value before any pod of the target exists:
- First take dispatch traffic away from the release: its ingress or route, and in-cluster callers. The guide uses a deny-all
  ingress `NetworkPolicy` on the target's server pods where the CNI enforces policies. Keep it until step 6 passes, as a
  second line of defence (code-review CR-002).
- Change the Secret first, in both modes. For a chart-managed Secret, patch it with `kubectl`, then pass the same value
  as `secrets.dispatchToken.token` in the upgrade, so that Helm keeps it.
- Run step 4's check before the upgrade.
- Then run the upgrade, and skip step 5. The pod it creates reads the new value.
- Pin the Secret name and key in that upgrade. `v1.0.0`'s chart defaults `secrets.name` to `dot-ai-secrets`. Step 6 uses
  the target's own Deployment name and pod labels: `v1.0.0` is chart `dot-ai`, with pods labelled
  `app.kubernetes.io/name=dot-ai`. A step 6 that matches no pod is not a pass.

A post-renderer that forces zero replicas was rejected, because Helm 4 replaced executable post-renderers with plugins.
The ordering above works with any Helm version.

Today the only such release is `v1.0.0`, and it predates #237:
- Its token is a bare HMAC of the request body, with no nonce, no expiry and no spent store
  (`git show v1.0.0:src/tools/confirmation-tokens.ts:1-40`).
- It cannot verify any token or verdict that a later version issued, so it cannot accept a credential that any spent
  store recorded.
- A rollback to it gives up single use altogether. That is a property of that version, and the deployment guide says so.

The brief outage is the price of a guarantee that no pod verifies with the old value. Both uses are exceptional
operations. The deployment guide gives the commands for both Secret modes. The same rotation is also the documented
response to a leaked secret.

**Reversibility.** Migration 004 is additive, and the previous version never reads it. But it is a storage change that
reverting the PR does not undo, and its rows carry the single-use guarantee across rollback and re-upgrade. So AGENTS.md's
human design gate applies to it: the PR stops for a human decision (see the PR's "Human decision needed").

### D7. The single-replica guard stays, with a new reason

A shared store removes the reason #358 gave, but two replicas still break MCP clients:
- MCP Streamable-HTTP sessions live in a per-pod `Map` (`mcp.ts:141`). A follow-up request whose `Mcp-Session-Id` lands on
  the other pod gets 404 `SESSION_NOT_FOUND` (`:773-779`).
- The chart configures no session affinity (`ingress.yaml`, `service.yaml`, `httproute.yaml`).
- Request ids come from a per-process counter (`mcp.ts:137,477-479`) and feed a unique index on
  `resolutions.request_id` (`migrations/001_create_resolutions_table.sql:27`), so two pods can collide.

The guard therefore stays, for the sessions and the per-process ids. Its `fail` messages and the `replicaCount` comment
(`deployment.yaml:1-10`, `values.yaml:14-20`) name the MCP sessions as the reason, and the spent-nonce store too when no
Postgres is configured. They link #406, which lifts it when Postgres is configured (OpenSpec change
`lift-single-replica-guard`, D2 and D3): the chart then renders more than one replica and sets `MCP_STATELESS_FALLBACK=true`,
so any replica serves an MCP follow-up, and a request id ends in a UUID instead of a per-process counter. With no Postgres
the guard stays, and its reason is the per-process spent-nonce store.
- `tests/unit/helm/single-replica-guard.test.ts:59-61` changes with the wording.
- What the guard cannot stop (`kubectl scale`, an HPA outside the chart, rolling-update overlap) is no longer a nonce
  replay when Postgres is configured.
- A two-replica integration test is not added, because the guard is not lifted.

Keeping the guard means Engram `architecture/single-server-replica-chart-guard` keeps its decision. Its note will be updated
with the new reason.

### D8. Changes to #237's artifacts

The requirement "Confirmation tokens expire and are used once" is only in the unarchived change
`sign-dispatch-verdict-and-single-use-tokens`, so this change cannot `MODIFY` it. Instead:
- this change `ADD`s its requirements (`specs/dispatch-confirmation-gate/spec.md`);
- the old requirement's last sentences ("kept in process memory … once per replica, and once more after a restart") are
  replaced with a pointer to the new requirement;
- "in the same process" is dropped from its spend sentence;
- #237 design D5's "Limits, documented" and its Open Question about Redis get a pointer to this design.

### D9. Tests

**Unit, written first.**
- `tests/unit/db/spent-nonce-store.test.ts`: testcontainers `postgres:16-alpine`, migrations applied, as the other
  `tests/unit/db` files do.
  - Spend, then a replay is `token-used`.
  - A second token for a spent verdict is `verdict-used`, and its token row is absent.
  - When both are spent, `token-used` wins.
  - A token-only spend.
  - **N concurrent spends of one token nonce, each on its own connection: exactly one `spent`.** The same for one verdict
    nonce.
  - A new pool (a restart) sees the earlier spends.
  - The prune deletes only rows past the bound.
  - **Prune backlog:**
    - more expired rows than one run's cap: the run stops at the cap, logs the backlog warning, and the next run deletes
      the rest;
    - a run deletes no unexpired row;
    - two runs in one process never overlap.
  - A missing table rejects.
  - **An unreachable store (`127.0.0.1:1`) rejects within the deadline.**
  - **The deadline:** a spend blocked on a key another open transaction holds rejects with `reason: deadline` within
    `SPENT_NONCE_STORE_DEADLINE_MS` plus a margin. Its client is destroyed. After the blocking transaction commits, the key
    is recorded once.
  - **No continuation**, with a fake pool and client (unit, no container):
    - a checkout that resolves after the deadline gets its client released with an error and no statement issued;
    - a `COMMIT` that resolves after the deadline leaves the operation rejected, never `spent`, and destroys the client;
    - a connection that never answers rejects at the deadline.
  - **Prune limits:**
    - a batch blocked by a lock ends at its deadline, and the run ends with the backlog warning;
    - with the fake pool, a silent connection and a late checkout each end a batch at its deadline and clear the run flag,
      so the next run starts;
    - the timer starts a run with no spend.
- `tests/unit/tools/confirmation-tokens.test.ts`:
  - The in-memory store's retention bound (the raised-lifetime case).
  - Selection by `POSTGRES_HOST` (unset or empty means memory, with one warning), with env and the cached selection restored
    per case.
  - The test seam, including the case with `POSTGRES_HOST` set to an unreachable address (D3).
  - The direct spend and lookup tests, made async on an installed in-memory store.
  - **Cutover (D10):**
    - a token in the previous format (`v2.`, a valid MAC under the old domain) is `invalid`;
    - a verdict in the previous format (`v1.`) is `invalid`;
    - a current token or verdict whose version is changed back is `invalid`.
- `tests/unit/tools/dispatch-verdict.test.ts` (or the existing verdict tests): the verdict's new version and domain.
- Dispatch handler, in a new or extended file under `tests/unit/tools/`, with a store stub that rejects:
  - A confirmed write returns `SPENT_NONCE_STORE_UNAVAILABLE` and `status: error`. No `fetch` call is made, and the audit
    row carries the code and no database error text.
  - The bootstrap check failing issues no token.
  - A read and a dry run are unaffected.
  - **Log sanitising (CR-004):** a store error whose `message`, `detail` and `stack` contain a nonce and a token logs
    neither on any path (spend, check, prune, pool listener). Only the allowlisted fields appear.
  - **Cutover through the handler:** a previous-format token is refused with `INVALID_TOKEN` and nothing is sent. A
    previous-format verdict without a token gets no bootstrap token.
- `tests/unit/db/client` or `pool` tests: an `'error'` emitted on a pool from `createPostgresPool` does not throw, and
  logs only the allowlisted fields.
- Helm:
  - The migrate Job renders with `auditRetention.enabled=false` when Postgres is configured, and does not render with no
    Postgres.
  - The guard's new wording.
- `tests/unit/db/migrations-schema.test.ts`: versions `[1,2,3,4]`, and the `spent_nonces` columns and index.

**Integration.** `tests/integration/tools/dispatch-spent-nonce-restart.test.ts`:
- It gets a token without a live AI: a hand-built ready result signed with the shared helper
  (`tests/integration/tools/helpers/signed-dispatch-verdict.ts`), then its bootstrap token (#237 D6).
- It dispatches, then restarts the Deployment (`kubectl rollout restart`, `rollout status`, the outgoing pod's log,
  `waitForIngressReady`, as `kb-deduplication.test.ts:238-292` does).
- After the restart, it asserts `TOKEN_ALREADY_USED` for the same token and `VERDICT_ALREADY_USED` for the token-less
  result, never just "not dispatched".
- It runs in its own batch, with 1 worker (`BATCH_SPENT_NONCE`), and its own CI matrix job with CNPG on, so the restart
  cuts no other file's requests.
- CI wiring:
  - `max-parallel` 15 → 16 (the guards in `tests/unit/ci/ai-integration-shards.test.ts:329-331` and
    `ai-stub-runner-wiring.test.ts:563-565` require it);
  - the job added to both `SKIP_CNPG` expressions (`ci.yml:494,629`);
  - `BATCH_ORDER` and the `--parallel` guard's `sequential_batches` (`run-integration-tests.sh:146,2159`).

Existing coverage that now exercises the new store:
- `intent-edge-cases` already runs `dispatch-verdict-tokens` with CNPG, so it covers the Postgres store.
- `base-group-2` runs the dispatch tests with `SKIP_CNPG=true`, so it covers the memory fallback.

The cutover from the previous version (D10) is tested at the unit layer only. The integration harness deploys one image and
cannot run the previous version beside it. The unit tests build previous-format tokens and verdicts with the previous MAC
domains, which is exactly what a previous-version pod issues.

### D10. Cutover: the token and verdict versions move on (cross-agent review CR-001)

A shared table only knows the spends made after it is in use. Every spend a previous-version pod made is in that pod's
memory, and is lost when the pod is replaced. A token that pod dispatched just before the upgrade would still verify on a
new pod, which would find no record of it and send the write again. That is true even with 004 applied before the upgrade
and no overlap. The same holds for a verdict: a new pod would sign a bootstrap token for it.

So this version changes only the version and MAC domain of both formats:
- **Token:** `v2.` → `v3.`, with MAC domain `nlp-ms.confirmation-token.v2` → `nlp-ms.confirmation-token.v3`
  (`src/tools/confirmation-tokens.ts:51-52`).
- **Verdict:** `v1.` → `v2.`, with MAC domain `nlp-ms.dispatch-verdict.v1` → `nlp-ms.dispatch-verdict.v2`
  (`src/tools/dispatch-verdict.ts:55-56`).

Fields, encoding, lifetime and checks are unchanged. A previous-version token is then `invalid` (`INVALID_TOKEN`). A
previous-version verdict is `invalid`, so its result is not ready and gets no bootstrap token (#237 D2, D6). So no spend
from a per-process store has to be carried over:
- this version accepts only tokens and verdicts that only this version issues, and spends them in the shared store;
- a previous-version pod in the rollout overlap refuses this version's tokens and verdicts in the same way.

A previous-format token carries a different version prefix, and its MAC is over a different domain, so it cannot verify
under the new one. The same holds the other way at a rollback.

**What it costs.**
- A confirmation in flight at the deploy (issued in the last token lifetime) is refused once, and the caller resolves again.
  #237 accepted the same cost for its format change.
- #237's format is not in any release: the last release, `v1.0.0`, predates PR #338. Its `breaking` changelog fragment
  (`changelog.d/237-sign-dispatch-verdict-and-single-use-tokens.breaking.md:22`) already tells released users that every
  token issued before the upgrade is refused. Between released versions this change adds no new break, and that fragment's
  format line is updated to `v3`.
- Only a deployment tracking unreleased `main` sees a second one-time refusal.

*Alternatives.*
- **Accept the replay window and document it:** at most one extra write per token dispatched in the last lifetime before
  the upgrade. This leaves the one window #350 asks to close.
- **Refuse tokens issued before a store epoch recorded in the database:** previous-version pods keep issuing tokens during
  the overlap, after the epoch, and spend them only in memory. So it does not close the overlap.
- **Recreate the Deployment and wait one lifetime before serving:** an operational step the chart cannot enforce.

## Risks / Trade-offs

- [With Postgres configured, real writes now depend on Postgres being reachable] → This is the fail-closed choice the
  issue asks for. Reads are unaffected. The refusal is a controlled error with its own code, the end-to-end deadline
  bounds the wait at about 3 s (D5), and the deployment guide states the dependency.
- [Confirmations in flight at the deploy are refused once (D10)] → The caller resolves again, as #237's own format change
  already requires of released users. The changelog says so.
- [The upgrade that introduces 004 refuses writes until the post-upgrade hook finishes] → One-time and documented. 004 can
  be applied by hand first, because it uses `IF NOT EXISTS`. The rollout overlap is not a replay window (D10).
- [Pruning that falls behind the write rate leaves a growing backlog] → The design claims no throughput, only bounded work
  per run. Every capped or failed run logs a backlog warning, and the 10-minute timer keeps cleaning without traffic. The
  deployment guide gives the prunable-row count query and a manual cleanup (D4).
- [A rollback to a version without the shared store, or any loss of recorded spends, re-opens a replay window for
  credentials that are still valid] → The deployment guide's rotation procedure, always: stop every
  pod, rotate the Secret, make the change, then start the pods (D6). The old version's behaviour cannot be changed from this one.
- [Every dispatch response awaits the fail-open audit write, which has no statement timeout] → Pre-existing, and not
  widened here. It is filed as #414, and the store's deadline is stated as bounding the store operation only (D5).
- [`POSTGRES_*` set through `extraEnv` with no chart Postgres renders no migrate Job, so the table is never created] →
  Writes are refused with `SPENT_NONCE_STORE_UNAVAILABLE`, which names the store. The deployment guide says such a setup
  must run the migrations itself, as it already must for audit rows.
- [A commit whose outcome is unknown may spend the nonces of a refused call] → Nothing was sent, and the caller resolves
  again. This matches #237 D5's downstream-failure rule.
- [A database role without `CREATE` cannot run 004] → The migrate Job already needs that right for 001-003. An external
  database's operator grants it once.
- [Pruning from the pod's clock] → The 86400 s margin dominates any plausible skew between pod and database.
- [The in-memory fallback still allows a replay per process and per restart] → It applies only without Postgres. The startup
  warning and the deployment guide say so, and the chart's guard keeps such a release at one replica.

## Migration Plan

1. Deploy as usual. The `post-upgrade` hook applies 004, and the server selects the Postgres store when `POSTGRES_HOST` is
   set.
2. Optionally, run `node dist/db/migrate-cli.js` against the database before the upgrade, which avoids the one-time
   write-refusal window.
3. Rollback: use the rotation procedure (D6) with "deploy the previous version" as its change step. Keep the table:
   the previous version ignores it, and a later re-upgrade needs its rows. Tokens and
   verdicts issued by this version are refused there (D10).
4. If recorded spends are ever lost (the table dropped or recreated, a database restore, a new database), use the rotation
   procedure (D6) before serving dispatches again.

Callers holding a confirmation token or a resolve result from before the deploy (or the rollback) get `INVALID_TOKEN` or a
not-ready result, and resolve again (D10).
