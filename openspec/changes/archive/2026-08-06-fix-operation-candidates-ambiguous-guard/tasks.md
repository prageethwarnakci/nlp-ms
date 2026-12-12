## 1. Confirm RED

- [x] 1.1 Confirm the existing `tests/integration/tools/intent-resolution.test.ts`
      assertions (`if (result?.ambiguous) expect(Array.isArray(result?.operationCandidates)).toBe(true)`)
      already encode the correct contract from `specs/operation-ambiguity-candidates/spec.md`
      — no new test file needed, since these assertions already exist and
      intermittently fail on the bug (confirmed via 3 separate PR #81 CI runs).
- [x] 1.2 If needed, extend/strengthen an existing test case (or add one) that
      deterministically forces both domain-ambiguity and operation-ambiguity
      to be true in the same resolution (rather than relying on model
      non-determinism to occasionally trigger it), so RED is reproducible
      locally without depending on AI provider variance. Run only this test
      file (`npm run test:integration -- intent-resolution`) to confirm RED
      before implementation.

## 2. Fix the guard

- [x] 2.1 In `src/tools/intent-resolution.ts` (~line 3518), split the
      compound `!gatedResult.ambiguous` guard per design.md's Decisions
      section: keep `guidance` write conditional on it not already being
      set, but always attach `operationCandidates` (and idempotently
      `dispatch`/`ambiguous`) whenever `gatedResult.operation?.candidates?.length`
      is truthy.
- [x] 2.2 Keep unit tests and lint green; do not modify
      `tests/integration/tools/intent-resolution.test.ts` (tester-owned).

## 3. Verify GREEN

- [x] 3.1 Re-run the same scoped test pattern
      (`npm run test:integration -- intent-resolution`) and confirm the
      previously-intermittent assertion now passes deterministically,
      including the new/strengthened case from 1.2.
- [x] 3.2 Confirm no regression in the domain-ambiguity guidance-precedence
      behavior (PRD #68 case) — either via an existing test covering it or a
      manual check that `guidance` is not overwritten when already set.

## 4. Review & Audit

- [x] 4.1 Reviewer pass on the diff (correctness, scope, no unrelated
      changes).
- [x] 4.2 Auditor pass (no new security/safety concerns — this is pure
      business logic, low risk, but follow standard protocol).
