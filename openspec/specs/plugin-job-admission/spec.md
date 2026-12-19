# plugin-job-admission Specification

## Purpose
Limits which Jobs the cluster accepts from the ServiceAccount of the agentic-tools plugin to the knowledge ingestion Job, so that the `create` on Jobs which the server needs cannot be used to run another pod with the release namespace's ServiceAccounts, Secrets or ConfigMaps.

## Requirements

### Requirement: The knowledge ingestion Job is admitted
With the policy rendered, the cluster SHALL admit the Job that the server builds for a knowledge ingest under the same release values, whatever URI, content and metadata the caller of the ingest sent.

#### Scenario: An ingest on a default install
- **WHEN** a document is ingested on an install with the policy on
- **THEN** the Job is created, its pod runs and the ingest succeeds

#### Scenario: Caller text that looks like a variable reference
- **WHEN** the ingested content holds `$(OPENAI_API_KEY)` or another `$(NAME)`
- **THEN** the Job is admitted, and no Secret value reaches the content

#### Scenario: Plugin authentication on or off
- **WHEN** a document is ingested with plugin authentication on, so the Job reads the worker token from its Secret key, or off, so the Job has no token entry
- **THEN** the Job is admitted

#### Scenario: A literal provider key that holds `$(`
- **WHEN** the server's own provider key, which the Job carries as a literal, holds `$(` and Kubernetes, reading it from the left, would put the value of no earlier Secret-backed entry into it: the `$` is escaped as `$$`, the `$(` is not closed, or the name up to the first `)` is not such an entry's (a later entry, `$(OPENAI_$$API_KEY)`, `$(x$(OPENAI_API_KEY)`)
- **THEN** the Job is admitted

#### Scenario: Chart values that change the Job
- **WHEN** the release sets values that change what the server puts in the Job (image, ServiceAccount, security contexts, corporate CA, Secret names and keys, embeddings settings, plugin URL), through chart values or a literal `extraEnv` entry
- **THEN** the Job the server builds is still admitted

### Requirement: The Job holds a provider key by reference
The server SHALL put `AI_PROVIDER_KEY` and `GENERATIVE_AI_PROVIDER_KEY` on the Job as a `secretKeyRef` to the Secret and key it reads that variable from itself, with no value, and the policy SHALL refuse anything else under that name. A key the server does not read from a Secret MAY be copied as a literal.

#### Scenario: A key from a Secret
- **WHEN** the server reads a provider key from the chart's Secret, from a Secret the operator created under the same name, or through a `valueFrom.secretKeyRef` in `extraEnv`
- **THEN** the Job refers to that Secret and key, holds no value of it, and is admitted

#### Scenario: An optional reference whose Secret is missing
- **WHEN** `extraEnv` gives a provider key through an `optional` reference to a Secret that does not exist
- **THEN** the server still reads an earlier entry of the name, and the Job refers to the last one and gets no value

#### Scenario: An optional source that is not a Secret
- **WHEN** `extraEnv` gives a provider key through an `optional` ConfigMap reference after a Secret reference, the chart's own included
- **THEN** the Job refers to that Secret and holds no literal

#### Scenario: A literal that expands another variable
- **WHEN** `extraEnv` gives a provider key as a literal holding `$(NAME)`
- **THEN** the Job holds a `secretKeyRef`, to the Secret named before it or to the chart's own key, and no literal

#### Scenario: A literal or another reference in its place
- **WHEN** the account creates a Job that gives such a key as a literal, reads another Secret or key under it, or leaves it out
- **THEN** the create is refused

#### Scenario: A key given as a literal value
- **WHEN** `extraEnv` gives a provider key as a literal `value`
- **THEN** the Job carries that literal, as the server's pod spec does, and is admitted unless Kubernetes would copy a Secret's value into it

### Requirement: Any other Job from the plugin's account is refused
The cluster SHALL refuse a create or an update of a `batch` Job by the plugin's ServiceAccount, in any namespace, unless the Job has the shape of the release's knowledge ingestion Job. A field, env entry, volume, volume mount, label or annotation on the pod that the ingestion Job does not have and Kubernetes does not add by itself SHALL make the Job refused.

