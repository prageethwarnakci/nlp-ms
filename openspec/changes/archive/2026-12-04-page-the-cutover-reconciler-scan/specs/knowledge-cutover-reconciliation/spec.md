## MODIFIED Requirements

### Requirement: The sweep finds the uris that need reconciling and reports what it did
A sweep SHALL read the knowledge base's chunks whose `lifecycleState` is not `retired` (a chunk with no `lifecycleState` is active) in pages of at most its page size (default 10000), continuing each page from the `nextOffset` the plugin's `vector_query` returned for the page before it (the first page with `offset: null`) until the plugin answers `nextOffset: null`. It SHALL group the chunks of ALL pages by `uri` before it reconciles anything, and reconcile each `uri` whose non-retired chunks span two or more versions, and no other, wherever its chunks fall among the pages. A missing knowledge-base collection SHALL be an empty knowledge base and a success.

The scan SHALL always end. It SHALL stop, log a warning that names the reason, and report that the scan was truncated when: the plugin answers without a `nextOffset` (a plugin that cannot page: the first such page SHALL be used exactly as a single-page scan uses it and reported truncated only if it is full, and no further page SHALL be requested; a later such page SHALL NOT be used); a page holds a chunk of the page before it (that page SHALL NOT be used); a page holds no chunk but names a next page (its `nextOffset` SHALL NOT be followed); the plugin returns a `nextOffset` the sweep has already requested; or the sweep has read its maximum number of pages (default 100) and a next page remains. A page that is not used SHALL NOT contribute any `uri` or version. The sweep SHALL hold no more than one page of chunks at a time besides one entry per distinct `uri`.

The sweep SHALL fail only when a page read fails, and then write nothing. It SHALL return a summary with the number of chunks scanned, the number of pages read, the number of uris scanned, suspects, converged, unchanged, skipped and failed, the number of chunks retired, and whether the scan was truncated and whether it was a dry run.

#### Scenario: Only suspect uris are reconciled
- **WHEN** the knowledge base holds one healthy `uri` (one non-retired version) and one stuck `uri` (two)
- **THEN** only the stuck `uri` is read again and written, and the summary counts one converged

#### Scenario: The scan excludes retired chunks
- **WHEN** the sweep reads the knowledge base
- **THEN** its filter excludes chunks whose `lifecycleState` is `retired` and does not exclude chunks that have no `lifecycleState`

#### Scenario: A missing collection is a clean no-op
- **WHEN** the knowledge-base collection does not exist
- **THEN** the sweep succeeds with zero uris and writes nothing

#### Scenario: A failed scan fails the sweep
- **WHEN** a page read fails because Qdrant or the plugin is unavailable, on the first page or a later one
- **THEN** the sweep fails with that error and writes nothing

#### Scenario: A uri whose versions are on different pages is reconciled
- **WHEN** the chunks of version 1 of a `uri` are on one page of the scan and the chunks of its version 2 on the next
- **THEN** the `uri` is a suspect and is reconciled, and the summary is not truncated

#### Scenario: A full page is not the end of the scan
- **WHEN** a page is full and the plugin returns a `nextOffset`
- **THEN** the sweep reads the next page, and a `uri` seen only on a later page is reconciled

#### Scenario: A plugin that cannot page gives today's single page
- **WHEN** the plugin answers the first page without a `nextOffset`
- **THEN** the sweep makes no further scan request, uses that page, and reports the scan truncated with a warning only if the page is full

#### Scenario: A plugin that ignores the continuation is not followed
- **WHEN** the plugin answers a continuation with chunks of the page before it
- **THEN** that page is not used, no further page is requested, a warning is logged, and the summary says the scan was truncated

#### Scenario: An empty page that names a next page ends the scan
- **WHEN** the plugin answers a page with no chunks and a `nextOffset` that is not `null`
- **THEN** that `nextOffset` is not requested, a warning is logged, and the summary says the scan was truncated

#### Scenario: An empty last page is the end
- **WHEN** the plugin answers a page with no chunks and `nextOffset: null`
- **THEN** the scan ends there and the summary does not say it was truncated

#### Scenario: A repeated cursor is not followed
- **WHEN** the plugin returns a `nextOffset` the sweep has already requested
- **THEN** no further page is requested, a warning is logged, and the summary says the scan was truncated

#### Scenario: The page limit ends the scan
- **WHEN** the sweep has read its maximum number of pages and the plugin still returns a `nextOffset`
- **THEN** no further page is requested, a warning is logged, the summary says the scan was truncated, and the `uri`s that were seen are still reconciled
