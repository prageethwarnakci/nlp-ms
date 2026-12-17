{{/*
An emptyDir volume source with its size limit, as the YAML of the volume's `emptyDir` key (GitHub issue #425, PR #588 review).
Every emptyDir the chart mounts is scratch space that a pod restart empties, and each is bounded: past its sizeLimit the
kubelet evicts the pod, so the node's disk cannot be filled by a runaway writer. Takes `name` (the values path, for messages) and
`size` (a Kubernetes quantity such as 256Mi or 1Gi, as a string, or a number of bytes). A nil size renders `emptyDir: {}`, no limit:
the way to opt out (`--set emptyDirSizeLimit.tmp=null`), and what a release upgraded with --reuse-values from before the key had.
Anything that is not a size fails the render and names the key. A number of bytes from a values file or --set-json reaches the
template as a float64 (--set gives an int64, --set-string a string), and toString prints one of 1000000 or more in exponent form,
1.073741824e+09, which is no size: a whole float64 is written out as an integer first, as nlp-ms.wholeNumber does for an ID. Usage:
  - name: tmp
    {{- include "nlp-ms.emptyDir" (dict "name" "emptyDirSizeLimit.tmp" "size" $limits.tmp) | nindent 4 }}
*/}}
{{- define "nlp-ms.emptyDir" -}}
{{- if kindIs "invalid" .size -}}
emptyDir: {}
{{- else -}}
{{- $text := toString .size -}}
{{- if kindIs "float64" .size -}}
{{- $number := float64 .size -}}
{{- if eq $number (floor $number) -}}
{{- $text = printf "%.0f" $number -}}
{{- end -}}
{{- end -}}
{{- if not (regexMatch "^[0-9]+(\\.[0-9]+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$" $text) -}}
{{- fail (printf "%s is %s, but it must be a size such as 256Mi or 1Gi (a Kubernetes quantity: a number, with an optional suffix k, M, G, T, P, E, Ki, Mi, Gi, Ti, Pi or Ei). Set it to null for no limit." .name (toJson .size)) -}}
{{- end -}}
emptyDir:
  sizeLimit: {{ $text | quote }}
{{- end -}}
{{- end -}}
