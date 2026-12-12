## Dispatch: bounded request path in the audit row and log, no trailing `.` in an AI target id, `target.id` counts as an id

Three gaps left after #284 (GitHub issue #295):

- The dispatch audit row's `request_path` and the `Executing dispatch request` log entry now carry at most 1280 characters of the
  request path, cut and never otherwise changed, as `target_id` carries at most 128 characters of the id. Every path whose id is
  at most 128 characters is still recorded whole. The request that is sent, and the `request` returned to the caller, keep the
  whole path.
- `resolveIntent` no longer keeps an AI-written target id that ends in `.` (`int-123.` copied from "cancel intent int-123."). A `.`
  inside an id (`ispec.v1`) is kept. This matches the deterministic extractor since #284.
- A `resolveIntent` result whose target names its id under `id` is no longer answered with `TARGET_ID_REQUIRED`: the check now
  reads the target the way the dispatcher does. Such a result is held exactly as the same id under `intentId` is, and is never
  dispatch-ready. `dispatchIntent`'s MCP schema still has no `id` in `operation.target`, so an MCP client should name the id under
  `intentId`, `draftId` or `specId`.

No MCP schema, REST path or audit-table schema changed.
