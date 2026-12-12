/**
 * GitHub issue #318 (OpenSpec change cap-request-body-and-intent-length, design D1): the request body cap is
 * `6 × KNOWLEDGE_CONTENT_MAX_LENGTH + 1 MiB`, from the content limits exactly as the knowledge-base ingest enforces them.
 *
 * The expected numbers are written out, not computed from the module, so a change to the rule fails here.
 */
import { describe, expect, test } from 'vitest';
import {
  checkKnowledgeContentLength,
  knowledgeContentLimits,
  MAX_KNOWLEDGE_QUERY_LENGTH,
  MAX_SESSION_ID_LENGTH,
  requestBodyLimitBytes,
} from '../../../src/interfaces/request-limits';

describe('knowledgeContentLimits: the values the ingest has always enforced', () => {
  test('unset: minimum 50, maximum 10,485,760 characters', () => {
    expect(knowledgeContentLimits({})).toEqual({ min: 50, max: 10_485_760 });
  });

  test('set: both values are honoured', () => {
    expect(knowledgeContentLimits({ KNOWLEDGE_CONTENT_MIN_LENGTH: '10', KNOWLEDGE_CONTENT_MAX_LENGTH: '400000' })).toEqual({ min: 10, max: 400_000 });
  });

  test.each(['10m', '0', '', '-5', '1e6', '4.5'])('a maximum of %j falls back to 10,485,760', (value) => {
    expect(knowledgeContentLimits({ KNOWLEDGE_CONTENT_MAX_LENGTH: value }).max).toBe(10_485_760);
  });

  test('a maximum that is not above the minimum falls back to 10,485,760, the minimum kept', () => {
    expect(knowledgeContentLimits({ KNOWLEDGE_CONTENT_MIN_LENGTH: '100', KNOWLEDGE_CONTENT_MAX_LENGTH: '100' })).toEqual({ min: 100, max: 10_485_760 });
  });
});

describe('requestBodyLimitBytes: 6 bytes per content character plus 1 MiB', () => {
  test('the default cap is 63,963,136 bytes (61 MiB)', () => {
    expect(requestBodyLimitBytes({})).toBe(63_963_136);
  });

  test('a raised content limit raises the cap: 20,000,000 characters give 121,048,576 bytes', () => {
    expect(requestBodyLimitBytes({ KNOWLEDGE_CONTENT_MAX_LENGTH: '20000000' })).toBe(121_048_576);
  });

  test('a lowered content limit lowers it: 400,000 characters give 3,448,576 bytes', () => {
    expect(requestBodyLimitBytes({ KNOWLEDGE_CONTENT_MAX_LENGTH: '400000' })).toBe(3_448_576);
  });

  test.each([
    ['an invalid maximum', { KNOWLEDGE_CONTENT_MAX_LENGTH: '10m' }],
    ['a maximum not above the minimum', { KNOWLEDGE_CONTENT_MIN_LENGTH: '5000', KNOWLEDGE_CONTENT_MAX_LENGTH: '4000' }],
  ])('%s gives the default cap', (_name, env) => {
    expect(requestBodyLimitBytes(env)).toBe(63_963_136);
  });

  test('it reads process.env when no environment is passed', () => {
    const saved = process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
    process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '1000';
    try {
      expect(requestBodyLimitBytes()).toBe(1_054_576);
    } finally {
      if (saved === undefined) delete process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
      else process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = saved;
    }
  });
});

/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D1): one content-length rule for
 * the REST and the MCP ingest. The minimum counts the trimmed content, the maximum the content as received; the messages
 * and details are the ones REST has always sent.
 */
