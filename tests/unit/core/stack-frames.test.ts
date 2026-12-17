/**
 * src/core/stack-frames.ts: the frames of an Error's stack, told apart from the header that holds its name and message
 * (GitHub issue #534, review CR-004). The header guards, the shape test and the reads of name, message and stack.
 */
import { describe, test, expect } from 'vitest';
import { errorStackFrames, framesAfterHeader } from '../../../src/core/stack-frames';

const HEADER = 'Error: kaboom';
const FRAMES = '\n    at a (a.ts:1:1)\n    at b (b.ts:2:2)';

describe('framesAfterHeader', () => {
  test('returns the frames that follow the header, starting with their line break', () => {
    expect(framesAfterHeader(`${HEADER}${FRAMES}`, HEADER)).toBe(FRAMES);
  });

  test('returns an empty string for a stack that is only the header', () => {
    expect(framesAfterHeader(HEADER, HEADER)).toBe('');
  });

  test('a tab indent counts as a frame indent', () => {
    expect(framesAfterHeader(`${HEADER}\n\tat a (a.ts:1:1)`, HEADER)).toBe('\n\tat a (a.ts:1:1)');
  });

  test('a stack that does not begin with the header gives no frames, even when it is as long and has a forged frame', () => {
    expect(framesAfterHeader('XXXXXXXXXXXXX\n    at forged (f:1:1)', HEADER)).toBe('');
  });

  test('text after the header on the same line gives no frames', () => {
    expect(framesAfterHeader(`${HEADER} and more${FRAMES}`, HEADER)).toBe('');
  });

  test('a CRLF after the header leaves the carriage return on the header line, so there are no frames', () => {
    expect(framesAfterHeader(`${HEADER}\r\n    at a (a.ts:1:1)`, HEADER)).toBe('');
  });

  test('CRLF-terminated frames are still frames: only the start of a line is tested', () => {
    const stack = `${HEADER}\n    at a (a.ts:1:1)\r\n    at b (b.ts:2:2)\r`;

    expect(framesAfterHeader(stack, HEADER)).toBe('\n    at a (a.ts:1:1)\r\n    at b (b.ts:2:2)\r');
  });

  test.each([
    ['a line that is not a frame', `${FRAMES}\nCaused by: token=SECRET`],
    ['a trailing line break', `${FRAMES}\n`],
    ['an empty line', `${FRAMES}\n\n    at c (c.ts:3:3)`],
    ['an unindented at line', `${FRAMES}\nat c (c.ts:3:3)`],
    ['a line indented by a no-break space', `${FRAMES}\n\u00A0\u00A0at c (c.ts:3:3)`],
  ])('%s anywhere after the header gives no frames at all', (_label, frames) => {
    expect(framesAfterHeader(`${HEADER}${frames}`, HEADER)).toBe('');
  });

  test.each([undefined, null, 42, {}, ['Error: kaboom\n    at a (a.ts:1:1)'], Symbol('s')])(
    'a stack that is not a string (%s) gives no frames',
    (stack) => {
      expect(framesAfterHeader(stack, HEADER)).toBe('');
    }
  );
});

describe('errorStackFrames', () => {
  test('returns the frames of an ordinary error', () => {
    expect(errorStackFrames(new Error('kaboom'))).toMatch(/^\n {4}at .*stack-frames\.test\.ts/);
  });

  test('uses the bare name as the header when the message is empty', () => {
    const error = new Error('');
    error.stack = `Error${FRAMES}`;

    expect(errorStackFrames(error)).toBe(FRAMES);
  });

  test('gives no frames when the error was renamed or re-messaged after its stack was read', () => {
    const renamed = new Error('kaboom');
    void renamed.stack;
    renamed.name = 'Other';
    const remessaged = new Error('kaboom');
    void remessaged.stack;
    remessaged.message = 'changed';

    expect(errorStackFrames(renamed)).toBe('');
    expect(errorStackFrames(remessaged)).toBe('');
  });

  test('gives no frames for a name or message that is not a string, or a stack that is not', () => {
    expect(errorStackFrames({ name: 1, message: 'kaboom', stack: `${HEADER}${FRAMES}` } as unknown as Error)).toBe('');
    expect(errorStackFrames({ name: 'Error', message: undefined, stack: `${HEADER}${FRAMES}` } as unknown as Error)).toBe('');
    expect(errorStackFrames({ name: 'Error', message: 'kaboom', stack: 42 } as unknown as Error)).toBe('');
  });

  test('a multi-line message is part of the header: the frames are what follows it, not an at line inside it', () => {
    const frames = errorStackFrames(new Error('real\n    at fake (evil.js:1:1)'));

    expect(frames).not.toContain('evil.js');
    expect(frames).toMatch(/stack-frames\.test\.ts/);
  });

  test('throws where a read throws, so a caller that must not throw guards the call', () => {
    const error = Object.defineProperty(new Error('x'), 'stack', {
      get: () => {
        throw new Error('stack getter');
      },
    });

    expect(() => errorStackFrames(error)).toThrow('stack getter');
  });
});
