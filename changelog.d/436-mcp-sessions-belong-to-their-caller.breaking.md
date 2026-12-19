## With named callers, an MCP session serves only the caller that opened it (GitHub issue #436)

With a callers file (`callerAuth.existingSecret`, or `NLP_MS_CALLERS_FILE`), a session id is now `<uuid>.<signature>`, signed for the caller that sent `initialize`. Another caller that sends it is refused on the pod that holds the session and on every other replica, as for an id nobody holds: 404 `SESSION_NOT_FOUND`, or 405 for a `GET` and, above one replica, for a `DELETE` that reaches a pod without the session. It can no longer use the session, cancel its calls or end it.

**What a deployment with named callers must do:**
- With more than one replica, keep the dispatch token secret in the Secret `secrets.name` (key `secrets.dispatchToken.keyName`): the session key is derived from it, and the new pods do not start without it.
- Expect MCP clients with an open session to send `initialize` again after the upgrade, and after every change of that secret.
- Do not share one session between programs that use different callers' tokens.

**A single-token deployment (no callers file) behaves as before and is not restricted:** anyone who holds the token and knows a session id can use or end that session.

See [MCP sessions belong to their caller](docs/ai-engine/setup/authentication.md#mcp-sessions-belong-to-their-caller).
