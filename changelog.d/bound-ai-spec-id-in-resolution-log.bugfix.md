## Bound the AI-written spec id in the "AI resolution succeeded" log line

`resolveIntent` logged the `specId` the AI model wrote in its `AI resolution succeeded` info line exactly as received, so a model steered by the query text could put an arbitrarily long or multi-line string into the log. The line now carries the id cut to 64 characters and on one line, like the other AI-written identifiers. The result returned to the caller is unchanged (#409).
