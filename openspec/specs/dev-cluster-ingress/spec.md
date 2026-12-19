# dev-cluster-ingress Specification

## Purpose
Which ingress controller the repository's own Kind clusters run since ingress-nginx was retired, how it is installed, and what it must keep doing for the chart's unchanged `Ingress`: waits, body limits and user info in a request-target.

## Requirements

### Requirement: The repository installs one pinned, maintained ingress controller
`./nlp.nu apply ingress nginx --provider kind` (which `./nlp.nu setup` runs) and the integration runner SHALL install the Traefik Helm chart at the same exact version, with its ingress-nginx provider enabled, and SHALL create an `IngressClass` named `nginx` whose controller is `k8s.io/ingress-nginx`. Nothing in the repository SHALL install ingress-nginx.

#### Scenario: The two installers agree
- **WHEN** either installer installs the controller
- **THEN** it installs the same chart version, and the `IngressClass` `nginx` exists

#### Scenario: A cluster that already runs ingress-nginx
- **WHEN** `./nlp.nu apply ingress nginx --provider kind` runs on a cluster that runs the ingress-nginx controller
- **THEN** it fails, names that controller and changes nothing

### Requirement: The chart's Ingress is served unchanged on the repository's clusters
The repository's clusters SHALL serve the Ingress the chart renders with its default annotations, without any chart value that exists only for the controller.

#### Scenario: The server is reached
- **WHEN** the chart is installed with the ingress enabled and a request is sent to the ingress host
- **THEN** the server answers it

#### Scenario: A long silent reply
- **WHEN** the server sends nothing for longer than 60 seconds and then answers
- **THEN** the client receives the answer

#### Scenario: A body one byte over the server's cap
- **WHEN** a request body one byte over the server's cap is sent through the ingress
- **THEN** the client receives a 413

#### Scenario: A request body that takes longer than a minute to arrive
- **WHEN** a client takes more than 60 seconds to send a request body
- **THEN** the controller does not close the connection for that reason

### Requirement: User info in a request-target stays out of the server's log
No server log line or trace SHALL contain user info a client sends in a request-target through the ingress, including when the controller forwards it as part of the path. A path that holds a literal `@` SHALL be recorded as the unparseable-URL placeholder, whatever its prefix.

#### Scenario: A scheme-relative target with a password
- **WHEN** a client sends `//user:secret@host/path` through the ingress with a body that is not JSON
- **THEN** no log line or trace of the server holds `secret`

#### Scenario: A user name alone
- **WHEN** a client sends `//secret@host/path` or `/\secret@host/path` through the ingress
- **THEN** no log line or trace of the server holds `secret`

#### Scenario: An encoded or split credential
- **WHEN** a client sends `//user%3Asecret@host/path` or `//user:sec/ret@host/path` through the ingress
- **THEN** no log line or trace of the server holds the credential's text

#### Scenario: A credential behind a segment that looks like an API prefix
- **WHEN** a client sends `//api/secret@host/path` through the ingress
- **THEN** no log line or trace of the server holds `secret`

#### Scenario: A path without a literal at sign
- **WHEN** a path holds no literal `@`, including one that holds `%40`
- **THEN** it is recorded as it is today

### Requirement: Operators are told what the ingress-nginx retirement means
The deployment guide SHALL state that ingress-nginx is retired and no longer tested by the repository, and SHALL state what differs on the tested controller: the edge does not enforce the chart's body limit, the request read timeout needs raising, and a controller that does not read `nginx.ingress.kubernetes.io/*` annotations applies its own limits.

#### Scenario: An operator reads the guide
- **WHEN** an operator looks up how to expose the server
- **THEN** the guide names the retirement and the three differences
