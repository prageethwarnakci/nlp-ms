## Why

Follow-up to issue #222 and to the OpenSpec change `drop-ai-forged-service-warning-reasons` (PR #227), whose
design D5 left one warning reason deliberately AI-writable: `NL_DRAFT_OVERRIDDEN` (with `code:
SUBMIT_OVERRIDE`), the report that an explicit `submit: true` overrode a draft request in the query text.

It was left AI-writable for two reasons, both of which this change removes:

- `prompts/intent-resolution.md` tells the AI to "add a `SUBMIT_OVERRIDE` warning" when an explicit
  `submit: true` contradicts an NL draft request, without saying whether that is the `code` or the `reason`.
  So the service could not tell the AI's report from a forged one.
- The service writes the same warning only on the deterministic path. When that path fails, the AI's own
  report can be the only one the caller gets.

The cost of leaving it so: a spurious or forged `NL_DRAFT_OVERRIDDEN` cannot be dropped, so it can claim an
override the caller never asked for or that the text does not contain, and it can stand next to the
service's own copy in the same result under different text.

The condition itself is not a semantic judgement. The service already detects it from two facts it holds
without the AI: the query text (a fixed keyword pattern) and the `submit` value the caller sent. So the
service can write the warning on every path, and the AI no longer needs to.

## What Changes

Behaviour tightening only. No response field is added or removed, no reason is renamed or reworded, and
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` and the REST shapes are unchanged.

- The service computes the override warning itself on every path that returns a resolved result carrying a
  `requestBody.submit`: both paths resolved, only the AI path resolved (the deterministic path failed),
  only the deterministic path resolved, and no AI provider. It is written once, with the text the service
  already uses, and only when the caller passed `submit: true` and the query text asks for a draft.
- `NL_DRAFT_OVERRIDDEN` joins the service-owned warning reasons: an AI-written entry with that reason is
  dropped from the AI's output at the trust boundary, before the service adds anything of its own, like the
  other fifteen. The set of service-owned reasons becomes sixteen.
- `prompts/intent-resolution.md` (the "Submit precedence" paragraph, the only place it asks for the
  warning) stops telling the AI to add a `SUBMIT_OVERRIDE` warning. The AI still sets `draftDetectedInNLP`
  and still applies the submit-precedence rule, exactly as before. The one other sentence that tells the AI
  to "note the override" (the user message built in `doIntentResolution`) is trimmed the same way.
- Gating is unchanged: `NL_DRAFT_OVERRIDDEN` is not in `DISPATCH_GATING_WARNING_REASONS` and stays out of
  it; `dispatch.ready`, the confirmation token and `guidance` are computed exactly as before.

Out of scope: dropping by `code` (decided in design D5), imposing the caller's `submit` on an AI-only body,
the `?? true` default in `applyLocationGate` (recorded as an open question), dropping AI-written `errors[]`
entries, and any change to what gates dispatch.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `resolution-reasoning-summary`: the requirement "A warning the AI writes under a reason the service
  computes never reaches the result" is modified (sixteen reasons, `NL_DRAFT_OVERRIDDEN` no longer
  AI-writable); two requirements are added (the service reports the submit override on every path; the AI
  prompt no longer asks for it).

## Impact

- Code: `src/tools/intent-resolution.ts` (a shared draft-keyword helper and override-warning builder used by
  the existing deterministic emission, a post-resolution step in `handleResolveIntentTool` that adds the
  warning where the deterministic path did not, comments that list who writes which reason, one phrase of
  the AI user message); `src/tools/intent-reasoning-summary.ts` (`NL_DRAFT_OVERRIDDEN` in
  `SERVICE_OWNED_WARNING_REASONS`, comments). No new import cycle.
- Prompt: `prompts/intent-resolution.md`, one sentence of the "Submit precedence" paragraph.
- Contract: none. `warnings[].reason` stays a plain string. A caller sees the same override warning as
  before in every case where it appeared with the service writing it; the cases that change are an
  AI-written one the service would not have computed (now dropped) and an AI-only result where the AI did
  not write one (now carries the service's).
- Tests: new unit cases for the truth table (explicit `submit` true/false/absent x draft in the text yes/no
  x each path outcome), the boundary strip, the code decision, the prompt contract and the AI user message;
  the unit files that pinned `NL_DRAFT_OVERRIDDEN` as AI-writable are updated. No integration test is added
  or edited (reserved for the tester role; no cluster is available on this machine), and no existing
  integration test reads this warning: the existing CI integration jobs are the regression evidence, and
  they are the only place the changed prompt meets a real model.
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog
  fragment.
- Cost: none. No extra pass and no AI call; the AI prompt is a few words shorter.
- Not touched: `dispatchIntent`, the confirmation-token logic, the dispatch gate, the audit table.
