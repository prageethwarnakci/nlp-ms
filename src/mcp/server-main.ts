/**
 * MCP Server main logic for nlp-ms
 *
 * Extracted from src/mcp/server.ts (openspec/changes/archive/2026-08-06-make-mcp-server-testable)
 * so it can be imported by unit tests with no module-scope side effects:
 * no global process handlers are registered here, and main() only runs when
 * a caller invokes it. src/mcp/server.ts is the thin entrypoint that does that.
 */

import { MCPServer } from '../interfaces/mcp.js';
import { NlpMs } from '../core/index.js';
import { getTracer, shutdownTracer } from '../core/tracing/index.js';
import { getTelemetry, shutdownTelemetry } from '../core/telemetry/index.js';
import { initializePluginRegistry } from '../core/plugin-registry.js';
import { initializeMcpClientRegistry } from '../core/mcp-client-registry.js';
import { McpClientManager } from '../core/mcp-client-manager.js';
import { validateSessionDirectory } from '../core/session-utils.js';
import { readFileSync } from 'fs';
import path from 'path';
import { PluginManager } from '../core/plugin-manager.js';
import { ConsoleLogger } from '../core/error-handling.js';

// Track server start time for uptime calculation
const serverStartTime = Date.now();

/**
 * Validate the session directory, exiting the process on failure.
 *
 * Wraps the shared `validateSessionDirectory` (src/core/session-utils.ts),
 * which throws rather than exiting and additionally read-probes the
 * directory (marginally stricter than this server's previous inline check —
 * see design.md D2). Its thrown messages differ in wording from the
 * server's historical FATAL/Solution stderr text, so this wrapper maps them
 * back rather than passing them through: the "does not exist" and
 * "not a directory" messages are distinguishable and preserved verbatim;
 * every other failure (unreadable directory, unwritable directory, or a
 * generic validation error) is reported as "not writable", matching what
 * this server always reported before the read-probe existed.
 */
