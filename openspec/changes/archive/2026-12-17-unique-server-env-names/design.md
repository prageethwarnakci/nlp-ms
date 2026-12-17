## Context

The kubelet reads a container's `envFrom` first, then `env` in order. A later `env` entry of a name wins, except that a reference with `optional: true` whose object or key is missing is skipped, which leaves whatever was there before (`makeEnvironmentVariables`). The chart relied on that by appending `extraEnv`.

Helm 3 builds a three-way strategic merge patch from the old release manifest, the new one and the live object, merging `containers` and `env` by `name`.

## Decisions

### D1: One entry per name, the fallback held by the kubelet where it can be

For each name, the entries before the last one that always gives a value can never be read, so they are dropped. What is left is at most a base and one `optional` entry:

| Base | Where the chart puts it |
|---|---|
| a literal | Secret `<fullname>-env-defaults`, `envFrom` (`env` wins; a skipped entry leaves it; `$(NAME)` still finds it) |
| anything else | `env` entry `NLP_MS_FALLBACK_<NAME>`, copied by the container's start script |

The base can be an earlier `extraEnv` literal, not only the chart's, so the literals go to a Secret: a ConfigMap is readable by principals that cannot read Secrets or pods (review CR-003). The pod annotation that rolls the pods when they change is not a plain hash of them, for the reason `nlp-ms.envCredentials` gives: it uses `derivePassword`.

What the chart cannot express is refused, naming the entry (review CR-001, CR-002):

- `NLP_MS_FALLBACK_*` is the chart's: an `extraEnv` name with that prefix fails the render while a fallback is kept, whatever the order, so a generated name never collides with an entry or with another fallback.
- The kubelet expands `$(NAME)` before the start script runs, and the value of a Secret-backed `NAME` is under the fallback name until then. An entry that extends its own earlier value (`"$(NAME)-suffix"`) is rewritten to expand `$(NLP_MS_FALLBACK_NAME)`, which is defined just before it, so it gives what it gave when the chart listed the name twice. Any other entry that expands `NAME` where the fallback is kept fails the render. `$$` is an escape and is not looked into.
- Review CR-004: what an entry that expands `NAME` sees must not change. The kept literal is in `envFrom`, which the kubelet shows to every entry, so an entry listed before that literal's own entry would now see it. For each such entry (and for the last entry when it extends its own earlier value) the chart works out which earlier value it saw (`nlp-ms.envSeen`: the last entry before it that always gives a value, and whether an optional reference sits after that one). The value kept must be that one, the same for every such entry, with no optional reference between; where an entry saw nothing, nothing may be kept. Otherwise the render fails, naming the entry. A value of the chart's own that expands a replaced name is held to the same rule (no chart value does today, but `ai.model` can carry one): its entry stays before every entry of `extraEnv`, so it saw the chart's own `NAME` if the chart lists that first, and nothing if not, and it now sees the kept value, if any. The render fails unless the two are the same value or both none (review CR-006). A chart entry that `extraEnv` replaces is dropped, and is not looked at; nor is an `extraEnv` entry that a later entry of its name overwrites (review CR-008), since only the last entry for a name is rendered.
- Review CR-007: a value kept as a fallback moves, to just before the last entry for its name, and Kubernetes expands it there. What it expands could differ from where it was listed, in any order of `extraEnv`. A kept fallback whose value expands anything (`$(`, after taking out `$$`) fails the render, naming the variables it expands and never its value. A value that expands nothing moves safely. This refuses an optional override of a name whose value (the chart's, such as `ai.model: $(NAME)`, or an `extraEnv` literal) expands another variable, even where the position would not matter: proving that needs the order of every entry, and the way out is cheap (leave the `$(NAME)` out, or `optional: false`).

Alternatives for a Secret base: `envFrom` cannot take one key of a Secret under another name, and the chart cannot read an operator's Secret. A fallback in the server code would fail open with an image older than the chart (`helm upgrade --reuse-values` keeps the old image tag): the variable, `NLP_MS_AUTH_TOKEN` among them, would be unset. Refusing such an override would not meet the issue's requirement. The shell line needs no newer image; the image's `docker-entrypoint.sh` is already a `/bin/sh` script.

### D2: Rename the server container

Measured on Kind (Kubernetes 1.36.1, Helm 3.20.2), upgrading from a release of the earlier chart to a chart with unique names but the same container name: in all four cases tried (name twice in release and live object; twice in the release and once live; override equal to the chart value; override removed in the same upgrade) the upgrade reported success and the variable was **gone**. Helm's diff of the old list against the new one emits `$patch: delete` for the name, which removes every entry, and adds back only the fields that differ from the first live entry.

A container of a new name is added whole and the old one deleted whole, so no `env` list is merged. All four cases, rollback to the earlier release and the upgrade after it were correct.

Alternatives: document `helm upgrade --force` or deleting the Deployment (an operator who does not read it loses a credential silently); rename only when `extraEnv` names a chart variable (misses an override removed in the same upgrade, and the name would depend on the values); rename the Deployment (a gap in service).

`server` is the name. It stays: renaming back would expose a release from before this change to the same merge.

### D3: A render with no overlap is left as it was

With no `extraEnv` name that repeats, the chart writes its own entries and then `extraEnv`, as before. Compared with `main`, a default render differs only in the container name.

## Risks / Trade-offs

- [Tooling keyed on `mcp-server` breaks] → `breaking` fragment and an upgrade note; human design gate.
- [An override added by an earlier upgrade never reached the server and now takes effect] → upgrade note says to check `extraEnv`.
- [With a Secret fallback, the chart's credential is in the container's environment as `NLP_MS_FALLBACK_<NAME>` even when the override wins; `pods/exec` could read it] → it is a reference in the pod spec, not a value; the server process has it removed before it starts.
- [An image without `/bin/sh` cannot start with an `optional` override of a Secret-backed variable] → documented; the published image has one.
- [A `$(NAME)` expansion of a value kept as a fallback would find nothing] → the render fails and names the entry. A literal base is in `envFrom`, which `$(NAME)` reads, so it needs no refusal.
- [Anyone who can read the defaults Secret reads a literal `extraEnv` kept under an optional reference] → it holds what the operator wrote in `extraEnv`, which the release already stores; the Secret is no wider than the release's own.
- [The pod annotation `checksum/env-defaults` is a digest of those literals, and anyone who can `get pods` can test guesses against it offline (review CR-005)] → accepted and documented, not removed: the annotation is what rolls the pods when a kept value changes, and any field of the pod template that changes with a value discloses a function of it (a keyed digest would need a secret the template cannot hold across `helm template` and GitOps renders). It uses `derivePassword`, as `nlp-ms.envCredentials` does, so a guess costs scrypt. The population that can read it could already read the same literals from the pod spec of every earlier chart (`env: value:`), so nothing new is disclosed, and the Secret takes them out of `get pods`. A credential given as a `secretKeyRef` is kept as a reference, never copied into the Secret or the digest; the guide says to give credentials that way.
- [Old pods restarting during the rollout that removes the last `optional` override find the Secret deleted and wait] → the new pods replace them; `envFrom` stays required so a pod never starts without the value.

## Migration / Rollback

`helm upgrade`, no flag. The pods roll once. `helm rollback` to an earlier release is accepted and restores the old container name and list.

## Open Questions

The container rename is the owner's decision (see the pull request).
