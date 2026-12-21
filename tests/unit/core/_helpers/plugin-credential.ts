/**
 * Test helpers for the plugin credential (GitHub #619, OpenSpec change authenticate-plugin-execute-calls).
 *
 * Every token is made at run time. An assertion about a token goes through `expectNoCredential` or a boolean
 * comparison, so a failure prints a label and never the value.
 */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';

/** A fresh 64-character hex token, the shape `openssl rand -hex 32` gives. */
export function newToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * A 56-character token whose four encoded forms all differ from each other: "???" gives "/" and ">>>" gives
 * "+" in base64, and both give "%3F" and "%3E" when percent-encoded.
 */
export function newPunctuatedToken(): string {
  return `${randomBytes(24).toString('hex')}???>>>ab`;
}

/** The token and the three encodings the client refuses to carry in an answer (design D5 route 5). */
export function tokenForms(token: string): Record<'raw' | 'percent' | 'base64' | 'base64url', string> {
  return {
    raw: token,
    percent: encodeURIComponent(token),
    base64: Buffer.from(token, 'utf8').toString('base64'),
    base64url: Buffer.from(token, 'utf8').toString('base64url'),
  };
}

/**
 * Labels, never values, of every way `text` holds the token: one of its four forms, or any 8-character window
 * of it (a tripwire for a truncated echo).
 */
export function leaksOf(text: string, token: string): string[] {
  const leaks: string[] = [];
  for (const [label, form] of Object.entries(tokenForms(token))) {
    if (text.includes(form)) leaks.push(label);
  }
  for (let start = 0; start + 8 <= token.length; start++) {
    if (text.includes(token.slice(start, start + 8))) leaks.push(`window@${start}`);
  }
  return leaks;
}

/** Fails with `where` and the labels of the leaks, never with the token or the text. */
export function expectNoCredential(where: string, text: string, token: string): void {
  expect({ where, leaks: leaksOf(text, token) }).toEqual({ where, leaks: [] });
}

/** The longest maximal run of visible ASCII characters (0x21 to 0x7E) in the text. */
export function longestVisibleAsciiRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x21 && code <= 0x7e) {
      current += 1;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return longest;
}

export interface SyntheticPlugin {
  url: string;
  /** What each request carried: its Authorization header and its hook. */
  received: Array<{ authorization: string | undefined; hook: string | undefined }>;
  close: () => Promise<void>;
}

export interface SyntheticReply {
  status: number;
  contentType: string;
  body: string;
}

/**
 * A local HTTP server on 127.0.0.1:0 that answers every POST with `answer(authorization, hook)`: the synthetic
 * plugin of the tests, which can echo the Authorization header it receives.
 */
export async function startSyntheticPlugin(
  answer: (authorization: string | undefined, hook: string | undefined) => SyntheticReply
): Promise<SyntheticPlugin> {
  const received: SyntheticPlugin['received'] = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      let hook: string | undefined;
      try {
        hook = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hook?: string }).hook;
      } catch {
        hook = undefined;
      }
      const authorization = request.headers.authorization;
      received.push({ authorization, hook });
      const reply = answer(authorization, hook);
      response.writeHead(reply.status, { 'Content-Type': reply.contentType });
      response.end(reply.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
