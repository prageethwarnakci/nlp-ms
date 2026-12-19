## MODIFIED Requirements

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
