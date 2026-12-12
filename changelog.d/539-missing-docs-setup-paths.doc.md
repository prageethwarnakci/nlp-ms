## Docs Skills and Gateway API README Point at the Real Setup Guides

The `write-docs` and `nlp-write-docs` skills pointed at `docs/setup/mcp-setup.md` and `docs/setup/*.md`, which do not exist (GitHub issue #539). They now point at `docs/ai-engine/setup/deployment.md` and `docs/ai-engine/setup/*.md`, and their install sub-steps follow the deployment guide's Quick Start (no separate controller step). The troubleshooting line in `examples/gateway-api/README.md` now links to the `Troubleshooting` section of `docs/ai-engine/setup/gateway-api.md`.
