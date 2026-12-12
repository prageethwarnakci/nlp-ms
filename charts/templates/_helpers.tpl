{{/*
Expand the name of the chart.
*/}}
{{- define "nlp-ms.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "nlp-ms.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "nlp-ms.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "nlp-ms.labels" -}}
helm.sh/chart: {{ include "nlp-ms.chart" . }}
{{ include "nlp-ms.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "nlp-ms.selectorLabels" -}}
app.kubernetes.io/name: {{ include "nlp-ms.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Server pod labels: the selector labels plus app.kubernetes.io/component: server.
The server Service selects on these and the server Deployment's pods carry them
(GitHub issue #404), so the chart's CronJob and Job pods, which carry the
selector labels with a component of their own (nlp-ms.jobPodLabels), are never
endpoints of the server Service. The server Deployment's spec.selector stays
nlp-ms.selectorLabels: a Deployment's selector is immutable, so changing it
would make `helm upgrade` from an earlier release fail. Job pods never join the
Deployment: its ReplicaSet selects on pod-template-hash too, and a Job pod has
its Job as controller.
*/}}
{{- define "nlp-ms.serverSelectorLabels" -}}
{{ include "nlp-ms.selectorLabels" . }}
app.kubernetes.io/component: server
{{- end }}

{{/*
Pod labels of a chart CronJob or Job: the selector labels plus its own
app.kubernetes.io/component (kb-reconcile, kb-sync, audit-retention,
audit-migrate), so the server Service, which selects component: server, does
not route to it (GitHub issue #404). Usage:
  {{- include "nlp-ms.jobPodLabels" (dict "root" $root "component" "kb-reconcile") | nindent 12 }}
*/}}
{{- define "nlp-ms.jobPodLabels" -}}
{{ include "nlp-ms.selectorLabels" .root }}
app.kubernetes.io/component: {{ required "nlp-ms.jobPodLabels needs a component" .component }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "nlp-ms.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "nlp-ms.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Merge global annotations with resource-specific annotations.
Resource-specific annotations take precedence over global annotations.
Usage: include "nlp-ms.annotations" (dict "global" .Values.annotations "local" .Values.ingress.annotations)
*/}}
{{- define "nlp-ms.annotations" -}}
{{- $global := .global | default dict -}}
{{- $local := .local | default dict -}}
{{- $merged := merge (deepCopy $local) $global -}}
{{- if $merged -}}
{{- toYaml $merged -}}
{{- end -}}
{{- end -}}

{{/*
MCP Servers Configuration (PRD #358, PRD #414)
Generates JSON array of MCP server configs for discovery by nlp-ms.
Each entry includes: name, endpoint, attachTo, and optional auth with env var names.
Auth credentials are injected as env vars from K8s Secrets (not stored in ConfigMap).
*/}}
{{- define "nlp-ms.mcpServersConfig" -}}
{{- $servers := list -}}
{{- range $name, $config := .Values.mcpServers -}}
{{- if $config.enabled -}}
{{- if not $config.endpoint -}}
{{- fail (printf "mcpServers.%s is enabled but has no endpoint configured" $name) -}}
{{- end -}}
{{- $server := dict "name" $name "endpoint" $config.endpoint "attachTo" $config.attachTo -}}
{{- $upperName := $name | upper | replace "-" "_" -}}
{{- if $config.auth -}}
{{- $auth := dict -}}
{{- if $config.auth.token -}}
{{- $_ := set $auth "tokenEnvVar" (printf "MCP_AUTH_%s" $upperName) -}}
{{- end -}}
{{- if $config.auth.headers -}}
{{- $_ := set $auth "headersEnvVar" (printf "MCP_HEADERS_%s" $upperName) -}}
{{- end -}}
{{- if $config.auth.oauth -}}
{{- $oauth := dict "clientId" $config.auth.oauth.clientId "clientSecretEnvVar" (printf "MCP_OAUTH_SECRET_%s" $upperName) -}}
{{- if $config.auth.oauth.scope -}}
{{- $_ := set $oauth "scope" $config.auth.oauth.scope -}}
{{- end -}}
{{- $_ := set $auth "oauth" $oauth -}}
{{- end -}}
{{- if $auth -}}
{{- $server = merge $server (dict "auth" $auth) -}}
{{- end -}}
{{- end -}}
{{- $servers = append $servers $server -}}
{{- end -}}
{{- end -}}
{{- $servers | toJson -}}
{{- end -}}

{{/*
Build NLP_MS_PLUGINS_CONFIG JSON from enabled plugins.
Supports two modes:
  - Deployed: image + port → auto-generates endpoint URL
  - External: endpoint → uses provided URL
*/}}
{{- define "nlp-ms.pluginsConfig" -}}
{{- $plugins := list -}}
{{- range $name, $config := .Values.plugins -}}
{{- if $config.enabled -}}
{{- $endpoint := "" -}}
{{- if $config.endpoint -}}
{{- $endpoint = $config.endpoint -}}
{{- else if $config.image -}}
{{- $port := include "nlp-ms.pluginPort" (dict "name" $name "config" $config) -}}
{{- $endpoint = printf "http://%s-%s:%s" $.Release.Name $name $port -}}
{{- else -}}
{{- fail (printf "plugins.%s is enabled but has neither endpoint nor image configured" $name) -}}
{{- end -}}
{{- if $endpoint -}}
{{- $plugins = append $plugins (dict "name" $name "url" $endpoint) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $plugins | toJson -}}
{{- end -}}

{{/*
Resolve a single plugin URL from values.
Supports the same deployed and external plugin modes as nlp-ms.pluginsConfig.
*/}}
{{- define "nlp-ms.pluginUrl" -}}
{{- $root := .root -}}
{{- $name := .name -}}
{{- $config := index $root.Values.plugins $name -}}
{{- if not $config -}}
{{- fail (printf "plugins.%s is not configured" $name) -}}
{{- end -}}
{{- if $config.endpoint -}}
{{- $config.endpoint -}}
{{- else if $config.image -}}
{{- $port := include "nlp-ms.pluginPort" (dict "name" $name "config" $config) -}}
{{- printf "http://%s-%s.%s.svc.cluster.local:%s" $root.Release.Name $name $root.Release.Namespace $port -}}
{{- else -}}
{{- fail (printf "plugins.%s must define endpoint or image when enabled" $name) -}}
{{- end -}}
{{- end -}}

{{/*
Postgres connection env vars for the audit trail (PRD #40) — shared between
the main deployment, the retention CronJob, and the migration hook Job so
the in-cluster/external branching logic lives in exactly one place. Usage:
  {{- include "nlp-ms.auditPostgresEnv" (dict "root" .) | nindent 8 }}
*/}}
{{- define "nlp-ms.auditPostgresEnv" -}}
{{- $root := .root -}}
{{- if $root.Values.postgres.enabled }}
- name: POSTGRES_HOST
  value: {{ printf "%s-audit-postgres-rw.%s.svc.cluster.local" (include "nlp-ms.fullname" $root) $root.Release.Namespace | quote }}
- name: POSTGRES_PORT
  value: "5432"
- name: POSTGRES_DB
  value: {{ $root.Values.postgres.database | quote }}
- name: POSTGRES_USER
  valueFrom:
    secretKeyRef:
      name: {{ printf "%s-audit-postgres-app" (include "nlp-ms.fullname" $root) | quote }}
      key: username
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ printf "%s-audit-postgres-app" (include "nlp-ms.fullname" $root) | quote }}
      key: password
{{- else if $root.Values.postgres.external.host }}
- name: POSTGRES_HOST
  value: {{ $root.Values.postgres.external.host | quote }}
- name: POSTGRES_PORT
  {{- /* #497: a whole number from 1 to 65535, rendered as its decimal text (an env value is a string); "5432" stays "5432". */}}
  value: {{ include "nlp-ms.wholeNumber" (dict "name" "postgres.external.port" "value" $root.Values.postgres.external.port "min" 1 "max" 65535 "must" "a whole number from 1 to 65535" "note" "the port of the external Postgres server, set as POSTGRES_PORT") | quote }}
- name: POSTGRES_DB
  value: {{ $root.Values.postgres.external.database | quote }}
- name: POSTGRES_USER
  value: {{ $root.Values.postgres.external.user | quote }}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ $root.Values.postgres.external.existingSecretName | quote }}
      key: password
{{- else }}
{{/*
postgres.enabled=false with no postgres.external.host configured means the
audit trail is entirely disabled (e.g. lightweight CI/test clusters that
skip CNPG) — emit no POSTGRES_* env vars rather than a broken secretKeyRef
pointing at an empty/nonexistent secret name. The app's audit code paths
are lazy (getAuditPool() only runs when auditResolution/auditDispatch/the
audit query endpoints are actually invoked) and already fail-open via the
audit-postgres circuit breaker for the write path; only the direct
GET /audit/* query endpoints would error without these vars, and no
non-audit CI job exercises them.
*/}}
{{- end }}
{{- end -}}

