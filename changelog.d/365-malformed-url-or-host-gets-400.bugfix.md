## A Malformed Request URL or Host Header Gets a 400 Instead of Stopping the Server

**One request could stop the server.** An unauthenticated request with a malformed URL, such as `GET //`, or with a malformed Host header, such as `Host: x:99999`, made the nlp-ms server process exit.
- **Effect:** every request in flight on the server was lost, and the service stayed down until Kubernetes restarted the pod. The chart allows only one server replica, so the whole service went down, and repeating the request kept it down.
- **Cause:** the tracing span for each request parsed the URL and Host before the request handler's error handling. The parse threw, nothing caught it, and the server exits on an uncaught error.

**Now such a request gets a 400 `INVALID_REQUEST`**, and the server keeps running.
- **Malformed URL:** a request URL the server cannot parse gets the message `Malformed request URL`. Examples: `//`, `//:99999/x`, `http://x:99999/`.
- **Malformed Host header:** a Host that is not a valid host and port gets `Malformed Host header`. Examples: a port above 65535, an unclosed `[`, a second colon, whitespace, or any of `/ \ ? # @`. An empty Host is still accepted.
- **When the check runs:** before authentication and before any request body is read, so the answer is the same with or without a token.
- **Through the ingress:** ingress-nginx passes both kinds of request on to the server, and the server now answers them.

**Tracing:**
- Opening a request's span no longer throws.
- A request URL that cannot be parsed is recorded as `<unparseable>` in `url.path` and in the span name, with no `http.route`.
- A malformed Host header adds no `server.address` or `server.port`.

**Safety net:** any other error that escapes the request handler's own error handling is now logged and answered with a 500 `INTERNAL_ERROR`, instead of stopping the process.

Well-formed requests behave as before. (GitHub issue #365.)
