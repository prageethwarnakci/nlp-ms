#!/usr/bin/env node
/**
 * Agentic Tools Plugin - HTTP Server
 *
 * Exposes kubectl and other agentic tools via HTTP interface.
 * nlp-ms discovers tools via POST /execute {hook: "describe"}
 * nlp-ms invokes tools via POST /execute {hook: "invoke", ...}
 *
 * This file only starts the server (GitHub #619): it loads the authentication configuration, listens and
 * installs the signal handlers. The request handling is in ./server and the token logic in ./auth, so the
 * code that ships can be imported and tested without listening.
 *
 * The plugin fails closed. It starts only with two valid, different tokens (AGENTIC_TOOLS_SERVER_TOKEN and
 * AGENTIC_TOOLS_WORKER_TOKEN), or with the explicit opt-out AGENTIC_TOOLS_AUTH_DISABLED=true.
 *
 * With AGENTIC_TOOLS_TLS_CERT_FILE and AGENTIC_TOOLS_TLS_KEY_FILE it serves HTTPS only, on the same port (GitHub #646,
 * ./tls); with neither, plain HTTP. It does not start with one of them, or with a pair it cannot serve.
 */

import { createServer, Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { AuthConfig, AuthConfigError, loadAuthConfig, AUTH_DISABLED_ENV } from './auth';
import { createCheckContinueHandler, createRequestHandler, loadMaxBodyBytes, logEvent } from './server';
import { loadTlsMaterial, TlsConfigError, TlsFiles, tlsFilesFromEnv, TlsMaterial, watchTlsMaterial } from './tls';

/**
 * Load the authentication configuration and start listening.
 *
 * On a configuration error it writes one error line that names the variables and never a value, calls
 * `exit(1)` and returns undefined without listening. It installs no signal handler and takes the
 * environment and the exit function as arguments, so a test can run it without touching the process.
 */
export function startServer(
  env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => void = (code) => process.exit(code)
): Server | undefined {
  let authConfig: AuthConfig;
  try {
    authConfig = loadAuthConfig(env);
  } catch (error) {
    // The message of an AuthConfigError is fixed text and variable names; anything else is not repeated.
    logEvent('error', 'plugin_auth_config_invalid', {
      message:
        error instanceof AuthConfigError
          ? error.message
          : 'Plugin authentication configuration could not be loaded'
    });
    exit(1);
    return undefined;
  }

  let tls: { files: TlsFiles; material: TlsMaterial } | undefined;
  try {
    const files = tlsFilesFromEnv(env);
    tls = files && { files, material: loadTlsMaterial(files) };
  } catch (error) {
    logEvent('error', 'plugin_tls_config_invalid', {
      message: error instanceof TlsConfigError ? error.message : 'Plugin TLS material could not be loaded'
    });
    exit(1);
    return undefined;
  }

  const port = parseInt(env.PORT || '8080', 10);
  const host = env.HOST || '0.0.0.0';

  // A body of POST /execute over this is answered 413 instead of being buffered (GitHub #643).
  const maxBodyBytes = loadMaxBodyBytes(env);
  const handler = createRequestHandler(authConfig, maxBodyBytes);
  let server: Server;
  if (tls) {
    const httpsServer = createHttpsServer({ cert: tls.material.cert, key: tls.material.key }, handler);
    watchTlsMaterial(httpsServer, tls.files, tls.material);
    server = httpsServer;
  } else {
    server = createServer(handler);
  }
  // Without this listener Node answers `Expect: 100-continue` with `100 Continue` before any handler runs, and a
  // caller with no valid token would be invited to send a body (audit finding A-002). With it, authentication
  // comes first.
  server.on('checkContinue', createCheckContinueHandler(authConfig, maxBodyBytes));

  server.listen(port, host, () => {
    if (authConfig.mode === 'disabled') {
      logEvent('warn', 'plugin_auth_mode', {
        mode: 'disabled',
        message:
          `AUTHENTICATION IS DISABLED (${AUTH_DISABLED_ENV}=true): any caller that can reach this port ` +
          'can run every tool, kubectl_apply included'
      });
    } else {
      logEvent('info', 'plugin_auth_mode', { mode: 'enforced' });
    }
    console.log(`agentic-tools plugin listening on ${host}:${port}${tls ? ' (TLS)' : ''}`);
    console.log('Endpoints:');
    console.log('  GET  /health  - Health check');
    console.log('  GET  /ready   - Readiness check');
    console.log(`  POST /execute - Hook dispatcher (describe, invoke), body limit ${maxBodyBytes} bytes`);
  });

  return server;
}

/**
 * Graceful shutdown
 */
function installShutdownHandlers(server: Server): void {
  process.on('SIGTERM', () => {
    console.log('Received SIGTERM, shutting down...');
    server.close(() => {
      console.log('Server closed');
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    console.log('Received SIGINT, shutting down...');
    server.close(() => {
      console.log('Server closed');
      process.exit(0);
    });
  });
}

// Start only when this file is the entry point (`node dist/index.js`, `ts-node src/index.ts`); importing it,
// as the unit tests do, starts nothing.
if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  const server = startServer();
  if (server) {
    installShutdownHandlers(server);
  }
}
