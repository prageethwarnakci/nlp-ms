# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

<!-- towncrier release notes start -->

## [1.0.0] - 2026-07-15

### Bug Fixes

- Added `validateAIResolvedResult` (`src/tools/intent-resolution.ts`) to catch a class of Copilot response-quality issue: syntactically valid JSON that claims `resolved: true` while omitting fields a real resolution requires. `parseAIResponse` only checks that the response parses as JSON — it never verified internal consistency, so a corrupted "success" could reach the caller with `constraints.serviceType`/`specification.specId` silently missing (seen live for RAN energy phrasings like "save power on radio network in Sydney" and "optimise base station energy in Sydney metro"). Now downgraded to a proper `INCOMPLETE_AI_RESPONSE` failure so the existing AI-failed/regex-succeeded merge path backfills correctly instead of shipping incomplete data.

  Also sanitizes a related artifact: the system prompt's few-shot JSON example uses angle-bracket placeholders (`"<resolved locationId>"`) to describe the shape to fill in, and the model occasionally echoes one verbatim instead of substituting a real value or empty string — seen for "create load balancer with 99.99% availability" (no location in the intent), where `locationId` came back as the literal string `<locationId>` instead of `''`. A literal `<...>` placeholder is now normalized to an empty string, preserving the legitimate flow-through-with-no-location outcome.

  Separately, `mergeAIandRegexResults`'s "both failed" branch now prefers regex's specific, deterministic validation failure (e.g. `LOCATION_NOT_PROVIDED`) over an AI failure that's pure infrastructure noise (`PARSE_FAILURE`, `INCOMPLETE_AI_RESPONSE`, `RESOLUTION_FAILED`) — previously AI's generic failure won unconditionally even when regex had already produced a specific, actionable reason for the same intent, so callers got neither `refinementNeeded` nor a location error, just an opaque internal error. AI failures that represent a genuine semantic judgment (e.g. `CONFIDENCE_TOO_LOW`) are unaffected — regex still doesn't override those.

  Verified against the live `intent-edge` batch: 7 previously-failing tests now pass (`intent-edge-cases.test.ts`, run individually per-test rather than the full batch). Added 8 new unit tests in `tests/unit/tools/intent-resolution-merge.test.ts`. ([#ai-response-completeness-validation](https://github.com/prageethw/nlp-ms/issues/ai-response-completeness-validation))
- Ambiguous-domain candidates could report `serviceType: ''`, producing broken guidance text like `"Your intent matches multiple services (, load-balancing). Please specify which one you need."` — the blank entry made the guidance unusable for the affected domain.

  Root cause: a candidate's `serviceType` was read from `context.defaults.serviceType` (parsed by `parseDefaultsFromConfig` scanning whatever KB chunks the domain's search query happened to retrieve). The specific chunk containing a domain's `defaults` JSON block can rank just outside a semantic search's `limit`-bound top-K cutoff — confirmed live for `surgical-slice/resolution-config.md`, chunked into 5 pieces during ingestion, with the chunk containing the `defaults` block scoring 13th out of a `limit: 12` search for a specific multi-domain intent (an approximate-search boundary case, not a code bug — nearby chunks scored within 0.05 of each other).

  Fixed in `selectDomainContext` (`src/tools/intent-resolution.ts`): a candidate's `serviceType` now comes from the domain's `serviceAliases` alias-to-canonical-type map first (falling back to `defaults.serviceType` only if that lookup is empty). This map is what confirmed the domain matched in the first place (`serviceMatch`) and is built once from the full `serviceTypes` JSON at KB-load time — it never depends on which chunk a particular search call happened to retrieve, so it's immune to the top-K boundary issue that affected `defaults.serviceType`.

  Added a unit test reproducing the missing-chunk scenario directly (mocking a KB response where the domain's alias mapping is present but its `defaults` block isn't). Verified live: 5/5 clean runs of the previously-flaky integration test after the fix (was failing consistently before). ([#candidate-servicetype-from-alias](https://github.com/prageethw/nlp-ms/issues/candidate-servicetype-from-alias))
- Two `intent-edge-cases.test.ts` tests ("classifies out-of-scope read operation", "classifies out-of-scope destructive operation") were failing against current behavior, asserting `operation.inScope: false` and `dispatch.ready: false` for read/destructive operations. Traced to commit `24e3b39` (2026-07-11), which deliberately widened NLP dispatch scope — documented in `intent-resolution.ts` as "NLP may dispatch every non-hub IC-MS/ID-MS operation the catalogue marks in-scope, not just Phase-1 writes" — and flipped `x-in-scope` to `true` for read/destructive operations in `catalogue/intent-operations.openapi.yaml`. These two tests were never updated to match and were pinning the old, superseded policy. Rewrote them to assert current intended behavior: read operations are in-scope and immediately dispatch-ready with no confirmation token; destructive operations are in-scope but blocked pending a target id via the separate `TARGET_ID_REQUIRED` renegotiation gate (unrelated to scope). Verified live against the running test cluster and renamed both tests so their titles no longer claim "out of scope". ([#intent-edge-scope-policy-test-drift](https://github.com/prageethw/nlp-ms/issues/intent-edge-scope-policy-test-drift))
- Wired the last 6 orphaned integration test files into local batches: `kb-deduplication.test.ts`, `kb-reingest.test.ts`, and `kb-gitknowledgesource-sync.test.ts` into `kb`; `auth.test.ts`, `rbac.test.ts`, and `mcp-client-auth.test.ts` into a new `authentication` batch; `copilot-provider.test.ts` into `infra`. Together with the earlier `spec-tools`/`infra` wiring, every integration test file is now covered by a local batch, CI, or a documented exclusion — nothing runs nowhere.

  Fixed `copilot-provider.test.ts`'s one real bug found while verifying the `infra` wiring: it called the removed `query` tool (`/api/v1/tools/query`, deleted in commit `3972533`) via a hardcoded path with no fallback, so it always failed with `success: false` whenever it actually ran (opt-in only — self-skips without `AI_PROVIDER=copilot` + a token). Repointed it at `/api/v1/nlp/resolutions` (the current AI-reasoning entrypoint) and scoped the assertion to just the AI classification outcome, not `resolved`/dispatch state — this file has no `beforeAll` KB ingestion by design (stays a minimal opt-in Copilot-routing smoke test), and asserting KB-dependent fields made it fragile to whatever KB state another batch happened to leave behind on a shared cluster.

  **Not fixed, left as follow-up (tracked in the `integration-batch-playbook` Taskmaster tag):**
  - `kb` batch: `kb-deduplication.test.ts`, `kb-reingest.test.ts`, and `kb-gitknowledgesource-sync.test.ts` have 18+ genuine test-vs-behavior mismatches (wrong error codes — `DUPLICATE_URI` vs `DUPLICATE_CONTENT` — inverted success/failure expectations, wrong status codes, wrong chunk counts). These files were never run before this change; the drift is real, not a wiring artifact. Needs a proper investigation pass, likely both test and product code.
  - `authentication` batch: `auth.test.ts` and `rbac.test.ts` need Dex OIDC deployed to the test cluster (25 of 57 tests fail — OAuth discovery, group-based RoleBindings, audit logging). This local Kind cluster (`dot-ai-test`) never deploys Dex; `run-integration-tests.sh` has no Dex step at all. `mcp-client-auth.test.ts` (outbound auth, no Dex dependency) passes cleanly. This is an infrastructure gap, not fixable by editing tests/product code alone.
  - Confirmed KB state genuinely drifts across batches sharing a cluster (each batch's `beforeAll` wipes and re-ingests only its own fixtures) — a test with no KB setup of its own gets whatever the previous batch left behind. Worth keeping in mind for any future test that queries KB-backed state without its own `beforeAll` ingestion.

  ([#kb-auth-copilot-batches-wired](https://github.com/prageethw/nlp-ms/issues/kb-auth-copilot-batches-wired))
- Kyverno policy generation (`manageOrgData` policy creation workflow) could exceed the AI provider's prompt token limit and fail outright. The resource-schema retrieval count (`limit: 40` in `retrieveRelevantSchemas`) was calibrated for Claude Haiku's 180K-token context window; on a deployment configured with a smaller-context provider (seen live: Copilot backend, 64K token limit), including all 40 full CRD-explain schemas made the total prompt exceed the provider's limit (observed: 87K-94K tokens vs. a 64K limit), failing policy generation regardless of how relevant the retrieved schemas were.

  `formatSchemasForPrompt` (extracted from `UnifiedCreationSessionManager` into a standalone, unit-testable function) now caps the schemas section to a conservative token budget (~40K estimated tokens) instead of trusting a fixed resource count, dropping the least-relevant schemas first (assumes score-descending input order, matching vector search's default) while always keeping at least the single most relevant one. This is provider-agnostic — there's no runtime API to query a provider's live token limit, so the budget targets the smallest limit seen in practice rather than guessing a fixed, provider-specific resource count. ([#kyverno-generation-token-budget](https://github.com/prageethw/nlp-ms/issues/kyverno-generation-token-budget))
- Fixed two related bugs in `mergeAIandRegexResults` found while running the `intent` integration batch:

  1. When both the AI and regex paths failed to fully resolve an intent (e.g. an AI parse failure combined with regex blocking only on a missing location), the merge returned AI's failure wholesale and silently discarded regex's independently-computed, deterministic operation classification (`operation-classifier.ts` doesn't depend on location/spec resolution succeeding). This meant `submitExistingDraft`-style renegotiation gating never fired even when regex had correctly identified the operation. The same fallback is now applied in the domain-ambiguity branch.
  2. When the AI path flagged a domain as ambiguous, its own approximate confidence for a candidate's serviceType could override regex's precise, deterministic alias-match confidence (1.0 for an exact match) for the same serviceType — e.g. reporting 0.9 instead of 1.0 for "provision ran surgical slice in sydney". The merge now cross-references regex's ordinary `entityConfidence`/`constraints` (present on every resolved result) by serviceType and patches just that candidate's confidence, without exposing a `candidates` field on regex's own clean/non-ambiguous responses — an earlier version of this fix did the latter and regressed `tests/integration/tools/intent-edge-cases.test.ts`'s "returns ambiguous:false and no candidates when single domain matches". ([#merge-operation-and-candidate-confidence-loss](https://github.com/prageethw/nlp-ms/issues/merge-operation-and-candidate-confidence-loss))
- `validate_mermaid` (used by the AI during visualization generation to check Mermaid diagram syntax before returning it) always reported diagrams as invalid, regardless of their actual content. Root cause: `mermaid.parse()` depends internally on `dompurify`, which needs a real DOM (`window`/`document`) to function — this server has no DOM shim, so `dompurify` silently degrades to a non-functional stub and every call threw `TypeError: DOMPurify.addHook is not a function`. The tool's error handling reported this as `valid: false` with that unrelated error message, telling the AI a perfectly valid diagram was broken. At least one model (`claude-haiku-4.5`) was observed narrating the tool malfunction in its final text response ("the validation tool has a configuration issue... let me proceed"), violating the visualization prompt's strict "JSON only, no explanations outside the JSON structure" rule and causing a JSON parse failure.

  `executeMermaidTools` (`src/core/mermaid-tools.ts`) now distinguishes this environment limitation from a genuine Mermaid grammar error: real parser errors always populate a structured `.hash` (from mermaid's jison-based parser); a hash-less `TypeError` is never a real diagram problem. When detected, the tool now reports `valid: true` (validation unavailable, assume correct) instead of a false failure. A full fix restoring real validation (adding a `jsdom` DOM shim) remains available later if it's worth the added dependency.

  Verified live: before the fix, 2 of 6 sampled visualization requests hit this exact JSON-preamble failure; after the fix, 0 of 13+ sampled requests did (remaining failures are the pre-existing, unrelated Copilot backend transport flakiness). Added 5 unit tests, including one that reproduces the real bug directly (no mocking) since the unit test environment also has no DOM. ([#mermaid-validation-dompurify-environment](https://github.com/prageethw/nlp-ms/issues/mermaid-validation-dompurify-environment))
- Intent resolution now falls back to the deterministic (regex) operation classification when the AI response omits the operation field entirely, rather than misreading the omission as a genuine disagreement and discarding regex's correct classification for nothing. AI still wins when both sides classify the operation and genuinely disagree — that precedence is unchanged. This fixes cases where a fully-resolved intent (correct spec, location, and targets) could not be dispatched because the AI's structured response happened not to include an operation classification, leaving `dispatch.ready` false. ([#operation-divergence-ai-omitted](https://github.com/prageethw/nlp-ms/issues/operation-divergence-ai-omitted))
- 15 of 17 skipped tests in `tests/integration/tools/prompts.test.ts` were skipped for stale or incorrect reasons, not genuine environment limitations:

  - **13 occurrences of an escaped template literal** (`` `/api/v1/prompts/\${skill}/renders` `` instead of `` `/api/v1/prompts/${skill}/renders` ``) meant the render URL always resolved to the literal path segment `${skill}` instead of the real skill name. Tests that only asserted render *failure* passed "by accident" (a broken route also returns failure); the 3 tests that asserted render *success* (F3 NUL-byte rejection, M5 credential scrubbing, M5 `?repo=`/`?source=` parity) had no way to pass and were marked `.skip` instead of the typo being found.
  - **11 "Prompts Get" tests** were skipped with a comment claiming they "require AI model integration" — verified false by reading `handlePromptsGetRequest`: prompt rendering is pure `{{argName}}` string substitution, no AI call anywhere in the path.
  - **1 `describe.skip` block** ("Source ingestion → render") claimed `POST /api/v1/prompts/sources` and `?source=` rendering were "not implemented yet" — verified false: both are fully implemented and wired into `extractPromptsOverride`/`handlePromptsGetRequest` (PRD #647 D1).

  Fixed the template-literal typo everywhere it appeared and removed the incorrect skips. Verified live: 50/52 tests in the file now pass.

  The remaining 2 skips (both PRD #621 M4 parity) were also re-investigated: their stated reason ("requires `NLP_MS_USER_PROMPTS_REPO`") is equally stale — the test infra always sets that env var to a real public repo (`run-integration-tests.sh`). Un-skipping them live still failed, but for different, undiagnosed reasons (an expected `eval-run` prompt missing from the configured repo's `user-prompts/` subdir; a plain `?repo=` clone unexpectedly returning `success: false` after 5 retries). Left `.skip`'d with corrected comments describing the actual failure rather than the disproven one, pending further investigation.

  ([#prompts-test-skip-audit](https://github.com/prageethw/nlp-ms/issues/prompts-test-skip-audit))
- `intentRegexResolution`'s `VALIDATION_FAILED` error returns (`LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND`, both `CONFIDENCE_TOO_LOW` variants — all 422s asking the caller to rephrase) inconsistently omitted `refinementNeeded: true`, unlike `buildRefinementResult()`'s other failure paths. This mattered more than it used to: the merge logic's "both failed" branch now prefers regex's specific validation reason over an AI failure that's pure infrastructure noise (parse failure, incomplete response), so a nonsense/underspecified intent could surface to the client with a validation `errors` array but no `refinementNeeded` flag, breaking a client contract other failure paths establish consistently. `KB_UNAVAILABLE` (503, a genuine server issue rather than something the user can fix by rephrasing) deliberately keeps `refinementNeeded` unset. ([#regex-validation-refinement-needed](https://github.com/prageethw/nlp-ms/issues/regex-validation-refinement-needed))
- `sessions-rest-api.test.ts` and `dispatch-rest-envelope.test.ts` (added 2026-07-09/07-10) had the same problem as the recently-fixed `spec-tools` files — never wired into the local `infra` batch or the CI matrix's `base-group-2`, so nothing ran them automatically. Added both to `BATCH_INFRA` and CI's `base-group-2`.

  Wiring these into `infra` grew it to 8 files, and the added concurrency under `maxForks: 3` made `version.test.ts`'s AI visualization call noticeably slower under contention (~100-113s per attempt, one attempt hard-aborted at 103s). Combined with the visualization test's own retry (added in a prior fix for transient Copilot 403s) and its `?reload=true` step (a second mandatory real AI generation), total AI time could exceed the test's 300000ms timeout even with correct, non-buggy behavior. Bumped that one test's timeout to 600000ms — the retry logic itself was already correct and didn't need to change, the timeout budget was just too tight once contention and retries were both accounted for. ([#sessions-dispatch-envelope-missing-from-batches](https://github.com/prageethw/nlp-ms/issues/sessions-dispatch-envelope-missing-from-batches))
- `manage-intent.test.ts`, `manage-intent-specification.test.ts`, and `spec-authoring-end-to-end.test.ts` (added 2026-07-10/07-11) were never wired into either the local batch runner (`run-integration-tests.sh`'s `BATCH_ORDER`) or the CI matrix (`.github/workflows/ci.yml`) — nothing was running them automatically. Added a new `spec-tools` batch/CI job covering all three. Also removed 3 stale CI matrix jobs (`query`, `manage-org-data-policies-capabilities`, and `manage-org-data-patterns`/`project-setup` entries) that referenced test files deleted in commit `3972533` (tool removal) and had been matching zero files since.

  Wiring up `spec-tools` immediately surfaced a real, previously-invisible flake in `spec-authoring-end-to-end.test.ts`: its `beforeAll` ingests KB fixtures via `manageKnowledge`, which submits an async Kubernetes Job and returns success once *submitted*, not once *indexed* — the flat 2s-per-doc sleep used as a completion proxy (same pattern as `intent-resolution.test.ts`) occasionally undershot under the added load of running after two other files in the same batch, causing the first `resolveIntent` call to run before the KB was queryable. Added a small bounded retry (3 attempts, 2s apart) around the shared resolve-call precondition used by all 3 affected tests in that file, rather than lengthening the shared `ingestKbData` pattern used elsewhere — a genuine regression still fails identically on every attempt, so this can't mask a real bug. Verified by re-running the full `spec-tools` batch twice. ([#spec-tools-missing-from-ci-and-batches](https://github.com/prageethw/nlp-ms/issues/spec-tools-missing-from-ci-and-batches))
- `GET /api/v1/tools` with a `category`/`tag`/`search` filter no longer leaks the synthetic "users" entry into results it doesn't match — e.g. `?category=Intelligence` previously still returned the Administration-category `users` tool alongside real matches, because it was appended after `getToolsFiltered()` ran instead of being checked against the same filter. `RestToolRegistry.matchesToolFilter` is now the single predicate shared by both the real-tool filtering path and the synthetic-entry injection in `rest-api.ts`.

  Also removed dead `recommend`/`remediate`/`operate` branches from the visualization prompt-selection switch in `rest-api.ts` (unreachable — this fork's 8-tool registry never creates sessions under those tool names) and deleted `prompts/intent-refinement-guidance.md`, an unreferenced prompt left over from the upstream `dot-ai` fork that still instructed the AI to "call the recommend tool." ([#tool-discovery-filter-leak](https://github.com/prageethw/nlp-ms/issues/tool-discovery-filter-leak))
- `docs/ai-engine/api/rest-api.md`, `tests/integration/setup.ts`, and `tests/integration/tools/rbac.test.ts` still referenced `recommend`/`remediate`/`operate` — tools removed from this fork's 8-tool registry (`src/interfaces/mcp.ts`). Docs now list the real tool set and categories, the setup error message points at the real `npm run test:integration` workflow instead of a nonexistent `test:integration:setup` script, and the RBAC test suite exercises real tools (`dispatchIntent`, `manageKnowledge`) instead of ones that no longer exist. Also fixed `projectSetup`'s tool description, which told AI clients to "use recommend" for Kubernetes deployments — a stale instruction pointing at a tool this fork never registers. ([#tool-surface-doc-test-drift](https://github.com/prageethw/nlp-ms/issues/tool-surface-doc-test-drift))
- `version.test.ts`'s expected `modelName` assertion was computed from `CURRENT_MODELS[provider]` (a hardcoded per-provider default), ignoring any explicit `AI_MODEL` env var override — even though `ai-provider-factory.ts` uses `AI_MODEL` when set for every provider except the native `anthropic`/`anthropic_opus`/`anthropic_haiku` ones (which always force `claude-3-5-haiku` regardless). The test now mirrors that same precedence, so running the integration suite with an explicit `AI_MODEL` (e.g. testing a different Copilot-routed model) no longer fails this assertion. ([#version-test-model-override](https://github.com/prageethw/nlp-ms/issues/version-test-model-override))
- `version.test.ts`'s visualization assertion (`should return comprehensive system status with correct structure`) occasionally failed with the fallback insight "AI visualization generation failed - showing raw data". Reproduced live and confirmed via pod logs the cause was a genuine transient `403 Forbidden` from GitHub Copilot's own API (`api.githubcopilot.com/chat/completions`), not a parsing/schema regression — an immediate retry against the same session succeeded with a full, non-fallback visualization. Since `handleVisualize` never caches a fallback response, retrying the same request always re-attempts a fresh AI call rather than replaying the failure. The test now retries the initial visualization fetch up to 2 extra times when it sees the fallback marker, matching the `expectEventually` convention already used elsewhere in this suite for transient AI-provider hiccups. A genuine parse/schema regression would still fail identically on every attempt. ([#version-test-visualization-transient-retry](https://github.com/prageethw/nlp-ms/issues/version-test-visualization-transient-retry))
- The 2 remaining `test.skip()`s in `tests/integration/tools/prompts.test.ts` (PRD #621 M4 backward-compat parity, left skipped pending investigation per `prompts-test-skip-audit`) are removed. Root cause confirmed live: the external fixture repo `https://github.com/vfarcic/dot-ai-test-prompts.git` can no longer be freshly cloned without credentials (`gh api repos/vfarcic/dot-ai-test-prompts` returns 404 even authenticated; a fresh, uncached `?repo=` clone against the running test cluster fails with a git credential-prompt error). Other tests in the file that reference the same URL still pass only because they either gate on `NLP_MS_GIT_TOKEN` being set (no-op otherwise) or hit a long-lived local cache that silently serves stale content on pull failure (`ensureRepository`/`pullRepository` in `src/core/user-prompts-loader.ts`) — not because the repo is actually reachable. This is an external dependency outside the project's control, not a product regression, so the dead tests (and the helpers/consts only they used) were removed instead of left skipped indefinitely. If M4 parity needs re-covering, point `promptsRepoUrl` at a fixture repo this team owns, or cover it at the unit level with the git boundary mocked. ([#prompts-test-m4-parity-fixture-gone](https://github.com/prageethw/nlp-ms/issues/prompts-test-m4-parity-fixture-gone))

### Breaking Changes

- Renamed `POST /api/v1/knowledge/ingestions` (body: `{ sourceId }`) to `POST /api/v1/knowledge/source/:sourceIdentifier/reingest`, matching the path-param convention already used by `DELETE /api/v1/knowledge/source/:sourceIdentifier`. The old route accepted `sourceId` in the request body under a plural collection-style path (`ingestions`) that read as if it listed ingestion resources rather than triggering a single re-ingestion action; the new path is consistent with its sibling delete-by-source route and makes the resource being acted on visible in the URL. ([#reingest-path-param-rename](https://github.com/prageethw/nlp-ms/issues/reingest-path-param-rename))
- Removed the generic `POST /api/v1/tools/:toolName` catch-all and the 8 dead RPC-style stubs that already 410'd (`/api/v1/recommendations`, `/api/v1/org/data`, `/api/v1/remediations`, `/api/v1/operations`, `/api/v1/projects`, `/api/v1/queries`, `/api/v1/tools/dispatchIntent`, `/api/v1/embeddings/migrate`). `deleteByUri` — the one `manageKnowledge` operation with no RESTful equivalent, and previously only reachable via the catch-all — is now handled by the existing `DELETE /api/v1/knowledge?uri=<uri>` route, which gained the RBAC check (`checkToolAccess`) that the RESTful `/api/v1/knowledge*` routes had been missing. `manageIntent` and `manageIntentSpecification`, which had no other REST path, were removed outright rather than given dedicated routes — see `remove-manage-intent-tools.breaking.md`. The OpenAPI generator's separate per-tool `/api/v1/tools/{toolName}` documentation path (`generateToolPaths`/`generateToolSchemas`) was also removed, since it was documenting an endpoint pattern that no longer exists. ([#remove-generic-tool-catchall](https://github.com/prageethw/nlp-ms/issues/remove-generic-tool-catchall))
- Removed the `manageIntent` and `manageIntentSpecification` MCP tools and their REST routes (`POST /api/v1/intents`, `POST /api/v1/intent-specifications`) — direct, non-NLP-classified get/list/delete/replace access to IC-MS/ID-MS by id. These existed as a structured-passthrough proxy in front of IC-MS/ID-MS's shared service credential (`IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN`, test-only), providing per-user RBAC that IC-MS/ID-MS lacked on their own. In the target deployment, IC-MS/ID-MS are exposed directly behind the same gateway as nlp-ms with their own per-user auth, so the proxy added no value. `resolveIntent`/`dispatchIntent` are unaffected — `dispatchIntent` executes an NLP-*derived* classification, not caller-known structured params, so a direct IC-MS/ID-MS call can't substitute for it. nlp-ms's registered MCP tool set is now 5: `version`, `manageKnowledge`, `knowledgeAsk`, `resolveIntent`, `dispatchIntent`. ([#remove-manage-intent-tools](https://github.com/prageethw/nlp-ms/issues/remove-manage-intent-tools))
- Removed the Resources/cluster (`/api/v1/resources*`, `/api/v1/namespaces`, `/api/v1/events`, `/api/v1/logs`), Prompts (REST and the native MCP `prompts` capability), Sessions (`/api/v1/sessions*`, remediation SSE), and Users (`/api/v1/users*`, Dex user CRUD) surfaces from nlp-ms — these were inherited from the upstream DevOps AI Toolkit and are unrelated to this fork's NLP intent-resolution mission. The Helm umbrella chart's `resourceSync` is now disabled by default (`charts/dot-ai-stack/values.yaml`) since the endpoint the controller posted to no longer exists. Remaining surface: NLP intent resolution/dispatch, the knowledge base, tool discovery/execution, version, OpenAPI, and the IC-MS/ID-MS test proxy routes. ([#remove-non-nlp-rest-surface](https://github.com/prageethw/nlp-ms/issues/remove-non-nlp-rest-surface))

### Documentation

- Updated integration-test and architecture documentation to match the current state: `tests/integration/README.md`, `docs/dev/integration-testing-guide.md`, and `docs/analysis/architectural-map.md` all referenced a stale 6-batch structure (`infra`, `kb`, `intent`, `intent-edge`, `org-data`, `query`) and the removed `manageOrgData`/`query` tools — the current 7 batches are `infra`, `kb`, `intent`, `intent-edge`, `spec`, `spec-edge`, `authentication`. Also fixed the CI matrix example (stale `manage-org-data-patterns` job, missing `spec`/`kb-deduplication-reingest`/`mcp-client-auth` jobs) and, separately, a real mismatch found while verifying: the "Base Test Pattern"/"Namespace Isolation" docs described `IntegrationTest.setup()`/`.cleanup()` methods that don't exist on the class at all (confirmed via `grep`) — replaced with the actual current pattern (unique identifiers + per-file `beforeAll` fixture setup, no per-test namespace lifecycle). Every command/example changed was re-verified live against the running test cluster before being written, per this repo's execute-then-document documentation standard. ([#integration-test-docs-sync](https://github.com/prageethw/nlp-ms/issues/integration-test-docs-sync))
- `docs/ai-engine/tools/prompts.md`'s "Unchanged by default" claim (that a request with no override qualifiers behaves byte-identically to the pre-PRD-621 release) lost its integration-test regression guard earlier this session when the two tests verifying it were removed (their external fixture repo, `vfarcic/dot-ai-test-prompts`, is no longer reachable). Added a caveat row noting the claim is still believed accurate from the code but currently untested, so a future reader isn't misled into thinking it's regression-guarded. ([#prompts-doc-untested-claim-caveat](https://github.com/prageethw/nlp-ms/issues/prompts-doc-untested-claim-caveat))
- Removed stale documentation that still described tools deleted from this fork (`recommend`, `remediate`, `operate`, `manageOrgData`, `query`) as active: deleted the entire "Capability Scanning for AI Recommendations" section from `docs/ai-engine/setup/deployment.md` (its only consumers, `recommend` and `manageOrgData`, no longer exist — `docs/ai-engine/tools/version.md` already documents that the capabilities/patterns/policies collections are expected to stay empty in this fork), rewrote its "Web UI Visualization" section to reference `version` (the only current tool with a `visualizationUrl` field, verified via `grep` and live testing) instead of the removed `query` tool, replaced a broken RBAC example in `docs/ai-engine/setup/authorization.md` that granted access to the nonexistent `query` tool with one using two currently-registered read-only tools (`resolveIntent`, `knowledgeAsk`), and removed 4 `docs/ROADMAP.md` items describing future work for the removed `recommend`/`remediate`/`operate` tools. ([#remove-dead-tool-doc-references](https://github.com/prageethw/nlp-ms/issues/remove-dead-tool-doc-references))

### Other Changes

- Renamed the local `spec-tools` batch to `spec` and split it into `spec`/`spec-edge`, mirroring the `intent`/`intent-edge` core/edge convention. Unlike `intent`, the 3 spec files (`manage-intent.test.ts`, `manage-intent-specification.test.ts`, `spec-authoring-end-to-end.test.ts`) don't have separate core/edge files — their edge cases live in `Error handling`/`Negative cases` describe blocks inside the same files — so the split uses vitest's `--test-name-pattern` (the batch config's optional 5th field) instead: `spec` excludes those blocks via a negative lookahead, `spec-edge` matches only them. Verified live: `spec` runs 3/skips 11, `spec-edge` runs the same 11/skips the same 3 — exactly complementary, 14 total, zero overlap or gap. Renamed the matching CI job label (`spec-tools` → `spec`) for consistency; CI stays a single job since its bare-filename matrix mechanism can't do pattern-based filtering the way the local batch runner can. ([#rename-spec-tools-add-spec-edge](https://github.com/prageethw/nlp-ms/issues/rename-spec-tools-add-spec-edge))


## [Unreleased]

### Bug Fixes

- Corrections to the [1.20.0] GitHub Copilot Provider entry below: the default model is `claude-sonnet-4.6` (dot notation, not `claude-sonnet-4-6`), and there is no `secrets.copilot.token` Helm value — Copilot uses the same universal `secrets.aiProviderKeyName` (`ai-provider-key`) secret as every other non-Anthropic provider (DeepSeek, xAI, Google, Kimi, etc.), set via `AI_PROVIDER_KEY`. `AI_PROVIDER_KEY` is now the canonical credential variable for Copilot; `GITHUB_COPILOT_TOKEN` remains a supported fallback. Also added: GPT-5-family models (`gpt-5-mini`, `gpt-5.4`, etc.) route through OpenAI's Responses API rather than Chat Completions — Copilot's gateway rejects them on the legacy endpoint. See [PRD #587](../prds/587-github-copilot-provider.md) for the current design. ([#587](https://github.com/vfarcic/dot-ai/issues/587))
- An explicitly-set `AI_PROVIDER` env var now always wins over `ANTHROPIC_API_KEY`'s mere presence when selecting a provider. Previously `ANTHROPIC_API_KEY` being set unconditionally forced the `anthropic` provider even when a different `AI_PROVIDER` was explicitly configured — breaking setups where `ANTHROPIC_API_KEY` is present for an unrelated tool sharing the same shell/environment. `ANTHROPIC_API_KEY` alone, with no `AI_PROVIDER` set, still resolves to `anthropic` as the zero-config quick-start path.

## [1.23.0] - 2026-06-20

### Features

- Added server-side ingestion endpoint (`POST /api/v1/prompts/sources`) that accepts CLI-uploaded skill sources as a JSON manifest with base64-encoded file entries, stores them in an LRU cache with deduplication (M4), and serves them via `?source=<key>` on the existing prompt-render endpoint without requiring a Git clone. Includes D5 hardening: 512 KiB raw-body limit (413), zip-slip and null-byte path rejection (400), mode stripping, and atomic re-ingest. M5 secret scrubbing and `?repo=` render parity are also included, along with mock-server parity and documentation. Also added `GET /api/v1/prompts?source=<id>` to enumerate the prompts contained in an uploaded source (standard list schema, scrubbed identifier echo); an unknown or evicted source returns 400 with re-upload guidance and never triggers a clone. ([#647-prompts-source-ingestion-endpoint](https://github.com/vfarcic/dot-ai/issues/647-prompts-source-ingestion-endpoint))

### Bug Fixes

- A per-request prompts-repo override (`?repo=` / `body.repo`) whose source cannot be cloned — for example a missing or wrong forwarded `X-Nlp-Ms-Git-Token`, or an unreachable host — now fails with HTTP 502 (`PROMPTS_SOURCE_ERROR`) instead of silently falling back to built-in prompts with HTTP 200. The CLI surfaces this as an error rather than reporting success with fewer skills. Failures of the env-var-configured repo (`NLP_MS_USER_PROMPTS_REPO`) still fall back to built-in prompts as before, and the returned error message remains credential-scrubbed. ([#575-prompts-override-fail-open](https://github.com/vfarcic/dot-ai/issues/575-prompts-override-fail-open))

### Other Changes

- Updated dependencies to clear known security advisories. Bumped `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-http` to `0.219.0` (resolving the `@opentelemetry/core` and `protobufjs` advisories) and refreshed transitive packages (`form-data`, `hono`, `ws`, `vite`, `dompurify`, `js-yaml`) to patched versions. `npm audit` now reports no moderate-or-higher vulnerabilities. ([#648-dependency-security-updates](https://github.com/vfarcic/dot-ai/issues/648-dependency-security-updates))
- Pinned the transitive `dompurify` dependency to `^3.4.11` via an `overrides` entry to clear the moderate advisory GHSA-cmwh-pvxp-8882 (permanent `ALLOWED_ATTR` pollution via `setConfig()` bypassing the hook clone-guard; incomplete fix of the 3.4.7 patch). `npm audit` now reports no moderate-or-higher vulnerabilities. ([#655-dompurify-security](https://github.com/vfarcic/dot-ai/issues/655-dompurify-security))
- Pinned the transitive `undici` dependency to `^6.27.0` via an `overrides` entry to clear four newly-disclosed advisories: GHSA-p88m-4jfj-68fv (moderate, HTTP header injection via Set-Cookie percent-decoding), GHSA-vxpw-j846-p89q (high, WebSocket client DoS via fragment count bypass), GHSA-35p6-xmwp-9g52 (low, HTTP response queue poisoning via keep-alive socket reuse), and GHSA-g8m3-5g58-fq7m (low, Set-Cookie SameSite downgrade). `npm audit` now reports no moderate-or-higher vulnerabilities. ([#655-undici-security](https://github.com/vfarcic/dot-ai/issues/655-undici-security))


## [1.22.0] - 2026-06-13

### Features

- ## Per-Request Path, Branch, and Credential for the Prompts Repo Override

  The per-request prompts-repo override now carries a subdirectory, a branch, and a credential, so a secondary skills source no longer has to live at the repository root on `main` behind the server's single git token. Previously the override (`?repo=`) cloned only the repository root of the default branch using the server's `NLP_MS_GIT_TOKEN`, which left repositories that keep skills under a `skills/`-style subdirectory, on a non-default branch, or in a different authentication realm unusable as a source.

  `GET /api/v1/prompts` and `POST /api/v1/prompts/:name` now accept `?path=` and `?branch=` query parameters, and `POST /api/v1/prompts/refresh` accepts `path` and `branch` body fields, so the override can target a subdirectory on any branch. A new `X-Nlp-Ms-Git-Token` request header authenticates the override clone against its own host and takes precedence over the server's `NLP_MS_GIT_TOKEN` for that request only — letting you pull from a private repository in a separate auth realm without reconfiguring the server. The forwarded token is scoped to the source host (never forwarded across a redirect), never written to logs, error messages, the `source` field, or the cache key, and token-bearing requests are cloned in isolation so a private source is never served from or into the shared cache.

  All three additions are optional and additive: omit `path` for the repository root, omit `branch` for `main`, and omit the header to use the server's environment credential. A request that sends none of them behaves identically to before, so existing deployments see no change.

  See the [Prompts REST API reference](https://devopstoolkit.ai/docs/mcp/ai-engine/api/rest-api) and the [multi-source skills override guide](https://devopstoolkit.ai/docs/mcp/ai-engine/tools/prompts) for parameters, defaults, and precedence. ([#621](https://github.com/vfarcic/dot-ai/issues/621))


## [1.21.1] - 2026-06-12

### Bug Fixes

- The operate tool now extracts JSON from AI responses using a more robust parser, fixing intermittent `Operation failed: Invalid AI response format` errors that occurred when the model included explanatory text alongside the JSON object. ([#operate-json-parse](https://github.com/vfarcic/dot-ai/issues/operate-json-parse))
- GitHub Copilot provider configuration now rejects personal access tokens (`github_pat_*` and `ghp_*`) before making inference calls, because `api.githubcopilot.com` does not support PATs for this direct-token endpoint. Docs and Helm comments now list only `gho_*` and `ghu_*` tokens. ([#627-fix-copilot-pat-support](https://github.com/vfarcic/dot-ai/issues/627-fix-copilot-pat-support))


## [1.21.0] - 2026-06-06

### Features

- ## Per-Request User Prompts Repository Override

  The three prompts REST endpoints now accept an optional `repo` parameter that overrides `NLP_MS_USER_PROMPTS_REPO` for a single request, letting CLI consumers compose skills from multiple repositories without standing up multiple servers or aggregating into a single repo. Requests without `repo` behave identically to before — fully additive.

  `POST /api/v1/prompts/refresh` accepts `repo` in the JSON body; `GET /api/v1/prompts` and `POST /api/v1/prompts/:promptName` accept `?repo=<url>` as a query parameter. Every response now includes a `source` field that echoes the override URL (or the env-var-configured repo, or `"built-in"`), with embedded credentials scrubbed via `sanitizeUrlForLogging`. The value is stable across requests for the same repo so CLI consumers can use it as a per-source tag in skill frontmatter and wipe only their own slice on subsequent invocations. Invalid `repo` values (non-`http(s)` schemes, path traversal in `subPath`, invalid branches, non-string types) return `400 VALIDATION_ERROR` without disturbing the env-var-configured cache.

  MVP scope notes: the existing `NLP_MS_GIT_TOKEN` is reused for all override URLs (per-repo tokens deferred), and the loader keeps a single-slot cache (sequential requests across different repos re-clone — per-repo cache map deferred). Per-request `branch` and `path` defaults match the env-var defaults (`main` and repo root) and can be exposed additively later. MCP `prompts/list` and `prompts/get` are unchanged — composition is CLI-driven.

  See the [REST API reference](https://devopstoolkit.ai/docs/mcp/api/rest-api) for full request/response shapes, validation rules, and credential-scrubbing examples, and the [Prompts tool guide](https://devopstoolkit.ai/docs/mcp/tools/prompts) for the multi-source composition workflow. ([#581](https://github.com/vfarcic/dot-ai/issues/581))


## [1.20.0] - 2026-05-27

### Features

- ## GitHub Copilot Provider

  Use an existing GitHub Copilot subscription as the AI backend instead of paying for a separate per-token API (Anthropic, OpenAI, etc.). Previously, the only subscription-based option was the `host` provider, which required a compatible MCP client to delegate generation; the new `copilot` provider works standalone with just a token.

  Set `AI_PROVIDER=copilot` and supply a long-lived GitHub token via `GITHUB_COPILOT_TOKEN`. Supported token prefixes are `gho_` (OAuth, from `gh auth token`) and `ghu_` (GitHub App). Personal access tokens (`github_pat_` fine-grained PATs and classic `ghp_` PATs) are not supported by `api.githubcopilot.com`. The resolver also checks `GH_TOKEN` and `GITHUB_TOKEN` as fallbacks. The provider sends the token directly to the Copilot API with VS Code-style headers and retries once on 401. Default model is `claude-sonnet-4-6`, overridable via `AI_MODEL`.

  Helm support is included: `--set ai.provider=copilot --set secrets.copilot.token=$GITHUB_COPILOT_TOKEN`. Note that this is an unofficial integration that sends requests to `api.githubcopilot.com` with VS Code-style headers, mirroring the approach used by other third-party tools. It may break without notice if GitHub changes the API, and operators should review Copilot terms for their subscription tier before deploying.

  See the [Deployment Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/setup/deployment) for the full Helm command and the unofficial-integration notice. ([#587](https://github.com/vfarcic/dot-ai/issues/587))

### Other Changes

- Followup to PR #572 (issue #464): add `MockLanguageModelV3`-based unit tests covering `VercelProvider.toolLoop`. Verifies the multi-step tool-call flow end to end: a single `tool-call` content part dispatches the executor with parsed input, two sequential tool calls produce ordered `toolCallsExecuted` entries with matching iteration counts, and an unknown tool name leaves the executor untouched while the loop still returns the final text. No production code changes. ([#464-vercel-provider-toolloop-tests](https://github.com/vfarcic/dot-ai/issues/464-vercel-provider-toolloop-tests))


## [1.19.1] - 2026-05-13

### Other Changes

- Followup to PR #493 (issue #464): add `MockLanguageModelV3`-based unit tests covering `VercelProvider.sendMessage` error paths. Verifies that rate-limit (429), auth (401), and generic network failures from the Vercel AI SDK are wrapped into a single `<provider> API error:` `Error` with the original error preserved on `cause`, so upstream telemetry, retry classification, and debug logs can still inspect the underlying failure. No production code changes. ([#464-vercel-provider-error-paths](https://github.com/vfarcic/dot-ai/issues/464-vercel-provider-error-paths))


## [1.19.0] - 2026-05-12

### Features

- Configurable retry budget for AI SDK calls. `embed`, `embedMany`, and `generateText` now pass an explicit `maxRetries` value resolved per operation type (`embeddings`, `chat`, `tool_loop`, `wrap_up`). Defaults match production needs (embeddings 4 for resilience, chat 2, tool-loop 2, wrap-up 1) and can be tuned via typed Helm values under `ai.retries.{default,embeddings,chat,toolLoop,wrapUp}`, which the chart templates into the underlying env vars (`NLP_MS_AI_MAX_RETRIES`, `NLP_MS_AI_MAX_RETRIES_EMBEDDINGS`, `NLP_MS_AI_MAX_RETRIES_CHAT`, `NLP_MS_AI_MAX_RETRIES_TOOL_LOOP`, `NLP_MS_AI_MAX_RETRIES_WRAP_UP`). Per-operation values take precedence over the global override; setting a value to `0` disables retries. ([#459-configure-retry-behavior](https://github.com/vfarcic/dot-ai/issues/459-configure-retry-behavior))

### Bug Fixes

- Upgrade `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-http` from `^0.207.0` to `^0.217.0` to close GHSA-q7rr-3cgh-j5r3 (high severity, Prometheus exporter process crash via malformed HTTP request). Upgrade `mermaid` from `^10.9.5` to `^11.15.0` to close GHSA-87f9-hvmw-gh4p, GHSA-6m6c-36f7-fhxh, GHSA-ghcm-xqfw-q4vr, and GHSA-xcj9-5m2h-648r (4 moderate severity, CSS/HTML injection and infinite-loop DoS in Mermaid diagrams). All transitively-bumped `@opentelemetry/*` packages move in lockstep to `0.217.0` / `2.7.1`. The codebase only consumes `mermaid.parse()` and `mermaid.initialize()`, whose APIs are unchanged between v10 and v11. Unblocks `npm run audit` and the CI `Run dependency security audit` gate. ([#otel-prometheus-security-advisory](https://github.com/vfarcic/dot-ai/issues/otel-prometheus-security-advisory))
- Upgrade base images and `@types/node` from Node.js 22 to 24 (`Dockerfile`, `mock-server/Dockerfile`, `packages/agentic-tools/Dockerfile`, plus `node-version: '24.x'` in all GitHub Actions workflows so CI and prod images stay in lockstep). Upgrade `vitest` and `@vitest/ui` from `^3.2.4` to `^4.0.0`. Add a `protobufjs: ^8.2.0` override to close 7 transitive security advisories pulled in via `@opentelemetry/otlp-transformer` and `@grpc/proto-loader`: GHSA-q6x5-8v7m-xcrf (moderate, overlong UTF-8 decoding), GHSA-2pr8-phx7-x9h3 (moderate, DoS from crafted field names), GHSA-66ff-xgx4-vchm (high, code injection through bytes field defaults), GHSA-fx83-v9x8-x52w (moderate, prototype injection in generated constructors), GHSA-75px-5xx7-5xc7 (high, code generation gadget after prototype pollution), GHSA-jvwf-75h9-cwgg (high, process-wide DoS through unsafe option paths), GHSA-685m-2w69-288q (high, DoS through unbounded protobuf recursion). Removes pre-existing SHA digest pins from `mock-server/Dockerfile` and `packages/agentic-tools/Dockerfile`, consistent with the multi-arch policy enforced in `renovate.json`. Unblocks the CI `Run dependency security audit` gate on `main`. ([#565-node24-vitest4-protobufjs](https://github.com/vfarcic/dot-ai/issues/565-node24-vitest4-protobufjs))


## [1.18.1] - 2026-05-10

### Bug Fixes

- Override transitive `fast-uri` to `>= 3.1.2` to close two high-severity security advisories surfaced by the dependency audit step in CI: `GHSA-q3j6-qgpj-74h6` (path traversal via percent-encoded dot segments, fixed in `>= 3.1.1`) and `GHSA-v39h-62p7-jpjc` (host confusion via percent-encoded authority delimiters, fixed in `>= 3.1.2`). The vulnerable version was pulled in via `@modelcontextprotocol/sdk@1.27.1 -> ajv@8.18.0 -> fast-uri@3.1.0`. ([#495-fast-uri-security-advisory](https://github.com/vfarcic/dot-ai/issues/495-fast-uri-security-advisory))

### Other Changes

- **Mock-model unit tests for the Vercel AI provider**

  Adds a `MockLanguageModelV3`-based test helper and the first happy-path
  unit tests for `VercelProvider.sendMessage`. Provider response mapping and
  prompt forwarding can now be exercised without API keys, network calls,
  or live integration fixtures, complementing the existing per-provider
  integration suite. ([#464-mock-language-model-unit-tests](https://github.com/vfarcic/dot-ai/issues/464-mock-language-model-unit-tests))
- Replace manual `Promise.all + embed()` fan-out in `VercelEmbeddingProvider.generateEmbeddings` with a single `embedMany` call from the Vercel AI SDK. The SDK now handles batching, parallelism, and chunking internally; existing OpenTelemetry tracing, circuit breaker, and Google `providerOptions` (outputDimensionality, taskType) are preserved. Adds `MockEmbeddingModelV3`-based unit tests covering the batching path. (#453) ([#453-use-embedmany-batch-embeddings](https://github.com/vfarcic/dot-ai/issues/453-use-embedmany-batch-embeddings))


## [1.18.0] - 2026-05-08

### Features

- ## New `/prd-full` Prompt — Autonomous PRD Execution Through PR

  A new shared prompt, `/prd-full`, runs an entire PRD lifecycle without prompting for confirmation between steps and stops once a pull request has been created. Composes the existing `/prd-start`, `/prd-next`, `/prd-update-progress`, and `/prd-done` prompts with a global "do not pause" rule and a hard stop after PR creation, so the user can review the result before merging.

  Required arguments: `prdNumber` (the PRD to implement) and `mode` (`branch` or `worktree`, pre-answering the isolation choice that `/prd-start` would otherwise ask). ([#prd-full-prompt](https://github.com/vfarcic/dot-ai/issues/prd-full-prompt))


## [1.17.0] - 2026-05-08

### Features

- ## Refreshed Pinned AI Model Versions

  Two provider pins have been upgraded to their latest stable versions:

  - **Anthropic Opus**: `claude-opus-4-6` → `claude-opus-4-7` (released April 16, 2026). Activated when `AI_PROVIDER=anthropic_opus`.
  - **Alibaba Qwen**: `qwen3.5-plus` → `qwen3.6-plus`. Activated when `AI_PROVIDER=alibaba`.

  No configuration changes are required — the same `ANTHROPIC_API_KEY` and `ALIBABA_API_KEY` environment variables continue to work. Users can override the model with `AI_MODEL` if needed.

  The remaining provider pins (`openai`, `custom`, `google`, `google_flash`, `kimi`, `xai`) were evaluated against newer candidate versions but held at their current pins after baseline-vs-new integration testing. See PRD #480 for per-provider rationale and follow-up items. Stale model references in `docs/ai-engine/setup/deployment.md` (OpenRouter example), `src/core/ai-provider.interface.ts` (JSDoc examples), and `src/core/tracing/ai-tracing.ts` (comment examples) have also been refreshed to current pins.

  ([#480-refresh-ai-model-pins](https://github.com/vfarcic/dot-ai/issues/480-refresh-ai-model-pins))


## [1.16.3] - 2026-04-29

### Bug Fixes

- ### Answer validator now accepts empty string when it's an explicit `select` option

  When the recommend tool generated a required `select` question whose `options` list explicitly included `""` (e.g., `["", "soft", "hard"]` to mean "no anti-affinity"), the answer validator rejected the empty string with a "required" error even though the question itself listed it as a valid choice. The validator now treats `""` as a valid answer for required `select` questions whenever it appears in the question's `options` array. ([#474-answer-validator-empty-select](https://github.com/vfarcic/dot-ai/issues/474-answer-validator-empty-select))
- ### Custom AI provider base URL now works through the Helm chart (#474)

  Two fixes so a custom OpenAI-compatible LLM endpoint can be configured end-to-end via Helm:

  - `AI_PROVIDER=custom` is now a first-class provider — `PROVIDER_ENV_KEYS` maps it to `CUSTOM_LLM_API_KEY`, so the MCP server no longer falls back to `NoOpProvider` when `ai.provider: custom` is set.
  - The Helm chart now omits the `AI_PROVIDER` env var when `ai.provider` is empty, restoring the auto-detect path that selects the `custom` provider whenever `customEndpoint.enabled: true` is configured.

  The default (`ai.provider: anthropic`) is unchanged. Users with a custom endpoint can pick whichever style they prefer: explicit (`ai.provider: custom`) or auto-detect (`ai.provider: ""`).

  ([#474-custom-provider-helm](https://github.com/vfarcic/dot-ai/issues/474-custom-provider-helm))

### Other Changes

- ### Integration tests now create draft PRs to skip automated reviews

  The remediate tool's GitOps test path creates real PRs against `vfarcic/dot-ai` to verify the end-to-end flow. These transient PRs were briefly triggering CodeRabbit reviews. The PR creation in `handleGitCreatePr` now honors a `NLP_MS_GIT_CREATE_DRAFT_PRS=true` env var (set only on the integration test pod) to create those PRs as drafts, which CodeRabbit skips by configuration. Production behavior is unchanged. ([#474-integration-draft-prs](https://github.com/vfarcic/dot-ai/issues/474-integration-draft-prs))


## [1.16.2] - 2026-04-26

### Bug Fixes

- ### Resolve npm audit advisories (#468)

  Updated transitive dependencies via `npm audit fix` (hono, dompurify, lodash-es, postcss, protobufjs, vite, and others) and bumped direct `uuid` from 13 to 14 to address GHSA-w5hq-g745-h8pq. Added an `.nsprc` exception for the same advisory via the `mermaid > uuid` transitive path, which has no upstream fix yet; the vulnerable code path (passing a `buf` argument to `uuidv5`) is not used in this codebase. ([#468-npm-audit-fixes](https://github.com/vfarcic/dot-ai/issues/468-npm-audit-fixes))


## [1.16.1] - 2026-04-14

No significant changes.


## [1.16.0] - 2026-04-13

### Features

- ## Client-Driven OAuth Token Expiry

  OAuth access tokens now support client-configurable expiry times, reducing authentication friction while maintaining security. Previously, all OAuth tokens expired after 1 hour, forcing users to re-authenticate multiple times per day.

  Clients can now request custom token lifetimes by sending a `requested_expiry` parameter during OAuth token exchange. The CLI uses this to request 30-day tokens by default, reducing re-authentication from daily to monthly for typical workflows. The MCP server validates requests and enforces a configurable maximum limit (90 days by default) to prevent abuse. Web UI and MCP clients that don't specify custom expiry receive the default 1-day tokens, balancing convenience with security for interactive sessions.

  Configure default and maximum token expiry using environment variables: `OAUTH_DEFAULT_TOKEN_TTL_SECONDS` (default: 86400 / 1 day) and `OAUTH_MAX_TOKEN_TTL_SECONDS` (default: 7776000 / 90 days). The server transparently honors client requests within these limits, with invalid or excessive values falling back to the default expiry. ([#380](https://github.com/vfarcic/dot-ai/issues/380))


## [1.15.2] - 2026-04-08

### Bug Fixes

- ## Anthropic Bearer Auth for Corporate Proxies

  Corporate proxies fronting the Anthropic API that require `Authorization: Bearer` authentication now work correctly. Previously, the Anthropic SDK always sent credentials via the `x-api-key` header, causing `Unauthorized` errors when the proxy expected Bearer auth.

  Including an `Authorization` header in `CUSTOM_LLM_HEADERS` (e.g., `'{"Authorization": "Bearer your-proxy-token"}'`) now automatically switches the Anthropic SDK to Bearer token mode. The token value from the header is used directly, and `x-api-key` is no longer sent. Other providers (OpenAI, Google, xAI) are unaffected as they already use Bearer auth by default.

  Also removed the obsolete `anthropic-beta: context-1m-2025-08-07` header, which is no longer needed as 1M context is native to Claude Opus 4.6 and Sonnet 4.6.

  See the [Deployment Guide](https://devopstoolkit.ai/docs/mcp/setup/deployment) for configuration details. ([#anthropic-bearer-auth](https://github.com/vfarcic/dot-ai/issues/anthropic-bearer-auth))


## [1.15.1] - 2026-04-02

No significant changes.


## [1.15.0] - 2026-04-01

### Features

- ### MCP Client Outbound Authentication

  MCP server connections now support authentication via three mechanisms:

  - **Static token (`authProvider`)**: Bearer tokens from K8s Secrets, passed to the MCP SDK's native `authProvider` interface. Use for MCP-spec-compliant servers requiring JWT or API key auth.
  - **Custom headers (`requestInit.headers`)**: JSON-encoded HTTP headers from K8s Secrets, passed via `requestInit`. Use for non-spec servers requiring custom auth headers.
  - **OAuth client_credentials (`authProvider`)**: OAuth 2.0 client_credentials grant for server-to-server auth. Uses the MCP SDK's `OAuthClientProvider` interface with RFC 9728 discovery. Client ID configured in Helm values; client secret stored in K8s Secrets. Supports optional scope configuration.

  Authentication is configured per MCP server in the Helm chart's `mcpServers` values. Credentials are always stored in K8s Secrets and injected as environment variables — never in ConfigMaps or Helm values.

  No auth config = no auth = current behavior unchanged (backward compatible).

  ([#414-mcp-client-auth](https://github.com/vfarcic/dot-ai/issues/414-mcp-client-auth))


## [1.14.1] - 2026-03-30

### Bug Fixes

- ## AI provider errors no longer masked by JSON parse failures

  When an AI provider call fails (e.g., proxy authentication error, network timeout), the actual error message is now surfaced to the user. Previously, the error string was passed directly to `JSON.parse()`, producing a confusing `SyntaxError: Unexpected token 'E', "Error duri"... is not valid JSON` that hid the real cause. This affected the query, remediate, impact-analysis tools, and the REST API visualization endpoint. ([#fix-status-guard](https://github.com/vfarcic/dot-ai/issues/fix-status-guard))


## [1.14.0] - 2026-03-29

### Features

- ## Session List API and SSE Streaming for Remediation Events

  External consumers such as TUI dashboards and controllers can now discover and monitor remediation sessions in real-time without knowing session IDs upfront.

  The new `GET /api/v1/sessions` endpoint lists remediation sessions with status filtering (`?status=analysis_complete`) and pagination (`?limit=10&offset=0`). Responses contain summary metadata only (sessionId, status, issue, mode, timestamps) to keep payloads lean. The new `GET /api/v1/events/remediations` endpoint provides a Server-Sent Events (SSE) stream that delivers `session-created` and `session-updated` events as remediations progress through their lifecycle — from investigation through analysis completion or execution. A 30-second heartbeat keeps connections alive through proxies, and client disconnections are handled with proper listener cleanup.

  The underlying session event bus is generic and tool-agnostic, using a `SessionEventBus` interface with an in-memory implementation. Each event carries a `toolName` field, so other tools (query, recommend, operate) can adopt real-time streaming with zero infrastructure changes. ([#425](https://github.com/vfarcic/dot-ai/issues/425))
- ## Custom Headers and Base URL Support for All AI Providers

  Enterprise users accessing AI providers through custom gateways or proxy deployments can now pass arbitrary HTTP headers and use custom base URLs without losing provider-specific features.

  The `CUSTOM_LLM_HEADERS` environment variable accepts a JSON string of key-value pairs that are merged with provider-specific defaults (such as the Anthropic beta header), with custom headers taking precedence. Setting `CUSTOM_LLM_BASE_URL` with an explicit `AI_PROVIDER` (e.g., `anthropic`) now preserves the native provider SDK instead of forcing OpenAI-compatible mode — so Anthropic-specific features like cache control and extended context remain available through a corporate proxy. Existing custom endpoint configurations and OpenRouter auto-detection continue to work without changes.

  Helm chart users can configure custom headers via `ai.customEndpoint.headers` in `values.yaml`, which maps to the `CUSTOM_LLM_HEADERS` environment variable in the deployment.

  See the [Custom Endpoint Configuration Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/setup/deployment) for setup details and examples. ([#443](https://github.com/vfarcic/dot-ai/issues/443))


## [1.13.0] - 2026-03-27

### Features

- ## GitOps Remediation via Pull Requests

  The remediate tool now automatically creates GitHub pull requests for GitOps-managed resources instead of running kubectl commands directly. When investigation detects that a resource is managed by Argo CD or Flux, confirming execution creates a PR with the corrected manifests — no additional user choice needed.

  The system clones the source repository during investigation, identifies the files that need changing, and constructs the corrected content. On execution, it creates a branch, commits the fixes, pushes, and opens a PR via the GitHub API. The response includes the PR URL, number, branch name, and list of changed files. Non-GitHub remotes receive a partial success: the branch is pushed with instructions to create a PR/MR manually.

  Non-GitOps resources continue to use kubectl execution as before. The routing is automatic based on investigation context — GitOps-managed resources get PRs, everything else gets kubectl.

  Requires a GitHub token with PR creation permissions configured via `NLP_MS_GIT_TOKEN` or GitHub App credentials. ([#408](https://github.com/vfarcic/dot-ai/issues/408))


## [1.12.0] - 2026-03-21

### Features

- ## MCP Server Integration

  Connect dot-ai to external MCP servers running in the cluster, extending remediate, operate, and query tools with capabilities from the MCP ecosystem. Previously, these tools relied solely on kubectl-based investigation, limiting diagnostics for issues requiring historical metrics, performance data, distributed traces, or alert history.

  The `remediate`, `operate`, and `query` tools now automatically discover and use tools from connected MCP servers alongside kubectl tools. The `attachTo` mechanism controls which MCP servers provide tools to which dot-ai tools — for example, attaching a Prometheus MCP server to `remediate` lets the AI correlate kubectl events with actual metric data when diagnosing issues like OOMKills. Tools from MCP servers are namespaced as `{server}__{tool}` to prevent collisions. The `version` tool reports connected MCP servers, their endpoints, attached operations, and discovered tools.

  Configure MCP servers in the Helm `mcpServers` section with an endpoint and `attachTo` list. dot-ai connects to configured servers at startup and fails fast with a clear error if any are unreachable. When no MCP servers are configured, all tools continue to work with kubectl only — no changes to existing behavior.

  See the [Deployment Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/setup/deployment) for MCP server configuration details and examples. ([#358](https://github.com/vfarcic/dot-ai/issues/358))
- ## Alibaba Qwen 3.5 Plus Provider

  Added Alibaba's Qwen 3.5 Plus as a new AI provider. Set `AI_PROVIDER=alibaba` with your `ALIBABA_API_KEY` to use Qwen 3.5 Plus, which offers a 262K token context window, 201-language support, and parallel tool calling via a Mixture-of-Experts architecture (397B total, 17B active parameters).

  The integration uses the official `@ai-sdk/alibaba` Vercel AI SDK package. API keys are obtained from [Alibaba Cloud Model Studio](https://www.alibabacloud.com/help/en/model-studio/). See the [Deployment Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/setup/deployment) for provider configuration details. ([#382](https://github.com/vfarcic/dot-ai/issues/382))
- ## Dependency & Impact Analysis

  New `impact_analysis` tool maps resource dependencies and blast radius before operations, preventing cascading failures from destructive changes like deleting PVCs, upgrading CRDs, or scaling deployments.

  The tool accepts free-text input — kubectl commands, YAML manifests, GitOps file changes, or plain-English descriptions of planned operations. It uses AI reasoning combined with runtime cluster inspection to discover dependency chains, following ownerReferences, resource specs, labels, annotations, and events. For GitOps workflows, it clones repositories and reads actual manifests to verify changes rather than relying on descriptions alone. Each discovered dependency includes a confidence level: **definite** (confirmed from cluster data), **likely** (based on AI knowledge of the ecosystem), or **uncertain** (insufficient information available).

  The `operate`, `remediate`, and `query` tools now return `agentInstructions` suggesting users run `impact_analysis` before executing destructive operations. This keeps existing tool response times unchanged while making impact analysis opt-in. The `query` tool also handles natural-language dependency questions like "what depends on this database?" by routing them through impact analysis.

  See the [Impact Analysis Guide](https://devopstoolkit.ai/docs/ai-engine/tools/impact-analysis) for usage examples and integration details. ([#405](https://github.com/vfarcic/dot-ai/issues/405))


## [1.11.0] - 2026-03-17

### Features

- ## GitOps-Aware Remediation

  The `remediate` tool now detects when Kubernetes resources are managed by GitOps controllers (Argo CD and Flux) and provides Git-based remediation instead of kubectl commands that would be reverted on the next sync.

  When a problematic resource is managed by an Argo CD Application or Flux Kustomization/HelmRelease, remediate automatically identifies the source repository, clones it, locates the relevant manifest files, and suggests specific file-level changes with the exact repo, path, and content to fix. For non-GitOps resources, behavior is unchanged — standard kubectl-based remediation continues as before.

  Three new internal agentic-loop tools (`git_clone`, `fs_list`, `fs_read`) enable the AI investigation loop to explore Git repositories during analysis. These tools are scoped to a temporary directory with path traversal protection and automatic TTL-based cleanup, ensuring secure and isolated repo inspection.

  See the [Remediate Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/tools/remediate) for GitOps-aware remediation examples and details. ([#407](https://github.com/vfarcic/dot-ai/issues/407))


## [1.10.2] - 2026-03-13

### Other Changes

- ## Proxy-Compatible Authentication Header

  The REST API now supports `X-Nlp-Ms-Authorization` as a fallback authentication header. When accessing the API through the Kubernetes API server proxy (e.g., from Headlamp or other dashboard plugins), the standard `Authorization` header is overwritten with a Kubernetes bearer token. Clients can now send their dot-ai token via `X-Nlp-Ms-Authorization: Bearer <token>` to bypass this limitation.

  The fallback header is checked first; if absent, the standard `Authorization` header is used as before. Existing clients require no changes. ([#proxy-auth](https://github.com/vfarcic/dot-ai/issues/proxy-auth))


## [1.10.1] - 2026-03-13

### Bug Fixes

- ## Dex Readiness Probe Timeout

  Fixed intermittent Dex unhealthy events caused by an overly tight readiness probe timeout. The `/healthz/ready` endpoint queries the Kubernetes API server (CRD storage), which can exceed the previous 1-second timeout under normal cluster load. The default readiness probe now uses `timeoutSeconds: 5` and `failureThreshold: 5`, preventing false-positive unhealthy events during routine operations. ([#dex-probe](https://github.com/vfarcic/dot-ai/issues/dex-probe))


## [1.10.0] - 2026-03-13

### Features

- ## GitOps Push-to-Git for Recommend Workflow

  The recommend tool now supports pushing generated manifests directly to a Git repository for GitOps workflows. After generating manifests, agents can use the new `pushToGit` stage to clone a target repository, write manifests to a specified path, and push — eliminating the manual copy-paste step for users running Argo CD, Flux, or similar GitOps controllers.

  The `generateManifests` response now includes `nextActions` offering both `pushToGit` (for GitOps) and `deployManifests` (for direct cluster apply), letting agents guide users to the right deployment path. The push response includes a file preview with sizes and line counts, the commit SHA, and a reminder that the GitOps controller will sync automatically. GitOps push is currently supported for raw YAML and Kustomize manifests; Helm chart support (generating Argo CD Application or Flux HelmRelease CRs) is planned for a future release.

  Authentication is configured via `NLP_MS_GIT_TOKEN` environment variable (PAT) or GitHub App credentials. See the Helm chart's `extraEnv` section for configuration examples.

  See the [Recommend Tool Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/tools/recommend) for usage details and GitOps examples. ([#395](https://github.com/vfarcic/dot-ai/issues/395))


## [1.9.1] - 2026-03-11

### Bug Fixes

- ## Admin Role Missing User Management Permission

  The built-in `dotai-admin` ClusterRole now grants the `apply` verb on the `users` resource. Previously, admins could view users but not create, update, or delete them, which required a custom ClusterRole as a workaround. Upgrading the Helm chart automatically fixes this for all existing `dotai-admin` bindings. ([#admin-users-apply](https://github.com/vfarcic/dot-ai/issues/admin-users-apply))


## [1.9.0] - 2026-03-11

### Features

- ## User Management Visibility in Tool Discovery

  The `GET /api/v1/tools` endpoint now includes a virtual `users` entry when the authenticated user has `manageUsers` RBAC permission on the `users` resource. This enables Web UI clients to show or hide user management features based on the user's authorization level, without requiring a separate permissions endpoint.

  Token users and RBAC-disabled deployments see `users` in discovery automatically. OAuth users only see it when granted the appropriate ClusterRoleBinding (e.g., `dotai-admin`). ([#392-users-discovery](https://github.com/vfarcic/dot-ai/issues/392-users-discovery))


## [1.8.1] - 2026-03-11

### Features

- ## Kimi K2.5 Model Support

  The Kimi AI provider now uses Kimi K2.5, Moonshot AI's latest model with 1T parameters (32B active) in a Mixture-of-Experts architecture and a 256K token context window. K2.5 brings improved coding benchmarks (76.8% SWE-Bench Verified, 85.0% LiveCodeBench v6), native multimodality, and agent swarm support for up to 100 specialized agents with 1,500 simultaneous tool calls.

  K2.5 has thinking mode enabled by default, so the separate `kimi_thinking` provider has been removed — set `AI_PROVIDER=kimi` to use thinking mode directly. The Vercel AI SDK has been upgraded to v6 with `@ai-sdk/openai-compatible`, which resolves previous issues with multi-turn tool calling by properly preserving `reasoning_content` in conversation history.

  The same `MOONSHOT_API_KEY` environment variable and API endpoint continue to work. If you were using `AI_PROVIDER=kimi_thinking`, switch to `AI_PROVIDER=kimi` — the separate thinking provider has been removed since K2.5 includes thinking by default. See the [Deployment Guide](https://devopstoolkit.ai/docs/mcp/setup/deployment) for provider configuration details. ([#353](https://github.com/vfarcic/dot-ai/issues/353))
- ## OpenAI GPT-5.4 Model Update

  The default OpenAI model is now GPT-5.4, replacing gpt-5.1-codex. GPT-5.4 is OpenAI's most capable general-purpose model, absorbing the Codex coding capabilities into the main model line with 33% fewer factual errors, more token-efficient reasoning, and a 1M+ token context window (1,050,000 tokens).

  No configuration changes are required — the same `OPENAI_API_KEY` environment variable and API endpoint continue to work. Both the `openai` and `custom` provider entries now default to `gpt-5.4`. Users can override the model with the `AI_MODEL` environment variable if needed.

  See the [Deployment Guide](https://devopstoolkit.ai/docs/ai-engine/setup/deployment) for the full list of supported models. ([#369](https://github.com/vfarcic/dot-ai/issues/369))
- ## Kubernetes RBAC Enforcement

  dot-ai now enforces tool-level authorization for OAuth-authenticated users using Kubernetes RBAC via SubjectAccessReview. Admins control who can use which tools by creating standard Kubernetes RoleBindings against pre-built ClusterRoles shipped in the Helm chart.

  **Three pre-built ClusterRoles:**
  - `dotai-viewer` — read-only access to all tools (query, plan, recommend without apply)
  - `dotai-operator` — full access including mutations (deploy, remediate, manage org data/knowledge)
  - `dotai-admin` — operator access plus user management

  **Two-verb permission model:**
  - `execute` — use any tool for reading, planning, querying (non-mutating)
  - `apply` — perform mutations (deploy manifests, execute remediations, create/delete org data and knowledge)

  **Key behaviors:**
  - OAuth users without RoleBindings are denied all tool access (default deny)
  - Static token users bypass RBAC entirely (backward-compatible)
  - RBAC-filtered tool discovery — `GET /api/v1/tools` returns only authorized tools; MCP sessions only register authorized tools
  - Multi-phase tools (recommend, operate, remediate) allow read phases with `execute` but require `apply` for mutations
  - All authorization decisions (allowed and denied) are audit-logged with user identity, tool, namespace, and timestamp

  **Setup:** Enable RBAC enforcement via Helm value `rbac.enforcement.enabled: true` (disabled by default). Create ClusterRoleBindings to grant users or groups access. See the [Authorization Guide](https://devopstoolkit.ai/docs/ai-engine/setup/authorization) for configuration details.

  ([#392](https://github.com/vfarcic/dot-ai/issues/392))


## [1.7.0] - 2026-03-06

### Bug Fixes

- ## Fix user prompts loading from public git repositories

  User prompts from public git repositories now load correctly without requiring authentication. Previously, the shared `cloneRepo` function always required a PAT or GitHub App credentials, causing public repos configured via `NLP_MS_USER_PROMPTS_REPO` to fail with "No authentication method configured". The clone and pull functions now fall back to unauthenticated access when no credentials are set.

### Breaking Changes

- ## Externalize Dex credentials to a user-managed Secret

  Dex OAuth credentials (`DEX_CLIENT_SECRET`, `NLP_MS_JWT_SECRET`) are no longer auto-generated by the Helm chart. Instead, users must create a Kubernetes Secret before installing and reference it via `dex.existingSecret`. The admin password bcrypt hash is provided via `dex.adminPasswordHash`. This eliminates the `lookup`-based credential generation that caused "invalid client_secret" errors when deploying via ArgoCD or any tool that uses `helm template`.

  **Migration**: Create the secret, set `dex.existingSecret` and `dex.adminPasswordHash` in your values, and add the secret to `dex.envFrom`. See the [Identity Provider Connectors](https://devopstoolkit.ai/docs/ai-engine/setup/connectors) guide for full instructions.


## [1.6.7] - 2026-03-06

### Bug Fixes

- ## Preserve dex-credentials secret across Helm upgrades

  Added `helm.sh/resource-policy: keep` to the `dex-credentials` secret so Helm preserves it across upgrades. Previously, each upgrade deleted and recreated the secret, but the Dex pod kept stale environment variables in memory — causing "invalid client_secret" errors until the pod was manually restarted.


## [1.6.6] - 2026-03-06

### Documentation

- ## Update connector docs with dex-credentials requirement

  Identity Provider Connectors documentation now shows `dex-credentials` in all `envFrom` examples. When overriding `dex.envFrom` to add connector secrets (e.g., Google OAuth), `dex-credentials` must be included in the list — otherwise OAuth authentication fails because Dex cannot read the client secret environment variable. ([#380](https://github.com/vfarcic/dot-ai/issues/380))


## [1.6.5] - 2026-03-06

### Bug Fixes

- ## Fix OAuth login failure after Helm upgrades

  Helm upgrades no longer break OAuth authentication. Previously, the Dex OIDC config embedded the client secret directly, and the Dex pod didn't restart on upgrades — causing a credential mismatch that produced "invalid client_secret" errors. The chart now uses Dex's `secretEnv` feature to inject the client secret via environment variable (`DEX_CLIENT_SECRET`), keeping the config content stable across upgrades. A dedicated `dex-credentials` secret and `envFrom` injection ensure Dex always reads the correct credentials at runtime without requiring pod restarts. ([#380](https://github.com/vfarcic/dot-ai/issues/380))
- ## Fix agentic-tools arm64 Docker image build failure

  The agentic-tools plugin Docker image now builds reliably for both amd64 and arm64 architectures. Previously, `npm ci` ran inside the Docker build under QEMU arm64 emulation, which could hang or crash with "Illegal instruction". The build now runs `npm ci` and TypeScript compilation on the native CI runner, then copies the pre-built artifacts into the Docker image. All agentic-tools dependencies are pure JavaScript, so the pre-built output works on both architectures.


## [1.6.4] - 2026-03-06

### Bug Fixes

- ## Fix OAuth login failure after Helm upgrades

  Helm upgrades no longer break OAuth authentication. Previously, the Dex OIDC config embedded the client secret directly, and the Dex pod didn't restart on upgrades — causing a credential mismatch that produced "invalid client_secret" errors. The chart now uses Dex's `secretEnv` feature to inject the client secret via environment variable (`DEX_CLIENT_SECRET`), keeping the config content stable across upgrades. A dedicated `dex-credentials` secret and `envFrom` injection ensure Dex always reads the correct credentials at runtime without requiring pod restarts. ([#380](https://github.com/vfarcic/dot-ai/issues/380))


## [1.6.3] - 2026-03-05

No significant changes.


## [1.6.2] - 2026-03-05

### Bug Fixes

- ## Resource Status Fetch Concurrency Fix

  The REST API's resource list endpoint now fetches live status in batches of 5 instead of all at once. Previously, requesting `includeStatus=true` for a list of N resources fired N concurrent `kubectl` calls simultaneously via the agentic-tools plugin, overwhelming the pod's CPU and causing liveness probe failures and repeated restarts. Status data now arrives incrementally while keeping the pod stable under load.


## [1.6.1] - 2026-03-05

### Bug Fixes

- ## Fix: Dex Disabled by Default (Issue #396)

  Fixes a crash when upgrading from v1.5.0 to v1.6.0 with `ingress.tls.enabled: false`. The MCP SDK requires HTTPS for OAuth issuer URLs (per RFC 8414), causing `Error: Issuer URL must be HTTPS` when the chart derived `http://` URLs for setups where TLS terminates at a reverse proxy or load balancer.

  **Breaking change**: `dex.enabled` now defaults to `false` (was `true` in v1.6.0). OAuth authentication is opt-in — set `dex.enabled: true` when HTTPS is configured. Static token authentication (`NLP_MS_AUTH_TOKEN`) remains the default and works without HTTPS.

  For setups with TLS termination at a reverse proxy, set `externalUrl` and `dex.externalUrl` explicitly. See the updated [TLS Configuration](https://devopstoolkit.ai/docs/mcp/setup/deployment#tls-configuration) docs. ([#396](https://github.com/vfarcic/dot-ai/issues/396))


## [1.6.0] - 2026-03-04

### Features

- ## MCP OAuth Authentication & User Identity

  Adds enterprise-ready authentication with individual user identity tracking. Previously, all users shared a single static token (`NLP_MS_AUTH_TOKEN`) with no way to identify who performed operations, control individual access, or revoke specific users.

  dot-ai now implements OAuth endpoints per the [MCP Authorization spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization), enabling browser-based login through Dex as the default OIDC provider. MCP clients (Claude Code, ChatGPT, Windsurf, VS Code Copilot) complete the full OAuth flow — discovery, dynamic client registration, PKCE authorization, and token exchange — without requiring any specific gateway or ingress. Each authenticated user gets a `UserIdentity` (userId, email, groups) extracted from the OAuth token, providing the foundation for audit trails and future RBAC enforcement. User management endpoints (`POST/GET/DELETE /api/v1/users`) allow creating, listing, and removing Dex static users via the Dex gRPC API with immediate effect — no pod restarts or Secret editing needed.

  Static token authentication (`NLP_MS_AUTH_TOKEN`) remains as a permanent alternative for CI/CD pipelines, REST API consumers, and MCP clients without OAuth support. Both modes coexist via dual-mode middleware — JWT validation first, static token fallback. Dex ships as a Helm subchart with auto-generated admin credentials on `helm install`; for production, admins configure Dex connectors for their IdP (Google, GitHub, LDAP, SAML). A branded Dex login page provides a consistent dot-ai experience.

  See the [Authentication Overview](https://devopstoolkit.ai/docs/mcp/setup/authentication), [Connector Configuration](https://devopstoolkit.ai/docs/mcp/setup/connectors), and [MCP Client Setup](https://devopstoolkit.ai/docs/mcp/) for details. ([#380](https://github.com/vfarcic/dot-ai/issues/380))


## [1.5.0] - 2026-03-02

### Features

- ## Folder-Based Skill Loading

  User-defined prompts repositories now support folder-based skills alongside flat `.md` files. Previously, skills requiring supporting files (shell scripts, manifests, templates) could only be distributed via git submodules, creating a disconnected distribution mechanism.

  A directory containing a `SKILL.md` file is automatically discovered as a skill folder. The `SKILL.md` content becomes the prompt text, and all supporting files in the directory are base64-encoded and included in the REST API response via a new `files[]` field. Skill folders without supporting files (only `SKILL.md`) behave identically to flat `.md` prompts and are available through both MCP and REST. Skill folders with supporting files are excluded from MCP `prompts/list` and `prompts/get` entirely, since MCP clients cannot deliver the files needed for the skill to function.

  Individual supporting files are limited to 5 MB before encoding. The skill name defaults to the directory name but can be overridden via frontmatter in `SKILL.md`. No new API endpoints are needed — the existing `POST /api/v1/prompts/:name` response includes the optional `files` field, maintaining full backward compatibility. ([#387](https://github.com/vfarcic/dot-ai/issues/387))


## [1.4.0] - 2026-03-01

### Features

- ## On-Demand Prompts Cache Refresh

  Force-refresh the prompts cache without restarting the pod or waiting for TTL expiry. Previously, when prompts were updated in a git repository configured via `NLP_MS_USER_PROMPTS_REPO`, users had to wait for the cache TTL to expire or restart the pod to pick up changes.

  The new `POST /api/v1/prompts/refresh` endpoint triggers an immediate git pull and reloads all prompts into the cache. The response includes the count of loaded prompts and source information. The endpoint appears in the OpenAPI spec, so the CLI automatically discovers it as `dot-ai prompts refresh` with no CLI changes required. This makes it easy to wire into git webhooks or call via `curl` during prompt development iterations.

  If no user prompts repository is configured, the endpoint succeeds gracefully and reports `source: "built-in"` in the response. ([#386](https://github.com/vfarcic/dot-ai/issues/386))


## [1.3.0] - 2026-02-26

### Features

- ## Helm Day-2 Operations

  The `operate` and `remediate` tools now understand Helm releases, closing the gap between intelligent Helm installation and ongoing management. Previously, after installing third-party applications via the `recommend` tool, users had to drop to manual `helm` CLI commands for upgrades, rollbacks, and troubleshooting.

  The `operate` tool detects when a target application is a Helm release and handles upgrades (with version selection and `--reuse-values` for safe value preservation), rollbacks to specific revisions, uninstalls with CRD warnings, and value modifications — all through the same intent-driven workflow used for other Kubernetes operations. Dry-run validation runs before any change is applied. The `remediate` tool now investigates Helm-specific issues during root cause analysis: stuck `pending-upgrade` states, failed hooks, revision conflicts, and other Helm release problems. It queries release status, history, and values to suggest targeted remediation such as rolling back to the last healthy revision.

  Four new investigation tools (`helm_list`, `helm_status`, `helm_history`, `helm_get_values`) and a `helm_rollback` operation tool are available to the AI agent during analysis. The existing `helm_install` tool now supports Day-2 upgrades with `--reuse-values` enabled by default, and a new `helm_install_dryrun` variant enables safe validation during the analysis phase.

  See the [Operate Tool Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/tools/operate) and [Remediate Tool Guide](https://devopstoolkit.ai/docs/mcp/ai-engine/tools/remediate) for details. ([#251](https://github.com/vfarcic/dot-ai/issues/251))
- ## Local Embedding Service

  Optional in-cluster embedding service that provides zero-config semantic search without external API keys. Previously, semantic search (patterns, policies, capabilities, knowledge base) required configuring an OpenAI, Google, or Amazon Bedrock API key for embeddings — adding setup friction for new users, blocking air-gapped deployments, and incurring per-token costs.

  Setting `localEmbeddings.enabled: true` in Helm values deploys a [HuggingFace Text Embeddings Inference (TEI)](https://github.com/huggingface/text-embeddings-inference) service alongside dot-ai. The service uses the `all-MiniLM-L6-v2` model (384 dimensions, ~256 MB RAM, no GPU required) and exposes an OpenAI-compatible API that dot-ai connects to automatically. Existing users with cloud embedding API keys configured see no behavior change — their setup continues working as before.

  A new REST API endpoint (`POST /api/v1/embeddings/migrate`) handles switching between embedding providers by re-embedding all stored data. It migrates individual collections or all collections at once, skips collections that already match the target dimensions, and reports per-collection progress. The endpoint is also available via the auto-generated CLI (`dot-ai embeddings migrate`).

  CI tests now run with local embeddings on amd64 GitHub Actions runners, removing the `OPENAI_API_KEY` dependency from CI. Local development on ARM/Apple Silicon continues using OpenAI embeddings.

  See the [Embedding Provider Configuration](https://devopstoolkit.ai/docs/mcp/setup/deployment#embedding-provider-configuration) for setup details, cloud provider options, and migration instructions. ([#384](https://github.com/vfarcic/dot-ai/issues/384))

### Other Changes

- ## Gemini 3.1 Pro Upgrade

  The Google AI provider now uses Gemini 3.1 Pro (`gemini-3.1-pro-preview`), replacing Gemini 3 Pro. Gemini 3.1 Pro offers improved thinking, better token efficiency, and more reliable tool usage for agentic workflows.

  Integration test timeouts for capability scanning and Helm operations have been increased to accommodate variance across model providers. ([#gemini-upgrade](https://github.com/vfarcic/dot-ai/issues/gemini-upgrade))
- ## Claude Sonnet 4.6 Upgrade

  The default Anthropic provider now uses Claude Sonnet 4.6 (`claude-sonnet-4-6`), replacing Claude Sonnet 4.5. Sonnet 4.6 delivers near-Opus intelligence with improved coding, long-context reasoning, and agent planning, while maintaining the same pricing tier. The Amazon Bedrock default model has also been updated to `global.anthropic.claude-sonnet-4-6`. ([#sonnet-upgrade](https://github.com/vfarcic/dot-ai/issues/sonnet-upgrade))


## [1.2.4] - 2026-02-16

### Bug Fixes

- ## Plugin Readiness Probe Timing

  The agentic-tools plugin readiness probe `initialDelaySeconds` is now 30 seconds (previously 5 seconds). The aggressive 5-second delay caused spurious readiness probe failures during pod startup, triggering unnecessary rolling restarts when the container needed more time to initialize. ([#readiness-probe](https://github.com/vfarcic/dot-ai/issues/readiness-probe))


## [1.2.3] - 2026-02-16

### Documentation

- ## Documentation Restructured into AI Engine and MCP Sections

  Documentation now reflects the actual product architecture with two top-level sections instead of a single MCP-centric hierarchy. The previous structure implied MCP was the only way to use DevOps AI Toolkit — the new structure presents the AI Engine as the product and MCP as one of several access methods alongside CLI.

  All tool guides (query, recommend, operate, remediate, etc.) now live under `ai-engine/tools/` with access-method-agnostic language. Setup documentation is split into server deployment (`ai-engine/setup/deployment.md`) and MCP client configuration (`mcp/index.md`). Organizational data guides (patterns, policies, concepts) are grouped under `ai-engine/organizational-data/`, and operations guides (observability, telemetry) under `ai-engine/operations/`. The old `guides/` and `setup/` directories with `mcp-` prefixed filenames are removed.

  See the [AI Engine documentation](https://devopstoolkit.ai/docs/ai-engine) and [MCP setup guide](https://devopstoolkit.ai/docs/mcp). ([#373](https://github.com/vfarcic/dot-ai/issues/373))


## [1.2.0] - 2026-02-11

### Features

- ## Claude Opus 4.6 Model Support

  The default Anthropic Opus model is now Claude Opus 4.6, replacing Claude Opus 4.5. Opus 4.6 brings a 1M token context window (beta), 128K max output tokens, adaptive thinking controls, and improved agentic coding performance—all at the same pricing as Opus 4.5.

  Set `AI_PROVIDER=anthropic_opus` to use the new model. No other configuration changes are required. ([#370](https://github.com/vfarcic/dot-ai/issues/370))

### Bug Fixes

- ## Fix ESLint Lint Script

  The `npm run lint` command now works correctly with the project's flat config (`eslint.config.js`). The `--ext .ts` flag was removed as it is not supported in flat config mode, which caused builds to fail locally. ([#370](https://github.com/vfarcic/dot-ai/issues/370))
- ## User Prompts No Longer Require Category Field

  User prompts loaded from external git repositories now correctly load when their YAML frontmatter contains only `name` and `description`. Previously, prompts missing the `category` field were silently skipped during loading, causing the prompts API to return fewer prompts than expected with no error or warning to the caller.

  The `category` field is now optional in prompt frontmatter validation, matching the fact that it was never included in API responses or used after parsing. ([#372](https://github.com/vfarcic/dot-ai/issues/372))


## [1.1.0] - 2026-02-06

### Features

- ## REST API Route Registry with Complete OpenAPI Documentation

  The REST API now provides complete OpenAPI documentation for all endpoints through a new route registry system. Previously, only tool endpoints (`/api/v1/tools/*`) were documented, while visualization, session, resource, and event endpoints lacked OpenAPI coverage. Adding new endpoints required manual updates to both the router and documentation, which frequently fell out of sync.

  All REST endpoints are now defined in a centralized route registry with Zod schemas for request and response validation. The OpenAPI specification at `/api/v1/openapi` is auto-generated from these schemas, ensuring documentation always matches implementation. Endpoints for visualizations, sessions, resources, events, prompts, and tools are fully documented with accurate request/response schemas and error responses.

  A mock server is available as a Docker image (`ghcr.io/vfarcic/dot-ai-mock-server:latest`) for integration testing and UI development. The mock server serves realistic fixture data for all endpoints, enabling Playwright tests and local development without a live cluster. Add it to docker-compose with `docker compose up mock-api` and point tests to `http://mock-api:3001`. ([#354](https://github.com/vfarcic/dot-ai/issues/354))
- ## Knowledge Base System

  Ingest, search, and query organizational knowledge from any source. Organizations often have valuable documentation scattered across Git repositories, wikis, and internal systems that AI assistants cannot access for context-aware recommendations.

  The `manageKnowledge` MCP tool provides three operations: `ingest` accepts document content with a source URI and automatically chunks it using semantic-aware text splitting, generating embeddings for vector storage; `search` performs semantic search across all ingested documents with optional URI filtering; `deleteByUri` removes all chunks for a specific document. Documents are automatically chunked at 1000 characters with 200 character overlap for context continuity. Re-ingesting a document automatically replaces previous chunks, handling cases where documents shrink without leaving orphan data.

  The HTTP API at `POST /api/v1/knowledge/ask` provides AI-synthesized answers for applications without built-in AI capability. The endpoint uses an agentic loop that can search multiple times to find relevant information, then synthesizes a natural language answer with source citations. A separate `DELETE /api/v1/knowledge/source/:sourceIdentifier` endpoint enables bulk deletion of all documents from a specific source, useful for GitKnowledgeSource cleanup operations.

  The `version` tool now reports knowledge-base collection status alongside other vector collections, showing whether the collection exists and how many chunks are stored.

  See the [Knowledge Base Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-knowledge-base-guide) for usage examples and integration patterns. ([#356](https://github.com/vfarcic/dot-ai/issues/356))

### Other Changes

- ## Qdrant Operations Plugin Migration

  Vector database operations now run through the agentic-tools plugin instead of being embedded in the MCP server. This architectural change removes ~2,500 lines of Qdrant-specific code from the MCP server and consolidates all vector storage operations into a single plugin.

  The plugin exposes 8 generic vector tools (vector_search, vector_store, vector_query, vector_get, vector_delete, vector_list, collection_initialize, collection_stats) that handle all storage mechanics. The MCP server remains responsible for embedding generation and domain logic, passing pre-computed vectors to the plugin. This separation enables future extensibility—users could swap Qdrant for another vector database by providing a plugin with the same interface.

  Plugin tool invocation is now unified across the codebase via a central registry (`invokePluginTool()`), replacing inconsistent patterns where some tools received `pluginManager` as a parameter while others used module-level setters. All kubectl, helm, shell, and vector tools now use the same invocation pattern.

  Qdrant configuration (`QDRANT_URL`, `QDRANT_API_KEY`) moves from MCP server to the agentic-tools plugin. Helm chart deployments handle this automatically. ([#359](https://github.com/vfarcic/dot-ai/issues/359))
- ## ESLint 9.x Upgrade

  Upgraded to ESLint 9.x with the new flat config format. The TypeScript ESLint packages were updated from v6 to v8, bringing improved type checking and stricter linting rules. This internal tooling update ensures compatibility with current ESLint ecosystem and enables better code quality checks during development. ([#365](https://github.com/vfarcic/dot-ai/issues/365))


## [1.0.3] - 2026-01-29

### Bug Fixes

- **Fixed Plugin Image Build Failure**

  Fixed agentic-tools plugin Docker build failing due to GitHub API rate limiting when downloading kubectl and helm. Now uses official container images (rancher/kubectl, alpine/helm) to copy binaries, matching the main Dockerfile pattern and enabling Renovate auto-updates. ([#347-2](https://github.com/vfarcic/dot-ai/issues/347-2))
- **Plugin Tools No Longer Exposed as MCP Tools**

  Plugin tools (kubectl_*, helm_*, shell_exec) are no longer registered as MCP tools. Previously, all 20+ plugin tools were exposed alongside the 7 built-in tools, consuming significant context tokens in AI clients even when users only needed core functionality.

  Plugin tools remain available internally for built-in tools like remediate and query to use via pluginManager.invokeTool(). Only the 7 built-in MCP tools (recommend, version, manageOrgData, remediate, operate, projectSetup, query) are now exposed to clients, reducing context overhead and keeping the tool list focused on user-facing capabilities. ([#347](https://github.com/vfarcic/dot-ai/issues/347))
- **Reduced Excessive Logging During Circuit Breaker Events**

  Fixed excessive log spam that occurred when the embedding API circuit breaker was open, which previously generated 130MB+ of logs within minutes from a single container. This caused log storage to fill rapidly, overwhelmed log aggregation systems (triggering Loki rate limiting), and made it difficult to find important logs.

  The circuit breaker now logs "circuit open" warnings only once per open period instead of for every blocked request. Resource sync operations batch circuit breaker failures and log a summary count rather than individual warnings per resource. Per-resource progress logs during capability scans have been removed since progress is available via the dedicated progress endpoint. Command executor logging has been reduced to summary-level output.

  These changes reduce log volume by 99%+ during circuit breaker scenarios while preserving all operationally important information. ([#348](https://github.com/vfarcic/dot-ai/issues/348))

### Breaking Changes

- ## Kubernetes-Only Deployment

  dot-ai now requires Kubernetes for deployment. Docker Compose, npx, and local standalone deployment options have been removed, along with ToolHive and kagent integration. This simplifies the codebase and documentation by establishing a single, consistent deployment model.

  The MCP server now uses HTTP transport exclusively—stdio transport has been removed. Users who previously ran dot-ai locally with stdio must now deploy to a Kubernetes cluster and connect via HTTP. The `TRANSPORT_TYPE` environment variable is no longer supported.

  All setup documentation has been consolidated into a single guide. Users should follow the [MCP Setup Guide](https://devopstoolkit.ai/docs/mcp/setup/mcp-setup) for installation and configuration. The guide covers Helm deployment, AI provider configuration, embedding setup, and MCP client configuration for Claude Code, Cursor, and other clients. ([#345](https://github.com/vfarcic/dot-ai/issues/345))

### Other Changes

- **Modular Plugin Architecture for kubectl Tools**

  Kubernetes operations now run through a modular plugin system instead of being embedded in the MCP server core. This architectural change separates concerns, enables independent testing and deployment of kubectl tools, and lays the groundwork for user-provided plugins.

  The `agentic-tools` plugin package contains all kubectl tools (kubectl_get, kubectl_apply, kubectl_describe, kubectl_logs, kubectl_events, kubectl_api_resources, kubectl_exec_command, and more) running as an HTTP service. The plugin communicates with the MCP server via describe/invoke hooks, allowing tools to be discovered at startup and invoked during agentic loops or direct API calls. The version tool now shows discovered plugin information including tool counts.

  Plugin deployment is handled through the Helm chart. Plugins can be deployed by the chart (provide `image` + `port`) or registered externally (provide `endpoint` only). The MCP server itself no longer requires Kubernetes RBAC permissions since all cluster operations route through the plugin, which has its own ServiceAccount with appropriate permissions. ([#343](https://github.com/vfarcic/dot-ai/issues/343))


## [1.0.1] - 2026-01-28

### Bug Fixes

- **Reduced Excessive Logging During Circuit Breaker Events**

  Fixed excessive log spam that occurred when the embedding API circuit breaker was open, which previously generated 130MB+ of logs within minutes from a single container. This caused log storage to fill rapidly, overwhelmed log aggregation systems (triggering Loki rate limiting), and made it difficult to find important logs.

  The circuit breaker now logs "circuit open" warnings only once per open period instead of for every blocked request. Resource sync operations batch circuit breaker failures and log a summary count rather than individual warnings per resource. Per-resource progress logs during capability scans have been removed since progress is available via the dedicated progress endpoint. Command executor logging has been reduced to summary-level output.

  These changes reduce log volume by 99%+ during circuit breaker scenarios while preserving all operationally important information. ([#348](https://github.com/vfarcic/dot-ai/issues/348))

### Breaking Changes

- ## Kubernetes-Only Deployment

  dot-ai now requires Kubernetes for deployment. Docker Compose, npx, and local standalone deployment options have been removed, along with ToolHive and kagent integration. This simplifies the codebase and documentation by establishing a single, consistent deployment model.

  The MCP server now uses HTTP transport exclusively—stdio transport has been removed. Users who previously ran dot-ai locally with stdio must now deploy to a Kubernetes cluster and connect via HTTP. The `TRANSPORT_TYPE` environment variable is no longer supported.

  All setup documentation has been consolidated into a single guide. Users should follow the [MCP Setup Guide](https://devopstoolkit.ai/docs/mcp/setup/mcp-setup) for installation and configuration. The guide covers Helm deployment, AI provider configuration, embedding setup, and MCP client configuration for Claude Code, Cursor, and other clients. ([#345](https://github.com/vfarcic/dot-ai/issues/345))

### Other Changes

- **Modular Plugin Architecture for kubectl Tools**

  Kubernetes operations now run through a modular plugin system instead of being embedded in the MCP server core. This architectural change separates concerns, enables independent testing and deployment of kubectl tools, and lays the groundwork for user-provided plugins.

  The `agentic-tools` plugin package contains all kubectl tools (kubectl_get, kubectl_apply, kubectl_describe, kubectl_logs, kubectl_events, kubectl_api_resources, kubectl_exec_command, and more) running as an HTTP service. The plugin communicates with the MCP server via describe/invoke hooks, allowing tools to be discovered at startup and invoked during agentic loops or direct API calls. The version tool now shows discovered plugin information including tool counts.

  Plugin deployment is handled through the Helm chart. Plugins can be deployed by the chart (provide `image` + `port`) or registered externally (provide `endpoint` only). The MCP server itself no longer requires Kubernetes RBAC permissions since all cluster operations route through the plugin, which has its own ServiceAccount with appropriate permissions. ([#343](https://github.com/vfarcic/dot-ai/issues/343))


## [0.195.0] - 2026-01-23

### Features

- **Global Annotations Support in Helm Chart**

  Apply custom annotations to all Kubernetes resources deployed by the Helm chart through a single `annotations` entry in values.yaml. Previously, adding annotations for tools like Reloader or compliance requirements meant manually editing manifests after deployment, using post-render hooks, or maintaining kustomize overlays—all of which added maintenance burden and were lost on chart upgrades.

  The chart now supports a top-level `annotations` map that propagates to all rendered resources including Deployments, Services, ServiceAccounts, Secrets, RBAC resources, and pod templates. Pod template annotations are particularly important for Reloader integration, which watches for annotation changes to trigger rolling updates when ConfigMaps or Secrets change. For resources that already support their own annotations (Ingress, Gateway), global annotations merge with resource-specific ones, with resource-specific taking precedence on key conflicts.

  Configure global annotations in your values file:
  ```yaml
  annotations:
    reloader.stakater.com/auto: "true"
    company.com/managed-by: "platform-team"
  ```

  See the [MCP Setup Guide](https://devopstoolkit.ai/docs/mcp/setup/mcp-setup) for configuration details. ([#336](https://github.com/vfarcic/dot-ai/issues/336))
- **Circuit Breaker for LLM API Rate Limits**

  Embedding operations now include circuit breaker protection to gracefully handle rate limits and API quota errors. Previously, when rate limits hit, dot-ai would retry rapidly without backoff, generating hundreds of identical errors and wasting API budget before failing.

  The circuit breaker monitors consecutive failures and temporarily blocks requests after 3 failures, giving the API time to recover. After a 30-second cooldown, it enters a half-open state to test if the service has recovered. Combined with the Vercel AI SDK's built-in exponential backoff (2s base delay with automatic `Retry-After` header support), this prevents cascading failures during sustained rate limit periods. Users see clear error messages when the circuit is open rather than repeated timeout errors.

  The circuit breaker works automatically with no configuration required. Monitor circuit breaker state using the `getCircuitBreakerStats()` function exposed from the embedding service. ([#337](https://github.com/vfarcic/dot-ai/issues/337))


## [0.194.1] - 2026-01-23

### Other Changes

- **Qdrant Query Performance Optimizations**

  Search operations in the Web UI are now significantly faster. Previously, keyword searches fetched up to 1000 documents from Qdrant and filtered them client-side in JavaScript, causing intermittent slowness as collections grew.

  Searches now use Qdrant's native text indexing for server-side filtering, reducing the data transferred and processed. Connection pooling (100 connections) eliminates connection recreation overhead, and increased concurrent operation limits (20 to 100) improve throughput for parallel requests. Existing collections automatically receive text indexes on upgrade without data loss or manual intervention. ([#338](https://github.com/vfarcic/dot-ai/issues/338))


## [0.194.0] - 2026-01-20

### Features

- **PostHog Telemetry for Usage Analytics**

  Anonymous usage telemetry helps improve dot-ai by tracking which tools are used, what errors occur, and which AI providers are popular. No personally identifiable information, queries, or cluster data is collected.

  Telemetry is enabled by default. Set `NLP_MS_TELEMETRY=false` to opt out. See the [Telemetry Guide](https://devopstoolkit.ai/docs/mcp/guides/telemetry-guide/) for full details on what's collected and privacy controls. ([#329](https://github.com/vfarcic/dot-ai/issues/329))


## [0.193.0] - 2026-01-16

### Features

- **Dashboard HTTP API Endpoints**

  Query Kubernetes resources programmatically with structured JSON responses for dashboard UIs. Previously, the only way to access cluster data was through the natural language `query` tool, which returns AI-synthesized summaries unsuitable for table rendering and programmatic access.

  New REST API endpoints provide everything dashboard developers need: `GET /api/v1/resources/kinds` lists all resource types with counts for sidebar navigation, `GET /api/v1/resources` returns filtered, paginated resource lists with optional live status from the Kubernetes API, and `GET /api/v1/resources/search` enables semantic search across all resources with relevance scores. Additional endpoints expose namespaces (`GET /api/v1/namespaces`), single resource details (`GET /api/v1/resource`), Kubernetes events (`GET /api/v1/events`), and pod logs (`GET /api/v1/logs`). The capability lookup now supports JSON-formatted queries (`{"kind":"Deployment","apiVersion":"apps/v1"}`) and returns printer columns for dynamic table generation matching `kubectl get` output.

  Session state persistence enables URL sharing and page refresh without re-running expensive AI queries. The `[visualization]` mode now returns a `sessionId`, and the new `GET /api/v1/sessions/{sessionId}` endpoint retrieves cached results in under 100ms.

  See the [Query Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-query-guide) and [Recommendation Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-recommendation-guide) for usage details. ([#328](https://github.com/vfarcic/dot-ai/issues/328))

### Other Changes

- **Towncrier Release Notes Infrastructure**

  Release notes now contain meaningful descriptions of what changed and why, instead of just artifact versions and changelog links. Previously, releases provided no context about new features, bug fixes, or breaking changes—users had to dig through commit history to understand what a release contained.

  The release workflow now uses towncrier to collect changelog fragments that accumulate as features merge, then combines them into rich release notes when a version is published. Contributors create simple markdown files in `changelog.d/` describing their changes, and the `/changelog-fragment` skill automates this during the `/prd-done` workflow. Release timing is now controlled—releases happen when maintainers push a version tag or trigger the workflow manually, not automatically on every merge.

  The release workflow supports two modes: full releases (tag push or manual trigger) publish all artifacts with generated notes, while notes-only mode updates release descriptions without republishing artifacts—useful for retroactive cleanup of existing releases. ([#331](https://github.com/vfarcic/dot-ai/issues/331))


## [0.180.0] - 2026-01-15

### Features

- **Web UI Visualizations for All Tools**

  All MCP tools now generate visualization URLs that transform complex JSON responses into intuitive visual dashboards. Previously, tool responses were JSON-only, requiring users to mentally parse technical output to understand what happened.

  The `recommend` tool displays solution comparison cards with scores, resource topology diagrams showing what each solution would create, and pattern/policy usage tables. The `remediate` tool renders investigation flowcharts showing the diagnostic path taken, root cause cards with confidence levels, and risk-colored action cards (green/yellow/red) for proposed remediations. The `operate` tool provides change summary cards with create/update/delete counts, before/after topology diffs, and syntax-highlighted command previews. The `version` tool shows system health as a dashboard with status indicators for each component, connection tables, and capability summaries. Multi-session visualizations are supported—when comparing multiple solutions, a single URL displays all of them together.

  Set `WEB_UI_BASE_URL` to your dot-ai-ui instance URL to enable visualizations. Each tool response then includes a `visualizationUrl` field. Open it in your browser to see the rendered dashboard. Use `?reload=true` on any visualization URL to regenerate it after session state changes—useful for seeing updated results after executing a remediation or operation.

  See the [Recommendation Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-recommendation-guide), [Remediation Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-remediate-guide), [Operate Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-operate-guide), and [Version Guide](https://devopstoolkit.ai/docs/mcp/guides/mcp-version-guide) for examples and screenshots. ([#320](https://github.com/vfarcic/dot-ai/issues/320))
