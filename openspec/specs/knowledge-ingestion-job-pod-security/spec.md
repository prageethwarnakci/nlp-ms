# knowledge-ingestion-job-pod-security Specification

## Purpose

Gives the knowledge ingestion Job pod the same security context as the other pods built from the nlp-ms image, and resource requests and limits, taken from the chart, so a namespace that enforces the Pod Security Standards `restricted` profile admits it and a burst of ingests has a resource bound. It also keeps the pod from mounting a ServiceAccount token, which the worker never uses and which would give code that runs in the pod the cluster-wide role the chart binds to that account.

## Requirements

### Requirement: The ingestion Job pod and container carry the chart's security context
The Job that the server creates for a knowledge ingest SHALL carry, on its pod, the pod security context that the chart holds for the pods built from the nlp-ms image (`podSecurityContext`), and on its one container, the container security context that the chart holds for them (`securityContext`). The server SHALL receive each as a JSON object in its own environment variable, `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT` and `KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT`, and SHALL place that object on the Job as it is, without a copy of the chart's defaults in its own code, so a field an operator changes or removes in the chart values reaches the Job the same way it reaches the other pods. A numeric field such as `runAsUser` SHALL stay a number.

#### Scenario: A default install
- **WHEN** the chart is installed with its default values and a document is ingested
- **THEN** the Job's pod runs as the non-root user and group of the image with the runtime's default seccomp profile, and its container has privilege escalation disallowed, every capability dropped and a read-only root filesystem, the same values as the server pod

#### Scenario: An operator overrides one field
- **WHEN** the chart values set `securityContext.readOnlyRootFilesystem` to `false` (or change `podSecurityContext.runAsUser`) and a document is ingested
- **THEN** the Job's container (or pod) carries that field with the new value and every other field the chart holds

