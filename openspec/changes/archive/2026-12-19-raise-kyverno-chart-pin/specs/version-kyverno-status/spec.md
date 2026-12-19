## ADDED Requirements

### Requirement: An installed Kyverno is reported on the pinned release and on one with only the `kyverno.io` CRDs
The `version` tool SHALL decide whether Kyverno is installed by the CustomResourceDefinition `clusterpolicies.kyverno.io`, which the pinned release (1.20) still serves and which releases that have no `policies.kyverno.io` types serve. With the admission controller ready and `kyverno-resource-validating-webhook-cfg` present it SHALL report `installed: true`, `webhookReady: true`, `policyGenerationReady: true` and the version of the admission controller's image.

#### Scenario: The pinned release
- **WHEN** the tool runs on a cluster with chart 3.10.0
- **THEN** `system.kyverno` is `{ installed: true, version: '1.20.0', webhookReady: true, policyGenerationReady: true }`

#### Scenario: A release with only the `kyverno.io` CRDs
- **WHEN** the tool runs on a cluster with a Kyverno that has no CustomResourceDefinition of the group `policies.kyverno.io`
- **THEN** `system.kyverno` reports it installed and ready, with its version
