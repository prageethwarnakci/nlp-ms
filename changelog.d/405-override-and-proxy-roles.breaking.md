## Breaking: With Named Callers, `override: true` and Proxy Writes Need a Role

Where a callers file is configured, `dispatchIntent` with `override: true` is refused (`OVERRIDE_NOT_ALLOWED`) for a caller without the role `override-approver`, over REST and MCP, dry runs included. Every write through the `/intentManagement/v5/*` proxy, a `GET` sent with `X-HTTP-Method-Override: PATCH` included, is refused with 403 `FORBIDDEN` for a caller without the role `proxy-writer`. The role does not turn proxy writes on: they still need `intent.dispatch.allowProxyWrites`.

**Upgrading a release with named callers:** the two limits apply with no change of values. Give the roles to the callers that need them first, the caller `shared-token` included (`callerAuth.sharedToken.roles`).

**A single-token deployment is unrestricted and behaves as before:** without a callers file, every holder of the token can override and, where proxy writes are on, write through the proxy. See "What each role allows" on the authentication page. Closes #405.
