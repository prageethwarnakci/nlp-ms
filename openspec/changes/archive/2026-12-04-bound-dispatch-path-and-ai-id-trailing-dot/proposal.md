## Why

Line numbers in this change are at `main` `ea4953af` (after #284 / PR #292), before this change's own edit.

GitHub issue #295 lists three gaps in target-id handling that #284 left. Each one is reproduced by a unit test that fails on the
unmodified code (counts in `tasks.md`):

1. **The request path is unbounded in the audit row and one log line.** #284 cut the posted id to 128 characters in `target_id`
   (`postedTargetId`, `src/tools/dispatch-intent.ts:229-242`). The built path carries the same id, encoded, and reaches two
   records whole: the audit row's `request_path` (`builtRequestPath`, `:717-720`, used at `:776`) and the `Executing dispatch
   request` log entry's `path` (`:650-655`). A 10 000-character id gives a record at least that long in both.
2. **The AI target-id shape check keeps a trailing `.`.** `checkAiOperationObject` keeps an AI-written id only if it matches
   `TARGET_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/` (`src/tools/operation-classifier.ts:541`), which accepts `int-123.`. #284
   made the deterministic extractor drop a sentence's full stop (`extractIdAfter`, `:190-191`), but an AI that copies "int-123."
   from the sentence still passes it through.
3. **The M4 "id required" gate ignores `target.id`.** The `TARGET_ID_REQUIRED` branch (`src/tools/intent-resolution.ts:4557-4570`)
   checks `target.intentId`, `draftId` and `specId` (`:4562-4564`). The dispatcher's `targetIdOf`
   (`src/tools/operation-dispatcher.ts:70-72`) reads `target.id` first. `target.id` is reachable on a resolveIntent result: the
   prompt does not ask for it (`prompts/intent-resolution.md:132`, `:146`), but #273's shape check keeps it
   (`TARGET_ID_KEYS`, `operation-classifier.ts:534`), and the merge keeps the AI's operation object when the deterministic path
   failed (`intent-resolution.ts:2252-2275`) or disagrees (`:2406-2432`). Such a result was told it named no id.

## What Changes

- `dispatchIntent` records the request path through one helper, `recordedRequestPath`, in the audit row's `request_path` and in
  the `Executing dispatch request` entry's `path`. It cuts the path to 1280 characters with `boundAiText(path, 1280, { normalize:
  false })`, the identifier mode #284 used for the id: a prefix, never trimmed or redacted, no marker. 1280 is ten times the id
  bound and keeps whole every path whose id `target_id` keeps whole (design D1). The request that is sent, and the `request`
  returned to the caller, keep the whole path.
- `TARGET_ID_SHAPE` refuses an id whose last character is `.`. A `.` inside an id (`ispec.v1`, `int-1.2.3`) and a trailing `-` or
  `_` are kept, as the extractor keeps them. As for any other malformed id, the id is removed, not cut.
- The M4 `TARGET_ID_REQUIRED` condition asks `!targetIdOf(target)` instead of checking three keys, so a target that names its id
  under `id` is not asked for one. Only that condition changes. The `guidance` assignments in the same block are #294's.

Not changed: every MCP tool schema and REST path; the audit table's schema; the token format and every signed path and body;
`targetIdOf`; which keys the shape check keeps; the `TARGET_DRAFT_REQUIRED` branch; the bound on `target_id`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: adds three requirements. The request path is bounded where it is logged and stored. An AI-written
  target id that ends in a full stop is not kept. The id-required renegotiation reads the target id the way the dispatcher does.

## Impact

- `src/tools/dispatch-intent.ts`: `MAX_RECORDED_REQUEST_PATH_LENGTH`, `recordedRequestPath`, `builtRequestPath` and the
  `Executing dispatch request` entry.
- `src/tools/operation-classifier.ts`: `TARGET_ID_SHAPE` and its comment.
- `src/tools/intent-resolution.ts`: the import of `targetIdOf` and the `TARGET_ID_REQUIRED` condition. Nothing else in the file.
- Tests: `tests/unit/tools/dispatch-intent-request-path-bound.test.ts` (new), `tests/unit/tools/intent-resolution-target-id-gate.test.ts`
  (new), `tests/unit/tools/operation-object-check.test.ts`, `tests/unit/tools/operation-dispatcher-path-encoding.test.ts`
  (`int-123.` is no longer an id either source writes), `tests/integration/workflows/audit-trail-e2e.test.ts` (one case).
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`, `docs/nlp-dev-cluster-commands.md`.
  Changelog fragment `changelog.d/295-bound-dispatch-path-and-ai-id-trailing-dot.bugfix.md`.
- No migration, no environment variable, no dependency.