describe('checkKnowledgeContentLength: the knowledge-base content rule both ingests apply (#345)', () => {
  const tooShort = (contentLength: number, minLength: number) => ({
    code: 'INVALID_CONTENT',
    message: `Content must be at least ${minLength} characters`,
    details: { contentLength, minLength },
  });
  const tooLong = (contentLength: number, maxLength: number) => ({
    code: 'INVALID_CONTENT',
    message: `Content must not exceed ${maxLength} characters`,
    details: { contentLength, maxLength },
  });

  test('content of exactly the default minimum, 50 characters, passes', () => {
    expect(checkKnowledgeContentLength('a'.repeat(50), {})).toBeNull();
  });

  test('49 characters get "Content must be at least 50 characters" with the length and the minimum', () => {
    expect(checkKnowledgeContentLength('a'.repeat(49), {})).toEqual(tooShort(49, 50));
  });

  test('the minimum counts the trimmed content; the reported length is the content as received', () => {
    expect(checkKnowledgeContentLength(`  ${'a'.repeat(49)}\n\t`, {})).toEqual(tooShort(53, 50));
    expect(checkKnowledgeContentLength(`  ${'a'.repeat(50)}  `, {})).toBeNull();
  });

  test('whitespace-only content gets the minimum error', () => {
    expect(checkKnowledgeContentLength(' '.repeat(80), {})).toEqual(tooShort(80, 50));
  });

  test('content of exactly the default maximum, 10,485,760 characters, passes', () => {
    expect(checkKnowledgeContentLength('a'.repeat(10_485_760), {})).toBeNull();
  });

  test('10,485,761 characters get "Content must not exceed 10485760 characters" with the length and the maximum', () => {
    expect(checkKnowledgeContentLength('a'.repeat(10_485_761), {})).toEqual(tooLong(10_485_761, 10_485_760));
  });

  test('the maximum counts the content as received: surrounding whitespace counts', () => {
    const env = { KNOWLEDGE_CONTENT_MAX_LENGTH: '100' };
    expect(checkKnowledgeContentLength(`${'a'.repeat(99)} `, env)).toBeNull();
    expect(checkKnowledgeContentLength(`${'a'.repeat(100)} `, env)).toEqual(tooLong(101, 100));
  });

  test('the minimum is checked first, as REST has always done: whitespace past the maximum gets the minimum error', () => {
    expect(checkKnowledgeContentLength(' '.repeat(101), { KNOWLEDGE_CONTENT_MAX_LENGTH: '100' })).toEqual(tooShort(101, 50));
  });

  test('env overrides move both bounds: minimum 10 and maximum 100, at each and one past it', () => {
    const env = { KNOWLEDGE_CONTENT_MIN_LENGTH: '10', KNOWLEDGE_CONTENT_MAX_LENGTH: '100' };
    expect(checkKnowledgeContentLength('a'.repeat(10), env)).toBeNull();
    expect(checkKnowledgeContentLength('a'.repeat(9), env)).toEqual(tooShort(9, 10));
    expect(checkKnowledgeContentLength('a'.repeat(100), env)).toBeNull();
    expect(checkKnowledgeContentLength('a'.repeat(101), env)).toEqual(tooLong(101, 100));
  });

  test('the bounds fall back as knowledgeContentLimits does: an invalid maximum, or one not above the minimum, is the default', () => {
    expect(checkKnowledgeContentLength('a'.repeat(10_485_760), { KNOWLEDGE_CONTENT_MAX_LENGTH: '10m' })).toBeNull();
    expect(checkKnowledgeContentLength('a'.repeat(10_485_761), { KNOWLEDGE_CONTENT_MAX_LENGTH: '10m' })).toEqual(
      tooLong(10_485_761, 10_485_760)
    );
    expect(checkKnowledgeContentLength('a'.repeat(5_001), { KNOWLEDGE_CONTENT_MIN_LENGTH: '5000', KNOWLEDGE_CONTENT_MAX_LENGTH: '4000' })).toBeNull();
  });

  test('it reads process.env when no environment is passed', () => {
    const saved = process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
    process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '1000';
    try {
      expect(checkKnowledgeContentLength('a'.repeat(1000))).toBeNull();
      expect(checkKnowledgeContentLength('a'.repeat(1001))).toEqual(tooLong(1001, 1000));
    } finally {
      if (saved === undefined) delete process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
      else process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = saved;
    }
  });
});

/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit, design D1): in Job mode the content travels as one
 * environment value of the Job's container, which the kernel takes up to 131,072 bytes of in all (`NAME=value` and its NUL),
 * so the shared check also counts UTF-8 bytes: at most 131,043 for `KNOWLEDGE_INGESTION_CONTENT`. The numbers are written
 * out, not computed from the module, so a change to the rule or to the variable's name fails here.
 */
