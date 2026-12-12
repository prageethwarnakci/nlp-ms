## Context

See `proposal.md` for the motivation and `specs/resolution-reasoning-summary/spec.md` for the changed
requirements. Citations are `file:line` against commit `583cf735` (the base of this change).

How `guidance` is written today:

- `buildInterpretedGuidance(receivedQuery, interpretedQuery, verified)` (`src/tools/intent-reasoning-summary.ts:247-252`)
  builds a sentence that contains the AI-written rewrite (`"${interpretedQuery}"`) when verified, and the
  received query (`Your query "${receivedQuery}"`) when that query passes `isSafeDisplayText`
  (`:89`, `:248`). Both are interpolated verbatim.
- `isSafeDisplayText` (`:87-91`) allows letters, digits, spaces and `. , % ' ’ - / ( ) & + : _ #`, at most
  200 characters, single line. That blocks quotes, markup and control characters, so the double quotes
  around the echoed text cannot be closed early, but it does not stop an instruction-like sentence made of
  plain words.
- `applyInterpretedGuidance(result, receivedQuery, withheldByGate)` (`:271-275`) writes it, only when
  dispatch is withheld by a gating warning, `override:true` would be accepted (`overrideCanLiftDispatch`,
  `:259-264`), `guidance` is unset and a rewrite exists. The handler calls it after the dispatch decision
  (`src/tools/intent-resolution.ts:3997`).
- `sanitizeInterpretedQuery` (`:99-103`) keeps the rewrite as safe display text for the `interpretedQuery`
  field, which is data in a named field and is not touched by this change.
- Other echo channels that already existed and stay as they are: the AI-written
  `AI_SEMANTICALLY_REASONED` warning message (the AI-warning sanitiser checks shape only) and
  `requestBody.humanExpression` (the verbatim query, overwritten by the service,
  `src/tools/intent-resolution.ts:3788`, "humanExpression must be a deterministic, verbatim echo").

The risk, stated without softening: `guidance` is the field a calling agent is most likely to treat as the
service's own instruction, and it sits next to "dispatch with override:true". Text that a hostile query
steers the AI into writing, or that the query itself contains, can therefore reach that agent as if the
service had said it.

## Goals / Non-Goals

**Goals:**
- Make the property structural instead of filtered: `guidance` written by this capability is one of two
  fixed sentences, so nothing a query or the AI says can reach it.
- Keep the useful part of the feature: the caller still learns, from structured fields, that a rewrite
  exists, what it is (`interpretedQuery`), whether it verified, and that it must proceed with
  `override:true` or re-send.

**Non-Goals:**
- Changing `interpretedQuery`, `interpretedQueryVerified`, `reasoning`, the verification pass, the
  dispatch gate or the conditions for writing `guidance`.
- The `AI_SEMANTICALLY_REASONED` message and `humanExpression`. They are older, separate channels. Naming
  them here is so a reader does not think this change closes them.
- Making `interpretedQuery` itself safe against a caller that pastes it into a prompt. It is data in a
  named field and keeps its existing safe-display-text rule.

## Decisions

### 1. Fixed sentences, no interpolation
The verified sentence is `Your query was semantically reasoned to the reading in interpretedQuery, which
also resolves deterministically. Proceed with it (dispatch with override:true), or re-send the query.` The
unverified one is `Your query was semantically reasoned to a different reading, but that reading could not
be verified deterministically. Please re-send the query.` Both are constants; `buildInterpretedGuidance`
takes only `verified`.
*Why:* a constant cannot carry anything a query or the AI wrote, so no filter, charset or length rule has to
be right. The text still names the field to read (`interpretedQuery`) and keeps the owner's
"proceed or re-send" choice.
*Alternative A (rejected):* echo only a rewrite whose words all come from the service's own vocabulary (the
resolved service type, the spec key, the location label, the operation verb and a small stopword set), and
drop the quoted query. It keeps today's wording, but it needs that vocabulary assembled per result, it
still copies AI-chosen words into the instruction channel, and every filter miss falls back to a second
sentence that has to be specified and tested. More code and more states for the same protection.
*Alternative B (rejected):* drop only the received query and keep the rewrite. The rewrite is the AI-written
part, which is the larger half of the concern.
*Alternative C (rejected):* leave it as it is. The risk was accepted once as bounded and recorded; the
reviewer raised it three times, a fix is small, and nothing released depends on the wording.

### 2. The reading stays available as data
`interpretedQuery` is unchanged, so the caller can still show "your query X was read as Y": the guide gets
a short example that builds that sentence from `interpretedQuery` and the query the caller already holds.
That is where text from the query belongs, in a place the caller knows is data.

### 3. The spec states the property, not just the strings
The two sentences are in the modified requirement, and a new requirement states what they guarantee: no
character from the received query or the AI. That way a later edit that adds a placeholder to the sentence
fails a requirement, not only a string comparison.

### 4. `isSafeDisplayText` stays; only its use for the received query goes
It still protects the `interpretedQuery` field (`sanitizeInterpretedQuery`, `:99-103`). The `<subject>`
branch that quoted the received query goes away with the interpolation, and `applyInterpretedGuidance`
no longer needs the received query.

## Risks / Trade-offs

- [A caller that showed `guidance` as the whole sentence loses the quoted text] -> The guide shows how to
  build it from `interpretedQuery`; no release contains the old wording (`git tag --contains 9e76db8e` is
  empty), so no released consumer can depend on it.
- [`interpretedQuery` can still hold instruction-like plain text] -> It is data in a named field with the
  safe-display-text rule, which is the same trust class as `humanExpression`; a caller that pastes it into
  a prompt makes that choice. Out of scope, named above.
- [The sentence names `interpretedQuery`, which must then be present] -> It is written only when a rewrite
  exists (`result.interpretedQuery !== undefined`), so the field is always there when the sentence is.
- [The live-capture docs and exact-string tests go stale] -> Tasks 2-3 update them test first; the guide's
  captured response is re-taken live, not edited by hand.
- [Other echo channels remain] -> Named as non-goals. They predate this change and need their own decision.

## Migration Plan

Behaviour change in a response field's text only, no data migration and no new dependency. Deploy with the
normal chart release. Rollback is reverting the change; callers that ignore `guidance` text are unaffected
either way.
