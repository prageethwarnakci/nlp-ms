## Why

The repository's own clusters install the ingress-nginx controller, which is retired: `kubernetes/ingress-nginx` is archived, `controller-v1.15.1` (2026-03-19) is its last release, and the [retirement announcement](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) says there will be no further releases, bugfixes or security updates. Its [README](https://github.com/kubernetes/ingress-nginx#supported-versions-table) lists `v1.15.1` as tested on Kubernetes 1.31 to 1.35, while every new cluster here runs 1.36.1 (GitHub #608).

## What Changes

Proposed, and not to be implemented before the owner approves the decision in `design.md`:

- The integration runner, `./nlp.nu setup` and the Qdrant test-image workflow install **Traefik** (pinned Helm chart) instead of ingress-nginx, with Traefik's ingress-nginx provider switched on.
- The product chart is unchanged: `ingress.className` stays `nginx` and its `nginx.ingress.kubernetes.io/*` annotations stay. Traefik reads all five.
- An existing dev cluster keeps working and can be switched in place; none has to be recreated, which would lose its data.
- The documentation tells operators that ingress-nginx is retired, that the repository no longer tests against it, and what is different on Traefik.
- **The edge no longer refuses an oversize body** with the chart's default annotations. The server still refuses it, with its own 413.

Not changed: Helm, Kyverno (both decided or delivered separately on #608), the Gateway API templates, any MCP tool schema or REST shape.

## Capabilities

### New Capabilities

- `dev-cluster-ingress`: which ingress controller the repository installs in its dev and test clusters, and what the chart's Ingress can rely on there.

### Modified Capabilities

- `request-input-limits`: the chart still renders the body-limit annotation; whether the edge enforces it depends on the controller, and the server's cap is what holds everywhere.

## Impact

`tests/integration/infrastructure/run-integration-tests.sh`, `scripts/ingress.nu`, `nlp.nu`, `.github/workflows/build-qdrant-test-image.yml`, the integration and unit tests that pin ingress-nginx behaviour, the documentation, and one changelog fragment. One small server change to what logs and traces record of a request path (`design.md`, Decision 5). One new dependency of the dev and test clusters: the Traefik chart and image. Issue #608 stays open for Helm.
