## Context

See `proposal.md` for the motivation. All facts are for `main` at f5ca32e9 unless a line says otherwise. They come from a read-only survey of the chart, `src/`, `packages/agentic-tools/`, the tests and the docs, checked against the Kubernetes documentation and the kubectl v1.36.0 source (the version the plugin image installs, `packages/agentic-tools/Dockerfile:13`). Nothing in the survey was run against a cluster; the smoke check in `tasks.md` does that. On 2026-12-14 `main` at 6bae2283 (PRs #636, #666, #665, #663, #658) was merged into this branch and the call sites were searched again on the merged tree: `invokePluginTool` calls that name a `kubectl_*` tool are still exactly the twelve below, and the plugin (`packages/agentic-tools/`) is unchanged. The line numbers below are those of the merged tree, except where a line says `at f5ca32e9` or `on main` (the state before this change).

### Identities: who holds the chart ServiceAccount's token

| Workload | ServiceAccount | Token mounted |
|---|---|---|
| agentic-tools plugin Deployment (`plugin-deployment.yaml:57-59`) | the chart's account | **yes, the only pod that mounts it** |
| knowledge ingestion Job, created at runtime by the server (`src/core/knowledge-ingestion-job.ts:348`, `:387-388`) | the chart's account | no (`automountServiceAccountToken: false`, #618) |
| server Deployment (`deployment.yaml:64-421`) | none set, so the namespace's `default` | the `default` token, never used |
| kb-sync, kb-reconcile and audit-retention CronJobs and their Jobs | none set (`default`) | no (`false`, `kb-sync-cronjob.yaml:19`, `kb-reconcile-cronjob.yaml:49`, `audit-retention-cronjob.yaml:62`, `:105`) |
| Redis, local-embeddings | none set (`default`) | the `default` token, never used |
| a user plugin (`plugins.<name>`) | its own `serviceAccountName`, else `default` | only if the operator names the chart's account (`plugin-deployment.yaml:60-62`) |

The account, the ClusterRole and the ClusterRoleBinding exist only under `serviceAccount.create=true` (`serviceaccount.yaml:1`, `clusterrole.yaml:1`, `clusterrolebinding.yaml:1`). With `create=false` the chart renders none of them and the plugin runs as `default` or as `serviceAccount.name`. The server pod holds no chart token: it reaches Kubernetes only by calling the plugin.

### Call-site survey: every Kubernetes request the code can issue

**The server.** `src/` has no `@kubernetes/client-node` import (the package is a dependency, `package.json:111`, but unused), no `kubectl` child process, no read of the in-cluster token and no raw API URL. Its only route is `invokePluginTool` (`src/core/plugin-registry.ts:69-78`), and the call sites that name a `kubectl_*` tool are these twelve. The issue names `src/core/version.ts` and `src/telemetry/client.ts`; they are `src/tools/version.ts` and `src/core/telemetry/client.ts`.

| id | file:line | trigger, and whether on the default path | kubectl command shape | RBAC needed | scope, namespace |
|---|---|---|---|---|---|
| S1 | `src/core/knowledge-ingestion-job.ts:1100` | every KB ingest in Job mode, which the chart always sets (`deployment.yaml:124-125`): **default** | `kubectl_apply` the Job manifest on stdin, `-n <ns>` | `get`, `create` on `jobs.batch` (`patch` only if a Job of that name exists and `kubectl apply` computes a patch for it, which depends on the manifest, the last-applied configuration and the live object; the name carries the request id, `:53-63`, so this does not happen in practice) | namespaced; `KNOWLEDGE_INGESTION_NAMESPACE` = release namespace (`deployment.yaml:141-142`) |
| S2 | `:533` | the wait loop, every 5 s for up to 600 s: **default** | `kubectl_exec_command get job/<name> -n <ns> -o jsonpath=...` | `get` on `jobs.batch` | namespaced, as S1 |
| S3 | `:627` | after the Job completes: **default** | `get pods -n <ns> -l job-name=<name> --field-selector=status.phase=Succeeded -o jsonpath=...` | `list` on `pods` | namespaced, as S1 |
| S4 | `:678` | diagnostics on a failed or timed-out Job | `get pods -n <ns> -l job-name=<name> -o jsonpath=...` | `list` on `pods` | namespaced, as S1 |
| S5 | `:973` | a failed pod during diagnostics | `kubectl_logs pod/<failed> -n <ns> --tail=<n>` | `get` on `pods` and on `pods/log` | namespaced, as S1 |
| S6 | `:1058` | the wait timed out or a status query failed (the cancel path) | `kubectl_exec_command delete job/<name> -n <ns> --ignore-not-found=true --wait=false` | `delete` on `jobs.batch` (no `get`: `--wait=false` returns before any wait) | namespaced, as S1 |
| S7 | `:1128` | after the Job completes, reading the result: **default** | `kubectl_logs pod/<succeeded> -n <ns> --tail=200` | `get` on `pods` and on `pods/log` | namespaced, as S1 |
| S8 | `src/tools/version.ts:687` | the `version` tool: **default**, each call | `kubectl_version` (`kubectl version --output=json`) | `get` `/version` (non-resource) | cluster; already granted by `system:discovery` |
| S9 | `:739` | the `version` tool: **default** | `kubectl_get_resource_json crd/clusterpolicies.kyverno.io` | `get` on `customresourcedefinitions.apiextensions.k8s.io`, name `clusterpolicies.kyverno.io` | cluster-scoped object |
| S10 | `:767` | the `version` tool, only when S9 succeeded | `kubectl_get_resource_json deployment/kyverno-admission-controller -n kyverno` | `get` on `deployments.apps`, name `kyverno-admission-controller` | namespace `kyverno`, which the chart does not own |
| S11 | `:795` | the `version` tool, only when S9 succeeded | `kubectl_get_resource_json validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg` | `get` on `validatingwebhookconfigurations.admissionregistration.k8s.io`, that name | cluster-scoped object |
| S12 | `src/core/telemetry/client.ts:43` | telemetry start-up, only with `NLP_MS_TELEMETRY` on and a PostHog host and key (`config.ts:54-58`, `client.ts:115-131`): **not default**; a failure falls back to a random id (`:71-80`) | `kubectl_get_resource_json namespace/kube-system` (keeps `metadata`) | `get` on `namespaces`, name `kube-system` | cluster-scoped object |

The workers (`src/jobs/knowledge-git-sync-worker.ts`, `knowledge-ingest-worker.ts`, `knowledge-reconcile-worker.ts`) call vector and knowledge tools only. The two AI tool loops are given only the KB-search tool (`src/tools/intent-resolution.ts:3610-3611`, `src/tools/knowledge-ask.ts:207-210`), and plugin tools are never registered as MCP or REST tools (`src/interfaces/mcp.ts:490-495`). No script calls the plugin's `/execute`; scripts use the operator's own kubeconfig.

**The plugin's 17 tools** (`packages/agentic-tools/src/tools/index.ts:34-69`, pinned by `tests/unit/server.test.ts:144-177`). Twelve touch no Kubernetes API: the eleven vector and collection tools (`vector_search`, `vector_store`, `vector_update_payload`, `vector_query`, `vector_get`, `vector_delete`, `vector_list`, `collection_initialize`, `collection_stats`, `vector_delete_all`, `vector_search_keywords`) talk to Qdrant over HTTP, and `knowledge_chunk` splits text. Five run `kubectl`, through one `executeKubectl` (`src/tools/base.ts:137-209`), with the account's token:

| Tool | Caller-controlled | Reach under the wildcard today | The server uses only |
|---|---|---|---|
| `kubectl_apply` (`kubectl-apply.ts:20`) | any manifest, any kinds, optional namespace | get, create or patch of any kind, in any namespace, cluster-scoped kinds included (with `namespace` set, kubectl refuses a namespaced object of another namespace; cluster-scoped objects pass) | S1 |
| `kubectl_exec_command` (`kubectl-exec.ts:23`) | a raw argument list | any verb on any resource or subresource in any namespace, `-A` included. The guard blocks only a first non-flag token `exec`, `port-forward`, `proxy` or `cp`, and is bypassable (#645). Not blocked: `create token`, `debug`, `delete`, `scale`, `rollout`, `label`, `--token`, `--as` | S2, S3, S4, S6 |
| `kubectl_get_resource_json` (`kubectl-get-resource-json.ts:19`) | any `kind/name`, optional namespace | get or list of any kind, Secrets included | S9 to S12 |
| `kubectl_logs` (`kubectl-logs.ts:19`) | resource, required namespace, raw extra arguments (which can override `-n`) | pod logs anywhere | S5, S7 |
| `kubectl_version` (`kubectl-version.ts:16`) | none | `/version` | S8 |

Under `resources: ["*"]` the wildcard also covers every subresource: `pods/exec`, `serviceaccounts/token` (so a caller can mint a token for any account in the cluster and use it with `--token`), `secrets`, and the creation of RoleBindings to roles the account already holds. The plugin pod sets no `POD_NAMESPACE` and no kubeconfig, so kubectl uses the in-cluster configuration and its default namespace is the release namespace (the mounted `namespace` file).

### What each kubectl subcommand needs from RBAC

Taken from kubectl v1.36.0 and the Kubernetes docs.

| Subcommand | Requests | Minimal RBAC |
|---|---|---|
| any command | discovery GETs on `/api*`, `/apis*`, `/openapi*` | none: `system:discovery`, bound to `system:authenticated`, grants `/api`, `/api/*`, `/apis`, `/apis/*`, `/openapi`, `/openapi/*`, `/version`, `/healthz`, `/livez`, `/readyz` |
| `apply -f -` (client-side, as S1) | GET the object; if absent POST; else PATCH | `get`, `create`; `patch` only when `kubectl apply` computes one for an existing object (the submitted manifest differs from the last-applied configuration, or the live object has drifted from it) |
| `delete <kind>/<name> --wait=false` (S6) | DELETE only | `delete` |
| `delete` with the default `--wait=true` (not used) | DELETE, then GET, LIST and WATCH by name | `delete`, `get`, `list`, `watch` |
| `get <kind>/<name>` (S2, S9 to S12) | GET | `get` |
| `get <kind> -l ... --field-selector ...` (S3, S4) | LIST | `list`; `-A` needs a cluster-wide `list` |
| `logs pod/<name>` (S5, S7) | GET the pod, then GET `pods/<name>/log` | `get pods`, `get pods/log` |
| `version` (S8) | GET `/version` | none (`system:discovery`) |
| not used by the server: `wait`, `rollout status`, `describe`, `top`, `exec`, `create token` | GET, LIST and WATCH; events; `metrics.k8s.io`; `pods/exec`; `serviceaccounts/token` | the verbs and subresources named, none granted |

`resourceNames` can restrict a `get` to one name (S9 to S12). It cannot restrict `create`, and a `list` or `watch` restricted by name needs a `metadata.name` field selector, so the Job and pod rules cannot use it (the Job names are per request, the pod names unknown).

### Which rules need cluster scope

S1 to S7 are namespaced in the release namespace and fit a `Role`. S9, S11 and S12 are cluster-scoped objects, so they need a ClusterRole bound by a ClusterRoleBinding. S10 is a Deployment in `kyverno`, a namespace the chart does not own: a RoleBinding there would make `helm install` fail where the namespace does not exist (the NamespaceLifecycle admission plugin rejects requests in a missing namespace), so it goes in the ClusterRole, restricted by `resourceNames`. S8 needs no rule.

### Tests and docs that constrain the rules

The integration harness installs release `nlp-ms` in namespace `nlp-ms` with default account values (`tests/integration/infrastructure/run-integration-tests.sh:1197-1220`), so the account is `system:serviceaccount:nlp-ms:nlp-ms`. Test and harness `kubectl` writes use the runner's own kubeconfig. The flows that go through the chart's account are every KB ingest (S1 to S7: `manage-knowledge.test.ts`, `manage-knowledge-failed-ingest-job.test.ts`, the `kb-*` tests and the intent batches that ingest fixtures), `tests/integration/tools/version.test.ts` (asserts `kubernetes.connected`, `kyverno.installed`, `webhookReady`, `policyGenerationReady` and `summary.overall: 'healthy'` at `:105-128`, `:169-176`, `:236-252`, with Kyverno installed by the `version` profile), and `plugin.test.ts` (client-side dry runs through `/execute` inside the plugin pod, discovery only). No integration test exercises S6 or S12. Nothing in CI needs other namespaces, Namespaces, CRD writes, custom resources, Secrets or RBAC objects. No unit test pins any RBAC kind (`tests/unit/helm/pod-security-context.test.ts:64` only types a ClusterRole as having no `spec`).

## Goals / Non-Goals

**Goals:**
- The chart's account holds the rules the twelve server call sites need, which also let a caller read a Job by name and the Pods of the release namespace. Directly, the chart grants it nothing to reach Secrets, tokens, `exec`, RBAC objects or, apart from the one named Deployment read, other namespaces (the cluster's built-in roles add discovery and self-review rows for every authenticated account, nothing on those). The reach that creating a Job gives inside the release namespace (run a pod as another ServiceAccount, mount its Secrets, read them back through the logs) is accepted and documented: see the risk bullet below and #659. Since then, the OpenSpec change `restrict-plugin-job-shape` (#659) restricts these Jobs by default.
- Every in-repo caller, test and documented behaviour keeps working under the default values.
- An operator who needs the old breadth gets it with one value, and the docs state what it gives away.
- `helm upgrade` narrows the role in place, and rollback is one value.

**Non-Goals:**
- Authenticating the plugin's `POST /execute` (#619, open PR #650), and the `kubectl_exec_command` guard (#645).
- The shell-quoting defect in the plugin's argument escaping (#657). It means a caller of any `kubectl_*` tool can run shell commands in the plugin pod with the account's token, so the role, not the tool code, is the boundary this change sets.
- Per-workload ServiceAccounts, `automountServiceAccountToken: false` on the server, Redis and local-embeddings pods, and admission policies that restrict what the plugin may create.
- Any change to plugin or server behaviour: comments only.

## Decisions

### D1. Two grants: a Role in the release namespace and a minimal ClusterRole

Both are bound to the chart's account and rendered only under `serviceAccount.create=true`. The ClusterRole keeps its name (`<fullname>`) so `helm upgrade` narrows the existing object instead of leaving the wildcard behind next to a new one.

Alternatives. (a) *One ClusterRole with everything, bound by the ClusterRoleBinding*: a ClusterRoleBinding applies a role's rules in every namespace, so the Job rules would reach every namespace. (b) *One ClusterRole with everything, bound by a RoleBinding*: the cluster-scoped rules (S9, S11, S12) would not apply. (c) *A second ClusterRole bound by a RoleBinding for the namespaced rules*: works, but adds a cluster-scoped object whose name is shared across releases for a rule list that only one namespace needs; a Role says that directly. (d) *A Role only*: S9, S11 and S12 need cluster scope.

### D2. The Role grants `get`, `create`, `delete` on `jobs`; `get`, `list` on `pods`; `get` on `pods/log`

```yaml
rules:
- apiGroups: ["batch"]
  resources: ["jobs"]
  verbs: ["get", "create", "delete"]   # S1 get+create, S2 get, S6 delete
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["get", "list"]               # S3, S4 list; S5, S7 get (kubectl logs reads the pod first)
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get"]                       # S5, S7
```

Left out on purpose: `patch` and `update` on `jobs` (S1 patches when a Job of that name already exists and `kubectl apply` computes a patch; the name carries the request id, so that does not happen in practice. A change to the immutable `spec.template` fails either way and only the error changes from 422 to 403; a change to mutable metadata, such as the label of the recorded smoke run, could succeed with `patch` permission, and the narrowed role refuses it: that refusal is an effect of removing `patch`); `list` and `watch` on `jobs` (the wait polls with `get`, Engram `architecture/knowledge-ingestion-job-wait-polling` #2815); `deletecollection`; `create` and `delete` on `pods` (the Job controller creates and deletes them). The Role and RoleBinding set `metadata.namespace` to the release namespace explicitly, which no other template of the chart does, so the grant lands in the release namespace even when the manifests are applied with `helm template | kubectl apply` and the test can assert it.

### D3. The ClusterRole is four `get` rules with `resourceNames`

```yaml
rules:
- apiGroups: ["apiextensions.k8s.io"]
  resources: ["customresourcedefinitions"]
  resourceNames: ["clusterpolicies.kyverno.io"]               # S9
  verbs: ["get"]
- apiGroups: ["admissionregistration.k8s.io"]
  resources: ["validatingwebhookconfigurations"]
  resourceNames: ["kyverno-resource-validating-webhook-cfg"]  # S11
  verbs: ["get"]
- apiGroups: ["apps"]
  resources: ["deployments"]
  resourceNames: ["kyverno-admission-controller"]             # S10, namespace kyverno
  verbs: ["get"]
- apiGroups: [""]
  resources: ["namespaces"]
  resourceNames: ["kube-system"]                              # S12, opt-in telemetry
  verbs: ["get"]
```

The Kyverno reads stay on by default because `version.test.ts` asserts Kyverno is installed and ready and `docs/ai-engine/tools/version.md` promises the detection; without them the `version` tool reports "Kyverno is not installed" (`src/tools/version.ts:744-760` turns any failed CRD read into that message). The `kube-system` read stays because it is one read-only object, it is only used when telemetry is on, and without it the anonymous cluster id becomes random per process. Because the ClusterRoleBinding is cluster-wide, the Deployment rule lets the account read a Deployment named `kyverno-admission-controller` in any namespace; that is a read of one fixed name and is accepted.

Alternatives. (a) *A RoleBinding in `kyverno` for S10*: fails the install where the namespace is absent. (b) *Put the Kyverno and telemetry reads behind a value*: it adds two more values and a test change for a read-only, name-restricted `get`; rejected for the least change. (c) *Drop them*: breaks `version.test.ts` and the documented behaviour.

### D4. No `nonResourceURLs` rule

kubectl's only non-resource requests here are discovery (`/api*`, `/apis*`, `/openapi*`) and `/version`, all granted to every authenticated account by `system:discovery`. The old `nonResourceURLs: ["*"]` rule was never needed for discovery. Risk: a cluster whose admin unbound `system:discovery` loses kubectl discovery for the plugin, which the wildcard used to hide (see Risks).

### D5. The opt-in is `serviceAccount.wildcardClusterRole`, a boolean defaulting to `false`

When `true`, the chart renders the pre-change ClusterRole rules unchanged (`clusterrole.yaml:13-24` on `main`) and no Role or RoleBinding, because the wildcard covers them. That is exactly "the old breadth", as the issue asks, and it keeps the test for it simple: the rules equal a fixed list. It sits under `serviceAccount:` because that block already gates every RBAC object and the key is cleanly after `values.yaml:148`, away from the hunks of PR #650 (at f5ca32e9: after `:143`, after `:616`, at `:618`). The other neighbour, PR #636 (after `:309`, `:319`, after `:612`), has since landed on `main`. The comment above it states the risk in the style of `qdrant.updateVolumeFsOwnership` and `gateway.create` (`values.yaml:476-492`, `:221-224`): with it on, every client that can reach the plugin's Service, and anything that runs in the plugin pod, can change any object in the cluster and mint a token for any account. On `main` that is any pod of the cluster, unless a NetworkPolicy of the operator's own stops it: `POST /execute` asks for no credential (`packages/agentic-tools/src/index.ts:55-128` (`handleExecute` and `handleRequest`) reads no request header, `src/core/plugin-client.ts:152-159` sends none), the Service is `ClusterIP` (`charts/templates/plugin-deployment.yaml:144`) and the chart renders no NetworkPolicy. The credential of #619 does not exist on `main`, so the comment, the changelog fragment and the docs describe callers that need none, and they need revising when #619 (PR #650) lands.

Alternatives. (a) *A top-level `rbac.*` block*: a new block for one key; the existing `serviceAccount.*` keys already gate the objects. (b) *A bounded "broad" mode or an `extraRules` list*: scope the issue does not ask for. An operator who needs a few more permissions can add a Role and RoleBinding of their own bound to the chart's account, which the docs say. (c) *A name like `clusterAdmin`*: wrong, the wildcard lacks `bind`, `escalate` and `impersonate`.

### D6. A missing or `null` key means narrowed, and a non-boolean fails the render

A release upgraded with `--reuse-values` from a chart without the key has no `wildcardClusterRole`; reading that as `true` would keep the wildcard forever and defeat the fix, so it reads as `false`, the same direction #650 takes for `plugins.agentic-tools.auth.enabled`. With `--reset-then-reuse-values` the chart's own default, `false`, applies, because the values of the old release do not set the key either; so no upgrade mode keeps the wildcard unless the operator sets the key to `true`. A string such as the one `--set-string x=false` produces is truthy in a Go template, so a non-boolean is refused with the `kindIs "bool"` check that `charts/templates/_security-context.tpl:39-44` already uses, naming the key. The check runs where the value is read, so it applies when RBAC is rendered (`serviceAccount.create=true`); with `create=false` the value has no effect, as every other RBAC setting.

### D7. One ServiceAccount stays

Only one pod mounts a token for it, so splitting it adds objects and migration for no reach that D1 to D3 do not already remove.

### D8. Changelog type `breaking`, so the human design gate applies

By default the plugin's kubectl tools lose the reach listed in the proposal. No in-repo call site breaks, but a chart-default tightening that removes behaviour a caller could use has been `breaking` in this repository (`425-chart-pod-security-context-and-resources.breaking.md`, `585-qdrant-pod-restricted-profile.breaking.md`, both of which also say "nothing needs doing with the default values"), while `bugfix` was used where no caller-visible capability changed (#584, #618). `AGENTS.md` makes "anything else that needs a `breaking` changelog fragment" a human design gate item, and PR #650's design (`D10`, "RBAC is left as it is") leaves the scope of the `kubectl_*` tools and of user plugins to "a separate decision". The checklist, item by item:

- Settles a question the issue leaves to a human: no, the issue prescribes the narrowing and the opt-in. The smaller choices (D3, D5, D6) are made here with their reasons.
- Breaks a published contract: **yes**, by the `breaking` fragment. No MCP tool schema or REST shape changes.
- Changes the security model: no. Who is authenticated and how tokens work do not change; the account's authority is reduced inside the existing model. The `create`-on-`jobs` residual below is an owner call on how much to accept.
- Moves an ownership boundary, adds a dependency or a migration, supersedes an Engram `architecture/*` or an OpenSpec design decision: no. Engram holds no decision on the chart role; the archived `ingest-job-no-service-account-token` design (`design.md:13`) and PR #650 both name the narrowing as separate work, and `cancel-kb-work-when-caller-moves-on` (`design.md:7`, `:90`) relies on `delete` on `jobs`, which D2 keeps.
- A new major architecture decision no spec asks for: no, the issue asks for this.

So the PR is taken to green CI and a settled review and is not merged. Its description starts with a `## Human decision needed` section: *approve the breaking default narrowing, with these defaults: Kyverno reads and the `kube-system` read on, the opt-in named `serviceAccount.wildcardClusterRole`, a missing key meaning narrowed, and the `create`-on-`jobs` residual accepted and documented.* The recommendation is to approve.

### D9. Where the edits go, and the order with the open PRs

New values only under `serviceAccount:` after `values.yaml:148`; no edit to the plugin block (`values.yaml:612-619` at f5ca32e9, `:650-664` now). Templates: edit `clusterrole.yaml`, add `role.yaml` and `rolebinding.yaml`; none of PR #650, PR #636 (landed) or #645 touches them, and `plugin-deployment.yaml` is left alone. Docs: a new `## Kubernetes RBAC` section of `docs/ai-engine/setup/deployment.md` between `## TLS Configuration` and `## Pod Security Context and Resources`, plus the bullet at `:26` and the two sentences that say the account's ClusterRole can write any resource in the cluster (`:796` and `:955`; `:796` and `:869` at f5ca32e9, and the second is `:1188` on PR #650's branch). PR #650 rewrites the second, which this change also corrects, so whichever lands second resolves that one line; PR #650 leaves the first alone. PR #650 also adds about eight statements that say the ClusterRole is still wide (on its branch: `SECURITY.md:55`, `:59`, `charts/templates/NOTES.txt:27`, `plugin-networkpolicy.yaml:4`, `values.yaml:647`, `deployment.md:277`, `:1188`, `docs/analysis/plugin-boundary.md:20`). They go stale when both land; a follow-up issue lists them. PR #650's integration test `tests/integration/tools/plugin-auth.test.ts` (`:251-273` at b227d0e5) uses `kubectl_apply` of a ConfigMap with the server token as its positive control and expects `toolSuccess: true`; under the narrowed role that apply is `Forbidden` (the product needs no `configmaps` grant, and D2 and D3 add none), so the PR that merges second changes that control, for example to a Job in the release namespace or a `kubectl_get_resource_json` read of one. Issue #632 (an undecided human-gate option, not dispatchable) says "No RBAC change: the chart's ClusterRole already covers Secrets"; that stops being true, because its Secret-per-ingest option would need `create` on `secrets` in the Role, and a note goes on that issue. #645's proposed verb allowlist has no `delete`, which S6 needs through `kubectl_exec_command`: a note went to that unit and to the issue.

### D10. Verification at three levels

1. Chart render, in `tests/unit/helm/service-account-rbac.test.ts` on `tests/unit/helm/_helpers/helm-template.ts`: the exact default rules, no wildcard, the sensitive-resource scan, the namespaces, the renamed account, the opt-in, the validation and `create=false`. The helper has no pick-by-kind function, so the test filters by `kind`; tables are built from short lists, because SonarCloud's 3% new-code duplication gate counts test files (10 identical consecutive lines with 100 tokens are a clone).
2. A live check in CI: one assertion in the plugin integration test, run inside the plugin pod through `/execute`, that reads the account's own `auth can-i` answers and a Forbidden read of a Secret. It is red with `serviceAccount.wildcardClusterRole=true` and green with the default, which proves the negative on a real API server and uses the opt-in for the red step.
3. The existing positive coverage, which must stay green: `manage-knowledge`, `manage-knowledge-failed-ingest-job`, `version`, `plugin`.

Then a smoke check on a real cluster, last, in `tasks.md`.

## Risks / Trade-offs

- [An operator or integration that calls the plugin's kubectl tools for anything the rules do not grant (`scale`, `rollout`, `label`, `get` of kinds or namespaces the rules do not name, `kubectl_apply` of other manifests, `logs` elsewhere) gets `Forbidden` after the upgrade, unless another binding of the account grants it] → the `breaking` fragment says so and names the opt-in; `docs/ai-engine/setup/deployment.md` lists what stops working and the three ways to get it back (the opt-in, a Role and RoleBinding of the operator's own, or `serviceAccount.create=false` with their own account).
- [`create` on `jobs` still lets any caller of the plugin's kubectl tools (on `main`, any client that can reach the plugin's Service, because `/execute` asks for no credential: #619), or code injected into the plugin (#657), run a pod as any ServiceAccount in the release namespace, mount any Secret or ConfigMap there (the plugin tokens, the AI keys in `secrets.name`), read them back through `pods/log`, and run a privileged pod unless the namespace enforces a Pod Security Standard. What that reaches depends on the permissions and credentials available in the release namespace, so the role does not contain a caller who can create Jobs] → accepted for this change and stated plainly in the docs, with the guidance to run the release in a namespace of its own that holds no other workloads' Secrets or privileged ServiceAccounts (the `restricted` Pod Security Standard limits the pod, not the credentials it can mount); follow-up issues for a ValidatingAdmissionPolicy that accepts only the shape `buildKnowledgeIngestionJobManifest` builds, and for moving Job creation out of the generic `kubectl_apply`. Since then, the OpenSpec change `restrict-plugin-job-shape` (#659) restricts these Jobs by default.
- [A call site the survey missed, because it was static and the unit tests mock the plugin] → the three levels of D10 and the smoke check exercise S1 to S5, S7 to S11 live; S6 and S12 have no integration test, so the smoke check runs both with `can-i` and as `kubectl` commands as the account (not through the plugin: no plugin pod ran on the Kind cluster of task 7.1, which ran S1 to S12 that way and saw no refusal of a permitted call); the reviewers re-read `src/` against the rules.
- [A `Forbidden` on a call site is misreported: `src/tools/version.ts:744-760` says "Kyverno CRDs not found" for any failed read] → filed as a follow-up; the rule keeps S9 to S11, so the default install is not affected.
- [`KNOWLEDGE_INGESTION_NAMESPACE` overridden through `extraEnv` (appended last, wins: `deployment.yaml:340-343`) puts Jobs outside the release namespace, where the Role does not reach] → documented as needing the opt-in or the operator's own RBAC; the default sets it to the release namespace.
- [An admin who removed or unbound `system:discovery`: the old `nonResourceURLs: ["*"]` rule hid that, and kubectl discovery now fails] → documented as a requirement of the cluster; the opt-in restores the old behaviour.
- [Upgrades narrow silently, whichever way they are run: `--reuse-values` reads a missing key as `false`, and `--reset-then-reuse-values` starts from the chart's default, `false`] → D6 makes narrowed the meaning of a missing key; the fragment and the docs say that neither flag keeps the old behaviour (`--reset-then-reuse-values` is the flag #425 names for getting a chart's new defaults, so here it narrows too), and give `--set serviceAccount.wildcardClusterRole=true`, or `--set nlp-ms.serviceAccount.wildcardClusterRole=true` for the umbrella chart, to the operator who wants the old behaviour.
- [The `Deployment` rule reads one fixed name in every namespace] → read-only and name-restricted; accepted.
- [Merge order with PR #650 and the stale statements] → D9; the order is #650 first, then this change, then the one-line fix.
- [Cluster-scoped names collide between two releases that share a full name in two namespaces] → pre-existing and unchanged: the ClusterRole keeps its name.

## Migration Plan

1. `helm upgrade` renders the narrowed ClusterRole under the same name, which Helm patches in place, and adds the Role and RoleBinding. RBAC is read live by the API server, so the plugin pod is not restarted and an ingest Job in flight keeps its pod.
2. Check with `kubectl auth can-i --list --as=system:serviceaccount:<ns>:<account> -n <ns>`, then run one ingest and the `version` tool. The list shows the rules above and the rows that the API server's own ClusterRoles give every account, which are not the chart's: three `create` rows on `selfsubjectreviews`, `selfsubjectaccessreviews` and `selfsubjectrulesreviews` (`system:basic-user`) and 20 non-resource URL rows with the verb `get` (`system:discovery`, `system:public-info-viewer` and `system:service-account-issuer-discovery`; five of them appear twice). No row names `secrets`. Observed on a Kind cluster, Kubernetes v1.35.0, as the account through `--as` (task 7.1); the output is in `docs/ai-engine/setup/deployment.md`, "Checking what the account holds".
3. Rollback: set `serviceAccount.wildcardClusterRole=true` (the ClusterRole is wide again, and Helm removes the Role and RoleBinding, which the new revision no longer renders: Helm's behaviour, not run), or `helm rollback` (not run). No `helm upgrade` or `helm rollback` was run (task 7.1). `kubectl apply` of the opt-in render over the default objects replaced the ClusterRole's four rules with the three wildcard rules in place and left the Role and RoleBinding until they were deleted by name, because `kubectl apply` does not prune.
4. The role is narrowed whichever upgrade mode is used (`--reuse-values`, `--reset-then-reuse-values`, or neither flag) unless the command sets the value: an operator who wants the old behaviour passes `--set serviceAccount.wildcardClusterRole=true` on the same command, or sets it in the values file that command passes.
5. The umbrella chart `charts/nlp-ms-stack` passes values to this chart under `nlp-ms:`, so the key there is `nlp-ms.serviceAccount.wildcardClusterRole`. Rendered with `helm template` from a scratch copy of the umbrella chart (2026-12-14): `--set nlp-ms.serviceAccount.wildcardClusterRole=true` renders the wildcard ClusterRole, the default renders the four-rule one, and the key without the `nlp-ms.` prefix changes nothing. Not run as an upgrade.

## Open Questions

- Whether to add a ValidatingAdmissionPolicy or a dedicated Job-creation tool to close the `create`-on-`jobs` residual. It does not change this change's specs or tasks; a follow-up issue tracks it.
- Whether to set `automountServiceAccountToken: false` on the server, Redis and local-embeddings pods, which mount a `default` token they never use. Independent of this change; a follow-up issue tracks it.