{{/*
True (a non-empty string) exactly when the audit Postgres is configured: postgres.enabled, or postgres.external.host.
That is the condition under which nlp-ms.auditPostgresEnv emits POSTGRES_HOST, and deployment.yaml sets
SPENT_NONCE_STORE=postgres (and neither otherwise), which makes the server keep spent dispatch tokens and verdicts in Postgres,
shared by every replica, instead of per process (src/tools/confirmation-tokens.ts). The replica guard in deployment.yaml
uses it (GitHub issues #406 and #421); keep the three in step. Takes the chart root:
  {{- if include "nlp-ms.postgresConfigured" . }}
*/}}
{{- define "nlp-ms.postgresConfigured" -}}
{{- if or .Values.postgres.enabled .Values.postgres.external.host -}}true{{- end -}}
{{- end -}}

{{/*
Embeddings env vars: the one definition both the server container
(deployment.yaml) and the KB git-sync container (kb-sync-cronjob.yaml's
nlp-ms.kbSyncPodSpec, so the CronJob and its hook Job) include, so the sync
embeds with the same provider, endpoint and Secret keys as the server
(OpenSpec change kb-sync-embeddings-fallback, design D1; GitHub issue #329).
Each entry renders under exactly the conditions it had in deployment.yaml
before. Not here: the LLM's CUSTOM_LLM_* variables (the sync worker calls no
LLM) and anything set through extraEnv (server only). No entry refers to
another with $(...), so their order carries no meaning. Takes the chart root:
  {{- include "nlp-ms.embeddingsEnv" . | nindent 8 }}
*/}}
{{- define "nlp-ms.embeddingsEnv" -}}
- name: EMBEDDINGS_PROVIDER
  value: {{ .Values.ai.embeddings.provider | default "openai" | quote }}
{{- if .Values.ai.embeddings.baseURL }}
- name: EMBEDDINGS_BASE_URL
  value: {{ .Values.ai.embeddings.baseURL | quote }}
{{- end }}
{{- if .Values.ai.customEndpoint.enabled }}
{{- if not .Values.localEmbeddings.enabled }}
{{- if .Values.ai.customEndpoint.embeddingsBaseURL }}
- name: CUSTOM_EMBEDDINGS_BASE_URL
  value: {{ .Values.ai.customEndpoint.embeddingsBaseURL | quote }}
{{- end }}
{{- if .Values.ai.customEndpoint.embeddingsModel }}
- name: EMBEDDINGS_MODEL
  value: {{ .Values.ai.customEndpoint.embeddingsModel | quote }}
{{- end }}
{{- if .Values.ai.customEndpoint.embeddingsDimensions }}
- name: EMBEDDINGS_DIMENSIONS
  value: {{ .Values.ai.customEndpoint.embeddingsDimensions | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- if .Values.localEmbeddings.enabled }}
