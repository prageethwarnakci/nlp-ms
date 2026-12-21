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
{{- /* GitHub #619: the agentic-tools entry names the variable that holds the server's credential (tokenEnvVar), never the value;
       deployment.yaml fills the variable from the Secret, and the entry and the variable come from the same nlp-ms.pluginAuth. */ -}}
{{- $pluginAuth := include "nlp-ms.pluginAuth" . | fromJson -}}
{{- /* GitHub #646: with TLS on the agentic-tools entry has an https URL, the one name its certificate needs, and caCertFile. */ -}}
{{- $pluginTls := include "nlp-ms.pluginTls" . | fromJson -}}
{{- $plugins := list -}}
{{- range $name, $config := .Values.plugins -}}
{{- if $config.enabled -}}
{{- $endpoint := "" -}}
{{- if $config.endpoint -}}
{{- $endpoint = $config.endpoint -}}
{{- else if and (eq $name "agentic-tools") $pluginTls.enabled $config.image -}}
{{- $endpoint = include "nlp-ms.pluginUrl" (dict "root" $ "name" $name) -}}
{{- else if $config.image -}}
{{- $port := include "nlp-ms.pluginPort" (dict "name" $name "config" $config) -}}
{{- $endpoint = printf "http://%s-%s:%s" $.Release.Name $name $port -}}
{{- else -}}
{{- fail (printf "plugins.%s is enabled but has neither endpoint nor image configured" $name) -}}
{{- end -}}
{{- if $endpoint -}}
{{- $entry := dict "name" $name "url" $endpoint -}}
{{- if and (eq $name "agentic-tools") $pluginAuth.enabled -}}
{{- $_ := set $entry "tokenEnvVar" $pluginAuth.envName -}}
{{- end -}}
{{- if and (eq $name "agentic-tools") $pluginTls.enabled -}}
{{- $_ := set $entry "caCertFile" (include "nlp-ms.pluginCaFile" $) -}}
{{- end -}}
{{- $plugins = append $plugins $entry -}}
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
{{- $scheme := "http" -}}
{{- if and (eq $name "agentic-tools") (include "nlp-ms.pluginTls" $root | fromJson).enabled -}}
{{- $scheme = "https" -}}
{{- end -}}
{{- printf "%s://%s-%s.%s.svc.cluster.local:%s" $scheme $root.Release.Name $name $root.Release.Namespace $port -}}
{{- else -}}
{{- fail (printf "plugins.%s must define endpoint or image when enabled" $name) -}}
{{- end -}}
{{- end -}}

{{/*
Postgres connection env vars for the audit trail (PRD #40) — shared between
the main deployment, the retention CronJob, and the migration hook Job so
the in-cluster/external branching logic lives in exactly one place. Usage:
  {{- include "nlp-ms.auditPostgresEnv" (dict "root" . "role" "server") | nindent 8 }}
`role` is required: `server` (the server Deployment), `retention` (the retention CronJob) or `owner` (the migrate Job). It picks the
database credential (GitHub #423, nlp-ms.auditDatabaseCredentials below): in the `separate` mode the server and the CronJob get a role
of their own; otherwise all three get the owner credential. A forgotten role fails the render rather than fall back to the owner.
*/}}
{{- define "nlp-ms.auditPostgresEnv" -}}
{{- $root := .root -}}
{{- $role := .role -}}
{{- if not (has $role (list "owner" "server" "retention")) -}}
{{- fail (printf "nlp-ms.auditPostgresEnv: role is %q, but it must be owner, server or retention" (toString $role)) -}}
{{- end -}}
{{- $login := dict -}}
{{- if and (ne $role "owner") (include "nlp-ms.postgresConfigured" $root) -}}
{{- $credentials := include "nlp-ms.auditDatabaseCredentials" $root | fromJson -}}
{{- if eq $credentials.mode "separate" -}}
{{- $login = get $credentials $role -}}
{{- end -}}
{{- end -}}
{{- if $root.Values.postgres.enabled }}
- name: POSTGRES_HOST
  value: {{ printf "%s-audit-postgres-rw.%s.svc.cluster.local" (include "nlp-ms.fullname" $root) $root.Release.Namespace | quote }}
- name: POSTGRES_PORT
  value: "5432"
- name: POSTGRES_DB
  value: {{ $root.Values.postgres.database | quote }}
{{- if $login }}
{{- include "nlp-ms.auditPostgresLogin" $login }}
{{- else }}
- name: POSTGRES_USER
  value: null
  valueFrom:
    secretKeyRef:
      name: {{ printf "%s-audit-postgres-app" (include "nlp-ms.fullname" $root) | quote }}
      key: username
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ printf "%s-audit-postgres-app" (include "nlp-ms.fullname" $root) | quote }}
      key: password
{{- end }}
{{- else if $root.Values.postgres.external.host }}
- name: POSTGRES_HOST
  value: {{ $root.Values.postgres.external.host | quote }}
- name: POSTGRES_PORT
  {{- /* #497: a whole number from 1 to 65535, rendered as its decimal text (an env value is a string); "5432" stays "5432". */}}
  value: {{ include "nlp-ms.wholeNumber" (dict "name" "postgres.external.port" "value" $root.Values.postgres.external.port "min" 1 "max" 65535 "must" "a whole number from 1 to 65535" "note" "the port of the external Postgres server, set as POSTGRES_PORT") | quote }}
- name: POSTGRES_DB
  value: {{ $root.Values.postgres.external.database | quote }}
{{- if $login }}
{{- include "nlp-ms.auditPostgresLogin" $login }}
{{- else }}
- name: POSTGRES_USER
  value: {{ $root.Values.postgres.external.user | quote }}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ $root.Values.postgres.external.existingSecretName | quote }}
      key: password
{{- end }}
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
The login of a restricted database role (GitHub #423): its name, and the password from its own Secret. Takes {user, secret}.
No `valueFrom: null` here: server-side apply refuses it as an empty source. The bundled owner's entry below does name `value: null`,
because after a failed upgrade Helm diffs against the last deployed release and keeps the failed one's literal unless the new manifest
clears it; the API server then refuses the entry, and `--set postgres.credentials.mode=single`, the way back, fails.
*/}}
{{- define "nlp-ms.auditPostgresLogin" }}
- name: POSTGRES_USER
  value: {{ .user | quote }}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .secret | quote }}
      key: password
{{- end -}}

