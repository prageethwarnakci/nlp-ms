## Why

Kind creates Kubernetes 1.36.1 here, and both installers pin Kyverno chart 3.8.2 (Kyverno v1.18.2), whose documentation lists Kubernetes 1.33 to 1.35 (GitHub #608). v1.20 (chart 3.10.0) is the first release that lists 1.36 (v1.34 to v1.37; v1.19 still stops at 1.35). The pin was held because 1.20 refuses `kyverno.io/v1 ClusterPolicy`, which `examples/policies` then held. PR #798 moved those to `ValidatingPolicy`, which meets the owner's condition of 2026-12-17 for raising it.

## What Changes

- `scripts/kyverno.nu` (`./nlp.nu apply kyverno`, which `./nlp.nu setup` runs) and `tests/integration/infrastructure/run-integration-tests.sh` install chart 3.10.0 instead of 3.8.2.
- **A dev cluster that holds `kyverno.io` policy objects is no longer upgraded.** Chart 3.10.0 refuses to install or upgrade over them, and neither installer switches that off: the step fails, and the installed release keeps enforcing them until they are migrated or deleted.
- `version.test.ts` expects the Kyverno version 1.20.0, so a run that did not install the new chart fails.
- Nothing changes in `src/` or in the chart. Kyverno 1.20 still serves the `clusterpolicies.kyverno.io` CRD (deprecated), still creates `kyverno-resource-validating-webhook-cfg` and keeps the Deployment's name, which is all that the `version` tool reads.

Not changed: Helm (the owner keeps 3.20.2), ingress-nginx (planned separately), `prompts/kyverno-generation.md`.

## Capabilities

### New Capabilities

- `kyverno-dev-install`: which Kyverno the repository installs in its dev and test clusters, and what happens to a release and to the policies that are already there.

### Modified Capabilities

- `version-kyverno-status`: adds that an installed Kyverno is reported as such on the pinned release and on a release that has only the `kyverno.io` CRDs.

## Impact

`scripts/kyverno.nu`, the integration runner, `tests/unit/scripts/nlp-nu-main-setup.test.ts`, `tests/integration/tools/version.test.ts`, `docs/dev/dev-environment.md`, one changelog fragment. No MCP tool schema, REST shape, chart value, RBAC rule or runtime dependency changes. Issue #608 stays open for Helm and ingress-nginx.
