# Baseline evidence: the edge job and the six shards before the change (GitHub issue #775)

Measured 2026-12-17, before any change to the tests, on the code of `main` at `23b2ae77`. Everything below is read from job logs, the jobs API of the mirror (`prageethwarnakci/nlp-ms`) and the source; nothing is estimated unless it says so. The scripts (Python, run with `python3 -I`, the logs treated as untrusted data in their own directory) and the 126 downloaded logs are kept outside the repository, in `/home/prageeth/workspaces/nlp-ms/tmp/ci-rebalance-775/` (`spans775.py`, `cutpoint.py`, `rank_partitions.py`, `predict_final.py`, `state_table.py`, `inventory-check.sh`, `results.md` with the first, longer write-up).

## E0. The runs and the method

17 runs of the workflow with the six-shard layout, all 2026-12-17: the three attempts of mirror run 50039406485 (11.7, 11.5 and 11.8 minutes; the baseline of the experiment) and 14 earlier runs, read-only from the mirror: 50006430083, 50012577817, 50017148081, 50020232413, 50021145702, 50021352135, 50022865260, 50023571617, 50025410117, 50025879804, 50027939291, 50030009272, 50034338679, 50036572533. A file's span in a one-worker shard job is its last result line minus the previous file's last result line (the first file from the runner's `Files:` line); in the edge job, whose files run as concurrent forks, it is the file's last result line minus the vitest `RUN` line; a job's test phase is the `RUN` line to the `Duration` line; a job's fixed cost is its total minus its test phase (median 202 s over the last three runs, which skip the disk cleanup of issue #766; about 243 s over all 17).

## E1. The state each of the 35 tests of `intent-edge-cases-1` depends on

Read from the source at `23b2ae77` by `state_table.py` (comments are not counted), and by reading all 761 lines, the header and the hooks. The file has no `let` or `var` at module or describe level (0 found), one `IntegrationTest` instance per fork (stateless HTTP and Kubernetes clients), and the hooks `installKbFixtureHooks(integrationTest, EDGE_FIXTURES)`: `beforeAll` ingests the 11 fixture documents unconditionally, `beforeEach` reads the document listing once and writes only a document that is missing. No test writes or deletes a document, a spec or any other resource. Every test posts its own intent and asserts on its own response; the audit reads in tests 17, 29 and 32 to 34 are `GET /api/v1/nlp/audit/resolutions/<requestId of that test's own response>`.

| # | Test (title as in the file) | POSTs to /resolutions | GETs (audit) | Writes (PUT/DELETE/KB) | Fixed ids | File helpers used |
|--:|---|--:|--:|---|---|---|
| 1 | returns refinement when intent field is missing | 1 | 0 | none | none | none |
| 2 | returns refinement for gibberish/nonsense intent | 1 | 0 | none | none | none |
| 3 | returns refinement when all three domains mentioned at once | 1 | 0 | none | none | none |
| 4 | returns refinement when only targets specified, no service or location | 1 | 0 | none | none | none |
| 5 | handles self-contradicting priority gracefully | 1 | 0 | none | none | none |
| 6 | handles typo-heavy intent | 1 | 0 | none | none | none |
| 7 | resolves a typo-heavy service type and location, gated as LOCATION_NOT_GROUNDED and not dispatch-ready | 1 | 0 | none | none | none |
| 8 | does not resolve an intent that names no recognisable service type | 1 | 0 | none | none | none |
| 9 | requests refinement for a misspelled two-domain intent instead of picking one | 1 | 0 | none | none | none |
| 10 | handles extremely brief shorthand | 1 | 0 | none | none | none |
| 11 | resolves surgical across multiple phrasings | 1 | 0 | none | none | none |
| 12 | resolves all LB shorthand variations | 1 | 0 | none | none | none |
| 13 | resolves RAN energy across multiple phrasings | 1 | 0 | none | none | none |
| 14 | handles extreme verbose intent with all domains | 1 | 0 | none | none | none |
| 15 | detects draft keyword in NLP | 1 | 0 | none | none | none |
| 16 | handles ALL CAPS intent | 1 | 0 | none | none | none |
| 17 | returns ambiguous:false and no candidates when single domain matches | 1 | 0 | none | none | expectAuditResolutionPath |
| 18 | surfaces meaningful guidance text when ambiguous | 1 | 0 | none | none | none |
| 19 | candidates contain domainKey, serviceType, and confidence | 1 | 0 | none | none | none |
| 20 | ambiguous create/delete verb intent returns a well-formed, non-dispatchable response | 1 | 0 | none | none | none |
| 21 | a two-service intent is flagged ambiguous with well-formed candidates and is not dispatch-ready | 1 | 0 | none | none | none |
| 22 | extracts location with "on" preposition | 1 | 0 | none | none | none |
| 23 | extracts location with "near" preposition | 1 | 0 | none | none | none |
| 24 | extracts location with "at" preposition | 1 | 0 | none | none | none |
| 25 | returns refinement for empty or whitespace-only intent | 1 | 0 | none | none | none |
| 26 | returns refinement for intent with only punctuation | 1 | 0 | none | none | none |
| 27 | handles non-ASCII / emoji gracefully | 1 | 0 | none | none | none |
| 28 | handles very long intent gracefully | 1 | 0 | none | none | none |
| 29 | refuses an intent over 2,000 characters with INTENT_TOO_LONG and writes no audit row | 1 | 1 | none | session-318-intent-too-long | AUDIT_RESOLUTIONS_URL |
| 30 | reads an intent of 300,000 € characters whole: INTENT_TOO_LONG counts 300,000 characters and echoes the sessionId | 1 | 0 | none | session-344-€-utf8 | none |
| 31 | resolves with a 256-character sessionId as before and echoes it | 1 | 0 | none | none | sessionIdOfLength |
| 32 | refuses a 257-character sessionId with SESSION_ID_TOO_LONG, does not echo it and writes no audit row | 1 | 1 | none | none | AUDIT_RESOLUTIONS_URL, sessionIdOfLength |
| 33 | refuses a sessionId that is an array with SESSION_ID_INVALID, does not echo it and writes no audit row | 1 | 1 | none | session-345-array-marker, session-345-object-marker | AUDIT_RESOLUTIONS_URL |
| 34 | refuses a sessionId that is an object with SESSION_ID_INVALID, does not echo it and writes no audit row | 1 | 1 | none | session-345-array-marker, session-345-object-marker | AUDIT_RESOLUTIONS_URL |
| 35 | resolves with a null sessionId as before | 1 | 0 | none | none | none |

Fixed identifiers, and where they are used: `session-318-intent-too-long` (test 29), `session-344-€-utf8` (30), `session-345-resolve-256-…` and `session-345-resolve-257-…` built by `sessionIdOfLength` (31, 32), `session-345-array-marker` and `session-345-object-marker` (33, 34, one `test.each`): all six tests stay in `intent-edge-cases-1.test.ts` after the cut, each id is used once, and none appears in another file of the edge job (`grep` over `tests/integration/tools/*.test.ts` finds them only in `intent-edge-cases-1.test.ts` and in `dispatch-rest-envelope.test.ts`, which runs in the job `base-group-2` on another cluster). `dispatch-verdict-tokens` uses its own `verdict-tokens-*` ids. The only reference of one test to another is a comment in test 31 ("the same intent resolves in 'returns ambiguous:false and no candidates …' above", test 17); both tests stay in the same file. The helpers `AUDIT_RESOLUTIONS_URL`, `sessionIdOfLength` and `expectAuditResolutionPath` are used by tests 17 and 29 to 34 only, so they stay with tests 14 to 35 and the moved tests 1 to 13 need `NLP_URL` alone. Test 9 reads, as every test does, the documents that the file's own hooks ingested (its comment names the five domains it relies on); the new file declares the same `EDGE_FIXTURES`.

Conclusion: tests 1 to 13 and 14 to 35 depend on nothing that another test of the file writes. The cut can be anywhere; E4 chooses it by time.

## E2. Per-file spans, 17 runs

| Job | File | Tests | Median span s (17 runs) | Min to max | Median of the 3 runs of 50039406485 | Median of the printed test durations, s |
|---|---|---|---|---|---|---|
| intent-edge-cases | `intent-edge-cases-1` | 35 | 398 | 360 to 459 | 388 | 319 |
| intent-edge-cases | `intent-edge-cases-2` | 20 | 220 | 187 to 251 | 218 | 142 |
| intent-edge-cases | `domain-ambiguity-override-gate` | 1 | 60 | 44 to 73 | 55 | 11 |
| intent-edge-cases | `dispatch-verdict-tokens` | 4 | 42 | 33 to 48 | 34 | 9 |
| intent-edge-cases | `dispatch-intent-no-bearer-in-response` | 5 | 38 | 33 to 50 | 37 | 27 |
| intent-resolution-a | `intent-resolution-8` | 7 | 146 | 124 to 165 | 146 | 54 |
| intent-resolution-a | `intent-resolution-9` | 6 | 107 | 86 to 121 | 112 | 15 |
| intent-resolution-a | `intent-resolution-gating-warning-messages` | 5 | 104 | 80 to 116 | 109 | 50 |
| intent-resolution-b | `intent-resolution-3` | 6 | 153 | 126 to 170 | 145 | 60 |
| intent-resolution-b | `intent-resolution-location-gate-messages` | 4 | 102 | 87 to 108 | 96 | 43 |
| intent-resolution-b | `intent-resolution-10` | 6 | 90 | 69 to 104 | 85 | 0 |
| intent-resolution-c | `intent-resolution-6` | 13 | 176 | 161 to 195 | 178 | 83 |
| intent-resolution-c | `intent-resolution-5` | 6 | 147 | 128 to 156 | 151 | 56 |
| intent-resolution-d | `intent-resolution-1` | 9 | 176 | 151 to 212 | 161 | 84 |
| intent-resolution-d | `intent-resolution-7` | 6 | 127 | 108 to 142 | 125 | 35 |
| intent-resolution-e | `intent-resolution-2` | 10 | 286 | 250 to 338 | 284 | 201 |
| intent-resolution-e | `intent-resolution-location-type` | 7 | 13 | 10 to 17 | 11 | 67 |
| intent-resolution-f | `intent-resolution-4` | 8 | 169 | 156 to 211 | 168 | 82 |
| intent-resolution-f | `intent-resolution-reasoning-summary` | 5 | 105 | 86 to 114 | 111 | 52 |
| multi-replica-mcp-and-nonce | `multi-replica-mcp-and-nonce` | 7 | 207 | 197 to 247 | 204 | 168 |
| multi-replica-mcp-and-nonce | `mcp-session-hardening` | 5 | 50 | 45 to 90 | 81 | 11 |
| multi-replica-mcp-and-nonce | `rollout-cpu-preflight` | 13 | 37 | 1 to 42 | 1 | 0 |
| kb-deduplication-reingest | `kb-deduplication` | 19 | 266 | 251 to 283 | 263 | 263 |
| kb-deduplication-reingest | `kb-reingest-fixture-ensure` | 5 | 35 | 31 to 44 | 41 | 149 |
| kb-deduplication-reingest | `kb-concurrent-ingest` | 1 | 32 | 27 to 41 | 35 | 31 |
| kb-deduplication-reingest | `kb-reingest` | 15 | 14 | 11 to 19 | 16 | 14 |

The job `intent-edge-cases`: its test phase is 398 s median (360 to 459) and is the one file `intent-edge-cases-1`: 83 s to the first result (the start-of-file ingest of 11 documents; 69 to 90), then 34 tests; the sum of its printed test durations is 319 s. The five files' printed durations add to 508 s but the phase takes 398 s because they overlap. The job was the slowest of the 20 in 15 of the 17 runs (a shard in the other two: runs 50027939291 `b` and 50034338679 `a`). Contention from the sibling forks, measured on those 17 runs and not found: the test `resolves all LB shorthand variations` straddles the end of its siblings (7 of 17 runs end while a sibling still runs, 10 after) and takes a median 22.1 s while they run against 21.9 s after; pooled over the 529 of 544 AI-calling test runs that lie wholly in one phase, a test's duration relative to its own median is 1.023 while a sibling ran and 1.026 after; the file's span follows the provider's speed on the six other clusters of the same run (correlation 0.64) as much as it follows its sibling `-2` (0.77).

## E3. The cut point

For each place to cut after test k (part A = tests 1 to k, part B = tests k+1 to 35, each with its own start-of-file ingest), from the result lines of the 17 logs: the median span of each part, and the median, 75th percentile and maximum of the job's test phase (the longest of A, B and the end of the other four files). Output of `cutpoint.py`:

```
cut after test k (tests 1..k in part A, k+1..35 in part B): median over 17 runs of part A span, part B span, max(A, B, other four files), and p75 of that max
  k= 9  A  152  B  332  job tests max: median  332  p75  345  max  374
  k=10  A  165  B  316  job tests max: median  316  p75  335  max  359
  k=11  A  197  B  284  job tests max: median  284  p75  302  max  318
  k=12  A  220  B  262  job tests max: median  262  p75  275  max  297
  k=13  A  247  B  235  job tests max: median  248  p75  255  max  293
  k=14  A  257  B  224  job tests max: median  257  p75  263  max  315
  k=15  A  266  B  216  job tests max: median  266  p75  275  max  326
  k=16  A  275  B  207  job tests max: median  275  p75  283  max  335
  k=17  A  285  B  197  job tests max: median  285  p75  295  max  347
today: edge-1 span median 398, p75 417
```

Cut after test 13, the line "resolves RAN energy across multiple phrasings": A 247 s, B 235 s, phase 248 s (p75 255, maximum 293) against 398 s today (p75 417): each part saves 151 s and 163 s of the median phase, over the owner's floor of about 100 s each.

## E4. The six shards: search and prediction

The 14 `intent-resolution` files by their median spans (E2) were assigned to six groups exhaustively (branch and bound over the 14 files, every group sum at most 334 s, `intent-resolution-location-type` in a group with a file larger on disk). Output of `rank_partitions.py` (the simulation applies each candidate to each of the 17 runs, with the run's own median fixed cost; the partitions listed first are those with the smallest mean of the run's slowest shard):

```
partitions with every shard <= 334 s by medians (location-type rule kept): 84
today: ['611', '605', '624', '701'] (mean, median, p75, max of the slowest shard job per run, s)
  mean 579 median 579 p75 589 max 651 | sums [324, 323, 322, 321, 313, 299] | [['1', '5'], ['6', '8'], ['3', '4'], ['10', '7', 'gating-warning-messages'], ['9', 'location-gate-messages', 'reasoning-summary'], ['2', 'location-type']]
  mean 579 median 583 p75 586 max 651 | sums [324, 323, 322, 322, 313, 299] | [['1', '5'], ['6', '8'], ['3', '4'], ['10', '7', 'reasoning-summary'], ['9', 'gating-warning-messages', 'location-gate-messages'], ['2', 'location-type']]
  mean 579 median 584 p75 590 max 646 | sums [329, 324, 321, 316, 313, 299] | [['3', '6'], ['1', '5'], ['10', '7', 'gating-warning-messages'], ['4', '8'], ['9', 'location-gate-messages', 'reasoning-summary'], ['2', 'location-type']]
  mean 579 median 584 p75 590 max 646 | sums [329, 324, 322, 316, 313, 299] | [['3', '6'], ['1', '5'], ['10', '7', 'reasoning-summary'], ['4', '8'], ['9', 'gating-warning-messages', 'location-gate-messages'], ['2', 'location-type']]
  mean 580 median 584 p75 597 max 652 | sums [329, 324, 324, 316, 310, 299] | [['3', '6'], ['10', '7', '9'], ['1', '5'], ['4', '8'], ['gating-warning-messages', 'location-gate-messages', 'reasoning-summary'], ['2', 'location-type']]
  mean 581 median 580 p75 594 max 652 | sums [324, 324, 323, 322, 310, 299] | [['10', '7', '9'], ['1', '5'], ['6', '8'], ['3', '4'], ['gating-warning-messages', 'location-gate-messages', 'reasoning-summary'], ['2', 'location-type']]
  mean 581 median 583 p75 588 max 661 | sums [329, 323, 321, 317, 313, 299] | [['1', '3'], ['6', '8'], ['10', '7', 'gating-warning-messages'], ['4', '5'], ['9', 'location-gate-messages', 'reasoning-summary'], ['2', 'location-type']]
  mean 581 median 583 p75 587 max 661 | sums [329, 323, 322, 317, 313, 299] | [['1', '3'], ['6', '8'], ['10', '7', 'reasoning-summary'], ['4', '5'], ['9', 'gating-warning-messages', 'location-gate-messages'], ['2', 'location-type']]
```

The chosen partition (a {gating-warning-messages, 7, 10}, b {reasoning-summary, location-gate-messages, 9}, c {6, 8}, d {1, 5}, e {2, location-type}, f {4, 3}) is the first row of that list, with the shards named so that it keeps seven files in the shard they have today (the letters are interchangeable). Prediction for the whole layout, output of `predict_final.py` (before = each job's measured total in each of the 17 runs; after = its measured fixed cost plus the spans of its new files, and for the edge job its measured total minus its test phase plus the longest of part 1, part 3 and the other files):

```
medians over 17 runs, seconds (job total = fixed cost + tests):
job      before    after   files after
shard a      589      566   gating-warning-messages 7 10
shard b      580      554   reasoning-summary location-gate-messages 9
shard c      571      582   6 8
shard d      548      558   1 5
shard e      538      538   2 location-type
shard f      522      566   4 3
edge        655      503   tests 398 -> 248 (part 1 235, part 3 247, edge-2 220, other files 220)
slowest integration job per run (17 runs), s:   before  median 667 mean 671 p75 695 max 817 | after  median 605 mean 608 p75 635 max 655
saving of the slowest job per run: median 53 s (0.88 min), mean 63 s, min -2 s, max 168 s
slowest job after, count over 17 runs: {'b': 1, 'c': 7, 'f': 3, 'd': 3, 'a': 1, 'edge': 1, 'e': 1}
slowest job before, count over 17 runs: {'edge': 15, 'b': 1, 'a': 1}
median fixed cost of a shard job 243 s; per-shard test sums by file medians after: {'a': 321, 'b': 313, 'c': 323, 'd': 324, 'e': 299, 'f': 322}
predicted from medians: slowest shard job 567 s = fixed 243 + largest sum 324; edge 503
```

By the file medians and the fixed cost of 202 s of the last three runs, the jobs become a 523 s, b 515, c 525, d 526, e 501, f 524 and the edge job 202 + 248 = 450 s; the slowest is shard d at 526 s, against 599 s measured for the edge job in attempt 1 of the baseline run.

## E5. Ingest writers and collisions

Files that write the location registry uri in the edge job: before the change five (`intent-edge-cases-1`, `-2`, `domain-ambiguity-override-gate`, `dispatch-intent-no-bearer-in-response`, `dispatch-verdict-tokens`), after six (`-3` added). The fixture sets declare one source per uri (pinned by `tests/unit/ci/kb-fixture-ensure.test.ts`, "one uri maps to exactly one source across the sets that run together in the intent-edge-cases job"), so every writer of a uri sends the same bytes; a lost write is stored as a retired version of the same content (`src/core/knowledge-ingest-conflict.ts`). Counted in the 17 edge-job logs (five writers): the helper logged 17 resubmissions, all `attempt 2 of 5` (14 in the 14 fetched logs, none, 1 and 2 in the three retained ones), never an attempt 3; the lines `DUPLICATE_`, `Forbidden`, `429`, `API error` and `sampling error`: 0 in each of the 17 logs. The helper's bound of 5 attempts equalled the number of writers and would be one below with six (each round of conflicts has at least one winner, so a writer that writes a uri once can need as many attempts as there are writers): design D4 raises it to 7 and states the residual risk of per-test restores, which the bound does not cover.

## E6. The inventory proof

`inventory-check.sh <base> <kubeconfig>` lists, with `vitest list` (collection only, no test body runs, no cluster contact: a placeholder kubeconfig outside the repository), the full test names (describe path and title) of the five edge-job files at the base commit (from `git archive`) and of the six files in the working tree, and compares the sorted lists; it also compares the source: the test text of the old `intent-edge-cases-1.test.ts` against part 3 followed by part 1, line for line. Output on the committed branch:

```
tests at 23b2ae77: 65   tests now: 65   distinct names now: 65
SAME: every full test name of the edge job is listed once before and after
SAME SOURCE | old test lines: 688 | part 3: 227 | part 1: 460 | blank between: 1
```

The 65 names are 35 + 20 + 1 + 5 + 4 at `main`; after the change 13 (`-3`) + 22 (`-1`) + 20 + 1 + 5 + 4. The experiment compares the run's total count with that of the last run on `main` (532).

## E7. What this evidence does not show

The predicted times (E3, E4) are from logs of runs of other code on other days; only the experiment (`experiment-evidence.md`, written when it has run) shows what the change does. Whether two forks of the split file contend for the provider more than one did is shown only by those three runs. The coverage audit and the unit tests ran on the host as described in the tasks; no integration test ran locally (the task forbids it).