{{/*
The database roles of the audit Postgres that are not the owner (GitHub #423; OpenSpec change least-privilege-spent-nonces, design D5
and D6). Returns JSON: "mode" (separate, provision or single), "server" and, while auditRetention.enabled, "retention", each
{user, secret}: the role's name and the Secret holding its password, which CloudNativePG generates for the bundled cluster
(`<DatabaseRole>-password`) and the operator makes for an external database (existingSecretName). Refuses values that cannot work, so
call it only where Postgres is configured. Takes the chart root. A release upgraded with --reuse-values from before these values has no
postgres.credentials and reads as the defaults of values.yaml, `separate` included, so it is read with `default` and `dig`.
*/}}
{{- define "nlp-ms.auditDatabaseCredentials" -}}
{{- $root := . -}}
{{- $values := $root.Values.postgres.credentials | default dict -}}
{{- $mode := toString (dig "mode" "separate" $values) -}}
{{- if not (has $mode (list "separate" "provision" "single")) -}}
{{- fail (printf "postgres.credentials.mode is %q, but it must be one of separate, provision or single (GitHub #423)" $mode) -}}
{{- end -}}
{{- $owner := "" -}}
{{- if $root.Values.postgres.enabled -}}
{{- $owner = toString $root.Values.postgres.owner -}}
{{- else -}}
{{- $owner = toString $root.Values.postgres.external.user -}}
{{- end -}}
{{- $keys := list "server" -}}
{{- if $root.Values.auditRetention.enabled -}}
{{- $keys = list "server" "retention" -}}
{{- end -}}
{{- $result := dict "mode" $mode -}}
{{- range $key := $keys -}}
{{- $entry := dig $key dict $values | default dict -}}
{{- $user := toString (dig "user" (printf "nlp_ms_%s" $key) $entry) -}}
{{- $secret := dig "existingSecretName" "" $entry | default "" | toString -}}
{{- if ne $mode "single" -}}
{{- $path := printf "postgres.credentials.%s" $key -}}
{{- if $root.Values.postgres.enabled -}}
{{- if $secret -}}
{{- fail (printf "%s.existingSecretName is only for an external database: with the bundled cluster (postgres.enabled) CloudNativePG generates the role's password. Remove it (GitHub #423)." $path) -}}
{{- end -}}
{{- $secret = printf "%s-audit-postgres-%s-password" (include "nlp-ms.fullname" $root) $key -}}
{{- else -}}
{{- if not $user -}}
{{- fail (printf "%s.user is required with an external database in the separate and provision modes; set postgres.credentials.mode=single to keep one credential (GitHub #423)." $path) -}}
{{- end -}}
{{- if not $secret -}}
{{- fail (printf "%s.existingSecretName is required with an external database in the separate and provision modes: make the role, and a Secret with its password under the key password, or set postgres.credentials.mode=single to keep one credential (GitHub #423)." $path) -}}
{{- end -}}
{{- end -}}
{{- if not (regexMatch "^[a-z_][a-z0-9_]{0,62}$" $user) -}}
{{- fail (printf "%s.user is %q, but a role name must be a lower-case PostgreSQL name: letters, digits and _, not starting with a digit, at most 63 characters." $path $user) -}}
{{- end -}}
{{- if or (hasPrefix "pg_" $user) (hasPrefix "cnpg_" $user) (eq $user "postgres") (eq $user "streaming_replica") -}}
{{- fail (printf "%s.user is %q, a name PostgreSQL or CloudNativePG reserves." $path $user) -}}
{{- end -}}
{{- if eq $user $owner -}}
{{- fail (printf "%s.user is %q, the owner of the tables: a restricted role cannot be the owner." $path $user) -}}
{{- end -}}
{{- end -}}
{{- $_ := set $result $key (dict "user" $user "secret" $secret) -}}
{{- end -}}
{{- if and (ne $mode "single") (hasKey $result "retention") -}}
{{- if eq $result.server.user $result.retention.user -}}
{{- fail (printf "postgres.credentials.server.user and postgres.credentials.retention.user are both %q: each workload needs a role of its own." $result.server.user) -}}
{{- end -}}
{{- end -}}
{{- $result | toJson -}}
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

{{/*
Authentication of POST /execute on the built-in agentic-tools plugin (GitHub #619; OpenSpec change authenticate-plugin-execute-calls,
design D6 to D9). The plugin refuses a call without a bearer token and does not start without two (a server token and a worker token),
unless it is opted out, so the chart gives the plugin its two credentials and each caller the one of its own class.

secrets.pluginServerToken and secrets.pluginWorkerToken, and plugins.agentic-tools.auth and .networkPolicy, are ABSENT, not
defaulted, in the values of a release upgraded with `helm upgrade --reuse-values` from before this change (see
openspec/changes/archive/2026-12-12-ingest-job-security-context-and-resources/design.md, D6), so every read of them goes through
index and dig: absent means authentication on, the policy on, and "no token value supplied". An error message names a value and
never carries one.

nlp-ms.pluginTokenValue and nlp-ms.pluginTokenKey read one of the two token blocks. Usage:
  {{ include "nlp-ms.pluginTokenValue" (dict "root" . "block" "pluginServerToken") }}                                the token, or empty
  {{ include "nlp-ms.pluginTokenKey" (dict "root" . "block" "pluginServerToken" "default" "plugin-server-token") }}  its key in the Secret
A block that is not a map, or a token that is not a string (YAML and --set read a run of digits as a number and lose some of them),
fails the render.
*/}}
{{- define "nlp-ms.pluginTokenValue" -}}
{{- $block := index (.root.Values.secrets | default dict) .block -}}
{{- $token := "" -}}
{{- if kindIs "map" $block -}}
{{- $token = dig "token" "" $block -}}
{{- else if not (kindIs "invalid" $block) -}}
{{- fail (printf "secrets.%s is a %s, but it must be a map with the keys keyName and token." .block (kindOf $block)) -}}
{{- end -}}
{{- if not (or (kindIs "invalid" $token) (kindIs "string" $token)) -}}
{{- fail (printf "secrets.%s.token is a %s, but it must be a string: YAML and --set read a run of digits as a number and lose some of them. Quote the value in the values file, or use --set-string." .block (kindOf $token)) -}}
{{- end -}}
{{- $token | default "" -}}
{{- end -}}

{{- define "nlp-ms.pluginTokenKey" -}}
{{- $block := index (.root.Values.secrets | default dict) .block -}}
{{- $keyName := "" -}}
{{- if kindIs "map" $block -}}
{{- $keyName = dig "keyName" "" $block -}}
{{- end -}}
{{- $keyName | default .default -}}
{{- end -}}

{{/*
A plugin token as the plugin and its callers read it, trimmed at both edges (GitHub #619, Cross-Agent Review CR-002). Takes the value as a
string. The plugin (packages/agentic-tools/src/auth.ts) and the client (src/core/plugin-client.ts) trim with JavaScript's String.prototype.trim(),
and Sprig's trim is Go's strings.TrimSpace; the two differ at two code points. JavaScript removes U+FEFF and Go does not (this helper adds it),
and Go removes U+0085 (NEL) and JavaScript does not. This helper removes both, so it is Go's set plus U+FEFF, and for a value without a NEL it
is exactly what JavaScript removes: U+0009 to U+000D, U+0020, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF.
The NEL is kept out of the chart's decision another way: nlp-ms.pluginAuth looks for it in the value as supplied and refuses it wherever it stands
(audit finding A-005), before the length and the ASCII checks read the trimmed value. The one NEL this trim leaves nothing behind for is a value that
is only edge characters: it is empty, so it is "not supplied", as it was with Sprig's trim.
One regular expression, anchored at both ends, strips the whole run of edge characters in one pass: an edge of U+FEFF interleaved with spaces and
tabs, however long, needs no loop and no bound (a trim followed by a trimAll of U+FEFF would stop at the first alternation).
*/}}
{{- define "nlp-ms.pluginTokenTrim" -}}
{{- $edge := `[\x{0009}-\x{000D}\x{0020}\x{0085}\x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]+` -}}
{{- regexReplaceAll (printf "^%s|%s$" $edge $edge) . "" -}}
{{- end -}}

