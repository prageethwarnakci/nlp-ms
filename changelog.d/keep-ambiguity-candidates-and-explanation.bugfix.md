## `resolveIntent` Keeps the Candidates and the Explanation of an Ambiguous Request

When an intent names more than one service, `resolveIntent` answers `ambiguous: true`, lists the competing services in `candidates` and explains in `guidance` what to clarify. Two things could take that away. This is issue #294.

- **Candidates.** If the AI model flagged the ambiguity but none of the candidates it wrote was complete (a missing field, a confidence that is not a number), the response carried no candidates, although the service had found complete ones. If the AI's candidates were not a list, or held an empty entry, the whole call failed with `UNEXPECTED_ERROR`. The response now carries the service's own candidates in both cases. A list from the AI with at least one complete entry is still returned as before.
- **Explanation.** If the request also needed an id it did not give (for example "show the surgical slice with load balancing intent in Sydney"), the "please provide the id" sentence replaced the sentence about the competing services. On a result that still needs clarifying, the service's sentence about the services is now kept. `renegotiationNeeded` and `renegotiationReason` (`TARGET_ID_REQUIRED` or `TARGET_DRAFT_REQUIRED`) are unchanged, so the missing id is still reported. Where no such sentence was written, the id sentence comes back as before.

The tool schemas, REST shapes, warnings and every dispatch decision stay the same.
