/**
 * Authentication for POST /execute (GitHub #619, OpenSpec change authenticate-plugin-execute-calls).
 *
 * Two credentials, both bearer tokens read from the environment at start:
 * - the SERVER token may invoke every tool;
 * - the WORKER token (the ingest Job, the KB sync and the KB reconcile pods) may invoke only the seven tools
 *   in WORKER_TOOLS, a fixed list in this file, not configuration and not part of a request, and may name only
 *   the knowledge base collection when it does (GitHub #644).
 *
 * The plugin fails closed: it starts only with two valid, different tokens, or with the explicit opt-out
 * AGENTIC_TOOLS_AUTH_DISABLED=true. Nothing here ever copies a token, or any part of one, into an error,
 * a result or a log line; an error about a token names the variable and uses fixed text.
 *
 * This is the same shape as src/interfaces/bearer-auth.ts in the server, written again because this package
 * is built and shipped on its own and cannot import from src/.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { KNOWLEDGE_BASE_COLLECTION } from './qdrant/collections';

export const SERVER_TOKEN_ENV = 'AGENTIC_TOOLS_SERVER_TOKEN';
export const WORKER_TOKEN_ENV = 'AGENTIC_TOOLS_WORKER_TOKEN';
export const AUTH_DISABLED_ENV = 'AGENTIC_TOOLS_AUTH_DISABLED';

/** A token must have at least this many characters after trimming (`openssl rand -hex 32` gives 64). */
export const MIN_TOKEN_LENGTH = 32;

/** Visible ASCII, 0x21 to 0x7E: no space, no control character, no DEL, nothing outside ASCII. */
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * Who is calling: the server credential, the worker credential, or (authentication disabled) anyone.
 */
export type CallerClass = 'server' | 'worker' | 'open';

/**
 * The tools the worker credential may invoke: the union of what the ingest Job, the KB sync CronJob and its
 * hook Job, and the KB reconcile CronJob call (design D1). An explicit Set, never a plain-object lookup, and
 * deny by default: a tool added to the plugin is refused to the worker until a person adds it here and in
 * the test that pins this list.
 */
export const WORKER_TOOLS: ReadonlySet<string> = new Set([
  'vector_query',
  'vector_delete',
  'vector_update_payload',
  'vector_store',
  'vector_list',
  'knowledge_chunk',
  'collection_initialize'
]);

/**
 * The worker tools that take no `collection` argument. Every other tool the worker may invoke must name the knowledge
 * base (GitHub #644), so a tool added to WORKER_TOOLS is limited to it until a person says here that it takes none.
 */
const WORKER_TOOLS_WITHOUT_COLLECTION: ReadonlySet<string> = new Set(['knowledge_chunk']);

/**
 * The authentication mode. The enforced mode keeps SHA-256 digests of the two tokens, not the tokens, so an
 * accidental `console.log(config)` cannot print a credential.
 */
export type AuthConfig =
  | { readonly mode: 'disabled' }
  | { readonly mode: 'enforced'; readonly serverDigest: Buffer; readonly workerDigest: Buffer };

export type AuthResult =
  | { ok: true; callerClass: CallerClass }
  | { ok: false; reason: 'missing' | 'malformed' | 'invalid' };

/**
 * The plugin's authentication configuration is not usable. The message names the variables and is built from
 * fixed text only: it never holds a value.
 */
export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

type TokenCheck = { token: string } | { problem: string };

/**
 * Trim a token and check it against the rule (32 or more characters, all visible ASCII). The result holds the
 * trimmed token, or a problem written from fixed text and the variable's name; the value is never in it.
 */
