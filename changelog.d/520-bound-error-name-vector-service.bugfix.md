## Error Names in the Vector DB Health Check and ConsoleLogger Lines Are Bounded

The `Vector DB health check failed` warning and `ConsoleLogger`'s serialized native `Error` now log the error's name through `boundedErrorClass` (GitHub issue #520, a follow-up of #473): `error.name` is writable, so it is cut to 100 characters, put on one line and redacted for credential shapes. The health check's de-duplication key uses the same bounded name, so equal errors still log one line per 60 seconds, and an `Error` whose `name` getter throws is named `Error` and still logs instead of losing the line. `ConsoleLogger` also no longer throws when an error's `name` getter makes reading its `stack` throw.

Known limitation: `ConsoleLogger` still logs a native error's `message` and `stack` unbounded and unredacted (the stack begins with the name, so a hostile name still appears there); only the name field is bounded here.
