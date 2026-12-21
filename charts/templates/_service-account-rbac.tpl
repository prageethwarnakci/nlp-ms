{{/*
The switch between the chart's two ClusterRoles (GitHub issue #642, OpenSpec change narrow-plugin-clusterrole, design D5 and D6).
Kept out of _helpers.tpl on purpose.
*/}}

{{/*
Whether the chart renders the ServiceAccount's ClusterRole as the wildcard it granted before issue #642 (every verb on every
resource of every API group) instead of the narrow default, from serviceAccount.wildcardClusterRole. Renders "true", or nothing
for false, so `if include "nlp-ms.wildcardClusterRole" .` reads it:
  - nil, which is a missing key or a null, is false. A release upgraded with `--reuse-values` from a chart that lacks the key
    has no value, and reading that as true would keep the wildcard for good: it reads as the narrow default;
  - true and false are taken as they are;
  - anything else fails the render and names the key. A non-empty string is true in a Go template, so the "false" that
    `--set-string serviceAccount.wildcardClusterRole=false` gives would switch the wildcard on, and so would 1, a list or a map.
Called by the templates that render RBAC (clusterrole.yaml, role.yaml, rolebinding.yaml) once serviceAccount.create is known to
be true: with serviceAccount.create=false the chart renders no RBAC and the value is not read.
*/}}
{{- define "nlp-ms.wildcardClusterRole" -}}
{{- $value := .Values.serviceAccount.wildcardClusterRole -}}
{{- if not (kindIs "invalid" $value) -}}
{{- if not (kindIs "bool" $value) -}}
{{- fail (printf "serviceAccount.wildcardClusterRole is %s, but it must be true or false (--set-string gives a string: use --set). Leave it unset or false for the narrow default, or set it to true for the wildcard ClusterRole the chart granted before GitHub issue #642." (toJson $value)) -}}
{{- end -}}
{{- if $value -}}
true
{{- end -}}
{{- end -}}
{{- end -}}
