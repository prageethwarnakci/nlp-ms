/**
 * Request-scoped context using AsyncLocalStorage.
 *
 * Propagates UserIdentity from the auth check in mcp.ts through to
 * tool handlers without changing any handler signatures. Works across
 * both REST API and MCP protocol paths.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Identity resolved from a successful bearer-token auth check. Always the
 * fixed legacy-token shape — there is no per-user identity source.
 */
export interface UserIdentity {
  userId: string;
  groups: string[];
  source: 'token';
}

export interface RequestContext {
  identity?: UserIdentity;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * Get the current user identity from the request context.
 * Returns undefined when called outside a request context.
 */
export function getCurrentIdentity(): UserIdentity | undefined {
  return requestContext.getStore()?.identity;
}
