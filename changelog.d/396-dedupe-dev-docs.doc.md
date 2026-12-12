## Dev Environment and Troubleshooting Docs Each Keep Their Own Topics

`docs/dev/dev-environment.md` and `docs/troubleshooting.md` carried two drifting copies of the dev-cluster deployment steps, the stale `AI_PROVIDER_KEY` and `nlp-ms-secrets` troubleshooting entries, the AI provider precedence rules and the NLP curl commands. Each topic now lives in one of them and the other links to it: environment variables, provider selection, the cluster tables, deployment, rebuilding the local image and the curl commands in `docs/dev/dev-environment.md`; symptoms, causes and fixes in `docs/troubleshooting.md`. Content that only one copy had is kept, including the in-cluster IC-MS/ID-MS stubs, the dispatch-token rows and the Docker/kind containerd v4 workaround.

Where the copies disagreed, the code decided:

- `OPENAI_API_KEY` is an embeddings key, and the provider key for `AI_PROVIDER=openai` only. On its own it selects no AI provider, so the server runs without AI. It is not the fallback provider key that the old troubleshooting copy described.
- The server has defaults. With `AI_PROVIDER` unset the provider is `anthropic`, and an Anthropic provider without `AI_MODEL` uses `claude-3-5-haiku`. Only the deploy and test scripts insist on explicit values. `AI_PROVIDER` still wins over `ANTHROPIC_API_KEY`.
- The rebuild and `nlp-ms-secrets` commands now use the current kubeconfig, `./kubeconfig-nlp-ms-dev.yaml`, with the old name noted for a pre-2026-07-24 cluster.
- The rebuild steps now end with `kubectl rollout restart deployment/nlp-ms`. `dev:deploy` reuses the `:latest` tag, so Helm alone left the pod on the old image.

`tests/unit/docs/doc-code-paths.test.ts` now also fails when a link under `docs/` names a heading that does not exist, or when one of these topics is written in both docs again. Documentation and a test only; no code or API change.
