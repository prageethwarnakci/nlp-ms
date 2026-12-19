# AI Provider Abstraction & Model Configuration

Codebase-analysis task 14. Covers `AIProviderFactory`, the provider
implementations, model configuration, and retry/circuit-breaker policy.
Verified against source on 2026-07-14. Embeddings are a deliberately
*separate* configuration axis from everything here — see
`docs/analysis/knowledge-base-pipeline.md`.

## Provider selection precedence (`AIProviderFactory.createFromEnv`)

In order, first match wins:

1. `CUSTOM_LLM_BASE_URL`/`AI_PROVIDER_BASE_URL` containing `openrouter.ai` →
   forces provider `'openrouter'`, overriding everything else including an
   explicit `AI_PROVIDER`.
2. `AI_PROVIDER` env var, if set — **always wins over `ANTHROPIC_API_KEY`**,
   by explicit design (source comment): so a developer can keep
   `ANTHROPIC_API_KEY` set in their shell for an unrelated tool (e.g. Claude
   Code itself, pointed at a local Copilot proxy via `ANTHROPIC_BASE_URL`)
   without it silently hijacking this app's provider choice.
3. `ANTHROPIC_API_KEY` set, no `AI_PROVIDER` → `'anthropic'` (the zero-config
   quick-start path).
4. Otherwise → `'anthropic'` (default; will fail to find a key and degrade
   to `NoOpAIProvider` below unless one of the anthropic key vars is set).

This exactly matches the precedence documented in the top-level `CLAUDE.md`.

### API key resolution, per provider type

Once `providerType` is known, key resolution branches per-provider (not one
uniform lookup):

- `amazon_bedrock` — no key at all; hardcoded sentinel string
  (`'bedrock-uses-aws-credentials'`), real auth is AWS SDK credential chain.
