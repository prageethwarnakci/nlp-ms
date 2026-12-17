## Signed dispatch verdict, refused overrides, and single-use expiring confirmation tokens (issue #237 Phase 2)

`resolveIntent` now signs a dispatch verdict into each result, as `dispatch.verdict`: whether the result is ready, every
reason it is held back and which of those an override cannot lift, bound to the operation, the target ids and a digest of
the request body, with an issue time. `dispatch.verdict` is a new, optional string in `resolveIntent`'s output schema, and
so in `dispatchIntent`'s `resolveResult` input (an additive MCP schema change). `dispatchIntent` takes readiness and the
holds only from a verdict that verifies, has not expired and matches the posted request. Editing `dispatch.ready` or the
`warnings` of a result no longer changes what is dispatched.

**Breaking changes:**

- A result without a valid verdict is not dispatch-ready: a plain dispatch is refused with `DISPATCH_NOT_READY` (`reason`
  `VERDICT_MISSING`, `VERDICT_INVALID` or `VERDICT_EXPIRED`), and an override with `OVERRIDE_NOT_ALLOWED`. A verdict for another
  operation, target or body is refused with `CONFIRMATION_MISMATCH`, or, with `override: true`, with `OVERRIDE_NOT_ALLOWED`
  (`reason: VERDICT_MISMATCH`). Results from before the upgrade, and hand-built results,
  must be resolved again. A dry run is unchanged.
- `override: true` is refused (`OVERRIDE_NOT_ALLOWED`, `reason: HOLD_NOT_OVERRIDABLE`) for every hold whose warning does not
  offer it: `AI_ONLY_UNCORROBORATED`, `OPERATION_DIVERGENCE` against a concrete deterministic operation, an unresolved,
  refinement-needing or ambiguous result, and the structural holds (operation missing, ambiguous, undetermined, not in the
  catalogue, out of scope or with a class mismatch; target id missing or unusable). It stays accepted for an inferred
  operation and for the gating warnings whose text offers it. One rule decides the warning text and the check.
- Confirmation tokens are now `v3.<issued-at>.<nonce>.<mac>` (`v3` since issue #350, which also moved the verdict to `v2`). A token expires 15 minutes after it is issued
  (`DISPATCH_TOKEN_TTL_SECONDS`, 1 to 86400, set through the chart's `extraEnv`), is refused with `TOKEN_EXPIRED` after that,
  and is spent by the first real dispatch it confirms (`TOKEN_ALREADY_USED` afterwards). That dispatch also spends the
  result's verdict: another token for the same resolve result, the resolve's own or a bootstrap one, is refused with
  `VERDICT_ALREADY_USED`, and no bootstrap token is issued for it, so one resolve result sends at most one write. A token
  issued before the upgrade is refused with `INVALID_TOKEN`. A dry run and a `CONFIRMATION_MISMATCH` spend neither; a
  downstream failure spends both.
- **A deployment without `DISPATCH_TOKEN_SECRET` can no longer dispatch anything, reads included.** The chart marks that
  secret key `optional: true`, so such a deployment starts. Before this change, it could still dispatch reads, which need
  no confirmation token; writes already needed the secret. Now `resolveIntent` signs no verdict without the secret (it logs
  one warning per result), and `dispatchIntent` refuses every dispatch with `DISPATCH_NOT_READY` (`reason: VERDICT_MISSING`). Set
  the secret before upgrading.

A verified ready write posted without its confirmation body now gets a bootstrap token on its `needs_confirmation` preview.
Where spent tokens and verdicts are kept is issue #350's change (`350-shared-spent-nonce-store.bugfix.md`): in the audit
Postgres when one is configured, shared by every replica and kept across restarts, and in process memory otherwise.
