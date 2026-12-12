## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #329, PR #324 (#302) and its tests, PR #321 (#319), the chat path's Copilot retry and its tests, the
  embedding circuit breaker, the SDK's retryable statuses. Status: done (`design.md` Context, with file:line at `c6ca6fd0`).
- [x] 1.2 Reproduce with a stubbed `globalThis.fetch` and the real SDK: a Copilot embedding 403 is sent once and counted by
  the breaker. Status: done, by the tests of 2.2 on the unmodified code (`design.md`, "Observed").

## 2. Tests first (red)

- [x] 2.1 `tests/unit/core/providers/copilot-fetch-retry.test.ts`: the shared rule (statuses, limit, drain, last response) and
  `isCopilotEndpoint` (each Copilot host; other hosts, look-alikes, unparsable and empty URLs).
- [x] 2.2 `tests/unit/core/embedding-service.copilot-403.test.ts`: the embedding path through the real `ai` and
  `@ai-sdk/openai` with `globalThis.fetch` stubbed and a fresh module (so a fresh breaker) per test: 403 then success (single
  and batch), 401 then success, 403 on every attempt, a Copilot subdomain; negatives: native OpenAI with a Copilot base URL
  configured, another base URL, a look-alike host, Google.
- [x] 2.3 Run each alone on the unmodified code; record red/green. Status: done. 2.1 failed to load (no module). 2.2: 6 failed,
  5 passed; the 5 are the controls that must not change (a first-attempt success, native OpenAI, another base URL, a
  look-alike host, Google). After the fix: 30 of 30 and 11 of 11.

## 3. Fix

- [x] 3.1 `src/core/providers/copilot-fetch-retry.ts`: `COPILOT_RETRYABLE_STATUSES`, `COPILOT_MAX_ATTEMPTS`,
  `retryCopilotAuthStatuses`, `isCopilotEndpoint` (D1, D3).
- [x] 3.2 `src/core/providers/vercel-provider.ts`: `copilotFetch` calls `retryCopilotAuthStatuses` with its per-attempt work
  (D1).
- [x] 3.3 `src/core/embedding-service.ts`: the `openai` case passes a retrying `fetch` to `createOpenAI` when the base URL it
  uses is a Copilot endpoint (D3, D4, D5, D7); the header comment says so.

## 4. Verify

- [x] 4.1 The new files green, each alone; the existing files for the code touched green, each alone
  (`vercel-provider.copilot.createOpenAI.test.ts`, `vercel-provider.copilot.test.ts`, `embedding-service.test.ts`,
  `embedding-service.retries.test.ts`, `circuit-breaker.test.ts`). Status: done; the other `vercel-provider.*` files too.
- [x] 4.2 Mutation checks: remove the embedding wrapper; drop 403 from the shared set; raise or lower the attempt limit; widen
  the host match to a substring; each is caught. Status: done, each caught; also no drain, and the wrapper on every
  `openai` base URL. Dropping 403 or changing the limit is caught by the chat path's own tests as well.
- [x] 4.3 `openspec validate retry-copilot-embedding-403 --strict`, `npm run build`, `npm run lint`, `npm run typecheck:tests`
  (baseline 78). Status: done; typecheck at 78.
