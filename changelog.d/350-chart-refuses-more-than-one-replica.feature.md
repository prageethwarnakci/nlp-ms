## The chart refuses to run more than one nlp-ms server replica (issue #350, item 2)

MCP Streamable-HTTP sessions are held per pod and the chart sets no session affinity, so with two replicas a follow-up MCP
request that lands on the other pod is refused (`SESSION_NOT_FOUND`). And with no Postgres configured, dispatch confirmation
tokens and verdicts are spent in a per-process store, so one resolve result could send one write per replica within the token
lifetime (900 seconds by default). With Postgres configured, that store is shared (`350-shared-spent-nonce-store.bugfix.md`).
GitHub issue #406 lifts it when Postgres is configured (`406-lift-replica-guard.feature.md`): the guard was kept here for MCP
sessions and per-process request ids, and #406 makes any replica serve an MCP follow-up and gives request ids a UUID.

The chart has a new value, `replicaCount` (default `1`; `nlp-ms.replicaCount` through the `nlp-ms-stack` chart, reasoned from its dependency name and not rendered for this change), which sets the
server Deployment's `replicas`. Issue #350 introduced it with a guard that failed `helm template`, `helm install` and
`helm upgrade` for any value above 1. Since issue #406 the value must be a whole number from 0 to 2147483647 (`0.5`, `-1`, a
word or a larger number is refused, with a message that names the value), and a value above 1 renders only when Postgres is configured
(`postgres.enabled`, or `postgres.external.host`): without it the render still fails, with a message that names the reason (the
spent-nonce store of dispatch tokens and verdicts is then per process) and issues #350 and #406. `0` is accepted. The default
render is unchanged: the Deployment had a fixed `replicas: 1` before.

Known limits: the chart cannot stop scaling done outside it (`kubectl scale`, an HPA of your own), which is unsafe for the same
reasons. During a rolling update the old and new pod overlap briefly. With Postgres configured both use the same store; without
it the new pod starts with an empty store, the same exposure as a restart. Limiting override to an elevated identity stays open
(issue #237 item 6). See `docs/analysis/deployment-configuration.md`.
