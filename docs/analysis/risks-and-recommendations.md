# Risk Assessment & Refactor Recommendations

Codebase-analysis task 20 — synthesis of tasks 11–19. Everything below was
independently verified against source (grep, direct reads, and in several
cases a targeted correction after an initial claim didn't hold up — see the
individual docs for the trail). Prioritized by actual operational impact,
not code volume.

## Resolved (PRD #55, 2026-07-21)

### `nlp-ms-stack`'s default config posted capability scans to a route that no longer existed
**Source:** `deployment-configuration.md`. Originally a Priority 1 finding
here: `charts/nlp-ms-stack/values.yaml` shipped `capabilityScan.enabled: true`
by default, creating a `CapabilityScanConfig` CR whose hardcoded endpoint,
`http://nlp-ms:3456/api/v1/tools/manageOrgData`, was removed from this fork
on 2026-07-11 along with the tool it targeted. Investigating the fix
surfaced that none of the vendored controller's 5 CRDs had any live
consumer in the current 5-tool surface, so PRD #55 removed the entire
`dot-ai-controller` chart (and the `capabilityscanconfig.yaml`/
`resourcesyncconfig.yaml` CR-instance templates) rather than just
disabling one default. See `deployment-configuration.md`'s "Resolved"
section for the full removal record.

## Priority 2 — dead code with real removal risk if left ambiguous

These aren't bugs today (nothing calls them, so nothing breaks), but each
represents either a security-sensitive surface nobody is exercising, or
config/type surface that actively misleads a reader about what the system
can do.

### 2. Two full "AI picks from discovered tools" executor factories, unused
**Source:** `plugin-boundary.md`, `auth-and-rbac.md`.
`PluginManager.createToolExecutor()` and
`McpClientManager.createToolExecutor()` both exist specifically to let an
AI tool-loop dynamically select from plugin/external-MCP tools — neither
has a single caller anywhere in `src/`. The `resolveIntent` tool-loop (the
only live one) hardcodes exactly one tool. Companion finding:
`McpAttachableOperation` is still typed `'remediate' | 'operate' | 'query'`
— all three removed 2026-07-11 — and `getToolsForOperation()` (the function
that would route discovered tools to them) has zero callers either.
**Fix:** delete both `createToolExecutor()` methods and the `attachTo`
routing surface, or wire one of them into `resolveIntent` if
externally-discovered tools are meant to augment intent resolution.
Either is better than the current state, where a correctly-implemented,
independently-tested outbound-MCP-auth layer (`mcp-client-auth.test.ts`,
15/15 passing) protects a mechanism nothing can reach.

