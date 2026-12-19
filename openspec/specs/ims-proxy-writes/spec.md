# ims-proxy-writes Specification

## Purpose
When the `/intentManagement/v5` proxy forwards a request to IC-MS or ID-MS. A write there carries the service's own credential
and skips the checks of `dispatchIntent`, so it is off unless an operator turns it on (GitHub issue #805). In per-caller mode a
write also needs the role `proxy-writer` (capability `dispatch-override-authorization`).

## Requirements

### Requirement: Writes through the IC-MS and ID-MS proxy are refused unless turned on
Unless `IMS_PROXY_WRITES_ENABLED` is `true`, `1` or `yes` (any case), the server SHALL refuse every request under
`/intentManagement/v5/` that would be sent upstream with a method other than `GET`: it SHALL answer 403 with the error code
`PROXY_WRITES_DISABLED` and SHALL send nothing to IC-MS or ID-MS. The answer SHALL be the same whether or not the upstream URL
is configured. In per-caller mode (capability `caller-authentication`) a caller without the role `proxy-writer` is refused
before the setting is read, with 403 `FORBIDDEN` (capability `dispatch-override-authorization`), whatever the setting says.

#### Scenario: A write with the setting unset
- **WHEN** an authenticated caller that no role check refuses sends `PUT`, `POST` or `DELETE` to a proxy route and `IMS_PROXY_WRITES_ENABLED` is unset
- **THEN** the answer is 403 `PROXY_WRITES_DISABLED` and IC-MS and ID-MS receive nothing

#### Scenario: A GET route asked to send PATCH
- **WHEN** a caller that no role check refuses calls a proxy `GET` route with `X-HTTP-Method-Override: PATCH` and the setting is unset
- **THEN** the answer is 403 `PROXY_WRITES_DISABLED` and nothing is sent upstream

#### Scenario: A value that does not say yes
- **WHEN** the setting is empty, `false` or an unrecognised word
- **THEN** writes are refused

#### Scenario: Turned on
- **WHEN** the setting is `true` and a caller that no role check refuses writes through the proxy
- **THEN** the request is forwarded as before, with the service credential

### Requirement: Proxy reads do not depend on the setting
A proxy `GET` without a `PATCH` override SHALL be forwarded whether or not proxy writes are turned on.

#### Scenario: A read with the setting unset
- **WHEN** a proxy `GET` route is called and the setting is unset
- **THEN** the upstream answer is returned

### Requirement: The chart turns proxy writes on only when asked
The chart SHALL set `IMS_PROXY_WRITES_ENABLED` to `true` on the server when `intent.dispatch.allowProxyWrites` is `true`, and
SHALL NOT add the variable of its own otherwise. The value SHALL default to `false`. An operator's `extraEnv` entry of that name
reaches the server, as for any server variable.

#### Scenario: Default values
- **WHEN** the chart is rendered with its default values
- **THEN** the server container has no `IMS_PROXY_WRITES_ENABLED`

#### Scenario: Turned on
- **WHEN** the chart is rendered with `intent.dispatch.allowProxyWrites=true`
- **THEN** the server container has `IMS_PROXY_WRITES_ENABLED` set to `true`

#### Scenario: Set through extraEnv
- **WHEN** `intent.dispatch.allowProxyWrites` is `false` and `extraEnv` sets `IMS_PROXY_WRITES_ENABLED` to `true`
- **THEN** the server container has `IMS_PROXY_WRITES_ENABLED` set to `true`
