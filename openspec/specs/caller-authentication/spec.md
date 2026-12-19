# caller-authentication Specification

## Purpose
Who the caller of the server is when an operator gives it a callers file (per-caller mode): named static tokens and their
roles, what the server refuses to start with, how each route and tool operation is classified, who the audit rows name, and
how the chart mounts the file. Without a callers file nothing changes (GitHub issues #405, #436 and #431; change
`add-per-caller-authentication`).

## Requirements

### Requirement: A callers file switches per-caller mode on
When `NLP_MS_CALLERS_FILE` names a file, the server SHALL read it once, at startup, and run in per-caller mode. The file is a JSON object `{"callers": [{"id", "tokenSha256": [..], "roles": [..]}]}`; an entry with no `roles` has none. The server SHALL NOT start, and SHALL NOT fall back to single-token mode, when the file cannot be read or parsed, holds no caller, holds an unknown key, has an `id` that does not match `^[a-z0-9][a-z0-9._-]{0,62}$`, is repeated, or is `shared-token` or `anonymous`, has a `tokenSha256` that is not a list of at least one hash, has a token hash that is not 64 hexadecimal characters, belongs to two callers, or is the hash of the shared token or of the empty string, or names a role other than `override-approver`, `knowledge-writer` or `proxy-writer`. The server SHALL also not start when `NLP_MS_CALLERS_FILE` is set and empty, when it is set and `NLP_MS_AUTH_TOKEN` is unset or empty, whatever `NLP_MS_AUTH_DISABLED` holds, when `NLP_MS_SHARED_TOKEN_ENABLED` is set to anything but `true` or `false`, when `NLP_MS_SHARED_TOKEN_ROLES`, a comma-separated list, names an unknown role, or when a shared token setting is set and `NLP_MS_CALLERS_FILE` is not. The start-up message SHALL name the rule and what broke it (the caller entry, the setting or the file), and SHALL NOT contain a hash or a token.

#### Scenario: A valid file
- **WHEN** the server starts with a file that names `alice` with one token hash and the role `override-approver`
- **THEN** it starts in per-caller mode, and a request with alice's token is served as `alice`

#### Scenario: An entry with no token hash
- **WHEN** an entry has no `tokenSha256`, or an empty list
- **THEN** the server exits at startup with a message that names the entry and the rule

#### Scenario: A misspelled role
- **WHEN** an entry has the role `override_approver`
- **THEN** the server exits at startup with a message that names the entry and the rule, and serves nothing

#### Scenario: A named token equals the shared token
- **WHEN** an entry holds the SHA-256 of the value of `NLP_MS_AUTH_TOKEN`
- **THEN** the server exits at startup, and the message contains neither the value nor the hash

#### Scenario: A callers file and no shared token
- **WHEN** `NLP_MS_CALLERS_FILE` names a valid file and `NLP_MS_AUTH_TOKEN` is unset
- **THEN** the server does not start, also with `NLP_MS_AUTH_DISABLED=true`

#### Scenario: Two hashes for a rotation
- **WHEN** an entry holds two hashes
- **THEN** each of the two tokens is served as that caller

### Requirement: In per-caller mode every request has a caller
In per-caller mode the server SHALL authenticate every request that is not public (capability `server-authentication`, "Public routes stay public"), and SHALL give each an identity with the caller's `id` as `userId` and its roles. A token SHALL be compared by its SHA-256 with every configured hash, in constant time, without stopping at the first match. When the shared token is enabled (`NLP_MS_SHARED_TOKEN_ENABLED` unset or `true`) a request with it SHALL be the caller `shared-token` with the roles in `NLP_MS_SHARED_TOKEN_ROLES`, which is empty by default; when it is `false`, the shared token SHALL be answered 401. Any other token, no token and a malformed header SHALL be answered 401, as today.

#### Scenario: No credential
- **WHEN** per-caller mode is on and a request carries no `Authorization` header
- **THEN** the response is 401

#### Scenario: The shared token is switched off
- **WHEN** `NLP_MS_SHARED_TOKEN_ENABLED` is `false` and a request carries the value of `NLP_MS_AUTH_TOKEN`
- **THEN** the response is 401

#### Scenario: The shared token has no role by default
- **WHEN** per-caller mode is on with no shared token setting, and a request with the shared token calls `version`
- **THEN** it is served, with `userId` `shared-token` and no roles

### Requirement: A callers file changed on disk is reported, not reloaded
The server SHALL log at start the number of callers and a digest of the file that reveals no token hash, and SHALL check the file at least once a minute. While its content differs from what was loaded, the server SHALL keep the loaded callers and SHALL log at `warn` that a restart is needed, naming the broken rule when the new content is not valid. The log SHALL NOT contain a token hash.

#### Scenario: A caller is removed from the Secret
- **WHEN** the mounted file changes to drop `alice`, and the server is not restarted
- **THEN** alice is still served, and a warning says the file changed and a restart applies it

