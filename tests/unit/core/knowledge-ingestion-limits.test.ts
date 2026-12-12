/**
 * The helper that builds the fields of a refusal's log line (GitHub issue #617, OpenSpec change ingest-job-content-byte-limit,
 * design D6, audit AU-001; capability knowledge-ingestion-job-content-limit, "Every refusal under these rules is logged without
 * the request").
 *
 * A uri has no length of its own below the body cap (the REST pattern allows any length), and a refusal is cheap for a caller:
 * content of one character is refused by the minimum rule. A refusal line that carried the whole uri would let one request write
 * tens of megabytes to the log. So a refusal line holds at most the first 2,048 characters of the uri, and a refusal because
 * the uri is too large holds `uriBytes` and no uri at all. The numbers are written out, not read from the module, so a change to
 * either fails here.
 */
import { describe, expect, test } from 'vitest';
import { REFUSAL_LOG_URI_MAX_CHARS, ingestRefusalLogFields } from '../../../src/core/knowledge-ingestion-limits.js';

const MEGABYTE = 1024 * 1024;

/** The bytes of the line as a JSON logger would write its fields. */
const serializedBytes = (fields: unknown): number => Buffer.byteLength(JSON.stringify(fields));

/** A uri of exactly `length` characters, which starts with a namespace and a marker the tests can look for. */
const uriOfLength = (length: number): string => `github:${'b'.repeat(length - 'github:'.length)}`;

describe('ingestRefusalLogFields', () => {
  test('the cut is 2,048 characters', () => {
    expect(REFUSAL_LOG_URI_MAX_CHARS).toBe(2048);
  });

  test('holds the request id, the uri and the numbers of an ordinary refusal, as the lines held them before', () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/guide.md';

    expect(ingestRefusalLogFields('req-1', uri, { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 })).toEqual({
      requestId: 'req-1',
      uri,
      contentLength: 131_044,
      contentBytes: 131_044,
      maxBytes: 131_043,
    });
  });

  test('keeps a uri of exactly 2,048 characters whole and cuts one of 2,049 to its first 2,048', () => {
    const exactly = uriOfLength(2048);
    const over = uriOfLength(2049);

    expect(ingestRefusalLogFields('req-1', exactly, { contentLength: 1 }).uri === exactly).toBe(true);
    const cut = ingestRefusalLogFields('req-1', over, { contentLength: 1 }).uri as string;
    expect(cut.length).toBe(2048);
    expect(cut === over.slice(0, 2048)).toBe(true);
  });

  test('a 60 MB uri leaves a line of a few KB that still holds the request id and the numbers', () => {
    const uri = uriOfLength(60 * MEGABYTE);

    const fields = ingestRefusalLogFields('req-60mb', uri, { contentLength: 1, minLength: 50 });

    expect(serializedBytes(fields)).toBeLessThan(2560);
    expect(fields.requestId).toBe('req-60mb');
    expect(fields.contentLength).toBe(1);
    expect(fields.minLength).toBe(50);
    expect((fields.uri as string) === uri.slice(0, 2048)).toBe(true);
  });

  test('the logged uri never grows with the uri: 3 KB, 300 KB and 60 MB of uri leave the same size of line', () => {
    const sizes = [3 * 1024, 300 * 1024, 60 * MEGABYTE].map((length) =>
      serializedBytes(ingestRefusalLogFields('req-1', uriOfLength(length), { contentLength: 1, contentBytes: 1, maxBytes: 131_043 }))
    );

    expect(sizes[1]).toBe(sizes[0]);
    expect(sizes[2]).toBe(sizes[0]);
  });

  test.each([
    ['a short uri', 'github:org/repo/doc.md'],
    ['a uri of 131,048 bytes', uriOfLength(131_048)],
    ['a 60 MB uri', uriOfLength(60 * MEGABYTE)],
  ])('a refusal that carries uriBytes logs it and no uri at all (%s)', (_label, uri) => {
    const details = { contentLength: 100, uriBytes: Buffer.byteLength(uri), maxBytes: 131_047 };

    const fields = ingestRefusalLogFields('req-uri', uri, details);

    expect(fields).toEqual({ requestId: 'req-uri', contentLength: 100, uriBytes: Buffer.byteLength(uri), maxBytes: 131_047 });
    expect(Object.keys(fields)).not.toContain('uri');
    expect(serializedBytes(fields)).toBeLessThan(512);
  });

  test('a cut never splits a surrogate pair: no lone surrogate is written', () => {
    // U+1F600 is two UTF-16 units, and the first of them is the 2,048th character.
    const uri = `${'b'.repeat(2047)}\u{1F600}${'b'.repeat(100)}`;

    const cut = ingestRefusalLogFields('req-1', uri, { contentLength: 1 }).uri as string;

    expect(Buffer.from(cut, 'utf8').toString('utf8') === cut).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(2048);
    expect(uri.startsWith(cut)).toBe(true);
  });

  test('a uri that is not a string is not logged and does not throw', () => {
    for (const uri of [undefined, null, 42, { toString: () => 'x'.repeat(1_000_000) }]) {
      const fields = ingestRefusalLogFields('req-1', uri as never, { contentLength: 1 });

      expect(fields).toEqual({ requestId: 'req-1', contentLength: 1 });
    }
  });

  test('copies the numbers it is given and changes none of them', () => {
    const details = { contentLength: 7, contentBytes: 9, annotationBytes: 300_000, maxAnnotationBytes: 262_144 };

    const fields = ingestRefusalLogFields('req-1', 'github:a/b', details);

    expect(fields).toMatchObject(details);
    expect(details).toEqual({ contentLength: 7, contentBytes: 9, annotationBytes: 300_000, maxAnnotationBytes: 262_144 });
  });
});
