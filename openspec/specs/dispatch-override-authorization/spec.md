# dispatch-override-authorization Specification

## Purpose
What a caller in per-caller mode (capability `caller-authentication`) needs, beside everything `dispatch-confirmation-gate`
asks, to send `override: true` or to write through the `/intentManagement/v5` proxy (GitHub issue #405).

## Requirements

### Requirement: `override: true` needs the `override-approver` role
In per-caller mode `dispatchIntent`, over REST and MCP, SHALL refuse a call with `override: true` from a caller without the role `override-approver`, including a dry run and a call whose result was already ready. The result SHALL be `status: "rejected"` with the code `OVERRIDE_NOT_ALLOWED` and a message that names the role. Nothing SHALL be sent to IC-MS or ID-MS, no confirmation token SHALL be issued, and no token or verdict SHALL be spent. The audit row SHALL have `override_accepted: false` and the caller's `caller_id`. A caller with the role SHALL be subject to every other override rule unchanged, and an accepted override's row SHALL carry that caller's `caller_id`. The role is checked on each call, so a token or verdict obtained by one caller gives another no right to override. Where another capability says that `override: true` is accepted for a result, or that a hold allows it, it speaks of the result: in per-caller mode the caller must also pass this check.

#### Scenario: A caller without the role
- **WHEN** a caller without `override-approver` posts `override: true` for a result whose holds allow an override
- **THEN** the call returns `OVERRIDE_NOT_ALLOWED`, nothing is sent, and the row has `override_accepted: false` and the caller's name

#### Scenario: A caller with the role
- **WHEN** `alice`, who has the role, posts `override: true` for the same result and confirms with the returned token
- **THEN** the write is sent once, and both rows have `override_accepted: true` and `caller_id` `alice`

#### Scenario: An approver's token does not carry the right
- **WHEN** a caller without the role posts `override: true` with a confirmation token an approver's override call returned
- **THEN** the call returns `OVERRIDE_NOT_ALLOWED` and the token is not spent

#### Scenario: An approver's token without override
- **WHEN** a caller without the role posts, without `override`, a not-ready result with the confirmation token an approver's override call returned
- **THEN** the call returns `DISPATCH_NOT_READY`, nothing is sent, and neither the token nor the verdict is spent

#### Scenario: Without override the role is not needed
- **WHEN** a caller without the role dispatches a ready result
- **THEN** it is dispatched as before

### Requirement: Writing through the IC-MS and ID-MS proxy needs the `proxy-writer` role
In per-caller mode every request under `/intentManagement/v5/` that would be sent upstream with a method other than `GET`, that is every `PUT`, `POST` and `DELETE` route and every route with `X-HTTP-Method-Override: PATCH`, SHALL be refused with 403 `FORBIDDEN` for a caller without the role `proxy-writer`, whether or not proxy writes are turned on, and nothing SHALL reach IC-MS or ID-MS. The role does not turn writes on: while they are off, a caller that has it SHALL still be refused as capability `ims-proxy-writes` requires. A forwarded write by a caller with the role SHALL be logged with the caller, the method and the route. A `GET` that is sent upstream as `GET` SHALL stay open to every authenticated caller.

#### Scenario: The override limit cannot be walked round
- **WHEN** proxy writes are on and a caller refused `override: true` sends `DELETE /intentManagement/v5/intent/{id}`
- **THEN** the response is 403 `FORBIDDEN` and IC-MS receives no request

#### Scenario: The role alone does not turn writes on
- **WHEN** proxy writes are off and a caller with `proxy-writer` sends `DELETE /intentManagement/v5/intent/{id}`
- **THEN** the response is 403 `PROXY_WRITES_DISABLED` and IC-MS receives no request

#### Scenario: A writer
- **WHEN** proxy writes are on and a caller with `proxy-writer` sends `DELETE /intentManagement/v5/intent/{id}`
- **THEN** it is forwarded and logged with the caller

#### Scenario: A patch through the override header
- **WHEN** a caller without the role sends `POST /intentManagement/v5/intent/{id}` with `X-HTTP-Method-Override: PATCH`
- **THEN** the response is 403

#### Scenario: A read route asked to patch
- **WHEN** a caller without the role sends `GET /intentManagement/v5/intent/{id}` with `X-HTTP-Method-Override: PATCH`
- **THEN** the response is 403 and IC-MS receives no request

#### Scenario: A proxy read
- **WHEN** an authenticated caller with no role sends `GET /intentManagement/v5/intent/{id}`
- **THEN** it is proxied as before