### Requirement: Without a callers file the server behaves as before
Without `NLP_MS_CALLERS_FILE`, authentication SHALL be as capability `server-authentication` requires, the identity of an authenticated request SHALL be `anonymous`, and no request SHALL be refused for a role.

#### Scenario: Single-token mode
- **WHEN** only `NLP_MS_AUTH_TOKEN` is configured and a request with it ingests a document, or sends `override: true` for a hold that allows one
- **THEN** the request is handled exactly as before this capability

### Requirement: Every route and tool operation is classified
In per-caller mode the server SHALL decide from one table, for each REST route and each MCP tool and operation, whether it is public, open to any authenticated caller, or open only to a caller with a named role, and SHALL check it before the request does any work. Which requests skip authentication altogether is decided before the table is read (capability `server-authentication`, "Public routes stay public"): `OPTIONS` and `GET /healthz` never reach it, and its one public entry, the OpenAPI document, repeats that rule. A public entry SHALL be served without an identity. Otherwise a route or operation with no entry, and a request with no identity in its context, SHALL be refused. A refusal SHALL be HTTP 403 with the code `FORBIDDEN` over REST, and a tool result with `isError` over MCP, naming the role needed or, where no role would do (no entry, no identity), saying which of the two it is, and SHALL be logged at `warn` with the caller, the route or tool, and the role. MCP tool schemas and the tool list SHALL NOT differ between callers. The only exception to the refusal shape is `override: true`, whose refusal the capability `dispatch-override-authorization` defines.

#### Scenario: An unclassified route
- **WHEN** a route is registered with no table entry and an authenticated caller requests it in per-caller mode
- **THEN** the response is 403, and the handler does not run

#### Scenario: The identity is the sender's, on MCP too
- **WHEN** two callers each hold an MCP session and each calls `version`
- **THEN** each result carries its own caller's `userId`

### Requirement: Audit rows name the caller
Every `resolutions` and `dispatches` row SHALL carry `caller_id`: the caller's `id` or `shared-token`, and `anonymous` in single-token mode, also when authentication is switched off. Rows written before the column existed SHALL read `NULL`. An insert that fails because the column does not exist yet SHALL be retried once without it, within the same guarded write, so that it counts once for the circuit breaker and has one deadline, and the first such retry of a process SHALL be logged at `warn`. A caller name SHALL NOT be sent to telemetry.

#### Scenario: A dispatch is attributed
- **WHEN** `alice` resolves an intent and `bob` dispatches the result
- **THEN** the resolution row has `caller_id` `alice` and the dispatch row `bob`

#### Scenario: A write before the migration has run
- **WHEN** the insert fails with SQLSTATE `42703`
- **THEN** the row is written without `caller_id`, the call is answered as before, a warning says the migration is not applied, and the circuit breaker records a success

### Requirement: Caller tokens do not leave the authentication check
A presented token and a configured hash SHALL NOT appear in a log line, a response, an error, a trace or an AI prompt, and no caller token SHALL be sent to the plugin, to a user MCP server, to IC-MS or to ID-MS.

#### Scenario: A wrong token
- **WHEN** a request carries a token that matches no caller
- **THEN** neither the response nor the log contains it

### Requirement: The chart mounts the callers Secret only when asked
With `callerAuth.existingSecret` empty or absent the chart SHALL render as before. A `callerAuth`, `callerAuth.existingSecret` or `callerAuth.sharedToken` value of the wrong type, or a shared token role that does not exist, SHALL also fail the render; so SHALL, with a Secret named, a `callerAuth.key` that is not a non-empty string. With it set, the chart SHALL mount that key read-only and not `optional`, set `NLP_MS_CALLERS_FILE`, and read `NLP_MS_AUTH_TOKEN` from a key that is not `optional`. The render SHALL fail when `callerAuth.sharedToken` is changed without `callerAuth.existingSecret`, and, with it set, when `auth.enabled` is `false` or `extraEnv` defines `NLP_MS_AUTH_TOKEN`, `NLP_MS_CALLERS_FILE`, `NLP_MS_SHARED_TOKEN_ENABLED` or `NLP_MS_SHARED_TOKEN_ROLES`.

#### Scenario: An upgrade that keeps old values
- **WHEN** a release is upgraded with `--reuse-values` and has no `callerAuth` values
- **THEN** the server pod renders as before

#### Scenario: The shared token key is missing
- **WHEN** `callerAuth.existingSecret` is set and the chart's Secret has no `auth-token` key
- **THEN** the new server pod does not start, rather than run without it

#### Scenario: Authentication switched off beside a callers Secret
- **WHEN** `callerAuth.existingSecret` is set and `auth.enabled` is `false`
- **THEN** the render fails

#### Scenario: An extraEnv entry would replace the shared token
- **WHEN** `callerAuth.existingSecret` is set and `extraEnv` defines `NLP_MS_AUTH_TOKEN`
- **THEN** the render fails
