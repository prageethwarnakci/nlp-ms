{{/*
The Secret and key the server itself reads each provider key from, as variables of the server, so that the ingestion Job it
builds carries the same reference and never the value (GitHub issue #711; src/core/knowledge-ingestion-job.ts). The server's
entry of a name is the last one in extraEnv, else, for AI_PROVIDER_KEY, the chart's own (deployment.yaml, which must name the
same Secret and key; tests/unit/helm/job-admission-policy.test.ts compares them). An entry that is not a secretKeyRef (a literal
value, or another valueFrom) takes the reference away: the server then copies its own value into the Job.

The kubelet skips an `optional: true` source that is missing and keeps the earlier entry, and the chart cannot know at render
time whether one is there. So an optional source that is not a Secret never takes the reference away (the server may be on
the Secret behind it, which must not be copied into the Job), and an optional secretKeyRef is referred to as it is: where it
is missing the Job gets no value (the ingest worker reads neither variable).

A literal value with a `$(NAME)` expansion can hold a Secret's value by the time the server reads it, so it must not be
copied into the Job either: the reference before it stays, and where there is none the chart's own key is referred to (the
Job then names another place than the server reads, which costs nothing while the worker reads neither). Takes the chart root. Renders the data of a ConfigMap the server loads with envFrom (an entry of env or extraEnv of the same name
wins over it), or nothing.
*/}}
{{- define "nlp-ms.ingestJobProviderKeys" -}}
{{- $chartRef := dict "name" .Values.secrets.name "key" (.Values.secrets.aiProviderKeyName | default "ai-provider-key") -}}
{{- $refs := dict "AI_PROVIDER_KEY" $chartRef -}}
{{- range $entry := .Values.extraEnv -}}
{{- if kindIs "map" $entry -}}
{{- $from := $entry.valueFrom | default dict -}}
{{- $skippable := false -}}
{{- range $source, $ref := $from -}}
{{- if and (ne $source "secretKeyRef") (kindIs "map" $ref) -}}
{{- if get $ref "optional" -}}{{- $skippable = true -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- if contains "$(" (toString ($entry.value | default "")) -}}
{{- $_ := set $refs (toString $entry.name) (get $refs (toString $entry.name) | default $chartRef) -}}
{{- else if not $skippable -}}
{{- $_ := set $refs (toString $entry.name) (get $from "secretKeyRef") -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- range $key := list
      (list "AI_PROVIDER_KEY" "KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME" "KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME")
      (list "GENERATIVE_AI_PROVIDER_KEY" "KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_SECRET_NAME" "KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_KEY_NAME") }}
{{- $ref := get $refs (index $key 0) -}}
{{- if $ref }}
{{ index $key 1 }}: {{ $ref.name | quote }}
{{ index $key 2 }}: {{ $ref.key | quote }}
{{- end -}}
{{- end -}}
{{- end -}}
