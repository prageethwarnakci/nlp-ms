`rerankCandidates()`'s AI-response-validation failure path now logs a specific
`failureReason` plus a bounded response preview, instead of no detail at all —
every other fail-open path (provider error, timeout, unparseable JSON) already
logged a real error message; this was the one that didn't. Every response-derived
value embedded in `failureReason` (a malformed entry, an unrecognized id, an
invalid score) is now also truncated to 200 characters, since that content is
untrusted AI-response data and was previously interpolated unbounded, defeating
the response preview's own 500-char cap (codex review CR-001, PR #139). The
bounding helper itself had a bug caught in the same review round (CR-003): a
response entry with a missing `score` key serializes to `undefined` via
`JSON.stringify`, which the helper didn't handle, turning a syntactically-valid
AI response into an unhandled exception instead of the designed fail-open
`null` — fixed with a `String(value)` fallback.

CI's auto-rerun gate for known-transient AI-provider failures also had a gap:
it only recognized `toolLoop()`'s `"Error during investigation: ..."` signature,
missing `sendMessage()`'s `"<provider> API error: ..."` signature (used by
`rerankCandidates()` and any other direct free-text caller) and HostProvider's
actual thrown `"Host sampling error: ..."` signature (its `"Host API error: ..."`
string exists but is only ever written into a debug/eval metrics field, never
thrown — codex review CR-002, PR #139). The grep is now
`Error during investigation|API error:|sampling error`. A deeper gap was found
and fixed alongside it: this text only ever appears in the nlp-ms pod's own
stdout, never in `integration-full.log` (which only captures vitest's
client-side output) for a plain test-assertion failure — only a Helm
deployment/readiness failure captured pod logs before. `run-integration-tests.sh`
now captures the nlp-ms pod's logs into `integration-full.log` on any test
failure, confirmed live against a real captured Copilot 403 flake.
