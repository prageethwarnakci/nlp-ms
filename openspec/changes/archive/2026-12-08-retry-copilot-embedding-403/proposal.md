## Why

Line numbers are at `HEAD c6ca6fd0` (`main` after #323), before this change's own edit.

GitHub issue #329, item 1 (found by #302, PR #324). Embeddings can be served by GitHub Copilot: with `OPENAI_API_KEY`
unset, the `openai` embedding provider sends `EMBEDDINGS_API_KEY` to `EMBEDDINGS_BASE_URL`
(`src/core/embedding-service.ts:128-135`, `:161-170`), and `docs/troubleshooting.md` documents
`EMBEDDINGS_BASE_URL=https://api.githubcopilot.com` for a network that blocks `api.openai.com`.

Copilot answers a valid request with a generic 403 at times ("unauthorized: not authorized to use this Copilot feature").
The chat path retries it: the `copilot` case of `VercelProvider` wraps `fetch` and sends the request again on 401 or 403, up
to 3 attempts in all (`src/core/providers/vercel-provider.ts:305-313`, `:337-368`). The AI SDK cannot do this itself: it
marks only 408, 409, 429 and 5xx retryable (`node_modules/@ai-sdk/provider/dist/index.js:95-98`), so `maxRetries` never
retries a 403.

The embedding path has no such wrapper. Its single 403 is final: the call fails, and the module-level `embedding-api`
circuit breaker (`src/core/embedding-service.ts:57-61`, 3 consecutive failures open it for 30 s) records a failure
(`:215`, `:280`). Three false 403s in a row open the circuit, and every embedding call, so every KB search and every
`resolveIntent`, then fails with "Embedding API circuit open" until it closes (the #302 symptom, though #302's own 403s came
from a proxy).

## What Changes

- **One Copilot retry rule, shared.** The chat path's retry loop moves out of `VercelProvider` into
  `src/core/providers/copilot-fetch-retry.ts` (`retryCopilotAuthStatuses`, `COPILOT_RETRYABLE_STATUSES = {401, 403}`,
  `COPILOT_MAX_ATTEMPTS = 3`). The chat path calls it with its own per-attempt work (resolve the token, set the Copilot
  headers, the 90 s timeout), so the chat path's behaviour is unchanged.
- **The embedding path uses the same rule for a Copilot endpoint only.** When the `openai` embedding provider uses a base URL
  whose host is `githubcopilot.com` or a subdomain of it (`isCopilotEndpoint`), it gives `createOpenAI` a `fetch` that sends
  the request through `retryCopilotAuthStatuses`. A 403 or 401 is sent again, up to 3 attempts; only the last answer reaches
  the SDK. The circuit breaker sees one outcome per call, as before, so a false 403 that a retry recovers is no longer
  counted as a failure. A 403 on all 3 attempts still fails the call and counts once.
- **Other providers are unchanged.** Native OpenAI (`OPENAI_API_KEY` set, base URL ignored), any other
  `EMBEDDINGS_BASE_URL`, `google` and `amazon_bedrock` keep the SDK's default `fetch`; their 403 is not retried.

Not in this change's spec (same PR, issue #329 items 2-6, none changes a requirement):
- `getStatus` names both Google keys (`GOOGLE_GENERATIVE_AI_API_KEY or GOOGLE_API_KEY`), and `generateEmbeddings`' log line
  no longer claims a keyword fallback;
- `./nlp.nu setup` writes the fallback key into `nlp-ms-secrets` as `custom-embeddings-api-key` instead of `extraEnv`;
- the integration runner accepts `EMBEDDINGS_API_KEY` with `EMBEDDINGS_BASE_URL` when `OPENAI_API_KEY` is empty;
- `.env.example` is restored with placeholders.

## Capabilities

### New Capabilities
- `copilot-transient-auth-retry`: GitHub Copilot's transient 401/403 is retried by one rule on the chat path and on the
  embedding path, and only there.

### Modified Capabilities
None.

## Impact

- `src/core/providers/copilot-fetch-retry.ts` (new), `src/core/providers/vercel-provider.ts` (the `copilot` case calls the
  shared rule), `src/core/embedding-service.ts` (the `openai` case passes the retrying `fetch` for a Copilot endpoint).
- No MCP schema, REST path, Helm value or environment variable changes. No new dependency.
- A real 401/403 from Copilot (a bad or revoked token) now costs 3 requests per embedding call instead of 1, as it already
  does on the chat path.
