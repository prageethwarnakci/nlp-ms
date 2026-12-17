## `npm run dev:deploy` Passes the `EMBEDDINGS_*` Fallback to the Dev Cluster

When `OPENAI_API_KEY` is not set, `scripts/deploy-dev-complete.sh` now gives the dev cluster `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` (GitHub issue #302). nlp-ms already used them in that case, but the deploy never passed either one, so the dev cluster had no embeddings key at all. The fix lets dev use an endpoint such as GitHub Copilot's when a proxy blocks `api.openai.com`.

- `OPENAI_API_KEY` set: the deploy behaves as before, and it now pins `nlp-ms.ai.embeddings.baseURL` to `""` so `--reuse-values` cannot keep a URL from an earlier deploy.
- `OPENAI_API_KEY` unset, both `EMBEDDINGS_*` set: the key goes into the `nlp-ms-secrets` Secret as `custom-embeddings-api-key`, where KB ingest Jobs read it. The URL goes into `nlp-ms.ai.embeddings.baseURL`.
- `OPENAI_API_KEY` unset, only one of the two set: the deploy stops before it changes anything. A key without its URL would otherwise be sent to `api.openai.com`.
- None of the three set: the deploy warns as before, and the warning now names all three variables.

The script logs which path it took and never prints a key value. See "Embeddings without `OPENAI_API_KEY`" in `docs/troubleshooting.md`.
