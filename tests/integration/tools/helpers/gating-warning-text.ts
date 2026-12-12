/**
 * The closing sentence of a dispatch-gating warning comes in four forms. The wording is
 * pinned here as literals, on purpose: integration tests assert the text the public response carries,
 * so it must not be imported from src/. Pure and dependency-free.
 *
 * 1. The override form (OpenSpec change state-dispatch-withheld-in-gating-warnings, design D1 and D3):
 *
 *      " Dispatch is withheld. Confirm the <thing>, then use override:true to dispatch if the
 *       operation allows an override."
 *
 *    appended with one leading space to the warning's existing text. <thing> is `location`,
 *    `operation`, `targets`, `constraints`, `preference` or `service`. It is the form of every gating
 *    warning except the two below: LOCATION_DIVERGENCE, LOCATION_NOT_GROUNDED, TARGETS_DIVERGENCE,
 *    CONSTRAINTS_DIVERGENCE, PREFERENCE_DIVERGENCE, DOMAIN_AMBIGUITY_DIVERGENCE, and
 *    OPERATION_DIVERGENCE when the deterministic path classified no operation (absent or `unknown`).
 *
 * 2. The re-send form (OpenSpec change audit-accepted-dispatch-overrides, design D5):
 *
 *      " Dispatch is withheld. Re-send the request with an explicit operation and, for an existing
 *       resource, its id."
 *
 *    It never mentions `override`. It ends AI_ONLY_UNCORROBORATED and OPERATION_DIVERGENCE when the
 *    deterministic path classified a concrete operation (neither absent nor `unknown`) that AI's
 *    differs from. It takes no parameter: it is true of a create (no id) and of a delete (an id).
 *    The one exception is AI_ONLY_UNCORROBORATED on a domain ambiguity, which closes with form 4.
 *
 * 3. The specification re-send form (OpenSpec change hold-on-contradicted-verification, design D4; issue #347):
 *
 *      " Dispatch is withheld. Re-send the request naming the specification and service type you want."
 *
 *    It never mentions `override`. It ends the four holds on the AI's specification identity, none of which an
 *    override lifts:
 *      - VERIFICATION_CONTRADICTED: the AI's specification or service type, which the deterministic reading
 *        contradicts (issue #347);
 *      - REQUEST_BODY_INCONSISTENT: a request body that does not carry the identity its own result returns, where
 *        the deterministic path has no specification to compare (issue #388);
 *      - SPEC_NOT_IN_CATALOGUE: a result whose specification id, specKey and IRI are not together one catalogue row,
 *        where the deterministic path has no specification (issue #407);
 *      - SPEC_SERVICE_TYPE_DOMAIN_MISMATCH: a result whose specification IS one catalogue row but whose service type is
 *        not one of that row's domain's, where the deterministic path has no specification (issue #430). It never
 *        comes with SPEC_NOT_IN_CATALOGUE. Its whole message is "The service type this result returns does not belong
 *        to the domain of the specification it names." followed by this closing sentence.
 *
 * 4. The name-it form (OpenSpec changes hold-ai-destructive-on-domain-ambiguity, issue #408, and
 *    hold-ai-invented-id-on-domain-ambiguity, issue #471, design D6; owner decision of 2026-12-08):
 *
 *      " Dispatch is withheld. Name the <items> you mean and send it again."
 *
 *    It never mentions `override` and ends only AI_ONLY_UNCORROBORATED on a domain ambiguity (an AI-chosen destructive
 *    operation, or a conditional one whose target id the request does not carry), whose whole message is:
 *
 *      "This write was resolved by the AI path alone, and your request could mean more than one service (competing
 *       services: A, B). The target X was chosen by the AI and does not appear in your request as an id. Dispatch is
 *       withheld. Name the service, the operation and the intent you mean and send it again."
 *
 *    <items> is "service", then "operation" when the AI's operation differs from the classifier's, then the noun of the
 *    operation's catalogue path (`/intent/{id}` is `intent`, `/intentSpecification/draft/{draftId}` is `draft`,
 *    `/intentSpecification/{id}` is `specification`, else `target`) when an id is the AI's, joined as "a, the b and the c".
 *    The names are at most five, then "and N more"; the sentence naming the target is left out when every id is the request's.
 */
export function dispatchWithheldSentence(thing: string): string {
  return ` Dispatch is withheld. Confirm the ${thing}, then use override:true to dispatch if the operation allows an override.`;
}

export function dispatchWithheldResendSentence(): string {
  return ` Dispatch is withheld. ${RESEND_OPERATION_INSTRUCTION}`;
}

export function dispatchWithheldVerificationSentence(): string {
  return ` Dispatch is withheld. ${RESEND_SPECIFICATION_INSTRUCTION}`;
}

/** Form 4: `items` as the message lists them, for example "service, the operation and the intent". */
export function dispatchWithheldNameSentence(items: string): string {
  return ` Dispatch is withheld. Name the ${items} you mean and send it again.`;
}

/**
 * The re-send instructions of forms 2 and 3 on their own. dispatchIntent's HOLD_NOT_OVERRIDABLE refusal closes with the
 * instruction of each hold that refuses the override, each named once (issue #377).
 */
export const RESEND_OPERATION_INSTRUCTION = 'Re-send the request with an explicit operation and, for an existing resource, its id.';
export const RESEND_SPECIFICATION_INSTRUCTION = 'Re-send the request naming the specification and service type you want.';
