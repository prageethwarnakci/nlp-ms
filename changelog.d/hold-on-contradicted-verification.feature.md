## resolveIntent withholds dispatch when the deterministic reading contradicts the AI's specification or service type (issue #347)

The per-field comparison behind `verification` now decides dispatch, not just what is displayed. Before this change, an AI answer that named a
different specification or service type than the deterministic path came back dispatch-ready, with a confirmation token
and no warning. `verification` showed the field as `contradicted`, but nothing acted on it.

**Behaviour changes:**

- **Results with a contradicted specification or service type are no longer dispatch-ready.** When the deterministic path
  resolved a different `specification.specId` or `constraints.serviceType`, the result carries one warning with the new
  reason `VERIFICATION_CONTRADICTED` (`code` `VALIDATION_WARNING`, `httpStatus` 200). Its message names the contradicted
  fields and ends with " Dispatch is withheld. Re-send the request naming the specification and service type you want."
  `dispatch.ready` is `false`, no confirmation token is issued, and the signed dispatch verdict carries the hold.
- **The hold refuses `override`.** `dispatchIntent` refuses the result with `DISPATCH_NOT_READY` (`reason: HOLDS`) and, with
  `override: true`, with `OVERRIDE_NOT_ALLOWED` (`reason: HOLD_NOT_OVERRIDABLE`). Both name `VERIFICATION_CONTRADICTED`. An
  override would dispatch the AI's value as authoritative against the service's own evidence. Re-send the request instead.
- **A contradicted operation or location gets a non-gating advisory.** It carries the new reason
  `VERIFICATION_CONTRADICTED_ADVISORY` naming the field, unless `OPERATION_DIVERGENCE` or `LOCATION_DIVERGENCE` already
  reports the same disagreement. The advisory does not change `dispatch.ready` or the verdict's holds. It appears mainly when
  only the AI path resolved and the deterministic classifier read a different operation.

Both messages are fixed text and field labels: they never carry a value. The result keeps the AI's reading. `verification`
is unchanged in shape, values and presence. The hold is computed outside the step that attaches `verification`, so it still
applies when that step fails or the field is absent. Both reasons are owned by the service: a warning the AI writes with
either reason is dropped before the merge. No MCP or REST schema changes: `warnings[].reason` and the verdict's holds are
plain strings.
