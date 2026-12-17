## Why

`mergeAIandRegexResultsInner`'s "only AI succeeded" branch
(`src/tools/intent-resolution.ts:1552-1574`) — taken whenever regex fails
entirely (e.g. `LOCATION_NOT_PROVIDED`, most commonly when a bare place name
has no preposition and isn't capitalized, per `extractLocationPhrase`'s
Pattern 3) while the AI path still resolves — backfills `operation` from
regex and corrects location semantics via `applyLocationSemanticsCorrection`,
but never backfills `targets`/`constraints`. Live-reproduced 2026-07-30:
resolving `"create lb melb"` (AI resolves the location via its own
reasoning; regex fails on the lowercase/no-preposition gap) returned
`targets: {}` (all four fields genuinely absent) and `constraints:
{serviceClass: "standard", priority: "standard", redundancyRequired:
false}` instead of the load-balancer domain's actual KB defaults
(`premium`/`high`/`true`/10ms/99.99%/5ms/0.01%).

**Scope correction made during design** (worth double-checking, same as
PRD #71's premise correction): the prompt (`prompts/intent-resolution.md:292`)
has AI author the flat `constraints`/`targets` fields directly as part of its
JSON output — they are not derived by our code from the nested `requestBody`.
So in the live case, `targets: {}` is a genuine gap (all four keys absent,
confirmed by inspecting the raw response), but `constraints.serviceClass:
"standard"` etc. are AI-authored, present values, not gaps — the AI supplied
its own (wrong, generic) values rather than omitting them. A "fill only
undefined fields" backfill, as originally conceived, closes the `targets`
gap completely but does **not** touch the `constraints` case as observed
live. Scoping this PRD to the genuine-gap case only (see What Changes); the
wrong-but-present-constraints case is the same class of problem PRD #71
addresses for the both-succeeded branch, but PRD #71's
`AI_VALUE_UNCORROBORATED` check never runs here since it requires a
`regexResult` to compare against, which doesn't exist when regex failed
entirely. That's a distinct, undefended gap — noted as a candidate follow-up
in Impact below, not fixed by this change.

## What Changes

- The "only AI succeeded" branch backfills any `targets`/`constraints`
  field AI left unset from `locationSemantics.defaults` (the domain's
  KB-parsed defaults, already computed and passed into this function
  regardless of regex's own success/failure — domain selection is
  independent of location extraction).
- Only fills gaps — never overrides a field AI did set, mirroring how
  `reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex` already treat
  a one-side-omitted field as a gap-fill, not a divergence, in the
  both-succeeded branch.
- No new warning code: this is a gap-fill (matches the silent,
  warning-free precedent set by the existing `operation`/location-semantics
  backfills in the same branch), not a disagreement between two sources —
  there's only one source (AI) plus a known-good default, not a second
  independently-computed value to diverge from.

## Capabilities

### New Capabilities
- `ai-only-resolution-defaults-backfill`: fills `targets`/`constraints`
  gaps in an AI-only resolution (regex failed entirely) from the resolved
  domain's KB-parsed defaults.

### Modified Capabilities
(none — no existing `openspec/specs/` capabilities are defined in this repo
yet; this is additive behavior layered on the existing "only AI succeeded"
merge branch)

## Impact

- `src/tools/intent-resolution.ts`: `mergeAIandRegexResultsInner`'s "only AI
  succeeded" branch (lines 1552-1574) gains a defaults-backfill step, using
  the same `ResolutionDefaults`/`locationSemantics.defaults` shape already
  threaded through the function's other branches.
- Response schema: `targets`/`constraints` on an AI-only resolution may now
  be more complete than before; no breaking change to existing fields, no
  new `warnings[]` reason.
- Test coverage: unit tests for the new backfill in
  `tests/unit/tools/intent-resolution-merge.test.ts` (mirrors that file's
  existing "only AI succeeded"/"KB-driven location semantics correction"
  describe blocks); integration coverage via a targeted case in the `intent`
  or `intent-edge` batch reproducing a no-preposition/lowercase location
  phrase.
- **Follow-up candidate, not in this PRD's scope**: an AI-authored-but-wrong
  `constraints`/`targets` value in the "only AI succeeded" branch (present,
  not a gap) has no corroboration check today — unlike the both-succeeded
  branch, which PRD #71 covers. Closing that would need a comparison against
  `locationSemantics.defaults` (or the domain-agnostic hardcoded fallback,
  as PRD #71 uses) even without a `regexResult` to diverge from, which is a
  different design shape than this PRD's simple gap-fill.
