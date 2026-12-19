## A spent dispatch token stays spent across restarts and replicas (issue #350)

A confirmation token and a dispatch verdict were spent in the memory of the nlp-ms process. A restart forgot them, so a token
spent before it could send its write once more within its lifetime (15 minutes by default), and each replica kept its own.
OpenSpec change `share-dispatch-spent-nonce-store`.

**Spends go to the audit Postgres.** When `POSTGRES_HOST` is set and not empty (the chart sets it when `postgres.enabled` is
true, the default, or `postgres.external.host` is set), the server records each spent token and verdict in a new table,
`spent_nonces` (migration `004`). One transaction records the token, then the verdict, so a replay is refused with
`TOKEN_ALREADY_USED` or `VERDICT_ALREADY_USED` after a restart, a rollout or on another replica. The server prunes rows a day
and a minute after they expire, measured on the database's clock, in bounded batches, and logs `Spent-nonce prune stopped before it finished: expired rows may
remain` when a run stops early. Without Postgres the store stays in process memory, with the old limits, and the server logs
one warning saying so.

**Dispatch now depends on Postgres, and fails closed.** When the store cannot answer within 3 seconds (Postgres down, the table
missing, a partial `POSTGRES_*` configuration with `POSTGRES_HOST` set), a dispatch that would send a write or issue a confirmation token answers
`status: "error"` with `error.code: "SPENT_NONCE_STORE_UNAVAILABLE"`. Nothing is sent and no token is issued. Reads, dry runs
and previews are unaffected. Its log line carries the operation, a reason and the SQLSTATE, never a token, nonce or query
value. The store has its own pool of 4 connections; a flood of bootstrap checks can no longer take all of them and refuse
writes this way, because those checks are limited (issue #422). The pg pools also log a dropped idle connection instead of
crashing the process.

**Upgrade notes.**
- **Confirmations in flight resolve again.** Tokens are now `v3.` and verdicts `v2.`, each under a new MAC domain, so a token
  or verdict issued before the upgrade is refused (`INVALID_TOKEN`, `DISPATCH_NOT_READY`). Spends from the old in-memory store
  are not carried over, and they do not need to be.
- **A one-time write-refusal window.** The migrate hook Job runs after the upgrade, so the new pods refuse real writes with
  `SPENT_NONCE_STORE_UNAVAILABLE` until it has created the table, usually for seconds. Running this version's migration
  runner (`dist/db/migrate-cli.js`) against the database before the upgrade avoids it.
- **The migrate hook Job now renders whenever Postgres is configured**, also with `auditRetention.enabled: false`. A release
  that sets `POSTGRES_*` only through `extraEnv` gets no hook Job and must run the migration runner itself.
- **Rollback, and any loss of spends, need a secret rotation.** Rolling back to a version without the shared store, dropping or
  recreating `spent_nonces`, restoring the database from a backup, pointing the server at an empty one, or switching the store
  between Postgres and memory on a running release (losing `POSTGRES_HOST` falls back to memory, issue #421) would let tokens
  be spent again. Each needs the `DISPATCH_TOKEN_SECRET` rotation procedure in `docs/analysis/deployment-configuration.md`
  (zero replicas, `helm upgrade` rather than a bare `helm rollback`, the new value kept off command lines and out of plain
  values files, an in-pod check that prints `OK` or `MISMATCH`), before any pod serves dispatches.
  A target whose chart cannot render zero replicas, such as `v1.0.0`, gets the new value in its Secret, checked, before it
  is deployed. Keep the table after a rollback: the previous version never reads it.
- **A rollback to `v1.0.0` gives up single use altogether.** Its token is a bare HMAC of the request body, with no nonce,
  no expiry and no spent store, so any token it issues can be posted again until the secret is rotated. It cannot verify a
  token or verdict that this version issued.

The chart still runs one server replica, now because MCP sessions are held per pod (issue #406 will lift it).
