## Why

The pod of the knowledge ingestion Job runs as the chart's ServiceAccount with that account's API token mounted, and the account is bound cluster-wide to a wildcard ClusterRole. The worker never calls the Kubernetes API (GitHub #618, audit finding F1 of the #584 change, severity high).

On `main` at 22a01cb4:

- `buildKnowledgeIngestionJobManifest` (`src/core/knowledge-ingestion-job.ts:225`) reads `KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME` (`:238`) and puts it on the pod as `serviceAccountName` (`:270`). The pod spec (`:269-306`) has no `automountServiceAccountToken`, so Kubernetes mounts the token at `/var/run/secrets/kubernetes.io/serviceaccount/token` (a projected `kube-api-access-*` volume).
- The chart sets that variable to `nlp-ms.serviceAccountName` (`charts/templates/deployment.yaml:143-144`, `_helpers.tpl:84-90`): the chart's own ServiceAccount with the default `serviceAccount.create=true`.
- `charts/templates/clusterrole.yaml:14-21` gives that account `get/list/watch` and `create/update/patch/delete` on `apiGroups: ["*"]`, `resources: ["*"]`, and `clusterrolebinding.yaml:17-20` binds it cluster-wide.
- Every other Job and CronJob the chart renders turns the token off (`kb-reconcile-cronjob.yaml:49`, `kb-sync-cronjob.yaml:19`, `audit-retention-cronjob.yaml:62` and `:105`). Only the agentic-tools plugin (`plugin-deployment.yaml:57-61`) and this Job use the account.
- The worker (`src/jobs/knowledge-ingest-worker.ts`) talks to the plugin over HTTP only: it and `src/core/knowledge-ingestion.ts` contain no Kubernetes client, no `kubectl` call and no mention of the service-account path.

The Job parses untrusted markdown and frontmatter and calls an embeddings client. A bug in that code or in a dependency, reached by anyone who holds the server's bearer token, gives code execution in the pod, and the mounted token then reads every Secret in every namespace, `exec`s into any pod and creates a privileged or hostPath pod. The restricted security context that #584 put on the pod does not limit any of this, because the token goes around the pod's own sandbox.

## What Changes

- `buildKnowledgeIngestionJobManifest` puts `automountServiceAccountToken: false` on the Job's pod spec, always, as a fixed value of the builder. `serviceAccountName` stays, so an operator-supplied account's `imagePullSecrets` still apply. No other field of the manifest changes.
- `docs/ai-engine/setup/deployment.md` stops saying the token is mounted (two places) and says what the Job does now.
- Not breaking: no MCP tool schema, no REST shape, no chart value and no environment variable changes. Changelog fragment type `bugfix`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities
- `knowledge-ingestion-job-pod-security`: adds a requirement that the ingestion Job's pod mounts no ServiceAccount token. The capability's existing requirements do not change.

## Impact

- `src/core/knowledge-ingestion-job.ts`: one key on the pod spec.
- Tests: `tests/unit/core/knowledge-ingestion-job.test.ts` (new tests, and the "changes nothing else" tests keep passing with the one new field accounted for) and `tests/integration/tools/manage-knowledge.test.ts` (the #584 Job test also reads the Job's pod and asserts it has no `kube-api-access-*` volume).
- Docs: `docs/ai-engine/setup/deployment.md`; `changelog.d/618-ingest-job-no-service-account-token.bugfix.md`.
- Runtime: the ingest Job's pod has no `/var/run/secrets/kubernetes.io/serviceaccount` directory. The worker does not read it.
- Upgrade: nothing for an operator to do beyond running a server image that has this change. The Job manifest is built by the server, so a new chart with an old image keeps mounting the token, and an old chart with a new image does not mount it.
- Not covered, filed separately: the plugin the Job talks to accepts any tool call without authentication (GitHub #619), so removing the token does not by itself contain a compromised worker.