{{/* A value as text, or empty for an absent or null one (toString of null reads "<nil>"). Takes the value. */}}
{{- define "nlp-ms.textOrEmpty" -}}
{{- if not (kindIs "invalid" .) -}}
{{- toString . -}}
{{- end -}}
{{- end -}}

{{/*
The key names of the Secret secrets.name other than the two plugin token keys, as JSON ({"keys": [{"path": ..., "name": ...}]}; use `| fromJson`),
each as the values give it now and not as values.yaml defaults it (GitHub #619, Cross-Agent Review CR-001). nlp-ms.pluginAuth fails the render
when either plugin key name equals one of them, because two credentials cannot share one entry. Takes the chart root. The list is every key the
chart writes into the Secret or reads from it:
  secrets.auth.keyName, secrets.anthropic.keyName, secrets.openai.keyName, secrets.aiProviderKeyName, secrets.customEmbeddings.keyName,
  secrets.dispatchToken.keyName, secrets.icMsBearerToken.keyName, secrets.idMsBearerToken.keyName
                the eight older credentials: secret.yaml writes each under its key name, and deployment.yaml, nlp-ms.embeddingsEnv and the
                KNOWLEDGE_INGESTION_OPENAI_KEY_NAME and KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME variables read it. Where a template falls
                back to a name when the value is empty (secrets.aiProviderKeyName, secrets.customEmbeddings.keyName), so does this list.
  mcpServers.<name>.auth.token|headers|oauth.existingSecret.key
                for an enabled server whose existingSecret.name is the Secret (deployment.yaml reads that key)
  knowledgeSync.sources[<n>].repository.secretRef.key
                when knowledgeSync is enabled and the source's secretRef.name is the Secret (kb-sync-cronjob.yaml reads it)
  postgres.external.existingSecretName
                when postgres is external (postgres.enabled false, a host set) and the name is the Secret: the key is the fixed "password"
  postgres.credentials.server|retention.existingSecretName
                the same, for the database roles' passwords (GitHub #423), unless postgres.credentials.mode is single; retention only
                while auditRetention.enabled
Not in the list, because the chart reads no other key of that Secret: the two plugin keys themselves (compared with each other by nlp-ms.pluginAuth),
and the KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME variable, which is the worker key. A collision among the keys of this list is not checked: it is
not new, and no existing release may start failing for a reason #619 did not create. A value that is absent, null or empty is skipped.
*/}}
{{- define "nlp-ms.secretOtherKeys" -}}
{{- $secrets := .Values.secrets | default dict -}}
{{- $secretName := include "nlp-ms.textOrEmpty" (dig "name" nil $secrets) -}}
{{- $keys := list -}}
{{- range $spec := list
  (dict "path" "secrets.auth.keyName" "value" (dig "auth" "keyName" nil $secrets) "default" "")
  (dict "path" "secrets.anthropic.keyName" "value" (dig "anthropic" "keyName" nil $secrets) "default" "")
  (dict "path" "secrets.openai.keyName" "value" (dig "openai" "keyName" nil $secrets) "default" "")
  (dict "path" "secrets.aiProviderKeyName" "value" (dig "aiProviderKeyName" nil $secrets) "default" "ai-provider-key")
  (dict "path" "secrets.customEmbeddings.keyName" "value" (dig "customEmbeddings" "keyName" nil $secrets) "default" "custom-embeddings-api-key")
  (dict "path" "secrets.dispatchToken.keyName" "value" (dig "dispatchToken" "keyName" nil $secrets) "default" "")
  (dict "path" "secrets.icMsBearerToken.keyName" "value" (dig "icMsBearerToken" "keyName" nil $secrets) "default" "")
  (dict "path" "secrets.idMsBearerToken.keyName" "value" (dig "idMsBearerToken" "keyName" nil $secrets) "default" "")
-}}
{{- $name := include "nlp-ms.textOrEmpty" $spec.value | default $spec.default -}}
{{- if $name -}}
{{- $keys = append $keys (dict "path" $spec.path "name" $name) -}}
{{- end -}}
{{- end -}}
{{- if $secretName -}}
{{- /* The references to the Secret from outside secrets.*: only a reference whose Secret name is this one reads one of its keys. */ -}}
{{- $servers := .Values.mcpServers -}}
{{- if kindIs "map" $servers -}}
{{- range $serverName, $config := $servers -}}
{{- if kindIs "map" $config -}}
{{- if and $config.enabled (kindIs "map" $config.auth) -}}
{{- range $kind := list "token" "headers" "oauth" -}}
{{- $block := index $config.auth $kind -}}
{{- if kindIs "map" $block -}}
{{- $ref := index $block "existingSecret" -}}
{{- if kindIs "map" $ref -}}
{{- if eq (include "nlp-ms.textOrEmpty" (index $ref "name")) $secretName -}}
{{- with (include "nlp-ms.textOrEmpty" (index $ref "key")) -}}
{{- $keys = append $keys (dict "path" (printf "mcpServers.%s.auth.%s.existingSecret.key" $serverName $kind) "name" .) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $sync := .Values.knowledgeSync -}}
{{- if kindIs "map" $sync -}}
{{- if and $sync.enabled (kindIs "slice" $sync.sources) -}}
{{- range $index, $source := $sync.sources -}}
{{- if kindIs "map" $source -}}
{{- $repository := index $source "repository" -}}
{{- if kindIs "map" $repository -}}
{{- $ref := index $repository "secretRef" -}}
{{- if kindIs "map" $ref -}}
{{- if eq (include "nlp-ms.textOrEmpty" (index $ref "name")) $secretName -}}
{{- with (include "nlp-ms.textOrEmpty" (index $ref "key")) -}}
{{- $keys = append $keys (dict "path" (printf "knowledgeSync.sources[%d].repository.secretRef.key" $index) "name" .) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $postgres := .Values.postgres -}}
{{- if kindIs "map" $postgres -}}
{{- $external := index $postgres "external" -}}
{{- if kindIs "map" $external -}}
{{- if and (not $postgres.enabled) (index $external "host") -}}
{{- if eq (include "nlp-ms.textOrEmpty" (index $external "existingSecretName")) $secretName -}}
{{- $keys = append $keys (dict "path" "postgres.external.existingSecretName (read at the fixed key password)" "name" "password") -}}
{{- end -}}
{{- $credentials := $postgres.credentials | default dict -}}
{{- if ne (toString (dig "mode" "separate" $credentials)) "single" -}}
{{- range $role := list "server" "retention" -}}
{{- $entry := dig $role dict $credentials | default dict -}}
{{- if and (or (eq $role "server") $.Values.auditRetention.enabled) (eq (include "nlp-ms.textOrEmpty" (dig "existingSecretName" nil $entry)) $secretName) -}}
{{- $keys = append $keys (dict "path" (printf "postgres.credentials.%s.existingSecretName (read at the fixed key password)" $role) "name" "password") -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- dict "keys" $keys | toJson -}}
{{- end -}}

