## Fix Spurious LOCATION_NOT_PROVIDED Error on Read/Destructive Operations

`resolveIntent`'s deterministic regex fallback path (used whenever the AI path is unavailable, e.g. a provider auth failure) incorrectly rejected read and destructive operations — `getIntent` ("check the status of intent ..."), `listIntents` ("list all intents"), `deleteIntent` ("delete intent ...") — with a `LOCATION_NOT_PROVIDED` error, even though these operations carry only an explicit target id and have no location to provide.

The regex resolver had no early exit for these operation classes before running the KB-search/location-gate pipeline meant only for `createIntent`/`submitExistingDraft` request bodies, contradicting the dispatch gate's own documented assumption that reads and destructive operations never go through that pipeline.

Read and destructive operations now return a resolved result directly from the classified operation, bypassing the KB-search/location pipeline entirely. `createIntent`/`submitExistingDraft` with a genuinely missing location are unaffected and still correctly rejected.
