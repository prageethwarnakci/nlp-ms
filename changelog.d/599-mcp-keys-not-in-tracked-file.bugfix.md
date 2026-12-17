## `apply mcp` No Longer Writes the Anthropic Key or the GitHub Token Into a Git-Tracked File by Default

The default `--location` of `apply mcp` (`scripts/mcp.nu`) is `.mcp.json`, which this repository tracks. A run with `--enable-taskmaster` or `--enable-github` wrote the live Anthropic API key or GitHub token into it, and the next `git add -A` committed it.

A run that would write a key or token now fails, before anything is written, when git tracks one of its locations, or when a location is in a repository and git cannot say whether it is tracked. Name a file git ignores (`--location .mcp.local.json`, added to `.gitignore`; a client does not read it on its own, so start Claude Code with `claude --mcp-config .mcp.local.json`), or pass `--allow-tracked-file true` to write the file anyway. A location that git neither tracks nor ignores is written with a warning. A configuration without a key or token is written as before.
