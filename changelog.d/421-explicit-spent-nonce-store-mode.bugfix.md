## A partial Postgres configuration no longer falls back to the per-process spent-token store (issue #421)

The server chose where it records spent dispatch tokens and verdicts from `POSTGRES_HOST` alone. If `POSTGRES_HOST` was empty
or missing while `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` or `POSTGRES_PORT` were set (an `extraEnv` or templating
mistake), the server kept spent tokens in its own memory, logged one warning, and sent the write. A spent token could then be
spent again after a restart, and once more on each other replica. OpenSpec change `make-spent-nonce-store-mode-explicit`.

**The store mode is now explicit.** `SPENT_NONCE_STORE` is `postgres` or `memory`:
- The chart sets `SPENT_NONCE_STORE=postgres` whenever it configures Postgres (`postgres.enabled`, the default, or
  `postgres.external.host`). A `POSTGRES_*` setting that then goes missing or empty makes real dispatch writes answer
  `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, and nothing is sent. The server logs one error naming the missing
  settings (never their values). Reads, dry runs and previews are unaffected.
- With no `SPENT_NONCE_STORE` (the chart sets none without Postgres, and a server run outside the chart has none), the mode is
  derived: Postgres when any `POSTGRES_*` variable is set, per-process memory when none is. A value that is empty or only whitespace counts as not set. A partial configuration therefore
  fails closed, whichever variable is missing.
- `SPENT_NONCE_STORE=memory` keeps the per-process store on purpose, beside any `POSTGRES_*` configuration. Any other value
  refuses writes the same way and logs the allowed values.
- Above one replica the chart refuses an `extraEnv` entry named `SPENT_NONCE_STORE`, like `MCP_STATELESS_FALLBACK`.

**Upgrade notes.**
- A release with a complete Postgres configuration, or none, behaves as before. `helm template` of the default values differs
  by one environment variable on the server container, `SPENT_NONCE_STORE: "postgres"`. A release with no chart Postgres renders
  no new variable.
- A server that was sending writes on a partial `POSTGRES_*` configuration (no `POSTGRES_HOST`, others set) now refuses them
  until the configuration is complete. Set `SPENT_NONCE_STORE=memory` if the per-process store is what you want, for example for
  local runs with only `POSTGRES_PASSWORD` exported.
- Turning Postgres off, or setting `SPENT_NONCE_STORE=memory`, on a running release still forgets recorded spends: it remains an
  event for the `DISPATCH_TOKEN_SECRET` rotation procedure in `docs/analysis/deployment-configuration.md`.
- Signed token and verdict formats and the `spent_nonces` table are unchanged.
