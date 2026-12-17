## Quote Every String Value the Helm Chart Interpolates

The chart now renders every string it takes from a value with `| quote`, instead of leaving about 70 of them as bare YAML. The fields include `secrets.name`, every `secrets.*.keyName`, `mcpServers.*.auth.*.existingSecret.{name,key}`, `postgres.external.existingSecretName`, the image repository, tag and pull policy, `fullnameOverride` and `nameOverride`, `serviceAccount.name`, `corporateCa.key` and `configMapName`, the ingress and Gateway names, hosts and timeouts, the `postgres.*` image, size, database and owner, and the plugin and `knowledgeSync` names and secret references. Before, a value with a newline was parsed as more YAML: the #406 audit rendered one that appended `POSTGRES_HOST: ""` and `MCP_STATELESS_FALLBACK: "false"` after the chart's own env entries, which would undo the single-replica guard's protections above one replica. The plugin ports and `postgres.instances` are checked to be whole numbers (#488) instead, so they stay unquoted numbers.

The values are not changed, and the chart takes the same values as before. The default render is not byte-identical: 76 of its lines gain quotes (names, the label `app.kubernetes.io/name`, `imagePullPolicy`, and a few more), and nothing else differs. Parsed as YAML, the default render and eight other value sets are identical to the previous render. `helm upgrade` keeps the Deployment selector, which has the same value.

A new Helm unit test (`tests/unit/helm/quote-string-values.test.ts`) renders a multi-line value for each field and checks that it adds no document, env entry or key and comes back unchanged as one string.

A missing image tag or repository renders as before the quoting (`ghcr.io/x/plugin:`, not `ghcr.io/x/plugin:<nil>`): all image lines share one helper, `nlp-ms.imageRef`.

### Known limitations

- An empty value in a string field with no `if` guard now renders `""` where it used to render YAML null. Examples are `postgres.external.existingSecretName` with an external Postgres host set, `ingress.host` and `corporateCa.key`. Kubernetes reads null and `""` the same in these fields, so the cluster does not change, but the rendered YAML is not identical to the old render for such a value set.
- `postgres.instances` and the plugin `port` are not quoted: they are written as numbers. #488 makes the chart fail the render with a message, naming the value, when either is not a whole number in range (`abc`, `2.7`, `8080.5`, `0`, `70000`), so a bad value no longer renders as `0` or is cut down to its integer part.
