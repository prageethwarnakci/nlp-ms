## MODIFIED Requirements

### Requirement: Any other Job from the plugin's account is refused
The cluster SHALL refuse a create or an update of a `batch` Job by the plugin's ServiceAccount, in any namespace, unless the Job has the shape of the release's knowledge ingestion Job. A field, env entry, volume, volume mount, label or annotation on the pod that the ingestion Job does not have and Kubernetes does not add by itself SHALL make the Job refused.

#### Scenario: Another ServiceAccount
- **WHEN** the account creates a Job whose pod runs as another ServiceAccount, or names none
- **THEN** the create is refused

#### Scenario: A mounted Secret or ConfigMap
- **WHEN** the account creates a Job that mounts a Secret, or a ConfigMap other than the configured corporate CA and, with plugin TLS on, the configured plugin CA bundle, or loads one with `envFrom`
- **THEN** the create is refused

#### Scenario: A Secret key the Job does not use
- **WHEN** the account creates a Job with a `secretKeyRef` to another Secret or key, or under another env name
- **THEN** the create is refused

#### Scenario: Env that redirects or expands credentials
- **WHEN** the account creates a Job that changes an endpoint value, adds a variable such as `NODE_OPTIONS`, repeats a name, or reorders entries so that caller text follows a Secret-backed entry
- **THEN** the create is refused

#### Scenario: A literal entry that expands an earlier Secret-backed one
- **WHEN** the account creates a Job with a literal key entry in which Kubernetes would read a reference `$(NAME)` (`$$$(NAME)` included) to an entry before it that the release reads from a Secret
- **THEN** the create is refused, and the message names the literal entry

#### Scenario: Another credential as the plugin token
- **WHEN** the account creates a Job whose plugins configuration names another variable as the plugin token, or whose token entry reads another Secret key, is missing, or is present with plugin authentication off
- **THEN** the create is refused

#### Scenario: Other code in the pod
- **WHEN** the account creates a Job with another image, command, arguments or working directory, a second container, an init container, a lifecycle hook or a probe
- **THEN** the create is refused

#### Scenario: A token or host access
- **WHEN** the account creates a Job that mounts a ServiceAccount token, is privileged, uses a host path or a host namespace, or loosens the security context
- **THEN** the create is refused

#### Scenario: Labels that capture traffic
- **WHEN** the account creates a Job whose pod has a label that a Service of the release selects
- **THEN** the create is refused
