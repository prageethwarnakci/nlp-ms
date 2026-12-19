## ADDED Requirements

### Requirement: A failed read of the Kyverno Deployment or webhook configuration is not ready only when the cluster says it does not exist
After the CRD is found, the `version` tool reads the Deployment `kyverno-admission-controller` (namespace `kyverno`) and then the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg`, with the plugin's `kubectl_get_resource_json`. A read that fails with NotFound for that object SHALL be reported as it was before: `installed: true`, `policyGenerationReady: false` and a `reason` of `Kyverno deployment is not ready`, `Kyverno admission webhook is not ready` or `Kyverno deployment and admission webhook are not ready`. Any other failed read of either object SHALL be reported as `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno <READ> failed (<KIND>)' }`, with no `reason`, no `version` and no `webhookReady`, where `<READ>` is `Deployment` or `webhook configuration` and `<KIND>` is one of the closed list of the requirement above. The tool SHALL NOT read the webhook configuration after an unknown Deployment, and a status that is unknown for either read SHALL be unknown whatever the other read answered.

The kind is chosen from the `errorKind` that the plugin sends in the nested failure (GitHub #691) when it is `NotFound`, `Forbidden`, `Timeout` or `Other`, and it wins over the text: `NotFound` is not ready, `Forbidden` is `FORBIDDEN`, and `Timeout` and `Other` are `KUBECTL_ERROR`. When `errorKind` is absent or is not one of the four (an older plugin), the kind is chosen from the text as for the CRD: kubectl's NotFound line for that object (`Error from server (NotFound): deployments.apps "kyverno-admission-controller" not found`, or `Error from server (NotFound): validatingwebhookconfigurations.admissionregistration.k8s.io "kyverno-resource-validating-webhook-cfg" not found`) at the start of a line is not ready, a line that starts `Error from server (Forbidden)` is `FORBIDDEN`, and any other text is `KUBECTL_ERROR`. The read of the CRD does not use `errorKind`: a NotFound reason does not say which object is missing, and the generic NotFound of a server that is not the API server carries the same reason. For the Deployment and the webhook configuration the `errorKind` `NotFound` is accepted on the assumption that the CRD read before it was answered by the API server; if that changed between the two calls, a generic NotFound would read as not ready. `summary.kyvernoPolicyGeneration` SHALL be `not-ready` and `summary.capabilities` SHALL NOT hold `kyverno-policy-generation` for an unknown status, as for every state that is not ready.

#### Scenario: The Deployment does not exist
- **WHEN** the nested failure of the Deployment read has `errorKind` `NotFound`, or no `errorKind` and a text with a line that starts `Error from server (NotFound): deployments.apps "kyverno-admission-controller" not found`
- **THEN** `system.kyverno.reason` is `Kyverno deployment is not ready`, and the webhook configuration has been read

#### Scenario: The Deployment read is forbidden
- **WHEN** the nested failure of the Deployment read has `errorKind` `Forbidden`, or no `errorKind` and a text with a line that starts `Error from server (Forbidden)`
- **THEN** `system.kyverno` is exactly `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno Deployment failed (FORBIDDEN)' }` and the webhook configuration has not been read

#### Scenario: kubectl's own timeout or another failure
- **WHEN** the nested failure has `errorKind` `Timeout` or `Other`, or no `errorKind` and a text with no NotFound line for the object and no Forbidden frame (kubectl's own timeout, a NotFound that names no object or another object, no frame)
- **THEN** `system.kyverno.error` ends `(KUBECTL_ERROR)`, there is no `reason`, and `errorKind` `Other` is not read as NotFound even when the text holds the object's NotFound line

#### Scenario: The webhook configuration read fails after the Deployment was found
- **WHEN** the Deployment is ready and the webhook configuration read fails with any answer but NotFound
- **THEN** `system.kyverno.error` is `Kyverno status unknown: the read of the Kyverno webhook configuration failed (<KIND>)`, and there is no `version`, `webhookReady` or `reason`

#### Scenario: A failure of the plugin call
- **WHEN** the read of the Deployment or of the webhook configuration comes back with `success: false` and an `error.code`
- **THEN** the kind is that code when it is `PLUGIN_NOT_AVAILABLE`, `UNKNOWN_TOOL` or `TOOL_EXECUTION_FAILED`, and `PLUGIN_ERROR` otherwise, as for the CRD
