## Why

`resolveIntent` carries text written by the AI model or by the AI provider to the caller and to the
logs with no length bound and no content check. The service presents `warnings[]` as its own, so a
UI or an agent may show or act on that text, and an operator may trust the log lines. Earlier changes
closed the loudest channels (the query echo in guidance, #220/#221; AI-written warnings under
service-owned reasons, #227/#228) and recorded the rest as "other echo channels remain". Issue #239
lists them. This change closes four of its six channels.

- **Channel 1.** An AI warning whose reason is not service-owned (`AI_SEMANTICALLY_REASONED`, or any
  reason the AI invents) is kept as written: `stripAiServiceFields`
  (`src/tools/intent-reasoning-summary.ts:199-207`) drops only the service-owned reasons, and
  `src/tools/intent-resolution.ts:554` notes the others are "not touched". Its `message`, `reason` and
  `code` can be any length. The same is true of AI `errors[]`, which the same sanitising function
  handles (`sanitizeResolutionErrors`, `intent-resolution.ts:516-535`) and which reach the caller and
  the audit table verbatim on most merge paths.
- **Channel 3.** The "malformed entries" log prints the dropped entries verbatim
  (`intent-resolution.ts:524` and `:533`, `{ requestId, dropped }`).
- **Channel 4.** The `AI_PATH_FAILED` message interpolates the provider's error text without a bound
  (`intent-resolution.ts:2398` and `:2424`), the Errors handed to `logger.error` carry it in both
  `message` and `stack` (`:2388` and `:2418`; `ConsoleLogger.serializeError`,
  `src/core/error-handling.ts:234-252`), and the `aiReasons` log field carries the AI's own reasons
  (`:1878` and `:1898`). The shared retry wrapper logs the same provider text raw on every retry
  (`src/core/tool-loop-retry.ts:75-76` and `:82-84`).
- **Channel 5.** The `DOMAIN_AMBIGUITY_DIVERGENCE` message interpolates every AI candidate service
  type with no limit on count or length (`intent-resolution.ts:1772`), and the AI's confident service
  type with no check at all (`:1776`).

Channel 2 (whether AI-written top-level `guidance` should be kept at all) needs an owner decision.
Channel 6 (whether the AI's top-level `operationCandidates` survives the merge) needs a stubbed-AI
handler-level test from issue #241, which is not merged. Both stay open (see `design.md`, Open
Questions).

## What Changes

- **One shared helper and two named constants** in `src/core/safe-error-text.ts`:
  `boundAiText(value, max, { normalize })`, `MAX_AI_TEXT_LENGTH = 500` (messages) and
  `MAX_AI_IDENTIFIER_LENGTH = 64` (`reason`, `code`, service-type names). It builds on the existing
  `safeErrorText`; no channel carries its own copy.
- **Channel 1: bound.** The sanitising step bounds the `message` of every kept AI `warnings[]` and
  `errors[]` entry and caps its `reason` and `code` by length only (no trim, no collapse), so a
  lookalike reason can never become a service-owned one. An entry the rule leaves unchanged
  stays the same object, and an array in which nothing changed is returned as the same reference.
- **Channel 3: replace.** The malformed-entries log carries `field`, a count, and a per-entry shape
  descriptor (the kind of value and the names of the missing fields), never a value.
- **Channel 4: bound and replace.** The `AI_PATH_FAILED` message keeps the provider's text, bounded;
  the Errors given to `logger.error` are rebuilt with a bounded message; `aiReasons` becomes the
  deduplicated reasons the service already names plus a count of unrecognised ones; the retry
  wrapper's two warn lines carry the provider text bounded too (the knowledge answer path shares the
  wrapper, so its retry lines are bounded as well).
- **Channel 5: bound.** Each service type the `DOMAIN_AMBIGUITY_DIVERGENCE` message names is bounded,
  at most five are named (then "and N more"), and the confident-side service type is bounded the same
  way. The text around them, including the dispatch-withheld sentence, is unchanged.
- **Behaviour change (no schema change).** A caller sees `warnings[].message` and `errors[].message`
  cut to 500 characters, with the marker `...(truncated)`, only when the AI wrote more than that;
  text within the bound is returned as written, apart from whitespace collapse and credential
  redaction. The `AI_PATH_FAILED` message keeps its prefix (CI's rerun check greps the log for
  `Error during investigation`). Audit rows already written are not changed.
- **No integration test is added.** The integration harness cannot produce hostile AI text on demand
  (there is no AI stub in the tree; that is issue #241) and the integration files that assert these
  messages run against a live provider. This deviates from the repository's "unit and integration"
  TDD rule; the unit tests are handler-level with a mocked tool loop. A follow-up adds an integration
  case once #241 lands.

## Capabilities

### New Capabilities

- `bounded-ai-text`: the helper and its two bounds, and what each of channels 1, 3, 4 and 5 must do
  with AI-written or provider-written text before it reaches a caller or a log.

### Modified Capabilities

- `ai-error-entry-shape`: the sanitising step now also bounds the text of the entries it keeps,
  preserves identity when nothing is cut, and logs the entries it drops without their values.

## Impact

- `src/core/safe-error-text.ts` (helper and constants), `src/core/tool-loop-retry.ts` (the two retry
  warn lines), `src/tools/intent-resolution.ts` (the
  sanitising step, the two `AI_PATH_FAILED` sites and their `logger.error` calls, the two `aiReasons`
  log fields, the `DOMAIN_AMBIGUITY_DIVERGENCE` message).
- `RESOLVE_INTENT_TOOL_*_SCHEMA`, REST paths and the shapes of `code`, `reason` and `httpStatus` are
  unchanged. `dispatchWithheldSentence` and all override wording are untouched (issue #237 works on
  them in parallel).
- Tests: a new `tests/unit/tools/intent-resolution-ai-text-bounds.test.ts` and helper tests under
  `tests/unit/core/`. Docs: two sentences each in `docs/analysis/intent-resolution-pipeline.md` and
  `docs/nlp-natural-language-guide.md`. A changelog fragment.
- Consumers that match on the text of a warning or error `message` must expect truncation of long
  AI text; matching on `reason` is unaffected for every reason of 64 characters or fewer.
- Dispatch behaviour is not changed: no gating decision reads a message, and no `reason` the service
  recognises is altered.
