## TLS between the agentic-tools plugin and its callers

Set `plugins.agentic-tools.tls.enabled=true`, name a Secret with the plugin's certificate (`tls.secretName`) and a ConfigMap with your CA certificate (`tls.caBundle.configMapName`), and the plugin serves HTTPS only. The server, the KB sync and KB reconcile CronJobs and the ingest Jobs verify it against that bundle before they send their token, with no fallback to HTTP. A renewed certificate is picked up without a restart. Before this, every caller sent its bearer token to the plugin over plaintext HTTP.

TLS is off by default, and a release that leaves it off renders as before. Switching it on also needs new plugin tokens under new Secret key names in the same upgrade, and calls can fail while that upgrade rolls out: follow [TLS between the plugin and its callers](docs/ai-engine/setup/deployment.md#tls-between-the-plugin-and-its-callers).

(GitHub #646)
