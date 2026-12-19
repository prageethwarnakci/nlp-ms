## 0. Owner decisions

- [x] 0.1 The owner answered the nine questions in `design.md`, "Decisions the owner made": all as recommended (2026-12-19). #806 (decision 7) and the default refusal of proxy writes (#805) are done and are not tasks here.

One PR per group. Group 1 comes first; groups 2, 3 and 4 need only group 1 and not each other. In each group, tests are written first and fail, then the code, then `docs/` and a `changelog.d/` fragment in the same PR. Run only the group's own tests.

## 1. Base: callers, identity, audit (all three issues need it)

- [x] 1.1 Unit tests: the callers file rules (one test per refusal, the missing shared token and the empty variable included), the token match, the shared token settings, the changed-file warning, the shared token switched off, a callers file with `NLP_MS_AUTH_DISABLED=true` and no token, single-token mode unchanged, no hash or token in any message.
- [x] 1.2 Unit tests: the authorisation table has an entry for every registered REST route and MCP tool and operation; an unlisted one and a missing identity are refused in per-caller mode.
- [x] 1.3 Integration tests: two named callers and the shared token over REST and MCP, each reading its own identity from `version`; 401 for an unknown token. They run in a suite of their own that upgrades the shared release to per-caller mode, gives the shared token every role so other suites keep working, and restores the release afterwards, as `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts` does for replicas.
- [x] 1.4 Load the callers file at startup; extend `UserIdentity` with `roles`; match named tokens beside the shared token (`src/interfaces/bearer-auth.ts`, `request-context.ts`, `mcp.ts`). `authMode` needs no new case: per-caller mode always has a token.
- [x] 1.5 Add the authorisation table, every entry `any`, with the checks in `dispatchRoute` and in the MCP tool wrapper.
- [x] 1.6 Migration 006 (`caller_id` on `resolutions` and `dispatches`), the audit writers with the one retry on SQLSTATE 42703 inside the guarded write and its warning (unit tests for both), and `callerId` on the override log line.
- [x] 1.7 Chart: `callerAuth.*`, the Secret mount, the render refusals (those for `extraEnv` and `auth.enabled: false` included) and their render tests.
- [x] 1.8 Docs: authentication page (tokens and their hashes, the three role names, switching on, the restart after every change and the reloader note, rollback), `SECURITY.md`.
- [x] 1.9 At sync, correct the Purpose of `openspec/specs/server-authentication/spec.md`, which says every request that is not public needs the one bearer token.

## 2. #405: override and proxy writes

- [x] 2.1 Unit tests: override refused without the role (ready, not ready, dry run, with an approver's token) and accepted with it, each with its audit row; an approver's token without `override` refused with nothing spent; every proxy write route, and a proxy `GET` with the `PATCH` override header, refused without `proxy-writer` with proxy writes on and off; a caller with the role refused with `PROXY_WRITES_DISABLED` while they are off.
- [x] 2.2 Integration tests over REST: one accepted and one refused override, checking the audit row's `caller_id` and that nothing reached the stub; one refused and one accepted proxy write, on a release with proxy writes on (the integration runner already sets `intent.dispatch.allowProxyWrites=true`).
- [x] 2.3 The role check in `src/tools/dispatch-intent.ts`; the proxy write rule in `dispatchRoute`, by the method sent upstream; wherever a test or script writes through the proxy as a named caller, turn proxy writes on and grant `proxy-writer`; a changelog fragment marked breaking.

## 3. #436: sessions belong to their caller

- [x] 3.1 Unit tests: sign and verify; held and not-held sessions for the owner and another caller; no request id claimed by a refused caller; ids unchanged outside per-caller mode.
- [x] 3.2 Integration tests: the same over MCP on one replica and on two; a client starts a new session after the key changes.
- [x] 3.3 Signed ids and the owner check in `src/interfaces/mcp.ts`; the key derived from `DISPATCH_TOKEN_SECRET`, the start-up refusal and the chart's replica rule.
- [x] 3.4 At sync, correct the Purpose of `openspec/specs/mcp-session-handling/spec.md`, which says binding is not part of it.

## 4. #431: knowledge base writes

- [x] 4.1 Unit tests: every write operation and route refused without `knowledge-writer`, with nothing chunked, embedded, stored, deleted or submitted; reads open.
- [x] 4.2 Integration tests: a refused and an accepted ingest over REST and MCP; a refused catalogue ingest by a caller who can still dispatch.
- [x] 4.3 The write entries in the table, the caller on the write log lines, the role in the knowledge base docs, removal of the stale `enforceKnowledgeAccess` text (`docs/knowledge-restful-api.md`, the comment in `src/interfaces/rest-api.ts`), and a changelog fragment marked breaking.