describe('checkKnowledgeContentLength: the Job-mode byte limit (#617)', () => {
  const JOB = { KNOWLEDGE_INGESTION_MODE: 'job' };
  const MAX_BYTES = 131_043;
  const tooManyBytes = (contentLength: number, contentBytes: number) => ({
    code: 'INVALID_CONTENT',
    message: expect.stringContaining('131,043 bytes'),
    details: { contentLength, contentBytes, maxBytes: MAX_BYTES },
  });

  test('ASCII content of exactly 131,043 bytes passes in Job mode', () => {
    expect(checkKnowledgeContentLength('a'.repeat(131_043), JOB)).toBeNull();
  });

  test('ASCII content of 131,044 bytes is refused with INVALID_CONTENT and the length, the bytes and the limit', () => {
    expect(checkKnowledgeContentLength('a'.repeat(131_044), JOB)).toEqual(tooManyBytes(131_044, 131_044));
  });

  test('the message names the limit in bytes and says that it counts bytes, not characters', () => {
    const refusal = checkKnowledgeContentLength('a'.repeat(131_044), JOB);

    expect(refusal?.message).toMatch(/131,043 bytes/);
    expect(refusal?.message).toMatch(/UTF-8/);
    expect(refusal?.message).toMatch(/not characters/);
  });

  test('bytes are counted, not characters: 43,681 x U+20AC (131,043 bytes) pass and 43,682 (131,046 bytes) are refused', () => {
    expect(checkKnowledgeContentLength('€'.repeat(43_681), JOB)).toBeNull();
    expect(checkKnowledgeContentLength('€'.repeat(43_682), JOB)).toEqual(tooManyBytes(43_682, 131_046));
  });

  test('four-byte characters: 32,760 x U+1F600 (131,040 bytes) pass and 32,761 (131,044 bytes) are refused', () => {
    expect(checkKnowledgeContentLength('😀'.repeat(32_760), JOB)).toBeNull();
    // Two UTF-16 units each: the reported length is the string's length, as every INVALID_CONTENT error reports.
    expect(checkKnowledgeContentLength('😀'.repeat(32_761), JOB)).toEqual(tooManyBytes(65_522, 131_044));
  });

  test.each([
    ['unset', {}],
    ['direct', { KNOWLEDGE_INGESTION_MODE: 'direct' }],
    ['empty', { KNOWLEDGE_INGESTION_MODE: '' }],
  ])('direct mode (%s) takes 200,000 bytes, as it always has', (_label, env) => {
    expect(checkKnowledgeContentLength('a'.repeat(200_000), env)).toBeNull();
    expect(checkKnowledgeContentLength('€'.repeat(100_000), env)).toBeNull();
  });

  test('content over the character maximum gets the character message first, in Job mode too', () => {
    const env = { ...JOB, KNOWLEDGE_CONTENT_MAX_LENGTH: '200000' };

    expect(checkKnowledgeContentLength('a'.repeat(200_001), env)).toEqual(tooLongCharacters(200_001, 200_000));
  });

  test('content under the character minimum gets the minimum message first, in Job mode too', () => {
    expect(checkKnowledgeContentLength('a'.repeat(49), JOB)).toEqual({
      code: 'INVALID_CONTENT',
      message: 'Content must be at least 50 characters',
      details: { contentLength: 49, minLength: 50 },
    });
  });

  test('a lowered character maximum under 131,043 still decides first: the byte rule adds to the character rules, never replaces them', () => {
    const env = { ...JOB, KNOWLEDGE_CONTENT_MAX_LENGTH: '1000' };

    expect(checkKnowledgeContentLength('a'.repeat(1_001), env)).toEqual(tooLongCharacters(1_001, 1_000));
    expect(checkKnowledgeContentLength('a'.repeat(1_000), env)).toBeNull();
  });

  test('no part of the content is in the refusal', () => {
    const refusal = checkKnowledgeContentLength(`CONTENTCANARY ${'a'.repeat(131_100)}`, JOB);

    expect(refusal).not.toBeNull();
    expect(JSON.stringify(refusal)).not.toContain('CONTENTCANARY');
  });

  test('it reads process.env when no environment is passed', () => {
    const saved = process.env.KNOWLEDGE_INGESTION_MODE;
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    try {
      expect(checkKnowledgeContentLength('a'.repeat(131_043))).toBeNull();
      expect(checkKnowledgeContentLength('a'.repeat(131_044))).toEqual(tooManyBytes(131_044, 131_044));
    } finally {
      if (saved === undefined) delete process.env.KNOWLEDGE_INGESTION_MODE;
      else process.env.KNOWLEDGE_INGESTION_MODE = saved;
    }
  });

  function tooLongCharacters(contentLength: number, maxLength: number) {
    return { code: 'INVALID_CONTENT', message: `Content must not exceed ${maxLength} characters`, details: { contentLength, maxLength } };
  }
});

