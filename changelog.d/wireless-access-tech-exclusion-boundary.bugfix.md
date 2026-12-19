## Fix Unbounded Substring Match in Access-Technology Exclusion Guard

`preferredAccessTechnologyExclusions` matching (used to suppress a `preferredAccessTechnology` value when the intent text names an excluded technology, e.g. "private wireless") no longer falls back to an unbounded substring search, on either the AI or the regex-only resolution path.

Previously both paths leaned on `findBestAliasMatch`, which intentionally falls back to a raw `indexOf` substring match for ordinary alias matching. That fallback let an exclusion phrase match inside an unrelated word with no boundary — e.g. `"private wirelessnetwork"` contains `"private wireless"` as a literal substring — incorrectly discarding an otherwise-valid preference (like `5G`) and, on the AI path, emitting a misleading `PREFERENCE_DIVERGENCE` warning claiming the exclusion phrase occurred.

Both paths now share one word-boundary-safe (`\b...\b`) exclusion check. On the regex-only path (`extractAccessTechnology`) that check also runs *before* aliases are scored rather than being folded into the same scoring pass, so a matching exclusion suppresses the preference unconditionally instead of only when the exclusion phrase happens to outrank the alias it must suppress. Ordinary alias matching (`findBestAliasMatch`/`scoreAliasMatch`) is unchanged.
