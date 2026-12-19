# kyverno-dev-install Specification

## Purpose
Defines which Kyverno chart this repository installs in its dev and test clusters (`./nlp.nu apply kyverno` and the integration runner), and what happens to a release and to the policies that are already there: never downgraded, never upgraded past a `kyverno.io` policy that would then go unenforced, and the sample policies keep their verdicts (GitHub issue #608).

## Requirements

### Requirement: Both installers pin one Kyverno chart that supports the clusters' Kubernetes
`scripts/kyverno.nu` (`./nlp.nu apply kyverno`, which `./nlp.nu setup` runs) and the integration runner SHALL install the Kyverno chart at the same exact version, `3.10.0` (Kyverno v1.20.0), a release whose documentation lists Kubernetes 1.36.

#### Scenario: The two installers agree
- **WHEN** either installer installs Kyverno
- **THEN** its `helm upgrade --install` call carries `--version 3.10.0`

### Requirement: An installed release is upgraded and never downgraded
`./nlp.nu apply kyverno` SHALL upgrade a release whose chart version is not newer than the pinned one, comparing the parts as numbers. When the installed chart is newer it SHALL fail with a message that names both versions and SHALL change nothing.

#### Scenario: An older release
- **WHEN** chart 3.9.2 is installed and holds no `kyverno.io` policy object
- **THEN** the step upgrades it

#### Scenario: A newer release
- **WHEN** chart 3.10.1 is installed
- **THEN** the step fails, names 3.10.1 and runs no `helm upgrade`

### Requirement: An upgrade never silently ends the enforcement of a `kyverno.io` policy
Neither installer SHALL set `upgrade.acknowledgeLegacyPoliciesNotEnforced` or `upgrade.legacyPolicyCheck`. While the cluster holds a `kyverno.io` policy object, the step SHALL fail because the chart refuses, and the installed release SHALL stay and go on enforcing that policy.

#### Scenario: Old sample policies are still on the cluster
- **WHEN** chart 3.8.2 is installed with the earlier `kyverno.io/v1 ClusterPolicy` sample policies and `./nlp.nu apply kyverno` runs
- **THEN** it fails, the release is still 3.8.2, and a request that the policies denied is still denied

#### Scenario: After the policies were moved
- **WHEN** the `ValidatingPolicy` sample policies are applied, the `ClusterPolicy` objects are deleted and the step runs again
- **THEN** it upgrades the release to 3.10.0

### Requirement: The sample policies keep their admission verdicts on the pinned release
The policies of `examples/policies` SHALL admit and deny, on the pinned release, the requests that they admit and deny on chart 3.8.2.

#### Scenario: A denied request stays denied
- **WHEN** a Pod with the image `nginx:latest`, an upbound database in a wrong region, or an `SQL` with a composition of no listed cloud is created in `a-team`
- **THEN** admission denies it

#### Scenario: A request outside the policies' namespaces
- **WHEN** the same object is created in `default`
- **THEN** admission allows it
