/**
 * Bearer token authentication.
 *
 * Validates the Authorization header against NLP_MS_AUTH_TOKEN, or in per-caller mode against the callers file
 * (callers.ts), using a constant-time comparison, and says whether a request needs one.
 */

import { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ANONYMOUS_CALLER, type UserIdentity } from './request-context';
import type { CallerAuth } from './callers';

/**
 * Result of a bearer-token authentication check.
 * When authorized, `identity` carries the token-auth shape: the fixed one, or the caller's.
 */
export interface AuthResult {
  authorized: boolean;
  message?: string;
  identity?: UserIdentity;
}

/**
 * Check Bearer token authentication against NLP_MS_AUTH_TOKEN, or against the named callers when the server has them.
 *
 * @param req - The incoming HTTP request
 * @param callers - The callers of per-caller mode, which include the shared token; undefined in single-token mode
 * @returns AuthResult with the identity of the token when authorized
 */
export function checkBearerAuth(req: IncomingMessage, callers?: CallerAuth): AuthResult {
  const legacyToken = callers ? undefined : process.env.NLP_MS_AUTH_TOKEN;

  // If no auth is configured, reject — NLP_MS_AUTH_TOKEN is required
  if (!callers && !legacyToken) {
    return {
      authorized: false,
      message:
        'Authentication is not configured. Set NLP_MS_AUTH_TOKEN in your deployment.',
    };
  }

  // Extract Authorization header, with X-Nlp-Ms-Authorization as fallback.
  // The fallback supports Kubernetes API server proxy scenarios where the
  // standard Authorization header is overwritten with a K8s bearer token.
  const rawAuthHeader =
    req.headers['x-nlp-ms-authorization'] || req.headers['authorization'];
  if (!rawAuthHeader) {
    return {
      authorized: false,
      message:
        'Authentication required. Provide Authorization: Bearer <token> header.',
    };
  }

  // Normalize header to string (handle array case)
  const authHeader = Array.isArray(rawAuthHeader)
    ? (rawAuthHeader[0] ?? '')
    : rawAuthHeader;

  // Parse Bearer token (ReDoS-safe: indexOf instead of regex)
  const trimmedHeader = authHeader.trim();
  const spaceIndex = trimmedHeader.indexOf(' ');

  if (spaceIndex === -1) {
    return {
      authorized: false,
      message: 'Invalid authorization format. Expected: Bearer <token>',
    };
  }

  const scheme = trimmedHeader.slice(0, spaceIndex);
  const providedToken = trimmedHeader.slice(spaceIndex + 1).trim();

  // Validate Bearer scheme (case-insensitive per RFC 7235)
  if (scheme.toLowerCase() !== 'bearer') {
    return {
      authorized: false,
      message: 'Invalid authorization format. Expected: Bearer <token>',
    };
  }

  if (!providedToken) {
    return { authorized: false, message: 'Bearer token is empty.' };
  }

  if (callers) {
    const identity = callers.identify(providedToken);
    return identity ? { authorized: true, identity } : { authorized: false, message: 'Invalid authentication token.' };
  }

  const configuredBuffer = Buffer.from(legacyToken!, 'utf8');
  const providedBuffer = Buffer.from(providedToken, 'utf8');

  if (configuredBuffer.length !== providedBuffer.length) {
    // Dummy comparison to maintain constant time
    timingSafeEqual(configuredBuffer, configuredBuffer);
    return { authorized: false, message: 'Invalid authentication token.' };
  }

  if (timingSafeEqual(configuredBuffer, providedBuffer)) {
    return {
      authorized: true,
      identity: { userId: ANONYMOUS_CALLER, groups: [], source: 'token' },
    };
  }

  return { authorized: false, message: 'Invalid authentication token.' };
}

/**
 * What the server does with a request that is not public (GitHub issue #806):
 * - `token`: NLP_MS_AUTH_TOKEN is set, and the request must carry it, whatever NLP_MS_AUTH_DISABLED says;
 * - `disabled`: no token, and NLP_MS_AUTH_DISABLED is exactly `true`: served without authentication;
 * - `unconfigured`: neither: refused (checkBearerAuth). A missing token never means "open".
 */
export type AuthMode = 'token' | 'disabled' | 'unconfigured';

/** Read per call, from the environment. */
export function authMode(): AuthMode {
  if (process.env.NLP_MS_AUTH_TOKEN) return 'token';
  return process.env.NLP_MS_AUTH_DISABLED === 'true' ? 'disabled' : 'unconfigured';
}
