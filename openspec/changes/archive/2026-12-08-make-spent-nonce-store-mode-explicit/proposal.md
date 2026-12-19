## Why

#350 (OpenSpec change `share-dispatch-spent-nonce-store`) chose the spent-nonce store of dispatch tokens and verdicts from
`POSTGRES_HOST` alone (`src/tools/confirmation-tokens.ts`, `selectSpentNonceStore`). The security audit of that change
found two gaps (finding A1-03), filed as #421:
- **A partial configuration falls back to memory.** An `extraEnv` or templating error can leave `POSTGRES_HOST` empty while
  `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER` and `POSTGRES_PASSWORD` are set. The server then keeps spent tokens in the
  per-process memory store, with one warning, and a real write is sent. A partial configuration with `POSTGRES_HOST` set
  already fails closed (`getPostgresConfigFromEnv` throws on every operation); the same mistake on a different variable
  does not.
- **A backend switch is silent.** Turning Postgres off on a running release makes every token and verdict spent in
  `spent_nonces` spendable again, once per process and again after each restart.

## What Changes

- **A new setting, `SPENT_NONCE_STORE`, names the store: exactly `postgres` or `memory`.**
  - `postgres`: the Postgres store. If any `POSTGRES_*` setting is missing or empty, every real write is refused with
    `SPENT_NONCE_STORE_UNAVAILABLE`. It never falls back to memory.
  - `memory`: the per-process store, with the existing warning, which now names the variable. An explicit choice, accepted
    beside a Postgres configuration.
  - Any other value is a configuration error: every real write is refused, and one error line says what the values are.
- **Unset, empty or blank, the mode is derived, and the derivation is the issue's alternative:** `postgres` when any
  `POSTGRES_*` variable is set (not empty and not whitespace-only), `memory` when none is. So a release that sets no `SPENT_NONCE_STORE` still
  works as before when its configuration is complete or absent, and a partial one now fails closed.
- **The chart sets `SPENT_NONCE_STORE=postgres` when it configures Postgres** (`postgres.enabled`, or
  `postgres.external.host`: the existing `nlp-ms.postgresConfigured` condition). With no chart Postgres it sets nothing, so a
  release that gives `POSTGRES_*` through `extraEnv` alone keeps the Postgres store. Above one replica, `extraEnv` may not
  define `SPENT_NONCE_STORE` (the chart owns it there), like `MCP_STATELESS_FALLBACK`.
- **A missing `POSTGRES_*` setting is logged once at selection,** by name only, never by value.
- **The deployment guide states the mode** and how it is chosen.

The issue's primary proposal and its alternative are both used: the primary for the chart (explicit), the alternative as
the derivation when the variable is absent. The reasoning is in `design.md` D1.

Not a response-shape change: the error code `SPENT_NONCE_STORE_UNAVAILABLE` and its message are those of #350. Signed
token and verdict formats, the MAC domains and the `spent_nonces` schema are untouched.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `dispatch-confirmation-gate`: the store is chosen by an explicit mode; a partial or unknown configuration refuses writes.
  It narrows two requirements of the unarchived change `share-dispatch-spent-nonce-store` ("Spent nonces are shared by
  every replica and survive a restart" and "A server without a shared store keeps single use per process and says so"),
  which say `POSTGRES_HOST` decides. This change therefore adds requirements, and amends that change's sentences so that
  they point here, as that change did for #237.

## Impact

- **Code:** `src/tools/confirmation-tokens.ts` (selection, `resolveSpentNonceStoreChoice`), `src/db/client.ts` (exports the
  list of `POSTGRES_*` names). `dispatch-intent.ts` is unchanged: it already refuses on any store rejection.
- **Chart:** `charts/templates/deployment.yaml` renders `SPENT_NONCE_STORE=postgres` when Postgres is configured, and refuses
  an `extraEnv` `SPENT_NONCE_STORE` above one replica. No new value in `values.yaml`.
- **Default render:** one added environment variable, `SPENT_NONCE_STORE: "postgres"`, on the server container. Compared
  with `main`, `helm template` of the default values differs by that entry and its comment only. With no Postgres
  (`postgres.enabled=false`, no external host) the render is unchanged.
- **Behaviour change for a deployment that bypasses the chart,** or sets `POSTGRES_*` itself, with a partial set and no
  `SPENT_NONCE_STORE`: real writes were sent with a per-process store, and are now refused until the configuration is
  complete or `SPENT_NONCE_STORE=memory` is set. Reads, dry runs and previews are unaffected.
- **Tests:** unit tests for the selection and the dispatch refusal, Helm unit tests. No integration test is required to
  prove the rule; the tester is asked to extend two (see `tasks.md`).
- **Docs:** `docs/analysis/deployment-configuration.md`, `docs/troubleshooting.md`, `docs/analysis/intent-resolution-pipeline.md`.
- **No new dependency, no migration.**
