# MCP

**Connect to the nlp-ms Engine via MCP protocol from your preferred coding assistant.**

MCP (Model Context Protocol) is an open protocol that lets AI coding assistants connect to external tools and data sources. When you connect your coding assistant to nlp-ms via MCP, all its tools become available directly in your editor — no context switching required.

> **Alternative**: The REST API provides direct HTTP access for scripting and CI/CD pipelines — there is no standalone CLI in this repo.

## Prerequisites

- nlp-ms Engine deployed to Kubernetes — see [AI Engine Deployment](/docs/ai-engine/setup/deployment)
- An MCP-compatible client (Claude Code, Cursor, VS Code, Cline, etc.)
- Your server URL and auth token from the deployment step

## Step 1: Configure Your Client

Create an `.mcp.json` file in your project root:

```json
{
  "mcpServers": {
    "nlp-ms": {
      "type": "http",
      "url": "http://nlp-ms.127.0.0.1.nip.io",
      "headers": {
        "Authorization": "Bearer <your-auth-token>"
      }
    }
  }
}
```

Replace `<your-auth-token>` with the token from your deployment (run `echo $NLP_MS_AUTH_TOKEN` to view it).

**Notes**:
- Replace the URL with your actual hostname if you changed `ingress.host` during deployment.
- For production deployments with TLS, use `https://` in the URL.

**Codex CLI / IDE extension**:
Codex reads MCP servers from `~/.codex/config.toml` or a trusted project-scoped `.codex/config.toml`. This repository includes a ready-to-use project config for the Kubernetes ingress endpoint:

```toml
[mcp_servers.nlp-ms]
url = "http://nlp-ms.127.0.0.1.nip.io"
bearer_token_env_var = "NLP_MS_AUTH_TOKEN"
```

If your nlp-ms server runs elsewhere, update the URL in `.codex/config.toml` or your user-level Codex config.

Repository files follow this split:
- `.mcp.json` for generic MCP clients
- `.mcp-kubernetes.json` for the Kubernetes ingress endpoint
- `.codex/config.toml` for Codex-specific configuration

## Step 2: Start Your Client

Start your MCP client. It will automatically connect to the server.

- **Claude Code**: Run `claude` in the directory containing `.mcp.json`
- **Codex CLI / IDE extension**: Open the repo with the included `.codex/config.toml` or add the same server to `~/.codex/config.toml`
- **Cursor**: The MCP connection activates when you open the project
- **VS Code / Cline**: The MCP connection activates based on your extension settings

## Step 3: Verify the Connection

In your MCP client, ask:

```text
Show nlp-ms status
```

You should see comprehensive system status: version, Kubernetes connectivity, vector database collections, AI provider, and overall health. This confirms the connection works — it reports system health, not the list of callable tools (see below for that).

## Discovering Available Tools

MCP tools are auto-discovered by the protocol — once your client connects, it calls the server's `tools/list` method automatically and the tools become available for the AI to call. You don't run a separate "list tools" command; there's no standalone CLI for this repository.

Two ways to see what's available in a given session:

- **Ask your assistant directly** — e.g. *"What nlp-ms tools do you have available?"* The tool names and descriptions are already in its context once connected.
- **Check your client's own tool list UI** — most MCP clients expose a way to inspect connected servers and their tools (for example, Claude Code's `/mcp` command shows connected servers; other clients show this under an MCP or extensions panel).

For what each tool actually does, see the **[Tools Overview](/docs/ai-engine/tools/overview)** — the reference for what the server registers, maintained by hand alongside the tool registry.

## Client Compatibility

nlp-ms works with any MCP-compatible coding agent or development tool.

### Popular MCP Clients

**Claude Code**
- Save `.mcp.json` in your project root
- Start with `claude` — tools are automatically available

**Cursor**
- Settings -> "MCP Servers" -> Add configuration -> Restart

**Cline (VS Code Extension)**
- Configure in VS Code settings or extension preferences

**VS Code (with MCP Extension)**
- Add configuration to `settings.json` under `mcp.servers`

**Other MCP Clients**
- Any client supporting the Model Context Protocol standard
- Use the HTTP configuration pattern shown in [Step 1](#step-1-configure-your-client)

## Next Steps

- **[Tools Overview](/docs/ai-engine/tools/overview)** — Explore all available tools and how they work together