- name: CUSTOM_EMBEDDINGS_BASE_URL
  value: {{ printf "http://%s-local-embeddings.%s.svc.cluster.local:8080/v1" .Release.Name .Release.Namespace | quote }}
- name: CUSTOM_EMBEDDINGS_API_KEY
  value: "local-embeddings-no-key-required"
- name: EMBEDDINGS_DIMENSIONS
  value: "384"
{{- end }}
- name: OPENAI_API_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.name | quote }}
      key: {{ .Values.secrets.openai.keyName | quote }}
      optional: true
{{- if not .Values.localEmbeddings.enabled }}
- name: CUSTOM_EMBEDDINGS_API_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.name | quote }}
      key: {{ .Values.secrets.customEmbeddings.keyName | default "custom-embeddings-api-key" | quote }}
      optional: true
{{- end }}
{{- end -}}

{{/*
A quoted image reference, repository:tag. A missing repository or tag renders empty, as the unquoted
"{{ repository }}:{{ tag }}" did, not as <nil> (a user plugin may omit its tag). Present values render unchanged,
a number as its decimal text. Usage:
  image: {{ include "nlp-ms.imageRef" (dict "repository" .Values.image.repository "tag" .Values.image.tag) }}
*/}}
{{- define "nlp-ms.imageRef" -}}
{{- $repository := ternary "" .repository (kindIs "invalid" .repository) -}}
{{- $tag := ternary "" .tag (kindIs "invalid" .tag) -}}
{{- printf "%v:%v" $repository $tag | quote -}}
{{- end -}}

