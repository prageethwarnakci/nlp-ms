{{/*
Helpers of job-admission-policy.yaml (GitHub issue #659, OpenSpec change restrict-plugin-job-shape). Kept out of _helpers.tpl,
like _service-account-rbac.tpl.
*/}}

{{/*
Whether the chart renders the ValidatingAdmissionPolicy and its binding: "true", or nothing. Takes the chart root.
  - serviceAccount.jobAdmissionPolicy.enabled: nil (a missing key or a null, as in the values of a release upgraded with
    --reuse-values from before it) is true, so an upgrade never drops the restriction; anything but a boolean fails the render
    (design D7);
  - not under the wildcard ClusterRole the chart binds: that account can read every Secret and delete the policy (D8). With
    serviceAccount.create=false the chart binds nothing, so the policy is rendered whatever wildcardClusterRole says;
  - on a cluster older than 1.30, which does not serve ValidatingAdmissionPolicy as v1, the render fails rather than installing
    without the restriction (D9).
*/}}
{{- define "nlp-ms.jobAdmissionPolicy" -}}
{{- $section := .Values.serviceAccount.jobAdmissionPolicy -}}
{{- if and (not (kindIs "invalid" $section)) (not (kindIs "map" $section)) -}}
{{- fail (printf "serviceAccount.jobAdmissionPolicy is %s, but it must be a map with the key enabled (true or false)." (toJson $section)) -}}
{{- end -}}
{{- $enabled := dig "enabled" nil (default dict $section) -}}
{{- if and (not (kindIs "invalid" $enabled)) (not (kindIs "bool" $enabled)) -}}
{{- fail (printf "serviceAccount.jobAdmissionPolicy.enabled is %s, but it must be true or false (--set-string gives a string: use --set). Unset or null is true." (toJson $enabled)) -}}
{{- end -}}
{{- $render := or (kindIs "invalid" $enabled) $enabled -}}
{{- if and $render .Values.serviceAccount.create -}}
{{- if include "nlp-ms.wildcardClusterRole" . -}}
{{- $render = false -}}
{{- end -}}
{{- end -}}
{{- if $render -}}
{{- if semverCompare "<1.30-0" .Capabilities.KubeVersion.Version -}}
{{- fail (printf "This cluster is Kubernetes %s. The chart restricts the Jobs of its ServiceAccount with a ValidatingAdmissionPolicy, which needs Kubernetes 1.30 or later. Upgrade the cluster, or set serviceAccount.jobAdmissionPolicy.enabled=false to install without the restriction (GitHub issue #659; see \"Kubernetes RBAC\" in docs/ai-engine/setup/deployment.md)." .Capabilities.KubeVersion.Version) -}}
{{- end -}}
true
{{- end -}}
{{- end -}}

{{/*
A CEL literal of a value: a map, a list or a scalar. CEL refuses a map or list literal whose members differ in type, so every
member is wrapped in dyn(). Strings, numbers, booleans and null are written as JSON, which CEL reads the same way, so no
character of a value can end its string.
*/}}
{{- define "nlp-ms.celLiteral" -}}
{{- if kindIs "map" . -}}
{{- $members := list -}}
{{- range $key, $value := . -}}
{{- $members = append $members (printf "%s: dyn(%s)" (toRawJson $key) (include "nlp-ms.celLiteral" $value)) -}}
{{- end -}}
{{- printf "{%s}" (join ", " $members) -}}
{{- else if kindIs "slice" . -}}
{{- $members := list -}}
{{- range $value := . -}}
{{- $members = append $members (printf "dyn(%s)" (include "nlp-ms.celLiteral" $value)) -}}
{{- end -}}
{{- printf "[%s]" (join ", " $members) -}}
{{- else -}}
{{- toRawJson . -}}
{{- end -}}
{{- end -}}

{{/*
A map as the API server stores it in a Job's pod template: without null fields, empty lists and the empty strings of
seLinuxOptions (all dropped when the object is read), at any depth of maps. An empty map stays. Takes the map; renders JSON.
*/}}
{{- define "nlp-ms.storedMap" -}}
{{- $result := dict -}}
{{- range $key, $value := . -}}
{{- if kindIs "map" $value -}}
{{- $map := $value -}}
{{- if eq $key "seLinuxOptions" -}}
{{- $map = dict -}}
{{- range $option, $setting := $value -}}
{{- if ne (toString $setting) "" -}}
{{- $_ := set $map $option $setting -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $_ := set $result $key (include "nlp-ms.storedMap" $map | fromJson) -}}
{{- else if kindIs "slice" $value -}}
{{- if $value -}}
{{- $_ := set $result $key $value -}}
{{- end -}}
{{- else if not (kindIs "invalid" $value) -}}
{{- $_ := set $result $key $value -}}
{{- end -}}
{{- end -}}
{{- toJson $result -}}
{{- end -}}

{{/*
A JSON object the server reads from one of its env variables (src/core/knowledge-ingestion-job.ts, getJsonObjectFromEnv), as
the API server stores it: blank is none ({}), anything that is not a JSON object fails the render, as the server refuses to
build a Job from it. Takes `name` (of the variable) and `raw`; renders JSON.
*/}}
{{- define "nlp-ms.envObject" -}}
{{- $object := dict -}}
{{- if trim .raw -}}
{{- if regexMatch "^\\s*\\{" .raw -}}
{{- $object = fromJson .raw -}}
{{- end -}}
{{- if or (not (regexMatch "^\\s*\\{" .raw)) (hasKey $object "Error") -}}
{{- fail (printf "%s is not a JSON object, so the server can build no ingestion Job and the chart cannot state the Job to admit. Fix it, or set serviceAccount.jobAdmissionPolicy.enabled=false." .name) -}}
{{- end -}}
{{- end -}}
{{- include "nlp-ms.storedMap" $object -}}
{{- end -}}
