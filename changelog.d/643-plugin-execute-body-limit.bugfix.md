## The Plugin Limits the Body of `POST /execute` (#643)

The `agentic-tools` plugin read the whole body of `POST /execute` into memory, however large, so one caller with a valid token could exhaust the pod's memory and stop the vector and kubectl tools for everyone.

A body over the limit is now answered **413** with `Connection: close`, from its `Content-Length` before any of it is read, or as soon as the bytes read cross the limit. The limit is `AGENTIC_TOOLS_MAX_BODY_BYTES`. The chart sets it to `6 × knowledge.validation.maxContentLength + 2 MiB`, never below 65,011,712 bytes, so the largest knowledge ingest the server accepts still fits. A `plugins.agentic-tools.env` entry of that name replaces the chart's.

The KB sync applies no content limit, so a synced file of about 60 MB or more now fails with `Document chunking failed`, keeping its stored version; raise the variable, and the plugin's memory limit, to sync files that large.
