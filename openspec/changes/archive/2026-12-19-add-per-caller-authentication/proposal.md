## Why

Every client of nlp-ms holds the same bearer token, so the server cannot tell one caller from another and nothing can depend on who is calling. Three issues wait on this:

- **#405**: any token holder can send `override: true` to `dispatchIntent`; it should be limited to an elevated identity, and the audit row should name who did it.
- **#436** (what is left of it): an MCP session id has no owner, also across replicas.
- **#431** (what is left of it): the authority to write the knowledge base, which holds the specification catalogue that dispatch trusts, is the same authority as dispatch.

The owner asked for this design on 2026-12-19 (comment on #405) and accepted all nine recommendations the same day (comment on PR #807); `design.md`, "Decisions the owner made", lists them. It is a design only: no code yet.

Two gaps found while designing were fixed on their own first: the `/intentManagement/v5/*` proxy now refuses writes unless the operator turns them on (#805), and a server with no token now refuses every request (#806).

## What Changes

The accepted options, described in `design.md` and in the delta specs. All of it is **off until a callers file is configured**; without one, the server behaves as today.

- **Named callers.** A Secret holds a file that lists each caller's name, the SHA-256 of its token and its roles. No identity provider and no new dependency.
- **Three roles, only on the actions that need restricting**: `override-approver` (`override: true`), `knowledge-writer` (change the knowledge base), `proxy-writer` (write through the `/intentManagement/v5/*` proxy, where the operator has also turned proxy writes on). Every authenticated caller can still read, resolve and dispatch.
- **The shared token keeps working** as the caller `shared-token`, with no role unless the operator gives it one, and can be switched off.
- **Every audit row names the caller** (`caller_id` on `resolutions` and `dispatches`).
- **MCP session ids are bound to their caller**, with a signature any replica can check.
- **REST and MCP** are authorised from one table; a route or tool operation that is not in it is refused.

Not proposed: an OAuth/OIDC flow (described as the next step, not built), per-end-user identity behind a web UI, forwarding the caller to the plugin, IC-MS or ID-MS, and any change to the plugin's two tokens or its TLS.

## Capabilities

### New Capabilities

- `caller-authentication`: the callers file, the caller's identity and roles, the shared token beside them, the authorisation table and the caller on the audit rows.
- `dispatch-override-authorization`: who may send `override: true`, and who may write through the IC-MS/ID-MS proxy (#405).
- `knowledge-write-authorization`: who may change the knowledge base (#431).

### Modified Capabilities

- `mcp-session-handling`: in per-caller mode a session belongs to the caller that initialized it (#436).
- `server-horizontal-scaling`: the stateless fallback serves a session id only for the caller it was issued to.
- `ims-proxy-writes`: in per-caller mode the role is asked for as well as the setting.
- `server-authentication`: in per-caller mode the server needs the shared token configured, so authentication cannot be switched off, and it accepts named callers' tokens.

## Impact

- `src/interfaces/` (authentication, request context, a new authorisation table, MCP session handling, REST dispatch), `src/tools/dispatch-intent.ts`, `src/db/` (audit columns), `migrations/006_*`.
- `charts/`: values for the callers Secret and the shared token, and render refusals.
- REST and MCP: new refusals (`FORBIDDEN`, `OVERRIDE_NOT_ALLOWED`) in per-caller mode only; audit responses gain `caller_id`. No MCP tool schema and no REST path changes.
- No new runtime dependency. One forward-only, additive database migration.
- IC-MS and ID-MS see the same requests with the same service credentials.
