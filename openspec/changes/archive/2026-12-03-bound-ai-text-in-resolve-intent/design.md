## Context

See `proposal.md` for the motivation. All line numbers are at `HEAD 891bba61` (= `origin/main`) and were
re-checked for this change; the issue's numbers for channels 4 and 5 are stale.

**Where AI-written text enters.** The AI's JSON is parsed with no shape validation
(`parseAIResponse`). `validateAIResolvedResult` (`src/tools/intent-resolution.ts:537`) is the one place
it is cleaned before the merge: `stripAiServiceFields` runs first and drops `warnings[]` entries whose
`reason` is service-owned (`:559`; exact `Set.has` on the raw string, `intent-reasoning-summary.ts:210-214`),
then `sanitizeResolutionErrors` (`:516-535`, called at `:595-596`) drops entries that are not
well-formed (`isWellFormedResolutionError`, `:498-506`: four fields of the right types) and logs them.
The call site returns a new `aiResult` only when something changed (`:597-599`), and
`sanitizeResolutionErrors` says why: callers rely on getting the same reference back when nothing is
malformed (`:528-530`). `validateAIResolvedResult` is called for every AI result (`:2435`), so a bound
placed in this step reaches every merge path.

**What reaches the caller unbounded today.**
- Channel 1. A kept AI `warnings[]` entry keeps its `message`, `reason` and `code` at any length
  (`:554` says other reasons are "not touched"). `errors[]` is never stripped
  (`intent-reasoning-summary.ts:199-207` touches only `warnings`) and reaches the caller on the
  both-failed path (`return aiResult`, `:1918`), the backfill branch (`:1895-1908`), both ambiguity
  branches (`:1717`, `:1787`), the AI-only path (`:1921-1943`) and the both-succeeded merge (from
  `:1957`). The audit row stores `warnings` and `errors` whole (`buildResolutionAuditData`,
  `:3949-3950`, written by `insertResolution`, `src/db/audit-repository.ts:46`) and
  `GET /api/v1/nlp/audit/resolutions[/:requestId]` serves them back (`rest-api.ts:390-391`,
  `audit-query-service.ts:54`, `:103`), so a bound on the message also bounds what is stored.
- Channel 4. The `AI_PATH_FAILED` message is closed-set when the AI returned an unresolved result
  (`:1952`, `aiFailureReasonForMessage`, `:1057-1060`), but interpolates the provider's text when the
  tool loop rejects (`:2398`) or returns `status: 'failed'` (`:2424`; the text is built at
  `src/core/providers/vercel-provider.ts:1156` as `Error during investigation: <message>`).
  `ConsoleLogger.error` prints `{ name, message, stack }` (`src/core/error-handling.ts:218-223`,
  `:234-252`), so the provider text is logged twice: `logger.error` at `:2388` gets the rejection as
  thrown and at `:2418` gets `new Error(finalMessage)`, whose stack's first line repeats the message.
  The log field `aiReasons` (`:1878`, `:1898`) is `errors.map(e => e.reason)`: at `:1878` every value is
  one of three literals (the branch needs `every(...)`, `:1871-1874`) but the array is unbounded; at
  `:1898` it is any AI text. The retry wrapper that runs the tool loop logs the same provider text raw,
  before any of this: `toolLoopWithRetry` (`src/core/tool-loop-retry.ts`) warns `finalMessage` of a
  retryable failed result (`:75-76`) and `error.message`, or `String(error)`, of a rejection
  (`:82-84`), once per retry (at most `maxAttempts - 1 = 2` lines each). `resolveIntent`
  (`intent-resolution.ts:2507`) and `knowledge-ask.ts:236` both use it. The first draft of this design
  missed it; the implementation found it when the scenario "no logged value contains the provider's text"
  could not hold (D4d).
- Channel 5. The DOMAIN_AMBIGUITY_DIVERGENCE message (`:1776`) interpolates `contestedServices`
  (`:1772`: every AI candidate `serviceType`, joined, no limit) and
  `confidentResult.constraints?.serviceType`. Neither is validated: the candidate filter checks only
  non-empty strings (`:1766`), `validateAIResolvedResult` requires only that `constraints.serviceType`
  is truthy (`:652-655`), `reconcileConstraintsFromRegex` leaves `serviceType` out of scope
  (`:1098-1104`), and the service-type registry is not available inside the pure merge
  (`intent-resolution.ts` imports only `MultiDomainResolver` and the collision helpers from it, `:26`; the
  registry itself accepts any non-quote string, `service-type-registry.ts:86-92`).
