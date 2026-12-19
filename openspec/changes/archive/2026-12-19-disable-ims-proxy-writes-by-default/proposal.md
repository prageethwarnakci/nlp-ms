## Why

On `main` at `5b41dbab`, `PUT`, `POST` and `DELETE` under `/intentManagement/v5/*` are forwarded to IC-MS or ID-MS with the
service's own bearer token (`src/interfaces/rest-api.ts:505-516`, `:2372-2420`). Such a write has no signed verdict, no
confirmation token, no override rule and no `dispatches` audit row, so any holder of the shared token can create, replace,
patch or delete intents and specifications that `dispatchIntent` would gate (GitHub issue #805). The routes were added for
integration test state verification (`src/interfaces/routes/index.ts:447`) and ship in every deployment that configures the
IC-MS or ID-MS URL, which dispatch needs.

Owner decision of 2026-12-19, recorded on #805: proxy writes are off unless an operator turns them on.

## What Changes

- **BREAKING:** every write through the proxy (`PUT`, `POST`, `DELETE`, and a `GET` route asked to send `PATCH` with
  `X-HTTP-Method-Override`) is refused with 403 `PROXY_WRITES_DISABLED` by default, and nothing is sent upstream.
- A new server setting `IMS_PROXY_WRITES_ENABLED`, and the chart value `intent.dispatch.allowProxyWrites` (default `false`)
  that sets it, turn the writes back on.
- The proxy `GET`s are unchanged.
- The integration test runner sets the chart value, so the tests that write through the proxy keep working.

Not breaking for MCP: no tool schema changes.

## Capabilities

### New Capabilities

- `ims-proxy-writes`: when the `/intentManagement/v5` proxy forwards a write to IC-MS or ID-MS.

### Modified Capabilities

(none)

## Impact

- `src/interfaces/rest-api.ts` (the proxy handler), `src/interfaces/routes/index.ts` (route descriptions for OpenAPI).
- `charts/values.yaml`, `charts/templates/deployment.yaml`.
- `tests/integration/infrastructure/run-integration-tests.sh` (test cluster only).
- Operators whose clients write through the proxy must set the chart value, or move to `POST /api/v1/nlp/dispatches`.
