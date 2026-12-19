## Why

`tests/integration/infrastructure/kind-test.yaml` maps the control-plane container ports 3000, 16686 and 4318 to the host ports 3100, 16686 and 4318, on `0.0.0.0`, for as long as the cluster lives. Nothing listens behind any of them: the stubs sit behind ClusterIP Services, the Jaeger pod the runner can deploy has no `hostPort` and no `hostNetwork`, CI sets `SKIP_JAEGER`, and no test or script uses those host ports. They still reserve the ports, so `kind create cluster` fails beside a local Jaeger started as `docs/ai-engine/operations/observability.md` describes (GitHub #655).

## What Changes

- The three mappings leave `kind-test.yaml`. The 80 and 443 mappings (host ports 8180 and 8443) stay.
- The settings `NLP_MS_TEST_API_PORT`, `NLP_MS_TEST_JAEGER_PORT` and `NLP_MS_TEST_OTLP_PORT`, added for those host ports (#615), are removed. A value left in a shell or in `.env` is not read, and `--print-cluster-identity` no longer prints the three lines.
- Not breaking for a published contract: this is test tooling.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `integration-test-cluster-identity`: two host ports instead of five, and no mapping without a service behind it.

## Impact

- `tests/integration/infrastructure/kind-test.yaml`, `cluster-identity.sh`, the header of `run-integration-tests.sh`, their unit tests, `docs/dev/integration-testing-guide.md`, `tests/integration/README.md`.
- `.github/workflows/build-qdrant-test-image.yml` creates a cluster from the same file and overrides only its name. It reaches Qdrant through `kubectl`, not through a mapped port, so it needs no change.
