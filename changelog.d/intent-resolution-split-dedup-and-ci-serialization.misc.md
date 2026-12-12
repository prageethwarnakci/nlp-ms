The 10 `intent-resolution-N.test.ts` files (split from the original
`intent-resolution.test.ts`, PR #135) each duplicated the same helpers
(`ingestKbData`, `expectAuditResolutionPath`, `createAndDispatchViaOverride`,
`resolveUntilDispatchReady`, `logNLPCommand`, and the `NLP_URL`/`DISPATCH_URL`/
`AUDIT_RESOLUTIONS_URL` constants) — enough to fail SonarCloud's duplication
gate at 38.6% (limit 3%). Centralized them into
`tests/integration/tools/helpers/intent-resolution-shared.ts`; each split
file now imports only what it uses. No test name, body, or assertion
changed (76/76 tests, verified via `vitest list` diff against HEAD).

Also fixed a CI concurrency race (Cross-Agent Review CR-001 on PR #135):
`.github/workflows/ci.yml`'s `intent-resolution` matrix job invoked
`run-integration-tests.sh intent-resolution`, a bare positional filter that
matches all 11 `intent-resolution*.test.ts` files and runs them as
concurrent vitest forks (default `maxForks: 30`) — each file's `beforeAll`
does a destructive KB wipe + re-ingest against the same shared Qdrant
collection, so one file's KB reset could race another file's in-flight
assertions. Switched the job to `run-integration-tests.sh --batch intent`,
which already pins `maxForks=1` (serialized) for this exact file set.
