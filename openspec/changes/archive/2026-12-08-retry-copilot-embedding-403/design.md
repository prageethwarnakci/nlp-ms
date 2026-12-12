## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD c6ca6fd0`, before this change's own edit.

### The chat path's rule today

The `copilot` case of `VercelProvider.initializeModel` builds one `fetch` wrapper, `copilotFetch`
(`src/core/providers/vercel-provider.ts:339-369`), and hands it to both SDKs it may use: `createAnthropic` for `claude-*`
models (`:378`) and `createOpenAI` for the rest (`:386`). Per attempt it resolves the token (`:347`), sets
`Authorization` and four Copilot headers (`:348-352`, headers `:318-323`), and aborts after 90 s (`:353-359`,
`COPILOT_FETCH_TIMEOUT_MS`, `:336`). The retry rule itself is:
- `COPILOT_RETRYABLE_STATUSES = new Set([401, 403])` (`:338`): any other status, a success included, is returned at once
  (`:360-362`);
- `COPILOT_MAX_ATTEMPTS = 3`, "1 initial + 2 retries" (`:337`);
- the body of a response that will be retried is drained first, for connection reuse (`:363-366`);
- after the last attempt the last response is returned, whatever its status (`:368`).

The comment at `:305-313` says why 403 is retried: Copilot returns a generic 403 intermittently for every model tested
(30-70% single-request success observed), the SDK marks it `isRetryable: false`, and only a retry below the SDK recovers it.
The rule is pinned by `tests/unit/core/providers/vercel-provider.copilot.createOpenAI.test.ts`, which extracts the real
`copilotFetch` from the mocked SDK factories and stubs `globalThis.fetch` (403 twice then 200: 3 calls and 200; 403
throughout: 3 calls and 403; on both SDK paths).

### The embedding path today

`VercelEmbeddingProvider` (`src/core/embedding-service.ts:110`) builds its model once, in the constructor. For `openai` the
base URL is `EMBEDDINGS_BASE_URL` (or the legacy `CUSTOM_EMBEDDINGS_BASE_URL`) only when `OPENAI_API_KEY` is unset
(`:161-165`), and `createOpenAI` gets `apiKey` and that `baseURL`, no `fetch` (`:166-169`), so the SDK uses
`globalThis.fetch` at call time (`getOriginalFetch`, `node_modules/@ai-sdk/provider-utils/dist/index.js:783`, `:790`).
`generateEmbedding` and `generateEmbeddings` call `embed` / `embedMany` with `maxRetries: getMaxRetries('embeddings')`
(4 by default) inside `embeddingCircuitBreaker.execute` (`:215-234`, `:280-304`). The breaker (`:57-61`) records one
success or one failure per `execute` (`src/core/circuit-breaker.ts`, `recordSuccess` / `recordFailure`).

The SDK retries only 408, 409, 429 and 5xx (`node_modules/@ai-sdk/provider/dist/index.js:95-98`). A Copilot 403 is thrown
at once and counted by the breaker.

### Observed (unit probe on `c6ca6fd0`, the real `ai` and `@ai-sdk/openai`, `globalThis.fetch` stubbed)

`EMBEDDINGS_API_KEY` set, `OPENAI_API_KEY` unset, `EMBEDDINGS_BASE_URL=https://api.githubcopilot.com`; the stub answers 403
once and then a valid embeddings body. `generateEmbedding` rejects with "Embedding generation failed: openai embedding
failed: " (the SDK's message for Copilot's plain-text 403 body is empty), the stub is called once, and the breaker's
`totalFailures` and `consecutiveFailures` are both 1. The same answer sequence against `https://llm.example.test/v1` behaves
the same, as it should. (A throwaway probe, and `tests/unit/core/embedding-service.copilot-403.test.ts` run on the
unmodified code; see `tasks.md` 2.3.)

## Goals / Non-Goals

**Goals:**
- A Copilot embedding 403 that a retry recovers is not counted by the circuit breaker.
- One retry rule for Copilot, used by both paths: the same statuses, the same attempt limit, the same drain.

