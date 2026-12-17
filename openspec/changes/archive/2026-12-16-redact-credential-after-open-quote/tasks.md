## 1. Design

- [x] 1.1 Options weighed (design D1) with the repository's facts; no contract, security model, dependency or migration is touched, so the human design gate does not apply (D2).

## 2. Unit tests first (RED)

- [x] 2.1 `tests/unit/core/safe-error-text.test.ts`: `token="zzz` then `password="S9SECRET"` (LF, CRLF, single quotes, unquoted later value, three lines, JSON-style later key); closed values keep their surroundings; a quoted value holding `token=...` is redacted whole (`password="my token=ABC done" end` gives `password="***" end`); 1 MiB quoted values do not throw. Verified RED against the old redaction (`token="***"S9SECRET"`).
- [x] 2.2 `tests/unit/core/knowledge-ingestion-job.test.ts`: the two "known limit" tests of the quote pairing become regression tests (`zzz` redacted inside the logged 50; B and C dropped after context A).

## 3. Implementation

- [x] 3.1 `src/core/safe-error-text.ts`: `NEXT_CREDENTIAL`, a third terminator for both quoted alternatives of `KEY_VALUE_PAIR`.
- [x] 3.2 Review CR-001 of PR #518: `redactKeyValuePairs` redacts the union of `KEY_VALUE_PAIR` and `KEY_VALUE_PAIR_PAIRED` (the pairing of before), so nothing the redaction hid before is shown. Property test `tests/unit/core/safe-error-text-never-reveals-more.test.ts` (copy of the redaction before, 20,000 generated texts) written RED first.
- [x] 3.3 Review CR-003: the overflow margin (about 4 MiB, a factor of four below the 1 MiB bound) corrected in the comment of `MAX_TEXT_BEFORE_REDACTION` and pinned by a test at exactly the bound.

## 4. Docs and changelog

- [x] 4.1 `docs/troubleshooting.md`, the comment of `loggedFailedPodTail`, `changelog.d/452-redact-credential-after-open-quote.bugfix.md`.
- [x] 4.2 Sync the delta into `openspec/specs/` when the change is archived. **Archive check 2026-12-16:** synced by the pull request that carries this note.

## 5. Verification

- [x] 5.1 Scoped runs: `safe-error-text`, `knowledge-ingestion-job`, and every unit test that imports `safeErrorText` / `boundAiText`; `npx tsc --noEmit`.
