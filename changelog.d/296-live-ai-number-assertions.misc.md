Test-only: integration tests no longer assert numbers that a live AI writes (issue #296, following #286). There are six such assertions:

- **`intent-resolution-3`, both mixed-domain tests ("provision ran surgical slice in sydney" and "provision surgical slice with RAN coverage preservation in Sydney"):** they accepted an unresolved ambiguous result and required its surgical candidate at exactly 1.0. The deterministic path resolves both intents to surgical-connectivity at 1.0, so since PRD #68 the result is always resolved. An AI that calls them ambiguous gets the override-gated divergence, which sets the surgical candidate to 1.0. The only branch that answers unresolved needs the deterministic path to fail, and it returns the AI's own numbers. Both tests now require:
  - `resolved: true` at the grounded Sydney hospital;
  - the surgical spec and service type whenever the deterministic resolution was returned (`AI_PATH_FAILED` or `DOMAIN_AMBIGUITY_DIVERGENCE`);
  - the full override-gated divergence, if there is one.

  When both paths resolve, the merge keeps the AI's own service type and spec, so no surgical choice is asserted there.
- **`intent-resolution-1` "resolves surgical slice in Sydney":** no longer requires the overall `confidence` to be 1.0. Below 0.95 that number is the AI's own. The grounded location at 1.0 is still asserted.
- **`intent-resolution-8`:** no longer requires the overall `confidence` to be at least 0.8. It now asserts what the service guarantees for an explicit verb: either the deterministic operation classification (createIntent, 1, "defined"), or the AI's own operation with an `OPERATION_DIVERGENCE` warning and dispatch withheld.
- **`intent-resolution-location-type`'s Nowhereville test and `intent-resolution-2`'s unknown-place test:** they no longer require exactly 0.85, or the deterministic id on a 0.85 tie, because the merge keeps the AI's own number and id when that number is not lower. A shared helper, `expectUnverifiedLocationFlowThrough`, asserts what is guaranteed:
  - the status is `unverified`;
  - the number is at least 0.85;
  - the id is either the phrase, or differs from it with a `LOCATION_DIVERGENCE` warning.
- **`intent-edge-cases-2` "rejects entirely unrelated intent":** no longer requires a `CONFIDENCE_TOO_LOW` result's `confidence` to be below 0.3. For this intent the deterministic path answers `SPEC_NOT_FOUND`, so that failure and its number are the AI's own.

Two unit files pin the guarantees for each merge branch with a scripted AI:

- `tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts` gains the one-service intents of `intent-resolution-3`.
- A new `tests/unit/tools/intent-resolution-live-ai-numbers-contract.test.ts` covers the overall confidence, the operation, the unknown location and the unrelated intent.

No product code, prompt or spec changed.