**Non-Goals:**
- Retrying a 403 or 401 from any other embedding endpoint (native OpenAI, another `EMBEDDINGS_BASE_URL`, Google, Bedrock).
- Changing the breaker's threshold, cooldown or what it counts, or the SDK's `maxRetries`.
- Adding Copilot's chat headers or the chat path's 90 s timeout to embedding requests.
- A `copilot` embedding provider or any new environment variable.
- Bedrock availability (issue #329 item 6: not changed).

## Decisions

### D1: Extract the rule into one helper; the chat path keeps its per-attempt work

`src/core/providers/copilot-fetch-retry.ts` exports `COPILOT_RETRYABLE_STATUSES`, `COPILOT_MAX_ATTEMPTS` and
`retryCopilotAuthStatuses(send)`. `send` performs one attempt and returns its `Response`; the helper calls it until the
status is not retryable or the attempts run out, drains the body of each response it discards, and returns the last one.
The chat path passes a `send` that does what its loop body does today (resolve the token, set the headers, the timeout).
Its constants leave `vercel-provider.ts`; its timeout constant and headers stay there, since they are chat-only.

*Why:* issue #329 decides the embedding path uses "the chat path's rule and limits". One helper keeps them one rule: a
change to the statuses or the limit reaches both paths.

*Alternatives:* copy the loop into `embedding-service.ts` (two rules that drift; the dispatch brief forbids it); export
`copilotFetch` itself (it carries the chat headers and the 90 s timeout, which D5 keeps off embeddings).

### D2: The embedding path retries 401 as well as 403

`COPILOT_RETRYABLE_STATUSES` is `{401, 403}` on both paths.

*Why:* it is the chat path's rule, unchanged. A 403-only embedding rule would need a second status set, which is a fork of
the rule (D1). The chat path re-resolves its token on each attempt (useful for 401); the embedding key is fixed for the
process, so a retried 401 mostly costs two more requests before the same failure.

*Alternative:* 403 only on embeddings. Rejected for the reason above; the cost of a real 401 is bounded (D6).

### D3: A Copilot endpoint is recognised by the base URL's host

`isCopilotEndpoint(baseURL)` is true when the URL parses and its host is `githubcopilot.com` or ends with
`.githubcopilot.com` (`api.githubcopilot.com`, and Copilot's `api.business.`, `api.enterprise.` and `api.individual.` hosts).
A look-alike such as `githubcopilot.com.example.test`, another host, an unparsable URL or no base URL is false. It is checked
once, in the constructor, on the base URL the provider actually uses: with `OPENAI_API_KEY` set the base URL is ignored
(`:163-165`), so native OpenAI never gets the wrapper even when `EMBEDDINGS_BASE_URL` points at Copilot.

*Why:* the embedding path has no `copilot` provider; the endpoint is what decides who answers. The host check is exact, so
"other providers are unchanged" holds for every other URL.

*Alternatives:* a new `EMBEDDINGS_PROVIDER=copilot` (a configuration change the issue did not ask for); the key's `gho_` /
`ghu_` prefix (the key does not decide where the request goes).

### D4: The wrapper sits below the SDK, inside the breaker

The retrying `fetch` is given to `createOpenAI`, so it runs inside `embed` / `embedMany`, which run inside
`embeddingCircuitBreaker.execute`. The SDK and the breaker see only the last attempt's answer.

*Why:* the breaker should count calls that failed, not attempts. A false 403 recovered on attempt 2 or 3 is a success to
both the SDK and the breaker. A 403 on all 3 attempts is one failure, as a single 403 is today.

### D5: Nothing else changes on the embedding request

The embedding `send` calls `globalThis.fetch(url, init)` with the SDK's own `init`, looked up at call time like the SDK's
default `fetch` (D7). No Copilot headers, no timeout, no token re-resolution.

*Why:* #302 checked `POST /embeddings` at `https://api.githubcopilot.com` live without those headers (it returned 1536-dimension
`text-embedding-3-small` vectors). Adding them would change a request that works. The 90 s timeout exists for large chat
prompts (`vercel-provider.ts:324-335`).

### D6: No log line per retry

The helper logs nothing, as the chat loop logs nothing today.

*Why:* a log line in the shared helper would change the chat path's output too. A recovered call is invisible, as on the
chat path. An exhausted one fails as a single 403 does today: the breaker logs its "recorded failure" line, but the
error's own message is empty for Copilot's plain-text body (Observed), so the log does not name the 403. That gap exists
before this change too and is listed as a follow-up.

*Alternative:* an `onRetry` callback for the embedding path only. Deferred (follow-up): it is new surface beyond the decided
fix.

### D7: The embedding wrapper reads `globalThis.fetch` at call time

*Why:* that is what the SDK does without a custom `fetch` (`getOriginalFetch`), so a process-wide fetch replacement (tracing,
a proxy agent, a test stub) reaches the wrapped request as it reached the unwrapped one.

## Risks / Trade-offs

- [Risk] A real 401/403 from Copilot (revoked token) now costs 3 requests per embedding call instead of 1 → Mitigation: the
  limit is the chat path's 3; the breaker still opens after 3 failed calls (9 requests), then blocks for 30 s as before.
- [Risk] A request body cannot be sent twice → Mitigation: the SDK posts embeddings as a JSON string (`postJsonToApi`), which
  can be resent; the chat path already resends the same way.
- [Risk] The host match is wrong for some Copilot host → Mitigation: the unit tests pin each listed host and the negatives;
  a host it misses behaves exactly as today (no retry), never worse.
- [Risk] Extracting the loop changes the chat path → Mitigation: its existing tests run unchanged against the extracted code
  (`vercel-provider.copilot.createOpenAI.test.ts`, `vercel-provider.copilot.test.ts`), and the helper's own tests pin the
  attempts, the drain and the last-response return.
- Failure mode (concurrency): the breaker is shared by all `EmbeddingService` instances. Retries make a call that would have
  failed fast take up to 3 round trips; under a burst this holds more requests open, never more than 3 per call.

## Migration Plan

No migration. No data, configuration or schema changes. Rollback is a revert: embedding calls to Copilot go back to failing
on the first 403, and the chat path is unaffected either way.

## Open Questions

None. Whether to log recovered retries, and the empty error message for Copilot's plain-text 403, are listed as
follow-ups (D6).