- `copilot` — `AI_PROVIDER_KEY` → `GITHUB_COPILOT_TOKEN` → hardcoded sentinel
  `'copilot-resolves-at-fetch-time'` (never empty, so it never falls through
  to `NoOpAIProvider`). The factory-time value is close to advisory — real
  resolution happens **per HTTP request** inside `VercelProvider`'s
  Copilot-specific fetch wrapper via `makeCopilotCredentialResolver()`
  (`providers/copilot-token-exchanger.ts`): `GITHUB_COPILOT_TOKEN` →
  `GH_TOKEN` → `GITHUB_TOKEN`, each validated for a `gho_`/`ghu_` prefix
  (classic PATs — `ghp_*`/`github_pat_*` — are explicitly rejected; the
  Copilot API doesn't accept them). No token-exchange call is made against
  `api.github.com/copilot_internal/v2/token` — the raw OAuth/App token is
  used directly as the Bearer credential against `api.githubcopilot.com`,
  because the exchange endpoint 404s for some account types.
- `host` — no key; short-circuits to `HostProvider` (see below) before any
  key logic runs.
- anthropic family (`anthropic`/`anthropic_opus`/`anthropic_haiku`) —
  `ANTHROPIC_API_KEY` → `AI_PROVIDER_KEY`.
- `custom`/`openrouter` — `AI_PROVIDER_KEY` only.
- everything else — `AI_PROVIDER_KEY` → a per-provider legacy fallback list
  (`LEGACY_PROVIDER_KEYS`: `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`/
  `GOOGLE_API_KEY`, `MOONSHOT_API_KEY`, `XAI_API_KEY`,
  `DEEPSEEK_API_KEY`/`ANTHROPIC_AUTH_TOKEN`) kept only for backward
  compatibility — `AI_PROVIDER_KEY` is the canonical, provider-agnostic key
  going forward.

No key resolves → `NoOpAIProvider` (below), not a thrown error — the server
still starts.

### Model resolution has one hardcoded exception to its own "single source of truth"

`model-config.ts`'s header comment claims to be "Single source of truth for
model versions currently used across the system" — `CURRENT_MODELS` maps 14
provider keys to current model IDs (e.g. `anthropic:
'claude-sonnet-4-5-20250929'`). But `ai-provider-factory.ts`'s model
resolution for the anthropic family does **not** read `CURRENT_MODELS`: it
hardcodes `model = 'claude-3-5-haiku'` directly (a string that isn't even a
key in `CURRENT_MODELS`), for the zero-config `ANTHROPIC_API_KEY`-only path
specifically — matching the documented intent in `CLAUDE.md`
("`ANTHROPIC_API_KEY` set → uses Anthropic (`claude-3-5-haiku`)"), so this is
almost certainly deliberate (cheapest capable model for the quick-start
path, deliberately override-proof against `CURRENT_MODELS.anthropic`
bumping to a pricier default) rather than a bug — but it does mean
`model-config.ts` is not, in fact, the *complete* single source of truth its
own comment claims; this one call site bypasses it entirely. Every other
provider path uses `process.env.AI_MODEL` with the provider's own
`CURRENT_MODELS` entry as fallback.

## Three concrete provider implementations

- **`VercelProvider`** (`providers/vercel-provider.ts`, 1029 lines — by far
  the largest) — the real workhorse. Wraps the Vercel AI SDK to talk to
  Anthropic, OpenAI, Google, xAI, Amazon Bedrock, Moonshot/Kimi, OpenRouter,
  custom OpenAI-compatible endpoints, and GitHub Copilot (via a
  Copilot-specific fetch wrapper reusing the OpenAI-compatible shape).
  Implements both single-shot `sendMessage()` and the multi-step
  `toolLoop()` agentic loop used by `resolveIntent`.
- **`HostProvider`** (`providers/host-provider.ts`) — an unusual delegation
  pattern: instead of calling an LLM API itself, it delegates generation
  back to *the connecting MCP client* via MCP Sampling
  (`setSamplingHandler()`/a static `samplingHandler` shared across all
  `HostProvider` instances). `isInitialized()` is true only once a client
  has registered a sampling handler — meaning a `HostProvider`'s readiness
  depends on runtime MCP client behavior, not environment configuration at
  all. Selected via `AI_PROVIDER=host` (or implicitly if `CURRENT_MODELS.host`
  matches), short-circuited in the factory before any key-resolution logic.
- **`NoOpAIProvider`** (`providers/noop-provider.ts`) — the fallback when no
  key resolves. `isInitialized()` always `false`; `sendMessage()`/`toolLoop()`
  always throw. Its purpose (per its own header comment) is letting "the MCP
  server start successfully even without AI capabilities, enabling tools
  that don't require AI (e.g., prompts, project-setup) to function" — both
  named examples (`prompts`, `project-setup`) were removed from this fork
  (2026-07-11 and 2026-07-13 respectively; see
  `docs/analysis/architectural-map.md`), so the comment is stale. Of the
  current 5 tools, `version` and `dispatchIntent` genuinely need no AI;
  `resolveIntent` degrades gracefully to its regex-only path when
  `dotAI.ai.isInitialized()` is false (see
  `docs/analysis/intent-resolution-pipeline.md`); `manageKnowledge`'s
  search/ingest depend on the separately-configured embedding service, not
  this AI provider, so they too keep working; only `askQueries` (which
  synthesizes a natural-language answer from KB chunks) has a hard
  dependency on a real AI provider being configured.

## Retry policy is per-operation, not global

`ai-retry-config.ts`'s `getMaxRetries(operation)` resolves `maxRetries` for
Vercel AI SDK calls with distinct defaults per operation *type* —
`embeddings: 4` (background/batch, resilience-favoring), `chat: 2`,
`tool_loop: 2`, `wrap_up: 1` (already have a partial answer to fall back to,
so fail fast) — each independently overridable via
`NLP_MS_AI_MAX_RETRIES_<OPERATION>`, with a `NLP_MS_AI_MAX_RETRIES` global
override as a fallback tier below the per-operation env var and above the
hardcoded default. Malformed values (non-integer, negative, empty) are
silently ignored in favor of the next tier — never crash on bad config.

## Circuit breaker protects embeddings only — chat/tool-loop calls have none

`CircuitBreaker` (`circuit-breaker.ts`) is instantiated in exactly one place
in production code: `embedding-service.ts`'s module-level
`embeddingCircuitBreaker` (task 13). `VercelProvider` — the class handling
every chat/tool-loop call for every provider — has zero `CircuitBreaker`
references; grep confirms no `new CircuitBreaker(...)` call site outside
`embedding-service.ts`. So a failing embeddings endpoint trips its breaker
after 3 consecutive failures and short-circuits for 30s, but a failing chat
completion endpoint has no equivalent protection — each `sendMessage()`/
`toolLoop()` call falls straight through to the Vercel AI SDK's own
per-call `maxRetries` (`ai-retry-config.ts`, above) with no breaker to stop
repeated calls to a provider that's down hard. Worth a deliberate decision
one way or the other rather than an accident of embeddings having gotten a
breaker first — resolveIntent's AI tool-loop is the highest-traffic AI
call in the system and currently has no circuit-breaker protection at all.
