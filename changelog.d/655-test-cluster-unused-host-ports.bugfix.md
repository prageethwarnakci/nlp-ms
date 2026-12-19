The integration test cluster no longer reserves the host ports 3100, 16686 and 4318 (GitHub #655).

`tests/integration/infrastructure/kind-test.yaml` mapped them to container ports with nothing listening behind them, so `kind create cluster` failed while a local Jaeger held 16686 and 4318. Only the ingress ports 8180 and 8443 are mapped now. The settings `NLP_MS_TEST_API_PORT`, `NLP_MS_TEST_JAEGER_PORT` and `NLP_MS_TEST_OTLP_PORT` are gone with the mappings; a value left in a shell or in `.env` is ignored.
