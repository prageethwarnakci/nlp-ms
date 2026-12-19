#!/usr/bin/env node

/**
 * MCP Server Entry Point for nlp-ms
 *
 * This server exposes nlp-ms functionality through the Model Context Protocol,
 * enabling AI assistants to resolve and dispatch natural-language intents.
 *
 * Thin by design (openspec/changes/archive/2026-08-06-make-mcp-server-testable, D1): the actual
 * logic lives in ./server-main.ts, which has no module-scope side effects and
 * is what unit tests import. This file carries only what must run when the
 * module is the process entrypoint — the global error handlers and the call
 * to main() — plus a require.main guard as defence in depth against a second
 * accidental import. That guard is CommonJS-only (valid under this repo's
 * "module": "commonjs" tsconfig) and no test relies on it.
 */

import { main } from './server-main.js';

if (require.main === module) {
  // Handle uncaught exceptions
  process.on('uncaughtException', (error) => {
    process.stderr.write(`Uncaught exception in MCP server: ${error}\n`);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`Unhandled rejection in MCP server: ${reason}\n`);
    process.exit(1);
  });

  // Start the server
  main().catch((error) => {
    process.stderr.write(`Fatal error starting MCP server: ${error}\n`);
    process.exit(1);
  });
}
