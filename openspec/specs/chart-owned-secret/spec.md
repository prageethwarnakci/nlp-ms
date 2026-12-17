# chart-owned-secret Specification

## Purpose
Defines what the Helm chart writes into the Secret it owns, the one it renders when at least one `secrets.*` credential value is supplied, and what `helm upgrade` and `helm rollback` then do to that Secret's keys.

## Requirements

### Requirement: The chart-owned Secret is written as data
When the chart renders its Secret, it SHALL write every supplied credential under `data`, base64-encoded from the bytes of the value's text, under the key name the values give it, and SHALL render no `stringData`. It SHALL render no key for a credential that is not supplied, and no Secret when none is.

#### Scenario: Several credentials
- **WHEN** the chart is rendered with several credential values
- **THEN** the Secret has one `data` entry for each, whose decoded value equals the supplied text, and no `stringData`

#### Scenario: A value that Helm reads as a number
- **WHEN** a credential is given as `--set secrets.auth.token=1234567890123`
- **THEN** the render succeeds and the decoded value is `1234567890123`

#### Scenario: No credential
- **WHEN** no `secrets.*` credential value is supplied
- **THEN** the chart renders no Secret

### Requirement: A credential removed from the values leaves the Secret
An upgrade or a rollback from a revision that wrote the Secret as `data` SHALL remove from the live Secret each key that the earlier revision listed and the new one does not. It SHALL keep a key the chart never rendered.

#### Scenario: An upgrade without a credential
- **WHEN** a release whose Secret was written as `data` is upgraded without one of its credentials
- **THEN** that key is gone from the live Secret and every other key is unchanged, one added by hand included

#### Scenario: A rollback
- **WHEN** a release is rolled back to a revision whose manifest does not list a key that the current one does
- **THEN** that key is gone from the live Secret

### Requirement: The first upgrade to data removes nothing that was left behind
An upgrade from a revision written with `stringData` that still supplies at least one credential removes no key, neither one left by an earlier revision nor one dropped by that upgrade. The deployment guide SHALL state this, SHALL state that an upgrade leaving no credential deletes the whole Secret, and SHALL give the commands that list the Secret's keys, remove one and restart the server.

#### Scenario: Stale keys at the first upgrade
- **WHEN** a release written with `stringData` is upgraded to this chart without a credential it had, with another credential still supplied
- **THEN** the key stays in the live Secret until it is removed with `kubectl`

#### Scenario: No credential left at the first upgrade
- **WHEN** a release written with `stringData` is upgraded to this chart with no credential value
- **THEN** Helm deletes the Secret, keys added by hand included