{{/*
Who owns the Secret secrets.name in this release: "chart" when at least one credential value is supplied (the chart renders the
Secret and writes every key of it, and nothing may be added to it by hand), "operator" when none is (the chart renders no Secret
and never touches it). The ten values are the eight credentials of secret.yaml before #619 and the two plugin tokens. secret.yaml,
the render guard and the checksum annotation all read this one definition through nlp-ms.pluginAuth, so they cannot disagree.
A credential added to secret.yaml later must be added here, and to tests/unit/helm/plugin-auth-wiring.test.ts and the dev scripts.
The two plugin token values are trimmed before compact (audit finding A-003) with nlp-ms.pluginTokenTrim, the plugin's own trim (Cross-Agent
Review CR-002): the plugin and its callers trim a token, so a value of spaces, newlines and U+FEFF is no token, and it does not make the chart
the owner of the Secret. The eight older credentials are not trimmed: how they are read is not changed by #619. Takes the chart root.
*/}}
{{- define "nlp-ms.secretOwner" -}}
{{- $secrets := .Values.secrets | default dict -}}
{{- $supplied := compact (list
  (dig "auth" "token" "" $secrets)
  (dig "anthropic" "apiKey" "" $secrets)
  (dig "openai" "apiKey" "" $secrets)
  (dig "customEmbeddings" "apiKey" "" $secrets)
  (dig "aiProviderKey" "" $secrets)
  (dig "dispatchToken" "token" "" $secrets)
  (dig "icMsBearerToken" "token" "" $secrets)
  (dig "idMsBearerToken" "token" "" $secrets)
  (include "nlp-ms.pluginTokenValue" (dict "root" . "block" "pluginServerToken") | include "nlp-ms.pluginTokenTrim")
  (include "nlp-ms.pluginTokenValue" (dict "root" . "block" "pluginWorkerToken") | include "nlp-ms.pluginTokenTrim")
) -}}
{{- ternary "chart" "operator" (gt (len $supplied) 0) -}}
{{- end -}}

