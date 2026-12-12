## Why

The `integration-test (version)` CI job fails intermittently with the same diff (the `version` tool reports `vectorDBHealthy: false`, `collectionAccessible: false`, `systemReady: false` and `overall: "degraded"`), and its cause is still unknown. The first real evidence, the pod log captured by the new failing-job artifact (CI run 45510168368), shows 5 `version` requests; four reported the capability system ready, and one of three concurrent requests reported it not ready while the same request's other probe said the vector DB was connected. Reading the code shows the failure is invisible by construction: `BaseVectorService.healthCheck()` (`src/core/base-vector-service.ts:152-165`) wraps its one plugin call in a bare `catch { return false; }`, so any error, whether a transport failure to the plugin or an error the plugin reports, becomes `false` with no log line at any level, and `getCapabilityStatus` (`src/tools/version.ts:420`) then returns the "not ready" shape with no `error` field. The next failure would be just as unexplainable.

## What Changes

- `healthCheck()` logs the swallowed failure at WARN before returning `false`: the collection name, the error's name and code, and a **bounded, single-line, redacted** message (at most 200 characters in total, truncation marker included; URL credentials and query strings, bearer tokens and `token=`/`password=`-style pairs replaced), produced by a small, separately tested helper. Plugin and HTTP error texts can contain a whole response body, so only a bounded, redacted excerpt is logged (for an HTTP failure of the plugin that excerpt is the start of the response body, deliberately: it is the diagnostic), never the whole text.
- Repeated failures with the same logged diagnostic (the collection, the error name, the error code and the sanitised, truncated message) are **de-duplicated**: that diagnostic is logged at most once per 60 seconds, and the next line says how many were suppressed; a change in any of the four logs at once. The CI runner polls `/api/v1/version` every 2 seconds while waiting for readiness, so without this a failing probe would WARN on every poll.
- The return value, the `version` response shape, the status semantics and every other caller are unchanged.
- Tests first: unit cases for the log, the helper and the de-duplication, and a boundary test that runs the real `PluginClient` against an in-process stub plugin server (HTTP 500 with a secret-looking body, a tool-level error, a dropped socket) so the real error texts reach the real `healthCheck()`.
- A short note in `docs/troubleshooting.md` and a changelog fragment.
- No change to `collectionExists()` (it has no production caller today), to the `!isPluginInitialized()` early return, to the `version` response shape, or to any retry behaviour.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None: observability only. The change sets `skip_specs: true`.

## Impact

- `src/core/base-vector-service.ts` (a module-level logger, the de-duplication state and one `warn` call), a new `src/core/safe-error-text.ts` (the helper), tests under `tests/unit/core/`, `docs/troubleshooting.md`, a changelog fragment.
- All four production subclasses of `BaseVectorService` (Capability, Pattern, Policy, Resource vector services) inherit the log line; none overrides `healthCheck()`, and its only caller is `getCapabilityStatus` (`src/tools/version.ts:420`).
- Log volume: one WARN per distinct logged diagnostic per minute at most, instead of one per request.
- Not in scope: finding why the probe fails (the leading hypothesis is a stale keep-alive socket between the plugin and Qdrant, unverified); making the probe retry; adding an `error` field to the `version` response.
