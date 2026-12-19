# nlp-ms

<div align="center">

<p align="center">
    <img src="assets/images/logo.jpeg" alt="nlp-ms Logo" width="400">
</p>

[![npm version](https://badge.fury.io/js/%40prageethw%2Fnlp-ms.svg)](https://www.npmjs.com/package/@prageethw/nlp-ms)
[![npm downloads](https://img.shields.io/npm/dm/@prageethw/nlp-ms.svg)](https://www.npmjs.com/package/@prageethw/nlp-ms)
[![GitHub release](https://img.shields.io/github/release/prageethwarnak/nlp-ms.svg)](https://github.com/prageethwarnak/nlp-ms/releases/latest)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Project Status](https://img.shields.io/badge/status-beta-orange)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/prageethwarnak/nlp-ms/badge)](https://scorecard.dev/viewer/?uri=github.com/prageethwarnak/nlp-ms)
[![GitHub stars](https://img.shields.io/github/stars/prageethwarnak/nlp-ms.svg?style=social&label=Star)](https://github.com/prageethwarnak/nlp-ms)

</div>

**Natural-language intent resolution against an Intent Definition/Catalogue backend (IC-MS/ID-MS), plus a semantic knowledge base — accessed through AI coding assistants via MCP.**

---

<div align="center">

## [AI Engine Docs](docs/ai-engine/index.md) | [MCP Setup](docs/mcp/index.md)

</div>

---

## Overview

nlp-ms brings AI-powered intent resolution and knowledge base search to development workflows. Access it through [MCP](docs/mcp/index.md) for AI coding assistants or the REST API directly — there is no standalone CLI in this repo.

**Key capabilities:**
- Natural-language intent resolution and dispatch against an Intent Definition/Catalogue backend (IC-MS/ID-MS)
- Semantic search over organizational documentation, with AI-synthesized Q&A
- System health monitoring and diagnostics
- Shared prompt libraries for consistent workflows

Recommended configuration: use `AI_PROVIDER=deepseek` with `AI_MODEL=deepseek-v4-flash` for the main AI model and `EMBEDDINGS_PROVIDER=openai` with `OPENAI_API_KEY` for embeddings. In a Helm deployment set the model with `ai.model` (for example `--set ai.provider=deepseek --set ai.model=deepseek-v4-flash`): when `ai.model` is empty the chart sets `AI_MODEL` to `claude-haiku-4-5-20251001`, and the server would send that Claude model id to DeepSeek. See [AI Model Configuration](docs/ai-engine/setup/deployment.md#ai-model-configuration).

Plugin discovery supports both Kubernetes and local environments: mount `plugins.json` at `/etc/nlp-ms/plugins.json`, or set `NLP_MS_PLUGINS_CONFIG` to the same JSON array when running outside the cluster.

## Local Development

Use `nlp.nu` to manage a local Kind cluster for development:

```bash
# Full setup — builds local image, creates Kind cluster, deploys everything
./nlp.nu setup

# Setup without building local image (use published image instead)
./nlp.nu setup --build-local false

# Setup with a specific stack version
./nlp.nu setup --stack-version 0.45.0 --kyverno-enabled false --atlas-enabled false

# Rebuild and redeploy after code changes (no cluster recreation)
./nlp.nu redeploy

# Deploy IC-MS/ID-MS stubs for e2e integration testing
./nlp.nu deploy stubs --kubeconfig kubeconfig.yaml

# Tear down the cluster
./nlp.nu destroy
```

**API key precedence:**
- **LLM:** `AI_PROVIDER` (if set) always wins, so `ANTHROPIC_API_KEY` can be left set in your shell for another tool without hijacking this app's provider. If `AI_PROVIDER` is unset, `ANTHROPIC_API_KEY` → Anthropic (default, Claude Haiku) is still the zero-config quick-start path. Otherwise set `AI_PROVIDER` + `AI_PROVIDER_KEY` + `AI_PROVIDER_BASE_URL` + `AI_MODEL`.
- **Embeddings:** `OPENAI_API_KEY` → native OpenAI. Otherwise set `EMBEDDINGS_API_KEY` + `EMBEDDINGS_BASE_URL` + `EMBEDDINGS_MODEL` + `EMBEDDINGS_DIMENSIONS`.

Keys are read from environment variables — no interactive prompts.

After setup completes, all non-empty provider vars are saved to `.env`. Run `source .env` to load them into your shell. Variables saved:

| Variable | When saved |
|---|---|
| `NLP_MS_AUTH_TOKEN` | always |
| `AI_PROVIDER` | always |
| `AI_MODEL` | when set |
| `AI_PROVIDER_KEY` | when set (custom provider only) |
| `AI_PROVIDER_BASE_URL` | when set (custom provider only) |
| `EMBEDDINGS_API_KEY` | when set (custom embeddings only) |
| `EMBEDDINGS_BASE_URL` | when set (custom embeddings only) |
| `EMBEDDINGS_MODEL` | when set (custom embeddings only) |
| `EMBEDDINGS_DIMENSIONS` | when set (custom embeddings only) |

`ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are saved separately by their own setup steps.

Clients send `NLP_MS_AUTH_TOKEN` as a bearer token on every request. A server with no token refuses them all unless authentication is switched off: see [Authentication](docs/ai-engine/setup/authentication.md).

## Deployment

For a local dev/contributor setup built from source, use `nlp.nu` above. To install from published container images and Helm chart, see the **[Deployment Guide](docs/ai-engine/setup/deployment.md)**.

[AI Engine Docs](docs/ai-engine/index.md) | [MCP Setup](docs/mcp/index.md)

## Support

- **[Support Guide](SUPPORT.md)** - How to get help and where to ask questions
- **GitHub Issues**: [Bug reports and feature requests](https://github.com/prageethwarnak/nlp-ms/issues)
- **GitHub Discussions**: [Community Q&A and discussions](https://github.com/prageethwarnak/nlp-ms/discussions)

## Contributing & Governance

We welcome contributions from the community! Please review:

- **[Contributing Guidelines](CONTRIBUTING.md)** - How to contribute code, docs, and ideas
- **[Code of Conduct](CODE_OF_CONDUCT.md)** - Community standards and expectations
- **[Security Policy](SECURITY.md)** - How to report security vulnerabilities
- **[Governance](docs/GOVERNANCE.md)** - Project governance and decision-making
- **[Maintainers](docs/MAINTAINERS.md)** - Current project maintainers
- **[Roadmap](docs/ROADMAP.md)** - Project direction and priorities

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Telemetry

This project collects anonymous usage analytics to improve the product. [Learn more or opt out](docs/ai-engine/operations/telemetry.md).

## Acknowledgments

nlp-ms was originally forked from Viktor Farcic's [dot-ai](https://github.com/vfarcic/dot-ai) and scoped down to a single mission: NLP intent resolution and its knowledge base.

nlp-ms is built on:
- [Model Context Protocol](https://modelcontextprotocol.io/) for AI integration framework
- [Vercel AI SDK](https://sdk.vercel.ai/) for unified AI provider interface
- [Kubernetes](https://kubernetes.io/) for the cloud native foundation
- [CNCF](https://www.cncf.io/) for the cloud native ecosystem

---

**nlp-ms** - Making cloud native operations accessible through AI-powered intelligence.

