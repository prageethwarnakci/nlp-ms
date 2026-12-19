# Helm Deployment & Runtime Configuration

Codebase-analysis task 18. Covers the Helm chart topology and
configuration surface. Originally verified against source on 2026-07-14;
updated 2026-07-21 (PRD #55) after the finding below led to removing the
entire feature it was about, rather than just patching the default.
Day-to-day deployment commands (`npm run dev:deploy`, CI secret sync,
test-cluster flags) are already documented in the top-level `CLAUDE.md` —
not repeated here.

## Resolved: the vendored controller and its `capabilityScan` dead-route default are gone (PRD #55, 2026-07-21)

This section originally documented a live bug: `charts/nlp-ms-stack`
shipped `capabilityScan.enabled: true` by default, and the
`CapabilityScanConfig` CR it created hardcoded an endpoint
(`/api/v1/tools/manageOrgData`) removed from this fork back on 2026-07-11.
Investigating that bug for a fix surfaced a bigger question: **did
anything in the current 5-tool surface actually consume any of the
controller's 5 CRDs?** The answer was no for all five —
`GitKnowledgeSource` was already fully superseded by the in-repo CronJob
worker (PRD #1), `ResourceSyncConfig` was already correctly disabled,
`RemediationPolicy` had zero CR instances anywhere, and `Solution` only
backed the already-removed `recommend` tool. Rather than patch one
default, PRD #55 removed the vendored `charts/dot-ai-controller/` chart
entirely, its dependency from `charts/nlp-ms-stack/Chart.yaml`, and the
two CR-instance templates (`capabilityscanconfig.yaml`,
`resourcesyncconfig.yaml`) — see `prds/55-remove-dead-weight-from-dot-ai-fork.md`
for the full removal record.

## Chart topology: two charts now, one always deployed

- **`charts/` (standalone `nlp-ms` chart)** — the MCP server itself.
  `Deployment` + `Service` + optional `Ingress`/`Gateway`+`HTTPRoute`
  (mutual exclusivity is properly enforced at template-render time —
  `ingress.yaml` has an explicit `{{- fail "Cannot enable both
  ingress.enabled and Gateway API usage..." }}` guard, and `gateway.yaml`
  separately fails if both `gateway.name` and `gateway.create` are set, or
  if `gateway.create` is true without a `className`/enabled listener — this
  one is solid, not just documented-by-comment) +
  `ServiceAccount`/`Role`/`RoleBinding`/`ClusterRole`/`ClusterRoleBinding`
  (a namespaced `Role` and `RoleBinding` for the knowledge ingestion Job and a
  four-rule `ClusterRole`, unless `serviceAccount.wildcardClusterRole=true`,
  which renders the old wildcard `ClusterRole` and no `Role`) + the
  `agentic-tools` plugin `Deployment`/`Service`
  (`plugin-deployment.yaml`) + its `NetworkPolicy` (`plugin-networkpolicy.yaml`,
  GitHub issue #619) + the KB-sync `CronJob`/hook-`Job`
  (`kb-sync-cronjob.yaml`, task 13) + a `local-embeddings.yaml` template
  (not otherwise explored in this analysis pass) + `mcp-servers-configmap.yaml`
  (external MCP server auth config, task 15) + `plugin-configmap.yaml`.
  This is the chart `tests/integration/infrastructure/run-integration-tests.sh`
  deploys for the test cluster (per `CLAUDE.md`).
- **`charts/nlp-ms-stack`** — umbrella chart wrapping the above (its only
  remaining dependency). This is the chart a fresh production deployment
  most likely reaches for.

## Configuration surface

Secrets (`charts/templates/secret.yaml`, `values.yaml` `secrets:` block)
follow the same precedence pattern documented in
`docs/analysis/ai-provider-abstraction.md`: separate keys for
`auth.token` (bearer auth), `anthropic.apiKey`, `openai.apiKey`
(embeddings), and the universal `aiProviderKey` (every non-Anthropic
provider) — all optional at the chart level ("only needed if chart should
create the secret"), implying the common pattern is an externally-managed
`Secret` referenced by name (`secrets.name`) rather than chart-templated
values containing live credentials in a `values.yaml`/`helm upgrade -f`
file.

`auth.enabled` (default `true`, GitHub issue #806) says whether the server
authenticates. With it, the server takes `NLP_MS_AUTH_TOKEN` from the
Secret's `auth-token` key, and with no token there it answers 401 to every
request that needs authentication. `false` gives the server
`NLP_MS_AUTH_DISABLED=true` and no token entry, so it serves anyone who
reaches it. See `docs/ai-engine/setup/authentication.md`.

Ingress and Gateway API exposure are both **disabled by default**
(`ingress.enabled: false`, `gateway.name`/`gateway.create` both empty/false)
— a fresh install is not externally reachable until one is explicitly
configured, a safe default. When Ingress is used, the chart derives the
ingress `proxy-body-size` annotation from
`knowledge.validation.maxContentLength` (issue #345), so the edge and the
server agree on the largest body; see "The ingress body limit follows the
server's cap" below. Until #345 it was a literal `10m`, kept in sync with
the content limit by a comment only, and the edge answered 413 to an ingest
the server would have accepted.

The server caps request bodies itself (issue #318), because the edge limits
do not cover every caller:
- **The Gateway path:** the chart's `HTTPRoute` and `Gateway` set no body
  limit, so only whatever the Gateway implementation imposes applies.
- **In-cluster callers:** they reach the Service on port 3456 directly and
  pass neither the ingress nor the Gateway.

Every POST and PUT body, on the REST routes and on the MCP endpoint, is read
under one cap: `requestBodyLimitBytes` in `src/interfaces/request-limits.ts`,
passed to `parseRequestBody` in `mcp.ts`.
- **The value:** `6 × knowledge.validation.maxContentLength + 1 MiB`, which is
  63,963,136 bytes (61 MiB) with the default 10,485,760. Six bytes is the
  most a JSON encoder writes for one character (a `\uXXXX` escape), so an
  ingest at the content limit is never refused by the cap. The 1 MiB is for
  the `uri`, the metadata and the JSON around them, and it bounds them:
  neither field has a size limit of its own in direct mode (Job mode limits
  each of them in bytes, see below), so an ingest whose `uri` and metadata
  take more than about 1 MiB beside content at the limit gets the 413 too.
- **No separate setting:** the cap follows `maxContentLength`, so raising
  that value raises the cap too. The ingest's own content check reads the
  same function (`knowledgeContentLimits`).
- **A body over the cap** gets the existing 413 `PAYLOAD_TOO_LARGE`, whether
  it declares `Content-Length` or is chunked. The response carries
  `Connection: close`, and the rest of the body is never read.
- **Not what limits the size of a Job-mode ingest:** the body cap, and the
  ingress limit derived from it below, are far above what a Job-mode ingest can
  carry (the mode the chart sets); the byte limit is what limits it. Job mode
  accepts at most 131,043 UTF-8 bytes of content (each `$` counted twice), about 1% of the default
  character limit, and refuses a larger document that passed the request's own
  validation with 400 `INVALID_CONTENT` (issue #617, see
  [Job mode: a byte limit](../knowledge-restful-api.md#job-mode-a-byte-limit),
  which gives the order of the checks).
  The cap still applies to every request, and the character limit to every
  mode; direct mode has no byte limit.

Measured against a local server process built from that change, with the
default limit. The capture below omits the interim `100 Continue` response
and the `Date`, CORS and `Transfer-Encoding` headers:

```text
$ curl -s -i -X POST http://127.0.0.1:38318/api/v1/nlp/resolutions -H 'Content-Type: application/json' --data-binary @over-cap.body   # 63,963,137 bytes
HTTP/1.1 413 Payload Too Large
Content-Type: application/json
Connection: close

{"success":false,"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body exceeds 63963136 bytes"}}
```

The same request sent with `Transfer-Encoding: chunked` got the same
response.

**The ingress body limit follows the server's cap (issue #345).** With
`ingress.enabled`, the chart sets
`nginx.ingress.kubernetes.io/proxy-body-size` to the same number, in bytes
(`nlp-ms.ingressProxyBodySize`, `charts/templates/_input-limits.tpl`):
- **The formula:** `6 × M + 1,048,576`, where `M` is the content maximum
  the server ends up using. That is 63963136 (61 MiB) with the defaults,
  and it rises with `maxContentLength`.
- **`M` follows the server's own rules** (`knowledgeContentLimits`): a
  minimum or maximum that is not a positive integer takes its default (50,
  10,485,760), and a maximum that is not above the minimum takes the default
  maximum. So a value the server ignores gives the default cap at the edge
  too.
- **Your own value wins:** a `proxy-body-size` set in `ingress.annotations`
  or in the global `annotations` is rendered instead. A `null` or empty
  value, in either place, counts as unset, and the derived value is used.
  Your value must be at least the server's cap, or the edge answers 413 to
  ingests the server accepts.
  `charts/values.yaml` no longer sets one, and shows a commented example.
- **A bound:** with the ingress enabled, an effective maximum above
  1,000,000,000,000 characters fails rendering, naming the value
  (`--set knowledge.validation.maxContentLength=2000000000000` gives
  `knowledge.validation.maxContentLength is 2000000000000 characters, above
  the 1000000000000 this chart supports: ...`).
- **Unchanged:** the Gateway path, whose `HTTPRoute` still sets no body
  limit.
- **The annotation asks; the controller decides.** ingress-nginx enforces it.
  Traefik's ingress-nginx provider, which the repository's clusters run since
  ingress-nginx was retired (GitHub #608), does not while request and response
  buffering are off, as the chart sets them: an oversized body reaches the
  server, which answers 413 itself (see
  [Ingress Controller](../ai-engine/setup/deployment.md#ingress-controller)).

**Fixed: a values-file content limit now reaches the server (issue #345).**
`deployment.yaml` rendered `KNOWLEDGE_CONTENT_MIN_LENGTH` and
`KNOWLEDGE_CONTENT_MAX_LENGTH` with `quote`. Helm reads a values-file number
as a float64, and `quote` printed a large one in exponent form. The server's
parser (`parsePositiveIntEnv`, `src/core/env-parse.ts`) accepts digits only,
so it kept its default, and a `maxContentLength` set in a values file had no
effect. The chart now writes an integral number as a plain integer
(`nlp-ms.knowledgeContentLengthEnv`); anything else is passed unchanged, so
the server's fallback applies as before. The defaults render to the numbers
the server used anyway, so a default install is unchanged.

Rendered with Helm v3.20.2 from the #345 chart, with the defaults and then
with a raised content limit:

```text
$ helm template ./charts --set ingress.enabled=true | grep -E -A1 'name: KNOWLEDGE_CONTENT_MAX_LENGTH|proxy-body-size'
        - name: KNOWLEDGE_CONTENT_MAX_LENGTH
          value: "10485760"
--
    nginx.ingress.kubernetes.io/proxy-body-size: "63963136"
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
$ cat tmp/content-limit.yaml
knowledge:
  validation:
    maxContentLength: 20000000
$ helm template ./charts --set ingress.enabled=true -f tmp/content-limit.yaml | grep -E -A1 'name: KNOWLEDGE_CONTENT_MAX_LENGTH|proxy-body-size'
        - name: KNOWLEDGE_CONTENT_MAX_LENGTH
          value: "20000000"
--
    nginx.ingress.kubernetes.io/proxy-body-size: "121048576"
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
$ helm template ./charts --set ingress.enabled=true --set-string 'ingress.annotations.nginx\.ingress\.kubernetes\.io/proxy-body-size=100m' | grep proxy-body-size
    nginx.ingress.kubernetes.io/proxy-body-size: 100m
```

The chart before #345 (at `034d16cc`), rendered the same way, gave
`value: "1.048576e+07"` and `proxy-body-size: 10m` with the defaults, and
`value: "2e+07"` with `tmp/content-limit.yaml`.

## Plugin authentication and the plugin NetworkPolicy (GitHub issue #619)

The `agentic-tools` plugin refuses `POST /execute` without a bearer token. The operator's view is in
[Plugin authentication](../ai-engine/setup/deployment.md#plugin-authentication) and the trust model in `SECURITY.md`; this
is the chart's side, read from the templates and checked with `helm template` (Helm v3.20.2) on 2026-12-12. What Helm did
on an upgrade, an owner change and a rollback was observed in part (last paragraph of this section) against a real API
server with no kubelet; nothing here was run on a cluster with pods, and no integration test was run on one.

**Values** (all read with `dig` or `index`: a release upgraded with `helm upgrade --reuse-values` keeps its old values,
which lack these keys, and an absent key reads as "authentication on, policy on, no token value supplied"):

| Value | Default | What it does |
|---|---|---|
| `secrets.pluginServerToken.keyName`, `.token` | `plugin-server-token`, empty | the key of the server token in the Secret `secrets.name`, and its value when the chart owns the Secret |
| `secrets.pluginWorkerToken.keyName`, `.token` | `plugin-worker-token`, empty | the same for the worker token |
| `plugins.agentic-tools.auth.enabled` | `true` | `false` gives the plugin `AGENTIC_TOOLS_AUTH_DISABLED=true` and no workload a token entry, a `tokenEnvVar` or the key-name variable |
| `plugins.agentic-tools.networkPolicy.enabled` | `true` | `false` renders no NetworkPolicy |

**Wiring: one variable name, four workloads, each fed its own class's token.** Every caller reads
`PLUGIN_AUTH_AGENTIC_TOOLS` from a `secretKeyRef` (`optional: true`) to `secrets.name`, and its plugin config names that
variable in `tokenEnvVar`. The plugin's own two entries, `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN`,
are not optional, so a plugin pod whose Secret lacks a key does not start.

| Workload | Where its plugin config is built | Token key |
|---|---|---|
| the server | the ConfigMap `plugins.json` (`nlp-ms.pluginsConfig` in `_helpers.tpl`) and the env in `deployment.yaml` | server |
| the KB sync CronJob and its hook Job | `kb-sync-cronjob.yaml` | worker |
| the KB reconcile CronJob | `kb-reconcile-cronjob.yaml` | worker |
| the knowledge ingestion Job, which the server builds and the chart cannot render | `getPluginConfigJson` in `src/core/knowledge-ingestion-job.ts`; the chart gives the server `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` | worker |

A caller's env entry and its `tokenEnvVar` are rendered under one condition (`nlp-ms.pluginAuth` and `nlp-ms.pluginAuthEnv`
in `_helpers.tpl`), so they are present together or absent together. The server never writes the token into the ingest
Job's manifest: it puts a `secretKeyRef` to the key that `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` names.

**One owner for the Secret, and a guard where the chart owns it.** `charts/templates/secret.yaml` used to render when any
of eight credential values was non-empty; that condition is now the helper `nlp-ms.secretOwner`, which lists those eight
and the two plugin token values, and `secret.yaml`, the render guard and the checksum annotation all read it, so they
cannot disagree. When it says the chart owns the Secret and authentication is on, the render fails unless both token values
are supplied and differ. When it says the operator owns the Secret (no value supplied) the chart asks for nothing, because
it cannot see what the operator's Secret holds, and the plugin pod does not start without its keys. A Secret that is partly
chart-rendered and partly hand-edited is unsupported (what Helm 3.20.2 did with one is in the last paragraph of this
section). The guard also refuses two equal token values, two equal key names,
an `auth` or `networkPolicy` that is not a map, an `enabled` that is not a boolean (so `--set-string
plugins.agentic-tools.auth.enabled=false` fails by name) and a token that is not a string (YAML and `--set` read a run of
digits as a number and lose some of it). A token value is trimmed (a value of spaces and newlines counts as not supplied,
and does not make the chart the owner), and when the chart owns the Secret with authentication on it must satisfy the
plugin's own rule, 32 or more characters, all visible ASCII (`^[!-~]{32,}$` in the helper), so that a value the plugin would
refuse at start fails the render, naming the value and never printing it, and not as a crash loop during `helm upgrade
--wait` (audit finding A-003 of the OpenSpec change). A U+0085 (NEL) counts as not visible ASCII wherever it stands, an
edge included: Go's `trim` removes it and the plugin's JavaScript `trim` does not, so the helper looks for it in the value
as supplied (audit finding A-005). The check cannot see a Secret the operator owns, where the plugin
refuses a bad token at start. A last guard fails the render when `plugins.agentic-tools.env` names
`AGENTIC_TOOLS_AUTH_DISABLED`, `AGENTIC_TOOLS_SERVER_TOKEN` or `AGENTIC_TOOLS_WORKER_TOKEN`, with authentication on or off
(audit finding A-004): the plugin's `env` is rendered after the chart's own entries and Kubernetes keeps the last entry of a
name. It cannot read `envFrom`. Because that guard reads the name of every `env` entry, the same helper also fails the
render when `plugins.agentic-tools.env` or `envFrom` is not a list (A-007: `env: {}` and `envFrom: {}` rendered without an
error before #619 and now fail; on an upgrade with `--reuse-values` a stored `{}` is not dropped by deleting the key or by
`null`, and a stored string, number or bool is not dropped by deleting the key; `--set-json 'plugins.agentic-tools.<key>=[]'`
was accepted over a stored `{}` (both keys), over a string, a number and a bool for `env`, and over a string for `envFrom`,
see [Plugin authentication](../ai-engine/setup/deployment.md#plugin-authentication)) and when an `env` entry is not a map with a non-empty string `name` (A-008: a string, a
nested list, a number, `null`, a map with no `name`, a capitalised `Name`, a `name` that is not a string or is empty), with
the position and the Go kind of the entry in the message and never its value. Like the name guard it applies whenever the
plugin is enabled, an external plugin (an `endpoint` and no `image`) included. Each case was rendered with `helm template`;
the errors are quoted in
[Plugin authentication](../ai-engine/setup/deployment.md#plugin-authentication).

**The pod annotation.** With a chart-owned Secret and authentication on, the pod templates of the plugin Deployment and the
server Deployment carry `checksum/plugin-auth`, the SHA-256 of the JSON of the two token values (never the values). A render
with a changed value gave a different annotation on both templates. With an operator-owned Secret there is nothing to hash,
so the annotation is absent and a changed Secret needs the restarts in the deployment guide. Against a real API server (no
kubelet), `helm upgrade` with one token changed moved the annotation on both Deployments and raised both generations by one,
and an upgrade with identical values changed neither; that the pods then roll was not observed.

**The NetworkPolicy** (`charts/templates/plugin-networkpolicy.yaml`, `<release>-agentic-tools`) selects the plugin's pods by
`app.kubernetes.io/name: agentic-tools` and the release, declares only `Ingress`, and admits TCP to the plugin's port
(`nlp-ms.pluginPort`, so `plugins.agentic-tools.port` moves it) from pods of the same namespace (a `podSelector` with no
`namespaceSelector`) that are the server (`nlp-ms.serverSelectorLabels`), the KB sync and KB reconcile pods
(`nlp-ms.jobPodLabels` with those components) and the ingest Job pods (`app: nlp-ms`, `component: knowledge-ingestion`).
It has no egress rule: the plugin needs the Kubernetes API, Qdrant and DNS. The ingest Job's labels are set in
`src/core/knowledge-ingestion-job.ts`, carry no release label (two releases in one namespace admit each other's ingest
Jobs) and are pinned against the real builder by `tests/unit/helm/plugin-networkpolicy.test.ts`. The policy is ignored on a
CNI that does not enforce NetworkPolicy, so the token is the control that always applies. No test asserts that the policy
blocks. The integration cluster's default network plugin (kindnetd, Kind v0.31.0) did enforce it in a hand check on
2026-12-16: a pod with none of the four label sets timed out and one with the KB sync labels was answered. It was also run by
hand with Calico v3.33.1 (commit `b227d0e5`, and again on `main` at `bef51f78`; GitHub issue #694): unlisted pods on the pod network
were blocked, the four sources connected, and the kubelet's probes and a `kubectl port-forward` were admitted; a `hostNetwork`
pod on the plugin's own node also connected, which is accepted as a limit (see `SECURITY.md`). Other network plugins were not
run.

**Dev and test paths** supply the tokens as Secret entries, never as chart values, because a chart value would make the chart
own the Secret: `scripts/deploy-dev-complete.sh` and `scripts/nlp-ms.nu` blank every value of the helper's list (the two
plugin token values included) and write `plugin-server-token` and `plugin-worker-token` into `nlp-ms-secrets`, and the
integration runner writes two random 64-hex values per run. `.github/workflows/build-qdrant-test-image.yml`, which builds
its Secret by hand (`workflow_dispatch` only, not run by CI), gains the same two keys.

**What Helm did, and what was not observed.** Task 4.4 of the OpenSpec change ran the Helm side of the upgrade matrix with
Helm 3.20.2 (client-side three-way merge; `helm upgrade --help` has no `--server-side` flag) against a bare `kube-apiserver`
and `etcd` with **no kubelet, scheduler or controller manager**: no Pod existed, Deployments never rolled or became Ready,
Jobs never ran. So objects, patches, deletions, annotations, hook ordering and Helm's reactions are observed, and the
operator's steps built on them are in the deployment guide ([Install and upgrade](../ai-engine/setup/deployment.md#install-and-upgrade-in-this-order),
[Changing who owns the Secret](../ai-engine/setup/deployment.md#changing-who-owns-the-secret),
[Rollback](../ai-engine/setup/deployment.md#rollback-and-removing-the-keys-it-leaves)). In short:

- **Upgrade without token values.** `helm upgrade --reuse-values` on a chart-owned release with no token values fails the
  render and changes nothing (one revision, `deployed`, the Secret's keys and both Deployments' generations unchanged).
  With both values the unrelated credentials are kept, the Secret gains the two keys and the NetworkPolicy appears.
- **Rollback and the keys it leaves.** As this change shipped, `charts/templates/secret.yaml` wrote `stringData`, which
  Helm's merge never removes once a later manifest drops the key (a two-Secret test chart showed `data` with `b64enc` does
  remove it), so after a rollback to the previous chart the Secret still held both plugin keys. Since GitHub issue #641 the
  chart writes `data`: a rollback from a revision of that chart removes them from a chart-owned Secret. A rollback from a
  revision that wrote `stringData` still leaves them, and a Secret you own always keeps them.
- **A mixture.** A key the chart does not render survives upgrades and a rollback; a hand edit of a key it renders is reverted
  by any `helm upgrade`, even with identical values.
- **An owner change.** Chart-owned to operator-owned: Helm deleted the old Secret, and `helm rollback` re-created it from
  the values stored in the old revision. Operator-owned to chart-owned: `helm rollback` deleted the chart-rendered Secret.
  Installing onto an existing Secret of the same name is refused; `--take-ownership` makes Helm adopt it and overwrite its
  values; `helm.sh/resource-policy: keep` makes a later rollback fail with `no Secret with the name "nlp-ms-secrets" found`.
  A copy of a chart-rendered Secret has to drop its `meta.helm.sh/release-*` annotations and the Helm labels.
- **The KB sync hook.** `post-install,post-upgrade`, weight 10, delete policy `before-hook-creation,hook-succeeded`, and
  `backoffLimit: 1` at `charts/templates/kb-sync-cronjob.yaml:139`, so a failing hook makes two pod attempts. Without
  `--wait` the hook Job existed about 2 seconds into the upgrade while no Deployment was Ready; with `--wait` the hook Job
  was never created and the upgrade ended with `context deadline exceeded`; a hook Job that ended `Failed` made the upgrade
  fail with `post-upgrade hooks failed` and left the release `failed` until the next upgrade replaced the Job.

**Not observed:** what pods do through an upgrade (the plugin and server pods rolling, `CreateContainerConfigError`, an old
server pod against the new plugin during a rollout, ingest Jobs during an owner change and the time a failing hook Job takes
to fail); the NetworkPolicy on any network plugin but Calico v3.33.1 and the test cluster's kindnetd (of kindnetd only the hand check above: one pod blocked, one admitted); Helm 4 and server-side apply.

**The integration tests** ran later: on 2026-12-16 the `infra` batch, `plugin-auth.test.ts` among it, and the `kb` batch, with
ingest through the Job, ran on a one-node Kind v0.31.0 cluster. One test in each failed because the host had no Anthropic or
OpenAI key (GitHub issues #709 and #635); the one of #635 is the KB sync fixture, so a sync run that ingests a file was not
observed there.

## Dispatch and stub wiring (added 2026-07-15, for M3 dispatch testing)

Three secrets and two config values were added to support the
NLP→resolve→dispatch flow against IC-MS/ID-MS, plus stub services that let
dev/test clusters exercise the flow without the real M3 services.

**Secrets** (`charts/values.yaml`, `secrets:` block — same
externally-managed-Secret pattern as the other credentials in this section):

| Values key | Secret key name | Env var | Purpose |
|---|---|---|---|
| `secrets.dispatchToken` | `dispatch-token-secret` | `DISPATCH_TOKEN_SECRET` | HMAC signing secret for dispatch confirmation tokens (`signConfirmation()`, `confirmation-tokens.ts`) and for the dispatch verdict (`signDispatchVerdict()`, `dispatch-verdict.ts`). With named callers the MCP session id key is derived from it too (`sessionSigningKey()`, `mcp-session-id.ts`), and above one replica the `secretKeyRef` is then not optional. Without it no result can be dispatched, reads included: the chart's `secretKeyRef` is `optional: true`, so such a deployment starts, but since issue #237 Phase 2 it signs no verdict (before, it could still dispatch reads) |
| `secrets.icMsBearerToken` | `ic-ms-bearer-token` | `IC_MS_BEARER_TOKEN` | Bearer token for IC-MS proxy/dispatch auth |
| `secrets.idMsBearerToken` | `id-ms-bearer-token` | `ID_MS_BEARER_TOKEN` | Bearer token for ID-MS proxy/dispatch auth |

`DISPATCH_TOKEN_TTL_SECONDS` is not a chart value: the lifetime of a confirmation token and of a dispatch verdict
(`confirmationLifetimeMs()`, `confirmation-tokens.ts`) is 900 seconds unless this variable, set through `extraEnv`, holds a
whole number from 1 to 86400. Spent tokens and verdicts are recorded in the `spent_nonces` table of the audit Postgres
when the spent-nonce store mode is `postgres` (`SPENT_NONCE_STORE`, which the chart sets whenever it configures Postgres),
so every replica sees them and a restart keeps them, and in process memory when it is `memory`; see
[Spent dispatch tokens and verdicts](#spent-dispatch-tokens-and-verdicts-github-issue-350) below. The chart runs one
replica by default and renders more only when Postgres is configured, because the shared store is what makes a second
replica safe for dispatches; see
[More than one server replica](#more-than-one-server-replica-github-issues-350-and-406) below.

Wired into the Deployment as env vars (the `DISPATCH_TOKEN_SECRET`/
`IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN` `env:` entries, each a
`secretKeyRef`) in `charts/templates/deployment.yaml`.

**Dispatch base URLs** (`charts/values.yaml`,
`intent.dispatch.icMsBaseUrl`/`intent.dispatch.idMsBaseUrl`, wired to the
`IC_MS_BASE_URL`/`ID_MS_BASE_URL` `env:` entries in `charts/templates/deployment.yaml`):
both default to empty, following the same "off unless set" convention as
`webUI.baseUrl` — the env var is only set when its value is non-empty. With
a URL unset, dispatch fails closed (GitHub issue #328): `dispatch.ready`
(`evaluateDispatchGate` in `src/tools/intent-resolution.ts`) still reads
neither URL, but `dispatchIntent` refuses the call with `status: "error"` and
`error.code: "BASE_URL_NOT_CONFIGURED"`, naming the variable to set, before
it builds any request, preview or confirmation token, and sends nothing
(`serviceBaseUrl` in `src/tools/dispatch-intent.ts`). There is no default
URL; until #328 such a dispatch was sent to `http://localhost:3000`. An ID-MS
operation uses `ID_MS_BASE_URL`, else `IC_MS_BASE_URL`. The
`/intentManagement/v5/*` proxy routes refuse too, with 503
`SERVICE_UNAVAILABLE` (`handleProxyToIms` in `src/interfaces/rest-api.ts`),
and an ID-MS route there does not fall back to `IC_MS_BASE_URL`.

The proxy forwards `GET` requests only (GitHub issue #805). A write (`PUT`,
`POST`, `DELETE`, or `PATCH` asked for with `X-HTTP-Method-Override`) answers
403 `PROXY_WRITES_DISABLED`, whether or not a URL is set, unless
`intent.dispatch.allowProxyWrites` is `true` (server setting
`IMS_PROXY_WRITES_ENABLED`). `deploy-dev-complete.sh` leaves it off;
`run-integration-tests.sh` turns it on in the test cluster. See "Writes Through
the IC-MS and ID-MS Proxy" in `docs/ai-engine/setup/deployment.md`.

**Dev/test-cluster stub services**, configured via
the `--set nlp-ms.intent.dispatch.icMsBaseUrl`/`idMsBaseUrl` Helm flags in
`scripts/deploy-dev-complete.sh`:
- `stub-ic-ms.stub-services.svc.cluster.local:3000` — stub Intent Controller
- `stub-id-ms.stub-services.svc.cluster.local:3001` — stub Intent Definition

These are in-cluster DNS names for stub implementations of the two M3
microservices, deployed to both dev (`npm run dev:deploy`) and test
(`run-integration-tests.sh`) clusters so the full NLP→resolve→dispatch flow
can be exercised end-to-end without depending on the real IC-MS/ID-MS
backends. Secret values in the dev script default to `my-secret-token`
(the `nlp-ms-secrets` `kubectl create secret` step in
`scripts/deploy-dev-complete.sh`, overridable via
`NLP_MS_IC_MS_BEARER_TOKEN`/`NLP_MS_ID_MS_BEARER_TOKEN`) — see the top-level
`CLAUDE.md` dev-cluster table for the concrete values used in this repo's local
dev cluster. The exception is the dispatch signing secret
(`NLP_MS_DISPATCH_TOKEN_SECRET`), which defaults to a generated
`openssl rand -hex 32` and, on a redeploy, to the one already in the cluster
(GitHub issue #426); `docs/dev/dev-environment.md` says how to read it.

The integration test runner can also deploy a scripted AI provider stub into
the test cluster's `stub-services` namespace and point the service's AI
provider settings at it (`AI_PROVIDER=custom` with
`AI_PROVIDER_BASE_URL=http://stub-ai-provider.stub-services.svc.cluster.local:3002/v1`)
when it is started with `AI_STUB=true`. It is opt-in and test-only: it is not
part of the chart and is not deployed to the dev cluster. See
[Deterministic AI provider stub](../../tests/integration/README.md#deterministic-ai-provider-stub)
in `tests/integration/README.md`.

## Spent dispatch tokens and verdicts (GitHub issue #350)

A confirmation token and a dispatch verdict are each used once (OpenSpec change `share-dispatch-spent-nonce-store`). The
server records every spend in a spent-nonce store, chosen on first use and kept for the life of the process
(`src/tools/confirmation-tokens.ts`, OpenSpec change `make-spent-nonce-store-mode-explicit`, GitHub issue #421). The mode
is `SPENT_NONCE_STORE`, which is exactly `postgres` or `memory` (surrounding whitespace is ignored; unset, empty or blank
means "derive it"):

| `SPENT_NONCE_STORE` | Store | Single use holds |
|---|---|---|
| `postgres`. The chart sets it when `postgres.enabled` is true or `postgres.external.host` is set | The `spent_nonces` table of the audit Postgres (`src/db/spent-nonce-store.ts`, `migrations/004_create_spent_nonces.sql`). If any of `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` is missing, empty or whitespace-only, every real write is refused (`SPENT_NONCE_STORE_UNAVAILABLE`); it never falls back to memory | Across replicas, restarts and rollouts |
| `memory` | This process's memory. The server logs one warning on first use, naming the variable | Per process only: a restart forgets every spend |
| unset, empty or blank (the chart sets nothing without a chart Postgres) | Derived: `postgres` when any `POSTGRES_*` variable above is set, not empty and not whitespace-only (so a partial configuration fails closed), `memory` when none is | As the derived mode |
| anything else (`Postgres`, `redis`, ...) | A configuration error: every real write is refused, logged once. It never falls back to memory | Nothing is spent |

A release that sets `POSTGRES_*` only through `extraEnv` (no chart Postgres) keeps the Postgres store, because the chart
sets no `SPENT_NONCE_STORE` there and the mode is derived. Set `SPENT_NONCE_STORE=memory` through `extraEnv` only when you
mean the per-process store beside a configured Postgres (the audit trail can use Postgres while the spent nonces stay per
process); that is your choice, it is only accepted at 0 or 1 replica, and it carries the rotation duty below.

- **One transaction per dispatch.** The token's key is recorded, then the verdict's key. A key that is already there
  refuses the dispatch (`TOKEN_ALREADY_USED`, `VERDICT_ALREADY_USED`) and records nothing.
- **Fails closed.** When the Postgres store cannot answer within 3 seconds (no connection, a missing table, a timeout, a
  partial `POSTGRES_*` configuration, with or without `POSTGRES_HOST`, or an unknown `SPENT_NONCE_STORE`), `dispatchIntent` returns `status: "error"` with `error.code:
  "SPENT_NONCE_STORE_UNAVAILABLE"` and the message "The server could not reach its store of used confirmation tokens.
  Nothing was sent, and no token was issued. Try again." This happens at the spend of a real write and at the check
  before a confirmation token is issued. Reads, dry runs and previews do not use the store. The log line
  `Dispatch refused: the spent-nonce store is unavailable` carries only the request id, the operation, a reason
  (`connect`, `connection_lost`, `statement_timeout`, `undefined_table`, `deadline`, `busy`, `config`, ...) and the SQLSTATE.
- **Its own connection pool, and a limit on the check.** The store has its own pool of 4 connections, shared by the spend
  of a real write and the check that runs before a bootstrap token is issued. That check never spends its verdict, so a
  caller can repeat it without end. The store therefore lets at most 2 checks hold or wait for a connection at once (a
  check that gave up at its deadline keeps its place until the pool has dropped its request, so abandoned requests cannot
  pile up in front of a spend), lets 8 more wait their turn within the 3-second deadline, and refuses any further check at once with the same
  `SPENT_NONCE_STORE_UNAVAILABLE` (no token issued, nothing sent). The log line carries `reason: "busy"`. A spend is not
  limited, so a confirmed write always finds a connection that checks do not hold (GitHub issue #422, OpenSpec change
  `bound-spent-nonce-check-concurrency`). The limits are constants (`SPENT_NONCE_CHECK_LIMITS` in
  `src/db/spent-nonce-store.ts`), not settings. What remains: while a flood of checks lasts, other callers' previews can be
  refused a token (they retry); the limit and the pool are per replica; the in-memory store has no pool and is unaffected.
  The server has no rate limit on `dispatchIntent`, so a flood still costs the server its ordinary request handling.
- **New formats.** Tokens are `v3.` and verdicts `v2.`, each with its own MAC domain. A token or verdict issued by an
  earlier version is refused (`INVALID_TOKEN`, or `DISPATCH_NOT_READY` for a verdict), so a confirmation in flight at the
  upgrade resolves again.

### The upgrade that adds the table

- **The migrate hook Job now renders whenever Postgres is configured**, whatever `auditRetention.enabled` says
  (`charts/templates/audit-retention-cronjob.yaml`). The retention CronJob still needs both. The CronJob never touches
  `spent_nonces`: the server prunes it.
- **A one-time window.** The hook runs `post-install,post-upgrade`, so on the upgrade that introduces migration 004 the new
  pods start before the table exists. They refuse real writes with `SPENT_NONCE_STORE_UNAVAILABLE` until the hook Job
  finishes, usually seconds after the rollout. To avoid the window, apply 004 before the upgrade: run this version's
  migration runner once (`node /usr/local/lib/node_modules/@prageethw/nlp-ms/dist/db/migrate-cli.js`, the migrate Job's
  command) with this version's image and the `POSTGRES_*` variables of the owner of the tables (the server's own role cannot
  create a table: see [Audit database roles](#audit-database-roles-github-issue-423)). 004 uses `IF NOT EXISTS`, so the hook then
  finds nothing to do.
- **Postgres set only through `extraEnv`.** The server then uses the Postgres store, but the chart renders neither Job,
  because it does not see a Postgres. Run the migration runner yourself before the server serves dispatches. Until
  `spent_nonces` exists, every real write is refused. The chart then makes no database roles either: the server has whatever
  rights your credential has.

### Keeping the table small

- **What is pruned.** A row is deleted once its token's or verdict's expiry is more than 86 460 seconds in the past
  (the longest lifetime, 86 400 s, plus 60 s of clock skew). The server measures that on the database's clock
  (`now()`), not its own, so a replica whose clock runs ahead cannot prune rows that the other replicas still need.
- **When.** After a spend, at most once a minute, and every 10 minutes from a timer, so an idle server prunes too. Runs
  never overlap. A run deletes batches of 1000 rows, each under the 3-second deadline, and stops after 20 batches or
  5 seconds.
- **The backlog warning.** A run that stops early logs `Spent-nonce prune stopped before it finished: expired rows may
  remain`, with `stoppedBy` (`batch_cap`, `time_cap` or `error`), `batches` and `deleted`. The next run continues. A
  warning that keeps coming back means writes arrive faster than pruning removes them.
- **Counting prunable rows.** Run against the audit database:

  ```sql
  SELECT count(*) AS prunable FROM spent_nonces WHERE expires_at < now() - interval '86460 seconds';
  ```

  ```text
   prunable
  ----------
          1
  (1 row)
  ```

- **Cleaning up by hand.** Call the function the server prunes with, and repeat until it returns 0. It keeps the retention
  bound itself (86 460 seconds on the database's clock), so no bound has to be typed; run it as the owner or the server's role:

  ```sql
  SELECT public.prune_spent_nonces(10000) AS removed;
  ```

  With one row past the bound, the first call removes it and the next finds nothing:

  ```text
   removed
  ---------
         1
  (1 row)

   removed
  ---------
         0
  (1 row)
  ```

  Never drop, truncate or recreate the table: see the next section.

### Rotating the signing secret: rollback, lost spends, a leaked secret

Four events need the rotation procedure below, done before any server pod serves dispatches again:

- **A rollback to a version without the shared store** (one that keeps spends in process memory). The restored pods start
  with empty memory. A token or verdict of the old format that was spent before the upgrade, or on an old pod during the
  upgrade's overlap, would be accepted again within its lifetime: the #350 defect, brought back by running the code that
  has it.
- **Losing recorded spends:** dropping, truncating or recreating `spent_nonces`, restoring the audit database from a
  backup, or pointing the server at a new, empty database. The lost tokens and verdicts could be spent again. Upgrading
  again does not help: the same version signs with the same domains.
- **Switching the spent-nonce store between Postgres and memory on a running release.** A release whose chart has
  Postgres sets `SPENT_NONCE_STORE=postgres`, so losing `POSTGRES_HOST` or any other `POSTGRES_*` setting (an `extraEnv`
  or templating error) no longer falls back to memory: the server refuses real writes until it is fixed (GitHub issue
  #421). What the server cannot prevent is a deliberate switch: Postgres turned off (`postgres.enabled: false` with no
  `postgres.external.host`, which also removes `SPENT_NONCE_STORE`), or `SPENT_NONCE_STORE=memory` set. The per-process
  store then forgets every spend recorded in `spent_nonces`, and those tokens and verdicts could be spent again within
  their lifetime, once per process and again after each restart. Turning Postgres on loses the spends the memory store
  held. Treat both directions as this event.
- **A leaked `DISPATCH_TOKEN_SECRET`.**

Rotation makes every token and verdict signed under the previous value fail to verify, whatever its format. Every
outstanding confirmation ends, and callers resolve again. With [named callers](../ai-engine/setup/authentication.md#mcp-sessions-belong-to-their-caller),
every MCP session ends too: clients send `initialize` again.

There is no "wait instead" alternative. Old pods may issue credentials until their rollout ends, and a credential's
lifetime is set by the verifier's current `DISPATCH_TOKEN_TTL_SECONDS`, up to 86 400 s, not by the value it was issued
under. The wait would have to start at the last issue and last the longest lifetime plus skew, which you cannot observe.

After a rollback, keep the table. The previous version never reads it, the migration runner does not undo 004, and it
costs nothing.

**Why the procedure has this shape.**
- `DISPATCH_TOKEN_SECRET` reaches the server as an environment variable from a `secretKeyRef`
  (`charts/templates/deployment.yaml`). A running process keeps the value it started with, so changing the Secret alone
  rotates nothing.
- The Secret is either chart-managed (`secrets.dispatchToken.token`) or created outside the chart. The two modes take
  different commands below. Do not mix them: with a Secret created outside the chart, passing
  `secrets.dispatchToken.token` fails the upgrade with `Secret "nlp-ms-secrets" in namespace "nlp-ms" exists and cannot be
  imported into the current release: invalid ownership metadata`.
- A bare `helm rollback` restores the previous release's values: its replica count, and for a chart-managed Secret its
  signing value. Use `helm upgrade` with explicit values instead.

**Before you start.** Nothing else may change the server's replica count or the Secret while you work: pause any GitOps
sync (Argo CD, Flux), autoscaler or script that does. Set these for your release; the Secret name and key are your
`secrets.name` and `secrets.dispatchToken.keyName` values:

```bash
RELEASE=nlp-ms                      # Helm release
NAMESPACE=nlp-ms
SERVER_DEPLOYMENT=nlp-ms            # the server Deployment: kubectl -n "$NAMESPACE" get deployments
SECRET_NAME=nlp-ms-secrets          # secrets.name
SECRET_KEY=dispatch-token-secret    # secrets.dispatchToken.keyName
SERVER_PODS="app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=$RELEASE"',!job-name'
NEW_SECRET="$(openssl rand -hex 32)"
EXPECTED="$(printf %s "$NEW_SECRET" | sha256sum | cut -d' ' -f1)"   # what steps 4 and 6 compare with
```

`SERVER_PODS` matches the server pods and leaves out the pods of the chart's Jobs and CronJobs, which carry the same
name and instance labels. Its `!` stays in single quotes: inside double quotes, an interactive Bash takes `!job` for
history expansion, fails with `event not found` and leaves `SERVER_PODS` empty. Through the umbrella chart, prefix the
chart values with `nlp-ms.` (`nlp-ms.replicaCount`), and nest a values file under `nlp-ms:` (step 2 shows it).

A chart with GitHub issue #404's change also labels its server pods `app.kubernetes.io/component: server`, so
`app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server` selects them as well (see
[Only the server pod is a server Service endpoint](#only-the-server-pod-is-a-server-service-endpoint-github-issue-404)).
Keep the `!job-name` form in this procedure: it matches the server pods of a release with or without that label. Pods
of an earlier release, a rollback target among them, carry no component label, so with the component form step 1's wait
would end while they still run, and step 6 would print a `NO POD` line.

**Keep the new value out of sight.** Run the whole procedure in this one Bash or Zsh shell, and do not `export` the two
variables. No command here puts the value on a command line, where any user or process on the host can read it with
`ps` or `/proc/<pid>/cmdline` while the command runs. `printf` is a shell builtin, `kubectl patch` reads the patch from
its standard input, and `helm` reads the value through a process substitution, which its command line shows as a path
such as `/dev/fd/63`. The checks in steps 4 and 6 print `OK` or `MISMATCH`, never the value or its hash, and step 7 clears the
variables. The value is hex, so it needs no JSON or YAML escaping. Keep shell tracing off (`set +x`), and never run
the steps under `bash -x` or in a CI step that traces commands: tracing prints each command with the value expanded.

The Deployment's desired replica count stays 0 from step 1 until step 5, so nothing starts a server pod early. A target
that cannot render 0 replicas takes another order, given at the end of step 2. Dispatches are unavailable from step 1
to step 6.

1. **Stop every server pod.** Scale the server Deployment to 0, and wait until no server pod is left, including any pod of
   an overlapping rollout:

   ```bash
   kubectl -n "$NAMESPACE" scale deployment/"$SERVER_DEPLOYMENT" --replicas=0
   until [ -z "$(kubectl -n "$NAMESPACE" get pods -l "$SERVER_PODS" -o name)" ]; do sleep 5; done
   ```

2. **Deploy the target at zero replicas, with the new secret value.** The target is the previous chart and image version
   for a rollback, the current one after a loss of spends or a leak. Use the values file you deploy with.
   - Secret created outside the chart: change the Secret first, then upgrade.

     ```bash
     printf '{"stringData":{"%s":"%s"}}' "$SECRET_KEY" "$NEW_SECRET" \
       | kubectl -n "$NAMESPACE" patch secret "$SECRET_NAME" --type merge --patch-file /dev/stdin
     helm upgrade "$RELEASE" <chart> --version <target> -n "$NAMESPACE" -f <your-values.yaml> --set replicaCount=0
     ```

     ```text
     secret/nlp-ms-secrets patched
     ```

   - Chart-managed Secret: pass the new value in the same command, as a second values file after yours, so it wins.
     Your values file must also hold the two plugin token values (`secrets.pluginServerToken.token` and
     `secrets.pluginWorkerToken.token`, GitHub issue #619): the chart renders the whole Secret from values, and the render
     fails without them when the target chart has the plugin's authentication. A `helm rollback` to a chart without it takes
     those two keys out of a chart-owned Secret only when the revision you roll back from wrote it as `data` (GitHub issue
     #641). Otherwise they stay:
     [Rollback](../ai-engine/setup/deployment.md#rollback-and-removing-the-keys-it-leaves) shows how to remove them.

     ```bash
     helm upgrade "$RELEASE" <chart> --version <target> -n "$NAMESPACE" -f <your-values.yaml> --set replicaCount=0 \
       -f <(printf 'secrets:\n  dispatchToken:\n    token: "%s"\n' "$NEW_SECRET")
     ```

     Through the umbrella chart, nest the value under `nlp-ms:`. Without the prefix it never reaches the chart, and step
     4 prints `MISMATCH`:

     ```bash
       -f <(printf 'nlp-ms:\n  secrets:\n    dispatchToken:\n      token: "%s"\n' "$NEW_SECRET")
     ```

     A later upgrade renders the Secret from the values it is given, so it needs the new value too, or it restores the
     old one. Keep the value in a secret-managed values file, such as one encrypted with SOPS and passed through the
     helm-secrets plugin. Never keep it in a plain values file committed to Git or a GitOps repository. Helm also stores
     the value in its release record, a Secret in the release's namespace, where `helm get values` shows it. For
     production, prefer a Secret created outside the chart, for example by Sealed Secrets or External Secrets: the value
     then never passes through Helm.

   **A target that cannot render zero replicas.** The commands above need the target's `replicaCount` value (GitHub
   issue #350's guard added it). A chart before it renders a fixed `replicas: 1` and ignores `--set replicaCount=0`, so
   its upgrade starts a server pod at once. Today the only such release is `v1.0.0`. For such a target, the Secret must
   hold the new value, checked, before the upgrade, in both Secret modes. After step 1, do this instead of steps 2 to 5:

   1. Take dispatch traffic away from the release before anything else, and keep it away until step 6 passes: its
      ingress or route, and in-cluster callers of its Service. Use the hold or the fallback below, or both. What you
      use must be in place, and checked, before item 2, so that it already works when item 4's upgrade starts the pod.

      **The target's labels.** The hold, the check after it and item 6 find the target's server pods by their
      `app.kubernetes.io/name` label. `v1.0.0`'s is `dot-ai`, but a release installed with `nameOverride` has another.
      Read it from the target's pod template, rendered with your values, and set `TARGET_NAME` to it. The `grep` keeps
      the rest of the Deployment off the terminal. Through `v1.0.0`'s umbrella chart, show
      `charts/dot-ai/templates/deployment.yaml` instead. `fullnameOverride` changes only resource names, such as item
      6's Deployment, not this label.

      ```bash
      helm template "$RELEASE" <chart> --version <target> -n "$NAMESPACE" -f <your-values.yaml> \
        --show-only templates/deployment.yaml | grep -oE 'app\.kubernetes\.io/(name|instance): .*' | sort -u
      TARGET_NAME=dot-ai                  # the app.kubernetes.io/name value it prints
      ```

      ```text
      app.kubernetes.io/instance: nlp-ms
      app.kubernetes.io/name: dot-ai
      ```

      **The hold.** Where the cluster's CNI enforces NetworkPolicy, one policy that selects the target's server pods and
      allows them no ingress holds back the ingress controller and in-cluster callers alike. It selects by label, so it
      covers the pod the upgrade creates from its start:

      ```bash
      kubectl -n "$NAMESPACE" apply -f - <<EOF
      apiVersion: networking.k8s.io/v1
      kind: NetworkPolicy
      metadata:
        name: $RELEASE-rotation-hold
      spec:
        podSelector:
          matchLabels:
            app.kubernetes.io/name: ${TARGET_NAME:?}
            app.kubernetes.io/instance: $RELEASE
          matchExpressions:
            - key: job-name
              operator: DoesNotExist
        policyTypes:
          - Ingress
      EOF
      ```

      NetworkPolicies add up: another policy that selects the same pods and allows them ingress still lets that traffic
      in, and the hold cannot take it back. A policy for the whole namespace, with an empty `podSelector: {}`, is one
      example. Before item 2, list the namespace's other policies that allow ingress and may select the target's pods:

      ```bash
      kubectl -n "$NAMESPACE" get networkpolicy -o json | jq -r --arg release "$RELEASE" --arg name "$TARGET_NAME" '
        {"app.kubernetes.io/name": $name, "app.kubernetes.io/instance": $release} as $target
        | .items[]
        | select(.metadata.name != "\($release)-rotation-hold")
        | select(any((.spec.policyTypes // ["Ingress"])[]; . == "Ingress"))
        | select((.spec.ingress // []) | length > 0)
        | (.spec.podSelector.matchLabels // {}) as $labels
        | (.spec.podSelector.matchExpressions // []) as $exprs
        | select(all($labels | to_entries[]; $target[.key] == null or $target[.key] == .value))
        | .metadata.name + ": " + (
            if $labels == {} and $exprs == [] then "selects every pod"
            elif $exprs == [] and all($labels | keys[]; $target[.] != null) then "selects the target"
            else "check by hand" end)'
      ```

      ```text
      allow-all-ingress: selects every pod
      allow-dot-ai-from-ingress-nginx: selects the target
      allow-istio-mesh: check by hand
      allow-by-expression: check by hand
      ```

      The filter leaves out the hold, policies that allow no ingress, and policies whose `matchLabels` give
      `app.kubernetes.io/name` or `app.kubernetes.io/instance` another value. It prints every other policy that allows
      ingress. The chart's own policy for the plugin (`<release>-agentic-tools`, GitHub issue #619) is one it leaves out:
      it selects `app.kubernetes.io/name: agentic-tools`, which is not the target's name, and the filter run against
      that policy rendered with `helm template` printed nothing. `check by hand` marks a selector it cannot judge: a `matchExpressions`, or a label the target's pod
      template does not set, which a mutating webhook such as a service mesh's may still add to the pod. Treat such a
      policy as one that selects the target, unless reading it shows its selector cannot match the target's pod. If
      the filter prints anything, the hold does not isolate the pod: use the fallback, alone or in addition.

      The filter reads only Kubernetes NetworkPolicies. A CNI's own policy kinds, such as Cilium's
      `CiliumNetworkPolicy` or Calico's `GlobalNetworkPolicy`, and `AdminNetworkPolicy` can also let traffic in past the
      hold. Where the cluster has any, check them by hand, or use the fallback.

      A CNI that does not enforce NetworkPolicy accepts the policy and ignores it. Traffic from the pod's own node always
      passes a policy, so an ingress controller that runs with `hostNetwork` is not held back either. In those cases,
      use the fallback.

      **The fallback.** Delete the ingress or route, or its rule for the release, and stop or scale to 0 the in-cluster
      callers of the release's Service. Check both before item 2: `kubectl -n "$NAMESPACE" get ingress`, and `get
      httproute` where the cluster serves the Gateway API, list nothing that sends traffic to the release, and no
      caller you know of runs a pod. Where the chart renders the ingress or route, item 4 adds flags so that its upgrade
      does not render it again. The fallback stops only the callers you know of; an effective hold stops the others too.
   2. Change the Secret with the `kubectl patch` command above, for a chart-managed Secret too.
   3. Run step 4's check. Go on only when it prints `OK`.
   4. Upgrade, without `--set replicaCount=0`. Pass the Secret's name and key, so that the target reads the Secret you
      checked: `v1.0.0`'s chart defaults `secrets.name` to `dot-ai-secrets`.
      - Secret created outside the chart:

        ```bash
        helm upgrade "$RELEASE" <chart> --version <target> -n "$NAMESPACE" -f <your-values.yaml> \
          --set secrets.name="$SECRET_NAME" --set secrets.dispatchToken.keyName="$SECRET_KEY"
        ```

      - Chart-managed Secret: also pass the value you patched in, so that Helm keeps it.

        ```bash
        helm upgrade "$RELEASE" <chart> --version <target> -n "$NAMESPACE" -f <your-values.yaml> \
          --set secrets.name="$SECRET_NAME" --set secrets.dispatchToken.keyName="$SECRET_KEY" \
          -f <(printf 'secrets:\n  dispatchToken:\n    token: "%s"\n' "$NEW_SECRET")
        ```

      With the fallback, where your values file sets `ingress.enabled`, `gateway.name` or `gateway.create`, the upgrade
      would render the ingress or route again. Add these flags to it:

      ```bash
        --set ingress.enabled=false --set gateway.name= --set gateway.create=false
      ```

      The pod the upgrade creates reads the new value. Through `v1.0.0`'s umbrella chart, `dot-ai-stack`, the value
      prefix is `dot-ai.`, and the values file nests under `dot-ai:` instead of `nlp-ms:`.

      With a chart-managed Secret, the upgrade also renders the Secret again, and Helm applies it before the
      Deployment. A value that never reaches the chart, such as one without the umbrella's `dot-ai:` prefix, lets this
      upgrade write the old value back. So run step 4's check again as soon as the upgrade returns, before item 5. It
      must print `OK`. If it prints `MISMATCH`, scale the target's Deployment (item 6 gives its name) to 0, wait as in
      step 1, and repeat from item 2.
   5. The block from item 1 stays until step 6 passes. Once the pod runs, confirm it before step 6. This confirms the
      check in item 1 and does not replace it: the pod is already running. With the hold, a request to the Service from
      another pod, and one through the ingress, must time out rather than answer. With the fallback, `get ingress` and
      `get httproute` still list nothing for the release, and the callers still run no pod. If anything reaches the
      pod, scale the target's Deployment (item 6 gives its name) to 0, wait as in step 1, put the fallback in place
      and check it, and repeat from item 4. The block is a second line of defence: the guarantee is the order, a Secret
      holding the new value before the pod exists.
   6. Run step 6 with the target's names. `v1.0.0`'s chart is named `dot-ai`, so its Deployment and pod labels differ.
      A selector that matches no pod makes step 6 print a `NO POD` line, and that is not a pass. `v1.0.0`'s image is
      built on `node:24-slim` too, so step 6's in-pod `sha256sum` works there.

      ```bash
      SERVER_DEPLOYMENT="$RELEASE-dot-ai"   # check: kubectl -n "$NAMESPACE" get deployments
      SERVER_PODS="app.kubernetes.io/name=$TARGET_NAME,app.kubernetes.io/instance=$RELEASE"',!job-name'
      ```

      If a pod does not match, scale `$SERVER_DEPLOYMENT` to 0, wait as in step 1, and repeat from item 2, with the
      block still in place. When every pod matches, remove the block, or restore the ingress or route and the callers.
      To restore a chart-rendered ingress or route, run item 4's upgrade again without the flags that removed it. To
      remove the hold:

      ```bash
      kubectl -n "$NAMESPACE" delete networkpolicy "$RELEASE-rotation-hold"
      ```

   No post-renderer forces `replicas: 0` here: Helm 4 replaced executable post-renderers with plugins, and this order
   works with any Helm version.

   **What a rollback to `v1.0.0` gives up.** `v1.0.0` predates GitHub issue #237. Its confirmation token is a bare HMAC
   of the request body, with no nonce, no expiry and no spent store, and it has no dispatch verdicts. It cannot verify a
   token or verdict that a later version issued, whatever signing value it starts with, so it cannot accept a credential
   that a spent store recorded. But a rollback to it gives up single use altogether: any token it issues can be posted
   again, with no time limit, until the secret is rotated. The traffic block only keeps the pod unused until it is
   verified. Once traffic resumes, every token `v1.0.0` issues can be reused, because single use does not exist in that
   version. That is a limitation of `v1.0.0`, and no procedure here can remove it.
3. **Make any data change**, after a loss of spends: restore or recreate the table. On a new, empty database the
   migration runner creates it. The runner skips a version that `_migrations` already records, so on a database that
   still records version 4, apply `migrations/004_create_spent_nonces.sql` by hand (it uses `IF NOT EXISTS`), then run a
   `helm upgrade`: the migrate Job grants the restricted roles their rights on the new table (GitHub issue #423).
4. **Check the Secret.** Its value must hash to `EXPECTED`. The check prints `OK` or `MISMATCH`:

   ```bash
   actual="$(kubectl -n "$NAMESPACE" get secret "$SECRET_NAME" -o jsonpath="{.data.$SECRET_KEY}" | base64 -d | sha256sum | cut -d' ' -f1)"
   if [ "$actual" = "$EXPECTED" ]; then echo "secret/$SECRET_NAME OK"; else echo "secret/$SECRET_NAME MISMATCH"; fi
   ```

   ```text
   secret/nlp-ms-secrets OK
   ```

5. **Start the pods.** Run the same `helm upgrade` with your usual replica count (drop `--set replicaCount=0`). The pods
   are created after step 4, so they read the new value.
6. **Verify each pod before resuming traffic.** Each server pod hashes its own `DISPATCH_TOKEN_SECRET`, so the value
   never leaves the pod, and the loop compares the hash with `EXPECTED`. The process reads its environment at start, so
   this shows what each instance verifies with. The server image, built on `node:24-slim`, ships `sha256sum`:

   ```bash
   found=no
   for pod in $(kubectl -n "$NAMESPACE" get pods -l "$SERVER_PODS" -o name); do
     found=yes
     actual="$(kubectl -n "$NAMESPACE" exec "$pod" -- sh -c 'printf %s "$DISPATCH_TOKEN_SECRET" | sha256sum' | cut -d' ' -f1)"
     if [ "$actual" = "$EXPECTED" ]; then echo "$pod OK"; else echo "$pod MISMATCH"; fi
   done
   [ "$found" = yes ] || echo "NO POD matches $SERVER_PODS: not a pass"
   ```

   ```text
   pod/nlp-ms-556f5b7b94-xlgwm OK
   ```

   A pod that started before the Secret changed prints `pod/nlp-ms-556f5b7b94-xlgwm MISMATCH`. A selector that matches
   no pod prints `NO POD matches app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=nlp-ms,!job-name: not a pass`.
   Hash the same bytes everywhere: `printf %s` adds no newline, while `printenv` and `echo` add one and give a different
   hash. Dispatch traffic resumes only when every pod prints `OK` and no `NO POD` line appears. If a pod prints
   `MISMATCH`, scale back to 0 and repeat from step 2.
7. **Clear the shell.** Once every pod prints `OK`:

   ```bash
   unset NEW_SECRET EXPECTED actual found
   ```

The short outage is the price of a guarantee that no pod verifies with the previous value.

## Audit database roles (GitHub issue #423)

The server, the retention CronJob and the migrate hook Job each use a database role of their own, so no long-running pod holds a
credential that can delete or truncate `spent_nonces` and make a used dispatch token spendable again.

| Role (default name) | Used by | `spent_nonces` | `resolutions`, `dispatches` | `public.prune_spent_nonces` |
|---|---|---|---|---|
| owner (`postgres.owner`, or `postgres.external.user`) | the migrate hook Job, and you in an emergency | everything: it owns the tables | everything | owns it |
| server (`nlp_ms_server`) | the server pods | `INSERT`, `SELECT` | `INSERT`, `SELECT` | `EXECUTE` |
| retention (`nlp_ms_retention`, only with `auditRetention.enabled`) | the retention CronJob | nothing | `DELETE`, `SELECT (created_at)` | nothing |

The migrate Job grants these on every install and upgrade, after the migrations, and checks them before it commits. It fails, and
applies nothing of that run, when a role is missing, cannot log in, is a superuser or has `CREATEROLE`, `CREATEDB`, `REPLICATION`
or `BYPASSRLS`, is a member of any role, owns anything, or would hold more or less than the table says, and when the owner has a
default privilege that gives new tables to `PUBLIC` or to either role. It resets only this release's four tables (`spent_nonces`,
`resolutions`, `dispatches`, `_migrations`): a privilege someone added by hand on one of them is removed and logged, and other
tables of the database are not touched. The two restricted roles are for this release alone.

What the database holds afterwards, as `\dp` shows it (`a` insert, `r` select, `d` delete):

```text
 Schema |     Name     | Type  |      Access privileges       |       Column privileges        | Policies
--------+--------------+-------+------------------------------+--------------------------------+----------
 public | _migrations  | table | nlp_audit=arwdDxtm/nlp_audit |                                |
 public | dispatches   | table | nlp_audit=arwdDxtm/nlp_audit+| created_at:                   +|
        |              |       | nlp_ms_server=ar/nlp_audit  +|   nlp_ms_retention=r/nlp_audit |
        |              |       | nlp_ms_retention=d/nlp_audit |                                |
 public | resolutions  | table | nlp_audit=arwdDxtm/nlp_audit+| created_at:                   +|
        |              |       | nlp_ms_server=ar/nlp_audit  +|   nlp_ms_retention=r/nlp_audit |
        |              |       | nlp_ms_retention=d/nlp_audit |                                |
 public | spent_nonces | table | nlp_audit=arwdDxtm/nlp_audit+|                                |
        |              |       | nlp_ms_server=ar/nlp_audit   |                                |
```

As the server's role, a delete is refused:

```text
ERROR:  permission denied for table spent_nonces
```

The owner can still delete anything. Anyone who can `get` the `<fullname>-audit-postgres-app` Secret holds it, so restrict that as
you would any database administrator credential.

### The three modes

| `postgres.credentials.mode` | Server and retention CronJob | Migrate Job |
|---|---|---|
| `separate` (default) | their own roles | owner; grants and checks the roles |
| `provision` | the owner credential | owner; grants and checks the roles. Nothing is enforced yet |
| `single` | the owner credential | owner; no roles. This credential can delete spent nonces: `NOTES.txt`, the migrate Job and the server say so |

With the bundled Postgres you set nothing: the chart renders two CloudNativePG `DatabaseRole`s (operator 1.31 or newer) and the
operator generates each password into the Secret `<fullname>-audit-postgres-server-password` or `-retention-password`.

### Upgrading a running release

One `helm upgrade` in the default mode has a one-time window. The new server pods connect as the server role, which holds nothing
until the migrate hook Job has run, so until then real writes are refused (`SPENT_NONCE_STORE_UNAVAILABLE`, nothing can be spent
twice) and their audit rows are not written. To avoid it, upgrade twice, and wait for the first upgrade to succeed:

```bash
helm upgrade nlp-ms ./charts --namespace nlp-ms --reuse-values --set postgres.credentials.mode=provision --wait
helm upgrade nlp-ms ./charts --namespace nlp-ms --reuse-values --set postgres.credentials.mode=separate --wait
```

The first upgrade makes the roles and grants and checks them while every workload is still on the owner credential. The second
assumes they are as the first left them. A fresh install has the same order inside it: wait for the migrate Job before the first
real write. The window is short when all goes well (about 2 seconds with `--wait` on a one-node test cluster: the Job's pod started
a second after the new server pod was ready and had granted the roles within another second) and has no end when the Job fails.

**When the migrate Job fails,** its log names each violated condition, and the new pods stay deployed on roles without rights (after
a first run) or with those of the last successful run. Either upgrade again with `--set postgres.credentials.mode=single`, which
puts every workload back on the owner credential in one rollout, or fix the cause and run the same upgrade again. With `--atomic`
Helm rolls the release back itself.

One retry is refused: `separate` straight after a failed `provision` (or `single`) upgrade of a release that was on `separate`
(`env[...].valueFrom: may not be specified when value is not empty`, Helm 3's client-side patch). Upgrade with `single` first, then
with `separate`.

```text
Error: UPGRADE FAILED: post-upgrade hooks failed: 1 error occurred:
	* job nlp-ms-audit-retention-migrate failed: BackoffLimitExceeded
```

and in the log of the Job's pod (`kubectl -n nlp-ms logs job/nlp-ms-audit-retention-migrate`), here for a server role that
someone made a member of another role:

```text
AuditRolesCheckError: The audit database roles failed their checks, so nothing of this run was applied: role nlp_ms_server is a member of pg_read_all_data
```

### An external database

Without the roles and their Secrets the chart refuses to render, unless `postgres.credentials.mode=single`. A database
administrator makes the two roles, with no grants (the migrate Job grants them):

```sql
CREATE ROLE nlp_ms_server LOGIN PASSWORD '<password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE nlp_ms_retention LOGIN PASSWORD '<another>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
```

Put each password in a Secret of the release namespace under the key `password`, and name the roles and Secrets:

```yaml
postgres:
  enabled: false
  external:
    host: db.example.com
    user: nlp_audit                    # the owner of the tables; only the migrate Job uses it
    existingSecretName: audit-owner-db
  credentials:
    server: {user: nlp_ms_server, existingSecretName: audit-server-db}
    retention: {user: nlp_ms_retention, existingSecretName: audit-retention-db}  # not needed with auditRetention.enabled=false
```

`external.user` must own the database, or the database administrator grants `CONNECT` on it to both roles. PostgreSQL 15 or newer
is assumed, as CloudNativePG's default image is.

### Rotating a role's password

The chart sets no password lifetime, so a password never changes under a running pod, which keeps the one it started with.

With the bundled Postgres, delete the role's Secret: the operator makes a new password at once and applies it, and the old one
stops working. The running server pods still hold the old one, so restart them in the same step:

```bash
kubectl -n nlp-ms delete secret nlp-ms-audit-postgres-server-password
kubectl -n nlp-ms rollout restart deployment/nlp-ms
```

For the retention role, delete `<fullname>-audit-postgres-retention-password`; the CronJob reads the new Secret on its next run.

For an external database: `ALTER ROLE ... PASSWORD`, update the role's Secret, then restart the server
(`kubectl rollout restart deployment/<fullname>`); the CronJob reads the Secret on its next run.

### Rolling back

- **To one credential:** `helm upgrade` with `postgres.credentials.mode=single` or `provision`. One rollout; no data or grant
  changes. `single` removes the `DatabaseRole`s and their generated Secrets and leaves the roles in the database, so a later return
  to `separate` generates new passwords.
- **To the previous chart and image:** they use the owner credential and ignore the roles and the function. After a failed
  upgrade, go back with `helm rollback`: `helm upgrade` with the previous chart is refused (`env[...].valueFrom: may not be
  specified when value is not empty`), because Helm keeps the failed release's `POSTGRES_USER` beside the old one.
- **An older image on `separate`** cannot prune (its `DELETE` is refused) and logs the backlog warning; spends work. Use the first
  option.
- **Removing the roles** (optional, after the rollback). First delete `<fullname>-audit-postgres-server` and `-retention` if
  `kubectl -n nlp-ms get databaserole` still lists them: `mode=single` leaves in place the `DatabaseRole`s that a failed upgrade
  created, and CloudNativePG did not make a role dropped by hand again while its `DatabaseRole` stayed, so a later return to
  `separate` waited for it until the Job failed. Then, as a database superuser, `DROP OWNED BY nlp_ms_server, nlp_ms_retention;`
  and `DROP ROLE nlp_ms_server, nlp_ms_retention;`.

## More than one server replica (GitHub issues #350 and #406)

The chart renders `replicaCount` server pods, one by default. A value above 1 renders only when Postgres is configured,
and the chart then turns on a fallback that lets any replica serve an MCP follow-up request. GitHub issue #350 had made
the chart refuse more than one replica; GitHub issue #406 (OpenSpec change `lift-single-replica-guard`) lifts that
refusal. Three things were per process, and each has its answer:

| What was per process | Why a second replica broke it | What serves it now |
|---|---|---|
| The spent-nonce store of dispatch tokens and verdicts | With no Postgres, one resolve result could send one write per replica within the token lifetime (900 s by default) | The render refuses more than one replica unless Postgres is configured. With it, the store is the shared `spent_nonces` table: see [Spent dispatch tokens and verdicts](#spent-dispatch-tokens-and-verdicts-github-issue-350) |
| MCP Streamable-HTTP sessions (`src/interfaces/mcp.ts`) | A session lives in the memory of the pod that served `initialize`, and the chart sets no session affinity. A follow-up request that reached another pod was refused with 404 `SESSION_NOT_FOUND` | `MCP_STATELESS_FALLBACK=true`, which the chart sets above one replica (see [With the fallback on](#with-the-fallback-on)) |
| Request ids | The `mcp_`, `rest_` and `req_` ids ended in a counter that each process starts at 1, so two pods minted the same id in the same millisecond, and the second audit row for that id was dropped by the unique index on `resolutions.request_id` | An id is `<prefix>_<milliseconds>_<uuid>` at any replica count (see [Request ids](#request-ids)) |

### The rules

- **The value:** `replicaCount` in `charts/values.yaml` (default `1`) sets the `replicas` of the server Deployment
  (`charts/templates/deployment.yaml`). Through the umbrella chart it is `nlp-ms.replicaCount`, because the umbrella's dependency is named `nlp-ms` (`charts/nlp-ms-stack/Chart.yaml`); that is reasoned from the chart, and the umbrella was not rendered for this change.
- **A whole number from 0 to 2147483647**, the largest replica count a Deployment holds. `0` is accepted: no pod. A
  fraction, a negative number, a word, null or a number above the limit fails the render, with a message that names the
  value. A numeric string such as `--set-string replicaCount=2` is judged by its value, like the number.
- **Above 1 needs Postgres.** The render succeeds only when `postgres.enabled` is true (the default) or
  `postgres.external.host` is set: the condition that makes the chart emit `POSTGRES_HOST` and
  `SPENT_NONCE_STORE=postgres`, which select the shared spent-nonce store. A `POSTGRES_HOST` in `extraEnv` does not
  count. Without Postgres the render fails and says the store is per process.
- **Above 1 the chart sets `MCP_STATELESS_FALLBACK=true`** on the server container. At 0 or 1 replica it sets nothing, so
  the render for the default values has no such variable.
- **Above 1, `extraEnv` may not undo these checks.** The chart appends `extraEnv` after every variable it generates, so a
  duplicate name wins at runtime. The render fails, naming the entry, when `extraEnv` defines `MCP_STATELESS_FALLBACK`
  or `SPENT_NONCE_STORE` (the chart owns them: `memory` there would give every replica its own store) or `POSTGRES_HOST`
  in any form: an empty value, a literal, a `valueFrom` or a value with an expansion. The chart cannot read what a
  `valueFrom` or an expansion resolves to, and an empty result makes every pod refuse dispatch writes. Set the host
  through `postgres.external.host`.
- **Above 1, `postgres.external.host` must be a literal.** A host that contains `$(` fails the render: Kubernetes expands
  `$(VAR)` in an environment value from a variable defined earlier in the container, and a reference to an empty one
  (for example an empty `KNOWLEDGE_URI_PATTERN`) gives an empty `POSTGRES_HOST`.
- **At 0 or 1 replica none of that applies** beyond the shape of `replicaCount`: no Postgres is needed, `extraEnv` may
  hold either variable, and the chart adds no `MCP_STATELESS_FALLBACK` of its own. But the chart appends `extraEnv` at
  every replica count, so a value an operator puts there still reaches the server, and `MCP_STATELESS_FALLBACK` set to
  `true` in `extraEnv` turns the fallback on at one replica (the server reads the variable once, at start, and only the
  exact value `true` turns it on: `src/interfaces/mcp.ts`). That is harmless: the pod then also serves a follow-up for a
  session it does not hold, instead of refusing it, as every pod does above one replica.
- **No autoscaler, no scheduling values:** the chart has no HorizontalPodAutoscaler, PodDisruptionBudget, anti-affinity,
  rollout strategy or session affinity, and `values.yaml` gives the server pod `resources` and `extraEnv` only, so
  replicas may share a node. `replicaCount` is the chart's only path to more server pods. Add spreading, a budget or
  autoscaling outside the chart (an overlay or a post-renderer). With no `strategy`, a rollout runs at Kubernetes'
  default surge, which is what sets how much room an upgrade needs (see
  [Capacity for a 1-to-N upgrade](#capacity-for-a-1-to-n-upgrade)).
- **Other Deployments:** `replicaCount` covers only the server Deployment. The `agentic-tools` plugin, Redis and
  local-embeddings Deployments keep their own fixed `replicas: 1`.

### What `helm template` prints

Each command renders only the server Deployment, with release name `t`, from the repository root. The `awk` filter keeps
the replica count and the three variables the rules are about; for a refusal, only the `Error:` line is shown (helm adds a
line about `--debug`).

```bash
SHOW='/^  replicas:/ {print} /name: (MCP_STATELESS_FALLBACK|SPENT_NONCE_STORE|POSTGRES_HOST)$/ {print; getline; print}'
```

**Default values:** one replica, and no `MCP_STATELESS_FALLBACK`.

```bash
helm template t charts -s templates/deployment.yaml | awk "$SHOW"
```

```text
  replicas: 1
        - name: SPENT_NONCE_STORE
          value: "postgres"
        - name: POSTGRES_HOST
          value: "t-nlp-ms-audit-postgres-rw.default.svc.cluster.local"
```

**`replicaCount=2` with Postgres** (the default `postgres.enabled=true`): the fallback is set.

```bash
helm template t charts -s templates/deployment.yaml --set replicaCount=2 | awk "$SHOW"
```

```text
  replicas: 2
        - name: MCP_STATELESS_FALLBACK
          value: "true"
        - name: SPENT_NONCE_STORE
          value: "postgres"
        - name: POSTGRES_HOST
          value: "t-nlp-ms-audit-postgres-rw.default.svc.cluster.local"
```

**`replicaCount=3` with an external Postgres** (`postgres.enabled=false` and `postgres.external.host`):

```bash
helm template t charts -s templates/deployment.yaml --set replicaCount=3 \
  --set postgres.enabled=false --set postgres.external.host=pg.example.com | awk "$SHOW"
```

```text
  replicas: 3
        - name: MCP_STATELESS_FALLBACK
          value: "true"
        - name: SPENT_NONCE_STORE
          value: "postgres"
        - name: POSTGRES_HOST
          value: "pg.example.com"
```

**`replicaCount=2` with no Postgres:** refused, and the message says why.

```bash
helm template t charts -s templates/deployment.yaml --set replicaCount=2 --set postgres.enabled=false
```

```text
Error: execution error at (nlp-ms/templates/deployment.yaml:62:4): replicaCount is 2, but no Postgres is configured (postgres.enabled is false and postgres.external.host is empty): the spent-nonce store of dispatch tokens and verdicts is then per process, so one resolve result could send one write per replica (GitHub issues #350 and #406). Configure Postgres through postgres.enabled or postgres.external.host (a POSTGRES_HOST in extraEnv does not count), or set replicaCount to 1 (or 0).
```

**`replicaCount=2` with `POSTGRES_HOST` in `extraEnv`:** refused, even with Postgres configured through the chart.

```bash
helm template t charts -s templates/deployment.yaml --set replicaCount=2 \
  --set 'extraEnv[0].name=POSTGRES_HOST' --set 'extraEnv[0].value=pooler.example.com'
```

```text
Error: execution error at (nlp-ms/templates/deployment.yaml:74:4): replicaCount is 2, but extraEnv entry 0 defines POSTGRES_HOST. extraEnv is appended last, so it wins, and an empty value, or a valueFrom or an expansion that resolves to one, makes every pod refuse every dispatch write, because SPENT_NONCE_STORE is postgres (GitHub issues #350, #406 and #421); the chart cannot tell. Set the host through postgres.external.host, or set replicaCount to 1 (or 0).
```

**`replicaCount=2` with a host that expands:** refused.

```bash
helm template t charts -s templates/deployment.yaml --set replicaCount=2 \
  --set postgres.enabled=false --set 'postgres.external.host=$(KNOWLEDGE_URI_PATTERN)'
```

```text
Error: execution error at (nlp-ms/templates/deployment.yaml:80:4): replicaCount is 2, but postgres.external.host is "$(KNOWLEDGE_URI_PATTERN)": above one replica the host must be a literal. Kubernetes expands $(VAR) in an environment value from a variable defined earlier in the container, and a reference to an empty one (for example an empty KNOWLEDGE_URI_PATTERN) gives an empty POSTGRES_HOST, which makes every pod refuse every dispatch write, because SPENT_NONCE_STORE is postgres (GitHub issues #350, #406 and #421). Set a literal host, or set replicaCount to 1 (or 0).
```

More refusals use the same pattern. `extraEnv` holding `MCP_STATELESS_FALLBACK` fails with `replicaCount is 2, but extraEnv
entry 0 defines MCP_STATELESS_FALLBACK. The chart owns that variable ...`; `extraEnv` holding `SPENT_NONCE_STORE`, with any
value, fails with `replicaCount is 2, but extraEnv entry 0 defines SPENT_NONCE_STORE. The chart owns that variable (postgres,
above one replica) and extraEnv is appended last ...` (GitHub issue #421); and a `replicaCount` that is not a whole
number from 0 to 2147483647 fails with `replicaCount is 0.5, but it must be a whole number of at least 0 ...`. The
[troubleshooting guide](../troubleshooting.md#the-chart-refuses-to-render-more-than-one-server-replica) lists every
message and its fix.

### With the fallback on

`MCP_STATELESS_FALLBACK` is read once, when the server starts, and only the exact value `true` turns it on: unset,
empty, `1`, `yes` and `false` leave it off. With it off (the default, and the setting at one replica), a request for a
session the pod does not hold is refused exactly as before.

What a pod does with a request whose `Mcp-Session-Id` it does not hold (checked against `src/interfaces/mcp.ts`):

| Request | Fallback off (default) | Fallback on (above one replica) |
|---|---|---|
| `initialize` | The pod creates a session and returns its `Mcp-Session-Id` | The same |
| A request for a session this pod holds | Served through the session | The same |
| `POST` for a session this pod does not hold | 404 `SESSION_NOT_FOUND` | Served by a server and transport built for that request and closed when its response ends. The response carries no `Mcp-Session-Id`, so the client keeps the id the pod that created the session issued |
| `GET` for a session this pod does not hold | 405 | 405 |
| `DELETE` for a session this pod does not hold | 404 `SESSION_NOT_FOUND` | 405 (the session is not ended early: the pod that holds it reaps it after an idle hour) |
| `POST` with no `Mcp-Session-Id` that is not `initialize` | 404 `SESSION_NOT_FOUND` | 404 `SESSION_NOT_FOUND` |

The fallback serves `notifications/initialized`, `ping`, `tools/list`, `tools/call`, a batch of them, and a `POST` of only
notifications or responses (202). Authentication runs first, on every request, unless it is switched off (`NLP_MS_AUTH_DISABLED=true` with no
`NLP_MS_AUTH_TOKEN`; with neither, every request is refused), so a session id is never a credential.

With [named callers](../ai-engine/setup/authentication.md#mcp-sessions-belong-to-their-caller) a session id is signed for the
caller it was issued to. A pod that holds the session answers any other caller 404 (405 for a `GET`), and with the fallback on a
pod that does not hold it serves a `POST` only for the caller the signature names, and answers 404 otherwise. `GET` and `DELETE`
for a session held elsewhere stay 405. The pods check the signature with a key derived from `DISPATCH_TOKEN_SECRET`, without
which a pod with the fallback on does not start.

### Request ids

Every `mcp_`, `rest_`, `req_` and `disp_` request id is `<prefix>_<milliseconds>_<uuid>`, for example
`mcp_1767225600000_6c1d9a52-7e3b-4f08-8a1c-0123456789ab` (`src/core/request-id.ts`). The last segment is a random version 4
UUID, not a counter. An id depends on no process-local state, so processes do not mint the same id except by a random
collision, which is extremely unlikely, and none needs to know about another. The longest ids, `rest_` and `disp_` with 13
digits, are 55 characters, inside the 63 of a Kubernetes label value, which a knowledge-ingestion Job carries its id as.

- **What is unchanged:** the prefix and the millisecond, the id's place in the audit row, the response and the logs, and
  the way a client quotes it back (the whole string, for example to `GET /api/v1/nlp/audit/resolutions/:requestId`). A
  client that parsed the last segment as a number must stop doing so.
- **The dispatch audit id (GitHub issue #433):** `dispatches.request_id`, the id of a `dispatchIntent` call that its audit row,
  its log lines and the message of its `INTERNAL_ERROR` answer carry, is `disp_<milliseconds>_<uuid>`, 55 characters, minted by
  the same helper (`src/tools/dispatch-intent.ts`). It was a short base-36 string from `Math.random()` with no time part, so
  two dispatches could draw the same one, on one pod as well as across replicas. The column has a unique index and the audit
  write fails open, so the second dispatch lost its audit row and only a warning said so. The prefix is `disp` because
  `dispatch_` would make an id of 59 characters. Nothing queries the column by value (the audit endpoints filter on
  `resolution_request_id`, the id of the resolve call, which is unchanged), and the column is `TEXT`, so no migration is
  needed. Rows written before the change keep their short ids.
- **The Job name:** a knowledge-ingestion Job is named `kb-ingest-<slug>-<suffix>`, and the suffix is now the last 16
  alphanumeric characters of the request id, lower-cased (it was 8). With an id that ends in a UUID those are 62 random
  bits, so two requests getting the same Job name is extremely unlikely (with 8 characters, 32 bits, it was likelier).
  If it did happen, the second request would get the same Job name, and the server's `kubectl_apply` of it would be
  refused as a change to an immutable field, because the request id is in the Job's template: that second ingest fails,
  and the first Job is left unchanged. The two are not merged into one Job. The measured error is under
  [Knowledge Ingestion Job Wait](../troubleshooting.md#knowledge-ingestion-job-wait) in the troubleshooting guide
  (`src/core/knowledge-ingestion-job.ts`). The name is at most 51 characters.

### Rolling out and rolling back

A change of `replicaCount` that adds or removes the fallback changes the pod template. The Deployment sets no `strategy`
(`charts/templates/deployment.yaml` has none and `charts/values.yaml` has no value for one), so it gets Kubernetes'
default `RollingUpdate` with `maxSurge` and `maxUnavailable` of 25% each. Old and new pods run side by side while it
rolls out, and **a follow-up request that reaches a pod without the fallback gets 404 `SESSION_NOT_FOUND`**, as it does
after any restart. Pods that are replaced cut their in-flight requests, as in any rolling update. The order matters.

What was measured for GitHub issue #406 is a rollout from 1 replica to 2, and what a failed one leaves behind
(Helm v3.20.2). Every statement in this section and its two subsections about a rollout from N to 1, a rollout to more than 2
replicas, the umbrella chart (`charts/nlp-ms-stack`), a `helm rollback` after a **successful** upgrade, or
`helm upgrade --atomic` is reasoned from the chart and the design, or says it was not tried. None of those was measured.

In the commands of this section, `<release>` is the Helm release name and `<namespace>` the namespace it is installed in
(`helm list -A` shows both). `<chart>` is the chart you install or upgrade from (add the `--version` you used).
`<deployment>` is the server's Deployment, which [After a failed upgrade](#after-a-failed-upgrade) step 1 explains how to
name and find. `<good revision>` is the revision that a failed upgrade is rolled back to, and step 2 there says how to
pick it. `helm` and `kubectl` must point at the same cluster. The measured run was a release `nlp-ms` in the namespace
`nlp-ms`.

**Going up, from 1 to N:**

1. Set up Postgres first, through the chart's values: `postgres.enabled`, or `postgres.external.host`. If the host is
   in `extraEnv` today, move it to `postgres.external.host`, because above one replica the render refuses a
   `POSTGRES_HOST` there. Turning Postgres on for a release that ran without it forgets the spends the memory store held:
   see [Rotating the signing secret](#rotating-the-signing-secret-rollback-lost-spends-a-leaked-secret).
2. Check that the cluster has room for the pods the rollout runs at its peak, which is more than N:
   [Capacity for a 1-to-N upgrade](#capacity-for-a-1-to-n-upgrade).
3. Then raise `replicaCount` in the next `helm upgrade`, for example `--set replicaCount=2`. The chart sets the fallback.
4. During the rollout, a follow-up that reaches the old pod gets 404. A session the old pod held is served by the new
   pods, before and after the old pod ends. After the rollout every follow-up works on every pod, including for a
   session initialized before it.
5. If `helm upgrade --wait` times out instead, do not run another Helm command yet. Undo it first, with
   `helm rollback <release> <good revision> -n <namespace> --wait` as the first Helm command that changes the
   release (the `<good revision>` is the most recent revision before the failed one that is not `failed`: step 2 of
   [After a failed upgrade](#after-a-failed-upgrade) says how to read it). Only after that make the room (add a node or stop other workloads, or lower the requests in an upgrade of
   its own) and retry: see [After a failed upgrade](#after-a-failed-upgrade) and, for the same order as an operator's
   steps, [Upgrade to more than one replica times out with a Pending server pod](../troubleshooting.md#upgrade-to-more-than-one-replica-times-out-with-a-pending-server-pod).

**Going down, from N to 1:** set `replicaCount` to 1. The fallback leaves the render and the pods are replaced. A
session held by a pod that ends is gone, and a follow-up for it gets 404 from a pod without the fallback, as after a
restart. That is reasoned from the chart and the design, not measured as a rollout: the integration test checks only the
end state at one replica (an unknown session id is 404 again, and a fresh `initialize` works).

**Installing an older chart, or reverting:** right after a **successful** upgrade, set `replicaCount` to 1 **before**
installing a chart from before this change. A chart that has GitHub issue #350's guard refuses more than one replica, so
the install fails while the release asks for more (a chart from before that guard ignores `replicaCount` and renders one
replica). A `helm rollback` to the previous release restores that release's values, including its `replicaCount`: from a
release that went from 1 to N it returns to 1 (Helm's documented behaviour; a rollback after a **successful** upgrade
was not measured here, only after a failed one). After a **failed** upgrade the failed revision is still applied, with its
replica count and the fallback, and setting `replicaCount` to 1 does not remove the fallback: follow
[After a failed upgrade](#after-a-failed-upgrade) first. A chart from before the shared spent-nonce store is a different
case: see the rotation section above.

**What a client does with a 404.** The MCP specification requires a client that gets a 404 for its session to start a
new one, but whether a client library does so by itself is that library's behaviour. For the MCP TypeScript SDK's own
client (1.32.2, observed in `tests/unit/interfaces/mcp-cross-pod-sessions.test.ts`):

- Its next request rejects with a `StreamableHTTPError` whose `code` is 404 and whose message carries the server's
  `SESSION_NOT_FOUND` body. The message text has no "404" digits, so test the `code`, not the text.
- It does **not** re-initialize by itself: it sends no `initialize` and keeps its session id.
- A call in flight on another pod completes normally.
- Its requests are served again only when they reach a pod that can serve that id (any new pod, or the pod that holds
  it). A fresh `initialize` works.

An application built on that client must therefore reconnect itself during a rollout. Nothing stronger is claimed for
other clients, so change the replica count when your clients can reconnect.

#### Capacity for a 1-to-N upgrade

**A 1-to-N upgrade runs more server pods than N for a while.** Adding the fallback changes the pod template, so the
Deployment controller scales the old ReplicaSet (the pods without the fallback) to N at once and then starts one pod of
the new ReplicaSet. Measured for GitHub issue #406 from one replica to two, with `helm upgrade <release> <chart>
-n <namespace> --reuse-values --set replicaCount=2 --wait` and a poll once a second (Helm v3.20.2, kubectl v1.36.0, a
kind node v1.35.0). `existing` counts the pods that exist, `live` those not terminating, and `RS` lists each ReplicaSet
as desired/current/ready; the lines are trimmed:

```text
07:45:57 existing=1 live=1 ready=1 | RS 86f6f7f5f8=1/1/1
07:45:58 existing=3 live=3 ready=1 | RS 659b67445c=1/1/0 86f6f7f5f8=2/2/1
07:46:30 existing=4 live=3 ready=2 | RS 659b67445c=2/2/1 86f6f7f5f8=1/1/1
07:47:02 existing=3 live=2 ready=2 | RS 659b67445c=2/2/2
```

Three server pods ran together from 07:45:58 to 07:47:02, about a minute, and at most two were Ready. A fourth, one
that was terminating, existed for one poll (07:46:30). The upgrade itself took 1 m 7 s.

**How much room it needs.** The scheduler places a pod by its `requests`, not its limits. At the peak the node runs two
more server pods than it runs before the upgrade (three, against one), and only one more when the upgrade is over (two),
so the second extra pod is needed for the rollout alone. The room must be free before you start. With the chart's
defaults, `resources.requests` of 200m CPU and 512Mi memory (`charts/values.yaml:38-41`):

- CPU: 2 extra pods × 200m = **400m**
- Memory: 2 extra pods × 512Mi = **1024Mi**

Each pod needs a node with room for it, so on a one-node cluster (kind, a small test cluster) that is the node. If you
set other `resources.requests`, use those. For a larger N the default `maxSurge` of 25% of N, rounded up (documented
Kubernetes behaviour), is a larger surge, so the peak should be `N + ceil(N / 4)` pods, and the pods to find room for are
that number minus 1. Only 1 to 2 was measured here, so treat a larger N as an estimate.

**Look before you upgrade.** Read the free capacity of the node from `Allocatable` and `Allocated resources`, and
subtract: free = allocatable − requests. `kubectl get nodes` lists the nodes; do this for each node the server's pods can
run on. A pod needs one node with its whole request free, so the free room of several nodes does not add up for one pod
(reasoned from how the scheduler places pods by requests; the measured cluster had one node).

```bash
kubectl describe node <node-name>
```

```text
Allocated resources:
  (Total limits may be over 100 percent, i.e., overcommitted.)
  Resource           Requests      Limits
  --------           --------      ------
  cpu                15700m (98%)  3350m (20%)
  memory             1660Mi (5%)   5318Mi (17%)
```

That node had 16000m of allocatable CPU, so 300m free: short of the 400m the upgrade needs. (It was a 16-CPU kind node
on which a placeholder pod held CPU, to reproduce the 2-CPU CI runner on which the integration test for this change
first failed.) Memory was not the limit there.

**What a stalled rollout looks like.** On that node the upgrade did not finish:

- `helm upgrade ... --wait` fails when its `--timeout` ends (5 minutes by default, `helm upgrade --help`):
  `Error: UPGRADE FAILED: context deadline exceeded`.
- One server pod of the new ReplicaSet stays `Pending`. The next two excerpts are two captures of one run, taken at
  different times, not one moment. First, `kubectl get pods -n <namespace>` about 45 s into the upgrade (07:49:03; columns trimmed;
  the Pending pod is 29 s old):

  ```text
  NAME                      READY   STATUS    RESTARTS   AGE
  nlp-ms-659b67445c-bpczq   0/1     Pending   0          29s
  nlp-ms-86f6f7f5f8-lx2zg   0/1     Running   0          29s
  nlp-ms-86f6f7f5f8-s8kt7   1/1     Running   0          104s
  ```

- Second, `kubectl describe pod <pod> -n <namespace>` on the same Pending pod, taken later in the run. The saved output has no time for it;
  that it was late is inferred from the event's own age, `x2 over 6m51s`, which puts it about 7 minutes after the pod was
  created, not 29 s. That is why the event is older than the pod looks above. The output ends with this event. A shortage
  of memory reads `Insufficient memory` instead:

  ```text
  Warning  FailedScheduling  109s (x2 over 6m51s)  default-scheduler  0/1 nodes are available: 1 Insufficient cpu. no new claims to deallocate, preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.
  ```

The old pods keep serving: the pod that was Ready stays Ready, so nothing goes down, but the rollout does not finish and
Helm records the revision as `failed`. What that leaves behind is in [After a failed upgrade](#after-a-failed-upgrade).

**What to do.** Make the room before the upgrade, or give the server smaller requests. **If the upgrade has already
failed, undo it first:** run `helm rollback <release> <good revision> -n <namespace> --wait` as the first Helm
command that changes the release, before any of the changes below, then make the room, then retry. The `<good revision>`
is the most recent revision before the failed one whose status is not `failed`, read from `helm history`; do not assume
it is the row just above the failed one ([After a failed upgrade](#after-a-failed-upgrade) step 2, which also says what
to do when none is left). The order and the
reason (measured: a rollback run after another upgrade left the fallback on and needed `--force`) are in
[After a failed upgrade](#after-a-failed-upgrade); the same steps, numbered for an operator, are in
[the troubleshooting guide](../troubleshooting.md#upgrade-to-more-than-one-replica-times-out-with-a-pending-server-pod).
The two kinds of change differ in what they do to the Helm release:

- Free room changes no release: add a node, or stop other workloads that hold requests on it. No Helm command is
  involved, so this can be done at any time.
- Smaller requests are a release change: lower `resources.requests.cpu` or `resources.requests.memory`. That changes the
  pod template as well, so do it in an upgrade of its own, before you raise `replicaCount` (before the first 1-to-N
  attempt or, if that attempt failed, only after the rollback). What such an upgrade leaves behind
  when it runs on a failed revision was not measured, which is why the rollback comes first:

  ```bash
  helm upgrade <release> <chart> -n <namespace> --reuse-values --set resources.requests.cpu=<value> --wait
  ```

  Set `resources.requests.memory` instead when the event says `Insufficient memory`. `--wait` makes the command return
  once the replaced pod is Ready, so that the next step starts from a settled release.

  The integration test `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts` does this: it lowers the
  CPU request to 50m, then checks the node's free CPU before the 1-to-2 upgrade. A request below what the pod uses lets
  the scheduler pack the node tighter than it can bear, so lower it only as far as the pod's real use allows.
- The chart has no `strategy` value, so `maxSurge` cannot be set through the chart's values. Setting it would take an
  overlay or a post-renderer, as for the other scheduling settings above, and that was not tried.

#### After a failed upgrade

A render refusal (see [the troubleshooting guide](../troubleshooting.md#the-chart-refuses-to-render-more-than-one-server-replica))
changes nothing in the cluster. An upgrade that was applied and then timed out, as in the capacity case above, does:
**the failed revision stays applied.** Measured after the failed 1-to-2 upgrade (`helm upgrade <release> <chart>
-n <namespace> --reuse-values --set replicaCount=2 --wait --timeout=30s`), with `helm history` trimmed and a summary of
the live Deployment:

```text
REVISION  UPDATED                   STATUS    CHART         APP VERSION  DESCRIPTION
12        Sun Dec  6 07:57:23 2026  deployed  nlp-ms-1.0.0  1.0.0        Rollback to 7
13        Sun Dec  6 07:58:27 2026  failed    nlp-ms-1.0.0  1.0.0        Upgrade "nlp-ms" failed: context deadline exceeded

{"replicas":2,"MCP_STATELESS_FALLBACK":"true","cpuRequest":"200m","ready":1,"unavailable":2}
```

The Deployment has the new replica count and the flag, with one pod Ready and the others not. The good revision here is
12: the most recent revision before the failed 13 that is not `failed`. `<good revision>` below is that revision, and
step 2 further down says how to pick it. Going back is not as simple as raising or lowering `replicaCount`. What each
way back left in the Deployment (live values, read after each
step; the first three ran one after the other on the failed release, the fourth on a second, identical failure):

| What was run after the failure | Replicas | `MCP_STATELESS_FALLBACK` |
|---|---|---|
| `helm upgrade <release> <chart> -n <namespace> --reuse-values --set replicaCount=1 --wait` | 1 | still `"true"` |
| then `helm rollback <release> <good revision> -n <namespace> --wait` | 1 | still `"true"` |
| then `helm rollback <release> <good revision> -n <namespace> --force --wait` | 1 | removed |
| on a second failure, `helm rollback <release> <good revision> -n <namespace> --wait` as the **first** Helm command | 1 | removed |

After the first row, `helm get values --all` was identical to the values before the upgrade, so `helm get values` does
not show the flag. The cause, checked with `helm get manifest --revision`: only the failed revision's manifest renders the
flag. Helm builds its patch against the previous revision's manifest, which has none, so it never removes what the failed
revision applied. A rollback straight after the failure starts from the failed revision, so it does.

The flag on at one replica grants nothing new: a pod with it serves a follow-up for a session it does not hold (after a
restart, say) instead of refusing it with 404, as it does above one replica, and authentication runs first
([With the fallback on](#with-the-fallback-on)). So it is untidy, not unsafe. But the Deployment then differs from what the
chart renders for `replicaCount: 1`. Put it right in this order:

1. **Check the live Deployment, not `helm get values`.** `<deployment>` is the server's Deployment. Its name comes from
   the `nlp-ms.fullname` helper in `charts/templates/_helpers.tpl`: `fullnameOverride` if that is set. Otherwise the
   helper takes a *name*, which is `nameOverride` if that is set and `nlp-ms` if not, and the Deployment is the release
   name when the release name contains that *name*, and `<release>-<name>` when it does not. Either way the result is cut
   at 63 characters and loses a trailing `-`. So a release `nlp-ms` has the Deployment `nlp-ms`, a release `prod` has
   `prod-nlp-ms`, a release `prod` with `nameOverride=other` has `prod-other`, a release `my-other-prod` with
   `nameOverride=other` has `my-other-prod`, and a release `prod` with `nameOverride=prod-x` has `prod-prod-x` (all
   checked with `helm template`, not on a cluster). The chart can render other Deployments too (the audit cache, the
   plugin, local embeddings), so do not pick one from `kubectl get deploy -n <namespace>` by eye: the server's is the
   name of a server pod without its last two parts, as the pod `nlp-ms-659b67445c-bpczq` belongs to the Deployment
   `nlp-ms`, and taking it from a pod is the simplest way whatever the overrides are:

   ```bash
   kubectl get deploy <deployment> -n <namespace> -o yaml | grep -A1 MCP_STATELESS_FALLBACK
   ```

   With the flag on it prints `- name: MCP_STATELESS_FALLBACK` and, on the line after it, `value: "true"`. It prints
   nothing when the Deployment has no such variable. A `NotFound` error means the name or the namespace is wrong, not
   that the flag is off. A release that sets the variable itself in
   `extraEnv`, which the chart allows at one replica, prints it too (checked with `helm template`): look at `extraEnv` in
   `helm get values <release> -n <namespace>` before you call it a leftover of the failed upgrade.
2. **Find the good revision** in the `REVISION` and `STATUS` columns of `helm history <release> -n <namespace>`. Start at
   the `failed` revision of the upgrade that timed out (its `DESCRIPTION` reads `Upgrade "<release>" failed: context
   deadline exceeded`; an older, unrelated `failed` row is not it) and go down to the most recent revision before it
   whose `STATUS` is not `failed` (and not a `pending-…` one, which means a Helm operation is still running or was cut
   off). In the output above that is revision 12, `deployed`. Do not take the row
   just above the failed one for granted: a history can hold several failed revisions in a row, and a rollback to a
   failed one is itself a release-changing command. Only the single failure above was measured, so what the `STATUS`
   column shows after two failures in a row, or after a rollback or an upgrade, was not: read the column, do not count
   rows. A revision that your own later commands created above the failed one (an upgrade back to one replica, a plain
   rollback) is not the target: the rollbacks measured here, including the one with `--force`, went to revision 12.

   **If no such revision is left** (the first install failed, every earlier revision is `failed`, or `--history-max`,
   10 revisions by default in `helm upgrade --help` and `helm rollback --help`, has trimmed the good one away), there is
   nothing to roll back to. Do not guess a revision number and do not run `helm rollback`. Read the live Deployment first
   (step 1, and `kubectl get pods -n <namespace>`), and only then choose between fixing forward with a corrected
   `helm upgrade` and `helm uninstall <release> -n <namespace>`. An uninstall deletes what the release created, and
   `helm get manifest <release> -n <namespace>` lists it. Neither way was measured, and whether `helm upgrade` accepts a
   release that has no good revision was not tried.
3. **Run `helm rollback` to it before any other Helm command that changes the release**: before an upgrade back to one
   replica, before a second attempt, before a plain rollback to anything else.

   ```bash
   helm rollback <release> <good revision> -n <namespace> --wait
   ```

   Reading commands (`helm history`, `helm get`) are fine: the measured run printed `helm history` first.
4. **If you ran something else first, add `--force`.** That removes the flag at any later time (measured after the upgrade
   back and the plain rollback above). Helm describes `--force` as "force resource update through delete/recreate if
   needed", and the integration test records that it replaces the Deployment instead of patching it, so expect the server
   to be interrupted while it does. How long was not measured.

   ```bash
   helm rollback <release> <good revision> -n <namespace> --force --wait
   ```

   The `<good revision>` is the same one as in step 3, the revision that was live before the failed upgrade (12 here),
   found by the rule of step 2. If no such revision is left, this step cannot be done either: see the end of step 2.
5. **Check again** with the command of step 1: it prints nothing (unless your own `extraEnv` sets the variable), and
   `kubectl get deploy <deployment> -n <namespace>` shows `1/1` ready.
6. **Then make the room and retry the upgrade**, in that order and only now: add a node or stop other workloads (no
   release change), or lower the requests in an upgrade of its own (a release change, so it comes after the rollback), as
   in [Capacity for a 1-to-N upgrade](#capacity-for-a-1-to-n-upgrade). Then run the 1-to-N upgrade again, with the same
   chart and `--version` as before. `--reuse-values` keeps the values of the good revision, so pass again any other `-f`
   or `--set` that the failed upgrade carried.

`helm upgrade --atomic` rolls the release back by itself when an upgrade fails (`helm upgrade --help`). It was not tested
for this change, so whether it leaves the flag behind is not known, and nothing here relies on it.

### Known limitations above one replica

Documented, not fixed.

- **A 1-to-N upgrade needs room for more pods than N.** The rollout ran three server pods at once going from 1 to 2, so
  the cluster needs the requests of two extra pods free (400m CPU and 1024Mi memory at the chart's defaults). Where it
  does not have them, a pod stays `Pending` with `Insufficient cpu`, the upgrade times out, and the old pods keep
  serving. The chart has no `strategy` value, so the surge cannot be set through it. See
  [Capacity for a 1-to-N upgrade](#capacity-for-a-1-to-n-upgrade).
- **A failed upgrade leaves the fallback on, and `helm get values` does not show it.** The failed revision stays applied.
  An upgrade back to one replica, or a plain `helm rollback` after it, restores the replica count and leaves
  `MCP_STATELESS_FALLBACK=true` in the Deployment. `helm rollback <release> <good revision> -n <namespace> --wait` as
  the first Helm command removes it, and adding `--force` removes it later (the `<good revision>` is the most recent
  revision before the failed one that is not `failed`; with none left, there is nothing to roll back to, which was not
  measured). Harmless at one replica, but the Deployment no longer matches the chart's render.
  `helm upgrade --atomic` was not tested. See [After a failed upgrade](#after-a-failed-upgrade).
- **The cap on ingest Jobs is per pod (GitHub issue #621).** Each server pod counts the ingests it is waiting on, in its
  own memory, so with N replicas the release waits on up to N times `knowledge.ingestionJob.maxConcurrent` of them at
  once, and a restarted pod starts at 0 while the Jobs of the old pod run on until they end (an ingest Job has no
  deadline of its own, and a Job a pod has stopped waiting on is not counted). A bound on the objects for the whole
  cluster is a namespace `ResourceQuota` on `count/jobs.batch`, which the chart does not render and which also counts
  the namespace's other Jobs. See [How many ingest Jobs a pod waits on at once](../ai-engine/setup/deployment.md#how-many-ingest-jobs-a-pod-waits-on-at-once).
- **A terminated session's id is served.** The MCP specification says a server must answer 404 to a session it
  terminated. A pod cannot tell an id it terminated (a `DELETE`, or the idle hour) from one that another pod holds, and
  keeps no record of ended sessions, so with the fallback on it serves both. A session holds no state or permission that
  outlives a request, and authentication is per request, so nothing is granted by it.
- **A `notifications/cancelled` across servers has no effect.** The abort controller of a request lives on the server
  that received it, so a cancel that another server receives is accepted with 202 and the call runs to its end. A cancel
  stops no tool on the pod that holds the session either, because the server does not pass the SDK's cancellation signal
  to tool work. A client that disconnects mid-call ends its own request's server and transport, and the tool still runs
  to its end.
- **On shutdown a fallback request is drained, a held session's request is ended.** When a pod stops (`SIGTERM`), the
  server closes every session it holds, which ends a request in flight on one. A request being served by the fallback
  is not closed: the server waits for it to finish, so a `tools/call` that is under way gets its response. The bound is the
  pod's termination grace period, `terminationGracePeriodSeconds: 30` in `charts/templates/deployment.yaml`, after which
  the process is killed. A request on a held session has the same bound once its response is being written. Closing
  in-flight fallback requests on shutdown is not done, because it would end a tool call that the wait lets finish.
- **With authentication switched off, the fallback serves any caller** that can reach the server, as `initialize` already
  does, and nothing rate-limits it: one `POST` is enough to make the server build, run and tear down a server. With a
  token set, a request without a valid token gets 401 whatever session id it carries. An ingress rate limit is the lever
  that bounds the request rate. The measured costs are in the Risks of the change's `design.md`: on one core a fallback
  `tools/list` cost 1.23 to 1.41 ms of server CPU (about 860 to 890 per second), against 1.02 to 1.07 ms (about 1040 per
  second) on the pod that holds the session, and the heap stayed flat, so a flood exhausts a replica's CPU, not its
  memory. About 1 ms of each `tools/list` figure is the server rebuilding every tool's JSON Schema on each call, on the
  pod that holds the session too (follow-up GitHub issue #435).
- **No `mcp.client` span attribute** on a request the fallback serves, and no client-connected telemetry for it: the pod
  never saw the `initialize`.
- **Plugin discovery is per pod.** A pod whose discovery gave up has no plugin tools until it restarts, while another pod
  serves them.
- **The embedding circuit breaker is per pod.**
- **The version tool's session files are per pod.** The tool writes its visualization session file under
  `NLP_MS_SESSION_DIR` on that pod's own disk. No reader of it was found in this repository.
- **The owner reaps an idle session.** A fallback request does not refresh the lastActivity of the pod that holds the
  session, so that pod reaps a session that is active only through other pods after the idle hour. Later requests are
  served by the fallback on every pod, and nothing breaks.
- **A `DELETE` that reaches a pod which does not hold the session leaves it behind.** With the fallback on, such a
  `DELETE` is answered 405 (404 with it off), and the pod that holds the session keeps it until its idle hour ends. With N
  replicas and no affinity, a client that always ends its session therefore leaves it behind (N-1) times in N (reasoned
  from the design, assuming an even spread; not measured). A held
  session was measured at about 42 KiB of heap. Since GitHub issue
  [#438](https://github.com/prageethwarnak/nlp-ms/issues/438) a pod holds at most `MCP_MAX_SESSIONS` sessions (chart value
  `mcp.maxSessions`, default 10000, about 410 MiB, a fifth of the 2 Gi limit): an `initialize` past it is refused with
  503 and `Retry-After`, and sessions already held keep working (see [A pod refuses `initialize` with 503](../troubleshooting.md#a-pod-refuses-initialize-with-503-session-limit-reached-github-issue-438)).
  A session that only initialized is reaped after 5 to 10 minutes, not an hour. The cap is per pod, so with N replicas
  the deployment holds up to N times it, and a client that always ends its session still leaves it behind (N-1) times in
  N until the reaper runs. There is no held-sessions metric (the repository has no metrics system); `heldSessions` is a
  field of the session log lines. An ingress rate limit on `initialize` is still the lever that bounds the rate.
- **A session id is bound to a caller only with named callers.** With one shared token, anyone who passes authentication
  and knows a full session id can `DELETE` the session or cancel its calls, on the pod that holds it. That is so at one
  replica too, and the fallback does not worsen it, because a pod that does not hold the id serves an isolated server.
  With [named callers](../ai-engine/setup/authentication.md#mcp-sessions-belong-to-their-caller) every pod refuses another
  caller the id. Since GitHub issue [#436](https://github.com/prageethwarnak/nlp-ms/issues/436) the logs do not hand out
  the id in either mode: the session lines (`Session initialized`, `Session closed`, `Reaping inactive session`, and the
  refusal) carry `sessionRef`, the first 12 hex characters of the SHA-256 of the id, the `HTTP request received` debug
  line redacts the `Mcp-Session-Id` header, and the fallback logs no session id. A request that reuses a JSON-RPC id
  still in flight on the session is refused with 400 instead of taking over the owner's stream.
- **The checks read this chart's values only.** `kubectl scale` on the Deployment, or an HPA created outside the chart,
  gives more replicas without a render, and without Postgres still allows one write per replica. The fallback is then
  not set unless you set it. A variable set on the Deployment outside the chart (`kubectl set env`, a patch) is outside
  the checks too.
- **`extraEnv` may override `POSTGRES_DB`, `POSTGRES_PORT` and `POSTGRES_USER` above one replica.** The `extraEnv` check
  covers `POSTGRES_HOST`, `SPENT_NONCE_STORE` and `MCP_STATELESS_FALLBACK` only, so an override of those three renders. A
  value that is the same on every pod keeps one shared store, an empty one makes dispatch fail closed (`SPENT_NONCE_STORE`
  is `postgres`), and a database name that does not exist makes dispatch fail closed. Only a
  deliberately per-pod value (a `fieldRef` through `$(…)`) could split the store.
- **A string value interpolated without `| quote` can add env entries.** A crafted multi-line value in a chart field such
  as `secrets.anthropic.keyName`, which the Deployment template writes unquoted, can add environment entries after the
  chart's own, and Kubernetes keeps the last duplicate. It needs a crafted value from a trusted operator and is the same
  class as `kubectl set env`. Quoting those fields changes the default render, so it is a follow-up: GitHub issue
  [#437](https://github.com/prageethwarnak/nlp-ms/issues/437).

### A rolling update and the spent-nonce store

During any rollout the new pod starts before the old one stops, and both can serve for a short time. With Postgres
configured, which is always so above one replica, both use the same store, and nothing can be spent twice. At one
replica with no Postgres, the new pod starts with an empty store, which is the same exposure as a restart: a token spent
before can be spent once more within its remaining lifetime.

Tests: `tests/unit/helm/single-replica-guard.test.ts` (the chart's rules above), `tests/unit/interfaces/mcp-cross-pod-sessions.test.ts`
(the fallback, including the SDK client's behaviour on a 404), `tests/unit/core/request-id.test.ts`,
`tests/unit/helm/audit-trail-postgres-redis.test.ts` (the migrate Job's gate), `tests/unit/db/spent-nonce-store.test.ts`,
and the integration tests `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts` (two replicas: a session across
pods, one dispatch token spent once) and `tests/integration/tools/dispatch-spent-nonce-restart.test.ts` (a token spent
before a restart stays spent). The cost of the fallback was measured with `scripts/bench-mcp-stateless-fallback.ts`.

## Only the server pod is a server Service endpoint (GitHub issue #404)

The chart's CronJob and Job pods used to carry `nlp-ms.selectorLabels`
(`app.kubernetes.io/name` and `app.kubernetes.io/instance`), which are exactly
the two labels the server Service selected on. These Jobs have no readiness
probe, so a running Job pod was Ready and the Service sent it requests. On a
kind cluster, with a running Job pod labelled the way the chart labelled
kb-reconcile pods, 7 of 20 connections to the Service were refused. A count
of server pods by those labels also counted Job pods: the kb-reconcile pods
stay for 24 hours, `ttlSecondsAfterFinished: 86400`.

- **The server pod and the Service:** the server Deployment's pods carry
  `nlp-ms.serverSelectorLabels`, which is the selector labels plus
  `app.kubernetes.io/component: server`, and the server Service selects on
  those labels.
- **CronJob and Job pods:** they carry `nlp-ms.jobPodLabels`, which is the
  selector labels plus a component of their own. They keep
  `app.kubernetes.io/name` and `app.kubernetes.io/instance`, so
  `-l app.kubernetes.io/instance=<release>` still lists every pod of the
  release.
- **The Deployment's `spec.selector` is unchanged.** It is still
  `nlp-ms.selectorLabels`. A Deployment's selector is immutable, so changing
  it would make `helm upgrade` from an earlier release fail. Job pods never
  join the Deployment: its ReplicaSet also selects on `pod-template-hash`,
  and a Job pod's controller is its Job.
- **Other selectors in the chart:** the `agentic-tools`, audit-cache (Redis)
  and local-embeddings Deployments and Services select on their own
  `app.kubernetes.io/name` (`agentic-tools`, `nlp-ms-audit-cache`,
  `local-embeddings`), and Qdrant is its own subchart. None of them matches a
  server or Job pod. The chart has no PodDisruptionBudget or ServiceMonitor,
  and one NetworkPolicy, `<release>-agentic-tools` (GitHub issue #619), which
  selects the plugin's pods by `app.kubernetes.io/name: agentic-tools` and so
  does not select a server or Job pod either; it admits ingest Job pods by
  their `app: nlp-ms` and `component: knowledge-ingestion` labels (see
  "Plugin authentication and the plugin NetworkPolicy" above). The `nlp-ms-stack` umbrella chart has no templates of its
  own: it sets `fullnameOverride: nlp-ms`, which changes resource names but
  not the labels. Pods that the server creates for knowledge ingestion carry
  `app: nlp-ms` and `component: knowledge-ingestion`, and the Service has
  never selected those.

This is what `helm template t charts` renders with `knowledgeSync.enabled=true`
and one source named `ops`. The first block is the server Service's selector.
The rest gives each pod template's three `app.kubernetes.io/` labels, read
from the same render:

```text
  selector:
    app.kubernetes.io/name: nlp-ms
    app.kubernetes.io/instance: t
    app.kubernetes.io/component: server

Deployment/t-nlp-ms: component=server name=nlp-ms instance=t
Deployment/t-agentic-tools: component=- name=agentic-tools instance=t
Deployment/t-nlp-ms-audit-cache: component=- name=nlp-ms-audit-cache instance=t
StatefulSet/t-qdrant: component=- name=qdrant instance=t
CronJob/t-nlp-ms-audit-retention: component=audit-retention name=nlp-ms instance=t
CronJob/t-nlp-ms-kb-reconcile: component=kb-reconcile name=nlp-ms instance=t
CronJob/t-nlp-ms-kb-sync-ops: component=kb-sync name=nlp-ms instance=t
Job/t-nlp-ms-audit-retention-migrate: component=audit-migrate name=nlp-ms instance=t
Job/t-nlp-ms-kb-sync-ops-init: component=kb-sync name=nlp-ms instance=t
```

**To select only server pods,** use
`-l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server`.
Selecting on `app.kubernetes.io/name=nlp-ms` alone still matches CronJob and
Job pods. The CI pod-log capture uses that wider selector on purpose (see
`docs/troubleshooting.md`).

**Upgrading from an earlier release:** the upgrade that brings this change
leaves the server Service with no Ready endpoint until the new server pod
passes its readiness probe. That probe starts after 30 s
(`initialDelaySeconds: 30`). Helm changes the Service selector at once, and
the old server pod does not carry `component: server`. On the test cluster,
`helm upgrade --reuse-values` from the earlier chart went through, and the
Service had no Ready endpoint from 14:06:20 to 14:06:53 UTC (33 s). During
that window the ingress cannot reach the server. Later upgrades keep the
usual rolling update: the old pod serves until the new one is Ready.

Tests: `tests/unit/helm/server-service-selector.test.ts`, and
`tests/integration/interfaces/malformed-request-target.test.ts`, which
counts server pods by the component label.
