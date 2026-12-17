## Context

See proposal.md. Facts that shape the design (read at 02927c1e):

- The only Job any code creates with the plugin's account is the knowledge ingestion Job: `runKnowledgeIngestionJob` → `kubectl_apply` (`src/core/knowledge-ingestion-job.ts:1100`). CronJob runs and helm hook Jobs are created by other identities.
- In narrow mode the account has `jobs` get/create/delete, `pods` get/list and `pods/log` get in the release namespace (`charts/templates/role.yaml`) and `get` of four named cluster objects. `create` on Jobs is its only way to start a pod. It cannot write ConfigMaps or admission objects.
- The plugin pod, the ingest Job pod and the policy's subject are the same account, `nlp-ms.serviceAccountName`. The server pod runs as `default`.
- The builder reads about twenty env variables of the server. The chart sets them, and `extraEnv`, appended last, can override any of them.
- Some env values the chart cannot know: a provider key the server does not read from a Secret (a literal `extraEnv` value) is copied into the Job as a literal, as are the fallbacks used when a Secret name or key is blank. A provider key the server reads from a Secret is a reference in the Job (D11).
- Kubernetes expands `$(NAME)` in an env value from variables defined earlier in the list. In the built Job the three caller values (URI, content, metadata) come before every Secret-backed entry. Since GitHub #712 (PR #723) the builder also writes each `$` of the three as `$$`, so the server's own Jobs expand nothing in them.
- `ValidatingAdmissionPolicy` is GA in Kubernetes 1.30. The integration cluster is newer.

## Goals / Non-Goals

**Goals:**
- Whoever holds the plugin account's token can create no pod that reads a Secret, ConfigMap or token the ingestion Job does not already hold, sends the ones it holds elsewhere, runs other code with them, or takes traffic meant for a Service of the release.
- The legitimate Job is admitted for every chart configuration that works today, or the render says why not.

