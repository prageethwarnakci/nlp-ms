## 1. Integration tests first (tester; CI runs them)

- [x] 1.1 In `tests/integration/interfaces/knowledge-rest-api.test.ts`, change the edge-413 case (`:168-180`) to expect the server's 400 `INVALID_CONTENT` with `details.maxLength` for content one character over the maximum, and add a lightweight at-limit case (maximum ASCII content, invalid `uri`) expecting 400 `INVALID_URI_FORMAT`; verify with `npm run typecheck:tests`
- [x] 1.2 Add the ingress-at-cap cases (design D6): a hand-built body of exactly 63,963,136 bytes (maximum content as `\uXXXX` escapes, invalid `uri`, metadata padding) expecting the server's 400 `INVALID_URI_FORMAT`, and the same body plus one byte expecting 413; verify with `npm run typecheck:tests`
- [x] 1.3 Add REST knowledge search (`GET /api/v1/knowledge?q=`) and ask (`POST /api/v1/nlp/queries`) cases at 2,000 characters (no `QUERY_TOO_LONG`) and 2,001 (400 `QUERY_TOO_LONG`); verify with `npm run typecheck:tests`
- [x] 1.4 Add REST resolution (`POST /api/v1/nlp/resolutions`) and dispatch (`POST /api/v1/nlp/dispatches`) cases with a 256-character `sessionId` (handled as today) and a 257-character one (`SESSION_ID_TOO_LONG`, no `sessionId` echoed); verify with `npm run typecheck:tests` and `scripts/audit-integration-test-coverage.sh`
- [x] 1.5 Commit the integration tests on their own; the branch is pushed and CI is dispatched on it (`workflow_dispatch`) before the implementation is committed, recording the RED run (orchestrator/releaser)

## 2. Shared limits (coder; unit tests first)

- [x] 2.1 Write failing unit tests in `tests/unit/interfaces/request-limits.test.ts` for the shared content-length check (min after trim, max as received, at and one past each, env overrides) and the `MAX_SESSION_ID_LENGTH` / `MAX_KNOWLEDGE_QUERY_LENGTH` constants; confirm RED with `npm run test:unit -- request-limits`
- [x] 2.2 Implement the check and constants in `src/interfaces/request-limits.ts` (design D1, D4, D5); confirm GREEN with the same command
- [x] 2.3 Switch the REST ingest (`src/interfaces/rest-api.ts:1368-1391`) to the shared check with identical status, code, message and details; verify the existing `request-input-limits-http` INVALID_CONTENT cases still pass

## 3. Handlers (coder; unit tests first)

- [x] 3.1 MCP ingest: failing unit tests (over max, at max, under min, at min) then the check in `handleIngestOperation` returning `INVALID_CONTENT` before any plugin call or job enqueue; verify with the targeted manage-knowledge unit test
- [x] 3.2 resolveIntent `sessionId`: failing unit tests (256 ok and echoed, 257 refused with no echo/AI/search/audit/log of its text, both-too-long carries both errors, output schema passes) then the check beside `INTENT_TOO_LONG`; verify with the targeted intent-resolution unit test
- [x] 3.3 dispatchIntent `sessionId`: failing unit tests (256 ok; 257 gives `SESSION_ID_TOO_LONG` without `sessionId` and nothing dispatched; 257 with a non-boolean `dryRun`, and with a non-boolean `override`, still gives `SESSION_ID_TOO_LONG` with no echo) then the check as the first input validation; verify with `npm run test:unit -- dispatch-intent-input-validation`
- [x] 3.4 askQueries `query`: failing unit tests (2,000 ok, 2,001 `QUERY_TOO_LONG` with details, no AI/search) then the check after the empty-query check; verify with `npm run test:unit -- knowledge-ask`
- [x] 3.5 manageKnowledge search `query`: failing unit tests then the check after the missing-query check, and REST `handleKnowledgeSearch` mapping `QUERY_TOO_LONG` to 400; verify with the targeted manage-knowledge search unit test
- [x] 3.6 Extend `tests/unit/interfaces/request-input-limits-http.test.ts` with MCP-and-REST cases for each limit at and one above (MCP ingest, ask, search with both `q` and `query`, resolve, dispatch including the combined-invalid case); verify with `npm run test:unit -- request-input-limits-http`
- [x] 3.7 Confirm the MCP input schemas are unchanged: the existing schema-shape tests pass with no edit (`npm run test:unit -- schema-shape intent-length`)
- [x] 3.8 Document the limits in the OpenAPI route schemas in `src/interfaces/routes/index.ts` after confirming they are documentation-only (design D3): `query` on queries, `sessionId` on resolutions, `q` and `query` on search, and the dispatches body as an open object with a bounded optional `sessionId`; check whether a test compares `schema/openapi.json` and regenerate it with the repo's script only if one does; verify with `npm run build` and the targeted openapi unit test if one exists