{{/*
A whole number from .min to .max, returned as its decimal text, or the render fails with a message that names the value.
The value may be a number or a string of digits (a leading zero is read as decimal, as the server reads mcp.maxSessions).
Not `int`/`int64` of the raw value: they turn "abc", null and a --set decimal such as 2.7 into 0, truncate a float from a
values file (2.7 -> 2, 8080.5 -> 8080), and read a string with a leading zero as octal. A caller that treats null as "not
set" checks for it before calling; null here fails. Usage:
  {{ include "nlp-ms.wholeNumber" (dict "name" "mcp.maxSessions" "value" .Values.mcp.maxSessions "min" 1 "max" 9007199254740991 "must" "a whole number of at least 1" "note" "what the value is for") }}
*/}}
{{- define "nlp-ms.wholeNumber" -}}
{{- $kind := kindOf .value -}}
{{- $decimal := int64 0 -}}
{{- $valid := false -}}
{{- if has $kind (list "int" "int32" "int64" "float32" "float64") -}}
{{- $number := float64 .value -}}
{{- $valid = and (ge $number (float64 .min)) (le $number (float64 .max)) (eq $number (floor $number)) -}}
{{- if $valid -}}
{{- $decimal = int64 $number -}}
{{- end -}}
{{- else if eq $kind "string" -}}
{{- if regexMatch "^[0-9]{1,15}$" .value -}}
{{- $decimal = int64 (atoi .value) -}}
{{- $valid = and (ge $decimal (int64 .min)) (le $decimal (int64 .max)) -}}
{{- end -}}
{{- end -}}
{{- if not $valid -}}
{{- fail (printf "%s is %s, but it must be %s%s." .name (toJson .value) .must (ternary (printf " (%s)" .note) "" (not (empty .note)))) -}}
{{- end -}}
{{- $decimal -}}
{{- end -}}

{{/*
The port of a plugin the chart deploys (image set): a whole number from 1 to 65535, as decimal text. The Deployment also sets it as the container's PORT (#505). Usage:
  {{ include "nlp-ms.pluginPort" (dict "name" $name "config" $config) }}
*/}}
{{- define "nlp-ms.pluginPort" -}}
{{- $port := required (printf "plugins.%s.port is required when image is set" .name) .config.port -}}
{{- include "nlp-ms.wholeNumber" (dict "name" (printf "plugins.%s.port" .name) "value" $port "min" 1 "max" 65535 "must" "a whole number from 1 to 65535" "note" "the port the plugin container listens on, which the chart sets as its PORT environment variable, and its Service and URL port") -}}
{{- end -}}