### 3. ~~`src/core/internal-tools.ts` — 462 lines, zero importers~~ — Resolved (PRD #55)
**Source:** `plugin-boundary.md`. PRD #55 (#56) deleted the file and its unit test. `git_clone`/`fs_list`/`fs_read`/
`git_create_pr`, path-traversal-hardened, built for an "investigation loop"
feature (PRD #407/#408) that no longer has an entry point. Security-relevant
code with no test exercising it in production because nothing calls it.
**Fix:** delete, or resurrect the investigation-loop feature it was built
for — leaving hardened-but-orphaned filesystem/git tools in the tree is
pure downside (maintenance cost, audit surface) for zero present benefit.

### 4. Duplicate KB search/delete implementations, one dead
**Source:** `knowledge-base-pipeline.md`. `manage-knowledge.ts` and
`core/knowledge-ingestion.ts` each independently implement
`searchKnowledgeBase()`; only the former is called (by `resolveIntent` and
`askQueries`). `core/knowledge-ingestion.ts`'s version, plus its
`deleteKnowledgeByUri()` wrapper, are dead — confirmed via grep across
`src/` and `tests/`. **Fix:** delete both dead exports; if the two live
implementations of ingest/delete-by-uri logic (which currently *are*
correctly shared) ever need search too, point job-mode workers at
`manage-knowledge.ts`'s version instead of maintaining two copies.

### 5. `EmbeddingService`'s advertised "keyword-only fallback" doesn't exist
**Source:** `ai-provider-abstraction.md` (cross-cutting with
`knowledge-base-pipeline.md`). The module header claims graceful
degradation to keyword search when no embeddings key is configured. In
reality: `generateEmbedding()` (the one both ingest and search actually
call) throws immediately with no fallback; `generateEmbeddings()` (batch)
returns `[]` with a "falling back to keyword search" log line but has zero
callers anywhere and returning `[]` isn't keyword search regardless. **Fix:**
either implement the advertised fallback or correct the doc-comment and
delete the dead batch method — the gap between documented and actual
behavior is the risk, not the missing feature itself (nothing currently
depends on the fallback existing).
**Status (2026-12-04):** the header was corrected in GitHub issue #319 and the
batch log line in #329 (it now says it returns no embeddings);
`generateEmbeddings()` still has no callers.

### 6. ~~`GitKnowledgeSource` CRD is installable but not reconciled by anything this repo ships~~ — Resolved (PRD #55)
**Source:** `knowledge-base-pipeline.md`. The real sync mechanism is a
Helm-values-driven CronJob (`kb-sync-cronjob.yaml`); the CRD used to still
be installed by the vendored `dot-ai-controller` chart, creating a silent
no-op trap for anyone who discovered and created one. PRD #55 removed the
entire `dot-ai-controller` chart (all 5 CRDs, not just this one) on
2026-07-21, taking the CRD definition with it — this finding no longer
applies.

## Priority 3 — cosmetic / low-risk staleness

A recurring pattern across nearly every task: comments, examples, and
default-value tool names referencing `recommend`/`remediate`/`operate`/
`query`/`manageOrgData`/`prompts`/`project-setup` — all removed in the
2026-07-11 or 2026-07-13 scope cuts, none affecting runtime behavior:

- `NoOpAIProvider`'s header cites `prompts`/`project-setup` as example
  AI-free tools (`ai-provider-abstraction.md`).
- `withToolTracing()`'s JSDoc example uses `'recommend'`
  (`tracing-and-telemetry.md`).
- `mcp-client-registry.ts`'s JSDoc example uses `getToolsForOperation('remediate')`
  (`auth-and-rbac.md`).
- ~~Dead `/api/v1/prompts/sources` body-size-cap code~~ — removed 2026-07-28
  (`INGEST_MAX_RAW_BODY_BYTES`, `PROMPTS_INGEST_PATHNAME`,
  `isPromptsIngestRequest()`; `RequestBodyTooLargeError` kept as generic
  infra, see `mcp-request-flow.md`).
- The 401 response's `WWW-Authenticate` header still points at
  `.well-known/oauth-protected-resource`, a URL no OAuth provider in this
  fork serves (`mcp-request-flow.md`).
- 7 of 16 catalogued, `x-in-scope: true` operations
  (`replaceIntent`, `listSpecifications`, `getSpecification`,
  `retireSpecification`, `getDraft`, `replaceDraft`, `deleteDraft`) are never
  named by the deterministic classifier (`classifyOperation`) — vestigial from
  the removed `manageIntent`/`manageIntentSpecification` tools
  (`intent-resolution-pipeline.md`). The classifier does name the two report
  reads, `listIntentReports` and `getIntentReport` (issue #328), so those are
  not in this group. The AI path is not closed to the seven: the prompt lists
  only the seven operations it was written for, but the code does not limit
  the AI's answer to that list, so an AI answer that names one is carried
  through `resolveIntent` (`tests/integration/tools/ai-stub-resolve-intent.test.ts`
  sends AI-named `replaceIntent`, `replaceDraft`, `retireSpecification` and
  `deleteDraft` answers; whether a live model ever does so is not measured).
  The deterministic reading can never corroborate such a result, so when it
  did not resolve the request the result goes through the AI-only gates, and
  when it resolved another operation the divergence gates
  (`OPERATION_DIVERGENCE`) apply instead; an AI-named `replaceDraft` whose draft id the
  request does not type after the word `draft` is held with
  `AI_ONLY_UNCORROBORATED`, which no `override` lifts
  (`applyAiChosenReplaceDraftHold`, issue #403). So "no path can ever select
  them" is not true; what is true is that nothing deterministic reaches them,
  and catalogue metadata still overstates what `resolveIntent` dispatches from
  a plain-language request.
- `ServerStartedEventProperties.k8s_version`/`deployment_method` are always
  `undefined` in every telemetry event sent — the call site was
  intentionally simplified but the type/interface wasn't
  (`tracing-and-telemetry.md`).

None of these need urgent action; bundling their cleanup into whichever PR
next touches the same file is more efficient than a dedicated pass, except
where noted otherwise above.

## Structural observations (no fix needed, worth remembering)

- **More than one replica works only with Postgres, and carries known
  limits**: MCP session state still lives in one process's in-memory `Map`
  (`mcp-request-flow.md`). The chart renders `replicaCount` above 1 only when
  Postgres is configured (the spent-nonce store of dispatch tokens and
  verdicts is then shared) and sets `MCP_STATELESS_FALLBACK=true`, so a
  replica serves a follow-up for a session another replica holds (GitHub
  issue #406; `deployment-configuration.md`). The default stays one replica.
  What it costs, accepted and documented rather than fixed: a terminated
  session's id is served, where the MCP specification says 404; a
  `notifications/cancelled` across servers has no effect; with
  authentication switched off the fallback serves any caller and nothing rate-limits
  it (an ingress rate limit is the lever); a rollout that adds or removes the
  fallback refuses the follow-ups that reach a pod without it, and the MCP
  SDK's own client does not re-initialize by itself; a 1-to-N upgrade runs
  more server pods than N for a while, so it needs free node capacity, and a
  failed one leaves the fallback on until `helm rollback` is run first (both
  in `deployment-configuration.md`); plugin discovery, the
  embedding breaker and the version tool's session files are per pod; and
  `kubectl scale` or an HPA outside the chart bypasses the chart's checks.
- **Chat/tool-loop AI calls have no circuit breaker**; only embeddings do
  (`ai-provider-abstraction.md`). `resolveIntent`'s tool-loop is the
  highest-traffic AI call in the system and has zero protection against a
  provider that's down hard, beyond the Vercel AI SDK's own per-call
  retries.
- **Auth is a single shared secret with no per-caller identity**
  (`auth-and-rbac.md`) — by design, not an oversight, and consistent with
  why `manageIntent`/`manageIntentSpecification` were removed rather than
  hardened. Any future tool design assuming `getCurrentIdentity()` carries
  meaningful per-user information would be building on a foundation that
  doesn't exist yet.
- **Two independently-evolving test groupings** (local batch script vs. CI
  matrix) for the same 17 files, currently in sync but with nothing
  enforcing it stays that way (`integration-test-coverage.md`) — the
  `integration-batch-playbook` initiative's audit script is the right fix,
  already tracked separately.

## What's *not* a risk, despite first appearances

Worth stating explicitly since several of the above could be
misread as "this fork is falling apart": the actually-live 5-tool surface
(`version`, `manageKnowledge`, `askQueries`, `resolveIntent`,
`dispatchIntent`) is well-tested (task 19: zero orphaned test files,
dedicated unit + integration coverage for every tool), the conservative
AI/regex reconciliation in intent resolution is deliberately over-engineered
toward safety (task 12), and the auth/tracing/telemetry layers that *are*
live are each internally consistent and correctly scoped down from the
upstream project. Every issue above is leftover surface area from features
removed in the 07-11/07-13 scope cuts that wasn't fully swept, not evidence
of instability in the current mission-scoped code.