#### Scenario: Another ServiceAccount
- **WHEN** the account creates a Job whose pod runs as another ServiceAccount, or names none
- **THEN** the create is refused

#### Scenario: A mounted Secret or ConfigMap
- **WHEN** the account creates a Job that mounts a Secret, or a ConfigMap other than the configured corporate CA and, with plugin TLS on, the configured plugin CA bundle, or loads one with `envFrom`
- **THEN** the create is refused

#### Scenario: A Secret key the Job does not use
- **WHEN** the account creates a Job with a `secretKeyRef` to another Secret or key, or under another env name
- **THEN** the create is refused

#### Scenario: Env that redirects or expands credentials
- **WHEN** the account creates a Job that changes an endpoint value, adds a variable such as `NODE_OPTIONS`, repeats a name, or reorders entries so that caller text follows a Secret-backed entry
- **THEN** the create is refused

#### Scenario: A literal entry that expands an earlier Secret-backed one
- **WHEN** the account creates a Job with a literal key entry in which Kubernetes would read a reference `$(NAME)` (`$$$(NAME)` included) to an entry before it that the release reads from a Secret
- **THEN** the create is refused, and the message names the literal entry

#### Scenario: Another credential as the plugin token
- **WHEN** the account creates a Job whose plugins configuration names another variable as the plugin token, or whose token entry reads another Secret key, is missing, or is present with plugin authentication off
- **THEN** the create is refused

#### Scenario: Other code in the pod
- **WHEN** the account creates a Job with another image, command, arguments or working directory, a second container, an init container, a lifecycle hook or a probe
- **THEN** the create is refused

#### Scenario: A token or host access
- **WHEN** the account creates a Job that mounts a ServiceAccount token, is privileged, uses a host path or a host namespace, or loosens the security context
- **THEN** the create is refused

#### Scenario: Labels that capture traffic
- **WHEN** the account creates a Job whose pod has a label that a Service of the release selects
- **THEN** the create is refused

### Requirement: Other identities are not restricted
The policy SHALL NOT refuse a Job created by any identity other than the plugin's ServiceAccount of this release.

#### Scenario: An operator or a CronJob
- **WHEN** an administrator, the CronJob controller or another ServiceAccount creates a Job of any shape
- **THEN** the policy does not refuse it

### Requirement: When the policy is rendered
The chart SHALL render the policy and its binding when `serviceAccount.jobAdmissionPolicy.enabled` is true, unset or null, unless the chart itself binds the account to the wildcard ClusterRole (`serviceAccount.create` and `serviceAccount.wildcardClusterRole` both true). A value that is not a boolean SHALL fail the render and name the key.

#### Scenario: A default install
- **WHEN** the chart is rendered with default values
- **THEN** it holds one `ValidatingAdmissionPolicy` and one `ValidatingAdmissionPolicyBinding` that denies, both named for the release and its namespace

#### Scenario: Turned off
- **WHEN** the value is false
- **THEN** neither object is rendered

#### Scenario: The wildcard role
- **WHEN** the chart creates the account and `serviceAccount.wildcardClusterRole` is true
- **THEN** neither object is rendered

#### Scenario: An operator's own account
- **WHEN** `serviceAccount.create` is false
- **THEN** the policy is rendered and applies to the account the plugin runs as

### Requirement: A cluster without the API is refused loudly
The chart SHALL NOT silently install without the restriction. When the policy would be rendered and the cluster is older than Kubernetes 1.30, the render SHALL fail and name the value that turns the policy off.

#### Scenario: An older cluster
- **WHEN** the chart is installed with default values on Kubernetes 1.29
- **THEN** the install fails with a message that names `serviceAccount.jobAdmissionPolicy.enabled`

#### Scenario: An env value the chart cannot read
- **WHEN** `extraEnv` sets a variable whose value the policy has to know through `valueFrom` or a `$(NAME)` expansion, and the policy would be rendered
- **THEN** the render fails and names the variable

#### Scenario: A token key without a Secret name
- **WHEN** the worker has a token key name and `KNOWLEDGE_INGESTION_SECRET_NAME` is blank, so the server can build no Job, and the policy would be rendered
- **THEN** the render fails and names both variables
