## Knowledge base ingestion strips leading YAML frontmatter before chunking

PRD #108 Milestone 1: `ingestKnowledgeDocument()` now splits leading YAML
frontmatter (`--- ... ---`) off the document body before handing content to
the chunker, so chunk 0 of an ingested KB document no longer contains the
raw frontmatter block verbatim in its embedded text. The extracted
frontmatter fields are merged into every chunk's stored `metadata`, with
caller-supplied `metadata` taking precedence on key collision. Content with
no leading frontmatter block is chunked and stored unchanged. The parsing
logic (`splitFrontmatter`) is shared between `scripts/validate-kb-frontmatter.ts`
and `src/core/knowledge-ingestion.ts` via `src/core/frontmatter.ts`.

Frontmatter is now parsed, and the resulting body checked for content,
*before* any existing chunks for the URI are deleted: a document with
malformed YAML frontmatter or with no body left after stripping is rejected
without touching the previously-ingested version. Malformed-YAML errors —
including YAML parser *warnings* such as an unresolved tag, not just thrown
errors — are converted to a controlled, stable message (`Invalid frontmatter
in document: <uri>`) before reaching logs or the API response, so a document
containing sensitive frontmatter can't leak a raw YAML-parser excerpt.

The frontmatter fence detection accepts both `\n` and `\r\n` line endings and
requires the closing `---` to occupy its own line, so a CRLF-authored
document is correctly split and a malformed fence (e.g. `---oops`) is never
misread as a valid closer.
