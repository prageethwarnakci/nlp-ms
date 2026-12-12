## Why

Follow-up to issue #222. `resolveIntent` holds back a result that only the AI path resolved: it adds the dispatch-gating
warning `AI_ONLY_UNCORROBORATED` (change `harden-ai-only-dispatch-gate`) unless the result is exempt. The exemption is
meant for a read or destructive operation that the deterministic classification of the request confirms. It is wider
than that. It applies whenever the result's own `operationClass` label and the deterministic path's `operationClass`
are each `read` or `destructive`, so it treats a read classification and a destructive classification as the same
thing, and it takes the result's class from a field of the AI's JSON, not from the operation catalogue.

The shape that gets through: the deterministic path classifies the text as a read and fails (a read with no id,
for example `show me the status of the old gateway`), and the AI answers `resolved: true` with a `deleteIntent`
operation, an honest `destructive` label and a target id that the text does not contain. The result is exempt, carries
no `AI_ONLY_UNCORROBORATED`, passes the `TARGET_ID_REQUIRED` gate (which only checks that an id is present, not where it
came from) and the final dispatch gate (the label equals the catalogue class), and comes back `dispatch.ready: true`
with a signed confirmation token over a `DELETE` body for that id. The same hold lets a read with an AI-written id (and a
`listIntents`) through with no hold warning. A `createIntent` that the AI labels `destructive` or `read` is exempt from the
hold too; it is withheld today only by the final gate's class-mismatch check (change
`fail-closed-dispatch-gate-on-unresolved-result`), and carries no `AI_ONLY_UNCORROBORATED`. The change
`fail-closed-dispatch-gate-on-unresolved-result` recorded the resolved read and delete shape as a follow-up (its design,
Open Questions 3) because its final gate cannot see which merge branch produced the result.

## What Changes

Behaviour tightening only, in one function, `applyAiOnlyProvenanceWarning` in `src/tools/intent-resolution.ts`. No
response field is added or removed; `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, the REST shapes, every prompt and
`DISPATCH_GATING_WARNING_REASONS` are unchanged. The warning, its `message` and its gating are unchanged.

- The exemption applies only when the AI result and the deterministic result genuinely agree. Every class is the
  catalogue's class (`getOperationMeta` of the operation name), not a label:
  1. both operations are in the catalogue with a safety class of `read` or `destructive`, and the two operation names
     are equal (a read never corroborates a destructive operation, nor the reverse, and `getIntent` does not corroborate
     `listIntents`);
  2. the class label each side carries equals the catalogue class (a label the catalogue does not confirm is not
     trusted, so the change can only add the hold, never remove it);
  3. every target id the AI result carries (under `id`, `draftId`, `intentId` or `specId`, the keys the dispatch layer reads
     a target id from) equals the id the deterministic classification extracted under the same key; an id carried when none
     was extracted, or a different one, is not corroborated.
- Otherwise the hold fires as it does today: `AI_ONLY_UNCORROBORATED`, gating, the same message.
- The structured hold log line keeps its four keys; the two class values are now the catalogue's class (or `absent`)
  instead of the labels, so nothing the AI wrote reaches the log.

Decided in the design, not built: the AI-only branch keeps an AI-supplied `target` that the deterministic path did not
extract (the hold alone closes the shape; dropping it would change the `operation` the caller sees and the override flow).

Out of scope, recorded in the design: the `override:true` bypass in `dispatchIntent`, the token-versus-target gap,
`TARGET_ID_REQUIRED` keying on the label, and any change to `dispatch-intent.ts`.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: the requirement "A write resolved by the AI path alone stays dispatch-gated" is
  modified (the read/destructive exemption now requires the same catalogued operation, catalogue-confirmed classes and
  corroborated target ids), with new scenarios for the shapes above.

## Impact

- Code: `src/tools/intent-resolution.ts` only (`applyAiOnlyProvenanceWarning`, one small helper, and the comments the
  change makes false). No new import: `getOperationMeta` is already imported. Not `dispatch-intent.ts`.
- Contract: none. A result that was `dispatch.ready: true` because the exemption wrongly applied is now
  `dispatch.ready: false` with the additional warning `AI_ONLY_UNCORROBORATED` and no confirmation token. No result that
  was withheld becomes ready. A caller that reads `warnings[]` sees one more entry on those results.
- Tests: new unit file `tests/unit/tools/intent-resolution-ai-only-hold-operation-match.test.ts`; the AI-only tripwire
  `intent-resolution-ai-only-dispatch-gate.test.ts` is extended (the two mixed read/destructive rows of its exemption
  matrix move to the "gated" matrix, because they pinned the old widening); one precondition in
  `intent-resolution-fail-closed-dispatch-gate.test.ts` is updated (it asserted the old exemption). No integration test
  is added or edited (the integration directory belongs to the tester role, and the local Kind cluster cannot be started
  on this machine); the existing integration jobs in CI are the regression evidence. No existing integration assertion
  is flipped (see design D7).
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog fragment.
- Cost: none. No extra pass, no AI call, no prompt change.
- Not touched: `prompts/`, `dispatch-intent.ts`, the confirmation-token logic, the final dispatch gate, the location
  grounding gate, `DISPATCH_GATING_WARNING_REASONS`, the audit table.
