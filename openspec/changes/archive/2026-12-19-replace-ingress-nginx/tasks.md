# Tasks

The owner answered the open questions in `design.md` on 2026-12-19 (option B), which this list assumes.

## 1. Tests first

- [x] 1.1 Unit tests with stubbed `kubectl` and `helm`: both installers install the same pinned Traefik chart with the settings of Decision 2 and create the `nginx` IngressClass
- [x] 1.2 Unit test: `apply ingress nginx` on a cluster that runs ingress-nginx fails and changes nothing
- [x] 1.3 Unit tests for the redaction rule of Decision 5 in log lines and spans: every form of the spec's scenarios, and the paths that must stay unchanged
- [x] 1.4 Rewrite `request-url-userinfo-logs.test.ts` for what Traefik sends, with the spec's user-info forms sent through the real ingress; add the slow-upload and over-cap cases that the spec names and no test covers

## 2. Installers

- [x] 2.1 Runner: install Traefik and the IngressClass; remove the ingress-nginx webhook wait, its unit test and the stub's refusal message
- [x] 2.2 `scripts/ingress.nu`: the `nginx` class on Kind installs Traefik and refuses an ingress-nginx cluster
- [x] 2.3 `.github/workflows/build-qdrant-test-image.yml`: install the same controller
- [x] 2.4 Decide where the Traefik image comes from in CI (preload or another registry)

## 3. Server

- [x] 3.1 One helper applies Decision 5 to `sanitizeRequestUrlForLogging`, the malformed-request warning and the trace span

## 4. Documentation

- [x] 4.1 `deployment.md`, `deployment-configuration.md`, `integration-testing-guide.md`, the two write-docs skills, and the in-place switch of the Migration Plan in `dev-environment.md`
- [x] 4.2 Changelog fragment

## 5. Check

- [x] 5.1 A full mirror run is green (PR 827, run 50456370710)
- [x] 5.2 `./nlp.nu setup` on a new cluster serves the server, Jaeger and Grafana. Checked by its steps, not by `setup` itself, which creates the cluster `nlp-ms-dev` that this work was not to create: on a test cluster, `apply ingress nginx`, `apply jaeger` and `apply grafana-stack` served all three through Traefik
