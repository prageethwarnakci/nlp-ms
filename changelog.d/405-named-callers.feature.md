## Named Callers: a Token per Person or Program

You can now give each caller its own token, listed by its SHA-256 in a callers file (chart value `callerAuth.existingSecret`, or `NLP_MS_CALLERS_FILE` outside the chart). `GET /api/v1/version` reports who is calling, and the audit rows of resolutions and dispatches record `caller_id` (database migration 006). Nothing changes until you configure it, and the shared token keeps working beside the named ones.

A caller can be given `override-approver`, `knowledge-writer` or `proxy-writer`, which limit `override: true`, changes to the knowledge base and proxy writes (see the breaking changes for #405 and #431). See "Named callers" on the authentication page. Part of #405.
