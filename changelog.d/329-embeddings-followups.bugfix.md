## Embeddings: Copilot 403 Retry, the `EMBEDDINGS_*` Fallback for `./nlp.nu` and Local Runs, and `.env.example`

Follow-ups to GitHub issues #302 and #319 (GitHub issue #329):

- **Copilot's intermittent 403 no longer opens the embedding circuit breaker.** When the embeddings base URL is a GitHub Copilot endpoint, a 401 or 403 is now sent again by the same rule the Copilot chat provider uses (3 attempts in all; the rule now lives in one place, `retryCopilotAuthStatuses`). A call that a retry recovers counts as a success; a 403 on every attempt fails the call and counts once. Other embeddings endpoints and providers are unchanged: their 403 is not retried. A revoked Copilot key now costs 3 requests per call instead of 1.
- **`./nlp.nu setup` gives KB ingest Jobs the fallback key.** With `OPENAI_API_KEY` empty, `EMBEDDINGS_API_KEY` now goes into the `nlp-ms-secrets` Secret as `custom-embeddings-api-key`, where ingest Jobs read it, instead of into `extraEnv`, which only the server saw.
- **Local integration runs accept the fallback.** With `OPENAI_API_KEY` empty, `run-integration-tests.sh` accepts `EMBEDDINGS_API_KEY` with `EMBEDDINGS_BASE_URL` and writes them as `npm run dev:deploy` does. With `OPENAI_API_KEY` set, as in CI, the run writes exactly what it wrote before.
- **Messages:** the embedding status for Google now names both keys it reads (`GOOGLE_GENERATIVE_AI_API_KEY or GOOGLE_API_KEY`), and a failed batch embedding call no longer logs a keyword-search fallback that does not exist.
- **`.env.example` is back**, with empty placeholders only: the AI provider variables, `OPENAI_API_KEY` and the `EMBEDDINGS_*` fallback. `.gitignore` still ignores every other `.env*` file.

See "Embeddings without `OPENAI_API_KEY`" in `docs/troubleshooting.md`.
