## Why

The integration harness has stubs for IC-MS and ID-MS (`tests/integration/infrastructure/stub-ic-ms-server.js`, `stub-id-ms-server.js`) and none for the AI provider. Every integration test that touches the AI therefore depends on a live, nondeterministic model, and behaviour that depends on the AI misbehaving can only be pinned in unit tests with a mocked provider. Nondeterminism has already cost a test: #226 had to make the ambiguous create/delete verb test robust to the AI's choice. The AI-only hold and the dropped AI-forged warnings cannot be shown end to end, and the follow-up work found by the 2026-12-01 sweep of the archived designs (the repro for #237, and the AI-field cases in #239 and #240) is blocked on a test being able to say exactly what the AI returned. Two archived designs recorded this gap and deferred it: `openspec/changes/archive/2026-11-22-harden-ai-only-dispatch-gate/design.md:310-314` names this exact stub (a scripted OpenAI-compatible stub for the `custom` provider and a test deployment that uses it) as a separate follow-up, and `openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md:214-232` declined a stub "for this milestone" and said to revisit it when a capability needs exact-response determinism. Issue #241 is that follow-up.

## What Changes

- Add a scripted, OpenAI-compatible AI provider stub for the integration test cluster: `tests/integration/infrastructure/stub-ai-provider-server.js` plus a manifest `tests/integration/infrastructure/helm/stub-ai-provider.yaml`, deployed into `stub-services` the way the IC-MS and ID-MS stubs are. It answers non-streaming chat completions with a fixed message chosen by a script a test registers, and records each call.
- Select it through provider settings that already exist (`AI_PROVIDER=custom` with `AI_PROVIDER_BASE_URL`), switched on by a new opt-in `AI_STUB=true` in `run-integration-tests.sh`. The runner then deploys the stub, sets the provider variables for the run and reserves the stub's resources in the headroom check. Without `AI_STUB` nothing changes.
- Add a test helper `tests/integration/helpers/ai-stub.ts` that registers, clears and reads scripts through the stub's admin API, reached with `kubectl exec` (the transport `manage-knowledge.test.ts` already uses for the Qdrant payload scroll).
- Add an example integration test, `tests/integration/tools/ai-stub-resolve-intent.test.ts`, that drives `POST /api/v1/nlp/resolutions` with a scripted AI answer: a positive case (scripted valid AI JSON, the result is resolved and the AI path ran) and a negative case (scripted non-JSON or a provider error, the deterministic result is returned with an `AI_PATH_FAILED` warning).
- Register the example in a new local batch `BATCH_AI_STUB` (an npm script runs it), and add a CI matrix job `ai-stub` so it runs on every PR.
- Document the stub in `tests/integration/README.md` and `tests/integration/CLAUDE.md`, and the new batch and job in `docs/integration-test-coverage.md`.
- **No change under `src/`, no chart change, no production behaviour change.** No injection seam is needed.

## Capabilities

### New Capabilities

- `integration-ai-provider-stub`: a deterministic, scriptable AI provider stub for the integration test cluster. A test supplies the exact AI answer a model would return for a given intent, the stub serves it to the real provider code path, records the call, and fails loudly when no script matches; the cluster selects it only on an explicit opt-in.

### Modified Capabilities

<!-- None. No existing capability's requirements change. The shard and batch guards keep their meaning. -->

## Impact

- New files: `tests/integration/infrastructure/stub-ai-provider-server.js`, `tests/integration/infrastructure/helm/stub-ai-provider.yaml`, `tests/integration/helpers/ai-stub.ts`, `tests/integration/tools/ai-stub-resolve-intent.test.ts`, new unit tests under `tests/unit/ci/`, a changelog fragment.
- Changed files: `tests/integration/infrastructure/run-integration-tests.sh` (opt-in `AI_STUB`, a batch, headroom), `tests/integration/infrastructure/resource-check-bash.test.ts` (the headroom case), `.github/workflows/ci.yml` (one matrix entry, `max-parallel` 14 to 15, comments), `package.json` (one script), and the docs above.
- CI: one more cluster job (`integration-test (ai-stub)`), small batch, default `SKIP_*` settings. Reverting the matrix entry leaves the batch line, which alone satisfies `scripts/audit-integration-test-coverage.sh`.
- The job still needs a real `OPENAI_API_KEY`: embeddings are independent of `AI_PROVIDER` and the knowledge base ingest the example needs uses them. The stub replaces only the chat model.
- Out of scope: the #237 repro and the #239 and #240 tests or fixes, a stub for embeddings, streaming, the Anthropic or Responses API, scripted `tool_calls`, dev-cluster deploy scripts, converting existing live-AI tests.
