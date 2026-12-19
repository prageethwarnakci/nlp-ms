## MODIFIED Requirements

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
