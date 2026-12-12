## 1. Unit tests first (red), coder

- [x] 1.1 `tests/unit/interfaces/mcp-session-limits.test.ts`: the pure helpers of `src/interfaces/mcp-session-limits.ts` (`shortSessionRef`, `maxSessionsFromEnv`, `requestIdsOf`) with their negatives (empty, zero, negative, `10k`, `1e3`, float, whitespace; notifications and responses carry no request id; non-string, non-number ids; a batch with a repeat). Confirm RED with `npm run test:unit -- mcp-session-limits`
- [x] 1.2 `tests/unit/interfaces/mcp-session-hardening.test.ts`: a real `MCPServer` on a loopback port, driven over HTTP: no full session id in any logger call at any level while `sessionRef` is present and stable (D1); a duplicate in-flight id is refused with 400 and the owner's request completes (D2), a different id, an id reused after completion, an id on another session, a batch repeat and an id whose connection dropped (held until the session ends, CR-001) and a cancelled request's id behave as specified; the cap refuses the N+1th `initialize` with 503 and keeps the others working, a `DELETE` and a reaped session free a slot, concurrent initializations do not pass the cap, the default does not refuse (D3); the unused-session reaping (D4); `heldSessions` in the lines (D5). Confirm RED with `npm run test:unit -- mcp-session-hardening`
- [x] 1.3 `tests/unit/helm/mcp-max-sessions.test.ts`: `MCP_MAX_SESSIONS` renders with the default `10000` and with `--set mcp.maxSessions=...`. Confirm RED with `npm run test:unit -- mcp-max-sessions`

## 2. Implementation, coder

- [x] 2.1 Add `src/interfaces/mcp-session-limits.ts` and use it in `src/interfaces/mcp.ts` (sessionRef in every session log line, the in-flight check before `transport.handleRequest`, the cap with its reservation around `initialize`, `used` and the two TTLs in the reaper, `heldSessions` in the lines). Confirm GREEN with the two `mcp-session-*` patterns, then the neighbouring `mcp-` unit files
- [x] 2.2 Chart: `mcp.maxSessions` (default 10000) in `charts/values.yaml`, `MCP_MAX_SESSIONS` in `charts/templates/deployment.yaml`. Confirm GREEN with `npm run test:unit -- mcp-max-sessions`
- [x] 2.3 Docs: `docs/troubleshooting.md` (the 503 and 400 answers, `MCP_MAX_SESSIONS`, how to read `sessionRef` and `heldSessions`), `docs/analysis/deployment-configuration.md`
- [x] 2.4 Changelog fragments in `changelog.d/`
- [x] 2.5 `npx tsc --noEmit`, eslint on the changed `src/` files, `npm run typecheck:tests` at or below baseline, `openspec validate harden-mcp-session-handling --strict`

## 3. Integration tests, tester (not written by this change's coder)

- [x] 3.1 Against the deployed server: with `MCP_MAX_SESSIONS` set low through `extraEnv`, the N+1th `initialize` through the ingress gets 503 and an earlier session still answers; a `DELETE` frees a slot (`tests/integration/tools/mcp-session-hardening.test.ts`, "the 4th initialize gets 503, held sessions keep answering, a DELETE frees a slot"; PR #469 merged as d1fe3a63 with all 22 checks passed.)
- [x] 3.2 Against the deployed server: two POSTs with one JSON-RPC id on one session, the second gets 400 and the first (a slow `resolveIntent` or `version` call) returns its own result (the same file, "a duplicate in-flight JSON-RPC id is refused with 400 and the owner still gets its own result".)
- [x] 3.3 In the server pod's log after a session's life: `sessionRef` is present and the full `Mcp-Session-Id` is not (the same file, "after a session life the pod log names it by sessionRef and never by the Mcp-Session-Id".)

## 4. Follow-ups outside this change

- [ ] 4.1 (NOT DONE, left open on purpose: tracked as #512, a follow-up for the owner, not code of the merged PRs #469 and #483.) A held-sessions metric needs a metrics system the repository does not have (D5): #512 asks the owner
- [ ] 4.2 Identity binding of session ids stays with #405 (NOT DONE, left open on purpose: still open as #405, by design; this is a pointer, not work of this change. The change is archived without it.)
