## 1. Tests first (RED)

- [x] 1.1 `nlp-nu-main-setup.test.ts`: the pin is 3.10.0 or later, the upgrade table, a refused upgrade fails the step, neither installer switches the chart's refusal off. RED on 40ca6dad: 3 failed, 13 passed.
- [x] 1.2 `version.test.ts`: expects the version `1.20.0`.

## 2. Implementation (GREEN)

- [x] 2.1 `scripts/kyverno.nu`: chart 3.10.0.
- [x] 2.2 `run-integration-tests.sh`: chart 3.10.0; the headroom figures re-checked.

## 3. Proof on a real cluster

- [x] 3.1 Fresh cluster: `nu nlp.nu apply kyverno`, `examples/policies`, the 309-case admission matrix of PR #798: 158 admit, 151 deny, no verdict differs from 1.18.2. In `nlp.nu`'s own order (policies first, matched CRDs after) the 277 create cases do not differ either.
- [x] 3.2 Over 3.8.2 with the old legacy policies: refused, still 3.8.2, same 309 verdicts. After moving to the new policies: upgraded to 3.10.0, same 309 verdicts.
- [x] 3.3 `version` endpoint of a deployed server: 3.10.0 gives installed, `1.20.0`, ready; no Kyverno gives not installed; chart 3.3.7 (1.13.4, `kyverno.io` CRDs only) gives installed, ready. `version.test.ts` 5/5 against 3.10.0, with the AI stub and a local embeddings server in place of real keys.
- [x] 3.4 Enforcement during the upgrade (three upgrades from 3.8.2 with the policies in place): 30446 forbidden requests, 0 admitted, 14 refused with `failed calling webhook`.

## 4. Docs and changelog

- [x] 4.1 `docs/dev/dev-environment.md`, `docs/ai-engine/tools/version.md`.
- [x] 4.2 `changelog.d/`: a new fragment, and two unreleased ones that this change made wrong.
