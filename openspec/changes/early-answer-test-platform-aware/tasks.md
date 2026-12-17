## 1. Reproduce (RED)

- [x] 1.1 (RED: 6 failed, 1 passed) On `main` at `6f9b8af9`, macOS, Homebrew Node 26.15.0: `npx vitest run --config=vitest.unit.config.ts tests/unit/ci/integration-http-client-early-answer.test.ts`. The failing tests: (1) the ingress answers 413 and resets while the body is still being sent: the 413 is returned, not ECONNRESET; (2) nlp-ms answers 413, half-closes and closes with the body unread: the 413 is returned, not EPIPE; (3) the client reads the answer in two turns, its end arriving with the reset: the 413 is returned; (4) the request reuses a keep-alive connection from an earlier request, then gets 413 and a reset: the 413 is returned; (5) the server resets without answering: the request fails with the reset; (6) the server sends part of an answer, then resets: the request fails, it neither hangs nor returns the part. The one that passes is the control, a server that reads the whole body and answers 200. Cases 1 and 2 reject with `write EPIPE` where the 413 is expected. Cases 3 and 4 return the 413 and fail only on the connection's error code (`EPIPE`, expected `ECONNRESET`). Cases 5 and 6 reject with `EPIPE` in the message, expected `ECONNRESET`.
- [x] 1.2 Cause (design.md, Context): the order of the answer and the failed write on macOS and on Linux, with three Node builds each; the macOS kernel and kqueue without Node; the libuv source; the real client with a free event loop.

## 2. Change (GREEN)

- [x] 2.1 (GREEN: 5 passed, 2 skipped on macOS) `tests/unit/ci/integration-http-client-early-answer.test.ts`: `RESET_ERROR_CODE` in the six error-name checks, `test.skipIf(onMacOS)` on cases 1 and 2, and the paragraph in the header.
- [x] 2.2 `docs/dev/integration-testing-guide.md`: the "Common Issues" entry, with the real output of the command.
- [x] 2.3 `changelog.d/667-early-answer-test-platform-aware.misc.md`.

## 3. Verify

- [x] 3.1 (`Tests  5 passed | 2 skipped (7)` in 4 of 4 runs) The file on macOS, Node 26.15.0.
- [x] 3.2 (eslint exit 0; `Type-check of src/ and tests/: 73 error(s), none above the baseline`) `npx eslint tests/unit/ci/integration-http-client-early-answer.test.ts` and `npm run typecheck:tests`.
- [x] 3.3 (3 files and 108 tests pass) `tests/unit/openspec/cited-change-paths.test.ts` (the fragment cites no change folder), `tests/unit/docs/doc-links-to-excluded-paths.test.ts` and `tests/unit/ci/cluster-identity-consumers.test.ts` (it reads the guide).
- [x] 3.4 `openspec validate early-answer-test-platform-aware --strict` prints `Change 'early-answer-test-platform-aware' is valid`.

## 4. Review and release

- [ ] 4.1 Cross-Agent Review of `type: code` on the local branch before the first push: luna (`gpt-6-luna`, `xhigh`), one pass; terra (`gpt-6.1-terra`, `medium`) only if luna's `Doubts:` line is not `none`.
- [ ] 4.2 Push once, open the pull request with `Closes #667`, and wait for `mirror-ci` and the review to settle. The human design gate does not apply: the owner decided (design.md D6), and no contract, security-model, ownership or dependency change is involved.
- [ ] 4.3 After the merge, archive this change in a separate documentation pull request (`/opsx:archive`) and tick the open boxes there.
