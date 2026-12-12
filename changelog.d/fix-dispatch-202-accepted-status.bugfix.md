## Fix dispatchIntent Misreporting Successful Async Deletes as needs_renegotiation

`dispatchIntent`'s HTTP-status-to-outcome mapping (`interpretResponse` in `src/clients/intent-management-client.ts`) only treated `200`/`201`/`204` as a successful dispatch. IC-MS's real `deleteIntent` response is `202 Accepted` (an async accept — `lifecycleStatus: "Terminated"` in the body, not yet a synchronous `204`), which fell through to the `default` case and was reported back as `status: "needs_renegotiation"` with reason `"Unexpected status: 202"` — even though the intent was actually terminated.

`202` is now mapped to `dispatched`, matching IC-MS's documented and observed behavior. The `deleteIntent` OpenAPI catalogue entry (`catalogue/intent-operations.openapi.yaml`) now documents both `202` (IC-MS's actual async response) and `204` (sync) as valid termination responses.
