## Why

A fresh `helm install` fails with `job nlp-ms-audit-retention-migrate failed: BackoffLimitExceeded` when the audit-trail Postgres needs longer to become ready than the migrate hook Job is willing to wait (GitHub #662, severity medium). On a cold node that has to pull the 277 MB Postgres image, the database was ready 2m45s after its `Cluster` was created, and the hook gave up 1m10s after it started, 7 seconds before that.

On `main` at f5ca32e9:

- `charts/templates/audit-retention-cronjob.yaml:93-98` renders the migrate Job as a `post-install,post-upgrade` hook with `backoffLimit: 3`. Kubernetes retries a failed pod after 10 s, 20 s and 40 s, so the Job is over about 70 s after it starts. It renders whenever Postgres is configured, even with `auditRetention.enabled=false`, because it creates `spent_nonces` (migration 004).
- `src/db/migrate-cli.ts:26-41` calls `runMigrations` once and exits 1 on the first error. The first thing `runMigrations` does is a query (`src/db/migrate.ts:52`), so a database that is not accepting connections yet fails there with `ECONNREFUSED`. The `-rw` Service of the CNPG cluster has no endpoint until the primary pod is Ready, so the connection is refused rather than timing out.
- Helm does not hold the hook back until Postgres is up, with or without `--wait`. Without `--wait` (`scripts/deploy-dev-complete.sh:649`) it starts a post-install hook as soon as the chart's resources exist. With `--wait` (`scripts/nlp-ms.nu:393-416`, `--wait --timeout 8m`) it first waits for the Pods, PVCs, Deployments and Services to be ready and "will not run the `post-install` hook until they are ready" (<https://helm.sh/docs/topics/charts_hooks/>), but a CNPG `Cluster` custom resource is not among them. That wait fits the failure of #662: the hook started 88 seconds after the `Cluster` was created, once the Deployments and the Qdrant StatefulSet were ready and the Postgres pod was still pulling its image. A chart user cannot count on Helm to hold the hook back.

A node that already has the image does not hit this. A fresh kind cluster, a new node pool or a slow registry link does.

## What Changes

- The migrate CLI probes the database with `SELECT 1` before it calls `runMigrations`, and while the probe fails with an error that means "not accepting connections yet" it waits and tries again, for at most `MIGRATE_DATABASE_WAIT_SECONDS` (default 240).
- Only those errors are retried: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, Postgres `57P03` (`the database system is starting up`) and `53300` (too many connections), and the pool's own connect timeout. The list is the one `src/db/db-error-fields.ts` already keeps for the pool's error log, plus `ECONNRESET`. An authentication error, a missing database or a SQL error fails at once, as today. The migrations themselves are never retried.
- Each wait is logged (attempt, seconds waited, error code), so `kubectl logs` shows why the pod is still running. When the budget runs out the CLI exits 1 with a message that names the budget and the last error.
- `MIGRATE_DATABASE_WAIT_SECONDS=0` turns the wait off: no probe, the CLI behaves exactly as it does today.
- The 240 s default stays under Helm's default `--timeout` of 5 minutes, which bounds a hook Job.
- The chart gets one value, `auditRetention.migrate.databaseWaitSeconds` (default `240`, a whole number from 0 to 3600), which it sets as `MIGRATE_DATABASE_WAIT_SECONDS` on the migrate Job's pod only. An install with a longer `--timeout` can raise it.
- Not breaking: no MCP tool schema, no REST shape, no migration SQL and no existing chart value changes. Changelog fragment type `bugfix`.

## Capabilities

### New Capabilities
- `audit-migration-database-wait`: how the audit migrate CLI behaves while the database is not accepting connections yet: which errors it waits through, for how long, what it logs, and how it fails.

### Modified Capabilities

(none)

## Impact

- `src/db/migrate-cli.ts`, and a new `src/db/wait-for-database.ts` holding the probe and the retry loop, so the wait is unit-testable without a child process. `src/db/db-error-fields.ts` gains the operation name `migrate` (a one-word addition to its allowlist) so a wait line is logged through the same sanitiser as the pool's errors.
- `charts/values.yaml` (`auditRetention.migrate.databaseWaitSeconds`) and `charts/templates/audit-retention-cronjob.yaml` (one `env` entry on the migrate Job, validated with `nlp-ms.wholeNumber`).
- Tests: `tests/unit/db/migrate-cli.test.ts` (the existing unreachable-database case sets `MIGRATE_DATABASE_WAIT_SECONDS=0`, because with the default it would wait 240 s; new cases cover the wait), a new `tests/unit/db/wait-for-database.test.ts`, and a Helm render test under `tests/unit/helm/`. No integration test: none exists for the migrate CLI, and one needs a Postgres that starts late. The live check is a cold kind cluster.
- Docs: `docs/ai-engine/setup/deployment.md` (the migrate Job section and the values table); `changelog.d/662-migrate-cli-wait-for-database.bugfix.md`.
- Runtime: the hook pod can now run for up to the wait budget instead of failing in seconds. A database that never comes up still fails the install, with the cause in the pod's log.
- Not covered: the audit-retention CronJob also calls `runMigrations` (`src/jobs/audit-retention-worker.ts:56`) and does not wait. It runs daily with `backoffLimit: 1`, long after the database exists, so it is out of scope here. The CNPG `Cluster` and `scripts/deploy-dev-complete.sh` are not changed either.
