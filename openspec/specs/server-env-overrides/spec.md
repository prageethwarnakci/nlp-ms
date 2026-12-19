# server-env-overrides Specification

## Purpose
What `extraEnv` does to a variable the chart sets on the server, and how a release from an earlier chart upgrades.

## Requirements

### Requirement: The server Deployment lists each env name once
The chart SHALL render the server container's `env` with each name at most once. An `extraEnv` entry SHALL replace the chart's entry of the same name, and of the `extraEnv` entries of one name the last SHALL be the one rendered under it. With no name repeated, the list SHALL be the chart's entries followed by `extraEnv`. The exception: with `callerAuth.existingSecret` set, an `extraEnv` entry named `NLP_MS_AUTH_TOKEN`, `NLP_MS_CALLERS_FILE`, `NLP_MS_SHARED_TOKEN_ENABLED` or `NLP_MS_SHARED_TOKEN_ROLES` replaces nothing and the render fails (capability `caller-authentication`, "The chart mounts the callers Secret only when asked").

#### Scenario: Override of a literal
- **WHEN** `extraEnv` gives a literal or a required reference for a variable the chart sets
- **THEN** that entry is the only one of the name, and nothing keeps the chart's value

#### Scenario: Override of every variable
- **WHEN** there is no callers Secret and `extraEnv` names every variable the chart sets
- **THEN** each is listed once

### Requirement: A missing optional reference leaves the server the chart's value
Where the entry rendered under a name is a reference with `optional: true`, the server process SHALL get the referenced value when it exists and otherwise the value of the entry it replaced. A literal it replaced, the chart's or an earlier `extraEnv` entry's, SHALL reach the pod through the Secret `<fullname>-env-defaults`, and SHALL NOT be written to a ConfigMap; a reference it replaced SHALL be set as `NLP_MS_FALLBACK_<NAME>` and applied before the server starts, which SHALL NOT see that name.

#### Scenario: Missing reference over a literal
- **WHEN** the referenced object is missing and the chart gives the variable a literal
- **THEN** the server process has the chart's literal

#### Scenario: Missing reference over a Secret reference
- **WHEN** the referenced object is missing and the chart reads the variable from a Secret
- **THEN** the server process has the value from the chart's Secret

#### Scenario: Present reference
- **WHEN** the referenced object exists
- **THEN** the server process has its value

### Requirement: What the chart cannot express is refused
The render SHALL fail, naming the variable or entry, when one name has more than one `optional` entry over an earlier value; when a non-literal fallback is needed for a name a shell cannot assign; when an `extraEnv` name starts with `NLP_MS_FALLBACK_` while a fallback is kept; or when an entry other than the one that replaces a name expands a `$(NAME)` of a value kept as a fallback. An entry that replaces a name and extends its earlier value with `$(NAME)` SHALL still receive that value. An entry that expands `$(NAME)` of a name `extraEnv` lists more than once, and is the last entry for its own name, SHALL see the value it saw before the change, or the render SHALL fail: the value kept for the name SHALL be the one every such entry saw, with no optional reference between, and a name such an entry saw as unset SHALL have none kept. A value of the chart's own that expands a replaced name SHALL see the value it saw before the change, or the render SHALL fail; a chart entry that `extraEnv` replaces SHALL NOT be refused for what it expands. A value kept as the fallback for an `optional` reference SHALL NOT expand `$(NAME)`, or the render SHALL fail naming the variables it expands.

#### Scenario: A fallback name used by the operator
- **WHEN** `extraEnv` has an entry named `NLP_MS_FALLBACK_<NAME>` and an optional reference over a Secret-backed `<NAME>`, in either order
- **THEN** the render fails and names the entry

#### Scenario: Extending a Secret-backed value
- **WHEN** there is no callers Secret and `extraEnv` gives `NLP_MS_AUTH_TOKEN` the literal `$(NLP_MS_AUTH_TOKEN)-suffix`
- **THEN** the server process has the chart's token followed by `-suffix`, and no `NLP_MS_FALLBACK_` variable

#### Scenario: An expansion listed before the value it would now see
- **WHEN** `extraEnv` lists an entry `COPY` with `$(SETTING)`, then a literal for `SETTING`, then an optional reference for `SETTING`
- **THEN** the render fails and names `COPY`, since the kept literal would reach it where it saw `SETTING` unset

#### Scenario: An expansion listed between the literal and the optional reference
- **WHEN** an entry expanding `$(SETTING)` is listed after the literal and before the optional reference
- **THEN** it receives the literal, as before

#### Scenario: Two optional references
- **WHEN** `extraEnv` lists two optional references for a variable the chart sets
- **THEN** the render fails and names the variable

### Requirement: A release that lists a name twice upgrades
`helm upgrade` from a release of an earlier chart, whose server Deployment lists a name twice or whose stored manifest does, SHALL succeed without `--force` and SHALL leave every variable with the value the new values give it. The server container SHALL be named `server`.

#### Scenario: Override given at install
- **WHEN** the release was installed with the override and is upgraded
- **THEN** the upgrade succeeds and the override is in effect

#### Scenario: Override removed in the same upgrade
- **WHEN** the upgrade also removes the override
- **THEN** the chart's entry is there

#### Scenario: Rollback
- **WHEN** the upgraded release is rolled back and upgraded again
- **THEN** both are accepted
