{{/*
The env of the server container: the chart's own entries (nlp-ms.chartServerEnv, deployment.yaml) and extraEnv, with each name
once (GitHub issue #733; OpenSpec change unique-server-env-names). `helm upgrade` merges env by name and cannot patch a list that
holds a name twice.

Before, extraEnv was appended and a name could be listed twice. The kubelet read the entries in order: the later one won, unless
it was an `optional` reference whose Secret, ConfigMap or key was missing, which it skipped. The same result with one entry:
  - the last entry of a name is the one in env;
  - whatever comes before the last entry that always gives a value can never be read, so it is left out;
  - what is left before an optional entry is its fallback, the chart's own entry or an earlier one of extraEnv:
      - a literal goes to the Secret <fullname>-env-defaults, loaded with envFrom (server-env-defaults-secret.yaml): an env entry
        wins over envFrom, a skipped one leaves it, and $(NAME) in an env value still finds it. A Secret, not a ConfigMap, since an
        earlier literal of extraEnv can be a credential;
      - anything else (a Secret reference, or a literal Kubernetes has to expand) cannot be said with envFrom: it is set under
        NLP_MS_FALLBACK_<NAME>, and the container starts through a shell that copies it when <NAME> is unset (deployment.yaml).
What cannot be said fails the render: two optional entries over another of the same name; an extraEnv name that starts with
NLP_MS_FALLBACK_ while such a fallback is kept; and another entry's $(NAME) of a value kept that way, which the kubelet would
expand before the shell has copied it. An entry that extends its own earlier value, "$(NAME),more", has its $(NAME) pointed at
the fallback name instead.

Returns JSON: "yaml" (the env list, starting with a newline and indented by 8), "defaults" (the Secret's data, not yet encoded),
"checksum" (empty without defaults, else what changes with them, for the pod annotation: derivePassword, as
nlp-ms.envCredentials, so that a weak value cannot be guessed offline from it) and "fallbacks" (the names the start script
handles). With no extraEnv entry that repeats a name, "yaml" is the chart's entries as written and extraEnv after them. Takes
the chart root.
*/}}
{{- define "nlp-ms.serverEnv" -}}
{{- $chartText := include "nlp-ms.chartServerEnv" . -}}
{{- $yaml := $chartText -}}
{{- $defaults := dict -}}
{{- $fallbacks := list -}}
{{- with .Values.extraEnv -}}
{{- $extra := . -}}
{{- $yaml = printf "%s\n        # Additional environment variables\n%s" $chartText (toYaml . | indent 8) -}}
{{- $chart := fromYamlArray $chartText -}}
{{- if not (and $chart (kindIs "map" (first $chart))) -}}
{{- fail (printf "cannot read the chart's own server env: %v" $chart) -}}
{{- end -}}
{{- $chartByName := dict -}}
{{- range $chart -}}
{{- $_ := set $chartByName .name . -}}
{{- end -}}
{{- /* extraEnv's entries by name, in order. */ -}}
{{- $given := dict -}}
{{- range $entry := . -}}
{{- if kindIs "map" $entry -}}
{{- $name := toString $entry.name -}}
{{- $_ := set $given $name (append (get $given $name | default list) $entry) -}}
{{- end -}}
{{- end -}}
{{- $merge := false -}}
{{- $merged := list -}}
{{- $bases := dict -}}
{{- $rewritten := dict -}}
{{- range $name, $entries := $given -}}
{{- $chain := $entries -}}
{{- if hasKey $chartByName $name -}}
{{- $chain = prepend $entries (get $chartByName $name) -}}
{{- end -}}
{{- if gt (len $chain) 1 -}}
{{- $merge = true -}}
{{- $merged = append $merged $name -}}
{{- $last := sub (len $chain) 1 | int -}}
{{- $token := printf "$(%s)" $name -}}
{{- /* Which entries of the chain are optional references, which the kubelet skips when they are missing. */ -}}
{{- $skip := list -}}
{{- range $entry := $chain -}}
{{- $skippable := false -}}
{{- range $source, $ref := ($entry.valueFrom | default dict) -}}
{{- if and (kindIs "map" $ref) (get $ref "optional") -}}
{{- $skippable = true -}}
{{- end -}}
{{- end -}}
{{- $skip = append $skip $skippable -}}
{{- end -}}
{{- $optional := last $skip -}}
{{- $final := last $chain -}}
{{- /* Who expands $(NAME), and what each saw before this change (nlp-ms.envSeen): the entries of extraEnv listed before the
       last one of NAME, and the last one itself when it extends the value before it. The entries listed after it see what the
       server gets, as they did. "$$" is an escape, so it is taken out before looking. */ -}}
{{- $uses := list -}}
{{- $expanded := false -}}
{{- $expandedBefore := false -}}
{{- $passed := 0 -}}
{{- $tally := dict -}}
{{- range $entry := $extra -}}
{{- if kindIs "map" $entry -}}
{{- $who := toString $entry.name -}}
{{- $_ := set $tally $who (add1 (int (get $tally $who))) -}}
{{- if eq $who $name -}}
{{- $passed = add1 $passed -}}
{{- /* Only the last entry for a name is rendered: an earlier one is dropped, and what it expands affects nothing (a fallback is
       another matter, below). */ -}}
{{- else if and (eq (int (get $tally $who)) (len (get $given $who))) (contains $token (replace "$$" "" (toString ($entry.value | default "")))) -}}
{{- $expanded = true -}}
{{- if lt (int $passed) (len (get $given $name)) -}}
{{- $expandedBefore = true -}}
{{- $at := add (ternary 1 0 (hasKey $chartByName $name)) $passed | int -}}
{{- $uses = append $uses (merge (include "nlp-ms.envSeen" (dict "skip" $skip "at" $at) | fromJson) (dict "who" (printf "the entry %s" (toString $entry.name)))) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $selfExpands := contains $token (replace "$$" "" (toString ($final.value | default ""))) -}}
{{- if $selfExpands -}}
{{- $uses = append $uses (merge (include "nlp-ms.envSeen" (dict "skip" $skip "at" $last) | fromJson) (dict "who" (printf "the last entry for %s" $name))) -}}
{{- end -}}
{{- /* $at: the index in $chain of the value the server keeps under the final entry, -1 for none. With a final entry that is
       optional, the last one that always gives a value. With one that is not, what the entries above saw, which must then be
       one value, the same for each: they now see the kept one, and a name nothing listed before them gave them is not one. */ -}}
{{- $at := -1 -}}
{{- if $optional -}}
{{- range $index, $skippable := $skip -}}
{{- if not $skippable -}}
{{- $at = $index -}}
{{- end -}}
{{- end -}}
{{- $at = max 0 $at -}}
{{- if gt (sub $last $at) 1 -}}
{{- fail (printf "extraEnv lists %s as more than one optional reference over an earlier value (the chart's own, or an earlier entry). The server's env holds a name once, with one fallback: keep one optional reference for %s, or set optional: false (GitHub issue #733)." $name $name) -}}
{{- end -}}
{{- else -}}
{{- range $use := $uses -}}
{{- if ge (int $use.seen) 0 -}}
{{- if and (ge $at 0) (ne (int $use.seen) $at) -}}
{{- $at = -2 -}}
{{- else if eq $at -1 -}}
{{- $at = int $use.seen -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- range $use := $uses -}}
{{- if or (eq $at -2) $use.between (and (ge $at 0) (ne (int $use.seen) $at)) (and (lt $at 0) (ge (int $use.seen) 0)) -}}
{{- fail (printf "%s expands %s, and extraEnv gives %s more than one value. The server's env holds a name once, so the value %s would see changes, or is one that cannot be kept. List %s after the last entry for %s, or give it the value without %s (GitHub issue #733)." $use.who $token $name $use.who $use.who $name $token) -}}
{{- end -}}
{{- end -}}
{{- $start := $at -}}
{{- $needed := ternary 1 2 (lt $at 0) | int -}}
{{- if eq $needed 2 -}}
{{- $base := index $chain $start -}}
{{- $value := get $base "value" -}}
{{- $value = ternary "" (toString $value) (kindIs "invalid" $value) -}}
{{- if and (not (hasKey $base "valueFrom")) (not (contains "$(" $value)) -}}
{{- /* Kubernetes makes "$" of "$$" in an env value, and takes a ConfigMap's as written. */ -}}
{{- $_ := set $defaults $name (replace "$$" "$" $value) -}}
{{- else -}}
{{- if not (regexMatch "^[A-Za-z_][A-Za-z0-9_]*$" $name) -}}
{{- fail (printf "extraEnv gives %s an optional reference over a Secret or other reference, which needs a shell variable to keep as the fallback, and %s is not one. Set optional: false, or use a name of letters, digits and _ (GitHub issue #733)." $name $name) -}}
{{- end -}}
{{- /* Kept as a fallback, a value is expanded where the chart puts it (just before the last entry for its name), not where it was
       listed, so what it expands could be another value (review CR-007). Refused, whatever it expands: the names, never the value. */ -}}
{{- $expands := regexFindAll "\\$\\([^)]*\\)" (replace "$$" "" $value) -1 -}}
{{- if $expands -}}
{{- fail (printf "extraEnv gives %s an optional reference over a value that expands %s. The server's env holds a name once, so that value is kept in a variable of its own, and Kubernetes would expand it at another place in the list than where it is listed, where those names can have other values. Give the value without them, or set optional: false (GitHub issue #733)." $name (join ", " (uniq $expands))) -}}
{{- end -}}
{{- if ternary $expanded $expandedBefore $optional -}}
{{- fail (printf "extraEnv expands %s, and replaces %s over a value Kubernetes reads from a Secret or has to expand itself. The server's env holds a name once, so that value is not there under %s when Kubernetes expands it. Take the %s out of extraEnv, or give the value without it (GitHub issue #733)." $token $name $name $token) -}}
{{- end -}}
{{- $fallbacks = append $fallbacks $name -}}
{{- $_ := set $bases $name $base -}}
{{- if $selfExpands -}}
{{- $parts := list -}}
{{- range $part := splitList "$$" (toString $final.value) -}}
{{- $parts = append $parts (replace $token (printf "$(NLP_MS_FALLBACK_%s)" $name) $part) -}}
{{- end -}}
{{- $_ := set $rewritten $name (join "$$" $parts) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- /* A value of the chart's own that expands a name extraEnv replaces (an ai.model of "$(NAME)" is one). Its entry stays where
       it is, before every entry of extraEnv, so it saw the chart's own NAME if the chart lists that first, and nothing if not.
       It now sees the value kept in the Secret, if any. An entry extraEnv replaces is gone, or kept as a fallback, which is
       refused above if it expands anything. */ -}}
{{- $position := dict -}}
{{- range $index, $c := $chart -}}
{{- $_ := set $position (toString $c.name) $index -}}
{{- end -}}
{{- range $c := $chart -}}
{{- range $name := $merged -}}
{{- if and (ne (toString $c.name) $name) (contains (printf "$(%s)" $name) (replace "$$" "" (toString ($c.value | default "")))) -}}
{{- if not (hasKey $given (toString $c.name)) -}}
{{- $saw := false -}}
{{- if hasKey $position $name -}}
{{- $saw = lt (int (get $position $name)) (int (get $position (toString $c.name))) -}}
{{- end -}}
{{- $sees := hasKey $defaults $name -}}
{{- $same := not (or $saw $sees) -}}
{{- if and $saw $sees -}}
{{- $same = eq (get $defaults $name) (replace "$$" "$" (toString ((get $chartByName $name).value | default ""))) -}}
{{- end -}}
{{- if not $same -}}
{{- fail (printf "the chart's value of %s expands $(%s), and extraEnv replaces %s. The server's env holds a name once, so what it expands would change. Leave %s out of extraEnv, or give that value without $(%s) (GitHub issue #733)." $c.name $name $name $name $name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $fallbacks -}}
{{- range $name, $_ := $given -}}
{{- if hasPrefix "NLP_MS_FALLBACK_" $name -}}
{{- fail (printf "extraEnv sets %s. Names that start with NLP_MS_FALLBACK_ are the chart's while it keeps a fallback for an optional reference (of %s here). Rename the entry (GitHub issue #733)." $name (join ", " $fallbacks)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $merge -}}
{{- $env := list -}}
{{- range $entry := $chart -}}
{{- if not (hasKey $given $entry.name) -}}
{{- $env = append $env $entry -}}
{{- end -}}
{{- end -}}
{{- /* extraEnv in its order, each name at the place of its last entry. */ -}}
{{- $seen := dict -}}
{{- range $entry := . -}}
{{- if not (kindIs "map" $entry) -}}
{{- $env = append $env $entry -}}
{{- else -}}
{{- $name := toString $entry.name -}}
{{- $_ := set $seen $name (add1 (get $seen $name | default 0)) -}}
{{- if eq (int (get $seen $name)) (len (get $given $name)) -}}
{{- if hasKey $bases $name -}}
{{- $env = append $env (set (deepCopy (get $bases $name)) "name" (printf "NLP_MS_FALLBACK_%s" $name)) -}}
{{- end -}}
{{- if hasKey $rewritten $name -}}
{{- $env = append $env (set (deepCopy $entry) "value" (get $rewritten $name)) -}}
{{- else -}}
{{- $env = append $env $entry -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $yaml = printf "\n%s" (toYaml $env | indent 8) -}}
{{- end -}}
{{- end -}}
{{- $checksum := "" -}}
{{- if $defaults -}}
{{- $site := printf "%s/%s-env-defaults" .Release.Namespace (include "nlp-ms.fullname" .) -}}
{{- $checksum = derivePassword 1 "maximum" (toJson $defaults) $site "env-defaults" | sha256sum -}}
{{- end -}}
{{- dict "yaml" $yaml "defaults" $defaults "checksum" $checksum "fallbacks" $fallbacks | toJson -}}
{{- end -}}

{{/*
What an entry of extraEnv that expands $(NAME) saw of NAME before this change (GitHub issue #733): the chart's entry and the
entries of extraEnv for NAME that are listed before it, which the kubelet resolved in order. Takes {skip, at}: skip is, for each
of those entries in order, whether it is an optional reference (which the kubelet skips when it is missing), and at is how many
of them come before the entry. Returns JSON: "seen", the index of the last entry that always gives a value, -1 for none; and
"between", whether an optional reference comes after it, which may have given the value instead. One optional reference and
nothing else before the entry is seen as itself: keeping it as the fallback keeps what the entry saw, a missing one included.
*/}}
{{- define "nlp-ms.envSeen" -}}
{{- $seen := -1 -}}
{{- $between := false -}}
{{- range $index, $skippable := .skip -}}
{{- if lt (int $index) (int $.at) -}}
{{- if $skippable -}}
{{- $between = true -}}
{{- else -}}
{{- $seen = $index -}}
{{- $between = false -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if and (eq $seen -1) $between (eq (int $.at) 1) -}}
{{- $seen = 0 -}}
{{- $between = false -}}
{{- end -}}
{{- dict "seen" $seen "between" $between | toJson -}}
{{- end -}}
