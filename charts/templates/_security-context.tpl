{{/*
A pod or container securityContext, checked, as the YAML of its fields (GitHub issue #425). Kept apart from _helpers.tpl,
like _input-limits.tpl. Every pod template of the chart renders its pod and container contexts through this one helper, from
its own values key (podSecurityContext and securityContext, cache.*, localEmbeddings.*, plugins.<name>.*), so one check covers
them all, and a check that names the key it was given:
  - nil, or an empty map: renders nothing, so `podSecurityContext: null` leaves a pod without one (a platform that assigns the
    user ID itself, such as OpenShift's restricted SCC, rejects a fixed runAsUser);
  - a key whose value is null, at any depth, is dropped before anything else is checked, whether or not values.yaml defines
    that key (Helm itself removes a null only for a key the chart's values define);
  - anything but a map fails the render;
  - runAsUser, runAsGroup and fsGroup must be whole numbers from 0 to 2147483647, as a number or a string of digits (read
    as decimal, as for mcp.maxSessions), and are rendered as numbers: Kubernetes rejects a quoted ID;
  - runAsNonRoot, privileged, allowPrivilegeEscalation and readOnlyRootFilesystem must be true or false: a string such as
    "false" would render quoted and be rejected by Kubernetes, but only at install time;
  - runAsNonRoot true with runAsUser 0 fails the render: the kubelet never starts that container. For a container context,
    pass the pod's as `pod` and its values path as `podName`: a container field overrides the pod's, so the user and the flag
    that apply are the container's own, else the pod's, and the check runs on those (a container runAsUser 0 under the pod's
    runAsNonRoot true fails as well, and so does the reverse).
The fields it does not know (seccompProfile, capabilities, seLinuxOptions, supplementalGroups, ...) pass through unchanged for
the API server to check. Takes the values path for messages and the value. Usage, with the block indented to the pod spec:
  {{- with (include "nlp-ms.securityContext" (dict "name" "securityContext" "value" .Values.securityContext "pod" .Values.podSecurityContext "podName" "podSecurityContext")) }}
  securityContext:
    {{- . | nindent 4 }}
  {{- end }}
*/}}
{{- define "nlp-ms.securityContext" -}}
{{- $name := .name -}}
{{- $value := .value -}}
{{- if not (kindIs "invalid" $value) -}}
{{- if not (kindIs "map" $value) -}}
{{- fail (printf "%s is %s, but it must be a map (a Kubernetes securityContext). Set it to null to render none, or a key of it to null to remove that key." $name (toJson $value)) -}}
{{- end -}}
{{- $context := include "nlp-ms.pruneNil" $value | fromJson -}}
{{- range $key := list "runAsUser" "runAsGroup" "fsGroup" -}}
{{- if hasKey $context $key -}}
{{- $_ := set $context $key (int64 (include "nlp-ms.wholeNumber" (dict "name" (printf "%s.%s" $name $key) "value" (get $context $key) "min" 0 "max" 2147483647 "must" "a whole number from 0 to 2147483647" "note" "a user or group ID"))) -}}
{{- end -}}
{{- end -}}
{{- range $key := list "runAsNonRoot" "privileged" "allowPrivilegeEscalation" "readOnlyRootFilesystem" -}}
{{- if hasKey $context $key -}}
{{- if not (kindIs "bool" (get $context $key)) -}}
{{- fail (printf "%s.%s is %s, but it must be true or false." $name $key (toJson (get $context $key))) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- /* The user and the non-root flag that apply: this context's own, else the pod's (for a container context). */ -}}
{{- $pod := dict -}}
{{- if kindIs "map" .pod -}}
{{- $pod = include "nlp-ms.pruneNil" .pod | fromJson -}}
{{- end -}}
{{- $podName := .podName | default "podSecurityContext" -}}
{{- $user := "" -}}
{{- $userSource := "" -}}
{{- if hasKey $context "runAsUser" -}}
{{- $user = get $context "runAsUser" -}}
{{- $userSource = $name -}}
{{- else if hasKey $pod "runAsUser" -}}
{{- $user = get $pod "runAsUser" -}}
{{- $userSource = $podName -}}
{{- end -}}
{{- $nonRoot := false -}}
{{- $nonRootSource := "" -}}
{{- if hasKey $context "runAsNonRoot" -}}
{{- $nonRoot = get $context "runAsNonRoot" -}}
{{- $nonRootSource = $name -}}
{{- else if hasKey $pod "runAsNonRoot" -}}
{{- $nonRoot = get $pod "runAsNonRoot" -}}
{{- $nonRootSource = $podName -}}
{{- end -}}
{{- if and $nonRoot (ne $userSource "") (regexMatch "^0+$" (toString $user)) -}}
{{- fail (printf "%s.runAsUser is 0 (root), but %s.runAsNonRoot is true: the kubelet never starts that container. Use another user ID, or set %s.runAsNonRoot to false to run as root on purpose." $userSource $nonRootSource $nonRootSource) -}}
{{- end -}}
{{- if $context -}}
{{- toYaml $context -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
A copy of a map with every nil value removed, at any depth (a list is kept as it is), as JSON. Takes the map.
*/}}
{{- define "nlp-ms.pruneNil" -}}
{{- $result := dict -}}
{{- range $key, $value := . -}}
{{- if kindIs "map" $value -}}
{{- $_ := set $result $key (include "nlp-ms.pruneNil" $value | fromJson) -}}
{{- else if not (kindIs "invalid" $value) -}}
{{- $_ := set $result $key $value -}}
{{- end -}}
{{- end -}}
{{- toJson $result -}}
{{- end -}}

