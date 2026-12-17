## Why

The `agentic-tools` plugin collected every chunk of a `POST /execute` body into memory before parsing it, with no limit (GitHub issue #643). Since #619 only a caller with a token gets that far, but one such caller could exhaust the pod's memory and take down the vector and kubectl tools for every workload. The server had the same defect, fixed by #318.

## What Changes

- A body over a limit is answered 413 with `Connection: close`, from its declared `Content-Length` before any of it is read, else as soon as the bytes read cross the limit. `Expect: 100-continue` with a declared length over the limit gets no `100 Continue`. Authentication is checked first.
- The limit is `AGENTIC_TOOLS_MAX_BODY_BYTES` on the plugin, 65,011,712 bytes by default. The chart sets it to the server's body cap plus 1 MiB for the configured `knowledge.validation.maxContentLength`, never below the default.

## Capabilities

### New Capabilities

- `plugin-execute-body-limit`: the size limit of the body of the plugin's `POST /execute`.

### Modified Capabilities

None. `plugin-execute-authentication` is unchanged: the 401 still comes before anything of the body is read.

## Impact

- Code: `packages/agentic-tools/src/server.ts`, `src/index.ts`; `charts/templates/plugin-deployment.yaml`, `_input-limits.tpl`.
- Callers: every call the server makes by default fits. `POST /execute` gains a 413 answer for a body over the limit. No MCP tool schema and no REST path or response shape changes.
- Human design gate: does not apply. The issue states the expected behaviour and leaves no choice to a human; the security model (who is authenticated and trusted) is unchanged; the change hardens the existing route.
- Tests: `packages/agentic-tools/tests/unit/server-body-limit.test.ts`, `tests/unit/helm/plugin-body-limit.test.ts`, `tests/integration/tools/plugin-body-limit.test.ts`.