- Nothing caps the incoming intent, so nothing bounds what the AI may echo: `intent: z.string().min(1)`
  (`intent-resolution.ts:68-70`), `intent: z.string()` (`src/interfaces/routes/index.ts:167`).

**Existing helper and bounds.** `safeErrorText(error, maxLength = 200)` (`src/core/safe-error-text.ts:94`)
makes one line (whitespace collapsed, trimmed), redacts credential-shaped content, and truncates so the
total, marker included, is at most `maxLength` (marker `...(truncated)`, `:14`). It never throws and has
unit tests (`tests/unit/core/safe-error-text.test.ts`). Its only user is `base-vector-service.ts:77`.
The other bounds in the tree are also 200 (`knowledge-rerank.ts:183`, `SAFE_DISPLAY_TEXT`,
`intent-reasoning-summary.ts:106`).

**Constraints that shape the approach.**
- A service-owned reason is recognised by exact string equality in eight places (D3), so any step
  that rewrites an AI `reason` can forge one.
- CI re-runs a failed integration file once when the log matches
  `Error during investigation|API error:|sampling error` (`.github/workflows/ci.yml:547`); that text
  reaches the log through the `AI_PATH_FAILED` message (`tests/integration/tools/helpers/ai-path-guard.ts:5-9`
  and `:19-28`).
- Issue #237 edits the override-advertising text (`dispatchWithheldSentence`, `:1030-1031`, and the
  messages that call it) in parallel; the DOMAIN_AMBIGUITY_DIVERGENCE message calls it (`:1776`).
