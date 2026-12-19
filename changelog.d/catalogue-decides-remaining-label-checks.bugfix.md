## `resolveIntent` no longer lets three AI-written labels decide a check

Three checks in `resolveIntent` read a value the AI writes where the service owns the answer. Each now reads the service's value.

- **The location-grounding warning.** `LOCATION_NOT_GROUNDED` was skipped for an operation the AI *labelled* `read` or `destructive`. It is now skipped by the operation catalogue's class of the named operation. The label decides only for an operation the catalogue does not hold. So a `createIntent` labelled `read` gets the warning an honest create gets, and a catalogued read with another label no longer gets it.
- **The dispatch gate's scope.** The gate trusted the `inScope` the result carried. It now also needs the catalogue's `x-in-scope` for the operation. A result labelled out of scope is still withheld. Every operation in today's catalogue is in scope, so this matters only when an operator marks one out of scope. Before the fix, an AI answer claiming `inScope: true` for such an operation could come back `dispatch.ready: true`.
- **The grounding status.** An `entityConfidence.locationStatus` the AI wrote was returned to the caller whenever the deterministic path did not also resolve, and an AI `grounded` turned `LOCATION_NOT_GROUNDED` off. A value outside `grounded`/`unverified`/`absent` also made the MCP response fail its output schema. The service now removes the AI's status before the merge and logs that it did, with the value's type only. The status a caller sees is the deterministic path's, or none.

Every honest answer is unchanged. Each changed result was already withheld from dispatch with today's catalogue, and is still withheld; only its warnings now match the honest answer's. No MCP schema or REST path changed. (Issue #304)