#### Scenario: A platform that assigns the user ID
- **WHEN** the chart values set `podSecurityContext.runAsUser` and `podSecurityContext.runAsGroup` to `null` (the documented setting for OpenShift's restricted SCC) and a document is ingested
- **THEN** the Job's pod carries no `runAsUser` and no `runAsGroup`, and every other field the chart holds

#### Scenario: An operator removes a context
- **WHEN** the chart values set `podSecurityContext` (or `securityContext`) to `null`
- **THEN** the chart sets no variable for it, and the Job has no pod (or container) security context, as the other pods built from the image have none

#### Scenario: No variable is set
- **WHEN** the server runs without these variables (a server started outside the chart, or a release upgraded with `--reuse-values` from a chart older than #425, whose values have neither `podSecurityContext` nor `securityContext`)
- **THEN** the Job manifest has no security context and no resources, and is exactly the manifest that earlier versions built

### Requirement: The ingestion Job container carries resource requests and limits
The Job's container SHALL carry the resource requests and limits that the chart holds for it, passed to the server as a JSON object in `KNOWLEDGE_INGESTION_RESOURCES` and placed on the container as it is. The chart SHALL hold them under `knowledge.ingestionJob.resources`, with default requests of 50m CPU and 128Mi memory and default limits of 500m CPU and 1Gi memory, the numbers of the KB-reconcile CronJob, which runs the same image and the same code. The server pod's own `resources` SHALL NOT be reused for the Job. A key the operator sets to `null` SHALL leave the Job without resources.

#### Scenario: A default install
- **WHEN** the chart is installed with its default values and a document is ingested
- **THEN** the Job's container has requests of 50m CPU and 128Mi memory and limits of 500m CPU and 1Gi memory

#### Scenario: An operator changes the resources
- **WHEN** the chart values set `knowledge.ingestionJob.resources.limits.memory` to `2Gi` and a document is ingested
- **THEN** the Job's container has a memory limit of `2Gi` and keeps the other default numbers

#### Scenario: An operator removes the resources
- **WHEN** the chart values set `knowledge.ingestionJob.resources` to `null`
- **THEN** the chart sets no `KNOWLEDGE_INGESTION_RESOURCES` and the Job's container has no `resources`

### Requirement: A bad context or resources value fails the ingest before a Job is created
When one of the three variables is set to text that is not a JSON object (malformed JSON, or valid JSON that is an array, a string, a number, a boolean or `null`), the ingest SHALL fail with a controlled error that names the variable and does not contain the variable's value, and no Job SHALL be submitted to the cluster. The server SHALL NOT fall back to a Job without the context: a security control that cannot be read is a failure, not an absence. An unset variable, a blank one and an empty object `{}` SHALL each mean "none": the Job gets no such field.

#### Scenario: Malformed JSON
- **WHEN** `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT` is `{"runAsUser":` and a document is ingested
- **THEN** the ingest fails with an error that names `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT`, and no Job is applied

#### Scenario: JSON that is not an object
- **WHEN** a variable is `[]`, `"x"`, `5`, `true` or `null`
- **THEN** the ingest fails with an error that names the variable, and no Job is applied

#### Scenario: The value is not echoed
- **WHEN** a variable holds text that looks like a credential and is not a JSON object
- **THEN** neither the error the caller receives nor the log line for it contains that text

#### Scenario: Unset, blank and empty
- **WHEN** a variable is unset, blank, or `{}`
- **THEN** the ingest proceeds and the Job has no such field

### Requirement: The chart refuses a bad value at render time and keeps older releases rendering
The chart SHALL render the two security contexts through the check it applies to every other pod's context, so a context that is not a map, an ID that is not a whole number, a flag that is not true or false, or `runAsUser` 0 with `runAsNonRoot` true fails the render and names the key. It SHALL fail the render, naming `knowledge.ingestionJob.resources`, when that value is not a map. A values file that has no `knowledge.ingestionJob` key (a release upgraded with `--reuse-values` from before this change) SHALL render without error and without `KNOWLEDGE_INGESTION_RESOURCES`.

#### Scenario: A context that is not a map
- **WHEN** `podSecurityContext` is set to `7`
- **THEN** `helm template` fails and the message names `podSecurityContext`

#### Scenario: Resources that are not a map
- **WHEN** `knowledge.ingestionJob.resources` is set to a list or a string
- **THEN** `helm template` fails and the message names `knowledge.ingestionJob.resources`

#### Scenario: An older release's values
- **WHEN** the chart is rendered with values that have no `knowledge.ingestionJob` key (a release upgraded with `--reuse-values` from #425's chart, whose values have the two context keys and not this one)
- **THEN** it renders, the server has the two context variables, and it has no `KNOWLEDGE_INGESTION_RESOURCES`, so an ingest Job of that release carries the security contexts and no resources

### Requirement: The ingestion Job still completes under the context
An ingest run on a cluster deployed with the chart's default values SHALL complete with the Job's `Complete` condition, with the result an ingest has without the context, and the Job's pod SHALL carry the security context and resources of the chart. The Job's other fields (name, labels, `backoffLimit`, `ttlSecondsAfterFinished`, `restartPolicy`, service account, environment, corporate-CA volume and mount) SHALL be unchanged.

#### Scenario: A document is ingested on a default install
- **WHEN** a document is ingested on a cluster deployed with the chart's default values
- **THEN** the ingest reports the chunks it created, the Job reaches `Complete`, and the Job's pod spec shows the chart's pod security context, container security context and resources

#### Scenario: The corporate CA is configured
- **WHEN** the corporate-CA ConfigMap is set and the three variables are set
- **THEN** the Job has the CA volume and mount as before, and the security context and resources as well

### Requirement: The ingestion Job's pod mounts no ServiceAccount token
The Job that the server creates for a knowledge ingest SHALL set `automountServiceAccountToken: false` on its pod spec, so Kubernetes mounts no ServiceAccount token (no `kube-api-access-*` volume, no `/var/run/secrets/kubernetes.io/serviceaccount` directory) into the pod, whichever ServiceAccount the pod runs as. The value SHALL be fixed by the server and SHALL NOT depend on any environment variable or chart value. The Job SHALL keep `serviceAccountName` when the server has one, so the account's `imagePullSecrets` still apply. No other field of the Job SHALL change.

#### Scenario: A default install
- **WHEN** the chart is installed with its default values (`serviceAccount.create=true`) and a document is ingested
- **THEN** the Job's pod spec has `automountServiceAccountToken: false` and `serviceAccountName` set to the chart's ServiceAccount, and the running pod has no volume whose name starts with `kube-api-access-`

#### Scenario: The server has no service account name
- **WHEN** `KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME` is unset or blank (a server started outside the chart)
- **THEN** the Job's pod spec has `automountServiceAccountToken: false` and no `serviceAccountName`

#### Scenario: An operator-supplied account
- **WHEN** the chart is installed with `serviceAccount.create=false` and `serviceAccount.name` set to an account that does not itself set `automountServiceAccountToken: false`
- **THEN** the Job's pod still has no token mounted, because the pod's setting wins over the account's, and the pod keeps that account's `imagePullSecrets`

#### Scenario: The other settings are present
- **WHEN** the security context, resources and corporate-CA variables are set as well
- **THEN** the Job carries all of them and `automountServiceAccountToken: false`, and the manifest without that one field is the manifest the server built before this requirement

#### Scenario: The value is a boolean
- **WHEN** the manifest is built
- **THEN** `automountServiceAccountToken` is the JSON boolean `false`, not the string `"false"`
