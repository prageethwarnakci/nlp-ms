/**
 * Row shapes for the audit trail tables (PRD #40). Mirrors
 * migrations/001_create_resolutions_table.sql,
 * 002_create_dispatches_table.sql,
 * 003_add_dispatch_override_audit.sql and
 * 006_add_audit_caller_id.sql column-for-column.
 *
 * A JSON column (the `unknown | null` fields below) holds the value here as the caller has it, whole. What is stored is decided
 * where the row is written (toJsonbParam, audit-repository.ts): the value whole when its compact JSON text is at most
 * AUDIT_JSON_MAX_BYTES (64 KiB), otherwise the marker `{ "_truncated": true, "original_bytes": n, "sha256": "..." }` (issue #554).
 */

export interface ResolutionAuditData {
  id: string;
  request_id: string;
  session_id: string | null;
  human_expression: string;
  resolved: boolean;
  confidence: number | null;
  entity_confidence: unknown | null;
  domain_key: string | null;
  spec_id: string | null;
  spec_key: string | null;
  location_id: string | null;
  constraints: unknown | null;
  targets: unknown | null;
  operation_service: string | null;
  operation_name: string | null;
  operation_class: string | null;
  /**
   * Which path(s) produced the result, set by doIntentResolution's
   * ResolutionPathRef (src/tools/intent-resolution.ts):
   *   - 'regex': AI unavailable at config level, or a createSpecification
   *     operation — both skip the AI tool-loop call entirely.
   *   - 'regex-fallback': AI and regex ran concurrently (PRD #49), but the
   *     AI promise rejected — fell back to the regex-only result.
   *   - 'both': AI and regex both ran and settled; mergeAIandRegexResults
   *     reconciled them.
   *   - null: legacy rows written before this column existed, or unset.
   */
  resolution_path: string | null;
  dispatch_ready: boolean | null;
  request_body: unknown | null;
  warnings: unknown | null;
  errors: unknown | null;
  /** Migration 006: the caller's id, `shared-token`, or `anonymous`. NULL only in rows written before the column. */
  caller_id: string | null;
}

export interface DispatchAuditData {
  id: string;
  request_id: string;
  resolution_request_id: string | null;
  target_service: string | null;
  operation: string | null;
  http_status: number | null;
  outcome: string | null;
  downstream_id: string | null;
  downstream_response: unknown | null;
  error_detail: unknown | null;
  // Migration 003 (issue #237 Phase 1). A row written before it reads NULL in all five.
  /** The override passed the confidence and candidates checks. Says the gate was passed, not that the override changed the outcome. The writer always sets true or false. */
  override_accepted: boolean | null;
  /** The `dispatch.ready` the caller posted, by truthiness; null when the posted result carried none. */
  posted_dispatch_ready: boolean | null;
  /** The id the posted operation target names, as posted (each NUL is stored as U+FFFD); null when it names none. */
  target_id: string | null;
  /**
   * The path of the request built for the call (what was sent for a confirmed write, built from the signed body); null
   * when none was built or the built path is not a string. On a `needs_confirmation` row whose result was posted with
   * `dispatch.ready: true` the preview is built from the posted confirmation body, which nothing has verified, so the
   * path is what the caller posted (caller-asserted), not a path the service chose. Each NUL is stored as U+FFFD.
   */
  request_path: string | null;
  /** `{ supplied, catalogue }` when the supplied operationClass differs from the catalogue's (never the raw label); null otherwise. */
  operation_class_mismatch: unknown | null;
  /** Migration 006: who dispatched (the caller's id, `shared-token`, or `anonymous`). NULL only in older rows. */
  caller_id: string | null;
}
