## Why

GitHub issue #347. Line numbers are at `main` `da4c636f`: `src/tools/intent-resolution.ts` (IR) and
`src/tools/intent-reasoning-summary.ts` (SUM) unless another file is named.

Issue #236 (PR #334, change `verify-ai-reading-per-field`) gave every resolved result whose AI path resolved a service-computed
`verification`: per field (operation, service type, location, specification) whether the deterministic path `verified`,
`contradicted` or left `unverified` the reading the result returns (`buildVerification`, SUM:436-455). Its design D7 made the field
informational: nothing reads it (SUM:417-434, IR:235-240, IR:5190-5196).

Nothing else compares the AI's `constraints.serviceType` or `specification.specId` with the deterministic reading. The merge
compares the operation (IR:2849-2938) and the location (`reconcileLocationValueFromRegex`, IR:1122-1221), never those two
(IR:1578-1584). So when both paths resolve and agree on the operation, an AI answer that names a different specification or a
different service type comes back `dispatch.ready: true`, with a confirmation token and no warning. Unit tests pin that today
(`tests/unit/tools/intent-resolution-verification.test.ts` rows 254-269 and 468-472). Dispatch would then send a body for a spec
or service the deterministic reading does not support, and `verification` is the only signal of it.

Since issue #237 Phase 2 (change `sign-dispatch-verdict-and-single-use-tokens`), a hold `resolveIntent` adds is signed into the
dispatch verdict (`dispatchHoldsOf`, IR:4944-4995) and enforced by `dispatchIntent`. A hold added now protects both calls.

The decision implemented here is the issue's recommendation. It was adopted so the work can go ahead; the user makes the final
call when reviewing the PR.

## What Changes

- **A contradicted specification or service type withholds dispatch.** When `verification.specification` or
  `verification.serviceType` is `contradicted`, the result carries a new gating warning, reason `VERIFICATION_CONTRADICTED`
  (`code: VALIDATION_WARNING`, `httpStatus: 200`). Its message names the contradicted field(s). The result is not
  dispatch-ready and carries no confirmation token. The hold is signed into the verdict and **refuses `override:true`**.
- **A contradicted operation or location gets a non-gating warning.** Reason `VERIFICATION_CONTRADICTED_ADVISORY`. It names the
  field(s) and changes nothing about readiness. It is left out for a field whose disagreement an existing warning already
  reports: `OPERATION_DIVERGENCE` for the operation and `LOCATION_DIVERGENCE` for the location.
- **The rule runs in one place:** in `handleResolveIntentTool`, after `applyReasoningFields` and before the dispatch (M4) chain.
  It recomputes the verification from the reasoning context, so it does not depend on the display-only step, whose `catch`
  deletes `verification` on any error (SUM:615-621). Every dispatch decision and every signed verdict see it.
- Both reasons are service-owned. An AI-written warning with either reason is removed at ingress, like the other service-owned
  reasons (`SERVICE_OWNED_WARNING_REASONS`, SUM:174-194).
- `verification` keeps its shape and values. Its doc comments and the docs stop saying that it never gates.
- **Contract (explicit, additive):** `warnings[].reason` can carry two new values. A dispatch verdict's `withheld` and
  `noOverride`, and `dispatchIntent`'s `HOLDS` and `HOLD_NOT_OVERRIDABLE` refusals, can name `VERIFICATION_CONTRADICTED`.
  `RESOLUTION_ERROR_SCHEMA.reason` is `z.string()` (IR:311-316), so no MCP or REST schema text changes. A result that was
  `dispatch.ready: true` with a contradicted specification or service type is now `dispatch.ready: false`. A caller that
  dispatched such results will be refused.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`: the requirement "The verification never changes what is gated" (added by
  `verify-ai-reading-per-field`, not yet archived) is replaced by one that says which contradicted fields withhold dispatch and
  which only warn.
- `dispatch-confirmation-gate`: the requirement "One rule decides whether a hold's text offers override and whether
  dispatchIntent accepts it" (added by `sign-dispatch-verdict-and-single-use-tokens`, not yet archived) lists
  `VERIFICATION_CONTRADICTED` among the holds that refuse override.

## Impact

- Code:
  - `src/tools/intent-resolution.ts`: the rule and the call in the handler; `DISPATCH_GATING_WARNING_REASONS`;
    `gatingWarningOffersOverride` and the closing sentence; doc comments.
  - `src/tools/intent-reasoning-summary.ts`: `SERVICE_OWNED_WARNING_REASONS`; doc comments that say `verification` never gates.
- Tests:
  - New unit tests for the rule, per field and state.
  - Existing unit tests that pin "contradicted stays ready" flip:
    - `intent-resolution-verification.test.ts`;
    - `intent-resolution-ai-field-trust.test.ts:1087-1092`.
  - Reason lists in these unit tests:
    - `intent-resolution-divergence-gate.test.ts`;
    - `intent-resolution-merge.test.ts:2078-2090`;
    - `intent-resolution-service-owned-warning-reasons.test.ts`;
    - `dispatch-intent-verdict-tokens.test.ts`.
  - Integration:
    - a new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`;
    - the gating-set copy in `tests/integration/tools/intent-resolution-gating-warning-messages.test.ts`.
- Docs:
  - `docs/nlp-natural-language-guide.md`: the verification section, the service-owned list, and the override and holding lists;
  - `docs/analysis/intent-resolution-pipeline.md`: the closing-sentence table, the verification section, and the reason counts.
- Not changed: the shape and meaning of `verification`, `reasoning`, `interpretedQuery`, `requestBody`, every REST path, every
  MCP input schema, the AI prompt, and every existing gating reason's override rule.
