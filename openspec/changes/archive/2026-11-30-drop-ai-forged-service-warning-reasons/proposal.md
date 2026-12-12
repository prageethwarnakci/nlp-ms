## Why

Follow-up to issue #222 and to the OpenSpec change `warn-partial-deterministic-and-show-original-query`
(PRs #224 and #225), whose design decision D8 made the service own one warning reason,
`DETERMINISTIC_PATH_PARTIAL`, and recorded the rest of the gap as a follow-up.

The AI's parsed JSON is the `resolveIntent` result object on every AI-resolved path, and
`validateAIResolvedResult` keeps any well-formed AI `warnings[]` entry whatever its `reason`. The service
computes fourteen other warning reasons itself, from facts the AI cannot see (the deterministic path's
result, the knowledge base, the merge branch). The AI is never told to write any of them. So an AI, or a
query that steers it, can put one of them into the response:

- A forged `DETERMINISTIC_PATH_FAILED` makes the service stand down from adding the real
  `DETERMINISTIC_PATH_PARTIAL` (the builder skips when that reason is already present), so a result whose
  deterministic path only partly resolved looks as if it had no such note.
- A forged `LOCATION_NOT_GROUNDED`, or a forged divergence reason, can make a result look flagged, or can
  stop the service adding its own gating warning (the provenance backstop skips when any gating warning is
  already present), and carries AI-chosen text under a reason callers and the docs read as the service's.
- The text of every such entry reaches the caller and the audit row, which stores `warnings` whole.

D8 closed this for one reason. This change closes it for the rest of the reasons the service owns, with the
same mechanism.

## What Changes

Behaviour tightening only. No response field is added or removed, no reason is renamed or reworded, and
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` and the REST shapes are unchanged.

- The service drops every AI-written `warnings[]` entry whose `reason` is exactly one of the reasons it
  computes itself: `OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`,
  `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`, `LOCATION_NOT_GROUNDED`,
  `AI_ONLY_UNCORROBORATED`, `AI_VALUE_UNCORROBORATED`, `TARGET_QUALIFIER_UNPARSED`,
  `DETERMINISTIC_PATH_FAILED`, `AI_PATH_FAILED`, `DETERMINISTIC_PATH_PARTIAL`, `ALIAS_COLLISION` and
  `SPEC_PATTERN_COLLISION`. The drop runs on the AI's JSON before the service appends any warning of its
  own, so a warning the service genuinely computes is never dropped, and it is the only one of its reason
  that the result carries.
- The reasons the AI legitimately writes are left alone: `AI_SEMANTICALLY_REASONED` (the prompt instructs
  it), `SUBMIT_OVERRIDE` and `NL_DRAFT_OVERRIDDEN` (the prompt instructs a `SUBMIT_OVERRIDE` warning without
  naming the reason, and the service has a twin it deduplicates against), and any reason the service does
  not know.
- One shared set of service-owned reasons, one helper, and the same content-free drop log as D8: the log
  line carries the reason and a count, never the warning's message, the query or any AI text.
- Gating is unchanged: `DISPATCH_GATING_WARNING_REASONS`, `dispatch.ready`, the confirmation token and
  `guidance` are computed exactly as before from the warnings the service itself computes.

Out of scope: dropping AI-written `errors[]` entries, an allow-list of AI warning reasons, any change under
`prompts/`, any change to what gates dispatch, and persisting anything new in the audit row.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `resolution-reasoning-summary`: one requirement is added (an AI-written warning with a service-owned
  reason never reaches the result), and the existing requirement "A deterministic path that resolved only
  part of the query is named in a warning" is modified so its ownership sentence and one scenario no longer
  say that the AI's warnings with other reasons are returned untouched.

## Impact

- Code: `src/tools/intent-reasoning-summary.ts` (the set of service-owned reasons, the drop helper and its
  log); `src/tools/intent-resolution.ts` (the two calls of the helper, comments that list the warning
  reasons). No new import cycle: the set lives in the module that already owns the strip.
- Contract: none. `warnings[].reason` stays a plain string. A result that carried an AI-written entry with
  one of these reasons now carries only the service's own entry, if the service computes one.
- Tests: the existing unit files that pin the pre-change pass-through of `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED` are updated (that pin was the recorded gap); new unit cases cover each dropped
  reason, the ordering, the kept reasons, the gating negatives and the log. No integration test is added
  (the AI's output cannot be forced to forge a reason end to end); the existing integration jobs in CI are
  the regression evidence.
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog
  fragment.
- Cost: none. No extra pass, no AI call, no prompt change.
- Not touched: `prompts/`, `dispatchIntent`, the confirmation-token logic, the dispatch gate, the audit
  table and its migrations.
