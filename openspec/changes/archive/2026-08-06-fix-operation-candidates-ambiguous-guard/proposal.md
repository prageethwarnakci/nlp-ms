## Why

`resolveIntent`'s output contract promises that whenever a result is ambiguous
(`ambiguous: true`), `operationCandidates` is a populated array describing the
competing operations, so a caller can present them for disambiguation. That
invariant is violated whenever domain-ambiguity is detected *before*
operation-ambiguity: `gatedResult.ambiguous` gets set `true` early by the
domain-ambiguity merge logic (`src/tools/intent-resolution.ts:1418-1508`), and
the later block that would attach `operationCandidates`
(`src/tools/intent-resolution.ts:3518`) is gated on `!gatedResult.ambiguous`,
so it never runs. The caller receives `ambiguous: true` with no candidates to
disambiguate against.

Confirmed live via 3 separate CI failures on PR #81's `intent-resolution.test.ts`
(different specific test case each time, always the same assertion shape:
`ambiguous: true` but `operationCandidates` not an array). It is provider-agnostic
— it only manifests when a given intent's exact wording triggers both
domain-ambiguity classification and operation-candidate generation in the same
resolution, which happens at different rates depending on which AI provider/model
is doing the classification, so it surfaces as apparent "flakiness" rather than a
deterministic failure. Root cause and history: Engram
`bugfix/intent-resolution-operation-candidates-guard`.

The `!gatedResult.ambiguous` guard was intentionally added (per its own comment,
referencing a prior PRD #68 incident on "surgical slice with load balancing in
Sydney") to stop generic operation-ambiguity guidance text from clobbering a more
specific domain-ambiguity guidance message already set. That protection is still
needed — this change narrows it so it no longer also suppresses the
`operationCandidates` array.

## What Changes

- Split the existing `!gatedResult.ambiguous` guard's two effects: continue
  skipping the generic operation-ambiguity `guidance` string when
  domain-ambiguity guidance is already set (unchanged behavior, still prevents
  the PRD #68 clobbering regression), but always attach `operationCandidates`
  whenever `gatedResult.operation?.candidates?.length` is truthy, regardless of
  whether `gatedResult.ambiguous` was already `true` from an earlier path.
- No change to when `ambiguous` itself is set, and no change to
  `dispatch.ready` gating — both already correctly block dispatch on either
  form of ambiguity.

## Capabilities

### New Capabilities
- `operation-ambiguity-candidates`: whenever a `resolveIntent` result has
  `ambiguous: true` due to unresolved operation classification,
  `operationCandidates` must be a populated array of the competing
  operations, independent of whether the ambiguity flag was first raised by
  domain-ambiguity or operation-ambiguity detection. Distinct from the
  existing `intent-divergence-corroboration` capability (same file, different
  behavior contract — that one covers AI/regex value divergence severity, not
  operation-candidate surfacing).

### Modified Capabilities
(none)

## Impact

- `src/tools/intent-resolution.ts` (~lines 3518 and the domain-ambiguity merge
  block ~1418-1508): the guard condition and the block it guards.
- `tests/integration/tools/intent-resolution.test.ts`: the shared assertion
  pattern (`if (result?.ambiguous) expect(Array.isArray(result?.operationCandidates))...`)
  currently intermittently fails; no test file changes are anticipated since
  the existing assertions already encode the correct contract — they should
  simply stop failing.
- No API/schema changes: `operationCandidates` is already an optional field in
  the output schema (`src/tools/intent-resolution.ts:137,234`); this only
  changes when it gets populated, not its shape.
