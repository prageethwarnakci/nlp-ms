## Why

The CloudNativePG operator is installed from its Helm chart with no `--version` in three places, so a fresh cluster gets whatever chart CNPG released last, and the audit Postgres image (the operator's default, because `postgres.imageName` is empty) changes with it (GitHub #664, severity low). It came up while diagnosing #662: the Postgres image of a fresh dev cluster is 277 MB (`ghcr.io/cloudnative-pg/postgresql:19.0-system-trixie`, chart `cloudnative-pg-0.30.0`, operator 1.31.0), and how long it takes to pull decides whether the audit Postgres is ready before the migrate hook gives up. Nothing in this repository fixes which operator, and so which image, a cluster gets.

On `main` at a9bc9c1a:

- `scripts/cnpg.nu:9`, `scripts/deploy-dev-complete.sh:510` and `tests/integration/infrastructure/run-integration-tests.sh:1738` run `helm upgrade --install cnpg cloudnative-pg --repo https://cloudnative-pg.github.io/charts --namespace cnpg-system --create-namespace ...` with no `--version`. Helm then uses the newest chart (<https://helm.sh/docs/helm/helm_install/>: "If this is not specified, the latest version is used"), also on a cluster that already has the operator, which `upgrade --install` moves to the newest release.
- `charts/templates/postgres-cluster.yaml:5-6` names no Postgres image ("CNPG's own official Postgres image unless postgres.imageName overrides it"), and `charts/values.yaml:477` leaves `imageName` empty.
- The integration runner already pins every other chart it installs: Kyverno `--version 3.8.2` (`:1774-1775`), Prometheus `29.20.1` (`:2020`) and the Prometheus MCP server `1.0.0` (`:2037`), and says why at `:244-248`: an upstream release must not "silently invalidate the figures below". The same comment counts the CNPG operator at zero requests "by design" (`:249-253`), a figure checked against whichever chart was newest on 2026-08-02, and CNPG is the chart there that is not pinned.
- The comment at `scripts/deploy-dev-complete.sh:490-504` forbids a pinned raw manifest, because a stale CNPG 1.20.0 manifest created a second operator that fought the Helm-installed one (2026-07-18). That is a rule about manifests and about the Helm release name. A pinned version of the same release `cnpg` in `cnpg-system` creates no second operator.

## What Changes

- The three install calls get `--version 0.30.0`, and a dated comment at each in the style of `run-integration-tests.sh:1766-1773`: where the number came from (`helm show chart` and `helm search repo` of 2026-12-13: chart 0.30.0, appVersion 1.31.0, the newest in the repository and the one the dev cluster already runs), and that it freezes the version and upgrades nothing.
- A new unit test, `tests/unit/scripts/cnpg-operator-pin.test.ts`, reads the three files and fails when an install call has no `--version`, when the version is not an exact `MAJOR.MINOR.PATCH` (a range such as `^0.30` or `0.x` is refused), or when the three disagree. A bump of one site that forgets another fails here.
- The comment at `scripts/deploy-dev-complete.sh:490-504` gets one sentence: the install is pinned to a chart version of the same Helm release, which the rule against manifests does not forbid.
- `docs/dev/dev-environment.md` gets a short section: where the pin is, how to bump it (look up the newest with `helm search repo`, change all three, run the test), and that a bump can change the default Postgres image and its size.
- Not breaking: no MCP tool schema, REST shape or chart value changes. Changelog fragment type `misc`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This is tooling: it changes which version a dev and integration script installs, not what the product does, so the change sets `skip_specs: true`.

## Impact

- `scripts/cnpg.nu`, `scripts/deploy-dev-complete.sh`, `tests/integration/infrastructure/run-integration-tests.sh`: one flag and one comment each.
- `tests/unit/scripts/cnpg-operator-pin.test.ts` (new), `docs/dev/dev-environment.md`, `changelog.d/664-pin-cnpg-operator-chart-version.misc.md`.
- Runtime: a new cluster installs operator 1.31.0 on every run instead of the newest. A cluster whose operator is newer than the pin is moved back to 0.30.0 by the next run of these scripts; today none can be, because 0.30.0 is the newest chart.
- Not covered: the other charts `scripts/*.nu` install (`crossplane.nu:54`, `kyverno.nu:11`, `ingress.nu`, `jaeger.nu`, `atlas.nu`, `grafana-stack.nu`) were not checked for pins, and none of them chooses a database image. `deploy-dev-complete.sh:649` installs this repository's own chart from the working tree.
