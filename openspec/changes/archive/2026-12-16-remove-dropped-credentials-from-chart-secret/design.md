## Context

`charts/templates/secret.yaml` renders the Secret `secrets.name` when at least one `secrets.*` credential value is non-empty. The server Deployment reads its keys through `secretKeyRef` with `optional: true` (`charts/templates/deployment.yaml`), and the server authenticates requests only when `NLP_MS_AUTH_TOKEN` is set (`src/interfaces/mcp.ts`, `isAuthEnabled()`).

## Goals / Non-Goals

**Goals:** a credential removed from the values leaves the cluster on upgrade and on rollback; the values pods read do not change.

**Non-Goals:**
- Removing keys that earlier chart versions left behind (see D3).
- Restarting pods when the Secret changes. A pod keeps the environment it started with; the guide says to restart.
- Whether the server should refuse requests when no auth token is configured.
- The operator-owned Secret (no `secrets.*` value supplied): the chart renders nothing and touches nothing.

## Decisions

### D1. Render `data` with `b64enc` (recommended, awaiting the owner)

`data` is the field the API server stores, so Helm's deletions apply to it. Each value goes through `toString | b64enc`: `toString` is what `quote` applied before, and `b64enc` refuses the number that `--set` makes of a run of digits.

**Alternative: keep `stringData` and document that removals need `kubectl`.** Nothing changes on upgrade, a removed auth token stays enforced, and no upgrade can fail on a hand edit. But a revoked credential stays in the cluster and keeps being used until somebody remembers the manual step, on every removal, and the values file no longer describes what runs.

### D2. Do not render empty or `null` entries to force removal

Writing every chart key, empty when unset, or `key: null`, would remove stale keys on the first upgrade. It would also delete or blank a key that an operator added by hand to a chart-owned Secret under one of the chart's names, `auth-token` among them, which would silently switch authentication off on upgrade.

### D3. No automatic cleanup of keys already left behind

Helm cannot know them: no manifest it compares lists them under `data`. A hook Job that prunes the Secret would need `patch` on Secrets for a chart ServiceAccount, a wider grant than the defect justifies (see the `chart-service-account-rbac` capability). The operator removes them once with `kubectl`.

## Measured behaviour

Kind, Kubernetes 1.35.0. "Old" is the `stringData` template, "new" the `data` one. "Stale" means the key stays in the live Secret.

| Step | Helm 3.20.2 (client-side) | Helm 4.2.0 (server-side) |
|------|---------------------------|--------------------------|
| Old → old, a credential removed | stale | stale |
| New → new, a credential removed | removed | removed |
| Old → new, same values, later removal | removed | removed |
| Old → new, removed in that upgrade or before it, another credential still supplied | stale, on later upgrades too | same |
| Rollback new → new | removes what the newer revision added | same |
| Rollback new → old | leaves only the keys the old revision renders; hand-added keys are dropped | removes what the newer revision added; hand-added keys stay |
| Chart-rendered key edited by hand, then upgrade, old | overwritten | overwritten |
| Chart-rendered key edited by hand, then upgrade, new | overwritten | **upgrade fails** (conflict with `kubectl-patch`); `--force-conflicts` overwrites |
| Key the chart never rendered, upgrade | kept | kept |
| Every credential removed (old → old, old → new or new → new), hand-added keys present | Secret deleted | Secret deleted |
| Upgrade that passes no value (none, or an empty values file), without `--reset-values` | Helm reuses the release's values, nothing is removed | same |
| `--reset-values` with no value | chart defaults, so the Secret is deleted | same |
| `--reuse-values` or `--reset-then-reuse-values` with a credential set to empty | that key removed, the others kept | same |

A release installed with Helm 3 and upgraded with Helm 4 stays on client-side apply and behaves as the Helm 3 column.

## Risks / Trade-offs

- [An upgrade removes a credential the operator did not mean to remove, having passed it only at install] → the first upgrade removes no key while it supplies at least one credential; the changelog says to put every credential in the values of every upgrade (or use `--reuse-values`).
- [A removed auth token leaves the server open] → stated in the changelog and the guide. It is what the values ask for and what a fresh install does.
- [Operators believe the first upgrade cleaned the Secret] → the changelog and the guide say it did not, with the commands.
- [Server-side apply conflict after a hand edit] → the guide gives the message and `--force-conflicts`.

## Migration Plan

Upgrade with the same values: nothing is removed. (An upgrade that supplies no credential deletes the whole Secret, as it did before this change.) Then list the Secret's keys, remove the ones the values no longer supply, and restart the server. Rolling the chart back is `helm rollback`; see the table for what it does to keys.

## Addendum: the two plugin token keys (GitHub #619)

#619 added `plugin-server-token` and `plugin-worker-token` to the same Secret and merged first. They are written under `data` like the other eight. Owner decision (2026-12-16, comment on PR #705): option B, with these two keys under `data` as well. A token in hex, the form the guide suggests, is also valid base64, so a value written unencoded there is accepted by the API server and stored as other bytes; the cluster test uses hex tokens for that reason.