{{/*
The authentication state of the agentic-tools plugin, as JSON (use `| fromJson`). Takes the chart root. Keys:
  enabled     the plugin is enabled and plugins.agentic-tools.auth.enabled is not false: the plugin gets both tokens, and the server,
              the KB sync pods and the KB reconcile pods get their own, each with its tokenEnvVar. An external plugin (an endpoint and
              no image) counts: the callers send the credential to it, and the operator who deploys it gives it the same Secret keys.
  optOut      the plugin is enabled and auth.enabled is false: the plugin gets AGENTIC_TOOLS_AUTH_DISABLED=true and nothing else
  chartOwned  the chart renders the Secret (nlp-ms.secretOwner)
  serverKey, workerKey  the keys of the two tokens in the Secret
  envName     the variable the callers read their token from (PLUGIN_AUTH_<NAME>, the shape of MCP_AUTH_<NAME>), and tokenEnvVar names
  checksum    only when chartOwned and enabled: the SHA-256 of the two token values, for the pod annotation checksum/plugin-auth. Never
              the values, and absent otherwise (an operator-owned Secret has nothing the chart can hash)
The render guard is here, so every template that asks fails the same way: when the chart owns the Secret and authentication is on,
both token values must be supplied (a whitespace-only value is not supplied), differ after trimming, and be a token the plugin
accepts (trimmed with nlp-ms.pluginTokenTrim, which removes what the plugin's JavaScript trim removes, U+FEFF included, CR-002; then 32 or
more characters, all visible ASCII: the rule of packages/agentic-tools/src/auth.ts, so a value the plugin
would refuse at start fails here and not as a crash loop during `helm upgrade --wait`; the message names the value and never
prints it; a U+0085 is refused wherever it stands, because Go's trim removes it and the plugin's JavaScript trim does not, audit
finding A-005). A plugin key name that is used must differ from the other plugin key name and from every other key name of the Secret
(nlp-ms.secretOtherKeys lists them from the values, CR-001): the message names the two values and the key. A plugin key is used with
authentication on, whatever owns the Secret, and also when the chart owns the Secret and the key's token is supplied, because secret.yaml
writes it whether or not anything reads it (GitHub #696: with authentication off, or the plugin disabled, the check used to be skipped and
the Secret could hold one key twice).
The chart stores a token as supplied, untrimmed, and the plugin and its callers trim it when they read it. Whenever the plugin is enabled,
with authentication on or off, plugins.agentic-tools.env and plugins.agentic-tools.envFrom must each be a list or unset (audit finding A-007), and an entry of plugins.agentic-tools.env that is
named AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN or AGENTIC_TOOLS_WORKER_TOKEN fails the render: the plugin's env is rendered
after the chart's entries and Kubernetes keeps the last entry of a name, so such an entry would switch authentication off while NOTES.txt
says it is enforced, or inline a token over the secretKeyRef (audit finding A-004). The message lists each offending name once. Every entry of
plugins.agentic-tools.env must be a map whose name is a non-empty string, or the render fails with the index and the Go kind of the entry and never
its value (audit finding A-008): the guard reads the name of every entry, so it must not meet one it cannot read.
No credential is supplied by the chart itself (no randAlphaNum, no lookup: the chart never generates a token).
*/}}
{{- define "nlp-ms.pluginAuth" -}}
{{- $plugin := index (.Values.plugins | default dict) "agentic-tools" -}}
{{- $wired := false -}}
{{- $switch := true -}}
{{- if kindIs "map" $plugin -}}
{{- if $plugin.enabled -}}
{{- $wired = true -}}
{{- $auth := dig "auth" nil $plugin -}}
{{- if not (or (kindIs "invalid" $auth) (kindIs "map" $auth)) -}}
{{- fail (printf "plugins.agentic-tools.auth is a %s, but it must be a map with the key enabled (false switches authentication of the plugin off). Remove it to keep authentication on." (kindOf $auth)) -}}
{{- end -}}
{{- $switch = dig "enabled" true ($auth | default dict) -}}
{{- if not (kindIs "bool" $switch) -}}
{{- fail (printf "plugins.agentic-tools.auth.enabled is %s, but it must be true or false (false switches authentication of the plugin off). A string such as \"false\" is not read as false: use --set, not --set-string, or a boolean in the values file." (toJson $switch)) -}}
{{- end -}}
{{- /* The plugin's env is rendered after the chart's AGENTIC_TOOLS_* entries (plugin-deployment.yaml) and Kubernetes keeps the last entry
       of a name. Only the names are read and printed, never an entry's value. envFrom cannot be read at render time (values.yaml says so).
       env and envFrom must each be a list or unset (audit finding A-007): the loop below reads the names of a list, so another shape
       (a map, a string, a number) would go unread, and the one thing that stopped it was an unrelated loop of plugin-deployment.yaml (the PORT
       loop, which fails for a map of lists and not for a map of maps). The guard says it itself and names the key. Nothing of the value is printed. */ -}}
{{- range $listKey := list "env" "envFrom" -}}
{{- $shape := dig $listKey nil $plugin -}}
{{- if not (or (kindIs "invalid" $shape) (kindIs "slice" $shape)) -}}
{{- fail (printf "plugins.agentic-tools.%s is a %s, but it must be a list (or unset). The chart keeps the variables it owns (AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN) out of the plugin's env by checking the entries of that list, and it cannot vouch for any other shape. Write it as a list: %[1]s: [] is an empty list and is accepted. On an upgrade with --reuse-values a stored value is not dropped by deleting the key or by setting it to null, so pass --set-json 'plugins.agentic-tools.%[1]s=[]'. The value is not printed here." $listKey (kindOf $shape)) -}}
{{- end -}}
{{- end -}}
{{- /* Every entry of the list must be a map whose name is a non-empty string (audit finding A-008): the loop below reads the name, so an entry it cannot read
       (a string, null, a nested list, a number, a map with no name, a capitalised Name or a name that is not a string) would go unread, and the one thing that
       stopped some of them was the PORT loop of plugin-deployment.yaml, which an external plugin never reaches. The message gives the index and the Go kind
       (a null reads "null", for Go's "invalid") and never the entry's value. */ -}}
{{- $entryTail := "The chart keeps the variables it owns (AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN) out of the plugin's env by reading the name of every entry, and it cannot vouch for an entry it cannot read. Write the entry as a map with a name (lower case) and a value or a valueFrom, or remove it. The value is not printed here." -}}
{{- $offending := list -}}
{{- $pluginEnv := dig "env" nil $plugin -}}
{{- if kindIs "slice" $pluginEnv -}}
{{- range $index, $entry := $pluginEnv -}}
{{- if not (kindIs "map" $entry) -}}
{{- fail (printf "plugins.agentic-tools.env[%d] is %s, but each entry must be a map with a string name. %s" $index (ternary "null" (printf "a %s" (kindOf $entry)) (kindIs "invalid" $entry)) $entryTail) -}}
{{- end -}}
{{- $envName := dig "name" nil $entry -}}
{{- if kindIs "invalid" $envName -}}
{{- fail (printf "plugins.agentic-tools.env[%d] is a map with no name, but each entry must be a map with a string name. %s" $index $entryTail) -}}
{{- end -}}
{{- if not (kindIs "string" $envName) -}}
{{- fail (printf "plugins.agentic-tools.env[%d] is a map whose name is a %s, but each entry must be a map with a string name. %s" $index (kindOf $envName) $entryTail) -}}
{{- end -}}
{{- if not $envName -}}
{{- fail (printf "plugins.agentic-tools.env[%d] is a map whose name is empty, but each entry must be a map with a string name. %s" $index $entryTail) -}}
{{- end -}}
{{- if and (has $envName (list "AGENTIC_TOOLS_AUTH_DISABLED" "AGENTIC_TOOLS_SERVER_TOKEN" "AGENTIC_TOOLS_WORKER_TOKEN")) (not (has $envName $offending)) -}}
{{- $offending = append $offending $envName -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $offending -}}
{{- /* The wording follows the count (finding N1): one name reads as it always did, several are named once each, in the order of the list. */ -}}
{{- $words := ternary (dict "owns" "those variables" "subject" "env entries of those names are" "verb" "override them" "would" "they would" "remove" "Remove the entries." "tail" "The values of the entries are not printed here.") (dict "owns" "that variable" "subject" "an env entry of that name is" "verb" "overrides it" "would" "it would" "remove" "Remove the entry." "tail" "The value of the entry is not printed here.") (gt (len $offending) 1) -}}
{{- fail (printf "plugins.agentic-tools.env names %s, but the chart owns %s of the plugin: %s rendered after the chart's and %s, so %s switch authentication off while the notes say it is enforced, or put a token into the Deployment in place of the Secret reference. %s To switch authentication off set plugins.agentic-tools.auth.enabled=false; to give the plugin its tokens supply secrets.pluginServerToken.token and secrets.pluginWorkerToken.token, or add their keys to the Secret you manage yourself. %s" (join ", " $offending) $words.owns $words.subject $words.verb $words.would $words.remove $words.tail) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $enabled := and $wired $switch -}}
{{- $optOut := and $wired (not $switch) -}}
{{- $chartOwned := eq (include "nlp-ms.secretOwner" .) "chart" -}}
{{- $serverKey := include "nlp-ms.pluginTokenKey" (dict "root" . "block" "pluginServerToken" "default" "plugin-server-token") -}}
{{- $workerKey := include "nlp-ms.pluginTokenKey" (dict "root" . "block" "pluginWorkerToken" "default" "plugin-worker-token") -}}
{{- /* The values as supplied, which secret.yaml writes and the checksum covers, and trimmed, which is what the plugin and its callers use
       (nlp-ms.pluginTokenTrim: JavaScript's trim() as the plugin runs it, not Sprig's trim, which keeps U+FEFF and drops U+0085). */ -}}
{{- $serverToken := include "nlp-ms.pluginTokenValue" (dict "root" . "block" "pluginServerToken") -}}
{{- $workerToken := include "nlp-ms.pluginTokenValue" (dict "root" . "block" "pluginWorkerToken") -}}
{{- $serverTrimmed := include "nlp-ms.pluginTokenTrim" $serverToken -}}
{{- $workerTrimmed := include "nlp-ms.pluginTokenTrim" $workerToken -}}
{{- /* Which plugin keys are used: with authentication on both are read, and secret.yaml writes a supplied token into a chart-owned
       Secret whether or not anything reads it (GitHub #696), by the same "not empty" test as here. */ -}}
{{- $serverKeyUsed := or $enabled (and $chartOwned (ne $serverToken "")) -}}
{{- $workerKeyUsed := or $enabled (and $chartOwned (ne $workerToken "")) -}}
{{- if and $serverKeyUsed $workerKeyUsed (eq $serverKey $workerKey) -}}
{{- fail (printf "secrets.pluginServerToken.keyName and secrets.pluginWorkerToken.keyName are both %q, but the two tokens need two different keys of the Secret." $serverKey) -}}
{{- end -}}
{{- /* Cross-Agent Review CR-001: a plugin key name must not equal any other key name of the Secret either. Two credentials under one key is one
       entry for two purposes: a Secret the chart renders would carry the key twice (the manifest is rejected, or one value replaces the other,
       so the plugin token could replace the server's own credential), and a Secret the operator manages cannot hold two values under one key.
       The other names are read from the values (nlp-ms.secretOtherKeys), so a name an operator changed is compared as changed. A collision
       among those names themselves is not checked: it is not new. The message names the two values and the key, never a token. */ -}}
{{- $usedPluginKeys := list -}}
{{- if $serverKeyUsed -}}
{{- $usedPluginKeys = append $usedPluginKeys (dict "path" "secrets.pluginServerToken.keyName" "key" $serverKey) -}}
{{- end -}}
{{- if $workerKeyUsed -}}
{{- $usedPluginKeys = append $usedPluginKeys (dict "path" "secrets.pluginWorkerToken.keyName" "key" $workerKey) -}}
{{- end -}}
{{- if $usedPluginKeys -}}
{{- $otherKeys := (include "nlp-ms.secretOtherKeys" . | fromJson).keys -}}
{{- $secretName := .Values.secrets.name -}}
{{- range $pluginKey := $usedPluginKeys -}}
{{- range $other := $otherKeys -}}
{{- if eq $other.name $pluginKey.key -}}
{{- fail (printf "%s and %s are both %q, but the plugin token needs a key of its own in the Secret %q: where the chart renders that Secret it would write the key twice (the manifest is rejected, or one value replaces the other), and in a Secret you manage one entry cannot hold two credentials. Set %s to a name no other key of that Secret uses." $pluginKey.path $other.path $pluginKey.key $secretName $pluginKey.path) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $enabled -}}
{{- if $chartOwned -}}
{{- if or (not $serverTrimmed) (not $workerTrimmed) -}}
{{- fail (printf "The chart renders the Secret %q (a secrets.* credential value is supplied, so the chart owns every key of it) and plugins.agentic-tools.auth.enabled is true, so the plugin needs two different tokens. Choose one: (1) supply both secrets.pluginServerToken.token and secrets.pluginWorkerToken.token (for example openssl rand -hex 32 for each, in a values file that only you can read, not on the command line); (2) set plugins.agentic-tools.auth.enabled=false to keep an open plugin (see plugins.agentic-tools.auth in values.yaml for the risk); (3) supply no secrets.* value at all and manage the whole Secret yourself: add the keys %q and %q to it before the upgrade." .Values.secrets.name $serverKey $workerKey) -}}
{{- end -}}
{{- if eq $serverTrimmed $workerTrimmed -}}
{{- fail "secrets.pluginServerToken.token and secrets.pluginWorkerToken.token hold the same value, but the plugin refuses to start with two equal tokens (a worker credential equal to the server's would carry the server's reach). Supply two different values." -}}
{{- end -}}
{{- /* The plugin's own rule (auth.ts): 32 or more characters, all visible ASCII (0x21 to 0x7E). The message says which clause a value fails and
       never prints the value. U+0085 (NEL) is looked for in the value as supplied, before it is trimmed (audit finding A-005): Go's trim (Sprig)
       removes it and JavaScript's String.prototype.trim(), which the plugin and its callers use, does not, so a value with a NEL at an edge
       would pass the trimmed checks below, be written to the Secret and then be refused by the plugin at start. It is not visible ASCII, so it
       is reported under that clause, wherever it stands. The other characters both languages trim at the edges (a no-break space, U+2028, U+2029,
       U+1680, U+3000, a vertical tab, a form feed) stay allowed, and the trimming itself is unchanged. */ -}}
{{- $refused := list -}}
{{- range $entry := list (dict "name" "secrets.pluginServerToken.token" "token" $serverTrimmed "raw" $serverToken) (dict "name" "secrets.pluginWorkerToken.token" "token" $workerTrimmed "raw" $workerToken) -}}
{{- $nel := contains "\u0085" $entry.raw -}}
{{- if or $nel (not (regexMatch "^[!-~]{32,}$" $entry.token)) -}}
{{- if or $nel (not (regexMatch "^[!-~]*$" $entry.token)) -}}
{{- $refused = append $refused (printf "%s contains a character that is not visible ASCII (a space, a control character or a non-ASCII character)" $entry.name) -}}
{{- else -}}
{{- $refused = append $refused (printf "%s has fewer than 32 characters" $entry.name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $refused -}}
{{- fail (printf "Plugin authentication is not configured correctly: %s. The plugin refuses to start with such a value (it would crash-loop during the rollout), so the render stops here. After trimming, a token needs 32 or more characters, all visible ASCII (0x21 to 0x7E: no space, no control character, no non-ASCII character), for example the output of openssl rand -hex 32. The value is not printed here. Choose one: (1) supply a valid value; (2) set plugins.agentic-tools.auth.enabled=false to keep an open plugin (see plugins.agentic-tools.auth in values.yaml for the risk); (3) supply no secrets.* value at all and manage the whole Secret yourself." (join "; " $refused)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $checksum := "" -}}
{{- if and $enabled $chartOwned -}}
{{- $checksum = dict "server" $serverToken "worker" $workerToken | toJson | sha256sum -}}
{{- end -}}
{{- dict "enabled" $enabled "optOut" $optOut "chartOwned" $chartOwned "serverKey" $serverKey "workerKey" $workerKey "envName" (printf "PLUGIN_AUTH_%s" ("agentic-tools" | upper | replace "-" "_")) "checksum" $checksum | toJson -}}
{{- end -}}

{{/*
The env entry that gives a caller of the plugin its credential, or nothing when authentication is off, so the entry and the tokenEnvVar
of the same caller (nlp-ms.pluginsConfig, kb-sync-cronjob.yaml, kb-reconcile-cronjob.yaml) are present together or absent together.
The entry is a secretKeyRef, optional: the client then fails the request at once and names the variable if the key is missing, where
a plugin pod whose key is missing does not start (plugin-deployment.yaml, not optional). class is "server" (the server token, for the
server) or "worker" (the worker token, for the KB sync and KB reconcile pods). Usage:
  {{- with (include "nlp-ms.pluginAuthEnv" (dict "root" . "class" "server")) }}
  {{- . | nindent 8 }}
  {{- end }}
*/}}
{{- define "nlp-ms.pluginAuthEnv" -}}
{{- if not (has .class (list "server" "worker")) -}}
{{- fail (printf "nlp-ms.pluginAuthEnv needs class server or worker, not %q" .class) -}}
{{- end -}}
{{- $pluginAuth := include "nlp-ms.pluginAuth" .root | fromJson -}}
{{- if $pluginAuth.enabled -}}
- name: {{ $pluginAuth.envName }}
  valueFrom:
    secretKeyRef:
      name: {{ .root.Values.secrets.name | quote }}
      key: {{ ternary $pluginAuth.serverKey $pluginAuth.workerKey (eq .class "server") | quote }}
      optional: true
{{- end -}}
{{- end -}}

{{/*
"true" (otherwise nothing) when the chart renders the NetworkPolicy of the agentic-tools plugin: the chart deploys the plugin (it is
enabled and has an image) and plugins.agentic-tools.networkPolicy.enabled is not false. Absent, which is what a release upgraded
with --reuse-values from before #619 has, means on. A value that is not a boolean fails the render. Takes the chart root.
*/}}
{{- define "nlp-ms.pluginNetworkPolicy" -}}
{{- $plugin := index (.Values.plugins | default dict) "agentic-tools" -}}
{{- if kindIs "map" $plugin -}}
{{- if and $plugin.enabled $plugin.image -}}
{{- $policy := dig "networkPolicy" nil $plugin -}}
{{- if not (or (kindIs "invalid" $policy) (kindIs "map" $policy)) -}}
{{- fail (printf "plugins.agentic-tools.networkPolicy is a %s, but it must be a map with the key enabled (false renders no NetworkPolicy for the plugin). Remove it to keep the policy on." (kindOf $policy)) -}}
{{- end -}}
{{- $on := dig "enabled" true ($policy | default dict) -}}
{{- if not (kindIs "bool" $on) -}}
{{- fail (printf "plugins.agentic-tools.networkPolicy.enabled is %s, but it must be true or false (false renders no NetworkPolicy for the plugin). A string such as \"false\" is not read as false: use --set, not --set-string, or a boolean in the values file." (toJson $on)) -}}
{{- end -}}
{{- if $on -}}true{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- /*
TLS between the agentic-tools plugin and its callers (GitHub #646; OpenSpec change add-plugin-tls, design D3 and D8): the one
reading of plugins.agentic-tools.tls, which also runs its render guards. Returns JSON: "enabled", and with TLS on "secretName",
"caConfigMap" and "caKey". Takes the chart root. An absent tls, which is what a release upgraded with --reuse-values from before
it has, is off, and with TLS off nothing else is checked.
With TLS on the render fails where a caller could still send its token in clear, or a pod could not start: no CA bundle, no
certificate Secret for a plugin the chart deploys, an endpoint that is not https, a certificate path of the operator's own, or an
extraEnv entry that would replace what the server's and the ingest Job's plugin settings say (the server reads
NLP_MS_PLUGINS_CONFIG before the mounted file). Whether the objects exist, and whether the certificate fits the bundle, cannot be
checked here.
*/ -}}
{{- define "nlp-ms.pluginTls" -}}
{{- $plugin := index (.Values.plugins | default dict) "agentic-tools" | default dict -}}
{{- $tls := dig "tls" nil $plugin -}}
{{- if not (or (kindIs "invalid" $tls) (kindIs "map" $tls)) -}}
{{- fail (printf "plugins.agentic-tools.tls is %s, but it must be a map with the keys enabled, secretName and caBundle." (toJson $tls)) -}}
{{- end -}}
{{- $tls = $tls | default dict -}}
{{- $enabled := dig "enabled" nil $tls -}}
{{- if not (or (kindIs "invalid" $enabled) (kindIs "bool" $enabled)) -}}
{{- fail (printf "plugins.agentic-tools.tls.enabled is %s, but it must be true or false (--set-string gives a string: use --set)." (toJson $enabled)) -}}
{{- end -}}
{{- $result := dict "enabled" false -}}
{{- if $enabled -}}
{{- $bundle := dig "caBundle" nil $tls | default dict -}}
{{- if not (kindIs "map" $bundle) -}}
{{- fail (printf "plugins.agentic-tools.tls.caBundle is %s, but it must be a map with the keys configMapName and key." (toJson $bundle)) -}}
{{- end -}}
{{- $configMap := dig "configMapName" "" $bundle | default "" | toString -}}
{{- if not $configMap -}}
{{- fail "plugins.agentic-tools.tls.enabled is true and plugins.agentic-tools.tls.caBundle.configMapName is empty: every caller verifies the plugin against the CA certificate(s) in that ConfigMap. Name it, or set plugins.agentic-tools.tls.enabled=false (GitHub #646)." -}}
{{- end -}}
{{- $secretName := dig "secretName" "" $tls | default "" | toString -}}
{{- if and $plugin.enabled $plugin.image (not $secretName) -}}
{{- fail "plugins.agentic-tools.tls.enabled is true and plugins.agentic-tools.tls.secretName is empty: the chart deploys the plugin, which serves TLS with the certificate and key in that Secret. Name it, or set plugins.agentic-tools.tls.enabled=false (GitHub #646)." -}}
{{- end -}}
{{- if and $plugin.endpoint (not (hasPrefix "https://" (lower (toString $plugin.endpoint)))) -}}
{{- fail "plugins.agentic-tools.endpoint does not start with https://, which it must with plugins.agentic-tools.tls.enabled: over http the token would travel in clear (GitHub #646)." -}}
{{- end -}}
{{- if kindIs "slice" $plugin.env -}}
{{- range $plugin.env -}}
{{- if and (kindIs "map" .) (has (toString .name) (list "AGENTIC_TOOLS_TLS_CERT_FILE" "AGENTIC_TOOLS_TLS_KEY_FILE")) -}}
{{- fail (printf "plugins.agentic-tools.env sets %s, which with plugins.agentic-tools.tls.enabled the chart sets itself, from tls.secretName. Remove it (GitHub #646)." .name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if kindIs "slice" .Values.extraEnv -}}
{{- range .Values.extraEnv -}}
{{- if and (kindIs "map" .) (has (toString .name) (list "NLP_MS_PLUGINS_CONFIG" "KNOWLEDGE_INGESTION_PLUGIN_URL" "KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP" "KNOWLEDGE_INGESTION_PLUGIN_CA_KEY")) -}}
{{- fail (printf "extraEnv sets %s, which with plugins.agentic-tools.tls.enabled the chart sets itself: a plaintext URL there would send the token in clear. Give another URL in plugins.agentic-tools.endpoint (GitHub #646)." .name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $result = dict "enabled" true "secretName" $secretName "caConfigMap" $configMap "caKey" (dig "key" "" $bundle | default "ca.crt" | toString) -}}
{{- end -}}
{{- toJson $result -}}
{{- end -}}

{{- /*
The CA bundle a caller of the plugin mounts with TLS on (design D7), as a volume and its mount. The bundle is a ConfigMap mounted
as a directory, so a replaced bundle reaches a running pod, and no caller mounts the plugin's Secret. The path is what the callers'
caCertFile names, and what the ingest Job builder and the admission policy hold. Take the result of nlp-ms.pluginTls.
*/ -}}
{{- define "nlp-ms.pluginCaVolume" -}}
- name: plugin-ca
  configMap:
    name: {{ .caConfigMap | quote }}
    items:
    - key: {{ .caKey | quote }}
      path: ca.crt
{{- end -}}

{{- define "nlp-ms.pluginCaVolumeMount" -}}
- name: plugin-ca
  mountPath: /etc/nlp-ms-plugin-ca
  readOnly: true
{{- end -}}

{{- /* The caCertFile of the plugin entry of a caller, with TLS on. */ -}}
{{- define "nlp-ms.pluginCaFile" -}}
/etc/nlp-ms-plugin-ca/ca.crt
{{- end -}}

{{- /*
"true" when the chart renders the NetworkPolicy of its Qdrant (qdrant-networkpolicy.yaml, GitHub issue #725): the chart deploys
Qdrant and qdrant.networkPolicy.enabled is not false. The key is absent, not defaulted, in the values of a release upgraded with
`helm upgrade --reuse-values` from before this change, which means on. A value that is not a map, or an `enabled` that is not a boolean,
fails the render, so a misspelled "off" is never read as on.
*/}}
{{- define "nlp-ms.qdrantNetworkPolicy" -}}
{{- if hasKey .Subcharts "qdrant" -}}
{{- $policy := dig "networkPolicy" nil (.Values.qdrant | default dict) -}}
{{- if not (or (kindIs "invalid" $policy) (kindIs "map" $policy)) -}}
{{- fail (printf "qdrant.networkPolicy is a %s, but it must be a map with the key enabled (false renders no NetworkPolicy for the chart's Qdrant). Remove it to keep the policy on." (kindOf $policy)) -}}
{{- end -}}
{{- $on := dig "enabled" true ($policy | default dict) -}}
{{- if not (kindIs "bool" $on) -}}
{{- fail (printf "qdrant.networkPolicy.enabled is %s, but it must be true or false (false renders no NetworkPolicy for the chart's Qdrant). A string such as \"false\" is not read as false: use --set, not --set-string, or a boolean in the values file." (toJson $on)) -}}
{{- end -}}
{{- if $on -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Whether the server requires its bearer token (GitHub issue #806): "true", or "" for auth.enabled: false, which gives the server
NLP_MS_AUTH_DISABLED=true and no token. An absent or null auth, or auth.enabled, is true, so a --reuse-values upgrade from a
chart without the value requires authentication. Anything but a boolean fails the render, so "false" is read as neither.
Takes the chart root.
*/}}
{{- define "nlp-ms.authEnabled" -}}
{{- $auth := .Values.auth -}}
{{- if not (or (kindIs "invalid" $auth) (kindIs "map" $auth)) -}}
{{- fail (printf "auth is a %s, but it must be a map with the key enabled (false switches authentication of the server off). Remove it to keep authentication on." (kindOf $auth)) -}}
{{- end -}}
{{- $switch := dig "enabled" true ($auth | default dict) -}}
{{- if kindIs "invalid" $switch -}}
{{- $switch = true -}}
{{- end -}}
{{- if not (kindIs "bool" $switch) -}}
{{- fail (printf "auth.enabled is %s, but it must be true or false (false switches authentication of the server off). A string such as \"false\" is not read as false: use --set, not --set-string, or a boolean in the values file." (toJson $switch)) -}}
{{- end -}}
{{- if $switch -}}true{{- end -}}
{{- end -}}

{{/*
Named callers (OpenSpec change add-per-caller-authentication, design D12). Returns JSON: {"enabled": false} without
callerAuth.existingSecret, else "enabled": true with "secret", "key", "sharedEnabled" and "sharedRoles" (comma separated).
The render guards are here: shared token settings without a callers Secret would leave an operator believing the token is
restricted when it is not, and with one, auth.enabled=false or an extraEnv entry of a name the chart sets would undo it.
Every value may be absent, as after a --reuse-values upgrade from a chart without callerAuth.
*/}}
{{- define "nlp-ms.callerAuth" -}}
{{- $callerAuth := .Values.callerAuth -}}
{{- if not (or (kindIs "invalid" $callerAuth) (kindIs "map" $callerAuth)) -}}
{{- fail (printf "callerAuth is a %s, but it must be a map with the keys existingSecret, key and sharedToken." (kindOf $callerAuth)) -}}
{{- end -}}
{{- $callerAuth = $callerAuth | default dict -}}
{{- $secret := $callerAuth.existingSecret -}}
{{- if kindIs "invalid" $secret -}}
{{- $secret = "" -}}
{{- end -}}
{{- if not (kindIs "string" $secret) -}}
{{- fail (printf "callerAuth.existingSecret is %s, but it must be the name of a Secret (a string), or empty." (toJson $secret)) -}}
{{- end -}}
{{- $sharedToken := $callerAuth.sharedToken -}}
{{- if not (or (kindIs "invalid" $sharedToken) (kindIs "map" $sharedToken)) -}}
{{- fail (printf "callerAuth.sharedToken is a %s, but it must be a map with the keys enabled and roles." (kindOf $sharedToken)) -}}
{{- end -}}
{{- $sharedToken = $sharedToken | default dict -}}
{{- $sharedEnabled := $sharedToken.enabled -}}
{{- if kindIs "invalid" $sharedEnabled -}}
{{- $sharedEnabled = true -}}
{{- end -}}
{{- if not (kindIs "bool" $sharedEnabled) -}}
{{- fail (printf "callerAuth.sharedToken.enabled is %s, but it must be true or false. A string such as \"false\" is not read as false: use --set, not --set-string, or a boolean in the values file." (toJson $sharedEnabled)) -}}
{{- end -}}
{{- $roles := $sharedToken.roles -}}
{{- if kindIs "invalid" $roles -}}
{{- $roles = list -}}
{{- end -}}
{{- if not (kindIs "slice" $roles) -}}
{{- fail (printf "callerAuth.sharedToken.roles is %s, but it must be a list of the roles override-approver, knowledge-writer, proxy-writer." (toJson $roles)) -}}
{{- end -}}
{{- range $role := $roles -}}
{{- if not (has (toString $role) (list "override-approver" "knowledge-writer" "proxy-writer")) -}}
{{- fail (printf "callerAuth.sharedToken.roles names %s, which is not a role. The roles are override-approver, knowledge-writer, proxy-writer." (toJson $role)) -}}
{{- end -}}
{{- end -}}
{{- if not $secret -}}
{{- if or (not $sharedEnabled) $roles -}}
{{- fail "callerAuth.sharedToken is changed, but callerAuth.existingSecret is empty: the shared token settings apply only with a callers Secret. Set callerAuth.existingSecret, or leave callerAuth.sharedToken at its defaults." -}}
{{- end -}}
{{- dict "enabled" false | toJson -}}
{{- else -}}
{{- if not (include "nlp-ms.authEnabled" .) -}}
{{- fail "auth.enabled is false, but callerAuth.existingSecret is set: named callers need authentication. Set auth.enabled=true, or leave callerAuth.existingSecret empty." -}}
{{- end -}}
{{- range $index, $entry := .Values.extraEnv -}}
{{- if kindIs "map" $entry -}}
{{- $name := toString (get $entry "name") -}}
{{- if has $name (list "NLP_MS_AUTH_TOKEN" "NLP_MS_CALLERS_FILE" "NLP_MS_SHARED_TOKEN_ENABLED" "NLP_MS_SHARED_TOKEN_ROLES") -}}
{{- fail (printf "callerAuth.existingSecret is set, but extraEnv entry %d defines %s. The chart sets that variable, and extraEnv would replace it. Remove it from extraEnv." (int $index) $name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $key := $callerAuth.key -}}
{{- if kindIs "invalid" $key -}}
{{- $key = "callers.json" -}}
{{- end -}}
{{- if not (and (kindIs "string" $key) $key) -}}
{{- fail (printf "callerAuth.key is %s, but it must be the key of the callers file in the Secret callerAuth.existingSecret (a string such as callers.json)." (toJson $key)) -}}
{{- end -}}
{{- dict "enabled" true "secret" $secret "key" $key "sharedEnabled" $sharedEnabled "sharedRoles" (join "," $roles) | toJson -}}
{{- end -}}
{{- end -}}
