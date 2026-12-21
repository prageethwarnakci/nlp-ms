{{/*
Knowledge-base content limits and the ingress body limit derived from them (GitHub issue #345, OpenSpec change
bound-mcp-ingest-session-and-query-length, design D2). Kept out of _helpers.tpl on purpose.
*/}}

{{/*
A knowledge.validation length as the env var the server reads (KNOWLEDGE_CONTENT_MIN_LENGTH / _MAX_LENGTH).
Usage: include "nlp-ms.knowledgeContentLengthEnv" .Values.knowledge.validation.maxContentLength

Helm reads a values-file number as a float64, and `quote` printed a large one in exponent form ("1.048576e+07",
"2e+07"), which the server's parser (parsePositiveIntEnv, src/core/env-parse.ts) rejects in favour of its default. So:
- an integral number is written as a plain decimal integer: `int64` then `printf "%d"`, applied to number types only.
  An integral float64 beyond int64's range (a YAML 1e20) is written with `%.0f`, its exact digits: `int64` of it is
  undefined in Go (it wraps), which would hide the value from the bound in nlp-ms.knowledgeContentMaxEffective;
- anything else (a string such as "10m" or "010", a fractional number, a bool) is written as its string form,
  unchanged, so the server judges it exactly as before. Nothing (null) is written as an empty string, as `quote` did.
*/}}
{{- define "nlp-ms.knowledgeContentLengthEnv" -}}
{{- $v := . -}}
{{- if kindIs "invalid" $v -}}
{{- else if kindIs "float64" $v -}}
{{- if eq (floor $v) $v -}}
{{- if and (lt $v 9.2e18) (gt $v -9.2e18) -}}
{{- printf "%d" (int64 $v) -}}
{{- else -}}
{{- printf "%.0f" $v -}}
{{- end -}}
{{- else -}}
{{- toString $v -}}
{{- end -}}
{{- else if or (kindIs "int64" $v) (kindIs "int" $v) -}}
{{- printf "%d" (int64 $v) -}}
{{- else -}}
{{- toString $v -}}
{{- end -}}
{{- end -}}

{{/*
One env-var string as the server reads it: a string of digits only (`^[0-9]+$`) that is above 0, as a number, else
`default`. Mirrors parsePositiveIntEnv. The digits are converted with `atoi`, in decimal like the server's Number()
("010" is 10); never with `int64`, which reads a leading 0 as octal. `atoi` saturates at the int64 maximum for longer
digit strings, which stays above every bound below.
Usage: include "nlp-ms.knowledgeContentLengthParsed" (dict "value" $rendered "default" 50)
Returns the number as a decimal string.
*/}}
{{- define "nlp-ms.knowledgeContentLengthParsed" -}}
{{- $parsed := 0 -}}
{{- if regexMatch "^[0-9]+$" .value -}}
{{- $parsed = atoi .value -}}
{{- end -}}
{{- if gt $parsed 0 -}}
{{- $parsed -}}
{{- else -}}
{{- .default -}}
{{- end -}}
{{- end -}}

{{/*
The content maximum the server ends up using for knowledge.validation, by its own rules (knowledgeContentLimits,
src/interfaces/request-limits.ts): each of the minimum and the maximum takes its default (50, 10485760) unless it is
a positive integer, and a maximum that is not above the minimum takes the default maximum. Computed from what
nlp-ms.knowledgeContentLengthEnv passes to the server, so the two cannot disagree. It never fails a render.
Usage: include "nlp-ms.knowledgeContentMax" .
Returns the number as a decimal string.
*/}}
{{- define "nlp-ms.knowledgeContentMax" -}}
{{- $defaultMax := 10485760 -}}
{{- $minEnv := include "nlp-ms.knowledgeContentLengthEnv" .Values.knowledge.validation.minContentLength -}}
{{- $maxEnv := include "nlp-ms.knowledgeContentLengthEnv" .Values.knowledge.validation.maxContentLength -}}
{{- $min := atoi (include "nlp-ms.knowledgeContentLengthParsed" (dict "value" $minEnv "default" 50)) -}}
{{- $max := atoi (include "nlp-ms.knowledgeContentLengthParsed" (dict "value" $maxEnv "default" $defaultMax)) -}}
{{- $effective := $defaultMax -}}
{{- if gt $max $min -}}
{{- $effective = $max -}}
{{- end -}}
{{- $effective -}}
{{- end -}}

