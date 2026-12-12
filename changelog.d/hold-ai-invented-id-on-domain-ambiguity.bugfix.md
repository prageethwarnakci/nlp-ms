## resolveIntent holds an AI-chosen conditional operation whose id the request does not carry, and names the competing services in the refusal (issue #471)

An AI answer that replaces or submits a resource by an id you never typed, on a request the deterministic path found ambiguous between
services, can no longer be dispatched with `override: true`. The maintainer decided on #471 (option 2): hold it only when the AI
invented the id; when you typed the id, the result stays overridable as before. Creates and reads stay overridable, and destructive
operations stay held as #408 made them.

**Behaviour changes:**

- **The hold.** When the deterministic path flags a domain ambiguity, the AI path resolves confidently, and the operation the result
  returns is conditional by the operation catalogue's class (`replaceIntent`, `submitExistingDraft`, `replaceDraft`,
  `authorSpecDraft`, and any operation the catalogue marks conditional; never the `operationClass` label the AI wrote) and carries a
  target id (`id`, `draftId`, `intentId` or `specId`) that the request does not carry, the result now carries
  `AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE`. An id counts as typed only when its value equals, exactly and in full
  (case-sensitive), an id the deterministic reading took from the request: one the classification extracted, or one the classifier's own
  id rules read from the text after `intent`, `draft`, `spec` or `specification`. Nothing the AI wrote decides it. The hold is signed
  into the dispatch verdict as one that refuses override, so `dispatchIntent` refuses the result with `HOLDS` and, with
  `override: true`, with `HOLD_NOT_OVERRIDABLE`, issues no confirmation token and sends no request. Before, `override: true` plus
  confirmation sent the AI-chosen PUT or PATCH to an id the AI made up. A caller that overrode such a result now gets the refusal and
  has to re-send the request naming the service, the operation and the id.
- **The refusal text.** On a domain ambiguity the message of `AI_ONLY_UNCORROBORATED` (destructive and conditional operations alike)
  changed from "This write was resolved by the AI path alone; the deterministic path failed (DOMAIN_AMBIGUITY) and nothing corroborates
  the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id." to a text that
  says what is unclear and the one step: "This write was resolved by the AI path alone, and your request could mean more than one
  service (competing services: A, B). The target X was chosen by the AI and does not appear in your request as an id. Dispatch is
  withheld. Name the service, the operation and the intent you mean and send it again." The services are named as the
  `DOMAIN_AMBIGUITY_DIVERGENCE` message names them (at most five, then "and N more"); they are unverified candidates, so the text calls
  them competing services and does not present them as matches. The target sentence appears only when an id is not the request's (the instruction then names the resource the
  operation's own path addresses: an intent, a draft or a specification), and
  the id is cut to 64 characters on one line with credential-shaped text masked. The message of an ordinary AI-only hold, and the
  `HOLD_NOT_OVERRIDABLE` text of `dispatchIntent`, are unchanged. Callers that match the old text need to match the reason
  `AI_ONLY_UNCORROBORATED` instead.
- **Unchanged.** A conditional operation whose every id the request carries, a conditional operation that carries no id (already
  withheld by `TARGET_ID_REQUIRED`), a create, a read, a corroborated destructive operation, a domain ambiguity the AI flagged while
  the deterministic path resolved, and the both-resolved merge's `OPERATION_DIVERGENCE` against a deterministic `unknown` are unchanged.

No MCP tool schema, REST path or response shape changes: `AI_ONLY_UNCORROBORATED` is an existing reason, and `warnings[].reason` and
the verdict's holds are plain strings. This is a `bugfix` on the precedent of #408, #378 and #407 (a hold that tightens inside the
existing security model); `breaking` is kept for a change of contract shape that needs caller action.
