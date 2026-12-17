## Context

See proposal.md for why and for the facts at `main` 22a01cb4 that this rests on. In short: the Job manifest is hand-built by the server (`src/core/knowledge-ingestion-job.ts:225-316`), the chart never renders this pod, and Kubernetes mounts a ServiceAccount's token into a pod unless the pod, or the account, says `automountServiceAccountToken: false`. The pod's own setting wins over the account's. The chart's ServiceAccount (`charts/templates/serviceaccount.yaml`) does not set it, and it is also used by the agentic-tools plugin (`plugin-deployment.yaml:57-61`).

## Goals / Non-Goals

**Goals:**
- The ingest Job's pod mounts no ServiceAccount token, whichever account it runs as.
- `serviceAccountName` stays on the pod, so the account's `imagePullSecrets` still apply.

**Non-Goals:**
- Any other field of the Job (`backoffLimit`, `ttlSecondsAfterFinished`, `restartPolicy`, the security context, resources, env, the corporate-CA volume, labels).
- The ServiceAccount, the ClusterRole and the ClusterRoleBinding. The wildcard role is wider than the server and the plugin may need, but narrowing it is a change to what the plugin's `kubectl_*` tools can do, which is not this issue. Filed separately if it is not already.
- The plugin's missing authentication (GitHub #619): a compromised worker can still call the plugin's `/execute`, which has its own token on its own pod. Removing the Job's token does not contain that, and this change does not claim to.
- A chart value or an environment variable to turn the token back on. The worker has no use for it.

## Decisions

### D1. `automountServiceAccountToken: false` on the Job's pod spec, set by the builder

The field goes in the pod spec the builder writes, next to `restartPolicy`, unconditionally, with no variable and no value in the chart. Why on the pod and not on the ServiceAccount: the pod's setting is the one that wins, it holds for any account the operator supplies (`serviceAccount.create=false` with `serviceAccount.name`), and the account is shared with the plugin, which may need its own token for its `kubectl_*` tools. Why in `src/`: the pod is built there and the chart cannot reach it; every other pod the chart renders already sets this field in its template (`kb-reconcile-cronjob.yaml:49`, `audit-retention-cronjob.yaml:62`, `:105`, `kb-sync-cronjob.yaml:19`), so this is the same control for the one pod the chart does not render.

### D2. A fixed value, not configuration

Unlike the security context and resources (#584 D1, which an operator tunes), a token mount the worker never uses is not an operator choice, and a variable that could turn it back on would be a way to lose the control by mistake (`extraEnv` can override any `KNOWLEDGE_INGESTION_*` variable, `deployment.yaml:311-314`). Rejected: a chart value `knowledge.ingestionJob.automountServiceAccountToken` defaulting to `false` (a second switch for a setting nobody has a reason to flip; it can be added the day someone has one).

### D3. Keep `serviceAccountName`

The issue says to keep it. The reason: an `imagePullSecrets` list on the account is applied to the pod through the account name, and a registry that needs it would fail the Job's image pull if the pod fell back to `default`. `automountServiceAccountToken: false` removes the token mount only; it does not change which account the pod runs as for image pulls. Rejected: dropping `serviceAccountName` so the pod runs as the namespace's `default` account (changes the image-pull behaviour for operators who put `imagePullSecrets` on the chart's account; and `default` may have a token of its own mounted unless the same field is set).

### D4. Tests

The unit test pins the field on the manifest: present as `false` (a boolean, not the string `"false"`, which the API server would refuse), with and without `serviceAccountName`, and with the #584 variables and the corporate-CA volume set; and the manifest minus that one key equals what the builder produced before this change (the #584 test that strips the three fields extends to this one). The integration test, which runs on a real cluster, reads the Job as the API server stores it and the Job's pod, and asserts that the pod spec has `automountServiceAccountToken: false` and no volume named `kube-api-access-*`: that volume is what the Kubernetes admission step adds when a token is mounted, so its absence on a live pod shows the control worked end to end and not only that the manifest carried the field. The pod outlives the Job's completion by `ttlSecondsAfterFinished` (300 s by default), so the test reads it right after the ingest.

### D5. Not breaking, so `bugfix`

No published contract changes. The one behaviour that changes is that the pod has no token: the worker never reads it (proposal, last bullet of the facts), so a normal ingest is unchanged. A worker image that did call the Kubernetes API from the Job would now fail; the repository's image does not, and the plugin, not the Job, is the component that talks to the cluster.

### D6. Human design gate

No item applies. The issue states the expected change. No MCP tool schema or REST shape changes and the fragment is `bugfix`. The security model is not changed: this removes a credential the pod never needed, within the model #425 and #584 set (the chart's other Jobs already do it). No ownership boundary moves, no dependency, service or migration is added, and no active Engram `architecture/*` decision or OpenSpec design decision is superseded (#584's D1-D4 are about the security context and resources and are followed).

## Risks / Trade-offs

- [A Job with a custom worker that does call the Kubernetes API] → none exists in the repository: the worker's import closure has no Kubernetes client. A custom image that needed the token would have to say so in the chart, which has no such value; adding one is D2's rejected alternative, to be done when there is a reason.
- [The integration test reads the pod after the TTL deleted it] → the test reads it straight after the ingest returns, 300 s before the default TTL; if the pod is gone the test fails with what it saw (an empty list), it does not pass.
- [The old image keeps mounting the token after a chart upgrade] → the field is in the server image, not the chart. The proposal's Upgrade note says so; there is no way to set it from the chart alone.
- [A compromised worker still reaches the plugin] → true and out of scope, #619.

## Migration Plan

Deploy a server image that has this change. The next ingest Job has no token. Rollback: revert the PR or run the previous image; the next Job is built as before. No data, schema or stored object changes, and a Job that already exists is not touched (Job pod templates are immutable, and the server only ever creates new Jobs).
