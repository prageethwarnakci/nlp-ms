# chart-service-account-rbac Specification

## Purpose

Defines what the Helm chart lets its ServiceAccount do in the cluster: the namespaced and cluster-level rules it grants by default, the opt-in value that restores the old wildcard grant, and the cases in which the chart renders no RBAC. It limits what the chart grants the agentic-tools plugin's account to a few namespaced rules and four named reads that cover the server's own Kubernetes calls (the cluster's built-in roles add discovery and self-review for every authenticated account); the reach that creating a Job gives inside the release namespace is not limited by these rules; by default the admission policy of the `plugin-job-admission` specification (GitHub issue #659) restricts which Jobs the account can create.

## Requirements

### Requirement: The default rules contain no wildcard
With the chart's default values, no Role and no ClusterRole that the chart renders SHALL contain a rule that has `*` in `apiGroups`, `resources`, `verbs` or `nonResourceURLs`.

#### Scenario: A default install
- **WHEN** the chart is rendered with its default values (`serviceAccount.create=true`)
- **THEN** no rule of any rendered Role or ClusterRole has `*` in any of those four fields

### Requirement: A Role in the release namespace covers the knowledge ingestion Job
With `serviceAccount.create=true` and the opt-in wildcard off, the chart SHALL render a Role and a RoleBinding in the release namespace. The RoleBinding SHALL bind the Role to the chart's ServiceAccount in that namespace. The Role SHALL grant exactly these rules and nothing else: `get`, `create` and `delete` on `jobs` in the `batch` group; `get` and `list` on `pods`; `get` on `pods/log`. In particular it SHALL NOT grant `patch`, `update`, `list`, `watch` or `deletecollection` on `jobs`, and SHALL NOT grant `create`, `delete`, `update`, `patch` or `watch` on `pods`.

#### Scenario: A default install
- **WHEN** the chart is rendered with its default values for release namespace `nlp-ms`
- **THEN** the Role and the RoleBinding are in namespace `nlp-ms`, the RoleBinding's subject is the chart's ServiceAccount in `nlp-ms`, and the Role's rules are exactly the three listed

#### Scenario: Another release namespace
- **WHEN** the chart is rendered for release namespace `other`
- **THEN** the Role and the RoleBinding are in `other` and the subject's namespace is `other`

#### Scenario: A renamed ServiceAccount
- **WHEN** `serviceAccount.name` is set to `custom-sa` with `serviceAccount.create=true`
- **THEN** the ServiceAccount is named `custom-sa`, the RoleBinding's and the ClusterRoleBinding's subject is `custom-sa`, and the Role and the ClusterRole keep the chart's full name

### Requirement: The ClusterRole grants only `get` of four named objects
With `serviceAccount.create=true` and the opt-in wildcard off, the ClusterRole that the chart renders (its name unchanged) SHALL contain exactly four rules, each with the single verb `get` and with `resourceNames`: the CustomResourceDefinition `clusterpolicies.kyverno.io`; the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg`; the Deployment `kyverno-admission-controller`; the Namespace `kube-system`. It SHALL contain no rule with `nonResourceURLs`. The ClusterRoleBinding SHALL still bind it to the chart's ServiceAccount.

#### Scenario: A default install
- **WHEN** the chart is rendered with its default values
- **THEN** the ClusterRole has these four rules and no other, none with a verb other than `get`, and none without `resourceNames`

#### Scenario: Discovery needs no rule
- **WHEN** the chart is rendered with its default values
- **THEN** no rendered rule names `nonResourceURLs`, because the API server's `system:discovery` role already gives every authenticated account `/api`, `/apis`, `/openapi` and `/version`

### Requirement: Secrets, execution, tokens and RBAC objects are not granted by default
With the chart's default values, the rendered rules SHALL NOT grant any verb on `secrets`, `configmaps`, `serviceaccounts` (including `serviceaccounts/token`), `pods/exec`, `pods/attach`, `pods/portforward`, `pods/ephemeralcontainers`, `roles`, `rolebindings`, `clusterroles`, `clusterrolebindings` or `nodes`, SHALL NOT grant `bind`, `escalate` or `impersonate`, and SHALL NOT grant `list` or `watch` on `namespaces`. On a running cluster where the only bindings for the account are the chart's and the cluster's built-in ones, the chart's ServiceAccount SHALL be refused every such request; a RoleBinding or ClusterRoleBinding that someone else adds for the account can grant them.

#### Scenario: Rendered rules
- **WHEN** the chart is rendered with its default values
- **THEN** no rule of any rendered Role or ClusterRole names any of the listed resources, verbs or subresources

#### Scenario: A live check
- **WHEN** the chart is installed with its default values and the plugin pod's account asks the API server `can-i` for `get secrets` in the release namespace, for `create` on the `token` subresource of `serviceaccounts` in `kube-system`, for `create` on the `exec` subresource of `pods` in the release namespace, and for `list pods` in another namespace (with `kubectl auth can-i` a subresource goes in `--subresource`, as in `kubectl auth can-i create pods --subresource=exec`: `kubectl auth can-i create pods/exec` asks about a pod named `exec`)
- **THEN** every answer is no

#### Scenario: A caller of the plugin
- **WHEN** a caller of the plugin's `kubectl_get_resource_json` asks for a Secret in the release namespace
- **THEN** the tool reports a failure that carries the API server's `Forbidden` error

### Requirement: Every Kubernetes call the server makes is permitted by the default rules
In a release installed with the chart's default values, every Kubernetes call that the server makes through the plugin (the twelve call sites S1 to S12 of the survey table in this change's `design.md`) SHALL be answered by the API server without a `Forbidden` error. These are the knowledge ingestion Job's `apply`, `get`, `list`, `logs` and `delete` in the release namespace; the `version` tool's `/version` request and its `get` of the Kyverno CRD, validating webhook configuration and admission controller; and the telemetry client's `get` of the Namespace `kube-system`.

#### Scenario: A knowledge ingest
- **WHEN** a document is ingested in Job mode in a release installed with default values
- **THEN** the Job is created, its status and pods are read, its log is read and, on a timeout or a failed status query, the Job is deleted, and no call is answered `Forbidden`

#### Scenario: The version tool
- **WHEN** the `version` tool runs in a release installed with default values on a cluster where Kyverno is installed
- **THEN** it reports the Kubernetes version as connected and Kyverno as installed with its webhook and policy generation ready

#### Scenario: Opt-in telemetry
- **WHEN** telemetry is enabled with a PostHog host and key in a release installed with default values
- **THEN** the client reads the Namespace `kube-system` and derives its stable cluster identifier from it instead of falling back to a random one

### Requirement: An opt-in value restores the wildcard
The chart SHALL have a boolean value `serviceAccount.wildcardClusterRole`, `false` by default. With it `true` and `serviceAccount.create=true`, the chart SHALL render the ClusterRole with exactly the three rules it rendered before this change (`get`, `list` and `watch` on every resource of every API group; `create`, `update`, `patch` and `delete` on every resource of every API group; `get` on every non-resource URL), SHALL render no Role and no RoleBinding, and SHALL keep the ClusterRoleBinding. A missing or `null` value SHALL mean `false`, so a release upgraded with `--reuse-values` from a chart that lacks the key gets the narrowed rules.

#### Scenario: The opt-in is on
- **WHEN** the chart is rendered with `serviceAccount.wildcardClusterRole=true`
- **THEN** the ClusterRole's rules are exactly the three wildcard rules, no Role and no RoleBinding are rendered, and the ClusterRoleBinding binds the ClusterRole to the chart's ServiceAccount

#### Scenario: The opt-in is off
- **WHEN** the chart is rendered with `serviceAccount.wildcardClusterRole=false`
- **THEN** the rendered RBAC objects are exactly those of the default install

#### Scenario: The key is missing or null
- **WHEN** the chart is rendered with values that have no `serviceAccount.wildcardClusterRole` (an older release's values under `--reuse-values`), or with the key set to `null`
- **THEN** the rendered RBAC objects are exactly those of the default install

### Requirement: The opt-in value must be a boolean
When the chart renders RBAC, a `serviceAccount.wildcardClusterRole` that is not a boolean SHALL make the render fail, and the error SHALL name the key. In particular the string `"true"` or `"false"` that `--set-string` produces SHALL fail the render, because a non-empty string is true in a Go template.

#### Scenario: A string
- **WHEN** the chart is rendered with `--set-string serviceAccount.wildcardClusterRole=false`
- **THEN** the render fails and the error names `serviceAccount.wildcardClusterRole`

#### Scenario: Other kinds of value
- **WHEN** the value is a number, a list or a map
- **THEN** the render fails and the error names `serviceAccount.wildcardClusterRole`

### Requirement: No RBAC is rendered without a chart-created ServiceAccount
With `serviceAccount.create=false`, the chart SHALL render no ServiceAccount, Role, RoleBinding, ClusterRole or ClusterRoleBinding for the plugin's account, whatever `serviceAccount.wildcardClusterRole` is, as before this change. The operator's own account (or `default`) is used and the operator grants its rules. The Qdrant subchart's own account is not part of this requirement.

#### Scenario: An operator's own account
- **WHEN** the chart is rendered with `serviceAccount.create=false` and `serviceAccount.name=byo-sa`
- **THEN** none of the five kinds is rendered for the chart's account, and the plugin Deployment's `serviceAccountName` is `byo-sa`

#### Scenario: The opt-in has no effect
- **WHEN** the chart is rendered with `serviceAccount.create=false` and `serviceAccount.wildcardClusterRole=true`
- **THEN** none of the five kinds is rendered for the chart's account
