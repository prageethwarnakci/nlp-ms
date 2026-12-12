## User Info in a Request URL No Longer Reaches the Logs or the MCP Trace Span

**Credentials in a request URL were logged.** A request whose target is in absolute form with user info, such as `POST http://user:secret@host/api/v1/knowledge`, kept `user:secret` in the server's log lines and in the name of its MCP trace span.
- **Where:** five log lines recorded the request URL with only its query string redacted. Two are warnings, logged at the default level: `Request body too large` (a 413) and `Request body is not valid JSON` (a 400). The other three are debug lines. The `MCP <url>` span name carried the raw URL, user info and query string included, to the tracing backend.
- **Cause:** the helper that cleans a request URL for logging removed only the query string. Node passes an absolute-form request-target to the server unchanged, and the router serves it on its path.

**Now a request URL is logged without its authority.**
- **The usual request**, `/path?query`, is logged as before: the path, with `?<redacted>` in place of any query string.
- **Any other form** is logged as the path the router matches, with `?<redacted>` when it had a query string, and no scheme, host, user info or fragment. That covers absolute form (`http://user:secret@host/path`), scheme-relative (`//user:secret@host/path`), and `/\user:secret@host/path`, which the router's URL parser also reads as having user info.
- **A request URL that does not parse** is logged as `<unparseable>`. The server still answers it with 400 `Malformed request URL` (issue #365).
- **The MCP span** is named `MCP <path>`, where the path is the router's path and matches the span's `url.path`. It holds no query string and no user info. That applies to the usual request too: `/mcp?token=…` gave the span name `MCP /mcp?token=…` and now gives `MCP /mcp`.
- **A malformed Host header**, which can carry user info (`Host: user:secret@host`), is logged as `***REDACTED***` in the debug line that lists the request headers. The server still answers it with 400 `Malformed Host header` (issue #365). A valid Host is logged as before.

**Through the ingress (measured with ingress-nginx):**
- **Absolute form with user info** (`http://user:secret@host/path`): ingress-nginx refuses it with its own 400 page, and it never reaches the server. Only a caller that reaches the pod or Service directly can send that form.
- **`//user:secret@host/path` and `/\user:secret@host/path`:** ingress-nginx passes these on unchanged. The server serves them, and before this fix it logged their user info.
- **ingress-nginx's own access log** records the raw request line, so user info a client sends to the ingress still appears there.

Responses are unchanged. (GitHub issue #368.)
