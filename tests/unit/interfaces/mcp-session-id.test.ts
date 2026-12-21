/**
 * Signed MCP session ids (OpenSpec change add-per-caller-authentication, design D8; GitHub #436): the key, the id's form,
 * and what verifies. The server's use of them is in mcp-session-owner.test.ts.
 */

import { describe, expect, test } from 'vitest';
import { createHmac, hkdfSync } from 'node:crypto';
import { sessionSigningKey, signSessionId, verifySessionId } from '../../../src/interfaces/mcp-session-id';

const LABEL = 'nlp-ms.mcp-session.v1';
const UUID = '0b4e6c2a-91d7-4f53-8a0e-3c5d7f912b46';
const SIGNED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const key = sessionSigningKey('a-dispatch-secret');

describe('the session signing key', () => {
  test('is HKDF-SHA256 of the dispatch secret under the version label, so every replica derives the same one', () => {
    const expected = Buffer.from(hkdfSync('sha256', 'a-dispatch-secret', Buffer.alloc(0), LABEL, 32));
    expect(key.equals(expected)).toBe(true);
    expect(sessionSigningKey('a-dispatch-secret').equals(key)).toBe(true);
    expect(sessionSigningKey('another-dispatch-secret').equals(key)).toBe(false);
  });

  test.each([
    { name: 'unset', secret: undefined },
    { name: 'empty', secret: '' },
  ])('is random per process when the secret is $name', ({ secret }) => {
    const first = sessionSigningKey(secret);
    expect(first).toHaveLength(32);
    expect(sessionSigningKey(secret).equals(first)).toBe(false);
  });
});

describe('a signed session id', () => {
  test('is the uuid, a dot and the unpadded base64url HMAC of label, uuid and caller: 80 visible ASCII characters', () => {
    const id = signSessionId(key, 'alice', UUID);
    const mac = createHmac('sha256', key).update([LABEL, UUID, 'alice'].join('\n')).digest('base64url');

    expect(id).toBe(`${UUID}.${mac}`);
    expect(id).toHaveLength(80);
    expect(id).toMatch(/^[\x21-\x7e]+$/);
  });

  test('takes a new random uuid each time', () => {
    const ids = [signSessionId(key, 'alice'), signSessionId(key, 'alice')];
    for (const id of ids) expect(id).toMatch(SIGNED_ID);
    expect(ids[0]).not.toBe(ids[1]);
  });

  test('verifies for its caller under its key', () => {
    expect(verifySessionId(key, signSessionId(key, 'alice'), 'alice')).toBe(true);
  });

  const id = signSessionId(key, 'alice', UUID);
  const [uuid, mac] = id.split('.');
  // The 43rd character carries 4 bits: this one decodes to the same 32 bytes and is still another id.
  const sameBytes = `${mac.slice(0, -1)}${BASE64URL[BASE64URL.indexOf(mac.slice(-1)) ^ 1]}`;

  test.each([
    { name: 'another caller', presented: id, caller: 'bob' },
    { name: 'a caller whose name starts the same', presented: id, caller: 'alic' },
    { name: 'no signature', presented: uuid, caller: 'alice' },
    { name: 'an empty signature', presented: `${uuid}.`, caller: 'alice' },
    { name: 'a signature made under another key', presented: signSessionId(sessionSigningKey('other'), 'alice', UUID), caller: 'alice' },
    { name: 'a changed signature', presented: `${uuid}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`, caller: 'alice' },
    { name: 'another spelling of the same bytes', presented: `${uuid}.${sameBytes}`, caller: 'alice' },
    { name: 'another uuid', presented: `${uuid.slice(0, -1)}${uuid.endsWith('0') ? '1' : '0'}.${mac}`, caller: 'alice' },
    { name: 'an upper-case uuid', presented: `${uuid.toUpperCase()}.${mac}`, caller: 'alice' },
    { name: 'padding', presented: `${id}=`, caller: 'alice' },
    { name: 'text after it', presented: `${id}x`, caller: 'alice' },
    { name: 'text before it', presented: `x${id}`, caller: 'alice' },
    { name: 'a line break after it', presented: `${id}\n`, caller: 'alice' },
    { name: 'a non-ASCII character of the right length', presented: `${uuid}.${'é'.repeat(43)}`, caller: 'alice' },
    { name: 'nothing', presented: '', caller: 'alice' },
    { name: 'a long string', presented: 'a'.repeat(100_000), caller: 'alice' },
  ])('does not verify for $name', ({ presented, caller }) => {
    expect(verifySessionId(key, presented, caller)).toBe(false);
  });
});
