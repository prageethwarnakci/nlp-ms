## Why

GitHub #423 (finding A1-06 of the security audit of the shared spent-nonce store, #350) says that anyone who can `DELETE` or `TRUNCATE` rows of `spent_nonces` makes a used dispatch token or verdict spendable again inside its lifetime, and that the database does not stop them. On `main` at `2402eb8f` that is true of three workloads and a person. `nlp-ms.auditPostgresEnv` (`charts/templates/_helpers.tpl:207-254`) gives one credential to the server (`deployment.yaml:402`), the retention CronJob (`audit-retention-cronjob.yaml:83`) and the migrate Job (`:124`), and that credential is the CNPG application role, which owns the database and every table the migrations create (`postgres-cluster.yaml:42-45`; verified, design E1). An owner can take a privilege from itself and give it back (E2), so revoking `DELETE` and `TRUNCATE` from that role does not hold. The deployment guide warns operators to delete only past the bound (`docs/analysis/deployment-configuration.md:487-499`); nothing enforces it.

Two things the issue does not say, both found by reading the code and confirmed on a scratch database:
- **The server deletes from `spent_nonces` itself.** Its prune is a raw batched `DELETE` (`src/db/spent-nonce-store.ts:155-156`, archived D4). The retention CronJob never prunes this table (`audit-retention-cronjob.yaml:5-7`). So the server cannot simply lose `DELETE` and have the CronJob take over without reversing archived D4.
- **The CronJob also runs the migrations**, each day (`src/jobs/audit-retention-worker.ts:56`), and `CREATE TABLE IF NOT EXISTS _migrations` fails for a role without `CREATE` on schema `public` even when the table exists (E5). A restricted CronJob role cannot do that.

The issue says "Human design gate: yes (security model, migration)" and "needs a design decision". The owner has not decided the credential model. This change is the design for the owner to decide on. It changes no code, no migration, no chart and no test.

## What Changes

What the implementation, in a later unit and only after the owner approves, will change (`design.md` D1-D10; `tasks.md`):
- **Three database roles** (D1): the existing application role stays the owner and is used by the migrate Job only; a `server` role with `INSERT` and `SELECT` on `spent_nonces`, `resolutions` and `dispatches`; a `retention` role with `DELETE` on the two audit tables and nothing on `spent_nonces`.
- **A pruning function** (D2, D3): migration `005` adds `public.prune_spent_nonces(integer)`, `SECURITY DEFINER`, with a pinned `search_path` and the 86 460-second bound inside it. The server calls it instead of its raw `DELETE`; pruning cadence and limits are unchanged.
- **A reconcile and check step** in the migrate command (D4): grants the privileges to the two named roles in one transaction on every run, then asserts the post-conditions and fails the Job when one is wrong.
- **Credentials** (D5, D6): CNPG `DatabaseRole` with a generated password for the bundled cluster; operator-made roles and Secrets for an external database; `postgres.credentials.mode` of `separate` (default), `provision` or `single`; an external database without the credentials fails the render.
- **The retention worker stops running migrations** (D7). **The server logs one warning** when its own role can delete (D8).
- **Docs**: the manual cleanup becomes a function call; the roles, the modes, the upgrade (with and without a window), the rollback, and the external-database steps.
- **A `breaking` changelog fragment**: an external release is refused until it sets the values or `mode: single`.

**This unit changes only** `openspec/changes/least-privilege-spent-nonces/`.

## Capabilities

### New Capabilities

- `audit-database-roles`: which database roles the chart and the server use against the audit Postgres, what each may do, how the pruning function keeps the retention bound, how the credentials are provisioned, and how the migrate command grants and checks the privileges.

### Modified Capabilities

- `audit-migration-database-wait`: its first requirement says the command applies the migrations and exits 0. With roles configured the command also reconciles and checks them, and exits 0 only when that succeeds. The wait itself and every other requirement are unchanged. (The delta restates that one requirement in full.)

An existing requirement of `dispatch-confirmation-gate` is not changed: "Spent nonces are shared by every replica and survive a restart" (`openspec/specs/dispatch-confirmation-gate/spec.md:1128-1156`) still holds, including its retention rule and "Expired entries SHALL be removed in runs of bounded work that do not depend on dispatch traffic". Only the mechanism of removal changes (a function call, not a raw statement), and the new capability states that.

## Impact

- **Design gate.** AGENTS.md's human design gate applies on three counts: it changes the security model (who may do what to the spent-nonce record), it changes a published contract that needs a `breaking` fragment (the chart's `postgres` values for an external database), and it is a storage change that reverting the pull request does not undo (a new function and new roles in the database, undone only by documented SQL). The pull request waits for the owner and is not merged by the watcher.
- **Reversibility.** Back to one credential in one rollout (`mode: single`), with no change to the database; the function and roles stay and are harmless. Migration 005 changes no data (D10).
- **No contract or boundary change outside the chart:** no MCP tool schema, REST path or response shape changes, and the MCP-versus-plugin and IC-MS/ID-MS boundaries are untouched; the server's database role is the only runtime difference.
- **Cost to approve:** `design.md`, "What the owner is asked to approve, and what it costs".
- **Verified by this unit, and not:** the SQL behaviour on scratch PostgreSQL 16.15 and 18.4 (identical results); the CNPG 1.31.0 behaviour on a throwaway Kind cluster (generated Secrets, role application in 31 s, `CONNECT` revoked from `PUBLIC`, the grants run as the real application role); and the Helm hook order and a failed hook, with and without `--atomic`, on a stand-in chart. Not verified: the chart's own render (nothing is written), a real rollout of the server, and a cluster larger than one idle instance (`design.md`, "What was checked and how"; `tasks.md` 1.1 and 1.2 repeat the checks with the real chart).
- **Not covered:** the owner role cannot be bound; token signing (#237), per-caller authentication (#405), the other audit tables' retention rules.
- **Concurrent units** `fix-621-ingest-concurrency-cap` and `fix-554-audit-json-size-policy` touch code and chart values; this unit touches none. The implementation unit of this design must merge `origin/main` first, since #554 changes the audit repository's insert path under `src/db/` and the chart's values.
