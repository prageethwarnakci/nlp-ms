/**
 * Request-scoped context using AsyncLocalStorage.
 *
 * Propagates UserIdentity from the auth check in mcp.ts through to
 * tool handlers without changing any handler signatures. Works across
 * both REST API and MCP protocol paths.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Identity resolved from a successful bearer-token auth check. In single-token mode it is the fixed `anonymous` one. With a
 * callers file (src/interfaces/callers.ts), `userId` is the caller's id, or `shared-token`, and `roles` its roles.
 */
export interface UserIdentity {
  userId: string;
  groups: string[];
  source: 'token';
  /** Set in per-caller mode only. */
  roles?: string[];
}

export interface RequestContext {
  identity?: UserIdentity;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/** The `userId` of single-token mode, and the caller recorded for a request with no identity (authentication switched off). */
export const ANONYMOUS_CALLER = 'anonymous';

/**
 * Get the current user identity from the request context.
 * Returns undefined when called outside a request context.
 */
export function getCurrentIdentity(): UserIdentity | undefined {
  return requestContext.getStore()?.identity;
}

/**
 * Who the current request is, as the audit rows and log lines record it. Call it inside the request context only: outside
 * one it answers `anonymous`, which in per-caller mode would hide that the caller was lost.
 */
export function getCurrentCallerId(): string {
  return getCurrentIdentity()?.userId ?? ANONYMOUS_CALLER;
}