function checkToken(variable: string, raw: string | undefined): TokenCheck {
  if (raw === undefined) {
    return { problem: `${variable} is not set` };
  }
  const token = raw.trim();
  if (token === '') {
    return { problem: `${variable} is empty` };
  }
  if (!VISIBLE_ASCII.test(token)) {
    return {
      problem: `${variable} contains a character that is not visible ASCII (a space, a control character or a non-ASCII character)`
    };
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    return { problem: `${variable} has fewer than ${MIN_TOKEN_LENGTH} characters` };
  }
  return { token };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Read the authentication configuration from the environment.
 *
 * - `AGENTIC_TOOLS_AUTH_DISABLED=true` (exactly): run open. The tokens, if set, are not looked at.
 * - otherwise both tokens must be valid (trimmed, 32 or more visible-ASCII characters) and different:
 *   enforce.
 * - anything else throws an AuthConfigError that names the variables and never a value.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  if (env[AUTH_DISABLED_ENV] === 'true') {
    return { mode: 'disabled' };
  }

  const server = checkToken(SERVER_TOKEN_ENV, env[SERVER_TOKEN_ENV]);
  const worker = checkToken(WORKER_TOKEN_ENV, env[WORKER_TOKEN_ENV]);

  const problems: string[] = [];
  if ('problem' in server) problems.push(server.problem);
  if ('problem' in worker) problems.push(worker.problem);

  if ('token' in server && 'token' in worker) {
    if (server.token !== worker.token) {
      return { mode: 'enforced', serverDigest: sha256(server.token), workerDigest: sha256(worker.token) };
    }
    // A worker credential equal to the server's would carry the server's reach.
    problems.push(`${SERVER_TOKEN_ENV} and ${WORKER_TOKEN_ENV} must be different`);
  }

  throw new AuthConfigError(
    `Plugin authentication is not configured correctly: ${problems.join('; ')}. ` +
      `Set ${SERVER_TOKEN_ENV} and ${WORKER_TOKEN_ENV} to two different tokens of at least ${MIN_TOKEN_LENGTH} visible ASCII characters ` +
      `(for example the output of "openssl rand -hex 32"), or set ${AUTH_DISABLED_ENV}=true to run without authentication.`
  );
}

/**
 * Decide a request's caller class from its Authorization header alone (no body is read).
 *
 * `Authorization: Bearer <token>` only; the scheme is matched case-insensitively (RFC 7235) and the token is
 * what follows the first space. The presented token and each configured token are hashed with SHA-256 and the
 * two 32-byte digests are compared with timingSafeEqual, always against both tokens and with no short
 * circuit, so the time does not depend on where the tokens differ or on how long the configured tokens are.
 */
export function authenticate(
  config: AuthConfig,
  authorization: string | string[] | undefined
): AuthResult {
  if (config.mode === 'disabled') {
    return { ok: true, callerClass: 'open' };
  }

  if (authorization === undefined) {
    return { ok: false, reason: 'missing' };
  }

  let raw: string;
  if (Array.isArray(authorization)) {
    if (authorization.length === 0) {
      return { ok: false, reason: 'missing' };
    }
    if (authorization.length > 1) {
      return { ok: false, reason: 'malformed' };
    }
    raw = authorization[0] ?? '';
  } else {
    raw = authorization;
  }

  // Parse the header with indexOf rather than a regular expression (no backtracking on attacker input).
  const header = raw.trim();
  if (header === '') {
    return { ok: false, reason: 'missing' };
  }
  const space = header.indexOf(' ');
  if (space === -1 || header.slice(0, space).toLowerCase() !== 'bearer') {
    return { ok: false, reason: 'malformed' };
  }
  const presented = header.slice(space + 1).trim();
  if (presented === '') {
    return { ok: false, reason: 'malformed' };
  }

  const presentedDigest = sha256(presented);
  const isServer = timingSafeEqual(presentedDigest, config.serverDigest);
  const isWorker = timingSafeEqual(presentedDigest, config.workerDigest);

  if (isServer) {
    return { ok: true, callerClass: 'server' };
  }
  if (isWorker) {
    return { ok: true, callerClass: 'worker' };
  }
  return { ok: false, reason: 'invalid' };
}

/**
 * May this caller class invoke this tool? The server (and, with authentication disabled, anyone) may invoke
 * whatever the plugin exposes, so an unknown name reaches the lookup and answers UNKNOWN_TOOL as before. The
 * worker may invoke only a string in WORKER_TOOLS; anything else, a non-string included, is refused.
 */
export function isToolPermitted(callerClass: CallerClass, tool: unknown): boolean {
  switch (callerClass) {
    case 'server':
    case 'open':
      return true;
    case 'worker':
      return typeof tool === 'string' && WORKER_TOOLS.has(tool);
    default:
      return false;
  }
}

/**
 * May this caller class invoke this tool with these arguments, as far as the collection goes (GitHub #644)? The vector
 * tools take the collection they act on from `args.collection`, so the tool list alone would let the worker read,
 * overwrite and delete any collection of the vector database. The workers only use the knowledge base: for the worker,
 * `args.collection` must be exactly that string, for reads as for writes; a missing or non-string value is refused.
 * Asked after isToolPermitted, on the same `args` object the handler receives.
 */
export function isCollectionPermitted(callerClass: CallerClass, tool: unknown, args: unknown): boolean {
  switch (callerClass) {
    case 'server':
    case 'open':
      return true;
    case 'worker':
      if (typeof tool === 'string' && WORKER_TOOLS_WITHOUT_COLLECTION.has(tool)) return true;
      return typeof args === 'object' && args !== null && (args as { collection?: unknown }).collection === KNOWLEDGE_BASE_COLLECTION;
    default:
      return false;
  }
}