## 4. Chart (coder; unit test first)

- [x] 4.1 Write a failing `tests/unit/helm/ingress-body-size.test.ts` (design D6: default `63963136` and env `"10485760"`; values-file `20000000` gives `121048576` and env `"20000000"`; max not above min, `"10m"`, `0`, negative, fractional and an invalid min each give `63963136`; `2000000000000` fails rendering; `ingress.annotations` and global `annotations` overrides each win); confirm RED with `npm run test:unit -- ingress-body-size`
- [x] 4.2 Add `charts/templates/_input-limits.tpl` (env rendering and effective maximum), use it in `charts/templates/deployment.yaml`'s two content-limit env lines and in `charts/templates/ingress.yaml`, remove the `"10m"` default from `charts/values.yaml` and rewrite both comments (design D2), touching no other chart line; confirm GREEN and that every other `tests/unit/helm/` file still passes

## 5. Docs and changelog

- [x] 5.1 Changelog fragment `changelog.d/345-bound-mcp-ingest-session-and-query-length.bugfix.md` naming each new limit, the MCP ingest minimum as a behavior change, the ingress change, and the env rendering fix (coder)
- [x] 5.2 Document the limits and their errors in `docs/nlp-natural-language-guide.md` (sessionId), the knowledge REST docs (`docs/knowledge-restful-api.md`, `docs/KNOWLEDGE_QUICK_REFERENCE.md`: query limit, MCP ingest rule) and `docs/analysis/deployment-configuration.md` (derived ingress limit, env rendering) (documenter)

## 6. Verification

- [x] 6.1 `npm run build` and `npm run lint` pass; `openspec validate bound-mcp-ingest-session-and-query-length --strict` passes
- [x] 6.2 CI on the PR: the integration tests from group 1 pass through the real ingress (PR #364 merged as da4c636f with all 20 checks passed, the integration jobs among them.)

## 7. Audit follow-ups (design D7)

- [x] 7.1 Narrow the OpenAPI auth exemption in `src/interfaces/mcp.ts` to GET/HEAD: failing unit test first (auth enabled; unauthenticated POST `/api/v1/openapi` with a large declared Content-Length gets 401 and its body is not read; GET `/api/v1/openapi` without a token still served); verify with the targeted unit test
- [x] 7.2 Refuse a present non-string, non-null `sessionId` (resolveIntent `SESSION_ID_INVALID`, dispatchIntent `INVALID_INPUT`, checked first, no echo/log/audit): failing unit tests over REST first (array and object; null still accepted); verify with the targeted resolve/dispatch and request-input-limits-http tests
- [x] 7.3 Treat a `null` or empty `proxy-body-size` override as unset in `charts/templates/ingress.yaml`: failing case in `tests/unit/helm/ingress-body-size.test.ts` first; verify with `npm run test:unit -- ingress-body-size`
- [x] 7.4 Exempt only the normalized OpenAPI route from authentication (design D7 H1): failing unit tests first with auth enabled and no token (GET with `..` and `%2e%2e` dot segments resolving to another route gets 401 and its handler does not run; `GET /api/v1/openapiX` gets 401; `GET /api/v1/openapi` and `/api/v1/openapi?x=1` still served), then compute the pathname once as the router does and use it for both the exemption and `isApiRequest`; verify with `npm run test:unit -- openapi-auth-exemption`
- [x] 7.5 Integration case through the real ingress: an unauthenticated GET with dot segments from the OpenAPI prefix to another route gets 401 (tester); verify with `npm run typecheck:tests`

## 8. PR Cross-Agent Review follow-ups (design D8)

- [x] 8.1 CR-001: failing unit tests first. A `withToolTracing` test covers `traceInput` and the 65,536-character cap. Transport-level tests use a recording span exporter and cover, on both REST and MCP: a refused `sessionId` (257 characters; array or object over REST), a refused `query` (2,001) and a refused `intent`, each traced as a marker with no part of its value; and at-limit values traced unchanged. Then implement `traceInput` and the cap in `src/core/tracing/tool-tracing.ts`, `toolInputForTrace` in `src/interfaces/request-limits.ts`, and use it in both registrations in `src/interfaces/mcp.ts`. Verify with the targeted unit tests.
- [x] 8.2 CR-002: failing cases first in `tests/unit/helm/ingress-body-size.test.ts`: an over-bound maximum with an explicit local override, and with an explicit global override, each fails rendering. Then evaluate the bound unconditionally when the ingress is enabled. Verify with `npm run test:unit -- ingress-body-size`.
- [x] 8.3 Changelog fragment and `docs/analysis/tracing-and-telemetry.md` (`gen_ai.tool.input` is no longer "the full JSON-serialized args") updated.
