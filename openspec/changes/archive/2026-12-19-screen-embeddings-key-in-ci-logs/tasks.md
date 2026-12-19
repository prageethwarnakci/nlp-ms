## 1. Tests first

- [x] 1.1 `EMBEDDINGS_API_KEY` in the credential fixtures of both capture tests, and a test that every secret the test steps of
  `ci.yml` receive is in both captures' lists; run them and see them fail

## 2. Fix

- [x] 2.1 Add `EMBEDDINGS_API_KEY` to both captures' lists and see the tests pass
- [x] 2.2 `docs/troubleshooting.md` and a changelog fragment

## 3. Evidence and delivery

- [x] 3.1 On a local cluster with made-up credential values, show the key reaching a captured log before the fix and the file
  being withheld after it
- [x] 3.2 Cross-Agent Review, pull request (#822), `mirror-ci`
