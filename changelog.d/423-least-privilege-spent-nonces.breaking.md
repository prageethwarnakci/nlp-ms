## The audit database has least-privilege roles (issue #423)

The server, the retention CronJob and the migrate Job no longer share one database credential that can delete spent nonces. With
the bundled Postgres the chart adds two CloudNativePG `DatabaseRole`s with generated passwords: the server's role can only insert
and read, and removes expired spent nonces through `public.prune_spent_nonces` (migration 005), which keeps the retention bound
itself; the retention CronJob's role can only delete old audit rows. The migrate hook Job grants both, checks them on every
install and upgrade, and fails when a role holds more than that. New chart value: `postgres.credentials.mode` (`separate`, the
default; `provision`; `single`).

**Breaking changes:**

- **External Postgres** (`postgres.enabled=false`): the chart refuses to render until you make the roles and their Secrets and set
  `postgres.credentials.server.*` and `.retention.*`, or set `postgres.credentials.mode=single` to keep one credential.
- **A one-time window.** A single `helm upgrade` of a running release refuses real writes, and drops their audit rows, from the
  new pods' start until the migrate Job has granted the roles; if that Job fails, until you act. To avoid it, upgrade with
  `postgres.credentials.mode=provision`, wait for the migrate Job, then upgrade with `separate`.
- **The retention CronJob applies no migration.** A release installed with `--no-hooks` must run the migrate command itself.
- **CloudNativePG 1.31 or newer** is needed for the bundled Postgres (`DatabaseRole`).

See "Audit database roles" in `docs/analysis/deployment-configuration.md`.
