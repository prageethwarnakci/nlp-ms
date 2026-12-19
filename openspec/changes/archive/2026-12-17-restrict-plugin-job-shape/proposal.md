## Why

The narrow RBAC of #642 keeps `create` on `jobs.batch` for the chart's ServiceAccount, because the server creates the knowledge ingestion Job through the plugin's `kubectl_apply`. RBAC cannot limit what a Job's pod spec holds, so a holder of the plugin's credential, or code running in the plugin pod, can still run a pod as any ServiceAccount of the release namespace, mount any Secret into it and read it back through `pods/log` (GitHub #659). The owner chose, on 2026-12-16, a `ValidatingAdmissionPolicy` over a dedicated Job-creation tool.

## What Changes

- The chart renders a `ValidatingAdmissionPolicy` and its binding (`admissionregistration.k8s.io/v1`) that refuses every Job the plugin's ServiceAccount creates or updates unless it has the shape of the knowledge ingestion Job the server builds for this release. The shape is an allowlist: a field, env entry, volume or label the builder does not emit and Kubernetes does not default is refused.
- The expected values (namespace, ServiceAccount, image, command, env names, order, values and Secret keys, the plugin token of #619 included, volumes, security contexts) come from the same chart values as the server's env, `extraEnv` overrides included.
- New value `serviceAccount.jobAdmissionPolicy.enabled`, a boolean, default `true`.
- Not rendered with `serviceAccount.wildcardClusterRole=true`: that account can read any Secret and delete the policy itself.
- **BREAKING**: the default install needs Kubernetes 1.30 or later (the documented minimum was 1.19). On an older cluster the render fails and names the value that turns the policy off. The installer also needs permission to create the two cluster-scoped objects.
- **BREAKING**: by default the plugin's account can no longer create any other Job, including one an operator submitted through the plugin under a RoleBinding of their own.
- No change to any MCP tool schema, REST shape, server code or plugin code. No new dependency.

## Capabilities

### New Capabilities
- `plugin-job-admission`: which Jobs the cluster admits from the plugin's ServiceAccount, when the chart renders that restriction, and what it needs from the cluster.

### Modified Capabilities

(none)

## Impact

- Chart: new template for the policy and binding, `charts/values.yaml`, `charts/templates/NOTES.txt` if it helps the operator.
- Tests: a helm render test under `tests/unit/helm/`, an integration test on a cluster.
- Docs: the "Kubernetes RBAC" section of `docs/ai-engine/setup/deployment.md`, the Kubernetes minimum, the `values.yaml` comment that says a Job is not limited (#659).
- Changelog fragment of type `breaking`, so the human design gate in `AGENTS.md` applies. The owner decided on issue #659 (2026-12-16): on by default, Kubernetes 1.30 or later, the install fails on an older cluster unless the value is false.
- PR #650 (GitHub #619) added a plugin token to the ingest Job. It is merged, and the policy admits the Job as built with it.
