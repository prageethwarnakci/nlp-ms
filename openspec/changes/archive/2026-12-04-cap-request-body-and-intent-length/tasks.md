Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 2 (tests, RED) before group 3 (implementation) before group 4 (docs) and group 5 (verification), then group 6 (review and pull request).

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-318-request-size-cap` on branch `agent/dispatch-issue-318-request-size-cap`. It was based on `main` at `b2f5d3c0` and fast-forwarded to `dc360944` (#309, docs only) before any file was written. `git status` was clean, dependencies were installed (`npm ci`) and `.agent-reviews` was linked (`scripts/link-agent-reviews.sh`).
- [x] 1.2 Measurements recorded in the design (Context):
  - every POST and PUT route's largest legitimate body;
  - the ingress (10m) and Gateway (none) limits;
  - real intent lengths (210 literals, maximum 159; the longest built in a test is 852);
  - the dormant cap's reset without `Content-Length`;
  - the UTF-8 chunk split.
- [x] 1.3 `openspec validate cap-request-body-and-intent-length --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/interfaces/request-limits.test.ts`:
  - the default cap is 63,963,136, and a raised content limit (20,000,000) gives 121,048,576;
  - `10m`, `0`, an empty value, `-5`, `1e6`, `4.5`, and a maximum not above the minimum, all fall back to the default;
  - the content limits keep today's values (min 50, max 10,485,760, a custom minimum honoured).
- [x] 2.2 `tests/unit/interfaces/request-input-limits-http.test.ts`, against a real `MCPServer` on a free port with a content limit of 400,000 (cap 3,448,576), built on the new helper `tests/unit/interfaces/_helpers/http-test-server.ts`:
  - over the cap with `Content-Length` gets 413 `PAYLOAD_TOO_LARGE` with `Connection: close`;
  - over the cap without `Content-Length`, the client reads the 413;
  - a PUT is capped too;
  - `/mcp` over the cap gets 413 and no session;
  - the next request after a 413 is handled;
  - a body of exactly the cap is handled: declared, chunked, and as an MCP `initialize`;
  - an ingest of one character over the content limit, every character a `\uXXXX` escape, reaches the ingest's own check (400 `INVALID_CONTENT`);
  - the envelope, added for review finding CR-001: the same escaped content with metadata filling the body to exactly the cap reaches the ingest check, and one byte more gets the 413;
  - the intent limit through `POST /api/v1/nlp/resolutions` and through the MCP tool (SDK client, output schema validated).
- [x] 2.3 `tests/unit/tools/intent-resolution-intent-length.test.ts`, on the shared resolveIntent harness:
  - the limit is 2,000;
  - 2,001 characters gets the `INTENT_TOO_LONG` result, passing `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`;
  - no AI call, no knowledge-base search, no audit row, no log line with the text, and one log line with the length;
  - `requestId` and `sessionId` are echoed, with `structuredContent` equal to the text;
  - trailing whitespace counts, and a 1,000,000-character intent gets the same result;
  - exactly 2,000 characters is resolved and audited;
  - a missing intent, or a non-string intent of 2,001 entries, keeps the existing missing-intent guidance;
  - `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` still accepts 2,001 characters.
- [x] 2.4 `tests/integration/tools/intent-edge-cases-1.test.ts`: one case. An intent of 2,001 characters through REST gets the `INTENT_TOO_LONG` result, and the audit trail has no row for its `requestId` (CI only, no local cluster).
- [x] 2.5 Each new unit test file was run alone, and every RED failure was an assertion (no missing module: a skeleton `request-limits.ts` exporting the two functions with wrong values was in place):
  - `request-limits`: 15 failed / 15;
  - `intent-resolution-intent-length`: 6 failed, 4 passed. The 4 are the "unchanged" guards: at the limit, missing intent, non-string intent, schema unchanged.
  - `request-input-limits-http`: 7 failed, 4 passed. The 4 are the "at the cap" guards. The failures were `expected 400 to be 413` (4), `expected 200 to be 413` (1), and the two intent results.

## 3. Implementation

- [x] 3.1 `src/interfaces/request-limits.ts`: `knowledgeContentLimits()` (moved from the ingest handler, same defaults and fallback) and `requestBodyLimitBytes()`
- [x] 3.2 `src/interfaces/rest-api.ts`: the ingest handler reads `knowledgeContentLimits()`; the unused `parsePositiveIntEnv` import is dropped; nothing else in the file changes
- [x] 3.3 `src/interfaces/mcp.ts`:
  - the handler passes `requestBodyLimitBytes()` to `parseRequestBody`;
  - over the cap, the counting path pauses and drops the buffer instead of destroying the socket;
  - the 413 carries `Connection: close`;
  - the doc comments say who passes the cap.
- [x] 3.4 `src/tools/intent-resolution.ts`: `MAX_INTENT_LENGTH` beside the (unchanged) input schema, and the check as the first statement after the handler reads its arguments; nothing else in the file changes
- [x] 3.5 `src/interfaces/schemas/common.ts`: the 413 schema's comment names the server-wide cap
- [x] 3.6 2.1 to 2.3 are GREEN, each file alone:
  - `request-limits` 15/15, `intent-resolution-intent-length` 10/10, `request-input-limits-http` 11/11 (13/13 with the two envelope cases added for CR-001);
  - the last of these was run 5 times, 11/11 each time, about 1 s per run.
- [x] 3.7 Mutation checks: each was applied alone, the files that cover it were run, and the file was restored. 19 mutants, 19 killed:
  - no cap passed;
  - 3 instead of 6 bytes per character;
  - no 1 MiB envelope;
  - the envelope one byte smaller, and one byte larger (CR-001's two cases);
  - `>=` on the declared length;
  - `>=` on the counted bytes;
  - `req.destroy()` back in the counting path;
  - no `Connection: close`;
  - the content-limit fallback dropped;
  - the intent check removed;
  - the limit at 2,001;
  - the trimmed length instead of the raw length;
  - `refinementNeeded` dropped;
  - `sessionId` not echoed;
  - the `typeof` guard dropped;
  - `dispatch.ready: false` dropped;
  - the intent text added to the refusal's log line;
  - the "Resolving intent" log line moved before the check.

## 4. Documentation and changelog

- [x] 4.1 `docs/nlp-natural-language-guide.md`: a section on the 2,000-character limit, with the `INTENT_TOO_LONG` response captured from a local server process built from this change
- [x] 4.2 `docs/analysis/deployment-configuration.md`: the in-app body cap beside the ingress and Gateway limits, citing code by name (per #307), with a 413 captured from a local server process at the default cap. A declared and a chunked body of 63,963,137 bytes both got the 413.
- [x] 4.3 `changelog.d/318-cap-request-body-and-intent-length.bugfix.md`

## 5. Verification

- [x] 5.1 Each new test file alone, plus the existing test files for the code touched, each alone. That is every file in `tests/unit/interfaces/`, `tests/unit/docs/`, `tests/unit/core/env-parse*`, `tests/unit/tools/intent-resolution*` and `tests/unit/tools/dispatch-intent*`: 82 files, 3,488 tests passed. One file (`intent-resolution-shorthand-phrasing`, 6 tests) is skipped without a live AI provider, as on `main`.
- [x] 5.2 `npm run build` and `npm run lint` are clean. `npm run typecheck:tests` gives 78, not above its baseline of 78.
- [x] 5.3 `openspec validate cap-request-body-and-intent-length --strict` passes

## 6. Review and pull request

- [x] 6.1 Pull request #325, `fix(server): cap every POST and PUT body, and refuse an intent over 2,000 characters (#318)`, with "Closes #318" and the changelog fragment. The Cross-Agent Review request was opened together with it, and the review ran through `codex exec` (gpt-5.6-terra, medium), so no fallback was needed.
- [x] 6.2 Every review finding answered. Codex's verdict was APPROVE, after:
  - merging `main` (#315, #316/#317, #313/#322) into the branch;
  - re-running the related test files alone on the merged head.
  
  The two findings:
  - **CR-001 (Medium):** the 1 MiB envelope is a bound on `uri` and metadata. It is now stated in the design, spec, docs and changelog, and pinned by two boundary tests. RESOLVED.
  - **CR-002 (Low):** the cap's JSDoc is qualified the same way. RESOLVED.
- [x] 6.3 CI result recorded in the PR body (the record lives there, so recording it re-runs nothing); not merged Status (archive, #330): done; PR #325 (`Closes #318`) records CI Pipeline & Security run 47282890889 on `07f33ee5` passing 18/18 jobs. The owner merged it as `ca9a51da`.
