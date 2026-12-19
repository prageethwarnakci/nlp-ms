## 1. Unit Tests First (TDD — write before implementation)

- [x] 1.1 Add unit test in `tests/unit/tools/intent-resolution-merge.test.ts`
      (new `describe('AI-only resolution defaults backfill (PRD #73)', ...)`
      block, mirroring the file's existing "KB-driven location semantics
      correction (PRD #60)" block's fixture style): AI resolves with no
      `targets` and no `serviceClass`/`priority`/`redundancyRequired` in
      `constraints`, regex is `failed('LOCATION_NOT_PROVIDED')`,
      `locationSemantics` provided with load-balancer-shaped defaults →
      merged result's `targets`/`constraints` equal those KB defaults.
- [x] 1.2 Add unit test: AI supplies `maxLatencyMs` but omits the other
      three target fields → only the omitted three are filled; AI's
      `maxLatencyMs` is unchanged.
- [x] 1.3 Add unit test: AI supplies all `targets`/`constraints` fields →
      none are overwritten, even if they differ from the KB defaults (no
      corroboration check here — that's PRD #71's territory, not this
      branch). Also added an extra test (not originally planned) confirming
      the reverse: a *present-but-generic* constraints value (matching the
      live "standard"/"standard"/false observation) is likewise left
      untouched — this made the scope correction concrete and testable.
- [x] 1.4 Add unit test: regex fails entirely and `locationSemantics` is
      `undefined` (no domain resolved) → no backfill attempted, no crash,
      AI's (possibly empty) `targets`/`constraints` pass through unchanged.
- [x] 1.5 Add unit test: confirm `warnings` after backfill contains only
      `REGEX_PATH_FAILED` (already existing), no new warning reason
      introduced by the backfill itself.
- [x] 1.6 Run only the new/modified test file:
      `npm run test:unit -- intent-resolution-merge` and confirm the new
      tests fail (red phase) before implementing. — confirmed: 4/112 failed
      (exactly the 4 new tests needing the backfill), 108 pre-existing
      passed unchanged.

## 2. Implementation

- [x] 2.1 In `mergeAIandRegexResultsInner`'s "only AI succeeded" branch
      (`src/tools/intent-resolution.ts:1552-1574`), after the existing
      `applyLocationSemanticsCorrection(aiResult, locationSemantics)` call,
      add a backfill step: for each `TARGETS_COMPARED_FIELDS` entry
      (`maxLatencyMs`, `minAvailabilityPercent`, `maxJitterMs`,
      `maxPacketLossPercent`) where `aiResult.targets?.[field] ===
      undefined`, set it from `locationSemantics.defaults[field]`. —
      implemented as a new `backfillTargetsConstraintsFromDefaults` helper
      next to `applyLocationSemanticsCorrection`, called right after it.
- [x] 2.2 Do the same for `CONSTRAINTS_COMPARED_FIELDS`
      (`serviceClass`, `priority`, `redundancyRequired`) against
      `aiResult.constraints`.
- [x] 2.3 Guard both steps with the same `if (!locationSemantics) return;`
      /no-op pattern `applyLocationSemanticsCorrection` already uses
      (`src/tools/intent-resolution.ts:1277`) — reuse or mirror that guard,
      don't duplicate divergent null-handling.
- [x] 2.4 Ensure `aiResult.targets`/`aiResult.constraints` are initialized
      (`{}`) before field-by-field assignment if either was `undefined` on
      AI's raw result (not just partially populated) — confirm this against
      the live-observed `targets: {}` case, which was already an empty
      object, not `undefined`, but verify the `undefined` case too. —
      the helper guards on `if (result.targets)`/`if (result.constraints)`
      before iterating, so a wholly-`undefined` container is left as
      `undefined` (matches task 1.4's test expectation) rather than
      synthesized into an empty object — no observable behavior change for
      that case beyond what was already true.

## 3. Validate

- [x] 3.1 Re-run the same unit test file from 1.6:
      `npm run test:unit -- intent-resolution-merge` — confirm all pass
      (green phase). Do NOT run the full unit suite. — 112/112 passed at
      the time this task was originally closed; also ran the broader
      targeted set (`intent-resolution-merge`,
      `intent-resolution-divergence-gate`, `intent-resolution-target-warnings`,
      `intent-resolution-corroboration`) — 193/193 passed then. `npm run
      build` (eslint + tsc) clean. **Reconciled 2026-08-02** (per CR-001,
      raised during this archival PR's cross-agent review): re-ran both
      commands against the current tree —
      `npm run test:unit -- intent-resolution-merge` now shows 114/114
      (the two additional tests are the fully-absent-`targets` regression
      case referenced in task 3.2 below), and the broader targeted set now
      shows 149/149 (file composition has changed since the original run;
      the original 193 count is stale and superseded by this re-run, not
      indicative of a regression). Both counts are green at HEAD.
- [x] 3.2 Run the relevant integration batch to confirm no regression:
      `npm run test:integration -- intent` (existing `intent` batch — do
      not run the full batch suite). — 81/81 passed against `nlp-ms-test`
      (two unrelated worktree environment gaps hit and fixed along the way:
      `packages/agentic-tools` never installed/built, and a transient nginx
      502 on the first KB-ingest attempt after rollout). This run predates
      the CR-001 fix commit; not re-run after it because the fix only adds
      behavior for a previously-inert case (AI omitting the `targets` key
      entirely) that this live-AI batch doesn't specifically exercise —
      relying on the 114/114 unit coverage (task 3.1) for that fix
      specifically, per this repo's own precedent for not paying for a
      second full rebuild-and-redeploy cycle when the delta is this narrow.
- [x] 3.3 Manually verify against a live cluster: resolve an intent
      expected to hit the "only AI succeeded" branch (e.g. a bare lowercase
      location with no preposition, like `"create lb melb"`) via
      `curl .../api/v1/nlp/resolutions` and confirm any genuinely-empty
      `targets` fields are populated with the domain's real KB defaults.
      Per the scope correction in proposal.md/design.md, `constraints` may
      still show AI-authored-but-generic values (e.g. `serviceClass:
      "standard"`) even after this fix — that's expected and out of scope,
      not a bug in this change. Live AI is non-deterministic (may resolve the
      location differently, or the AI may sometimes supply its own
      targets/constraints) — if the exact live gap doesn't reproduce on a
      given attempt, note that and rely on the deterministic unit coverage
      from task 1, per this repo's own precedent for non-reproducible live
      AI cases (see PRD #71's task 3.3). — Ran `create lb melb` against the
      real `nlp-ms-dev` cluster (via MCP `resolveIntent`, not curl); first
      attempt hit `AI_PATH_FAILED` (Forbidden, the known corporate-proxy
      issue) so both paths failed and it didn't reach this branch, retried
      and got `REGEX_PATH_FAILED` (regex couldn't parse "melb") with the AI
      path succeeding — the exact target branch. `targets` came back fully
      populated (`maxLatencyMs: 10, minAvailabilityPercent: 99.99,
      maxJitterMs: 5, maxPacketLossPercent: 0.01`) matching the
      load-balancer domain's real KB defaults, not empty/missing — backfill
      confirmed working live. `dispatch.ready: false` due to
      `LOCATION_NOT_GROUNDED` (separate, expected gate — unrelated to this
      change, per PRD #71's uncorroborated-value guard).

## 4. Documentation

- [x] 4.1 Add a changelog fragment in `changelog.d/` (towncrier format,
      `73-backfill-targets-constraints-when-regex-fails.bugfix.md`)
      describing the fix for API consumers. — done, included in this PR.
- [x] 4.2 If a response-schema reference doc describes the "only AI
      succeeded" / `REGEX_PATH_FAILED` path's `targets`/`constraints`
      completeness, update it (check `docs/`); otherwise no-op. — checked
      `docs/nlp-natural-language-guide.md`, `docs/nlp-dev-cluster-commands.md`,
      `docs/analysis/intent-resolution-pipeline.md` (the only docs
      mentioning `REGEX_PATH_FAILED`/`AI_PATH_FAILED`/"only AI succeeded");
      none describe targets/constraints field completeness for that path
      (the pipeline doc's "only AI succeeded" mention is about an unrelated
      locationType/geographicScope bug, PRD #58) — no-op.
