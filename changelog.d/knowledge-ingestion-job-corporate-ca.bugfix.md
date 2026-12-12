## Fix Corporate Proxy CA Trust in the Knowledge Ingestion Job

`POST /api/v1/knowledge` (REST ingest) could fail on a network behind a TLS-intercepting corporate proxy with `self-signed certificate in certificate chain` calling the embeddings API, then hang for up to 10 minutes waiting on a Job that never completed.

The on-demand knowledge-ingestion Job is a hand-built Kubernetes manifest constructed at request time, not a Helm-templated resource, so it never inherited the server pod's corporate-CA trust configuration (`corporateCa.*`). It now receives the same ConfigMap mount and `NODE_EXTRA_CA_CERTS` wiring as every other corporate-CA-aware pod in this chart. No-op when `corporateCa.configMapName` isn't set.
