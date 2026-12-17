## 1. Tests first (RED)

- [x] 1.1 `tests/unit/scripts/nlp-nu-main-setup.test.ts` (new). RED on 0d75069e: 4 failed | 2 passed of 6 (the two that pass: nushell is available, and `--build-local false` installs nothing).

## 2. Implementation (GREEN)

- [x] 2.1 `nlp.nu`: `npm ci` before `npm run build`.
- [x] 2.2 `scripts/kyverno.nu`: `--version "3.8.2"`.
- [x] 2.3 Review CR-001: `main apply kyverno` leaves a newer installed release alone (RED 3 failed | 8 passed of 11; GREEN 11).

## 3. Docs and changelog

- [x] 3.1 `docs/dev/dev-environment.md`: the Kyverno pin.
- [x] 3.2 `changelog.d/fix-nlp-setup-clean-checkout.bugfix.md`.
