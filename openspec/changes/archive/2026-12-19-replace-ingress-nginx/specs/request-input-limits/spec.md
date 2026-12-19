## MODIFIED Requirements

### Requirement: The chart's ingress body limit follows the server's body cap
The chart SHALL pass `knowledge.validation.minContentLength` and `maxContentLength` to the server so that the server receives the configured number. An integral value SHALL be rendered as a plain decimal integer, never in exponent form. Any other value SHALL be passed as its string form, and the server's own fallback SHALL then apply as today.

When the chart's ingress is enabled, the rendered Ingress SHALL carry `nginx.ingress.kubernetes.io/proxy-body-size` equal to the server's body cap, in bytes: `6 × M + 1,048,576`.
- **M** is the content maximum the server ends up using for those values, under the server's own rules:
  - a value that is not a positive integer takes its default (minimum 50, maximum 10,485,760);
  - a maximum that is not above the minimum takes the default maximum.
- **Bound:** an effective maximum above 1,000,000,000,000 SHALL fail rendering with a message naming the value. This holds whether the annotation is derived or overridden.
- **Override:** a value the operator sets explicitly for that annotation, in `ingress.annotations` or in the chart's global `annotations`, SHALL be rendered instead. A `null` or empty value counts as not set.
- **Documentation:** the chart's values SHALL state how the ingress limit relates to `knowledge.validation.maxContentLength`.
- **Enforcement:** the annotation asks the controller for that limit. Whether the edge enforces it depends on the controller; the server's own cap applies in every case.

#### Scenario: Default values
- **WHEN** the chart is rendered with the ingress enabled and default values
- **THEN** the Ingress's `proxy-body-size` annotation is `63963136`, and `KNOWLEDGE_CONTENT_MAX_LENGTH` is `"10485760"`

#### Scenario: A raised content limit raises the ingress limit
- **WHEN** a values file sets `knowledge.validation.maxContentLength: 20000000`
- **THEN** the annotation is `121048576`, and `KNOWLEDGE_CONTENT_MAX_LENGTH` is `"20000000"`

#### Scenario: A maximum the server ignores gives the default ingress limit
- **WHEN** `maxContentLength` is not above `minContentLength`, or is `"10m"`, `0`, negative or fractional
- **THEN** the annotation is `63963136`, the cap the server uses with its default maximum

#### Scenario: An absurd maximum fails rendering
- **WHEN** `maxContentLength` is `2000000000000`
- **THEN** rendering fails with a message naming the value

#### Scenario: An explicit annotation wins
- **WHEN** `ingress.annotations` sets `nginx.ingress.kubernetes.io/proxy-body-size: "100m"`
- **THEN** the rendered annotation is `100m`

#### Scenario: A null override gives the derived value
- **WHEN** `ingress.annotations` sets `nginx.ingress.kubernetes.io/proxy-body-size: null`
- **THEN** the annotation is the derived value, not `null`

#### Scenario: A maximum-size ingest reaches the server through the ingress
- **WHEN** a REST ingest with content of exactly the maximum length is sent through the chart's ingress
- **THEN** the server, not the ingress controller, answers it

#### Scenario: One character over the maximum through the ingress
- **WHEN** a REST ingest with content one character over the maximum is sent through the chart's ingress
- **THEN** the server answers 400 `INVALID_CONTENT`, not the controller's 413

#### Scenario: A body of exactly the server's cap passes the ingress
- **WHEN** a REST ingest body of exactly the server's cap in bytes, with content written as `\uXXXX` escapes, is sent through the chart's ingress
- **THEN** the server, not the ingress controller, answers it; the same body one byte longer is answered 413, by the edge or by the server
