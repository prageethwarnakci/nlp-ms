## Context

See proposal.md for the three gaps. What shapes the approach (each point says whether it was rendered, measured, read or only reasoned; all on 2026-12-18 in this worktree at `48e17631`):

- **Values reach one of the three** (rendered and read). `qdrant.resources` is the subchart's key for the container's resources, so gap 3 is a value. The test Pod's template has no `if` and no hook for a `securityContext`, and the two `emptyDir`s are the literal `emptyDir: {}`, so gaps 1 and 2 have no value. `additionalVolumes` and `additionalVolumeMounts` add volumes (the test Pod takes them too) and change none of these.
- **The default render holds the test Pod** (rendered). `helm template sc ./charts` has the Pod and its ConfigMap, both `helm.sh/hook: test`. With `--skip-tests` neither is there, and no other document changes (compared by the `# Source:` lines). Helm's hooks documentation lists the `test` hook as "Executes when the Helm test subcommand is invoked", so `helm install` and `helm upgrade` do not create the Pod.
- **The test script cannot simply run as non-root** (read). It writes `$HOME/.curlrc` (`test-db-interaction.yaml:67-74`) and, when `/mnt/secrets/certs` exists, copies a file into `/usr/share/pki/trust/anchors` and runs `update-ca-certificates` (`:76-78`). As written it needs root and a writable root filesystem, so a `securityContext` alone would break the test: the script would need changes too, which is a patch to the subchart's template.
- **Upstream has not changed it** (read). On the `main` branch of `qdrant/qdrant-helm` (the latest release is `qdrant-1.20.3`, 2026-12-01) the test template still has no `securityContext` or `if`, and `chartTests.dbInteraction` still has only `image` and `resources`. A dependency bump would not close gap 1.
- **What the Kubernetes documentation says about the limit** ("Local ephemeral storage", read from the `kubernetes/website` repository). The kubelet measures `emptyDir` volumes (except `tmpfs`), node-level logs and writeable container layers. "For container-level isolation, if a container's writable layer and log usage exceeds its storage limit, the kubelet marks the Pod for eviction." "For pod-level isolation the kubelet works out an overall Pod storage limit by summing the limits for the containers in that Pod. In this case, if the sum of the local ephemeral storage usage from all containers and also the Pod's `emptyDir` volumes exceeds the overall Pod storage limit, then the kubelet also marks the Pod for eviction." So **an `emptyDir` counts toward the Pod's limit, the sum over its containers, and not toward one container's own limit**. The kubelet source says the same (`podEphemeralStorageLimitEviction` in `pkg/kubelet/eviction/eviction_manager.go`: its comment says the "pod stats api summarizes ephemeral storage usage (container, emptyDir, host[etc-hosts, logs])", that total is compared with the Pod's limits, and the Pod is evicted with "Pod ephemeral local storage usage exceeds the total limit of containers <limit>."). In this chart the Qdrant pod has one container (the root init container is off since #585, and when it is switched on it has no limit of its own), so the Pod's limit is the `qdrant` container's.
  The documentation also says the checks are periodic ("regular, scheduled checks"), and that where the kubelet does not measure local ephemeral storage a Pod "will not be evicted for breaching local storage resource limits". The limit is a bound for a runaway, not a quota.
- **What the Qdrant pod writes where** (read, and measured with `docker run`). The root filesystem is read-only, so the container's writable layer stays empty. The container writes `/qdrant/storage` (a PersistentVolumeClaim, not counted), `/qdrant/snapshots` (the `qdrant-snapshots` `emptyDir` by default) and `/qdrant/init` (`qdrant-init`). Run the way the chart configures it (the image `qdrant/qdrant:v1.15.5`, cluster mode with one node, `QDRANT_INIT_FILE_PATH=/qdrant/init/.qdrant-initialized`), the init volume held one file of 0 bytes. The kubelet rotates a container's log at `containerLogMaxSize` (default 10Mi) and keeps `containerLogMaxFiles` (default 5), so about 50Mi at most (Kubernetes' logging documentation). Nothing in `src/` or `packages/agentic-tools/src` asks Qdrant for a snapshot (`grep`), so by default `qdrant-snapshots` stays empty; it fills when an operator takes snapshots. The subchart's own comment (`qdrant/values.yaml:154-156`) recommends, for anyone who uses snapshots, "a separate volume of the same size as your main volume so that your cluster won't crash if the snapshot is too big".
- **How big a snapshot gets** (measured). A throwaway container of the chart's Qdrant image with the chart's cluster-mode configuration and the three volumes, random 1536-dimension vectors (the knowledge base's default size) and a text payload of about 2 KB a point (not the real payload), indexed (`green`) before the snapshot:

  | Points | `du` of `/qdrant/storage` | Snapshot file | `/qdrant/snapshots` at its peak |
  |--------|---------------------------|---------------|---------------------------------|
  | 5,000 | 106 MiB | 294 MiB | 294 MiB (the file) |
  | 20,000 | 213 MiB (373 MiB before the snapshot: the optimizer was still merging segments) | 552 MiB | 552 MiB |
  | 50,000 | 433 MiB | 489 MiB | 489 MiB |

  A snapshot is not proportional to the points. It holds the segments and the write-ahead log, three files of 32 MiB each (96 MiB) in the two runs whose contents were listed. The 5,000-point snapshot is three segments of 66 MiB each, about 40 KB a point where the data is about 8 KB a point (1536 four-byte numbers and 2 KB of text), so for a small collection it is mostly fixed cost. The 50,000-point snapshot is two segments of about 196 MiB, one nearly empty segment and that log. The file is written to `/qdrant/snapshots` whole, and the temporary files go to `storage/snapshots_temp` on the data volume (the image's `config.yaml`: "If null, temporary snapshots are stored in: storage/snapshots_temp/"), so the volume's peak is the file. At the 50,000-point rate, about 10 KB a point, 2Gi holds one snapshot of roughly 200,000 chunks (extrapolated), or three snapshots of 20,000 (552 MiB each), not four.

## Goals / Non-Goals

**Goals:**
- The `qdrant` container has an `ephemeral-storage` request and limit by default, and the two `emptyDir`s are bounded as part of its Pod.
- The test Pod and the per-volume `sizeLimit` stay as gaps that the repository states, with their reasons, in the test that lists them and in the deployment guide.

**Non-Goals:**
- No patch to, or replacement of, the vendored subchart, and no other subchart.
- No change to the server's or the KB-sync pods' limits (#425).
- No move of snapshots to a PersistentVolumeClaim (`qdrant.snapshotPersistence`).
- No cpu or memory request or limit for Qdrant: its Pod stays `BestEffort`, as before (the Kubernetes QoS documentation: containers "can request other resources (not CPU or memory) and still be classified as `BestEffort`").
- No ephemeral storage for the test Pod. `qdrant.chartTests.dbInteraction.resources` reaches it, but the issue asks for its `securityContext`, which no value reaches.

## Options and their effect

**The test Pod (gap 1)**

| Option | Effect | Verdict |
|--------|--------|---------|
| Keep the subchart as it is and document the gap | The Pod stays in the default render, and `helm test` creates it as the subchart ships it: root, no context. In a namespace that enforces Pod Security `restricted`, `helm test` is refused for that Pod (reasoned from the Pod Security Standards, as the StatefulSet's refusal was in #585; not run on a cluster); `helm install` and `helm upgrade` do not create it. Someone who scans the rendered manifests leaves it out with `helm template --skip-tests` (rendered). Nothing to maintain. | **Chosen** |
| Patch the `.tgz` (a context, or an `if`) | `helm dependency update` downloads `qdrant-1.18.0` again and replaces the archive, so the patch is lost at the next update; and the script needs root and a writable `$HOME`, so the template needs script changes beside the context. | Rejected, and out of scope |
| Replace the subchart with templates the chart owns | The chart owns every Qdrant manifest from then on, and each upstream release becomes a manual port. | Rejected, and out of scope |
| Stop rendering it | No value does it, and a chart cannot exclude a subchart's template. Only the user's `--skip-tests` or a post-renderer can, and neither is the chart's. | Not possible from values |
| Bump the dependency | Upstream's `main` has the same template (above), so a newer subchart does not close it. | Does not help |

**The `emptyDir`s and the container's storage (gaps 2 and 3)**

| Option | Effect | Verdict |
|--------|--------|---------|
| `qdrant.resources` with an `ephemeral-storage` request of 512Mi and limit of 2Gi | Closes gap 3. Bounds gap 2 as part of the Pod: logs, `qdrant-snapshots` and `qdrant-init` together, not each volume. A Pod past 2Gi is evicted, its `emptyDir`s are empty again and the data volume is untouched. One Qdrant restart at the upgrade. No storage cost and no migration. | **Chosen** |
| `qdrant.snapshotPersistence.enabled: true` | `qdrant-snapshots` becomes a PersistentVolumeClaim of 10Gi (the subchart's `snapshotPersistence.size`) for each replica: a storage cost. Snapshots survive a pod and are not counted against the limit. Where snapshots are written changes, so those in the old `emptyDir` are lost. `spec.volumeClaimTemplates` of a StatefulSet is immutable on update (`ValidateImmutableField` in `pkg/apis/apps/validation/validation.go`), so on an existing release the API server refuses the upgrade until the StatefulSet is recreated (reasoned from that source; not run). `qdrant-init` stays an `emptyDir` with no `sizeLimit`. | Not chosen: a storage cost and a migration are the owner's to decide |
| `qdrant.config.storage.snapshots_path` on the data volume | Snapshots land on the volume that holds the knowledge base, which the subchart's comment warns against ("so that your cluster won't crash if the snapshot is too big"). Not run. | Not chosen |
| Nothing | A runaway write or a run of snapshots fills the node's disk until the node reports pressure. | Not chosen |

## Decisions

**D1. The numbers: a request of 512Mi and a limit of 2Gi.** The limit is the Pod's bound (above). By the measurement it holds one snapshot of a knowledge base of roughly 200,000 chunks, or three of 20,000, with the logs (about 50Mi) and the init marker on top. The server and the KB-sync pods have a limit of 3Gi (#425); Qdrant's `emptyDir`s hold nothing by default, so a smaller bound is enough for a runaway and a user who takes snapshots sets their own. The request is what the scheduler reserves on the node, and under node pressure the kubelet evicts first the Pods whose usage exceeds their requests (the node-pressure eviction documentation). 512Mi covers the logs and one snapshot of a 5,000-point knowledge base (294 MiB). Neither number is a measured need of the real knowledge base, which was not measured: they are a proposal for the owner to accept or change (see "Decision needed").

**D2. The key stays `qdrant.resources`, set in the parent chart's `values.yaml`.** It is the subchart's own key, so there is nothing new to learn. Helm merges the parent's map into the subchart's empty default key by key, so `--set qdrant.resources.limits.memory=2Gi` adds a memory limit beside the default and keeps the storage keys, and `null` removes one.

**D3. The test Pod and the per-volume `sizeLimit` are accepted gaps.** No value reaches them, a patch would not survive `helm dependency update`, a replacement is a different change, and the test Pod exists only while someone runs `helm test`. They stay listed exactly in the test, each with its reason, so a new bare pod, a new `emptyDir` or a fix to either fails the test until its entry is changed.

**D4. What the test file changes.** It keeps three lists. The bare pods (the test Pod and its container) and the `emptyDir`s with no `sizeLimit` (the two) are unchanged, because the property they list, a `securityContext` or a per-volume `sizeLimit`, is still missing. The containers that mount an `emptyDir` with no ephemeral storage lose their one entry, the `qdrant` container, which the default closes. New tests pin the default, show that a value changes it key by key and can remove it, and check that every `emptyDir` with no `sizeLimit` sits in a Pod whose containers' limits add up to a bound, so a later change that drops the default fails there and not only in the list.

**D5. The documentation says what the limit counts and what happens at it.** The deployment guide gets the default, the Pod-level reading with its source, the eviction message, the measured snapshot sizes and how to change the limit, and its "Not covered" paragraph names the two remaining gaps with their reasons.

## Risks / Trade-offs

- [A Qdrant pod whose logs and `emptyDir`s pass 2Gi is evicted ("Pod ephemeral local storage usage exceeds the total limit of containers 2Gi."), and a snapshot in `qdrant-snapshots` is lost with it, as it is lost at any pod replacement] → The data volume is not counted and is untouched, and the StatefulSet starts a new pod. By default nothing writes a snapshot. Someone who takes snapshots raises `qdrant.resources.limits.ephemeral-storage` or sets `qdrant.snapshotPersistence.enabled=true`, and the deployment guide says so with the measured sizes. The eviction was not provoked: no cluster was used.
- [The limit is not a quota: the kubelet scans on a schedule, so usage can pass it before the Pod is evicted] → Stated in the guide. It bounds a runaway; it does not stop one write.
- [A cluster whose kubelet does not measure local ephemeral storage ignores the limit] → The `emptyDir`s are then unbounded as before, so the change is no worse than `main`; the node's own disk-pressure taint still applies (the Kubernetes documentation).
- [A sidecar added with `qdrant.sidecarContainers` that has its own `ephemeral-storage` limit adds to the Pod's total, which loosens the bound] → Stated in the guide: a sidecar's limit adds to the Pod's.
- [The upgrade restarts the Qdrant pod once: `resources` is part of the pod template, and the subchart's default is one replica] → The knowledge base is unavailable while the pod restarts, as for any change to that StatefulSet's template; the data volume stays. Rolling back restarts it again.
- [`helm upgrade --reuse-values` keeps the old release's values, so `qdrant.resources` stays empty there] → Stated in the guide, with the existing advice (`--reset-then-reuse-values`, or pass the values file again). Reasoned from how the other keys behave; not run as an upgrade.
- [512Mi is requested from the node's allocatable ephemeral storage, so a node with less free cannot schedule the pod] → Low: the request is small. `qdrant.resources.requests.ephemeral-storage` changes it.
- [The numbers are not measured on the real knowledge base] → They rest on the measurement above and on the Kubernetes behaviour, and they are the owner's to accept (below).

## Migration Plan

`helm upgrade` (with `--reset-then-reuse-values` or the values file passed again, as above) adds `resources` to the Qdrant StatefulSet's pod template, which rolls the pod once. There is no data migration. To roll back, `helm rollback`, or set `qdrant.resources.requests` and `qdrant.resources.limits` to `null`; either restarts the pod again.

## Decision needed

**Question:** accept the Qdrant storage defaults and the two remaining gaps as proposed, or choose differently?

- **Recommended (what this change does):** `qdrant.resources` gets `ephemeral-storage` request **512Mi** and limit **2Gi** by default; the vendored subchart stays unpatched and its test Pod and per-volume `sizeLimit` stay as documented, accepted gaps; snapshots stay in the `emptyDir`.
- **Alternative:** the same, with `qdrant.snapshotPersistence.enabled: true` as well. Effect: a 10Gi PersistentVolumeClaim per replica, snapshots move to it, and an existing release cannot take it in place (the StatefulSet must be recreated).
- **Alternative:** other numbers. Effect: 2Gi holds one snapshot of about 200,000 chunks; a larger limit holds a larger knowledge base's snapshot, at the cost of more node disk the pod may use before it is evicted.
- **Alternative:** patch or replace the subchart to close gap 1. Effect: it needs a patch that survives `helm dependency update` or a chart-owned StatefulSet; outside this issue.

**The numbers the owner is asked to accept:** request 512Mi and limit 2Gi (D1), and the gaps in D3.
