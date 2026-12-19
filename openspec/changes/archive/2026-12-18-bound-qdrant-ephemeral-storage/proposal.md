## Why

On `main` at `48e17631` the chart's Qdrant comes from the vendored subchart `charts/charts/qdrant-1.18.0.tgz` (`qdrant.enabled` defaults to true). #585 hardened what the subchart's values reach (capabilities dropped, `RuntimeDefault` seccomp, no root init container). Three things remain (GitHub issue #612, which continues #585):

1. **The `helm test` Pod has no `securityContext`.** `<release>-qdrant-test-db-interaction` (`qdrant/templates/tests/test-db-interaction.yaml:4-48`) has none on the pod or on its container `test-script` (image `registry.suse.com/bci/bci-base:latest`, which runs as root). The template has no `if` around the Pod, and the subchart's `chartTests.dbInteraction` has only `image` and `resources` (`qdrant/values.yaml:285-294`), so no value gives it a context or turns it off. It carries `helm.sh/hook: test` (line 11): `helm template` renders it unless given `--skip-tests`, and only `helm test` creates it.
2. **The StatefulSet mounts two `emptyDir`s with no size limit:** `qdrant-snapshots` (`qdrant/templates/statefulset.yaml:252-254`, only while `snapshotPersistence.enabled` is false, the default) and `qdrant-init` (`:256-257`). Both are the literal `emptyDir: {}`, so no value reaches them.
3. **The container `qdrant` has no `ephemeral-storage` request or limit.** `resources: {}` is the subchart's default (`qdrant/values.yaml:90`), rendered at `statefulset.yaml:180-181` from `qdrant.resources`, which the chart does not set (the `qdrant:` section of `charts/values.yaml`, lines 527-585 on `main`). The server and the KB-sync pods have both since #425.

`tests/unit/helm/pod-security-context.test.ts` lists exactly these, so fixing one fails it until its entry is removed.

## What Changes

- `charts/values.yaml`: a default for `qdrant.resources`, `requests.ephemeral-storage: 512Mi` and `limits.ephemeral-storage: 2Gi`, with the reasons beside it. This closes gap 3. The kubelet counts a Pod's `emptyDir`s against the sum of its containers' limits (design.md, Context), so it also bounds gap 2, together with the Pod's logs, though not each volume on its own.
- The vendored subchart is not patched or replaced. Gap 1, and the per-volume `sizeLimit` of gap 2, stay as accepted gaps with their reasons, in `tests/unit/helm/pod-security-context.test.ts` (which keeps listing them exactly) and in `docs/ai-engine/setup/deployment.md`.
- `qdrant.snapshotPersistence.enabled` stays false: snapshots do not move to a PersistentVolumeClaim.
- Tests: the one list entry the default closes is removed; new render tests pin the default, the way a value changes it, and the Pod-level bound; the other two lists stay.
- Docs: `docs/ai-engine/setup/deployment.md` and the fragment `changelog.d/612-qdrant-ephemeral-storage-limit.misc.md`.
- Not breaking: no MCP tool schema, REST shape or other published contract changes. Two effects are listed in design.md (Risks): a Qdrant pod whose logs and `emptyDir`s pass 2Gi is evicted, and the upgrade restarts the Qdrant pod once.
- **Human decision needed.** The issue leaves the choice to a human, and the numbers and the accepted gaps are the owner's to settle, so the human design gate in `AGENTS.md` applies: the pull request is taken to a terminal review and a green `mirror-ci` and is not merged until the owner answers (design.md, "Decision needed").

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

No spec under `openspec/specs/` states chart resource defaults or the Qdrant pod's storage, and the unit test pins the defaults, so this change sets `skip_specs: true`.

## Impact

- `charts/values.yaml` (one key, with its comment), `tests/unit/helm/pod-security-context.test.ts`, `docs/ai-engine/setup/deployment.md`, `changelog.d/612-qdrant-ephemeral-storage-limit.misc.md`.
- Runtime: the rendered Qdrant StatefulSet gets `resources` on its container, which changes its pod template, so `helm upgrade` restarts the Qdrant pod once. The data volume (a PersistentVolumeClaim) is not touched.
- Not covered: whether a cluster's kubelet measures local ephemeral storage (the Kubernetes documentation says the limit has no effect where it does not), and a run on a cluster at all: no cluster was used, as the task allows none. The eviction itself was not provoked.