describe('the Job-mode byte limit is derived from the variable that carries the content (#617, design D1)', () => {
  test('one environment string takes 131,072 bytes in all', async () => {
    const limits = await import('../../../src/core/knowledge-ingestion-limits');

    expect(limits.ENV_STRING_MAX_BYTES).toBe(131_072);
  });

  test('the content variable is KNOWLEDGE_INGESTION_CONTENT and its limit is 131,043: 131,072 less its 27 bytes, the "=" and the NUL', async () => {
    const limits = await import('../../../src/core/knowledge-ingestion-limits');

    expect(limits.KNOWLEDGE_INGESTION_CONTENT_ENV).toBe('KNOWLEDGE_INGESTION_CONTENT');
    expect(Buffer.byteLength('KNOWLEDGE_INGESTION_CONTENT')).toBe(27);
    expect(limits.envValueMaxBytes(limits.KNOWLEDGE_INGESTION_CONTENT_ENV)).toBe(131_043);
    expect(limits.JOB_CONTENT_MAX_BYTES).toBe(131_043);
  });

  test('another name gives another limit: 131,072 less its bytes, the "=" and the NUL', async () => {
    const { envValueMaxBytes } = await import('../../../src/core/knowledge-ingestion-limits');

    expect(envValueMaxBytes('A')).toBe(131_072 - 1 - 2);
    expect(envValueMaxBytes('KNOWLEDGE_INGESTION_METADATA')).toBe(131_042);
    expect(envValueMaxBytes('KNOWLEDGE_INGESTION_URI')).toBe(131_047);
    // The name's bytes count, not its characters.
    expect(envValueMaxBytes('NAMÉ')).toBe(131_072 - Buffer.byteLength('NAMÉ') - 2);
    expect(Buffer.byteLength('NAMÉ')).toBe(5);
  });
});

describe('isJobIngestionMode: the one definition of "Job mode" (#617, design D1)', () => {
  test.each([
    ['job', true],
    ['direct', false],
    ['', false],
    ['JOB', false],
    [' job', false],
    [undefined, false],
  ])('KNOWLEDGE_INGESTION_MODE=%j is Job mode: %s', async (mode, expected) => {
    const { isJobIngestionMode } = await import('../../../src/core/knowledge-ingestion-limits');

    expect(isJobIngestionMode(mode === undefined ? {} : { KNOWLEDGE_INGESTION_MODE: mode })).toBe(expected);
  });

  test('it reads process.env when no environment is passed', async () => {
    const { isJobIngestionMode } = await import('../../../src/core/knowledge-ingestion-limits');
    const saved = process.env.KNOWLEDGE_INGESTION_MODE;
    try {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';
      expect(isJobIngestionMode()).toBe(true);
      delete process.env.KNOWLEDGE_INGESTION_MODE;
      expect(isJobIngestionMode()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.KNOWLEDGE_INGESTION_MODE;
      else process.env.KNOWLEDGE_INGESTION_MODE = saved;
    }
  });
});

describe('the sessionId and knowledge query limits are constants (#345, design D4, D5)', () => {
  test('a sessionId may be at most 256 characters', () => {
    expect(MAX_SESSION_ID_LENGTH).toBe(256);
  });

  test('a knowledge query may be at most 2,000 characters, the intent limit', () => {
    expect(MAX_KNOWLEDGE_QUERY_LENGTH).toBe(2000);
  });
});
