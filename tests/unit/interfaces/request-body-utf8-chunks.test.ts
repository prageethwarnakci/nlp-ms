/**
 * GitHub issue #344: the HTTP server decodes a request body once, over all of its bytes, so a multi-byte UTF-8
 * character whose bytes two chunks split between them reaches the handler whole. Before the fix, each chunk was decoded
 * on its own and such a character turned into replacement characters (U+FFFD), with no error.
 *
 * The server hands the body on in the pieces its socket reads return, and merges what arrives in one read. So a test
 * that cuts a character in two writes the request in parts, with a pause after each, and the server reads every part
 * on its own. Large bodies need no pause: the socket reads them in pieces of at most 64 KiB, and most of those
 * boundaries fall inside a three-byte €.
 *
 * The value the server parsed is read back through resolveIntent's INTENT_TOO_LONG answer on
 * POST /api/v1/nlp/resolutions (issue #318): it gives the intent's length in characters and echoes the caller's
 * sessionId, without the AI, the knowledge base or the audit trail.
 *
 * The knowledge-base content limit is lowered to 1,000 characters, so the body cap is 6 × 1,000 + 1 MiB = 1,054,576
 * bytes. The AI provider is left unconfigured, so no case can reach a live AI.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import { sendRaw, split, startTestServer, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '1000';

/** 6 × 1,000 + 1,048,576, written out. */
const CAP = 1_054_576;
const RESOLUTIONS = '/api/v1/nlp/resolutions';
/** An intent of 2,001 ASCII characters: one over the limit, so resolveIntent answers INTENT_TOO_LONG. */
const LONG_INTENT = `create a surgical slice in Sydney ${'x'.repeat(2001 - 'create a surgical slice in Sydney '.length)}`;

/** `body` cut at the given byte offsets into the first `character` it holds, so the chunks split that character's bytes. */
function cutInside(body: Buffer, character: string, offsets: number[]): Buffer[] {
  const at = body.indexOf(Buffer.from(character));
  if (at < 0) throw new Error(`${character} is not in the body`);
  const cuts = [0, ...offsets.map((offset) => at + offset), body.length];
  return cuts.slice(1).map((end, i) => body.subarray(cuts[i], end));
}

/** How long to wait after each part is written, so the server has read it before the next one arrives. */
const PAUSE_MS = 50;

/**
 * POST `parts` as one body declared with Content-Length, writing each part only once the one before it has been handed
 * to the connection and PAUSE_MS have passed, so the server reads every part on its own.
 */
function postInParts(port: number, path: string, parts: Buffer[]): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.concat(parts).length },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (piece: string) => (body += piece));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    const writeFrom = (index: number): void => {
      if (index === parts.length) {
        req.end();
        return;
      }
      req.write(parts[index], () => setTimeout(() => writeFrom(index + 1), PAUSE_MS));
    };
    writeFrom(0);
  });
}

/** A resolutions body of exactly `bytes` bytes: an intent of three-byte € characters, then spaces (JSON allows trailing whitespace). */
function euroIntentBody(bytes: number): { body: Buffer; characters: number } {
  const head = '{"intent":"';
  const tail = '"}';
  const characters = Math.floor((bytes - head.length - tail.length) / 3);
  const json = Buffer.from(`${head}${'€'.repeat(characters)}${tail}`);
  return { body: Buffer.concat([json, Buffer.alloc(bytes - json.length, 0x20)]), characters };
}

