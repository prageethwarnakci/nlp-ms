## ADDED Requirements

### Requirement: Kyverno is reported as not installed only when the cluster says the CRD does not exist
The `version` tool SHALL report `system.kyverno` as `{ installed: false, policyGenerationReady: false, reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed' }` if and only if its read of the CustomResourceDefinition `clusterpolicies.kyverno.io`, made with the plugin's `kubectl_get_resource_json`, ends with kubectl's `NotFound` answer for that CRD. The answer is recognised by kubectl's own line `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not found`, at the start of a line of the failure's text. A NotFound frame that names anything else is not this answer: not the generic `Error from server (NotFound): the server could not find the requested resource` that kubectl prints when its requests reach a server that is not the API server and that answers 404, and not a NotFound for another object. After this answer the tool SHALL NOT read the Kyverno Deployment or the webhook configuration.

#### Scenario: The CRD does not exist
- **WHEN** the plugin answers the read of the CRD with a nested failure whose text has a line that starts `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not found`
- **THEN** `system.kyverno` is exactly `{ installed: false, policyGenerationReady: false, reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed' }` and the plugin has been called once

#### Scenario: The CRD's NotFound line in the middle of a line is not NotFound
- **WHEN** the text of a nested failure holds that NotFound line only after other text on the same line
- **THEN** the read is reported as unknown with the kind `KUBECTL_ERROR`, and not as not installed

#### Scenario: A NotFound that does not name the CRD is not a NotFound for the CRD
- **WHEN** the text of a nested failure has a line that starts `Error from server (NotFound): the server could not find the requested resource`, or a NotFound line for another object such as `customresourcedefinitions.apiextensions.k8s.io "other.example.com" not found`
- **THEN** the read is reported as unknown with the kind `KUBECTL_ERROR`, and not as not installed

### Requirement: Any other failed read of the CRD is reported as unknown, with the kind of the failure
When the read of the CRD fails and the answer is not `NotFound` for that CRD, the `version` tool SHALL report `system.kyverno` as `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno CRD failed (<KIND>)' }`, with no `reason`, and no text of the form "is not installed" in `system.kyverno`. `<KIND>` SHALL be exactly one of:
- `FORBIDDEN`: a nested failure whose text has a line that starts `Error from server (Forbidden)`.
- `KUBECTL_ERROR`: any other nested failure, that is kubectl's own timeout, an API server that cannot be reached, a missing kubectl binary, output that cannot be read, another reason of kubectl's frame, a NotFound that does not name the CRD, a failure with no frame.
- `PLUGIN_NOT_AVAILABLE`, `UNKNOWN_TOOL` or `TOOL_EXECUTION_FAILED`: the call came back with `success: false` and that `error.code` (the first is the plugin manager's, the other two are the plugin's).
- `PLUGIN_ERROR`: the call came back with `success: false` and any other `error.code`, or none.

After such a failure the tool SHALL NOT read the Kyverno Deployment or the webhook configuration. `summary.kyvernoPolicyGeneration` SHALL be `not-ready` and `summary.capabilities` SHALL NOT hold `kyverno-policy-generation`, as for every state that is not ready.

#### Scenario: The read is forbidden
- **WHEN** the plugin answers the read of the CRD with a nested failure whose text has a line `Error from server (Forbidden): ... User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource ...`
- **THEN** `system.kyverno` is exactly `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno CRD failed (FORBIDDEN)' }` and the plugin has been called once

#### Scenario: kubectl's own timeout
- **WHEN** the plugin answers with a nested failure whose text is `Command failed: kubectl get crd/clusterpolicies.kyverno.io -o json` and nothing else
- **THEN** `system.kyverno.error` is `Kyverno status unknown: the read of the Kyverno CRD failed (KUBECTL_ERROR)` and there is no `reason`

#### Scenario: Another failure of kubectl
- **WHEN** the nested failure's text is an answer of another reason (`Error from server (ServiceUnavailable): ...`), an unreachable API server (`Unable to connect to the server: dial tcp ...: i/o timeout`), a missing binary (`kubectl binary not found. ...`) or a text with no frame
- **THEN** `system.kyverno.error` ends `(KUBECTL_ERROR)`

#### Scenario: A failure of the plugin call
- **WHEN** the call comes back with `success: false` and `error.code` `PLUGIN_NOT_AVAILABLE`, `UNKNOWN_TOOL` or `TOOL_EXECUTION_FAILED`
- **THEN** `system.kyverno.error` ends with that code in parentheses

#### Scenario: A code that the tool does not list
- **WHEN** the call comes back with `success: false` and `error.code` `SOMETHING_NEW`, or with no `error`
- **THEN** `system.kyverno.error` ends `(PLUGIN_ERROR)` and the code is not echoed

#### Scenario: The summary does not say not installed
- **WHEN** the read of the CRD fails with any kind above
- **THEN** the serialized `system.kyverno` holds no text "not installed" and `summary.kyvernoPolicyGeneration` is `not-ready`

### Requirement: No text of a failure that the plugin answered reaches the result or a log
For a read of the CRD that comes back with a failure (an outer or a nested `success: false`), the `version` tool SHALL NOT put any text, name, URL or credential of the failure into its result or into a log: the kind of an unknown state is chosen from the closed list above, and the only matches on text are kubectl's NotFound line for the CRD and kubectl's `Error from server (Forbidden)` frame, each at the start of a line. A text that does not match is `KUBECTL_ERROR`, and the matches SHALL NOT turn an unclear text into "not installed". A call that raises is the exception, and the next requirement states it.

#### Scenario: A failure's text with a credential, a URL and an identity
- **WHEN** a nested failure's text holds `https://user:secret@api.example:6443`, a ServiceAccount name and the CRD's name, and a line `Error from server (Forbidden)`
- **THEN** the serialized result holds none of them and ends `(FORBIDDEN)`

### Requirement: A call that raises is reported as before
When the plugin call itself raises (the plugin cannot be reached, its request fails, returns an HTTP error or times out), the `version` tool SHALL report `system.kyverno` as `{ installed: false, policyGenerationReady: false, error: 'Kyverno detection via plugin failed: <text>' }` with no `reason`, where `<text>` is bounded to one line of at most 500 characters and has credential-shaped content redacted, as every diagnostic text of the tool is (GitHub #385). The redaction is best-effort, so this is the one state in which text of a failure can reach the result.

#### Scenario: The plugin request times out
- **WHEN** the call rejects with `Plugin request timed out after 300000ms`
- **THEN** `system.kyverno` is `{ installed: false, policyGenerationReady: false, error: 'Kyverno detection via plugin failed: Plugin request timed out after 300000ms' }`, which does not say not installed

### Requirement: The Kyverno result keeps its shape
The `kyverno` object of the `version` tool's result SHALL hold no key other than `installed`, `version`, `webhookReady`, `policyGenerationReady`, `error` and `reason`, and `summary.kyvernoPolicyGeneration` SHALL be `ready` or `not-ready`. `error` set with no `reason` means the tool does not know whether Kyverno is installed; `reason` means the tool determined the state.

#### Scenario: Every failure state of the CRD read
- **WHEN** the read of the CRD ends NotFound, Forbidden, with a kubectl failure or with a plugin failure
- **THEN** the keys of `system.kyverno` are among the six above, and `reason` is present only for NotFound
