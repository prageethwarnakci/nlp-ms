## Why

GitHub issue #374. Line numbers are at `main` `670cdc0b`: `src/tools/intent-resolution.ts` (IR) and
`src/tools/intent-reasoning-summary.ts` (SUM) unless another file is named. The research report behind the line references is
summarized in design.md, "Context".

Issue #347 (PR #376, change `hold-on-contradicted-verification`) holds dispatch when the deterministic reading contradicts the
returned specification or service type. The comparison it uses, `compareReading` (SUM:472-485), reads only the result's
top-level `specification.specId` and `constraints.serviceType`.

The confirmation token and the signed dispatch verdict do not bind those fields. They bind the operation, the target ids and a
SHA-256 digest of `requestBody` (`boundRequestOf`, `src/tools/dispatch-verdict.ts:75-93`). `dispatchIntent` sends that body
(`buildConfirmationBody`, `src/tools/dispatch-intent.ts:692`).

On an AI-resolved path the body is the AI's own JSON. It carries its own copies of the ids:
- `intentSpecification.id`;
- `expression.iri`;
- `expression.expressionValue.context.constraints.serviceType`.

No step copies, checks or syncs them: the merge syncs only the location into the body (IR:1210-1219), and ingress never looks
inside `requestBody` (IR:688-917). So an AI answer whose top-level fields agree with the deterministic reading, but whose body
names another specification or service type, gets:
- `verification` `verified`;
- no hold;
- `dispatch.ready: true` and a token, for a body the deterministic reading contradicts.

#347's design named this as a Non-Goal and a follow-up. The reverse (a contradicted top-level value over a correct body) is
already held.

## What Changes

- **The body copies are compared.** `compareReading` checks every copy the dispatched body carries against the deterministic
  reading:
  - `specification`: the top-level `specification.specId` and the body's `intentSpecification.id`, both against the
    deterministic spec id; and the body's `expression.iri` against the deterministic `expression.iri`.
  - `serviceType`: the top-level and the body `constraints.serviceType`, both against the deterministic service type.
  - A field is `contradicted` when any of its copies differs. A missing, empty or non-string copy against a deterministic value
    counts as different, as it does today for the top-level copy.
- **The hold and the display stay one comparison.** `VERIFICATION_CONTRADICTED` and the displayed `verification` both come from
  `compareReading`, as #347 decided. So `verification.specification`/`serviceType` now say `contradicted` when only the body
  disagrees. Shape, values, presence, warning reasons, message text and override rules are unchanged.
- **The deterministic snapshot keeps the deterministic `expression.iri`** (resolved results only, non-empty).
- **Not added:** a hold when the AI's top-level and body copies disagree with each other and the deterministic path has no
  value. No such result is dispatch-ready today, though an override of an overridable hold can still send it. The issue
  offers this as an option; it needs a new gating condition, and it is left to a follow-up issue (design D4).
- **Contract (explicit):** no schema, reason, REST path or override rule changes. Behaviour: an AI result whose body copies
  differ from the deterministic reading is now held (`dispatch.ready: false`, no token, `VERIFICATION_CONTRADICTED` in the
  verdict) where it used to be ready. Its `verification` says `contradicted` where it used to say `verified`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`:
  - The requirement "The result carries a per-field verification of the AI's reading" (added by `verify-ai-reading-per-field`,
    not yet archived) compares every copy of the specification and service type that the returned result carries, not only
    the top-level ones.
  - The requirement "A contradicted specification or service type withholds dispatch; a contradicted operation or location
    only warns" (added by `hold-on-contradicted-verification`, not yet archived) gains scenarios for a body-only
    contradiction, the reverse case, and a body missing a copy.

## Impact

- Code: `src/tools/intent-reasoning-summary.ts` (`DeterministicSnapshot`, `snapshotDeterministic`, `compareReading` and its
  doc comments). The IR doc comments that describe what `verification` compares (IR:235-245, IR:4916-4927). No change to the
  merge, the gate, the verdict or `dispatchIntent`.
- Tests:
  - Unit:
    - `tests/unit/tools/intent-resolution-verification.test.ts`: `snapshotDeterministic`, `compareReading` and the handler
      tables;
    - a new focused test file for the bypass and its reverse.
  - The shared harness `aiResolved()` (`tests/unit/tools/helpers/reasoning-summary-harness.ts:96-106`) gets a full body
    that matches its knowledge base. Today its body carries no ids, which the strict rule would read as contradicted.
  - Integration: body-only cases in the hold phase of `tests/integration/tools/ai-stub-resolve-intent.test.ts`.
- Docs:
  - `docs/nlp-natural-language-guide.md`: the verification table and "What a contradiction does";
  - `docs/analysis/intent-resolution-pipeline.md`: the per-field verification, and the "Left open" note that names this
    issue.
- Not changed: every MCP and REST schema, the AI prompt, the warning reasons and their texts, the override rule,
  `dispatchIntent`, and the merge's handling of the body.
