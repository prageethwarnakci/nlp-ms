/**
 * Helpers behind the MCP session hardening (GitHub #436 and #438, OpenSpec change harden-mcp-session-handling):
 * the short session reference that replaces a session id in logs (D1), the claim of the JSON-RPC request ids a POST
 * carries (D2), and the cap on held sessions (D3, D4).
 *
 * Pure functions and constants, so they are unit-tested without a server.
 */
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { parsePositiveIntEnv } from '../core/env-parse';

/**
 * The most MCP sessions one process holds unless `MCP_MAX_SESSIONS` or the server config says otherwise. At about 42 KiB of
 * heap per held session (the #406 audit's measurement) 10000 is about 410 MiB, a fifth of the chart's 2 Gi memory limit.
 */
export const DEFAULT_MAX_SESSIONS = 10_000;

/**
 * The log messages operators and the integration test (tests/integration/tools/mcp-session-hardening.test.ts) look for. They
 * are constants so that the server, the unit tests and the docs name one text: a rename must show up in a unit test, not
 * only in an integration run (review CR-007). The `reason` field of the first one says which refusal it was.
 */
export const REQUEST_ID_REFUSED_LOG_MESSAGE = 'MCP request refused: a request id is already in flight, too long or too many are held';
export const SESSION_LIMIT_LOG_MESSAGE = 'MCP session limit reached: initialize refused';
export const MAX_SESSIONS_INVALID_LOG_MESSAGE = 'MCP_MAX_SESSIONS is not a positive integer: using the default';

/** A session that received no request after `initialize` is reaped after this much silence (D4); a used one keeps the hour. */
export const UNUSED_SESSION_TTL_MS = 5 * 60 * 1000;

/** What `Retry-After` tells a client refused for the cap: the reaper's own period is five minutes, a `DELETE` frees a slot at once. */
export const SESSION_LIMIT_RETRY_AFTER_SECONDS = 60;

/** Refusals of an `initialize` are logged at most once in this long (D3). */
export const SESSION_LIMIT_LOG_INTERVAL_MS = 60 * 1000;

/**
 * What a log line carries in place of a session id (D1): the first 12 hex characters of the SHA-256 of the id. The same id
 * always gives the same reference; the reference does not reveal the id.
 */
export function shortSessionRef(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/**
 * The session cap from `MCP_MAX_SESSIONS` (D3). Only a plain base-10 positive integer is used (`parsePositiveIntEnv`, the
 * repository's parser for count settings); anything else keeps the default. `rejected` is true when a non-empty value was
 * given and not used, so the caller can say so once.
 */
export function parseMaxSessions(raw: string | undefined): { maxSessions: number; rejected: boolean } {
  const parsed = parsePositiveIntEnv(raw, -1);
  if (parsed > 0) return { maxSessions: parsed, rejected: false };
  return { maxSessions: DEFAULT_MAX_SESSIONS, rejected: raw !== undefined && raw !== '' };
}

/**
 * The longest string id a JSON-RPC request may carry on a held session (review CR-005, design D2): 128 characters, several
 * times a UUID (36), a ULID (26) or a nanoid, and room for a prefixed id. An id longer than this is refused before it is
 * held or copied anywhere, because the ids that dropped connections leave behind stay held until the session ends and the
 * body cap (about 64 MB) would otherwise let one request hold that much. A number id is as long as its JSON text, which the
 * SDK has already parsed to one number, so it needs no bound.
 */
export const MAX_REQUEST_ID_LENGTH = 128;

/**
 * The most ids one session holds at once, in flight or left behind by a dropped or cancelled request (review CR-005, design
 * D2): 1024. With the length bound that is at most 128 KiB of id text per session (256 KiB if every character needs two
 * bytes), about the size of the session itself. A session at the cap refuses new request ids until one is released.
 */
export const MAX_HELD_REQUEST_IDS = 1024;

export type RequestIdClaim =
  | { ok: true; release(): void }
  | { ok: false; reason: 'duplicate'; duplicates: number }
  | { ok: false; reason: 'id-too-long' }
  | { ok: false; reason: 'too-many-ids' };

/** What the caller of a refused claim answers: the HTTP status, the JSON-RPC code and the message (never the id). */
export function requestIdRefusal(claim: Extract<RequestIdClaim, { ok: false }>): { status: number; code: number; message: string } {
  switch (claim.reason) {
    case 'id-too-long':
      return {
        status: 400,
        code: -32600,
        message: `Invalid Request: a request id is too long (at most ${MAX_REQUEST_ID_LENGTH} characters)`,
      };
    case 'too-many-ids':
      return {
        status: 429,
        code: -32000,
        message: `This session holds ${MAX_HELD_REQUEST_IDS} request ids (those of requests that are running or were dropped or cancelled) and cannot take another: end the session and open a new one`,
      };
    case 'duplicate':
      return { status: 400, code: -32600, message: 'Invalid Request: a request with this id is already in flight on this session' };
  }
}

/** The id of a JSON-RPC request (a message with a string `method` and a string or number `id`), or undefined for anything else. */
function requestIdOf(message: unknown): string | number | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const { method, id } = message as { method?: unknown; id?: unknown };
  if (typeof method !== 'string') return undefined;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

/**
 * Claim the request ids of a POST body in `inFlight`, the ids held by one session (D2). Every id of a JSON-RPC request in
 * the body (one message or a batch) is claimed together, or none is, and a refusal holds nothing. In this order, a body is
 * refused when a string id is longer than MAX_REQUEST_ID_LENGTH (`id-too-long`), when an id is already held or repeats inside
 * the body (`duplicate`, with the count), or when claiming it would take the session past MAX_HELD_REQUEST_IDS
 * (`too-many-ids`). Notifications and responses carry no request id, and neither do messages whose `id` is not a string or a
 * number (the SDK refuses those itself), so a body of them claims nothing.
 *
 * `release` frees what this claim took, once: a second call does nothing, so it cannot free an id that a later claim holds.
 */
export function claimRequestIds(inFlight: Set<string | number>, body: unknown): RequestIdClaim {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  const ids = messages.map(requestIdOf).filter((id): id is string | number => id !== undefined);

  if (ids.some(id => typeof id === 'string' && id.length > MAX_REQUEST_ID_LENGTH)) return { ok: false, reason: 'id-too-long' };

  const seen = new Set<string | number>();
  let duplicates = 0;
  for (const id of ids) {
    if (inFlight.has(id) || seen.has(id)) duplicates += 1;
    seen.add(id);
  }
  if (duplicates > 0) return { ok: false, reason: 'duplicate', duplicates };
  if (inFlight.size + seen.size > MAX_HELD_REQUEST_IDS) return { ok: false, reason: 'too-many-ids' };

  for (const id of ids) inFlight.add(id);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      for (const id of ids) inFlight.delete(id);
    },
  };
}

/**
 * Answer a request on the MCP endpoint with a JSON-RPC error, as the SDK's own transport does for what it refuses
 * (`createJsonErrorResponse`): `id` is null because the error is about the request as a whole.
 */
export function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string | number> = {}
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}
