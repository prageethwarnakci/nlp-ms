## The chart no longer sets the unused `SESSION_MODE` env on the server (issue #434)

The server Deployment set `SESSION_MODE=stateful`, but nothing in the server reads it: the stateless session mode it selected
was removed in #394, so the variable only suggested that the chart chose a session mode. It is gone from
`charts/templates/deployment.yaml`. The default rendered Deployment changes by exactly that one env entry (the
`SESSION_MODE` name and its `stateful` value); no other resource and no other env entry changes. Sessions across replicas are
switched by `MCP_STATELESS_FALLBACK` (issue #406), which is unchanged. Nothing to do on upgrade: an `extraEnv` entry named
`SESSION_MODE` would still be passed through, and is equally ignored.
