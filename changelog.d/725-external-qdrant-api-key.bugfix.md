## The API Key of an External Qdrant Now Reaches the Plugin

`qdrant.external.apiKey` was read by no template, so a key-protected external Qdrant could not be configured through the chart: the `agentic-tools` plugin connected without the key and Qdrant answered `Unauthorized`.

The chart now gives the plugin `QDRANT_API_KEY` through a `secretKeyRef`, never as a literal env value. A value in `qdrant.external.apiKey` goes into the release's `<fullname>-env-credentials` Secret, and a changed value rolls the plugin. The new `qdrant.external.existingSecret` (`name`, `key`) names a Secret of your own instead; setting both fails the render.

A release that already sets `qdrant.external.apiKey` with `qdrant.enabled=false` starts sending the key on its next upgrade. If you supply `QDRANT_API_KEY` to the plugin yourself, `plugins.agentic-tools.env` still wins, but `plugins.agentic-tools.envFrom` does not, so empty `qdrant.external.apiKey` in that case. See GitHub issue #725.
