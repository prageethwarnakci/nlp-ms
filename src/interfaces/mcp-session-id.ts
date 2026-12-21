/**
 * Signed MCP session ids, used in per-caller mode only (OpenSpec change add-per-caller-authentication, design D8; GitHub
 * #436). An id is `<uuid>.<HMAC of the uuid and the caller>`, so a replica that does not hold the session can still say
 * whether it was issued to the caller that presents it. Outside per-caller mode ids are plain UUIDs.
 *
 * Pure functions, so they are unit-tested without a server.
 */
import { createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/** The version of the signature, in the key derivation and in what is signed. */
const VERSION_LABEL = 'nlp-ms.mcp-session.v1';
const KEY_BYTES = 32;

/** A lower-case UUID, a dot and the 43 base64url characters of 32 bytes. The uuid is the only part that is read. */
const SIGNED_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;

export const SESSION_REFUSED_LOG_MESSAGE = 'MCP session refused: its id was not issued to this caller';

/**
 * The key ids are signed with: derived from DISPATCH_TOKEN_SECRET, which every replica already shares, or random for this
 * process when that is unset or empty. A random key is enough for one server process, whose sessions end with it.
 */
export function sessionSigningKey(dispatchSecret: string | undefined): Buffer {
  if (!dispatchSecret) return randomBytes(KEY_BYTES);
  return Buffer.from(hkdfSync('sha256', dispatchSecret, Buffer.alloc(0), VERSION_LABEL, KEY_BYTES));
}

/** A session id for this caller: 80 visible ASCII characters. A caller id holds no line break, so the parts cannot run together. */
export function signSessionId(key: Buffer, caller: string, uuid: string = randomUUID()): string {
  const signature = createHmac('sha256', key).update(`${VERSION_LABEL}\n${uuid}\n${caller}`).digest('base64url');
  return `${uuid}.${signature}`;
}

/**
 * Whether this id was signed for this caller under this key. The whole string is compared with the id rebuilt from its
 * uuid, in constant time: decoding the signature instead would accept a second spelling of the same bytes.
 */
export function verifySessionId(key: Buffer, sessionId: string, caller: string): boolean {
  const shape = SIGNED_ID.exec(sessionId);
  if (!shape) return false;
  // The shape is ASCII of one length, so both buffers have it.
  return timingSafeEqual(Buffer.from(sessionId), Buffer.from(signSessionId(key, caller, shape[1])));
}
