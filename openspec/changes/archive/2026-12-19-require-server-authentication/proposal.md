## Why

On `main` at `62383844`, a server with `NLP_MS_AUTH_TOKEN` unset or empty serves every request unauthenticated: the check
runs only when the variable is set (`src/interfaces/mcp.ts:918`), and the chart reads it from an `optional` Secret key
(`charts/templates/deployment.yaml:466-471`), so a missing key starts the pod open and says nothing. That includes
`dispatchIntent` and the `/intentManagement/v5/*` proxy, which use the service's own IC-MS and ID-MS credentials
(GitHub issue #806). The authentication guide says the token is required.

Owner decision of 2026-12-19, recorded on #806: with no token the server refuses every request that needs authentication,
unless `NLP_MS_AUTH_DISABLED=true` is set, as the agentic-tools plugin does (#619). This is design decision D9 of the
accepted per-caller authentication design, built as its own change.

## What Changes

- **BREAKING:** with `NLP_MS_AUTH_TOKEN` unset or empty, every REST and MCP request that needs authentication is answered
  401 `UNAUTHORIZED`. Public routes stay public: `GET /healthz`, `OPTIONS`, and `GET`/`HEAD` of the OpenAPI document.
- A new server setting `NLP_MS_AUTH_DISABLED`: exactly `true` serves without authentication, only when no token is set. A
  configured token is enforced whatever the switch says.
- The server writes its authentication mode to the log at start: an error when it refuses everything, a warning when
  authentication is off.
- A new chart value `auth.enabled` (default `true`). `false` sets `NLP_MS_AUTH_DISABLED=true` and renders no
  `NLP_MS_AUTH_TOKEN`.
- Dev setup: `test:integration:server` refuses to start without a token or the switch; `nlp.nu apply nlp-ms` refuses a blank
  `--auth-token`; the benchmark script and the deprecated compose file pass the switch.
- Test harness: the unit-test server helper switches authentication off explicitly.

Not breaking for MCP tool schemas or REST paths and shapes.

## Capabilities

### New Capabilities

- `server-authentication`: when the server requires a bearer token, what it does when none is configured, and how an operator
  switches authentication off.

### Modified Capabilities

- `server-horizontal-scaling`: the follow-up MCP requirement described "authentication not configured" as open.

## Impact

- `src/interfaces/bearer-auth.ts`, `src/interfaces/mcp.ts`.
- `charts/values.yaml`, `charts/templates/deployment.yaml`, `charts/templates/_helpers.tpl`, `charts/templates/NOTES.txt`.
- `scripts/nlp-ms.nu`, `scripts/bench-mcp-stateless-fallback.ts`, `tests/integration/infrastructure/start-local-server.sh`,
  `docker-compose-nlp-ms.yaml`.
- A deployment that runs without a token, on purpose or by mistake, stops serving after the upgrade until it sets a token or
  switches authentication off.
