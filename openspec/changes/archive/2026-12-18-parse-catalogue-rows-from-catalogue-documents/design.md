## Context

Rows are read in two places: `SpecCatalogueResolver.extractFromKBText` (`src/tools/service-type-registry.ts`), and `findBestSpecPatternMatch` (`src/tools/intent-resolution.ts`), which reads the Query Patterns column to pick the domain. Both ran over every retrieved chunk of a directory. The git-sync worker builds a uri as `<repo>/blob/<branch>/<path>` (`buildDocumentUri`, `src/jobs/knowledge-git-sync-worker.ts`), so a synced file keeps its name. A caller of the ingest API chooses the uri.

## Goals / Non-Goals

**Goals:** a row in a document that is not named as a catalogue is not a row.

**Non-Goals:** access control (it needs per-caller identity, issue #405); restricting authoring templates, service types, locations or defaults; a configurable file name; a domain or repository allow list.

## Decisions

**D1. Match the last `/`-separated part of the uri, exactly.** `\\` counts as `/`, as the domain key already treats it. No case folding, no query or fragment stripping: a looser match reads more documents, and every synced or documented catalogue already has the exact name. A uri such as `kb:spec-identity-catalogue.md`, with no `/`, does not match.

**D2. Filter the text rows are read from, not the chunks of a domain.** Each domain context keeps `text` (every chunk) and `catalogueText` (catalogue chunks). Both row readers take the second. Dropping the other chunks from the domain instead would drop its service types, defaults and locations.

**D3. The row text is a required argument** of `MultiDomainResolver.initializeFromKB`, so a new caller cannot read every document's rows by leaving it out.

**D4. No switch to keep the old behaviour.** The alternative, a setting that reads rows from any document, keeps the gap open where it is set. The human who approves the change decides this (pull request, "Human decision needed").

## Risks / Trade-offs

- [A writer names their document `spec-identity-catalogue.md`, in any directory, or updates the real one] → Not mitigated here: it needs write authorisation, and that needs per-caller identity, which does not exist yet (issue #405). What this change removes is rows read by accident, and rows in documents whose name does not say they are a catalogue.
- [A deployment keeps rows in another file and loses them on upgrade] → The changelog fragment says so and says what to do. It fails closed: no other specification is substituted from the ignored document.
- [A catalogue chunk is not among the retrieved chunks] → Unchanged: rows come from the same searches as before.

## Migration Plan

Before the upgrade, ingest any document that holds catalogue rows under a uri ending `/<domain>/spec-identity-catalogue.md` (git sync: rename the file), and delete the old uri. Rollback is the previous image; no data changes.

## Open Questions

None beyond the decision in the pull request.
