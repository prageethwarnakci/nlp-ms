## 1. Design

- [x] 1.1 Get a terra design review (`type: design`) of proposal, design and the spec delta to zero open findings, and
  record the review file name in the PR.
- [x] 1.2 Human design gate (AGENTS.md): it applies, for two reasons. Migration 004 is a storage change that reverting
  does not undo (D6). D10 changes the token and verdict versions of an active design. Take the PR to green CI and a
  terminal review, then stop with "## Human decision needed". Verify that the PR body carries it.

## 2. Integration test first (red), tester

- [x] 2.1 Write `tests/integration/tools/dispatch-spent-nonce-restart.test.ts` (D9). Verify RED with
  `npm run test:integration dispatch-spent-nonce-restart`: after the restart, the replayed token is dispatched instead of
  refused with `TOKEN_ALREADY_USED`.
- [x] 2.2 Wire it: `BATCH_SPENT_NONCE`, `BATCH_ORDER` and `sequential_batches` in `run-integration-tests.sh`; the CI matrix
  entry `dispatch-spent-nonce-restart` (`--batch spent-nonce`); `max-parallel` 16; and both `SKIP_CNPG` expressions. Verify
  with `scripts/audit-integration-test-coverage.sh`, and with the `tests/unit/ci` guards run by coder (task 3.6).

## 3. Unit tests first (red), coder

- [x] 3.1 `tests/unit/db/spent-nonce-store.test.ts` (testcontainers): spend and replay, verdict refusal leaves no token row,
  precedence, token-only, N concurrent spends of one nonce gives exactly one `spent` (token and verdict), a new pool sees
  earlier spends, prune bound, prune backlog (cap, warning, next run finishes, no overlap), missing table rejects,
  `127.0.0.1:1` rejects within the deadline, a spend blocked on a held key rejects at the deadline and is recorded once
  after the blocker commits, a prune batch blocked by a lock ends at its deadline and warns, a silent or late prune batch
  clears the run flag, the timer prunes without a spend; with
  a fake pool: a late checkout is released unused, a `COMMIT` confirmed after the deadline stays refused and destroys the
  client, a silent connection rejects at the deadline. Verify RED before the store exists.
- [x] 3.2 `tests/unit/tools/confirmation-tokens.test.ts`: in-memory retention bound with a raised lifetime, selection by
  `POSTGRES_HOST` (unset or empty means memory, one warning, env and cached selection restored), test seam (including
  `POSTGRES_HOST` set to an unreachable address), the direct spend tests made async on an installed store, and the cutover
  (a previous-format `v2.` token and `v1.` verdict are invalid). Verify RED.
- [x] 3.3 Dispatch handler tests with a rejecting store: `SPENT_NONCE_STORE_UNAVAILABLE`, `status: error`, no `fetch`,
  audit row code without database text; failing bootstrap check issues no token; read and dry run unaffected; a store
  error quoting a nonce and a token logs neither on any path; a previous-format token gets `INVALID_TOKEN` and a
  previous-format verdict no bootstrap token. Verify RED.
- [x] 3.4 Pool error listener test: an `'error'` emitted on a `createPostgresPool` pool does not throw. Verify RED.
- [x] 3.5 Helm tests: migrate Job renders with `auditRetention.enabled=false` when Postgres is configured and not without
  Postgres (`audit-trail-postgres-redis.test.ts`); guard wording (`single-replica-guard.test.ts`). Verify RED.
- [x] 3.6 `tests/unit/db/migrations-schema.test.ts`: versions `[1,2,3,4]` and the `spent_nonces` table. Verify RED. Run
  the `tests/unit/ci` guards touched by task 2.2 and verify they pass.

## 4. Implementation (green), coder

- [x] 4.1 `migrations/004_create_spent_nonces.sql` (D6). Verify with task 3.6.
- [x] 4.2 The Postgres store and its dedicated pool under `src/db/` (D2, D3, D4 pruning loop, D5 deadline, timeouts and
  sanitised logging). Verify with task 3.1.
- [x] 4.3 `src/tools/confirmation-tokens.ts`: `SpentNonceStore`, async spend and check, lazy selection, the in-memory store
  with the D4 bound, the startup warning, `setSpentNonceStoreForTests` and `createInMemorySpentNonceStore` (replacing the
  reset and count helpers); every test that reaches the store installs a fresh in-memory store. Token version `v3` and its
  MAC domain (D10). Verify with task 3.2 and the existing dispatch unit files that use the harness.
- [x] 4.3a `src/tools/dispatch-verdict.ts`: verdict version `v2` and its MAC domain (D10). Coordinate with main: merge
  `origin/main` first, as other units touch this file. Verify with the verdict unit tests and task 3.2.
- [x] 4.4 `src/tools/dispatch-intent.ts`: await the store at the bootstrap check and the spend, and refuse with
  `SPENT_NONCE_STORE_UNAVAILABLE` on any store error (D5); update the "synchronous" comments. Verify with task 3.3.
- [x] 4.5 `src/db/client.ts`: the pool `'error'` listener. Verify with task 3.4.
- [x] 4.6 Chart: migrate Job gate (`audit-retention-cronjob.yaml`), guard wording (`deployment.yaml`, `values.yaml`),
  comments in `migrate-cli.ts` and the cronjob template. Verify with task 3.5.

## 5. Docs and changelog, coder

- [x] 5.1 `docs/analysis/deployment-configuration.md` (the #350 section, the token paragraph at `:196-201`, the upgrade
  window, `extraEnv`-only Postgres, the rotation procedure for a rollback or lost spends (D6: zero replicas throughout,
  `helm upgrade` with the new value never a bare `helm rollback`, both Secret modes, per-pod env hash check,
  no waiting alternative), keeping the table,
  the prune backlog warning, the prunable-row query and manual cleanup), `docs/nlp-natural-language-guide.md:681`,
  `docs/nlp-dev-cluster-commands.md:711`, `docs/analysis/intent-resolution-pipeline.md:556-559`, `prds/40-audit-trail.md`
  data model. Verify by grepping for "process memory", "per replica" and "spentNonces" in docs.
- [x] 5.2 #237's artifacts (D8): the spec sentence about process memory, design D5 "Limits" and the Redis open question
  point to this change. Verify `openspec validate share-dispatch-spent-nonce-store` passes.
- [x] 5.3 `changelog.d/350-shared-spent-nonce-store.bugfix.md` with the upgrade note (one-time window, fail-closed dependency
  on Postgres, in-flight confirmations resolve again, rollback). Amend the unreleased fragments: the token format line of
  `237-sign-dispatch-verdict-and-single-use-tokens.breaking.md` (`v3`) and its process-memory sentence, and
  `350-chart-refuses-more-than-one-replica.feature.md`'s reason. Verify the file name format.

## 6. Verification

- [x] 6.1 tester re-runs `npm run test:integration dispatch-spent-nonce-restart` and gets GREEN.
- [x] 6.2 Terra code review and the security audit reach zero open findings.
- [x] 6.3 PR CI is green, including the new `dispatch-spent-nonce-restart` job, and the Cross-Agent Review is terminal.
