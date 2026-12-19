## Context

Checked on a real cluster (Kind, Kubernetes 1.36.1) with chart 3.10.0:

- CRDs: `clusterpolicies.kyverno.io` is served (`v1` and `v2beta1`, both deprecated), next to the `policies.kyverno.io` types.
- `kyverno-resource-validating-webhook-cfg` exists with no policy applied; the Deployment is `kyverno-admission-controller`, image tag `v1.20.0`.
- Creating or changing a `kyverno.io` policy is refused by Kyverno's own webhook. Reading, listing and deleting work.
- The chart refuses an install or upgrade while such objects exist, once when it renders (a `lookup`) and again in a `pre-install,pre-upgrade` hook Job.
- The admission controller's resource requests are those of 3.8.2, so the runner's headroom figures stand.

## Decisions

### D1: Keep detecting Kyverno by `clusterpolicies.kyverno.io`

The CRD is in every release from the old ones to 1.20 with the chart's default values, so one read and one named `get` rule cover them all. Alternative: read `validatingpolicies.policies.kyverno.io` too when the first is absent. It costs a second rule in the ClusterRole and a second read, and it helps only an install that turns the legacy CRD off (`crds.groups.kyverno.clusterpolicies=false`) or a later Kyverno that drops it. Neither is installed by this repository. Recorded as a known limitation.

### D2: Leave the chart's refusal on

`upgrade.acknowledgeLegacyPoliciesNotEnforced=true` would let the upgrade through, and every `kyverno.io` policy on the cluster would stop being enforced with no error. A failed setup step with the chart's own message is the safe outcome. The script adds no message and no migration of its own: the chart's message names the check, and `docs/dev/dev-environment.md` gives the order (apply the replacements on the old release, delete the old objects, run the step again), so enforcement has no gap.

### D3: No downgrade, as before

The guard of `2026-12-17-fix-nlp-setup-clean-checkout` stays, with the new number.

## Risks / Trade-offs

- [A developer's cluster has its own `kyverno.io` policies, and `./nlp.nu setup` now stops at the Kyverno step] → the documented order above; a new cluster.
- [Kyverno removes the `kyverno.io` CRDs in a later release, and `version` reports "not installed"] → `version.test.ts` asserts `installed: true` against the pinned chart, so a later raise of the pin fails in CI before it merges.
- [Reverting this change does not downgrade an upgraded cluster; the old script refuses the newer release] → dev and test clusters only; delete the release or the cluster.

- [A request matched by a policy arrives while the upgrade restarts the single admission controller replica] → measured over three upgrades, 30446 forbidden requests sent without pause: none admitted, 14 refused with `failed calling webhook` (fail closed). The caller sends it again.

## Migration

None for the product. For a dev cluster: see D2. Integration clusters are new on every run.
