## dispatchIntent's refused override names the right re-send instruction for each hold

`dispatchIntent` with `override: true` on a result held by `VERIFICATION_CONTRADICTED` was refused with a message that asked for "an explicit operation and, for an existing resource, its id". That instruction is for the other holds no override lifts. For a contradicted specification or service type, the resolve result's own warning asked for the specification and service type instead.

The `HOLD_NOT_OVERRIDABLE` refusal now ends with the instruction of each hold that refuses the override, the same one that hold's warning gives:

- `VERIFICATION_CONTRADICTED`: "Re-send the request naming the specification and service type you want."
- every other hold: "Re-send the request with an explicit operation and, for an existing resource, its id."

When the holds call for both instructions, the message gives both, each one once. The refusal's `error.code` (`OVERRIDE_NOT_ALLOWED`), `reason` (`HOLD_NOT_OVERRIDABLE`) and status are unchanged, and the message still names the refusing holds. Only the closing sentence changes. ([#377](https://github.com/prageethwarnak/nlp-ms/issues/377))
