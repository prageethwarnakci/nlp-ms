## Context

GitHub issue #471, owner decision of 2026-12-08: option 2. On a domain-ambiguity result (`DOMAIN_AMBIGUITY_DIVERGENCE`) where nothing
deterministic corroborates the operation, an AI-chosen **conditional** operation (catalogue class `conditional`) is held without
override **only when its target id is not in the user's text** (the AI invented it). When the user typed the id, the result stays
overridable as today. Creates and reads stay overridable; destructive operations stay held (unchanged from #467). Line numbers are at
`main` `5cb41db5`, `src/tools/intent-resolution.ts` (IR) unless named; `src/tools/operation-classifier.ts` is OC.

The change builds on the merged, not yet archived change `hold-ai-destructive-on-domain-ambiguity` (#408, PR #467; Engram
`architecture/hold-ai-destructive-on-domain-ambiguity`) and on Engram #2751 (`architecture/ai-only-write-provenance-gate`): a write the
AI alone chose is held by deterministic provenance, never by a field the AI wrote.

How the pieces fit today:

- `mergeResults` (IR:2733-2823): when exactly one path flags `ambiguous` and the other resolved, the confident result is kept with one
  `DOMAIN_AMBIGUITY_DIVERGENCE`. For the deterministic-ambiguous direction the result, **including its operation and target**, is the
  AI's; the classifier's operation is used only when the AI wrote none (IR:2809-2811).
- `applyAiOnlyProvenanceWarning` (IR:3270-3292), run once by `mergeAIandRegexResults` (IR:3294-3308): for a resolved AI result the
  deterministic path did not resolve, it adds `AI_ONLY_UNCORROBORATED` unless `aiOnlyResultIsCorroborated` (IR:3201-3219) or
  `aiOnlyHoldIsDue` (IR:3229-3235) says no. `aiOnlyResultIsCorroborated` is true only for the same catalogued **read or destructive**
  operation on both sides with no id the classifier did not extract; a conditional operation is never corroborated.
- `aiOnlyHoldIsDue`: due when the result carries no dispatch-gating warning; also due when the catalogue class is `destructive`, every
  gating warning offers override and one is the domain ambiguity (#467). A conditional operation falls through to "not due".
- `gatingWarningOffersOverride` (IR:1519-1528): `AI_ONLY_UNCORROBORATED` never offers override. `dispatchHoldsOf` (IR:5300-5313) signs
  it into the verdict's `noOverride` and `dispatchIntent` returns `HOLD_NOT_OVERRIDABLE`. The structural holds of an operation
  (`TARGET_ID_REQUIRED`, `INVALID_TARGET_ID`, ...) never offer override (`catalogueHoldsOf`, IR:5326-5335).
- The deterministic classifier (OC:299-460) names only `createIntent`, `submitExistingDraft`, `createSpecification`, `authorSpecDraft`,
  `getIntent`, `listIntents`, `deleteIntent`, the two report reads and `unknown`. It never names `replaceIntent`, `replaceDraft`,
  `deleteDraft` or `retireSpecification` (OC:68-78). It extracts an id only with `extractIdAfter` (OC:250-278), after the noun `intent`,
  `draft`, `spec`, `specification` or `report`, and only a token that looks like an id (a digit, a known prefix or a UUID head).
- The reasoning for "the id was typed" therefore cannot rest on `regexResult.operation.target` alone: for `replaceIntent` and
  `replaceDraft` the classifier never produces a target, because it never produces the operation.

## Goals / Non-Goals

**Goals**

- An AI-chosen conditional operation on a domain-ambiguity result that carries a target id the request does not carry is held with
  `AI_ONLY_UNCORROBORATED`; no `override: true` lifts it, at resolve time, in the signed verdict and in `dispatchIntent`.
- Typed ids, creates, reads and destructive operations behave as before.
- "The id was typed" is decided from deterministic data only: the request text read by the classifier's own id rules, and the
  classification's own target. No AI-written field decides it.
- The refusal says what is unclear, names the candidates (bounded) and gives the one step (owner-approved wording, design D6).

**Non-Goals**

- Holding every conditional operation on a domain ambiguity (option 1) or none (option 3): the owner chose option 2.
- A new warning reason, hold code, field, schema, prompt, token or verdict format.
- The ordinary AI-only result (`aiOnlyHoldIsDue` already holds a conditional operation when no gating warning is present).
- The domain ambiguity the AI flagged while the deterministic path resolved (the operation and its ids are the deterministic ones).
- Changing the text `dispatchIntent` gives for `HOLD_NOT_OVERRIDABLE` (design D6, last paragraph).
- Reading the user's text for anything but ids the classifier's own rules already read (no new id grammar, no fuzzy match).

## Decisions

### D1. Shape: one more branch in `aiOnlyHoldIsDue`, the same hold

The hold is due (and the function goes on to add the warning) when, in addition to today's two cases:

3. the catalogue class of the result's operation is `conditional`, every dispatch-gating warning the result carries offers override,
   one of them is `DOMAIN_AMBIGUITY_DIVERGENCE`, and the result carries at least one target id that is not typed (D2).

`aiOnlyResultIsCorroborated` still runs first and still never corroborates a conditional operation, so no corroboration rule changes.
Why this shape: it is the one #467 chose for destructive operations (D1 there), it reuses a hold whose whole path is tested (message,
`resendInstructionOf`, `gatingWarningOffersOverride`, `dispatchHoldsOf`, `HOLD_NOT_OVERRIDABLE`, the audit row), adds no reason and no
second place that has to learn the rule, and follows Engram #2751.

Alternatives, rejected:

- **Option 1, hold every conditional operation** (extend the destructive condition to the class). Rejected by the owner: a user who
  typed `replace intent int-5 ...` would lose the override path for an id they named.
- **Option 3, leave it overridable.** Rejected by the owner: the override and token are then the only barrier to an AI-made-up id.
- **A new reason** (say `AI_INVENTED_TARGET`). Rejected as in #467 D1: widens the contract for every caller that switches on reasons
  and needs the typed-id test from a second place.
- **Refuse in `dispatchIntent` only.** Rejected as in #467 D1: `dispatchIntent` reads the signed holds, never the posted result.

### D2. "The id was typed by the user": the deterministic test

An id the result carries is **typed** when its exact value is in the set `typed = classificationIds ∪ textIds`, where

- `classificationIds` is every non-empty string under `id`, `draftId`, `intentId`, `specId` of `regexResult.operation.target`: what the
  deterministic classification extracted (the test `aiOnlyResultIsCorroborated` already applies to read and destructive operations);
- `textIds` is `extractTypedTargetIds(intent)` (new, exported from OC): every id that the classifier's `extractIdAfter` rules read from
  the request text after one of the nouns `intent`, `draft`, `spec`, `specification`, at **every** occurrence (the classifier reads
  the first only, which is right for its single-operation decision but would call the second of two typed ids invented). The text is
  the one the classifier reads (emoji stripped, case kept), and the same "looks like an id" rule applies, so a service phrase such as
  `draft surgical-slice` is not an id.

The comparison is exact string equality: whole token, case-sensitive (ids are plain case-sensitive strings, issue #343). The
**result's** id is the value under test; the **set** comes from the request text and the classifier only. The AI cannot make a value
appear in the request, so no AI-written field decides the outcome (Engram #2751). `classificationIds` is a union member, not an
alternative, so a classifier result built without the text (a direct call of `mergeAIandRegexResults` with no `intent`) still counts the
ids it extracted, and `textIds` covers the operations the classifier never names (`replaceIntent`, `replaceDraft`).

Why the text extractor and not the classification alone: with the classification alone, a user who typed `replace intent int-5 ...`
would still be held (the classifier reads no operation, so no target), which is option 1 for two of the four operations, against the
owner's decision. Why not "the id appears anywhere in the text" (a substring test): `int-5` is inside `int-55`, and an id could
equal a word of the service description; requiring the id to follow an id noun and look like an id is the classifier's own bar.

The unheld residual, stated rather than hidden: the AI can pick an id the user typed for another purpose (`compare intent int-1 with
...` answered `replaceIntent int-1`). The id is in the request, the override and confirmation token remain the barrier, as for every
typed id today. This is the cost of option 2 that the owner accepted.

### D3. Which operations, and what is the "target" of each

The class is `catalogueClassName(result.operation)` (IR:3181), the catalogue's safety class, never the `operationClass` label the AI
wrote. Today the catalogue's `conditional` operations are:

| Operation | Target the result carries | Notes |
|---|---|---|
| `replaceIntent` | `intentId` (or `id`) | PUT /intent/{id}; the classifier never names it, so only the text can show the id was typed |
| `submitExistingDraft` | `draftId` | the classifier names it and extracts `draftId` after `draft` or `intent` |
| `replaceDraft` | `draftId` | the classifier never names it |
| `authorSpecDraft` | `draftId` | the activation of an existing draft; the classifier names it (and then resolves without the knowledge base, so a request it classifies this way never reaches the domain ambiguity), so on this branch the AI chose it |

An operation added to the catalogue as `conditional` later is held by the same rule with no code change (the class is read).

### D4. Corner cases, and what each does

| Case | Decision |
|---|---|
| The user typed an id and the AI used the same id | typed: unchanged, overridable |
| The user typed an id and the AI used a **different** id | not typed: held. The id the AI sent is the one an override would dispatch, and the user did not name it |
| The id is in the text only partly (`int-5` typed, AI wrote `int-55`, or the reverse) or in another case (`INT-5` against `int-5`) | not typed: held. Whole-token, case-sensitive equality; the classifier keeps case for the same reason |
| The id is in the text but not after an id noun (`surgical slice int-5 ...`) | not extracted by the classifier's rules: held (fail closed). The message tells the caller to name the intent, which fixes it |
| Two ids typed, the AI used one of them | typed (every occurrence is read): unchanged |
| Two ids typed, the AI carries both, or an id under two keys | every carried id must be typed; one untyped id holds the result |
| The AI carries a typed `intentId` and an invented `draftId` | held: one untyped id is enough |
| A noun repeated, or a word between the noun and the id (`replace intent intent int-5`, `replace intent the int-5`) | the token after the noun is the repeated noun or the word, which is no id, so no id is read from that occurrence (`replace intent for intent int-5` does read `int-5`): the id counts as not typed and the result is held. Fails closed; the user re-sends with the noun directly before the id. The classifier reads its own first occurrence the same way. Pinned by a test |
| An id value that is not a string, or an empty one | a non-string truthy value is untyped (held, shown as `id`); an empty or absent one is no id |
| A conditional operation that carries no id at all (`authorSpecDraft` with no `draftId`, any of the four with `target: {}`) | the new branch does not fire (nothing was invented); the result is already held by `TARGET_ID_REQUIRED`, which no override lifts (`catalogueHoldsOf`), so it is not overridable either way. Pinned by a test |
| The AI wrote no operation and the classifier's operation is used (IR:2809) | the target is the classifier's own, so every carried id is typed: unchanged |
| The `operationClass` label says `create` or `read` on a conditional operation | the catalogue's class decides: held when an id is untyped |
| An operation the catalogue does not contain | not `conditional` (absent): unchanged here, held elsewhere (`OPERATION_NOT_CATALOGUED`) |
| The request text is missing (a direct merge call with no `intent`) | `textIds` is empty, so only the classification's ids count: fail closed |
| The hold is already present or another hold refuses override | the existing "no second warning" rule: a gating warning that refuses override makes the hold not due; a second application adds nothing |

### D5. At dispatch: the verdict, `noOverride` and `HOLD_NOT_OVERRIDABLE`

The warning is added in `mergeAIandRegexResults`, before `attachDispatchVerdict` signs the holds, so the verdict's `noOverride` lists
`AI_ONLY_UNCORROBORATED` and `withheld` lists it beside `DOMAIN_AMBIGUITY_DIVERGENCE`. `dispatchIntent` reads the signed holds, never
the posted warnings, so a plain call is refused with `HOLDS` and `override: true` with `HOLD_NOT_OVERRIDABLE` (`OVERRIDE_NOT_ALLOWED`),
which names `AI_ONLY_UNCORROBORATED` and gives `resendInstructionOf('AI_ONLY_UNCORROBORATED')`, issues no confirmation token and sends
nothing. Nothing in `dispatch-intent.ts` or `dispatch-verdict.ts` changes. A verdict signed before the deploy for a result of this shape
carries the overridable hold only and is accepted until it expires (15 minutes); that is the same window #467 documents.

### D6. The refusal wording

Owner-approved intent: the hold's message says what is unclear, names the candidates and tells the caller the one step. On a domain
ambiguity, the message of `AI_ONLY_UNCORROBORATED` (destructive and conditional alike, because both are the same ambiguity hold) is:

> This write was resolved by the AI path alone, and your request could mean more than one service (competing services: A, B).
> [The target ID was chosen by the AI and does not appear in your request as an id.] Dispatch is withheld. Name the service, the
> operation and the intent you mean and send it again.

- **Competing services:** `formatContestedServices` over `result.candidates` (the same list the divergence message names): each name
  bounded as one line to `MAX_AI_IDENTIFIER_LENGTH`, at most five named, then `and N more`. The names are the AI's or the
  deterministic path's and are unverified, so the text says "competing services", never "matches". With no usable name the
  parenthesis is left out.
- **The target sentence** only when D2 finds an untyped id. The id is the first untyped one in the dispatcher's order of keys, `id`, `draftId`,
  `intentId`, `specId` (OPERATION_TARGET_ID_FIELDS), passed through `boundAiText(id, MAX_AI_IDENTIFIER_LENGTH)` (one line, at most 64 characters, credential-shaped text masked,
  never raw). A value that is not a string reads `id` ("The target id was chosen ...") and is never converted into text. The words "does not appear in your request as an id" are what the code
  knows: the classifier's rules read no such id from the text (the owner's "does not appear in your request", made exact because an id
  typed without an id noun is not read).
- **The one step** is the existing re-send sentence extended (`withheldClosingSentence` takes the instruction as an optional
  argument; no second sentence is added): "Name the {service}, {operation} and {intent} you mean and send it again." The items are
  the ones that are unclear: the service always; the operation when the AI's operation differs from the classifier's; the target
  when an id is untyped, named by the resource the **operation's own catalogue path** addresses, not by the key the id sits under
  (review CR-001 of PR #490): the dispatcher fills the path from any of the keys (`targetIdOf`), so the key says nothing about what the
  id would address. `/intent/{id}` is an `intent` (`replaceIntent`, `submitExistingDraft`, `deleteIntent`),
  `/intentSpecification/draft/{draftId}` a `draft` (`replaceDraft`, `authorSpecDraft`, `deleteDraft`), `/intentSpecification/{id}` a
  `specification` (`retireSpecification`), any other path `target`. `getOperationMeta(...).path` already holds it, so this is one small
  lookup table of fixed literals. Before that review the noun followed the key (`replaceDraft` with a `specId` said "specification"
  though the id fills `/intentSpecification/draft/{draftId}`).
- **No override** is mentioned, as for every hold that refuses it.
- The ordinary AI-only message (no domain ambiguity) is unchanged. The text `dispatchIntent` gives for `HOLD_NOT_OVERRIDABLE` still
  uses `resendInstructionOf`, which takes a hold name only and cannot know a result's candidates; it keeps saying "Re-send the request
  with an explicit operation and, for an existing resource, its id", true for this hold too.

### D7. Contract, changelog type, human design gate

No MCP tool schema, REST path or response shape changes. A caller that overrode such a result now gets `HOLD_NOT_OVERRIDABLE`; one
message changes text. Precedent: #408 (`hold-ai-destructive-on-domain-ambiguity`), #378 and #407 are tightening holds inside the existing
security model and shipped as `bugfix`; `breaking` is for a contract-shape change that needs caller action
(`sign-dispatch-verdict-and-single-use-tokens`). The fragment is `bugfix`, and says plainly that a previously accepted override is now
refused and that the message text changed. The human design gate (AGENTS.md) applies to the question of whether to hold; the owner
settled it on #471 (option 2, 2026-12-08), so the PR cites that decision.

## Risks / Trade-offs

- **[A user who typed an id without an id noun is held]** -> Fail closed by design; the message names what to send (the intent), and
  `replace intent int-5` resolves. Pinned by a test.
- **[The AI picks an id the user typed for another purpose]** -> Stays overridable, behind the override and the confirmation token, as
  for every typed id today (D2). Stated, not hidden.
- **[`textIds` reads more than the classifier names]** -> The extractor is the classifier's own `extractIdAfter` over the four nouns;
  it adds no grammar. A token that does not look like an id is never read.
- **[The message carries AI text (an id, service names)]** -> Both are bounded and redacted at the one place (`boundAiText`), the id at
  most 64 characters on one line, and only the first untyped id is shown. Pinned with a hostile id (long, newline, `user:pass@host`).
- **[Callers or tests that match the old message]** -> The reason is unchanged; only the text of this hold on a domain ambiguity changes.
  `tasks.md` lists the unit tests updated and the integration tests a tester must update.
- **[An older verdict is still accepted for 15 minutes]** -> D5: unchanged window; rollback does not reopen a result already issued.

Failure modes considered: **drift** between the text and the check (none: the check is the existing `gatingWarningOffersOverride`);
**double application** (idempotent: the warning refuses override, so the hold is no longer due); **AI field forgery** (the class is the
catalogue's, an AI-written `AI_ONLY_UNCORROBORATED` is dropped at ingress, the typed set never reads an AI field); **race** (none, a
pure function of the merge inputs); **backward compatibility** (clients reading `warnings[]` see one more warning of an existing
reason on a result that was overridable).

## Migration Plan

No migration: no data, storage, schema, token or verdict format changes. Rollback: revert the commit; a result issued while it was live
carries a signed non-overridable hold, so a rollback does not reopen it.

## Open Questions

None. The wording of D6 follows the owner's approval of 2026-12-08, extended only where the code knows more than the two quoted
sentences (the service names, the operation).
