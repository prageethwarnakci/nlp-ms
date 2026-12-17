## Why

PR #217 shipped `guidance` text that copies the AI-written rewrite and the received query word for word,
next to an instruction to dispatch with `override:true`. The copied text is limited to short plain
characters, but that still allows an instruction-like sentence, and a calling agent may trust `guidance`
as the service's own words. An automated security reviewer raised this on #216, #217 and #218, and the
#217 merge message records it as a known residual risk. The fix does not need the text: `interpretedQuery`
already carries the rewrite as data, so a caller can show the sentence from the structured fields.

## What Changes

- The two `guidance` sentences become fixed strings that contain no text from the received query and no
  text from the AI:
  - verified: `Your query was semantically reasoned to the reading in interpretedQuery, which also
    resolves deterministically. Proceed with it (dispatch with override:true), or re-send the query.`
  - unverified: `Your query was semantically reasoned to a different reading, but that reading could not
    be verified deterministically. Please re-send the query.`
- The spec states the property directly as a new requirement: `guidance` written by this capability
  carries no character taken from the received query or from the AI.
- The conditions for writing `guidance` do not change: only when dispatch is withheld by a gate that
  `override:true` can lift, only when a rewrite exists, never over existing `guidance`, and never for an
  operation `dispatchIntent` would refuse to override.
- The `<subject>` rule goes away (quoting the received query only when it is safe display text), because
  nothing is quoted any more.
- Unchanged: `interpretedQuery` (still safe display text, display only), `interpretedQueryVerified`,
  `reasoning`, the dispatch gate, the confirmation token, every warning and `requestBody.humanExpression`.
- Not breaking for any release: no release tag contains the implementation (`git tag --contains 9e76db8e`
  is empty). It does change the wording of a field that reached `main` on 2026-11-29.
- Out of scope, named so it is not mistaken for covered: the AI-written `AI_SEMANTICALLY_REASONED`
  warning message and `requestBody.humanExpression` are separate echo channels that already existed and
  are not touched.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `resolution-reasoning-summary`: the requirement "Guidance offers proceed or re-send only for a verified
  rewrite" changes its two sentences to fixed text without the quoted query or rewrite, and a new
  requirement "Guidance carries no text taken from the query or the AI" is added.

## Impact

- Code (at implementation time, not in this change): `buildInterpretedGuidance` and its comment in
  `src/tools/intent-reasoning-summary.ts`; `applyInterpretedGuidance` loses its received-query argument.
  `isSafeDisplayText` stays, because the `interpretedQuery` field still uses it.
- Tests: the exact strings in `tests/unit/tools/intent-resolution-interpreted-guidance.test.ts` and in
  `tests/integration/tools/intent-resolution-reasoning-summary.test.ts`, plus a test that a hostile query
  and a hostile rewrite leave the sentence unchanged.
- Docs: `docs/nlp-natural-language-guide.md` (the real captured response needs a fresh live capture, and
  the fixed unverified sentence changes) and `docs/analysis/intent-resolution-pipeline.md`.
- The existing changelog fragment of the unreleased feature
  (`changelog.d/show-interpreted-query-and-reasoning-status.feature.md`) is amended, with no new entry,
  because the feature has not been released. After merge, the change is archived and the main spec is
  updated by the sync.
- Callers: a UI or agent that wants the old wording builds it from `interpretedQuery` and the query it
  already holds; the guide shows how.
- Not touched: the dispatch gate, `dispatchIntent`, the audit table, the IC-MS/ID-MS boundary.
