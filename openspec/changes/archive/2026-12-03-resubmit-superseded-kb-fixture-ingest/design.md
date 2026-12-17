## Context

All paths and line numbers are from `main` at `84dcbde7`, read from the code and from the two CI job logs named in proposal.md.

**Who races.** The CI job `intent-edge-cases` runs `intent-edge-cases domain-ambiguity-override-gate dispatch-intent-no-bearer-in-response` (`.github/workflows/ci.yml:298`), which vitest resolves to four files: `intent-edge-cases-1`, `intent-edge-cases-2`, `domain-ambiguity-override-gate` and `dispatch-intent-no-bearer-in-response`. Bare file names run as concurrent forks, which `run-integration-tests.sh:107-112` states as a property of how the job is invoked. All four register their KB setup with the same `installKbFixtureHooks` (`kb-fixture-ensure.ts:273`), whose `beforeAll` is `ingestFixtures` (`:281`), which is `writeDocs` (`:146-161`): a sequential `PUT` per declared document, throwing on the first response that is not `success: true`.

The declared documents overlap on purpose: `fixtureDocsForDomains` puts `location-registry.md` first in every catalogue (`:99-106`), so all four forks start with a `PUT` of the same uri at the same moment, then walk the domain documents in the same order. `EDGE_FIXTURES` (two files) is a superset of `GATE_FIXTURES`, and the no-bearer file declares the registry plus `surgical-slice`. That is the exact situation #255 guards: several overlapping ingests of one uri, of which the earliest claim that finishes last is superseded.

**Identical content, not different content.** Every caller reads a document's bytes with `readFixtureContent` (`:138-143`) from the same checkout (`examples/knowledgebase/im/baseline/nlp-kb`), and the uri-to-source mapping is a pure function of the catalogue (`https://x/${domain}/${file}` to `${domain}/${file}`, the registry to `location-registry.md`). No file in this job passes the `readContent` override (the only user is `kb-reingest-fixture-ensure.test.ts`, which is in the `kb-deduplication-reingest` job). So for one uri every writer sends the same bytes. A unit test pins the uri-to-source mapping across the declared sets, so adding a file that maps one uri to two sources fails there.

**Second source of overlap, read not observed.** `domain-ambiguity-override-gate` and `dispatch-intent-no-bearer-in-response` are `describe.concurrent`, so the `beforeEach` of concurrently running tests (`ensureFixtures`, `:284-286`) can overlap as well, and any `PUT` it sends reaches the same `writeDocs`. The failures in the logs are all in `beforeAll`.

