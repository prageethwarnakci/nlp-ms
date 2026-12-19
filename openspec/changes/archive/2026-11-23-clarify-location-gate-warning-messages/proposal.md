## Why

When `resolveIntent` cannot verify a resolved location against the knowledge
base's location aliases, it withholds dispatch (`dispatch.ready: false`, no
confirmation token) until the caller sets `override: true`. That gate is
deliberate: two extraction methods agreeing, or one reasoning past the other,
is not the same guarantee as a deterministic alias match, and nothing else
catches a confidently wrong location on a write. But the warnings that carry
the gate do not say so:

- `LOCATION_NOT_GROUNDED` says the location "was resolved but not verified
  against knowledge base aliases" and ends "Use override:true to dispatch
  anyway". It never says that dispatch is withheld, or that the verification
  that failed is the deterministic one.
- `LOCATION_DIVERGENCE`, in the variant where AI's location is kept, says "AI's
  value was kept". That reads as "AI won, proceed", yet the warning gates
  dispatch exactly like the other divergence reasons.
- `docs/nlp-natural-language-guide.md:71` calls `LOCATION_DIVERGENCE` an
  "informational warning", which contradicts `DISPATCH_GATING_WARNING_REASONS`
  in `src/tools/intent-resolution.ts` (it is a gating reason). The guide's only
  explanation of the gate (line 125) covers the AI-only variant, not a
  misspelled location where the service resolved fine.

A caller who types "spin up LB in Sydni DC" therefore sees the AI reason
"Sydni" to "Sydney", a divergence note and a not-grounded note, and no
statement of what that adds up to.

## What Changes

- **BREAKING**: the `message` text of two `resolveIntent` warnings changes.
  - `LOCATION_NOT_GROUNDED` becomes
    `Location "<id>" was resolved but could not be verified deterministically against knowledge base aliases, so dispatch is withheld. Confirm the location, then use override:true to dispatch.`
  - `LOCATION_DIVERGENCE`, AI's location kept, becomes
    `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path computed a different value ("<deterministic id>") that it could not verify against knowledge base aliases.`
  - The `LOCATION_DIVERGENCE` variant where the deterministic location replaces
    AI's is unchanged.
  - Anyone who matches on message text must update; the `reason` values are
    what to match on and they do not change.
- Prose only. No `reason`, `code` or `httpStatus` changes, no change to when a
  warning is emitted, no change to which warnings gate dispatch (the gate reads
  `reason`, not `message`), and every interpolated value is kept.
- The `LOCATION_NOT_GROUNDED` message deliberately does not say "reasoned by
  the AI": the warning fires for any resolved location that is not grounded,
  including a deterministic-only result and a result where both paths agree on
  an unverified value. The AI step is already reported by
  `AI_SEMANTICALLY_REASONED`.
- Vocabulary follows the project's current wording: the non-AI path is
  "deterministic" (never "regex"), and an AI reading of a misspelling is
  "semantically reasoned" (never "corrected"), because nothing verifies it.
- `docs/nlp-natural-language-guide.md` is fixed: line 71 stops calling
  `LOCATION_DIVERGENCE` informational, line 125 explains why dispatch is
  withheld and covers the misspelled-location (divergence) variant, and the
  live sample at line 109 is re-captured from the dev cluster (the
  execute-then-document rule in `docs/CLAUDE.md`).
- The `ai-fuzzy-match-confidence-gate` spec gains a contract for the
  `LOCATION_NOT_GROUNDED` message, which no spec pins today.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `intent-divergence-corroboration`: the requirement "Reconciliation warning
  messages call the non-AI path deterministic" pins the old `LOCATION_DIVERGENCE`
  text in the scenario "Location divergence where AI's location is kept". It is
  MODIFIED (whole requirement repeated, scenario titles kept) so that scenario
  carries the new text, and its closing sentence, which says only the wording
  that names the path changes, is amended to cover the added clause.
- `ai-fuzzy-match-confidence-gate`: gains an ADDED requirement, "An
  unverified-location warning states that dispatch is withheld", pinning the new
  `LOCATION_NOT_GROUNDED` message and that its reason, `code`, `httpStatus` and
  gating are unchanged. The existing requirement "Existing dispatch gating for
  unverified locations is unchanged" is not touched.

## Impact

- **Code**: `src/tools/intent-resolution.ts`, two message templates (line 695
  for `LOCATION_DIVERGENCE`, line 1945 for `LOCATION_NOT_GROUNDED`, main at
  9229558a). Logger calls, comments and identifiers are untouched.
- **API contract**: REST `POST /api/v1/nlp/resolutions` and the MCP
  `resolveIntent` tool return the new text in `warnings[].message`. The tool
  input/output schemas are unchanged (`message` is a plain string). Any
  consumer that matches on the old message text breaks; matching on `reason`
  is unaffected.
- **Tests**: `tests/unit/tools/intent-resolution-merge.test.ts` (line 621 pins
  the old kept-variant text through `expectDeterministicWording`) and the
  fixture at `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:438`
  (hand-copied old `LOCATION_NOT_GROUNDED` text); new unit pins for both templates and for
  the invariant behind the kept-variant clause. No existing integration test asserts either
  message text (they match on `reason`), so a new scoped integration file,
  `tests/integration/tools/intent-resolution-location-gate-messages.test.ts`, is written
  first (design D7), registered in `BATCH_INTENT` in
  `tests/integration/infrastructure/run-integration-tests.sh`, and listed in
  `docs/integration-test-coverage.md`.
- **Docs**: `docs/nlp-natural-language-guide.md` lines 71, 109, 112 and 125, and a row in
  `docs/integration-test-coverage.md` for the new integration file.
  `examples/knowledgebase/im` does not quote either message and is not touched
  (it is a separate repo with its own PR process).
- **Audit trail**: `resolutions.warnings` already holds the old message text
  for rows written before this change; those rows are not migrated.
- **Release notes**: changelog fragment of type `breaking`, in the
  implementation PR.

## Non-goals

- No change to the dispatch gate: which warnings gate dispatch, the override
  mechanism, and the AI-only provenance gate (`AI_ONLY_UNCORROBORATED`) are as
  decided in Engram #2735 and #2751.
- No change to the text of `AI_ONLY_UNCORROBORATED` or
  `DOMAIN_AMBIGUITY_DIVERGENCE`, which share the "Use override:true to dispatch
  anyway." tail and also do not say that dispatch is withheld. Aligning them is
  a follow-up.
- No new warning reason and no change to `AI_SEMANTICALLY_REASONED`.
