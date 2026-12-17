{{/*
What changes when a credential of the chart's Secret changes or goes, for the server's pod annotation checksum/secrets (GitHub #704):
the server reads that Secret through secretKeyRef, at pod start only, and a changed Secret restarts nothing by itself.

Read from the Secret as secret.yaml renders it, so a credential added there is covered with nothing to add here. Left out, only when
checksum/plugin-auth is rendered and so covers them: the two plugin tokens. Without it their key names are free for another
credential (the collision guard of nlp-ms.pluginAuth checks a plugin key name only when its token is used), so nothing is left out
by name then. Only `data` counts: a label or an annotation of the release changes nothing.

Empty, so no annotation, when the chart renders no Secret (the operator owns it: there is nothing to hash) or checksum/plugin-auth
covers all it holds. Not a plain hash, for the reason nlp-ms.envCredentials gives (_env-credentials.tpl): the annotation is read by whoever
can get pods, and a plain hash of a weak token can be guessed offline. derivePassword runs scrypt over the values, so each guess costs
as much.

Takes the chart root.
*/}}
{{- define "nlp-ms.secretChecksum" -}}
{{- $pluginAuth := include "nlp-ms.pluginAuth" . | fromJson -}}
{{- if $pluginAuth.chartOwned -}}
{{- $secret := include (print .Template.BasePath "/secret.yaml") . | fromYaml -}}
{{- $data := get $secret "data" | default dict -}}
{{- if $pluginAuth.checksum -}}
{{- $data = omit $data $pluginAuth.serverKey $pluginAuth.workerKey -}}
{{- end -}}
{{- if $data -}}
{{- derivePassword 1 "maximum" (toJson $data) (printf "%s/%s" .Release.Namespace .Values.secrets.name) "secrets" | sha256sum -}}
{{- end -}}
{{- end -}}
{{- end -}}