{{/*
`over` merged into `base`, key by key, as JSON: a map merges, anything else (a list, a flag, a number, false and 0 and an
empty list included) replaces what `base` has, and a nil removes the key. Not sprig's merge or mergeOverwrite, which keep the
default when the override is an empty value such as false. Takes `base` and `over`, both maps.
*/}}
{{- define "nlp-ms.mergeMaps" -}}
{{- $result := deepCopy .base -}}
{{- range $key, $value := .over -}}
{{- if kindIs "invalid" $value -}}
{{- $_ := unset $result $key -}}
{{- else if and (kindIs "map" $value) (kindIs "map" (get $result $key)) -}}
{{- $_ := set $result $key (include "nlp-ms.mergeMaps" (dict "base" (get $result $key) "over" $value) | fromJson) -}}
{{- else -}}
{{- $_ := set $result $key $value -}}
{{- end -}}
{{- end -}}
{{- toJson $result -}}
{{- end -}}

{{/*
The pod-level (key podSecurityContext) or container-level (key securityContext) context of a plugin pod, as JSON, for
nlp-ms.securityContext to render. A plugin merges its own keys into pluginDefaults key by key (nlp-ms.mergeMaps: maps merge,
lists replace, null removes a key), so a plugin that changes one field keeps the other defaults. A plugin that sets the key
to null gets none; one that does not have the key gets pluginDefaults. A built-in plugin (agentic-tools) is not merged: its
own defaults are in values.yaml, where Helm has already merged them with yours. Each source is checked on its own first, so a
message names the key the bad value was set under. Takes `plugin` (its name), `config` (plugins.<name>), `key`, `defaults`
(the pluginDefaults map) and `builtin`.
*/}}
{{- define "nlp-ms.pluginContext" -}}
{{- $key := .key -}}
{{- $config := .config -}}
{{- $defaults := index .defaults $key -}}
{{- $_ := include "nlp-ms.securityContext" (dict "name" (printf "pluginDefaults.%s" $key) "value" $defaults) -}}
{{- if not (hasKey $config $key) -}}
{{- if kindIs "map" $defaults -}}
{{- include "nlp-ms.pruneNil" $defaults -}}
{{- else -}}
{{- dict | toJson -}}
{{- end -}}
{{- else -}}
{{- $own := get $config $key -}}
{{- $_ := include "nlp-ms.securityContext" (dict "name" (printf "plugins.%s.%s" .plugin $key) "value" $own) -}}
{{- if kindIs "invalid" $own -}}
{{- dict | toJson -}}
{{- else if and (not .builtin) (kindIs "map" $defaults) -}}
{{- include "nlp-ms.mergeMaps" (dict "base" $defaults "over" $own) -}}
{{- else -}}
{{- include "nlp-ms.pruneNil" $own -}}
{{- end -}}
{{- end -}}
{{- end -}}