- The integration harness has no AI stub (`tests/integration/helpers/` has no `ai-stub.ts`; that is
  issue #241), so hostile AI text cannot be produced end to end.

## Goals / Non-Goals

**Goals:**
- Keep the signal in each of the four channels and make its length bounded; where the text is not
  the signal, replace it with text the service wrote.
- One helper and named constants, so a future channel reuses the rule instead of copying it.
- No change to dispatch behaviour, schemas, REST paths or the shape of an entry.

**Non-Goals:**
- Channel 2 (AI-written top-level `guidance`) and channel 6 (AI `operationCandidates`), see Open
  Questions.
- Validating AI text against a catalogue, or judging whether AI text is *true*. A bound limits
  length and cleans whitespace and credential shapes; a short hostile sentence still passes
  (the issue accepts this: "text a UI or an agent may show", impact medium).
- The other sites that carry AI text (the table under Open Questions).
- A logger-wide bound. It would change every log line in the service; see D7.

## Decisions

### D1. One helper, two modes, two named constants, in `src/core/safe-error-text.ts`
Add `MAX_AI_TEXT_LENGTH = 500`, `MAX_AI_IDENTIFIER_LENGTH = 64` and
`boundAiText(value: unknown, max: number, options?: { normalize?: boolean }): string`.
Default `normalize: true` delegates to `safeErrorText(value, max)`. `normalize: false` returns the
value unchanged when it is a string of at most `max` characters, cuts it to `max` characters when
longer (no marker, no trim, no collapse, no redaction), and returns the placeholder `safeErrorText`
already uses for a value that is not text and cannot be converted.

*Why here.* The algorithm, its redaction patterns and its tests already live there, and the file
documents why the patterns are linear. A new module would restate them.

*Why two modes.* Messages are prose a human reads, so one line and redaction suit them. `reason`,
`code` and service-type names are identifiers compared by exact equality (D3), so they must not be
rewritten, only capped.

*Why 500 for text.* Nothing caps the intent, so the AI's message can only be bounded by the service.
The prompt makes the AI write one `'<input term>' to '<resolved term>'` pair per reasoned term in one
message (`prompts/intent-resolution.md:245`); a realistic eight-pair message is about 267 characters
and a worst case of eight 61-character pairs is about 534. The default of 200 would cut a legitimate
message at about five pairs. 500 keeps eight typical pairs with nearly double headroom and cuts only
the implausible worst case. The research for this change found no asserted fixture over 135 characters in
`tests/unit/tools`, so nothing existing flips (the implementer re-runs the named files). Provider text is far shorter (the longest in the tree is 60 characters).

*Why 64 for identifiers.* The longest service-owned warning reason is `DOMAIN_AMBIGUITY_DIVERGENCE` (27), the longest reason
literal anywhere in `src/` is 36 (`CONDITIONAL_DRY_RUN_NEEDS_ETAG_FETCH`, `operation-dispatcher.ts`), and the
longest real service type is `ran-energy-optimisation` (23).

*Side effect, stated.* Text mode also redacts: `?x=1` in an AI message becomes `?***` and
`Bearer abc` becomes `Bearer ***`. For caller-facing AI text that is a benefit (an AI that echoes a
credential from a tool result no longer repeats it), and the cost is a mangled URL query in a rare
message. The redaction is best-effort, not a guarantee (the helper's own comment says so): the audit of
this change showed that `cookie: session=...`, `Set-Cookie`, a PEM private key, a bare `sk-...` key or
JWT, `pass=` / `pwd=`, URL-encoded `token%3D...` and homoglyph keys pass through it. It is a limit on
exposure, not a control an AI can be assumed unable to defeat; extending the patterns is a follow-up.

*Pre-cut, so that "never throws" is true.* Redaction runs before truncation (so a secret cut in half by
the bound leaves no readable prefix), which means the regexes see the whole input. They are linear (the
audit measured 10 MiB of hostile text in 0.1 to 0.6 s), but the engine's backtrack stack overflows on a
quoted credential value of about 8 MiB: `RangeError: Maximum call stack size exceeded` out of
`redact`. The new call sites are outside any `try` (the wrapper's `catch`, `boundedProviderText`), so the
helper would turn an oversized provider body into a failed request, which main did not do. So the helper
cuts its input to `MAX_TEXT_BEFORE_REDACTION = 1_048_576` characters (1 MiB, an order of magnitude below the
overflow and about a thousand times the 500-character output) before it collapses whitespace and
redacts. A credential that starts in the first 500 characters is still redacted, because an unterminated
quote or a bare value is redacted to the end of the text. The one shape the cut can defeat is
`scheme://user:pass@host`, which needs to see its `@`: if the `@` lies beyond the cut while the URL still
lands inside the 500 output characters, `user:pass` stays readable. That needs a message of over 1 MiB
crafted so a URL straddles the cut (for example a long redacted value, or whitespace that collapses, just
before it), which no real provider or model output does; the audit and the review both reproduced it with
such a string and rated it a nit. Before the cut it was redacted. It is the same gap that already existed for
a `scheme://user:pass` that is cut before its `@` by any truncation, and the caller sees at most 486
characters of text the AI or provider wrote itself. Accepted and documented; closing it (redact a trailing
unterminated authority when the cut dropped text) is a follow-up with the other redaction patterns. If the
cut dropped text the
result still ends with the `...(truncated)` marker. A `try/catch` around the redaction was not added: the
cut removes the known failure and nothing could test the handler.

*Alternatives.* (a) `.slice(0, n)` per site: three copies, none redacts, and a split credential
leaves a readable prefix (the reason `safeErrorText` redacts before it truncates). (b) Use
`safeErrorText` directly with its default 200: cuts legitimate multi-pair warnings and gives
`reason` the trimming that D3 forbids. (c) A new `bounded-text.ts`: duplicates tested code.

### D2. Channel 1: bound the kept entries' text in the sanitising step (`warnings[]` and `errors[]`)
In `sanitizeResolutionErrors`, after the shape filter, each kept entry's `message` goes through
`boundAiText(message, MAX_AI_TEXT_LENGTH)` and its `reason` and `code` through
`boundAiText(x, MAX_AI_IDENTIFIER_LENGTH, { normalize: false })`. An entry whose three strings come
back unchanged is not copied; an array in which no entry changed and nothing was dropped is returned
as the same reference (`:528-530`, `:531`), so `validateAIResolvedResult` still leaves `aiResult`
untouched (`:597`). The bound lives here, not in the merge, because the merge hands the AI's own object
back (`intent-resolution-merge.test.ts:206` asserts `toBe(ai)`) and copying there would break it.
The comment at `:554` ("not touched here") is updated: such entries are kept, and bounded.

*Why bound.* `AI_SEMANTICALLY_REASONED` is written by the prompt for the caller
(`prompts/intent-resolution.md:245`), so dropping it loses a real signal, and the text *is* the content,
so replacing it with service-written text would erase it. Both options in the issue's "bound, drop or
replace" fall away; bounding is the one that keeps the signal.

*Why `errors[]` too (an extension beyond the issue's wording).* `sanitizeResolutionErrors` is shared,
`errors[]` reaches the caller and the audit table on most paths (Context), and the AI can write
`RESOLUTION_FAILED` with any message that survives when the regex path has neither errors nor
`refinementNeeded` (`:1871-1880`). Bounding `warnings` and leaving `errors` would leave an identical hole
in the same loop for no saving. The risk is small because identifiers are only length-capped (D3).

*Alternatives.* (a) Bound `message` only: leaves `reason` and `code` (free text for any invented
reason) open. (b) Allowlist the reasons: the AI may invent reasons today and the existing spec keeps
them (`ai-error-entry-shape`); dropping them changes behaviour and the issue does not ask for it.
(c) Drop AI warnings that are not service-owned: loses `AI_SEMANTICALLY_REASONED`.

### D3. Never rewrite an AI `reason` or `code`: cap by length only
The hazard: `safeErrorText` trims. Applied to `reason` after `stripAiServiceFields`, it turns the
inert AI reason `" AI_ONLY_UNCORROBORATED"` (the strip is an exact `Set.has`, so it is kept as the AI's
own text) into exactly the service-owned name, and every exact check then reads it as the service's
own warning:

- `applyAiOnlyProvenanceWarning` (`:2215`): an AI warning would suppress the service's own
  `AI_ONLY_UNCORROBORATED`; `evaluateDispatchGate` (`:4011`) would withhold dispatch on it; and the
  guidance step takes it as the gate's reason (`:4259`, `applyInterpretedGuidance`,
  `intent-reasoning-summary.ts:437`).
- `applyReasoningFields` strips `POST_MERGE_WARNING_REASONS` (`intent-reasoning-summary.ts:463`, `:502`),
  `buildDeterministicPartialWarning` skips when a `DETERMINISTIC_PATH_FAILED` reason is present
  (`:338`) and `applySubmitOverrideWarning` skips when its reason is present (`:737`, `:771-772`).
- For `errors[]`: `aiFailureReasonForMessage` (`:1059`), `AI_INFRASTRUCTURE_REASONS` (`:1871-1874`) and
  the location-gate rescue on `CONFIDENCE_TOO_LOW` (`:3889`).

That is the forgery #227/#228 closed, and the existing test
`intent-resolution-service-owned-warning-reasons.test.ts:548-555` pins today's behaviour (a lookalike
`"LOCATION_NOT_GROUNDED "` reaches the result untouched and `dispatch.ready` stays true). So identifiers
use `normalize: false`: no trim, no collapse, no marker. A value longer than 64 is cut to exactly 64
characters; every service-owned warning reason is shorter (longest 27) and so is every other reason literal the service
writes (longest 36), so a cut value can never equal one. The guard test scans `src/` for reason literals, so
a longer one added later fails it instead of silently weakening this.
A guard test asserts `MAX_AI_IDENTIFIER_LENGTH` is greater than every service-owned reason.
`dispatch-intent.ts` reads no resolution warning reasons, so it is unaffected.

*Alternatives.* (a) Bound before `stripAiServiceFields` so the strip sees the normalised value: order
dependent, and the post-merge strip (`:463`, `:502`) is a second place that would need the same
ordering. (b) Re-run the strip after bounding: two strips to keep in step. (c) Normalise and mark the
entry as bounded: invents a new field in the entry shape.
*Trade-off.* Identifiers are not redacted, so up to 64 characters of a credential-shaped `reason` can
reach the caller. Accepted: the field is an identifier, and 64 is too short to hold most credentials.

### D4. Channel 3: replace the dropped values with service-written metadata
The two `logger.warn` calls (`:524` non-array, `:533` dropped entries) stop carrying `dropped`. The
dropped-entries line carries `{ requestId, field, droppedCount, shapes }`, where `shapes` is a list of
at most `MAX_LOGGED_MALFORMED_SHAPES = 10` descriptors, each `{ kind, missing }`: `kind` is
`'null'`, `'array'` or the `typeof` result, and `missing` is the names, from the fixed list
`code, reason, message, httpStatus`, that the entry lacks or has the wrong type for (empty when the
entry is not an object). The non-array line carries `{ requestId, field, receivedType }`. The message
text stays `AI produced malformed ${field} entries — dropping them`; tests match on `malformed`
(`intent-resolution-ai-warning-sanitization.test.ts:148-151`, `:222-226`, `:237-241`, `:279-283`,
`:389-393`).

*Why replace, not bound.* The log exists so an operator learns that the AI broke the entry contract
and how; the values add nothing an operator can act on and are the AI's text. It is the precedent set
by `logDroppedServiceWarnings` ("a reason name and a count, never a dropped entry",
`intent-resolution.ts:557-558`). `droppedCount` rather than `dropped`, and no `reason` key:
`dropLogs()` in `intent-resolution-service-owned-warning-reasons.test.ts:78-82` selects log metadata
holding both a `reason` and a `dropped`, and the malformed line must stay outside it.

*Alternatives.* A bounded excerpt of each entry (still AI text in the log, plus redaction cost per
entry, and it breaks the precedent); a hash (no operator can read it); dropping the log (loses the
signal that the AI is misbehaving).

### D4b. Channel 4a and 4c: bound the provider text in the caller message and in the logged Error
At `:2398` and `:2424` the interpolated text becomes the bounded provider text: a small local helper in
`intent-resolution.ts` returns `boundAiText(raw, MAX_AI_TEXT_LENGTH)`, and `'unknown error'` when the
raw value is `undefined`, `null` or bounds to an empty string (today's fallback is `?? 'unknown error'`,
`:2398`). The same helper builds the Errors given to `logger.error` at `:2388` and `:2418`:
`new Error(boundedText)` with the original error `name` (capped as an identifier). A rejection that is
not an Error goes through the same helper.

*Why bound.* The comments at `:2391-2394` and `:2405-2416` record that a real provider failure (a live
403, a credential outage) was once indistinguishable from a malformed AI response, and that was a bug.
The provider text is the operator's and the caller's signal. A generic phrase would also disable CI's
rerun (`ci.yml:547`). Truncation keeps the start of the text, so the `Error during investigation`
prefix survives, and redaction does not touch those words; a test pins it.

*Why rebuild the Error.* The logger prints `message` and `stack`, and the stack's first line repeats
the message, so bounding the message alone is not enough (Context). The rebuilt Error has its own
stack from this site.
*Keep the frames, drop the message.* The first draft dropped the provider's stack on the reasoning that
it points into the SDK. The audit corrected that: `vercel-provider.ts:1139-1160` catches every
`generateText` failure and returns `status: 'failed'`, so the rejected branch is reached mainly by bugs in
our own code (for example a `TypeError` while the tool loop is set up), and for those the stack is the
incident signal. So the rebuilt Error keeps the original frames when they can be separated from the
message with certainty: when the original `stack` is a string that begins with `` `${name}: ${message}` ``
(just `name` when the message is empty) and what follows that header is empty or starts on a new line
(an Error whose message was shortened to a prefix of the original after construction would otherwise carry
the original message's tail in the stack; the implementation found this when a mutation survived) and
**every line after the header is shaped like a frame** (a space or tab indent, then `at `: `/^[ \t]+at /`,
checked in one pass over the text with early exit; the first version used `\s`, which also matches `\r`,
U+2028, U+2029 and U+FEFF, and was tightened after the third audit pass). That last rule was added after the
second review pass: V8 formats `stack` lazily, at first read, so an Error whose stack was read while its
message was `line1` + a new line + `TAIL` and whose message was then shortened to `line1` still begins with
the new header and passes the checks above, and its "frames" would be `TAIL` and everything after it
(the review reproduced it; the audit found the same case, and a hand-written stack with `Caused by:` text).
Requiring frame-shaped lines drops all of that. If one line is not frame-shaped no frames are kept (not just
that line: the rest cannot be trusted either). The rest (the `at ...` lines, which V8 limits to
`Error.stackTraceLimit` and which, in a real stack, carry no AI text; the frame-shaped-tail residual below is
the exception) is appended, cut to a named
`MAX_LOGGED_STACK_FRAMES_LENGTH` (2000 characters), after the rebuilt header. When the stack does not begin
that way (a name changed after construction, no stack, a non-string stack) no frames are kept: a search
for the first `at` line would find one inside a hostile multi-line message and carry its tail. The bounded
message itself keeps the start of the text by design (that is how the `Error during investigation` prefix
survives), so a hostile line that lies inside the 500-character bound does appear in the bounded message;
what the frames hold is only lines shaped like frames, never free-form message text.
*Residual, accepted (frame-shaped tail).* A tail made entirely of frame-shaped lines cannot be told from real
frames by any shape rule, because whoever writes it controls the shape. So an Error whose message was
`line1` + a new line + `    at evil (api_key=...)` and was then shortened to `line1` AFTER its stack was
first read keeps that line as a "frame" (the coder reproduced it on Node 26). It needs a library that
shortens a message after reading the stack (the audit found none in the `ai` / `@ai-sdk` packages), it
reaches only the server log, not the caller, it is cut at 2000 characters, and the text is the sender's
own. Accepted; the stricter alternative (redacting and re-bounding every kept line) would also mangle real
file paths and URLs in stack frames. A deployment that wants it closed would drop the frames and log the
bounded header only.
*Residual, accepted.* Reading `name`, `message` or `stack` of a rejection can throw if the rejection is an
object with a throwing getter or a Proxy; that exposure existed before this change (the old code read
`.message` the same way, and `ConsoleLogger.serializeError` reads all three) and is not new. The audit of the
final tree by the Codex-backed role rated it should-fix, since it would turn the regex fallback with an
`AI_PATH_FAILED` warning into an `UNEXPECTED_ERROR`. It is not reachable from production code: `HostProvider`
rejects with an `Error` it builds from a string (`host-provider.ts:223`, `:394`), `VercelProvider` returns a
`status: 'failed'` result and never rethrows a `generateText` failure (`vercel-provider.ts:1136-1162`), and the
no-op provider does not throw, so a rejection that reaches this code is an ordinary `Error` with a string
`message`, `name` and `stack`; a throwing accessor exists only in a hand-written test double. A protective
reader for the three properties is a small follow-up if a provider that can reject with such an object is ever
added; it is not built here because nothing could exercise it. A lone UTF-16 surrogate can remain where a cut falls inside a pair; JSON
logging escapes it.
*Trade-off.* A rejection created by the provider layer in debug mode is still also logged in full
(`vercel-provider.ts:1138-1152`, gated by `this.debugMode`).

*Alternatives.* A bound inside `ConsoleLogger.serializeError`: fixes every call site at once but
changes every log line in the service and its stack handling; left as a follow-up. Keeping the
original Error and logging a bounded copy as a field: the original is still printed.

### D4d. Channel 4, the shared retry wrapper's warn lines
`toolLoopWithRetry` logs the provider text raw at warn, once per retry: `finalMessage` of a retryable
failed result (`tool-loop-retry.ts:75-76`) and the rejection's message (`:82-84`). Both fields go
through `boundAiText(x, MAX_AI_TEXT_LENGTH)` (text mode; for the rejection, the value is passed whole so
an Error gives its message and anything else its string form). `requestId`, `attempt`, `maxAttempts` and
`errorStatusCode` are unchanged, and so is what the wrapper returns or throws (its contract: callers
see the last attempt's outcome untouched; the D4b helper bounds it where `resolveIntent` uses it).

*Why bound, in the wrapper.* This is the first line the operator sees for a provider failure, and the
only evidence that a retry happened and why (a transient 403 against a 429), so the text is the signal and
is kept, bounded, exactly as in D4b. Bounding only the D4b sites would leave the same provider text in the
log, so channel 4's "related log lines" would not be closed. Doing it in the wrapper, not at the call
site, is the only place both lines are written.
*Blast radius.* `knowledge-ask.ts:236` shares the wrapper, so its retry lines are bounded too; the text is
the same class (a provider failure) and no behaviour changes. The existing tests of the wrapper
(`tests/unit/core/tool-loop-retry.test.ts`) and of `knowledge-ask` do not assert these log fields (checked),
so nothing flips.
*Alternatives.* (a) Carve the scenario out ("no logged value contains the text, except the retry
wrapper's"): leaves the provider text in the log and defeats the channel. (b) A bound in
`ConsoleLogger` for every field: see D4b, left as a follow-up. (c) Stop logging the text on retry:
loses the retry reason.

### D5. Channel 4b: log the AI's reasons as names the service already knows
Both `aiReasons` fields (`:1878`, `:1898`) become `{ aiReasons, aiUnrecognisedReasonCount }`, from a
small helper beside `aiFailureReasonForMessage`: the reasons of `aiResult.errors` that are in
`AI_FAILURE_REASONS_NAMED_IN_MESSAGE` (`:1046`), deduplicated, in first-seen order, plus how many
entries had a reason outside it. `regexReasons` is service-written and stays.

*Why replace, not bound.* The set already covers every reason the operator can act on (the two the
service writes, the infrastructure reasons, the three the prompt tells the AI to write, and
`KB_UNAVAILABLE`); anything else is "the AI invented a reason", which the count signals. A `Set`
dedupe also bounds the array: at most the size of the closed set (seven).
*Alternative.* Bound each reason string: keeps novel reasons visible but puts AI text in the log, and the
array length would still need its own cap.

### D6. Channel 5: bound each name, cap how many are named
A local helper formats the contested services: each candidate `serviceType` through
`boundAiText(x, MAX_AI_IDENTIFIER_LENGTH)` (text mode, so a newline cannot break the line), at most
`MAX_NAMED_CONTESTED_SERVICES = 5` names, joined with `, `, then ` and N more` when there are more;
empty keeps `'a competing service'`. The confident side's service type is bounded the same way and keeps
`'a single service'`. At `:1776` only these two interpolated expressions change; `${dispatchWithheldSentence('service')}`
and the text around it stay byte-identical, so the only overlap with #237 is that one line.

*Why bound and cap.* The caller has to confirm the service, so the names are the signal (the same
reasoning as D2). Both interpolations are AI text, whichever side the AI is on: the issue names only the
candidates, the confident side is the same trust gap (Context). Five covers every KB domain
(a service type is a short kebab-case identifier, and an ambiguity names two or three), while a
thousand candidates cannot make a thousand-name message.
*Integration tests.* `intent-resolution-gating-warning-messages.test.ts:175-181` and
`domain-ambiguity-override-gate.test.ts:119-126` rebuild the expected message from the response's own
`candidates[].serviceType` joined with `, `. They stay green while the cap is not below the number of
candidates their KB yields and short identifiers come back unchanged (both hold). They run against a
live AI, so CI is where that is checked.

*Alternatives.* (a) Drop the names: the caller loses which services compete. (b) Validate against the
service-type registry: not available inside the pure merge, and it accepts any non-quote string, so it
would not exclude a hostile value. (c) A generic phrase ("competing services"): loses the signal.

### D7. Where the bounds run, and what they do not cover
Channels 1 and 3 run in the sanitising step, before the merge, so every merge path sees bounded
entries and no merge function copies `aiResult`. Channels 4 and 5 run at the site that builds the
message. Warnings the service itself builds (`pushWarning`) are not re-bounded: they are service-written,
except where they interpolate AI values, which is the found-but-not-changed table below.

### D8. No integration test is added (a deviation, recorded)
CLAUDE.md asks for unit and integration tests. The integration harness cannot exercise this change:
there is no AI stub in the tree (issue #241), live AI output cannot be made hostile on demand, and the
integration files that assert these messages run against a live provider, where the AI controls the text.
The role guidance for the orchestration allows skipping the tester for behaviour the harness cannot
exercise. The unit tests are handler-level (`handleResolveIntentTool` with a mocked `toolLoop`, the setup
of `intent-resolution-ai-warning-sanitization.test.ts`), tests of the retry wrapper itself
(`tests/unit/core/tool-loop-retry.test.ts`, D4d), plus mutation checks that remove each bound and
confirm a test fails. The existing integration files that quote the changed messages are named above and
are expected to stay green; the PR's CI is their check. An integration case with a scripted hostile AI
is a follow-up once #241 lands.

## Risks / Trade-offs

- [A bound cuts a legitimate multi-pair `AI_SEMANTICALLY_REASONED` message] → 500 characters, about
  twice a realistic eight-pair message; the marker tells a reader it was cut; a test pins a 267-character
  message passing whole.
- [Hazard A: a rewrite of `reason` forges a service reason] → identifiers are only length-capped (D3);
  tests pin `"LOCATION_NOT_GROUNDED "` and `" AI_ONLY_UNCORROBORATED"` as inert, a long lookalike as
  unequal, and the length guard.
- [Identity: copying entries or arrays that did not change breaks callers that rely on the reference] →
  an entry is copied only when a bound changed it; tests assert `toBe` on the arrays and the entries.
- [Truncation removes the `Error during investigation` prefix and disables CI's rerun] → truncation
  keeps the start; a test pins the prefix; the text is not replaced.
- [Consumers that match on `warnings[].message` text see truncation or redaction of long AI text] →
  documented in the changelog fragment; matching on `reason` is unaffected for every reason of 64
  characters or fewer; no gating decision reads a message.
- [Cost and failure: the helper runs regexes over the whole string before truncating; the audit measured a
  `RangeError` out of the redaction on a quoted credential value of about 8 MiB, outside any `try`] → the
  input is cut to 1 MiB before redaction (D1, `MAX_TEXT_BEFORE_REDACTION`); the patterns are linear below
  that (10 MiB of hostile text took 0.1 to 0.6 s); tests run 9 MiB values through the helper, the retry
  wrapper and the handler and expect a result, not a throw. The AI's own output is bounded by the
  provider's token limit; the realistic source is a misbehaving provider or proxy body.
- [Best-effort redaction is read as a guarantee] → D1 states it, the helper's comment says it, and the
  changelog says "best-effort redaction of common credential shapes"; a stronger pattern set is a
  follow-up.
- [The rebuilt Error loses the original stack, which for a bug in our own code is the incident signal] →
  the original frames are kept when they can be separated from the message with certainty (D4b); tests pin
  that the frames survive, that the message text does not, and that a hostile multi-line message cannot
  smuggle its tail in as frames.
- [Bounding the retry wrapper's lines (D4d) also changes `knowledge-ask`'s retry logs, and the wrapper is
  shared] → the change is two log fields and nothing the wrapper returns or throws; new tests in
  `tests/unit/core/tool-loop-retry.test.ts` pin that `attempt`, `maxAttempts` and `errorStatusCode` are
  still logged and that its return and throw behaviour is the same; `knowledge-ask.test.ts` is run too.
- [A conflict with #237 at `:1776`] → only the two interpolated expressions change; before the PR is
  opened the branch is merged with `origin/main` if #237 has landed; `git diff origin/main` must show no
  edit to `dispatchWithheldSentence` or any override wording.
- [Redaction mangles a legitimate URL query in an AI message] → rare, stated in D1.

## Migration Plan

No migration. No schema, REST path, environment variable or database change. Revert is safe: the
change only shortens text and changes log fields. Audit rows already written keep their old text and are
not migrated; rows written afterwards hold the bounded text. Rollout is the normal release; the
changelog fragment tells consumers that long AI messages are now cut.

## Open Questions

1. **Channel 2 (owner decision).** Should AI-written top-level `guidance` be kept at all
   (`intent-resolution.ts:1735` and `:1903`; the prompt asks the AI to write it,
   `prompts/intent-resolution.md:44`)? Not designed here.
2. **Channel 6.** Does the AI's top-level `operationCandidates` survive the merge
   (`stripAiServiceFields` does not strip it, `intent-reasoning-summary.ts:199-207`; the service sets
   it at `intent-resolution.ts:4121`)? It needs a stubbed-AI handler-level test, which comes from
   issue #241 (not merged).
3. **Found, not changed** (same class, not in the issue's list; recommend one follow-up issue, not
   opened here). Logs carrying AI values: `:580` (the whole AI `operation` object), `:845-851`, `:997`,
   `:1011`, `:1122`, `:1134`, `:1295-1299`, `:1324-1329`, `:1341-1346`, `:1373-1377`, `:1424-1427`,
   `:2052-2057`, `:2072-2076`, `:4093-4099`, `:4129`, `:4196`, `:4241-4245`. Caller-visible messages that
   interpolate AI values: `:837-838` (`LOCATION_DIVERGENCE`), `:1303`, `:1333`, `:1354`, `:1381`
   (preference), `:2128` (`LOCATION_NOT_GROUNDED`); all of them call `dispatchWithheldSentence`, so they
   are left alone to avoid conflicting with #237. Structured AI fields passed unbounded:
   `candidates[].serviceType`, `matchedAlias`, `domainKey`, `operation.reason`,
   `operation.confidenceReason`, `operation.candidates[].reason`, `operation.target.*`, `constraints.*`,
   `renegotiationReason` (output schema `:258-296`). Provider layer: `vercel-provider.ts:1140-1151`
   (debug mode only). The user's own intent is logged at `:2372` and `:4027` (not AI text). Also
   found by the audit: `knowledge-ask.ts:273`, `:276` and `:290` log or echo `result.finalMessage` raw (the
   knowledge answer path, which only shares the retry wrapper with this change). A logger-wide bound (D4b)
   would cover the log lines together. Redaction patterns the audit showed missing (`cookie`, `session`,
   private keys, `pass` / `pwd`, bare `sk-...` and JWT shapes, URL-encoded pairs): a follow-up to
   `safe-error-text.ts`, not part of this change.
4. Should `MAX_AI_TEXT_LENGTH` be configurable by environment? No evidence it needs to be; left as a
   constant until a deployment asks.