/** The INTENT_TOO_LONG answer for an intent of `characters` characters, as POST /api/v1/nlp/resolutions sends it. */
function expectIntentTooLong(response: { status: number; body: string }, characters: number, sessionId?: string): void {
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toMatchObject({
    success: true,
    data: {
      result: {
        resolved: false,
        refinementNeeded: true,
        errors: [
          {
            code: 'VALIDATION_FAILED',
            reason: 'INTENT_TOO_LONG',
            message: `The intent is ${characters} characters long; at most 2000 are accepted. Please shorten it.`,
          },
        ],
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    },
  });
}

let testServer: TestServer;

beforeAll(async () => {
  testServer = await startTestServer();
});

afterAll(async () => {
  await testServer?.server.stop();
});

describe('a multi-byte character split between chunks reaches the handler whole (#344)', () => {
  test.each([1, 2])('a request written in two parts, with %i of a €\'s three bytes in the first', async (bytesInFirstPart) => {
    const sessionId = 'session-€-344';
    const body = Buffer.from(JSON.stringify({ intent: LONG_INTENT, sessionId }));
    const parts = cutInside(body, '€', [bytesInFirstPart]);
    expect(parts).toHaveLength(2);

    expectIntentTooLong(await postInParts(testServer.port, RESOLUTIONS, parts), 2001, sessionId);
  });

  test('a four-byte character split across three parts', async () => {
    const sessionId = 'session-🚀-344';
    const body = Buffer.from(JSON.stringify({ intent: LONG_INTENT, sessionId }));
    const parts = cutInside(body, '🚀', [1, 2]);
    expect(parts).toHaveLength(3);
    expect(parts[1]).toEqual(Buffer.from([0x9f]));

    expectIntentTooLong(await postInParts(testServer.port, RESOLUTIONS, parts), 2001, sessionId);
  });

  test('a body of exactly the cap in € characters, sent in 64 KiB chunks, is read whole', async () => {
    const { body, characters } = euroIntentBody(CAP);
    expect(body.length).toBe(CAP);

    expectIntentTooLong(await sendRaw(testServer.port, { path: RESOLUTIONS, body: split(body) }), characters);
  });
});

describe('the cap and the error paths are unchanged (#344)', () => {
  test('the cap counts bytes, not characters: one byte over it gets the 413, though the characters are a third of it', async () => {
    const { body, characters } = euroIntentBody(CAP + 1);
    expect(characters).toBeLessThan(CAP / 2);

    const response = await sendRaw(testServer.port, { path: RESOLUTIONS, body: split(body) });

    expect(response.status).toBe(413);
    expect(response.headers.connection).toBe('close');
    expect(JSON.parse(response.body)).toEqual({
      success: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: `Request body exceeds ${CAP} bytes` },
    });
  });

  test('a body that is not valid JSON, split inside a character, gets 400 INVALID_REQUEST', async () => {
    const parts = cutInside(Buffer.from('{"intent":"€€€'), '€', [1]);

    const response = await postInParts(testServer.port, RESOLUTIONS, parts);

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' },
    });
  });

  test('a body that ends partway through a character gets 400 INVALID_REQUEST: the cut character is not dropped', async () => {
    const body = Buffer.concat([Buffer.from(JSON.stringify({ intent: LONG_INTENT })), Buffer.from('€').subarray(0, 1)]);

    const response = await sendRaw(testServer.port, { path: RESOLUTIONS, body });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' },
    });
  });

  test('a byte that is never valid UTF-8 still reads as one U+FFFD', async () => {
    const body = Buffer.concat([
      Buffer.from(`{"intent":"${LONG_INTENT}","sessionId":"bad-`),
      Buffer.from([0xff]),
      Buffer.from('-344"}'),
    ]);

    expectIntentTooLong(await sendRaw(testServer.port, { path: RESOLUTIONS, body }), 2001, 'bad-\uFFFD-344');
  });

  test('a character cut short at the end of one part, and never completed, still reads as one U+FFFD', async () => {
    const parts = [
      Buffer.concat([Buffer.from(`{"intent":"${LONG_INTENT}","sessionId":"cut-`), Buffer.from('€').subarray(0, 2)]),
      Buffer.from('-344"}'),
    ];

    expectIntentTooLong(await postInParts(testServer.port, RESOLUTIONS, parts), 2001, 'cut-\uFFFD-344');
  });
});