{{/*
nlp-ms.knowledgeContentMax, for the ingress body limit: an effective maximum above 1,000,000,000,000 characters fails
rendering, with the value as it is passed to the server: the server computes its body cap in IEEE doubles, exact only up
to 2^53, and no real deployment configures one.
Usage: include "nlp-ms.knowledgeContentMaxEffective" .
Returns the number as a decimal string.
*/}}
{{- define "nlp-ms.knowledgeContentMaxEffective" -}}
{{- $maxEnv := include "nlp-ms.knowledgeContentLengthEnv" .Values.knowledge.validation.maxContentLength -}}
{{- $effective := atoi (include "nlp-ms.knowledgeContentMax" .) -}}
{{- if gt $effective 1000000000000 -}}
{{- fail (printf "knowledge.validation.maxContentLength is %s characters, above the 1000000000000 this chart supports: the ingress body limit derived from it (6 x maxContentLength + 1048576 bytes) would not be exact. Set a smaller maxContentLength." $maxEnv) -}}
{{- end -}}
{{- $effective -}}
{{- end -}}

{{/*
The ingress body limit, in bytes: the server's body cap, 6 x the effective content maximum + 1 MiB (63963136 with the
defaults), the formula of requestBodyLimitBytes (src/interfaces/request-limits.ts). 6 is the most bytes a JSON
encoder writes for one character (a \uXXXX escape); the 1 MiB is the uri, the metadata and the JSON framing.
Usage: include "nlp-ms.ingressProxyBodySize" .
*/}}
{{- define "nlp-ms.ingressProxyBodySize" -}}
{{- printf "%d" (add (mul (atoi (include "nlp-ms.knowledgeContentMaxEffective" .)) 6) 1048576) -}}
{{- end -}}

{{/*
The agentic-tools plugin's body limit for POST /execute, in bytes (AGENTIC_TOOLS_MAX_BODY_BYTES, GitHub issue #643): 6 x
the effective content maximum + 2 MiB, which is the server's body cap (nlp-ms.ingressProxyBodySize) and 1 MiB for what a
plugin call adds to what the server was sent, chiefly the embedding of a vector_store. Never below the plugin's own
default, 6 x 10485760 + 2 MiB (DEFAULT_MAX_BODY_BYTES, packages/agentic-tools/src/server.ts): lowering maxContentLength
must not make the plugin refuse the calls of the KB sync, which does not apply that limit. A maximum above 10^12 counts
as 10^12 here (6 TB, no limit in practice): the bound that fails a render is the ingress limit's, not this one.
extraEnv replaces the chart's entry in the server's env, so a KNOWLEDGE_CONTENT_MAX_LENGTH there is what the server reads: a whole
number there (the last such entry) is used instead of knowledge.validation's. The chart cannot read a valueFrom or a
$(VAR), so those leave knowledge.validation's.
Usage: include "nlp-ms.pluginMaxBodyBytes" .
*/}}
{{- define "nlp-ms.pluginMaxBodyBytes" -}}
{{- $override := "" -}}
{{- range .Values.extraEnv -}}
{{- if and (kindIs "map" .) (eq (toString .name) "KNOWLEDGE_CONTENT_MAX_LENGTH") -}}
{{- $override = toString (.value | default "") -}}
{{- end -}}
{{- end -}}
{{- $contentMax := atoi (include "nlp-ms.knowledgeContentMax" .) -}}
{{- if regexMatch "^[0-9]+$" $override -}}
{{- $contentMax = atoi $override -}}
{{- end -}}
{{- $contentMax = min $contentMax 1000000000000 -}}
{{- printf "%d" (max 65011712 (add (mul $contentMax 6) 2097152)) -}}
{{- end -}}
