## ADDED Requirements

### Requirement: The spent-nonce store mode is explicit, and an incomplete configuration fails closed
The server SHALL choose where spent nonces are recorded from the setting `SPENT_NONCE_STORE`, whose value, with surrounding
whitespace ignored, is exactly `postgres` or `memory`:
- `postgres` SHALL select the audit Postgres store, shared by every replica;
- `memory` SHALL select the server process's own memory, whatever `POSTGRES_*` holds;
- any other non-empty value SHALL select no usable store: every real write SHALL be refused, as in the requirement
  "A store failure refuses the write and sends nothing", and the server SHALL log one error that states the allowed values.

When `SPENT_NONCE_STORE` is unset, empty or blank, the mode SHALL be derived from the Postgres settings `POSTGRES_HOST`,
`POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER` and `POSTGRES_PASSWORD`: `postgres` when any of them is set, and `memory` when
none is. A setting that is empty or whitespace-only counts as not set.

Whenever the mode is `postgres` and any of the five settings is missing, empty or whitespace-only, the store SHALL refuse every spend and
every check, so every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE` and nothing is sent, and no token SHALL be
spent in memory. The server SHALL log one error naming the missing settings, and no value of any setting. Reads, dry runs
and previews that issue no token SHALL be unaffected.

The chart SHALL set `SPENT_NONCE_STORE` to `postgres` on the server container when it configures Postgres
(`postgres.enabled`, or `postgres.external.host`), and SHALL set nothing otherwise. Above one replica, the chart SHALL refuse
to render when `extraEnv` defines `SPENT_NONCE_STORE`. The deployment documentation SHALL state the modes and how the mode
is chosen.

#### Scenario: Only the password is set
- **WHEN** `SPENT_NONCE_STORE` is unset and `POSTGRES_PASSWORD` is the only `POSTGRES_*` setting, and a confirmed write is
  posted with a valid token
- **THEN** the call returns `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, nothing is sent, and the token is not
  recorded as spent in memory

#### Scenario: A setting is whitespace-only
- **WHEN** `POSTGRES_HOST` holds only spaces and the other four settings are set, with `SPENT_NONCE_STORE` unset or `postgres`
- **THEN** it counts as missing: every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE` from a configuration error
  (not a connection attempt), and the error line names `POSTGRES_HOST` and no value

#### Scenario: Every setting is whitespace-only
- **WHEN** `SPENT_NONCE_STORE` is unset and every `POSTGRES_*` setting holds only whitespace
- **THEN** the mode is derived as `memory`, as when they are empty

#### Scenario: Only the database name is set
- **WHEN** `SPENT_NONCE_STORE` is unset and `POSTGRES_DB` is the only `POSTGRES_*` setting
- **THEN** the store refuses every spend and check, and the missing settings are logged by name

#### Scenario: The host is empty and the rest are set
- **WHEN** `POSTGRES_HOST` is empty and the other four settings are set, with `SPENT_NONCE_STORE` unset or `postgres`
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, and no per-process store is used

#### Scenario: The host is set and the rest are missing
- **WHEN** only `POSTGRES_HOST` is set
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`

#### Scenario: Postgres mode with no settings
- **WHEN** `SPENT_NONCE_STORE` is `postgres` and no `POSTGRES_*` setting is set
- **THEN** every real write is refused, and no per-process store is used

#### Scenario: Nothing is set
- **WHEN** `SPENT_NONCE_STORE` and every `POSTGRES_*` setting are unset or empty
- **THEN** the store is the server process's memory, with one warning, as for any server without Postgres

#### Scenario: Memory is chosen explicitly
- **WHEN** `SPENT_NONCE_STORE` is `memory`, with no, a partial or a complete `POSTGRES_*` configuration
- **THEN** spent nonces are kept in memory, one warning names `SPENT_NONCE_STORE`, no database connection is made, and a
  replayed token gets `TOKEN_ALREADY_USED`

#### Scenario: Postgres mode, complete settings
- **WHEN** `SPENT_NONCE_STORE` is `postgres` and all five settings are set
- **THEN** the Postgres store is selected, and nothing connects until the store is used

#### Scenario: An unknown mode
- **WHEN** `SPENT_NONCE_STORE` is `redis`, `Postgres` or `MEMORY`
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, one error states the allowed values and does not
  repeat the value given, and no per-process store is used

#### Scenario: The chart configures Postgres
- **WHEN** the chart renders with the default values, or with `postgres.external.host`
- **THEN** the server container has `SPENT_NONCE_STORE` set to `postgres` once, beside `POSTGRES_HOST`

#### Scenario: The chart configures no Postgres
- **WHEN** the chart renders with `postgres.enabled=false` and no `postgres.external.host`
- **THEN** it sets no `SPENT_NONCE_STORE`, and `POSTGRES_*` given through `extraEnv` still selects the Postgres store

#### Scenario: extraEnv defines the mode above one replica
- **WHEN** `replicaCount` is above 1 and `extraEnv` defines `SPENT_NONCE_STORE` in any form
- **THEN** the render fails, naming the entry

## MODIFIED Requirements

### Requirement: A server without a shared store keeps single use per process and says so
A server whose store mode is `memory` (`SPENT_NONCE_STORE=memory`, or derived with no `POSTGRES_*` setting set) SHALL keep
spent nonces in the server process's memory, with the same atomic spend within that process and the same retention bound.
The server SHALL log one warning, the first time the store is used, saying that single use then holds per process only. The
deployment documentation SHALL say that such a server must run as a single replica, and that a restart forgets the spent
nonces.

#### Scenario: No Postgres configured
- **WHEN** `SPENT_NONCE_STORE` is unset, no `POSTGRES_*` setting is set, and a confirmed write is dispatched twice with one
  token
- **THEN** the first call dispatches, the second is refused with `TOKEN_ALREADY_USED`, and one warning names the per-process
  store
