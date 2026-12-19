## 1. KB Content & Ingestion

- [x] 1.1 Confirm `examples/knowledgebase/im` submodule pointer is at
      `eb38407` (`im`'s `main` tip, bare "broadband" alias fix merged via
      `im` PR #78 — re-pinned here after an audit finding on the original
      unmerged-feature-branch pin `d771ffc3`)
- [x] 1.2 Add `fixed-connectivity` to the `domains` array in
      `ingestKbData()` (`tests/integration/tools/intent-resolution.test.ts`)
      so its KB docs are ingested alongside `surgical-slice`,
      `load-balancer`, `ran-energy`

## 2. Regression Test

- [x] 2.1 Add an integration test asserting `"provision broadband in
      Sydney"` resolves to `specification.specId === 'ispec-fc-001'`,
      `entityConfidence.locationStatus === 'grounded'`, and no
      `REGEX_PATH_FAILED`/`LOCATION_NOT_GROUNDED` warning in the result

## 3. Verification

- [x] 3.1 Run `npm run test:integration -- intent-resolution` (targeted
      only, per this repo's testing rules) and confirm the new test passes
      and no existing test in the file regresses. Confirmed GREEN twice,
      independently, by tester against the corrected `eb38407` pin. Other
      failures in the same runs are all pre-existing/known categories (one
      documented `(known regression)`, issue #82's LOCATION_NOT_PROVIDED
      bug — fixed on a separate branch not yet merged here — and the
      already-known local corporate-proxy/deepseek timeout flakiness) —
      not caused by this diff.
- [x] 3.2 Run `openspec validate fixed-connectivity-broadband-coverage
      --strict` and confirm it passes. Confirmed passing when the change
      was drafted.
