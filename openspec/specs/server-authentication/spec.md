# server-authentication Specification

## Purpose
Who may use the server: every REST and MCP request that is not public needs a bearer token, and a server with no token
refuses them all unless authentication is explicitly switched off (GitHub issue #806). The token is the shared
`NLP_MS_AUTH_TOKEN`, or, when the server has a callers file, a named caller's own token, and the shared one only while it is
enabled; capability `caller-authentication` says how, and which role each dangerous action needs.

## Requirements

### Requirement: A server with no token refuses every request that needs authentication
While `NLP_MS_AUTH_TOKEN` is unset or empty, no callers file is set (`NLP_MS_CALLERS_FILE`; with one, the server does not
start without that token, capability `caller-authentication`), and authentication is not switched off with
`NLP_MS_AUTH_DISABLED=true`, the server SHALL answer every REST request, every MCP request and every `/intentManagement/v5/` proxy request with HTTP 401
`UNAUTHORIZED`, whatever credential it carries. It SHALL NOT read the request body first, run a tool or a route handler, or
send anything to IC-MS or ID-MS. The switch is the value `true` exactly; any other value leaves authentication on. The scenarios of this requirement are of a
server with no callers file.

#### Scenario: A REST request with no token configured
- **WHEN** neither variable is set and a client calls a REST route, with or without an `Authorization` header
- **THEN** the answer is 401 `UNAUTHORIZED` with a message that names `NLP_MS_AUTH_TOKEN`

#### Scenario: An MCP request with no token configured
- **WHEN** neither variable is set and a client posts `initialize` to the MCP endpoint
- **THEN** the answer is 401 and no session is created

#### Scenario: A proxy write with no token configured
- **WHEN** neither variable is set, proxy writes are turned on, and a client sends `DELETE /intentManagement/v5/intent/<id>`
- **THEN** the answer is 401 and IC-MS receives nothing

#### Scenario: An empty token
- **WHEN** `NLP_MS_AUTH_TOKEN` is the empty string and the switch is unset
- **THEN** every request that needs authentication is refused

#### Scenario: A switch that does not say exactly true
- **WHEN** no token is set and `NLP_MS_AUTH_DISABLED` is empty, `false`, `TRUE`, `1` or `yes`
- **THEN** every request that needs authentication is refused

### Requirement: Public routes stay public
In every state the server SHALL answer `OPTIONS` requests, `GET /healthz`, and `GET` and `HEAD` of the OpenAPI document
without a credential.

#### Scenario: Probes and the API description on a closed server
- **WHEN** neither variable is set and a client sends `GET /healthz`, `OPTIONS` and `GET /api/v1/openapi` with no credential
- **THEN** each is answered as on a server with a token

### Requirement: Authentication is switched off only explicitly, and never over a configured token
When no token is set and `NLP_MS_AUTH_DISABLED` is `true`, the server SHALL serve requests without authentication, unless
`NLP_MS_CALLERS_FILE` is set: it then does not start (capability `caller-authentication`). When
`NLP_MS_AUTH_TOKEN` is not empty, authentication SHALL stay on, whatever `NLP_MS_AUTH_DISABLED` holds. Without a callers file
the server SHALL require that token. In per-caller mode the credentials it accepts are those of capability
`caller-authentication`: a named caller's token, and `NLP_MS_AUTH_TOKEN` only while the shared token is enabled.

#### Scenario: The opt-out
- **WHEN** no token and no callers file is set, `NLP_MS_AUTH_DISABLED=true`, and a client calls a route with no credential
- **THEN** the request is served

#### Scenario: A token and the switch
- **WHEN** a token and no callers file is set, `NLP_MS_AUTH_DISABLED=true`, and a client sends no credential or a wrong one
- **THEN** the answer is 401, and the same request with the token is served

#### Scenario: A callers file and the switch
- **WHEN** per-caller mode is on and `NLP_MS_AUTH_DISABLED=true`
- **THEN** a request with no credential or an unknown one is answered 401, and the same request with a named caller's token is served

### Requirement: The log states the authentication mode at start
The server SHALL write, when it starts, one line saying which state it is in: at error level when every request that needs
authentication is refused, naming both variables; at warning level when authentication is off; at information level when a
token is required. When a token is set and the switch is `true`, it SHALL also warn that the switch is ignored. No such line
SHALL contain a token.

#### Scenario: Refusing
- **WHEN** the server starts with neither variable set
- **THEN** its log holds an error line that names `NLP_MS_AUTH_TOKEN` and `NLP_MS_AUTH_DISABLED=true`

#### Scenario: Open
- **WHEN** the server starts with no token and `NLP_MS_AUTH_DISABLED=true`
- **THEN** its log holds a warning that authentication is disabled

### Requirement: The chart switches authentication with `auth.enabled`
The chart SHALL, by default, give the server `NLP_MS_AUTH_TOKEN` from the Secret and no `NLP_MS_AUTH_DISABLED`. With
`auth.enabled: false`, which fails the render when `callerAuth.existingSecret` is set (capability
`caller-authentication`), it SHALL set `NLP_MS_AUTH_DISABLED` to `true` and SHALL NOT render its own `NLP_MS_AUTH_TOKEN` entry
from the Secret. An `NLP_MS_AUTH_TOKEN` that `extraEnv` supplies SHALL stay, and the server then requires it, since a
configured token wins over the switch. A value of `auth.enabled` that is not a boolean, and an `auth` that is not a map, SHALL
fail the render; an absent or `null` value SHALL mean `true`.

#### Scenario: Default
- **WHEN** the chart is rendered with its default values
- **THEN** the server has the token entry and no `NLP_MS_AUTH_DISABLED`

#### Scenario: Switched off
- **WHEN** the chart is rendered with `auth.enabled=false`, no `callerAuth.existingSecret` and no `extraEnv` entry that names `NLP_MS_AUTH_TOKEN`
- **THEN** the server has `NLP_MS_AUTH_DISABLED: "true"` and no `NLP_MS_AUTH_TOKEN`

#### Scenario: Switched off with a token from extraEnv
- **WHEN** the chart is rendered with `auth.enabled=false`, no `callerAuth.existingSecret`, and `extraEnv` gives `NLP_MS_AUTH_TOKEN`
- **THEN** the server has both, and requires the token

#### Scenario: A string
- **WHEN** `auth.enabled` is the string `"false"`
- **THEN** the render fails and names the value

#### Scenario: A release with no token in its Secret
- **WHEN** a release is installed with default values and the Secret has no `auth-token` key
- **THEN** the pod becomes Ready, refuses requests that need authentication, and its log says why

### Requirement: Dev setup does not start a server that refuses or opens everything by accident
`test:integration:server` SHALL refuse to start unless `NLP_MS_AUTH_TOKEN` is not empty or `NLP_MS_AUTH_DISABLED` is `true`.
`nlp.nu apply nlp-ms`, which `nlp.nu setup` runs with its default token, SHALL refuse a blank `--auth-token` before it changes
the cluster.

#### Scenario: The local server script with neither
- **WHEN** the script runs with neither variable set
- **THEN** it exits with a non-zero status, names both, and starts no server

#### Scenario: A blank token given to the cluster setup
- **WHEN** `nlp.nu apply nlp-ms --auth-token` is given an empty or whitespace-only value
- **THEN** it stops with an error before any call to the cluster