**Non-Goals:**
- A dedicated Job-creation tool (the owner chose the policy).
- Protection under `serviceAccount.wildcardClusterRole=true`.
- Limiting what a Job of the admitted shape does with its own input: content of the holder's choice reaches the knowledge base, without the server's URI and size checks, and Jobs can be created without limit or deleted (#642 keeps `delete`).
- Changing the builder. The literal `AI_PROVIDER_KEY` (#711, since fixed: D11) and the `$` rewriting of ingested content (#712, since fixed by PR #723 for the URI, content and metadata) were separate defects. A literal key is still written as it is, so Kubernetes rewrites one that holds `$$`.

## Decisions

**D1. Match the requester, not the Job.** `matchConditions` is `request.userInfo.username == "system:serviceaccount:<release-ns>:<sa>"`; `matchConstraints` is `batch` `jobs`, `CREATE` and `UPDATE`, all namespaces; `failurePolicy: Fail`; the binding's `validationActions` is `[Deny]`. A selector on the Job (labels, `serviceAccountName`) would let the holder step outside the policy by leaving it off. All namespaces, because a binding an operator adds must not open a gap; the validation requires the configured Job namespace.

**D2. Allowlist, not denylist.** For the Job spec, pod spec, container, volumes and mounts the policy states which keys may be present and what each holds, and refuses the rest, so a field Kubernetes adds later is refused until the chart learns it. Fields the API server defaults (`dnsPolicy`, `schedulerName`, `terminationGracePeriodSeconds`, the deprecated `serviceAccount`, the generated selector and pod labels, `defaultMode` and so on) are listed with their default values. Alternative, a list of forbidden fields: smaller and steadier across versions, but silent about the field nobody thought of.

**D3. The env list is pinned in order.** Names must be a subsequence of the builder's order, which also refuses duplicates; every entry the chart knows will be emitted is required; each entry is checked by name: exact value, exact `secretKeyRef`, or, for the caller values, any literal. Order is what keeps `$(NAME)` in a caller value from expanding to a Secret. The policy does not rely on the builder's escaping (#712): whoever holds the account's token writes its own manifest. The entries the chart cannot know (literal keys, see Context) are optional and must be literals. Some follow Secret-backed entries, so each is refused if Kubernetes would copy the value of one into it, and only then (`variables.badLiterals`): the entries in question are those the policy pins to a `secretKeyRef` that come before this one in the order, the keys of `secretEnv`, `PLUGIN_AUTH_AGENTIC_TOOLS` included, not a second list. The refusal names the entry, never its value (`messageExpression`).

  The rule is the kubelet's own reading of the value, as one anchored RE2 pattern for each such name `N`:

  ```text
  ^(?:[^$]|\$\$|\$\([^)]*\)|\$[^$(])*\$\(N\)
  ```

  Kubernetes (`third_party/forked/golang/expansion`, read at v1.30.13) reads a value once, from the left, and what it puts in is not expanded again. `$$` is one literal `$`. `$(` starts a reference that runs to the first `)`, replaced only if an entry before this one, or a Service variable, has exactly that name (`envFrom` is not an allowed field). `$` with any other character, an unclosed `$(` and a `$` at the end are not references. The pattern's pieces are those, told apart by the second character, so a value is read one way only, and it matches exactly when `$(N)` is one of the references read. An unclosed `$(` needs no piece: no `)` follows it, so no reference does either. RE2 works on characters and the kubelet on bytes; `$`, `(` and `)` are ASCII, which no other character's bytes hold, so the two stay in step. So `$(OPENAI_API_KEY)` and `$$$(OPENAI_API_KEY)` are refused, and `abc$(xyz`, `$$(OPENAI_API_KEY)`, a reference to a later entry, `$(OPENAI_$$API_KEY)` and `$(x$(OPENAI_API_KEY)` (references to other names) are admitted. `N` goes into the pattern as it is: the names are the chart's own, of `A-Z` and `_` (a render test holds that). "Before this one" is the order of `envOrder`, and another validation refuses an env list that is not in that order or repeats a name. The one value refused although nothing would be copied is a reference to an entry whose Secret lacks the key: the kubelet leaves it as written, and the chart reads no Secret.

  Cost. The check is linear in the value's length and runs once for each literal entry and earlier name, three such pairs at most. On Kubernetes 1.30.13, 200,000 characters behind three names were admitted; 400,000 characters in two entries, or 1,000,000 in one, went over the CEL cost limit, and the Job was refused (`failurePolicy: Fail`). Linux starts no container with an env entry over 128 KiB, so no key that works is that long.

  Earlier versions refused any `$(`, then any `$(NAME)` of any `secretKeyRef` entry, then any `$(NAME)` found after removing every `$$`; each could refuse every ingest of a release whose own literal key held such text (review finding CR-001).

**D4. Pod labels exactly, annotations none.** `app: nlp-ms`, `component: knowledge-ingestion`, `jobName` and the labels the Job controller generates. The server, plugin, Redis and local-embeddings Services select by `app.kubernetes.io/*`; a Job pod carrying those labels would receive requests with bearer tokens. The Job's own labels are not restricted (nothing trusts them), but its name must start with `kb-ingest-`, so it cannot take the name of a hook Job.

**D5. Values come from chart values, `extraEnv` included, not from a ConfigMap (`paramKind`).** One less object to protect, and no missing-parameter case. For each variable the policy pins, the last literal `extraEnv` entry wins, as it does at runtime; `valueFrom` or `$(` there fails the render, because the policy cannot state the value. As built: the template renders `deployment.yaml` and reads the server's env from it, so no chart condition is written twice; `$$`, which the kubelet also rewrites, fails the render like `$(`, in a chart value as in `extraEnv`; so does a `KNOWLEDGE_INGESTION_*` JSON variable that is not an object, from which the server can build no Job.

**D6. Resources are not pinned**, only their names (those the chart sets) and no `claims`. Quantities are rewritten to canonical form on the server, and their size is a capacity matter, not access to anything. As built: the names under `requests` and `limits` must be exactly those the chart sets, not a subset, and a chart value with `claims` fails the render (the Job declares no `resourceClaims`, so it could not be applied).

**D7. On by default, value `serviceAccount.jobAdmissionPolicy.enabled`.** The owner's decision (below). nil reads as true, as a `--reuse-values` upgrade must not drop the protection.

**D8. Not rendered when the chart grants the wildcard.** This change's own choice. That account can read every Secret and delete the policy, and an operator chooses the wildcard to apply other manifests, Jobs included, which the policy would refuse. With `serviceAccount.create=false` the policy is rendered: the hole is the same, and the operator's own rules are what give the account `create`.

**D9. Older clusters: fail the render** with `semverCompare` on `.Capabilities.KubeVersion`. The owner's decision (below). A `.Capabilities.APIVersions` gate installs without protection and says nothing, also under `helm template` without a cluster. `kubeVersion` in `Chart.yaml` would refuse the old cluster even with the policy off.

**D10. The plugin token (PR #650, GitHub #619).** When `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` is not blank (the chart sets it with plugin authentication on), the builder adds `"tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"` to `NLP_MS_PLUGINS_CONFIG` and a last env entry of that name, a `secretKeyRef` to that key of `KNOWLEDGE_INGESTION_SECRET_NAME`. The policy follows the same variables:

- `NLP_MS_PLUGINS_CONFIG` stays an exact value. A free `tokenEnvVar` would let a caller name `OPENAI_API_KEY` and have the worker send that key as its bearer token.
- `PLUGIN_AUTH_AGENTIC_TOOLS` is last in the order and required, with that exact reference, so the server token's key cannot be read in its place. Without a token key name it is in no category, so a Job that has it is refused.
- A key name with a blank Secret name fails the render, as a JSON variable that is not an object does: the builder throws, so there is no Job to admit.

**D11. The provider keys are pinned to where the server reads them (GitHub #711).** For `AI_PROVIDER_KEY` and `GENERATIVE_AI_PROVIDER_KEY`, `nlp-ms.ingestJobProviderKeys` gives the server the Secret and key of its own entry of that name: the last one in `extraEnv`, else, for `AI_PROVIDER_KEY`, the chart's (`secrets.name`). The builder puts that reference on the Job and the policy pins it in `secretEnv`. An entry that is not a `secretKeyRef` gets no variables, so the key stays a literal in the Job and in `literalEnv`, except an `optional` source that is not a Secret: the kubelet skips it where it is missing and keeps the earlier entry, so it leaves the earlier reference in place rather than have the Job copy the Secret behind it (review CR-002). An `optional` `secretKeyRef` is referred to as it is, and where it is missing the Job gets no value. A literal with a `$(NAME)` expansion can hold a Secret's value once the kubelet has expanded it, so it too leaves the earlier reference in place, or the chart's own key where there is none (review CR-003). Alternative: set `KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME` to the release's key name, one line, but with a key from `extraEnv` the Job would read another Secret than the server does, and `GENERATIVE_AI_PROVIDER_KEY` would get a key the server does not have. That variable, set by hand only, still wins for both. The ingest worker reads neither key today (`src/core/embedding-service.ts` reads the embeddings and Google variables); taking them off the Job is a different change.

**D12. The names reach the server through `envFrom`, from a ConfigMap (GitHub #711).** `<fullname>-ingest-key-refs` holds the Secret and key names; `env` entries of the same name would win over it, and the policy template merges the two the same way. The server's `env` list renders as before for every value (compared by `helm template` over default, renamed Secret and `extraEnv` cases). Two other shapes were tried on a cluster and dropped. New `env` entries made `helm upgrade` fail for an install whose `extraEnv` repeats a name the chart sets (`The order in patch list ... doesn't match $setElementOrder list`). Dropping the chart's own `AI_PROVIDER_KEY` when `extraEnv` gives one cured most of that, but took the key from a server whose `extraEnv` reference is `optional` and missing, since the kubelet then keeps the earlier entry (review CR-001), and broke `helm rollback`. No checksum annotation is needed: a reference changes only with the `env` entry it is read from, which already restarts the pods. The upgrade failures a repeated name causes without this change remain (GitHub #733).

## Risks / Trade-offs

- [The policy and the builder drift] → a render test builds the Job from the env the rendered Deployment sets and checks it against the pinned values; an integration test ingests for real.
- [A mutating webhook or controller that edits Jobs (Kyverno autogen, Kueue, injectors) makes the legitimate Job refused] → documented; the value turns the policy off.
- [During an upgrade that changes a pinned value (the image tag), an old server pod's Job is refused until the rollout ends; so is every Job of a server image older than D11] → documented; the ingest is retried by the caller, and chart and image are upgraded together.
- [With `serviceAccount.create=false` and a shared account such as `default`, other Jobs from that account are refused] → documented; the value turns it off.
- [The policy takes effect some seconds after it is applied] → documented; the test waits for it.
- [The API server runs with the `ValidatingAdmissionPolicy` admission plugin disabled: the render checks only the version, so nothing is enforced and nothing says so] → documented, with a dry run of a Job that has to be refused, to make after an install.
- [An operator grants the account `create` on pods, CronJobs or another workload, or `patch`/`update` on one: the policy sees only the Jobs this account creates or updates] → the RBAC sections of the deployment guide warn against it.
- [A future Kubernetes version defaults a new field] → fails closed; the integration run on a new node image shows it.

## Migration Plan

`helm upgrade` adds the two objects. A cluster older than 1.30 sets `serviceAccount.jobAdmissionPolicy.enabled=false`. Rollback is that value or `helm rollback`; nothing is stored.

## Owner's decision

The owner approved on issue #659 (comment of 2026-12-16T09:45:40Z, "option A"): the `ValidatingAdmissionPolicy` is on by default, needs Kubernetes 1.30 or later, and the install fails on an older cluster unless `serviceAccount.jobAdmissionPolicy.enabled=false` (D7, D9). The PR is merged once its checks pass and its review is finished; a version that differs from this goes back to the owner.

Not rendering the policy under the wildcard role (D8) is not part of that decision. It is this change's own choice: it changes nothing for operators of the wildcard role, and that account can delete the policy.
