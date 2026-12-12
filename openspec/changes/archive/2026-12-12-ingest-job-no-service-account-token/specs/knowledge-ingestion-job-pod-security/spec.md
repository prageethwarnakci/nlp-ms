## ADDED Requirements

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
