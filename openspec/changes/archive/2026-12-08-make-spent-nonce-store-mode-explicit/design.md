## Context

See `proposal.md` for why. Line numbers are `main` at `d1fe3a63`.

Current state:
- **Selection.** `selectSpentNonceStore` (`src/tools/confirmation-tokens.ts:201-217`) picks the Postgres store when
  `process.env.POSTGRES_HOST` is truthy, otherwise memory with one warning. The store is built lazily and cached for the life
  of the process (`activeStore`, `:219-223`).
- **Partial configuration.** The Postgres store's pool getter calls `getPostgresConfigFromEnv` (`src/db/client.ts:83-103`),
  which throws `PostgresConfigError` for any of the five `POSTGRES_*` variables that is missing or empty. The store rejects
  each operation with it, and `dispatchIntent` turns any store rejection into `SPENT_NONCE_STORE_UNAVAILABLE` (#350 D5). That
  is the existing test `a partial Postgres configuration still selects Postgres` with only `POSTGRES_HOST` set. The gap is
  the case where `POSTGRES_HOST` itself is the missing one.
- **Chart.** `nlp-ms.auditPostgresEnv` (`charts/templates/_helpers.tpl:200-246`) emits the five variables when
  `postgres.enabled` or `postgres.external.host`, and none otherwise. `nlp-ms.postgresConfigured` (`:255`) is the same
  condition. `deployment.yaml` appends `extraEnv` last, so a duplicate name wins, and above one replica it already refuses
  `extraEnv` entries for `MCP_STATELESS_FALLBACK` and `POSTGRES_HOST`.
- **extraEnv-only Postgres.** #350's deployment guide documents setting `POSTGRES_*` through `extraEnv` alone, with no chart
  Postgres (single replica; the chart then renders no migrate Job). This is a supported setup.
- **Test seam.** `setSpentNonceStoreForTests` installs a store and wins over the selection, so no unit test reaches Postgres.

## Goals / Non-Goals

**Goals**
- A partial or unknown store configuration fails closed, whichever `POSTGRES_*` variable is missing.
- The mode is visible: one variable names it, the chart sets it, the deployment guide states it.
- A release that sets nothing new keeps working: every complete or absent configuration selects what it selected before.
- A small design that is easy to reverse.

**Non-Goals**
- No change to the signed token or verdict formats, the MAC domains, `spent_nonces`, the migrations, the deadline or the
  error code and message.
- No guard against a deliberate switch of backend (see Risks). The existing rotation procedure covers it.
- No new chart value. The chart derives the mode from `postgres.*`; a `spentNonceStore.mode` value can be added later
  without changing the server.
- No enforcement of the mode above one replica beyond what the chart already refuses.
- No change to the pool, the prune timer's rules, or `dispatch-intent.ts`.

## Decisions

### D1. Both proposals, in layers: an explicit variable, and a derivation when it is absent

The issue offers (A) `SPENT_NONCE_STORE=postgres|memory` set by the chart, with the server refusing writes when the mode is
`postgres` and the settings are incomplete, or (B) Postgres whenever any `POSTGRES_*` variable is set. Neither has a
blocker in the code. Each alone leaves a hole:
- **A alone** needs a default for a server that has no `SPENT_NONCE_STORE`: a deployment outside the chart, or an existing
  release whose chart is not yet upgraded. If that default stays "POSTGRES_HOST decides", the hole stays for them.
- **B alone** says nothing about intent: an operator cannot state "memory" on purpose, and a lost variable is
  indistinguishable from a deliberate absence.

So the selection is, in order:
1. `SPENT_NONCE_STORE`, trimmed, when it is not empty: exactly `postgres` or `memory`; anything else is `invalid`.
2. Otherwise derived (B): `postgres` when any of `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`,
   `POSTGRES_PASSWORD` is set, `memory` when none is. **"Set" means not undefined, not empty and not whitespace-only**
   (`isPostgresEnvValueSet`, one test for the derivation, the missing-names error line and `getPostgresConfigFromEnv`), so a
   blank value is the same as an empty one: it does not select `postgres` by itself, and in `postgres` mode it is named as
   missing and gives a config error, not a connection attempt (review CR-001).

`resolveSpentNonceStoreChoice(env)` is a pure function with the result `{ mode, source }`, so the rule is one place and
testable without a store.

**Why A's chart half matters even though B is in the server:** with the chart setting `postgres`, a release that has
Postgres in its values and then loses all five variables (an `extraEnv` that empties them, or a template that stops
emitting them) still says `postgres` and fails closed. B alone would derive `memory` from "none set" and fall back
silently. A closes the one case B cannot.

**The primary proposal's `memory` from the chart is not adopted.** The issue has the chart set `memory` as well. That
would break a supported setup (extraEnv-only Postgres, above): the chart would say `memory` and override a Postgres the
operator configured. So the chart sets `SPENT_NONCE_STORE=postgres` when it configures Postgres, and nothing otherwise,
leaving the derivation to decide. With no `POSTGRES_*` at all the result is `memory`, which is what the chart would have
said, so nothing is lost.

### D2. Invalid and incomplete fail closed in the store, not at startup

Both an unknown `SPENT_NONCE_STORE` value and an incomplete `POSTGRES_*` set select a store whose every `spend` and
`isVerdictSpent` rejects with `PostgresConfigError`. `dispatchIntent` already turns that into `SPENT_NONCE_STORE_UNAVAILABLE`
(`reason: config`). Reads, dry runs and previews that issue no token do not touch the store and stay available.

**Why not exit at startup:** the server also serves the knowledge base, the health tool and reads, none of which need the
store, and a crash loop hides the cause. #350 D5 already chose "refuse writes, stay up" for every store failure. The
refusal is logged once at selection (below), and again by the existing per-refusal warn line.

- **The Postgres store with a throwing pool getter** is used for the incomplete case (as today for `POSTGRES_HOST` only).
  Its prune timer is not started in that case: there is nothing to prune and it would log a failure every interval.
- **The unknown value** gets the same kind of store, with a fixed config error.
- **Logging.** One error line at selection. Its metadata names the mode (`mode: invalid`, `source`), not a `store`, because
  no usable store is selected. For an incomplete set it carries the names of the missing variables, never a
  value; for an unknown mode it says the values allowed and does not repeat the one given (it could be a secret pasted into
  the wrong variable).
- **Strictness.** `Postgres`, `MEMORY` and `true` are unknown. A forgiving parse would guess at a safety setting.

### D3. An explicit `memory` is allowed, and still warns

`SPENT_NONCE_STORE=memory` selects the per-process store even beside a complete or partial Postgres configuration, because
the audit trail can use Postgres while an operator chooses per-process spent nonces. The warning is the existing one, and it
names the variable instead of `POSTGRES_HOST`. The chart does not set it and refuses it in `extraEnv` above one replica.

### D4. The chart: set the variable where it already knows, and guard it above one replica

`deployment.yaml` renders `SPENT_NONCE_STORE: "postgres"` under `nlp-ms.postgresConfigured`, before the Postgres block, so
`extraEnv` still wins at 0 or 1 replica (an operator's explicit choice, like every other `extraEnv`). Above one replica
the render refuses an `extraEnv` entry named `SPENT_NONCE_STORE` in any form, next to the entries it already refuses: a
`memory` there would give every replica its own store, which is what the replica guard exists to prevent. The messages that
said an empty `POSTGRES_HOST` "selects the per-process store" now say the pod refuses dispatch writes.

The existing refusals of `POSTGRES_HOST` in `extraEnv` and of a `$(`-expanded external host above one replica stay: they
are now a courtesy, since the failure would be closed rather than open, but they turn a runtime refusal of every write
into a render-time error. Removing them is outside this change.

**Default render.** One environment variable is added (`SPENT_NONCE_STORE: "postgres"` with the default values and with an
external Postgres). The render with no Postgres is unchanged.

### D5. Compatibility and upgrade impact

| Deployment | Before | After |
|---|---|---|
| Chart, default values (CNPG Postgres) | `POSTGRES_HOST` set, Postgres store | `SPENT_NONCE_STORE=postgres`, Postgres store, same behaviour |
| Chart, external Postgres | as above | as above |
| Chart, no Postgres, nothing in `extraEnv` | memory, one warning | no variable, derived `memory`, same warning text apart from naming `POSTGRES_*` |
| Chart, no Postgres, `POSTGRES_*` complete in `extraEnv` | Postgres store | derived `postgres`, same |
| Chart, no Postgres, partial `POSTGRES_*` in `extraEnv`, `POSTGRES_HOST` set | fails closed | fails closed (plus a log line naming what is missing) |
| Same, `POSTGRES_HOST` empty or missing | memory, **writes sent** | **fails closed** (the change) |
| Chart with Postgres, `POSTGRES_HOST` lost to an `extraEnv` or template error | memory, writes sent | fails closed |
| Outside the chart, no `SPENT_NONCE_STORE`, no `POSTGRES_*` | memory | memory |
| Outside the chart, complete `POSTGRES_*` | Postgres | Postgres |
| Outside the chart, only some `POSTGRES_*`, no host | memory, writes sent | fails closed; set `SPENT_NONCE_STORE=memory` to keep per-process on purpose |

The one deployment whose behaviour changes is one that was running on a per-process store by accident. Its writes were
sent and are now refused until the configuration is made complete or `SPENT_NONCE_STORE=memory` states the intent.
A developer shell with only `POSTGRES_PASSWORD` exported now needs `SPENT_NONCE_STORE=memory` to dispatch locally. No
unit test is affected: they install a store through the test seam.

### D6. Tests

- `tests/unit/tools/confirmation-tokens.test.ts`, "Store selection": the pure choice and the selected store for each of:
  only `POSTGRES_PASSWORD`, only `POSTGRES_DB`, only `POSTGRES_USER`, only `POSTGRES_PORT`, `POSTGRES_HOST` empty or missing
  with the rest set, only `POSTGRES_HOST`, an empty `POSTGRES_PASSWORD`; each with and without `SPENT_NONCE_STORE=postgres`
  (a config-error rejection, the missing names logged, no value logged, no per-process warning); `postgres` with nothing set;
  `postgres` complete (no connection until used); `memory` with nothing, complete and partial configurations (memory, one
  warning naming the variable, no connection); empty and blank treated as unset, for `SPENT_NONCE_STORE` and for each `POSTGRES_*` (a whitespace-only
  `POSTGRES_HOST` with `SPENT_NONCE_STORE=postgres` is named as missing, as a config error); whitespace ignored; unknown values
  (`redis`, `Postgres`, `MEMORY`, `true`, `none`) refused and logged once.
- `tests/unit/tools/dispatch-intent-spent-nonce-mode.test.ts`: with `POSTGRES_HOST` empty and `POSTGRES_DB` and
  `POSTGRES_PASSWORD` set, a confirmed write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, nothing is sent, the memory
  store that issued the preview stays empty, the same token is refused again (not spent), a bootstrap token is not issued,
  and a read is unaffected; with `SPENT_NONCE_STORE=memory` the same configuration spends in memory and a replay gets
  `TOKEN_ALREADY_USED`.
- `tests/unit/helm/single-replica-guard.test.ts`: the variable is rendered once as `postgres` with the default values, an
  external Postgres, and an external host beside `postgres.enabled`; not rendered with no Postgres; not rendered when
  `POSTGRES_*` comes through `extraEnv` alone; refused in `extraEnv` above one replica in four forms; accepted at one
  replica and last, so the operator's value is the effective one.

## Risks / Trade-offs

- [A deliberate switch to `memory`, or Postgres turned off, still forgets recorded spends] → Not preventable by the
  server (it cannot know the history). The deployment guide lists it as a rotation event (it already did), and the mode is
  now one visible variable in the rendered Deployment and one startup log line. A stronger guard (a recorded marker in
  Postgres that refuses `memory` after a Postgres run) is a separate decision with its own state to keep.
- [An existing release with a stray partial `POSTGRES_*` refuses writes after the upgrade] → Intended: it was sending
  writes under a per-process store. The refusal's log line names the missing variables, and the guide gives the fix.
- [Operators outside the chart that export `POSTGRES_PASSWORD` for another tool] → The mode is derived from the five
  names the server itself requires, so only a server that also sets some of them is affected. `SPENT_NONCE_STORE=memory`
  is the escape.
- [The chart does not set `memory` when no Postgres is configured, so "explicit" holds only on the Postgres side] → Needed
  for extraEnv-only Postgres (D1); with none of the five set, derivation gives the same result. Reversible: if the owner
  prefers the chart to say `memory`, it needs a way to tell extraEnv-only Postgres, for example a chart value.
- [Strict parsing refuses `Postgres`] → A typo fails closed with a log line, never open.
- [A Postgres complete but unreachable still fails closed per operation] → Unchanged from #350.

## Migration Plan

No data migration. Deploy as usual:
1. Charts: `helm upgrade` adds `SPENT_NONCE_STORE=postgres` to a release with Postgres. Pods roll as for any env change. The
   old and new pods use the same store (`spent_nonces`), so the rollout is not a replay window.
2. Outside the chart: before upgrading, check that either all five `POSTGRES_*` variables or none is set, and set
   `SPENT_NONCE_STORE` if you want the mode stated.

Rollback: to the previous version of this server or chart. The variable is then ignored (an unknown environment variable),
and the previous selection (`POSTGRES_HOST` alone) applies again. The store, `spent_nonces`, and every token format are
the same, so nothing is lost or reopened by this change's rollback.

## Open Questions

- Whether the chart should expose the mode as a value (for example `spentNonceStore.mode: auto|postgres|memory`) to let
  an operator state `memory` without `extraEnv`. Not needed for the issue's acceptance; deferred to the owner.
