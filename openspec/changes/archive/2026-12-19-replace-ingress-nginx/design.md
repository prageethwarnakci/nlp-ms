# Design: what replaces the retired ingress-nginx controller

Part of GitHub #608. Design only: nothing here is implemented.

## Context

`kubernetes/ingress-nginx` is archived. `controller-v1.15.1` (2026-03-19) is its last release, and the [retirement announcement](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) says there will be no further releases, bugfixes or security updates. Every new cluster here runs Kubernetes 1.36.1 (the default node image of kind v0.32.0).

**Two different things are called "ingress" here.** The product is the Helm chart, which renders an `Ingress` object and installs no controller. The repository's own dev and test clusters need a controller, and that is what is retired.

### Where the controller is installed or assumed

| Place | What it does |
|---|---|
| `tests/integration/infrastructure/run-integration-tests.sh:2097` | Applies the `controller-v1.15.1` Kind manifest. CI runs this runner, so this is CI's controller. |
| the same file, `:2273-2281` and `:1353-1441` | Waits for the controller pod, then for its admission webhook (#627). |
| the same file, `:1333-1335` | Installs the chart with `ingress.enabled=true` and `ingress.className=nginx`. |
| the same file, `:304-312` | The resource preflight counts the controller's 100m/90Mi. |
| `scripts/ingress.nu:28-50` | `./nlp.nu apply ingress nginx --provider kind` applies the manifest from the `main` branch (unpinned). For other providers the `nginx` class installs nothing. |
| `nlp.nu:106`, `:109`, `:133` | `./nlp.nu setup` installs it, and passes the class `nginx` to the Grafana and Jaeger installers. |
| `scripts/nlp-ms.nu:336-338`, `:618-620` | Defaults the chart's class to `nginx`. |
| `scripts/deploy-dev-complete.sh:909` | `npm run dev:deploy` enables the chart's Ingress and installs no controller: it uses what the cluster has. |
| `scripts/kubernetes.nu:62-80`, `kind.yaml`, `tests/integration/infrastructure/kind-test.yaml` | Map host ports to the node's ports 80 and 443, and set the node label the ingress-nginx manifest selects on. |
| `.github/workflows/build-qdrant-test-image.yml:63-71` | A manual workflow that applies the manifest from `main`. No other workflow installs a controller. |
| `charts/values.yaml:244-271`, `charts/templates/ingress.yaml` | `ingress.enabled: false` by default; `className: nginx`; four `nginx.ingress.kubernetes.io/*` annotations plus the derived `proxy-body-size` (#345). |
| `examples/qdrant-ingress.yaml:6` | `ingressClassName: nginx`. |
| Documentation | `docs/ai-engine/setup/deployment.md:54-75`, `docs/analysis/deployment-configuration.md:137-200`, `docs/dev/integration-testing-guide.md:53`, `.claude/skills/write-docs/SKILL.md:51-53`, `.claude/skills/nlp-write-docs/SKILL.md:52-54`. |
| Tests that pin its behaviour | `tests/integration/interfaces/request-url-userinfo-logs.test.ts` (expects nginx's own 400 page), `tests/unit/ci/ingress-admission-webhook-wait.test.ts`, `tests/unit/ci/_helpers/recording-tool-stub.sh:67`. |

### Existing Gateway API support

The chart already renders a `Gateway` and an `HTTPRoute` (`charts/templates/gateway.yaml`, `httproute.yaml`), mutually exclusive with `ingress.enabled`. It is checked by rendering only (`tests/unit/helm/gateway-api.test.ts`): no installer or CI job runs a Gateway controller. The route sets 3600 s timeouts and no body limit.

### Who is affected

- **Operators who run ingress-nginx themselves:** this change does not alter the chart, so their install behaves as before after any chart upgrade. Two things are true for them: their controller gets no more security fixes, which only they can act on; and once this is implemented, CI no longer tests the chart against ingress-nginx.
- **Operators who leave ingress-nginx:** a controller that does not read `nginx.ingress.kubernetes.io/*` annotations applies its own defaults. On F5's controller, for example, those are a 1 MiB body limit and 60 s timeouts, so knowledge ingests above 1 MiB are refused and replies silent for more than 60 s are cut unless they set that controller's own annotations in `ingress.annotations`.
- **Operators on anything else** (Gateway API, another controller, no ingress): not affected.

## Goals / Non-Goals

**Goals:**
- The repository's clusters run a maintained ingress controller whose publisher covers Kubernetes 1.36.
- Operators are told what the retirement means for them.

**Non-Goals:**
- Helm and Kyverno (#608 tracks them separately).
- Changing the chart's defaults, values or templates.
- Testing the Gateway API path on a live cluster. It would be worth doing, and it is a separate change.
- Migrating any operator's cluster.

## Options

Published support for Kubernetes 1.36, read on 2026-12-19:

| Option | What the publisher says | Covers 1.36? |
|---|---|---|
| A. ingress-nginx `v1.15.1` | [Supported versions](https://github.com/kubernetes/ingress-nginx#supported-versions-table): 1.31 to 1.35 | **No** |
| B. Traefik v3.8 | [Requirements](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-gateway/): "supports at least the latest three minor versions of Kubernetes". No per-release table. | Yes: chart 43.3.1 carries v3.8.2, released while 1.37 was the newest Kubernetes |
| C. Envoy Gateway | [Matrix](https://gateway.envoyproxy.io/news/releases/matrix/): v1.10 lists 1.34 to 1.37, v1.9 lists 1.33 to 1.36 | Yes |
| D. F5 NGINX Ingress Controller 5.8.2 | [Technical specifications](https://docs.nginx.com/nginx-ingress-controller/technical-specifications/): tested on 1.30 to 1.37 | Yes |

### A. Accept and stay

Keep `controller-v1.15.1` and record the decision.

- **Pros:** no work and no new dependency. All integration jobs passed with it on 1.36.1 (#608). It only serves `localhost` dev and CI clusters.
- **Cons:** archived and unpatched, outside its tested range, and the gap widens with each Kubernetes bump. The documentation and scripts keep leading new users to install it.
- **Migration cost:** none. Small follow-up only: pin the two places that apply the manifest from `main`.

### B. Traefik, with its ingress-nginx provider (recommended)

Traefik reads `Ingress` objects of class `nginx` and [translates the ingress-nginx annotations](https://doc.traefik.io/traefik/reference/routing-configuration/kubernetes/ingress-nginx/), including all five the chart sets.

- **Pros:** the chart and its Ingress stay as they are and are still tested live; operators get a tested way off ingress-nginx that needs no chart change; no admission webhook, so the #627 wait goes away; it also implements Gateway API 1.7, so a later Gateway test needs no second controller.
- **Cons:** it is not nginx. Three differences were measured (below): no body limit at the edge with the chart's annotations, a different reading of some request targets, and a 60 s limit on receiving a request body. Its Kubernetes statement is a policy rather than a tested matrix. It is one vendor's open-source project.
- **Migration cost:** the runner's install and wait (and the removal of the webhook wait and its unit test), `scripts/ingress.nu`, the manual workflow, one integration test file, a small server change (Decision 5), documentation, and one full CI run.

### C. Gateway API with Envoy Gateway

Move the repository's clusters to the chart's Gateway path.

- **Pros:** Gateway API is what the Kubernetes project recommends moving to; it has a tested version matrix; the chart's Gateway templates would get live coverage.
- **Cons:** the chart's Ingress path, which is its long-standing one, would no longer run on any cluster unless a second controller were kept. The Gateway path has no body limit. The `nginx.ingress.kubernetes.io/*` annotations mean nothing to it.
- **Migration cost:** high. Gateway API CRDs, a GatewayClass and Envoy proxy settings that put it on the node's ports 80 and 443 (not tried here); the runner, `scripts/ingress.nu` and `scripts/nlp-ms.nu`; the Jaeger and Grafana installers, which create `Ingress` objects; `deploy-dev-complete.sh`, which passes `ingress.enabled=true`; the integration tests of the ingress; recreating every dev cluster.

NGINX Gateway Fabric ([Kubernetes 1.32 and later](https://github.com/nginx/nginx-gateway-fabric#readme)) is the same option with another controller.

### D. F5 NGINX Ingress Controller

The other NGINX-based controller.

- **Pros:** same proxy engine; keeps the `Ingress` path; a tested range that includes 1.36 and 1.37.
- **Cons:** it reads [its own `nginx.org/*` annotations](https://docs.nginx.com/nginx-ingress-controller/configuration/ingress-resources/advanced-configuration-with-annotations/), so the chart's are ignored. Its defaults are a 1 MiB body and 60 s timeouts.
- **Migration cost:** medium to high, and it reaches the product: the chart would have to render a second set of annotations (with the derived body limit) for every operator with the Ingress enabled, or the installers would hard-code them and the derived limit would not follow `maxContentLength` there. Spec, Helm tests, installers and documentation change with it.

### Not offered

- **Contour** (1.33.8 is [tested on 1.35 to 1.37](https://projectcontour.io/resources/compatibility-matrix/)): supports `Ingress` and Gateway API, but reads none of the chart's annotations, so it has D's cost without D's familiarity.
- **A maintained fork of ingress-nginx:** [Chainguard's](https://www.chainguard.dev/unchained/keeping-ingress-nginx-alive) is maintained on a best-effort basis to buy migration time, and its ready-made images are commercial.

## What was measured

Throwaway Kind clusters (Kubernetes 1.36.1), Traefik chart 43.3.1 (image v3.8.2) with the ingress-nginx provider, the chart's `Ingress` rendered with default values, and a small echo server as the backend. The real server and the integration tests were **not** run behind Traefik.

| Request | Result |
|---|---|
| The rendered `Ingress`, unchanged, with an `IngressClass` `nginx` of controller `k8s.io/ingress-nginx` | Served |
| Body of exactly the server's cap (63,963,136 bytes) | Reaches the backend |
| Body one byte over the cap | **Reaches the backend** (ingress-nginx answers 413 itself) |
| The same, with both buffering annotations set to `on` | 413 from Traefik |
| Backend answers 413 without reading a 64 MB or 85 MB body | The client receives the 413 (3 of 3 each) |
| Backend silent for 75 s, then answers | 200: the 3600 s read timeout is honoured |
| Request body that takes 70 s to arrive | **Cut off** (Traefik's `readTimeout` default is 60 s for the whole request) |
| `http://user:secret@host/path` | Backend receives `/path` (ingress-nginx refuses it with its own 400) |
| `//user:secret@host/path` | Backend receives `/user:secret@host/path`, also with `sanitizePath=false` |
| `/\user:secret@host/path` | Backend receives `/%5Cuser:secret@host/path` |
| `//secret@host/path`, `//user%3Asecret@host/path`, `//us%40er:secret@host/path`, `///user:secret@host/path` | The same: one leading `/`, then everything, with the literal `@` |
| `//user:sec/ret@host/path` | `/user:sec/ret@host/path`: the secret spans two path segments |
| A cluster serving through ingress-nginx: delete its manifest with `--ignore-not-found`, install Traefik | The same `Ingress` object is served, on 80 and on 443 (Traefik's default certificate) |

The body-limit result follows from Traefik's source: `buildBuffering` in `pkg/provider/kubernetes/ingress-nginx/middleware.go` (v3.8.3) returns before it applies `proxy-body-size` when request and response buffering are both off.

## Decisions

All of these are proposals for the owner. None is in force.

### 1. Traefik replaces ingress-nginx in the repository's clusters; the chart does not change

It is the only option that keeps the chart's Ingress, its defaults and operators' setups as they are, and still tests them. C is the direction the ecosystem is going, and nothing in B blocks it later.

Keeping one CI job on ingress-nginx as well was considered and rejected: it would keep an unpatched controller installed to test a path operators are told to leave.

### 2. How it is installed

The runner and `scripts/ingress.nu` install the same exact chart version (43.3.1 at the time of writing) from `https://traefik.github.io/charts` into the `traefik` namespace, and apply an `IngressClass` `nginx` with `spec.controller: k8s.io/ingress-nginx`.

| Setting | Why |
|---|---|
| `providers.kubernetesIngressNGINX.enabled=true`, `providers.kubernetesIngress.enabled=false` | One provider reads the Ingresses. |
| `ports.web.hostPort=80`, `ports.websecure.hostPort=443` | The Kind port mappings stay. |
| `service.spec.type=ClusterIP` | Required: with the chart's `LoadBalancer` default, `helm --wait` never finished on Kind. |
| `updateStrategy.type=Recreate` | One node holds the host ports, so a rolling update could not place the new pod. |
| `providers.kubernetesCRD.enabled=false`, `--skip-crds` | Nothing here uses Traefik's own resources. Not tried. |
| `resources.requests` of 100m CPU and 90Mi | Today's figures, so the preflight's totals stay. Not tried. |
| `ports.web` and `ports.websecure`: `transport.respondingTimeouts.readTimeout=3600` | Decision 6. Not tried. |
| `global.checkNewVersion=false` | The chart turns the outbound version check on by default. |

The Kind node label `ingress-ready=true` may stay; nothing reads it afterwards.

### 3. `./nlp.nu apply ingress nginx --provider kind` keeps its name

`setup` and the Jaeger and Grafana installers pass `nginx` as the class, and so do operators' own commands. The step installs Traefik and says so. If the cluster already runs ingress-nginx, both would want port 80, so the step fails, names it, prints the removal command of the Migration Plan, and changes nothing. An existing dev cluster keeps working with `npm run dev:deploy`, which installs no controller.

Renaming the class to `traefik` was rejected: it would change the chart's default and break operators' installs.

### 4. No body limit at the edge; the server's cap is the limit

With the chart's defaults Traefik passes an oversize body on. The server refuses it under the same number (`requestBodyLimitBytes`, `src/interfaces/request-limits.ts`) with 413 `PAYLOAD_TOO_LARGE`, and it stops buffering at the cap. The chart keeps rendering `proxy-body-size` for ingress-nginx and other controllers that read it.

Turning the buffering annotations on would restore the edge limit and was rejected: response buffering holds back streamed replies, and request buffering makes the edge hold up to 61 MiB a request.

### 5. The server does not record a path that may hold user info

Behind Traefik, user info after `//` or `/\` reaches the server as ordinary path text, so today's redaction (#368) keeps it: in `sanitizeRequestUrlForLogging` (`src/interfaces/rest-api.ts:83`), in the malformed-request warning (`src/interfaces/mcp.ts:968-974`) and in the trace span's path, route and name (`src/core/tracing/http-tracing.ts:61-81`). Once the slashes are collapsed, nothing tells such a path from a real one, and a user name alone may be the credential.

Proposed rule, in one helper that all of those use: a path that holds a literal `@` is recorded as the existing unparseable placeholder (`UNPARSEABLE_URL_PATH`), with no exception for any prefix. It covers every measured form, and there is no route list to match against (the MCP endpoint answers on any other path).

- **Cost:** a real path with a literal `@` is hidden from logs and traces, API paths included. A client that encodes it as `%40`, as `encodeURIComponent` does, is not affected.
- **Alternative:** change nothing and record the difference as a known limit of the #368 guarantee. Only a client that already sends a malformed target with a credential in it is exposed.

### 6. The request read timeout is raised to 3600 s

nginx's `client_body_timeout` limits the gap between two reads. Traefik's `readTimeout` limits the whole request, 60 s by default, so a large ingest over a slow link would be cut. 3600 s matches the chart's other timeouts. The documentation tells operators who switch.

### 7. Documentation

`deployment.md` states that ingress-nginx is retired and no longer tested here, shows Traefik with the settings above, and lists what differs: the edge body limit, `readTimeout`, and that other controllers ignore the chart's annotations. The write-docs skills and the testing guide install the new controller.

### 8. Tests

Written first. Unit tests stub `kubectl` and `helm` for both installers (same pinned version, settings, `IngressClass`, refusal on an ingress-nginx cluster) and cover the redaction. The integration case for #368 is rewritten for what Traefik sends. The other ingress cases are expected to hold (the over-cap case already accepts either 413), and a full mirror run is the check.

## Risks / Trade-offs

- **[Risk]** A behaviour the integration tests rely on differs beyond what was measured (malformed URLs and `Host` headers, #365; MCP streaming; rollouts) → Mitigation: the full mirror run is required before merge; a failure that needs a product change goes back to the owner.
- **[Risk]** Docker Hub's anonymous pull limit fails a CI job, since the Traefik image comes from there by default → Mitigation: the implementation preloads the image into Kind or names another published registry, and checks it in CI.
- **[Risk]** Traefik's provider changes an annotation's meaning in a later release → Mitigation: the chart version is pinned; a bump is a change with its own CI run.
- **[Risk]** Traefik stops covering the clusters' Kubernetes → Mitigation: check its requirements at each Kubernetes bump, as #608 does for the other tools.
- **[Trade-off]** An oversize body now costs a transfer to the server pod before it is refused. It reads nothing beyond the cap.
- **[Trade-off]** ingress-nginx operators keep an untested combination. The alternative is to keep testing an unpatched controller.

## Migration Plan

1. Implement in one PR: tests, then the runner, the scripts, the workflow, the redaction, the documentation and a changelog fragment.
2. Merge on a green full mirror run.
3. **Existing dev clusters need nothing.** `npm run dev:deploy` keeps using the ingress-nginx they have.
4. **To switch one, in place:**
   ```bash
   kubectl delete --ignore-not-found -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/kind/deploy.yaml
   ./nlp.nu apply ingress nginx --provider kind
   ```
   No workload or volume of the server is touched. The ingress is down between the two commands. `--ignore-not-found` is needed because the manifest's two one-off jobs remove themselves.

**Do not recreate a cluster for this.** `./nlp.nu destroy` deletes the dev cluster with its knowledge base and audit database, and the test cluster too; nothing here restores them.

**Rollback:** revert the PR. A switched cluster goes back with `helm uninstall traefik -n traefik` and the reverted `./nlp.nu apply ingress nginx --provider kind`. CI clusters are new on every run. No data, API or chart value is involved.

## Open Questions

None. The owner answered all three on 2026-12-19:

1. Option **B**, Traefik.
2. Decision 4 **yes**: the edge may stop refusing oversized bodies; the server still does.
3. Decision 5 **yes**: the server redacts request paths that hold a literal `@`.

## Implementation Notes

- One installer, `scripts/install-traefik.sh`, with `scripts/traefik-values.yaml` and `scripts/traefik-ingressclass.yaml`, is what the integration runner, `./nlp.nu apply ingress nginx --provider kind` and the test-image workflow run.
- One setting beyond Decision 2's table: `ingressClass.enabled=false`. Chart 43.3.1 would otherwise create a second, default `IngressClass` named `traefik`.
- A second one: `providers.kubernetesIngressNGINX.proxyConnectTimeout=5`, ingress-nginx's own default. Traefik's is 60 s with 3 tries, so a request that met a server pod just replaced hung for 180 s (seen in the first green run; over three rollouts 14 of 579 requests were still waiting after 25 s). With 5 s, three rollouts gave 572 answers 200 and 3 answers 504, none later than 15.1 s. `deployment.md` tells operators to set it.
- A third: `--providers.providersthrottleduration=100ms`. Traefik applies configuration changes at most every 2 s, so after a server rollout it could hold only the old pod, and every retry went there: the first mirror run failed in `plugin-tls.test.ts` with a 504 on the request after `helm upgrade`. Measured on Kind over six rollouts, with 30 requests in the 3 s after each `rollout status`: at 2 s, 17 of 180 failed and 59 took over 4 s; at 100 ms, 3 answered 502 at once and 2 took 5 s. The window is shorter, not closed, so `plugin-tls.test.ts` also waits for the ingress to serve after its upgrades, as the other rollout tests do.
- Traefik merges repeated slashes, so `GET //` (issue #365) reaches the server as `/`. The integration case expects that; the server's answer to `//` is unchanged and covered by its unit tests.
- The image is `ghcr.io/traefik/traefik`, not the chart's Docker Hub default, so no CI job meets Docker Hub's anonymous pull limit for it.
- Decision 5 covers every text the server records a path in, the MCP span name included, and the whole logged text, a fragment included. Route parameters and handler identifiers are unchanged: they are not request-targets.
- Traefik adds `X-Forwarded-*` and `X-Real-IP` to what the server receives, and no header that holds the path as the client sent it (read with an echo pod behind an Ingress of class `nginx`).
- The settings marked "Not tried" in Decision 2 ran on Kind (Kubernetes 1.36.1). With `readTimeout` and `proxy-read-timeout` put back to 60 s, both slow-transfer integration cases failed at 60 s.
- Migration Plan, run on Kind: on a cluster with ingress-nginx the new step refused and changed nothing; the two commands switched it; `helm uninstall traefik -n traefik` and the pinned ingress-nginx manifest switched it back. The server's `/healthz` answered 200 after each.
- Known limit: in `//user:pass?word@host/path`, which is not user info to a URL parser because of the `?`, Traefik forwards `/user:pass?word@host/path`, and the server records `/user:pass?<redacted>`.