**What the 409 carries.** The REST layer answers the two codes with HTTP 409 and the error envelope `{ success: false, error: { code, message, details } }` (`rest-api.ts:1531-1538`, `knowledge-ingest-conflict.ts:60-75`). `HttpRestApiClient` passes the parsed body through, which is why the logs show it verbatim. For `INGEST_SUPERSEDED` the document was stored in full, as a retired version, because a higher complete version of the uri is current (#255 design D2, D3). For `INGEST_VERSION_CONFLICT` nothing was stored. Both say: submit again.

## Goals / Non-Goals

**Goals:**
- The four files stop failing in setup when their fixture writes overlap, through the shared helper, so every call site is covered and none has a private copy.
- A genuine ingest failure still fails the test.

**Non-Goals:**
- Changing the 409 behaviour, the ingest core, the REST layer, the plugin or the #255 change.
- Changing what any test asserts, skipping anything, or changing the declared fixture sets.
- Making the fixture ingests non-overlapping.

## Decisions

### D1: Resubmit the same document when the write loses the race, bounded

When `writeDocs` gets `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT` it sends the same `PUT` again, at most 5 attempts in all (the same number as the product's own `MAX_VERSION_CLAIM_ATTEMPTS`, #255 design D1; with four forks plus concurrent per-test restores, a document can lose more than once but not indefinitely, because each round of conflicts has at least one winner). A refused attempt is never counted as written. After the fifth conflict the helper throws, naming the uri, the code and the attempt count, with the last response in the message.

Why resubmit and not the alternatives:

| | Resubmit (chosen) | Accept the 409 as success | Serialize or ingest once per job |
|---|---|---|---|
| What it relies on | Nothing about what the winner stored. After an accepted attempt this file's own bytes are the highest complete version. | That the winner stored the same bytes, which the client cannot check: the API has no read-back of a document's content (no content hash is stored; search returns chunks, and `GET /api/v1/knowledge/documents` counts every chunk of a uri, retired ones included, and reports no state). A "present and complete" re-check proves only what the helper's own header says it cannot (`kb-fixture-ensure.ts:20-29`). | A lock across forks, i.e. a lock file or a vitest global setup |
| If content ever differs between callers | Last writer wins, which is what these files had before #255. Nothing is hidden. | Hides a real test dependence: a file would proceed on another file's content. | Moot |
| Cost | One extra ingest (a few embedding calls) in the file that lost | None | New cross-process machinery; changes the self-contained-file design of `speed-up-ai-integration-jobs` D1/D4 (each file ingests its own fixture so it never starts on stale content); does not cover the `beforeEach` restores |
| Failure mode | Bounded retries, then a loud failure | A silent wrong state | A stale or orphaned lock |

Resubmitting is also what the API's own message says to do ("Submit the document again if it should replace that version") and #255 design D3 states retrying is safe and idempotent. It is not a swallow: a refused attempt is only ever followed by another real attempt, and the helper returns only when one is accepted.

### D2: Only the two conflict codes are retried; the code is read from the response, not guessed

The retry predicate is `response.error.code` being exactly one of the two codes, taken from `src/core/knowledge-ingest-conflict.ts` (a dependency-free module meant to be shared; importing two constants changes nothing there). A different code, a missing code, a failure body without one, or a client that rejects (network error, timeout) throws or propagates on the first attempt, as before. `INGEST_VERSION_CONFLICT` is included although only `INGEST_SUPERSEDED` was observed: it is the same outcome (the write lost a race with a concurrent ingest of the uri), has the same remedy, and with four forks plus concurrent per-test restores five simultaneous writers of one uri is possible.

### D3: The log line says what happened

Each resubmission logs, through the helper's existing `log` option (default `console.warn`), the uri, the code, the version fields the API returned when present, and the attempt number. A race that is being absorbed stays visible in the job log, so a future increase in conflicts is noticed instead of hidden.

### D4: No change to `ensureFixtures`' presence rule or to any call site

`ensureFixtures` and `ingestFixtures` both go through `writeDocs`, so the four files, and any later file that uses `installKbFixtureHooks`, are covered by the one change. No file gets edited.

## Risks / Trade-offs

- [Risk] A conflict that never clears (a writer loop) would turn into five slow ingests before failing. → Mitigation: the bound is 5 and the failure names the code and attempts; each attempt that conflicts means some other writer completed, so the loop cannot spin without progress elsewhere.
- [Risk] The resubmitted document briefly adds a second active version next to the winner's until its own cutover completes. → Mitigation: not new. It is the "brief window may have two active versions" that the lifecycle spec already allows, the content is identical, and the winner's complete version is active throughout.
- [Risk] Hiding a rise in conflicts. → Mitigation: D3, every resubmission is logged.
- [Risk] The helper now imports from `src/`. → Mitigation: only two string constants from a dependency-free module, in a repo where integration tests already import `src/`; the unit test also pins the literal wire values so a product-side rename fails a test rather than silently disabling the retry.

## Other callers (evidence, not changed here)

`intent-resolution-shared.ts` `ingestKbData`, `manage-knowledge.test.ts`, `audit-trail-e2e.test.ts`, `spec-authoring-end-to-end.test.ts` and `intent-resolution-location-type.test.ts` carry their own ingest code for the same or overlapping uris. None shares a job with another writer of the same uri (checked in `ci.yml` and the test files): the `intent-resolution-*` shards run their files one at a time (`%1%`, `run-integration-tests.sh`), `spec` and `audit-trail-e2e` are one file each, and `base-group-1` (`manage-knowledge`, `auth-rejection`) has one file that writes the fixture uris (`manage-knowledge.test.ts`); `manage-knowledge-failed-ingest-job.test.ts` ingests its own `testUri` and `auth-rejection.test.ts` does not ingest. Concurrency inside one of those files is out of this change's evidence. They are not made to use the helper here because that would change files and behaviour the failure does not involve. If a later job puts two of them on one cluster concurrently they will see the same 409.

## Migration Plan

No migration. Rollback is a revert of one helper and its unit test.

## Open Questions

- Evidence for the product decision left open in #255 (should a superseded writer get success with a warning instead of 409?): the first real callers to hit `INGEST_SUPERSEDED` are the repository's own fixture setup, four writers of one uri at the same instant with identical bytes. They are served equally well by a 409 plus resubmission (this change) or by success with a warning; neither is demanded by this evidence. This change makes no choice.
