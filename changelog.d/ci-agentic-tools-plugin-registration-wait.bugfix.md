## Fix Integration Test Race Against agentic-tools Plugin Registration

The `knowledge-rest-api` integration test batch could fail every test with `"Plugin 'agentic-tools' is not available"` right after a fresh cluster setup, even though both the `nlp-ms` and `agentic-tools` Deployments reported ready.

A Kubernetes Deployment being "ready" only means its pod passed its own readiness probe — it doesn't guarantee the `nlp-ms` server has actually discovered/registered the `agentic-tools` plugin over the network yet, which can lag slightly right after a fresh install. `nlp-ms` does one fast initial discovery attempt at startup, then falls back to a 30-second background retry; tests that start within that window would hit "not available." The test setup script now polls `GET /api/v1/version` (which already reports the server's real plugin-discovery state) until the plugin is actually registered, instead of only trusting Deployment-level readiness.
