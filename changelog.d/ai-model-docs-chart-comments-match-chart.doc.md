## AI Model and Secret-Key Docs Match the Chart

The README recommendation, the Gateway API examples, the deployment guide's secret-key name and the `ai.model` comment in `charts/values.yaml` now match the chart:

- The README's `AI_PROVIDER=deepseek` recommendation names `AI_MODEL=deepseek-v4-flash` and, for Helm, `ai.model`. Without `ai.model` the chart sets `AI_MODEL` to `claude-haiku-4-5-20251001`, and the server sends that Claude model id to DeepSeek.
- The two `ai.provider: anthropic` examples in `docs/ai-engine/setup/gateway-api.md` say that the chart then runs its default Haiku model unless `ai.model` is set.
- `docs/ai-engine/setup/deployment.md` names the secret key `anthropic-api-key`, as the chart does, not `anthropic-auth-token`.
- The `ai.model` comment in `charts/values.yaml` no longer says "REQUIRED" (the template falls back to `claude-haiku-4-5-20251001`) and no longer lists `deepseek-v4-pro`.

Documentation and comments only; no code, value or template change. Part of #460.
