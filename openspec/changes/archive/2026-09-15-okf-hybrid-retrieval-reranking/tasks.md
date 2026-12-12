## 1. Rerank prompt + helper (unit tests first, per this repo's TDD mandate)

- [x] 1.1 Create `prompts/knowledge-rerank.md` (Handlebars template, `{{query}}` +
      `{{#each candidates}}{{id}} / {{content}}{{/each}}`, asking for a `[{id, score}]` JSON
      array response) per design.md Decision 2 — this repo's "Never Hardcode AI Prompts" rule.
      Verify: `loadPrompt('knowledge-rerank', {...})` renders without error for a sample
      query/candidate set.
- [x] 1.2 Write unit tests in `tests/unit/tools/manage-knowledge-rerank.test.ts` for a new
      `rerankCandidates(query: string, candidates: Array<{id: string; content: string}>,
      aiProvider: AIProvider): Promise<Map<string, number> | null>` helper covering:
      - A successful call with a valid `[{id, score}]` response (exact ID set, no duplicates, no
        unknown IDs, all scores finite numbers in `[0, 1]`) returns a `Map` of `id -> score`
        (design.md Decision 3).
      - Each of these malformed-response cases individually returns `null`, never throws: a
        missing candidate ID; a duplicate candidate ID; an unrecognized ID not in the input set; a
        non-numeric score (e.g. a string); a score outside `[0, 1]` (e.g. `-0.1`, `1.5`,
        `Infinity`, `NaN`); a response that isn't valid JSON at all.
      - An AI provider error (rejected promise) returns `null`, never throws.
      - **A deterministic timeout case** (design.md Decision 2's CR-002 fix): using a
        test-controlled deferred/pending provider promise (fake timers, not a live delay) that
        never resolves within `RERANK_TIMEOUT_MS`, assert the helper resolves to `null` within a
        bounded test time rather than hanging — this must exercise the actual `Promise.race`
        timeout path, not just a rejected-promise error path (those are different code paths per
        Decision 2).
      - A candidate set of 0 or 1 items returns `null` without calling the AI provider at all
        (design.md Risk 1 — skip when nothing to reorder).
      - A candidate set larger than `RERANK_CANDIDATE_CAP` (20) never reaches this helper at all
        in practice (see Task 2.2's caller-side skip) — this helper itself doesn't need its own
        cap-enforcement test, only `searchKnowledgeBase()`'s caller-side logic does (Task 2.5).
      Run `npm run test:unit -- manage-knowledge-rerank` and confirm all cases fail (RED) before
      implementation.
- [x] 1.3 Implement `rerankCandidates()` in `src/tools/manage-knowledge.ts` (or a new
      `src/tools/knowledge-rerank.ts` if that keeps `manage-knowledge.ts` from growing
      unreasonably — implementer's call, no behavior difference) per design.md Decisions 2/3:
      loads the prompt via `loadPrompt('knowledge-rerank', {...})`, races
      `aiProvider.sendMessage(...)` against a `RERANK_TIMEOUT_MS` (5000) timeout via
      `Promise.race`, parses the winning response via `extractJsonArrayFromAIResponse()`
      (`src/core/platform-utils.ts`), validates the parsed array is an exact match against the
      candidate ID set with no duplicates/unknowns and every score a finite number in `[0, 1]`,
      returns `null` on any validation failure, timeout, or provider error. Re-run
      `npm run test:unit -- manage-knowledge-rerank` and confirm all 1.2 cases now pass (GREEN).

## 2. Wire reranking into searchKnowledgeBase (integration test first)

- [x] 2.1 Write an integration test in `tests/integration/tools/manage-knowledge.test.ts` covering
      both spec scenarios for "A hybrid query returns a reranked result set": ingest 3+ documents
      with clearly differentiated relevance to a specific query, request a `limit` within
      `RERANK_CANDIDATE_CAP`, then assert — against the real, live AI provider; see design.md's
      Risks/Trade-offs "no deterministic AI-provider seam exists" note — the deterministic
      *invariants* reranking must satisfy regardless of which specific scores the LLM assigns:
      the response's chunks are sorted descending by their own returned `rerankScore` field, and
      every returned chunk has both `score` and `rerankScore` present. Do not assert a specific
      predicted order or specific score values — a live LLM's exact output isn't reproducible
      test input, consistent with how every other AI-touched test in this file already asserts
      structure/presence rather than exact AI-generated content. Also cover the "Reranking does
      not change the matched document set" scenario: a structured-filter query's matched document
      set is identical with and without considering `rerankScore`. Run
      `npm run test:integration -- manage-knowledge` and confirm these new cases fail (RED).
- [x] 2.2 Wire `rerankCandidates()` into `searchKnowledgeBase()` (`src/tools/manage-knowledge.ts`)
      per design.md Decision 1: call it after the existing Qdrant `vector_search` call, before
      building the final `chunks` array — but only when the request's `limit` is within
      `RERANK_CANDIDATE_CAP` (design.md Decision 5); on success, populate every chunk's
      `rerankScore` and sort descending by it; on `null` (failure) or when `limit` exceeds the
      cap, leave `rerankScore` unset on every chunk and keep the existing vector-similarity order.
      Add `rerankScore?: number` to `KnowledgeSearchResultItem`. Re-run
      `npm run test:integration -- manage-knowledge` and confirm the 2.1 cases now pass (GREEN).
- [x] 2.3 **Revised (2026-09-13): unit test, not integration — same "no deterministic AI seam"
      constraint as Task 2.1 (see design.md's Risks/Trade-offs note), and `searchKnowledgeBase()`
      constructs its own `AIProvider` internally via `createAIProvider()` rather than accepting one
      as a parameter, so there is no way to force a live deployed pod's AI call to reject/hang from
      an out-of-process integration test.** `rerankCandidates()` already collapses every failure
      mode (timeout, provider error/rejection, and a partially-valid response missing one
      candidate's score — design.md Decision 3) to a single `null` return, and Task 1.2's unit
      tests already exhaustively cover which inputs produce that `null`. What Task 2.3 actually
      needs to verify, and what Task 1.2 does NOT cover, is `searchKnowledgeBase()`'s own wiring:
      that a `null` from `rerankCandidates()` — regardless of *why* — leaves `rerankScore` unset on
      every chunk and preserves the original vector-similarity order. Write this as a unit test in
      `tests/unit/tools/` (mocking `../../../src/tools/knowledge-rerank.js`'s `rerankCandidates` to
      resolve `null`, `../../../src/core/plugin-registry.js`, `../../../src/core/embedding-service.js`,
      and `../../../src/core/ai-provider-factory.js`, following
      `manage-knowledge-search-filter.test.ts`'s existing mocking pattern for `searchKnowledgeBase()`)
      rather than `tests/integration/tools/manage-knowledge.test.ts`. Run
      `npm run test:unit -- manage-knowledge` and confirm it passes.
- [x] 2.4 **Revised (2026-09-13): the "no AI provider call was made" spy/mock assertion moves to a
      unit test, same reasoning as Task 2.3** — an out-of-process integration test against a live
      deployed pod has no spy access into that pod's internals. Two parts:
      (a) unit test in `tests/unit/tools/manage-knowledge-search-rerank-wiring.test.ts` (mocking
      `rerankCandidates` per Task 2.3's pattern): a request with `limit` above `RERANK_CANDIDATE_CAP`
      never calls `rerankCandidates()` at all (`expect(rerankCandidates).not.toHaveBeenCalled()`).
      Run `npm run test:unit -- manage-knowledge` and confirm it passes.
      (b) integration test covering "A large-limit request is unaffected by reranking" (design.md
      Decision 5): issue a request with `limit` above `RERANK_CANDIDATE_CAP` and assert the response
      returns the full requested `limit` of results (not truncated to the cap), in
      vector-similarity order, with no `rerankScore` field on any chunk — the field's absence is
      itself sufficient observable proof reranking didn't run (Decision 3's "fully reranked or not
      at all" contract), without needing internal spy access. Run
      `npm run test:integration -- manage-knowledge` and confirm it passes.
- [x] 2.5 **Revised (2026-09-13): the "askQueries results are reranked" sub-test is dropped, not
      deferred — product decision confirmed.** `askQueries`'s `KnowledgeAskChunk` response never
      forwards `rerankScore` (already noted as out of this design's scope in Task 2.1's own test
      file comment); asserting "the same reranked ordering is observable through that path"
      without that field would mean comparing the returned chunk order against vector-similarity
      order, which isn't a reliable signal either — a live LLM's rerank order and the original
      vector order can coincidentally match, and `askQueries`'s own agentic tool-use loop may
      call `searchKnowledgeBase()` more than once and collect chunks across iterations, so even a
      real reorder isn't guaranteed to survive intact into the final response. The alternative —
      extending `askQueries`'s output contract to include `rerankScore` — was explicitly declined:
      confirmed to stay out of scope. No test is written for this sub-scenario; reranking
      continues to run internally on `askQueries`'s underlying `searchKnowledgeBase()` call
      (within the cap), it just isn't independently observable through that endpoint's response
      shape. Second half of this task (confirming `intent-resolution.ts:3173-3177`'s `limit: 40`
      calls are unaffected) is already covered by Task 2.4's generic
      `limit > RERANK_CANDIDATE_CAP` unit test in
      `tests/unit/tools/manage-knowledge-search-rerank-wiring.test.ts` — those calls exercise the
      exact same `searchKnowledgeBase()` code path that test already pins.

## 3. High-signal OKF fields folded into embedding input

- [x] 3.1 Write unit tests in `tests/unit/core/knowledge-ingestion.test.ts` covering both spec
      scenarios: a document with `domain`/`scope`/`service` frontmatter produces an embedding
      input string that includes those field values prefixed before body content (assert on the
      string passed to `embeddingService.generateEmbedding()`, e.g. via a spy); a document with
      `trust-level`/`lifecycle-state` (fields outside the declared set) does NOT have those values
      folded into the embedding input string. Run `npm run test:unit -- knowledge-ingestion` and
      confirm the new cases fail (RED).
- [x] 3.2 Implement the embedding-input prefix in `src/core/knowledge-ingestion.ts` per design.md
      Decision 4: before calling `embeddingService.generateEmbedding(chunk.content)`, prepend a
      short plain-text prefix built from the frontmatter's `domain`/`scope`/`service` fields (only
      the fields actually present — a document missing `domain`, for instance, has no `domain:`
      line in the prefix, not an empty one). Applied identically for every chunk of a document.
      Re-run `npm run test:unit -- knowledge-ingestion` and confirm the 3.1 cases now pass (GREEN).

## 4. Documentation

- [x] 4.1 Update `docs/knowledge-ingestion-architecture.md` to describe the reranking step and the
      high-signal-field embedding fold, including the fail-open behavior and the
      `RERANK_CANDIDATE_CAP` bound. Verify: doc accurately describes the shipped behavior (spot
      check against the actual code, not just design.md).
- [x] 4.2 Add a changelog fragment (`changelog.d/<slug>.feature.md`, towncrier naming per
      `CLAUDE.md`) describing the reranking capability and the embedding-input change.

## 5. Full-change verification

- [ ] 5.1 Run `npm run test:unit -- manage-knowledge-rerank` and
      `npm run test:unit -- knowledge-ingestion` and
      `npm run test:integration -- manage-knowledge` and
      `npm run test:integration -- knowledge-ask` (targeted patterns only, not the full suite) and
      confirm all pass together.
- [ ] 5.2 Manually verify PRD #108's stated success criterion end-to-end: issue a hybrid query
      (structured filter + semantic similarity) against a real deployed cluster and confirm the
      returned `rerankScore` values differ meaningfully from `score` values for at least one
      result — capture this as evidence in the implementation PR's description, not just as a
      passing automated test.
