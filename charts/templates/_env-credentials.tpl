{{/*
The env values that can hold credentials (GitHub #717): the server's URL of an external Redis (REDIS_URL) and custom LLM headers
(CUSTOM_LLM_HEADERS), and the agentic-tools plugin's API key of an external Qdrant (QDRANT_API_KEY, GitHub #725). A pod spec shows
every literal env value to whoever can `get pods`, the plugin's ServiceAccount among them (GitHub #642), so the pods take them
through a secretKeyRef:
  - a value given in the values (cache.external.url, ai.customEndpoint.headers, qdrant.external.apiKey) goes into a Secret the chart
    renders for this release, <fullname>-env-credentials (env-credentials-secret.yaml);
  - cache.external.existingSecret, ai.customEndpoint.headersExistingSecret and qdrant.external.existingSecret refer to a Secret of
    the operator's instead, which also keeps the value out of the values and of the release Helm stores.
Both for one variable fails the render, and so does a Secret of the operator's under the name of the chart's. The URL of the in-cluster Redis holds no credential and stays a literal. Not keys of the Secret
secrets.name: the operator owns that one when no secrets.* value is supplied (nlp-ms.secretOwner), and the chart never touches it then.

The existingSecret blocks are read through index and dig: a release upgraded with `helm upgrade --reuse-values` from before them has
neither. An error message names a value and never carries one.

Takes the chart root. Returns JSON (use `| fromJson`):
  secretName  the Secret the chart renders
  data        its keys and their values, not yet encoded; empty when the chart renders none
  refs        for each variable taken from a Secret, by env name: {name, key}
  checksum    empty when the server takes nothing from data, else what changes when the server's values in it change, for the server's
              pod annotation: a changed Secret restarts nothing by itself. Not a plain hash of the values: the annotation is read by the
              same `get pods`, and a plain hash of a URL with a weak password can be guessed offline. derivePassword runs scrypt over the
              values, so each guess costs as much.
  pluginChecksum  the same for the plugin's pod annotation, over the plugin's value in data (the Qdrant key); empty when data has none.
*/}}
{{- define "nlp-ms.envCredentials" -}}
{{- $secretName := printf "%s-env-credentials" (include "nlp-ms.fullname" .) -}}
{{- $data := dict -}}
{{- $refs := dict -}}
{{- $sources := list -}}
{{- if not .Values.cache.enabled -}}
{{- $external := .Values.cache.external | default dict -}}
{{- $sources = append $sources (dict "env" "REDIS_URL" "key" "redis-url" "path" "cache.external.url" "value" (index $external "url") "existingPath" "cache.external.existingSecret" "existing" (index $external "existingSecret")) -}}
{{- end -}}
{{- if .Values.ai.customEndpoint.enabled -}}
{{- $sources = append $sources (dict "env" "CUSTOM_LLM_HEADERS" "key" "custom-llm-headers" "path" "ai.customEndpoint.headers" "value" .Values.ai.customEndpoint.headers "existingPath" "ai.customEndpoint.headersExistingSecret" "existing" (index .Values.ai.customEndpoint "headersExistingSecret")) -}}
{{- end -}}
{{- if not .Values.qdrant.enabled -}}
{{- $external := .Values.qdrant.external | default dict -}}
{{- $sources = append $sources (dict "env" "QDRANT_API_KEY" "key" "qdrant-api-key" "path" "qdrant.external.apiKey" "value" (index $external "apiKey") "existingPath" "qdrant.external.existingSecret" "existing" (index $external "existingSecret")) -}}
{{- end -}}
{{- range $source := $sources -}}
{{- $existing := $source.existing -}}
{{- if not (or (kindIs "invalid" $existing) (kindIs "map" $existing)) -}}
{{- fail (printf "%s is a %s, but it must be a map with the keys name and key (the Secret of this namespace that holds the value, and its key)." $source.existingPath (kindOf $existing)) -}}
{{- end -}}
{{- $existingName := dig "name" "" ($existing | default dict) -}}
{{- if $existingName -}}
{{- /* Refused whether or not the chart renders that Secret now: beside a value the chart stores it would hold only that value's key,
       and an upgrade from a release that stored this one would delete it. */}}
{{- if eq (toString $existingName) $secretName -}}
{{- fail (printf "%s.name is %q, a name the chart keeps for the Secret it renders for the values of this release that hold credentials: an upgrade would replace or delete that Secret. Give your Secret another name." $source.existingPath $secretName) -}}
{{- end -}}
{{- if $source.value -}}
{{- fail (printf "%s and %s.name are both set, but the pod takes %s from one of them. Remove one (on an upgrade with --reuse-values, set it to the empty string)." $source.path $source.existingPath $source.env) -}}
{{- end -}}
{{- $_ := set $refs $source.env (dict "name" $existingName "key" (dig "key" "" $existing | default $source.key)) -}}
{{- else if $source.value -}}
{{- $_ := set $data $source.key (toString $source.value) -}}
{{- $_ := set $refs $source.env (dict "name" $secretName "key" $source.key) -}}
{{- end -}}
{{- end -}}
{{- if and $data (eq (toString .Values.secrets.name) $secretName) -}}
{{- fail (printf "secrets.name is %q, the name of the Secret the chart renders for the values of this release that hold credentials (cache.external.url, ai.customEndpoint.headers, qdrant.external.apiKey). Give secrets.name another name, or take those values from Secrets of your own (cache.external.existingSecret, ai.customEndpoint.headersExistingSecret, qdrant.external.existingSecret)." $secretName) -}}
{{- end -}}
{{- /* One checksum for each pod that reads the Secret, over its own values, so a changed Qdrant key does not restart the server. */}}
{{- $site := printf "%s/%s" .Release.Namespace $secretName -}}
{{- $serverData := omit $data "qdrant-api-key" -}}
{{- $checksum := "" -}}
{{- if $serverData -}}
{{- $checksum = derivePassword 1 "maximum" (toJson $serverData) $site "env-credentials" | sha256sum -}}
{{- end -}}
{{- $pluginChecksum := "" -}}
{{- if hasKey $data "qdrant-api-key" -}}
{{- $pluginChecksum = derivePassword 1 "maximum" (get $data "qdrant-api-key") $site "env-credentials" | sha256sum -}}
{{- end -}}
{{- dict "secretName" $secretName "data" $data "refs" $refs "checksum" $checksum "pluginChecksum" $pluginChecksum | toJson -}}
{{- end -}}
