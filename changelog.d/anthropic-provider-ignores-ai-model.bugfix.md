## Anthropic Provider Now Honors `AI_MODEL`

`AI_PROVIDER=anthropic` previously always forced the model to `claude-3-5-haiku`, silently ignoring any explicit `AI_MODEL` setting. This broke deployments that point `AI_PROVIDER_BASE_URL` at a custom gateway (e.g. an internal LiteLLM/Bedrock proxy) whose model catalog uses different ids than the native Anthropic API — every AI-assisted resolution failed with a `400 Bad Request` ("Invalid model name") from the gateway, silently falling back to the deterministic regex-only resolution path.

`AI_MODEL` is now honored for the anthropic provider when set; `claude-3-5-haiku` remains the default only for the zero-config quick-start path (no `AI_MODEL` configured).