export function validateSessionDirectoryOrExit(sessionDir: string): void {
  try {
    validateSessionDirectory(sessionDir, /* requireWrite */ true);
    process.stderr.write(`Session directory validated: ${sessionDir}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes('Session directory does not exist')) {
      process.stderr.write(`FATAL: Session directory does not exist: ${sessionDir}\n`);
      process.stderr.write('Solution: Create the directory or update NLP_MS_SESSION_DIR\n');
    } else if (message.includes('Session directory path is not a directory')) {
      process.stderr.write(`FATAL: Session directory path is not a directory: ${sessionDir}\n`);
      process.stderr.write('Solution: Use a valid directory path in NLP_MS_SESSION_DIR\n');
    } else {
      process.stderr.write(`FATAL: Session directory is not writable: ${sessionDir}\n`);
      process.stderr.write('Solution: Fix directory permissions or use a different directory\n');
    }

    process.exit(1);
  }
}

export async function main() {
  try {
    // Initialize OpenTelemetry tracing (must happen before HTTP server starts)
    const tracer = getTracer();
    if (tracer.isEnabled()) {
      process.stderr.write('OpenTelemetry tracing enabled\n');
      // Force initialization now to enable auto-instrumentation
      tracer.initialize();
    }

    // Validate required environment variables
    process.stderr.write('Validating MCP server configuration...\n');

    // Check session directory configuration
    const sessionDir = process.env.NLP_MS_SESSION_DIR || './tmp/sessions';
    process.stderr.write(`Using session directory: ${sessionDir}\n`);

    if (!process.env.NLP_MS_SESSION_DIR) {
      process.stderr.write('INFO: NLP_MS_SESSION_DIR not set, using default: ./tmp/sessions\n');
      process.stderr.write('For custom session directory, set NLP_MS_SESSION_DIR environment variable\n');
    }

    // Validate session directory exists and is writable
    validateSessionDirectoryOrExit(sessionDir);

    // Initialize NlpMs - constructs the AI provider from environment configuration
    const nlpMs = new NlpMs();

    // initializeWithoutCluster() just marks the instance ready; NlpMs itself
    // has no cluster-connection concept (that lived in the now-removed
    // discovery.ts) — Kubernetes access goes entirely through the
    // agentic-tools plugin, checked lazily by individual tools when needed.
    process.stderr.write('Initializing nlp-ms...\n');
    try {
      await nlpMs.initializeWithoutCluster();
      process.stderr.write('nlp-ms initialized successfully\n');
      process.stderr.write('Cluster connectivity will be checked when needed by individual tools\n');
    } catch (initError) {
      process.stderr.write(`FATAL: Failed to initialize nlp-ms: ${initError}\n`);
      process.exit(1);
    }

    // Load version dynamically from package.json
    const packageJson = JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));

    // Initialize plugin discovery (PRD #343)
    const pluginLogger = new ConsoleLogger('PluginManager');
    const pluginManager = new PluginManager(pluginLogger);
    const pluginConfigs = PluginManager.parsePluginConfig();

    if (pluginConfigs.length > 0) {
      process.stderr.write(`Discovering ${pluginConfigs.length} plugin(s)...\n`);
      try {
        await pluginManager.discoverPlugins(pluginConfigs);
        const stats = pluginManager.getStats();
        const pending = pluginManager.getPendingPlugins();
        process.stderr.write(`Plugin discovery complete: ${stats.pluginCount} plugin(s), ${stats.toolCount} tool(s)\n`);
        if (pending.length > 0) {
          process.stderr.write(`Plugins pending background discovery: ${pending.join(', ')}\n`);
        }
      } catch (error) {
        // Non-required plugin failures are warnings, required failures throw
        if (error instanceof Error && error.name === 'PluginDiscoveryError') {
          process.stderr.write(`FATAL: Required plugin discovery failed: ${error.message}\n`);
          process.exit(1);
        }
        process.stderr.write(`Plugin discovery warning: ${error}\n`);
      }

      // Start background discovery for any plugins that failed initial discovery
      // They will be retried every 30 seconds for up to 10 minutes
      if (pluginManager.getPendingPlugins().length > 0) {
        pluginManager.setOnPluginDiscovered((plugin) => {
          process.stderr.write(`Background discovery: Plugin '${plugin.name}' now available with ${plugin.tools.length} tool(s)\n`);
          // Note: Tools are automatically registered via pluginManager's internal maps
          // The version tool will reflect the updated plugin status
        });
        pluginManager.startBackgroundDiscovery();
      }
    } else {
      process.stderr.write('No plugins configured (mount /etc/nlp-ms/plugins.json or set NLP_MS_PLUGINS_CONFIG to enable)\n');
    }

    // PRD #359: Initialize unified plugin registry for all plugin tool invocations
    // This replaces scattered plugin manager passing (telemetry, vector tools, etc.)
    if (pluginConfigs.length > 0) {
      initializePluginRegistry(pluginManager);
    }

    // PRD #358: Initialize MCP client for connecting to external MCP servers
    const mcpClientLogger = new ConsoleLogger('McpClientManager');
    const mcpClientManager = new McpClientManager(mcpClientLogger);
    const mcpServerConfigs = McpClientManager.parseMcpServerConfig();

    if (mcpServerConfigs.length > 0) {
      process.stderr.write(`Discovering ${mcpServerConfigs.length} MCP server(s)...\n`);
      try {
        await mcpClientManager.discoverMcpServers(mcpServerConfigs);
        const stats = mcpClientManager.getStats();
        process.stderr.write(`MCP server discovery complete: ${stats.serverCount} server(s), ${stats.toolCount} tool(s)\n`);
      } catch (error) {
        // Fail-fast: in Kubernetes, crash + backoff is easier to detect than a Running
        // pod silently missing MCP tools. Config errors (bad endpoint, missing auth)
        // surface immediately via CrashLoopBackOff events and alerts.
        process.stderr.write(`FATAL: MCP server discovery failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      }

      initializeMcpClientRegistry(mcpClientManager);
    } else {
      process.stderr.write('No MCP servers configured (mount mcp-servers.json at /etc/nlp-ms-mcp/mcp-servers.json to enable)\n');
    }

    // Create and configure MCP server
    const mcpServer = new MCPServer(nlpMs, {
      name: 'nlp-ms',
      version: packageJson.version,
      description: 'Universal Kubernetes application deployment agent with AI-powered orchestration',
      author: 'nlp-ms maintainers',
      pluginManager: pluginConfigs.length > 0 ? pluginManager : undefined
    });

    // Start the MCP server (HTTP transport only)
    process.stderr.write('Starting nlp-ms MCP server...\n');
    await mcpServer.start();
    process.stderr.write('nlp-ms MCP server started successfully\n');

    // Track server start telemetry (non-blocking)
    // PRD #343: K8s version obtained via plugin at runtime, not at startup
    // PRD #345: Deployment method tracking removed (Kubernetes-only)
    getTelemetry().trackServerStart();

    // Handle graceful shutdown
    const gracefulShutdown = async (signal: string) => {
      process.stderr.write(`Shutting down nlp-ms MCP server (${signal})...\n`);

      // Stop background plugin discovery if active
      pluginManager.stopBackgroundDiscovery();

      // Stop server first to drain in-flight requests before closing shared clients
      await mcpServer.stop();

      // Close MCP client connections (PRD #358)
      await mcpClientManager.close();

      // Track server stop telemetry
      const uptimeSeconds = Math.floor((Date.now() - serverStartTime) / 1000);
      getTelemetry().trackServerStop(uptimeSeconds);
      await shutdownTracer();

      // Flush telemetry events before exit
      await shutdownTelemetry();

      process.exit(0);
    };

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    // HTTP server keeps the process alive
    process.stderr.write('HTTP server active - server will run until terminated\n');

  } catch (error) {
    process.stderr.write(`Failed to start nlp-ms MCP server: ${error}\n`);
    process.exit(1);
  }
}
